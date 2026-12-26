// OpenCode model usage monitor backend: scheduling, persistence and RPC/CLI surface.
import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { readHistory, readRequestHistory } from "./history";
import { readSignals } from "./signals";
import { discover, probe } from "./zen";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const REFRESH_COOLDOWN = MINUTE;
const KV_KEY = "opencode-usage-state";
const status = z.enum(["available", "limited", "unknown"]);
const probeResultSchema = z.object({
  status,
  detail: z.string().optional(),
  resetAt: z.number().optional(),
  remaining: z.number().optional(),
  limit: z.number().optional(),
});
const modelSchema = z.object({
  id: z.string(),
  name: z.string(),
  status,
  detail: z.string().optional(),
  resetAt: z.number().optional(),
  remaining: z.number().optional(),
  limit: z.number().optional(),
  checkedAt: z.number(),
  nextAt: z.number(),
  recoveredAt: z.number().optional(),
  pending: z.boolean().optional(),
  local24h: z.number().optional(),
  localRequests24h: z.number().optional(),
  limitKind: z.enum(["free", "rate", "unknown"]).optional(),
  source: z.enum(["local", "probe"]).optional(),
});
const stateSchema = z.object({
  models: z.array(modelSchema),
  lastRefreshAt: z.number(),
});
const resultSchema = z.object({
  models: z.array(modelSchema),
  checking: z.boolean(),
  error: z.string().optional(),
  refreshAt: z.number().optional(),
});

export type ModelUsage = z.infer<typeof modelSchema>;
export type UsageResult = z.infer<typeof resultSchema>;
export type RefreshResult = UsageResult;

export const rpcContract = defineRpcContract({
  usage: { input: z.null(), output: resultSchema },
  refresh: { input: z.null(), output: resultSchema },
});

type ProbeResult = z.infer<typeof probeResultSchema>;
type Found = { id: string; name: string };
type LocalSignal = {
  at: number;
  status: "limited" | "available";
  resetAt?: number;
  recoveredAt?: number;
  limitKind?: "free" | "rate" | "unknown";
};
type LocalRead = {
  counts: Record<string, number> | null;
  requests: Record<string, number> | null;
  signals: Record<string, LocalSignal>;
};

const messageOf = (cause: unknown) =>
  cause instanceof Error ? cause.message : String(cause);

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

function nextAtFor(
  s: ModelUsage["status"],
  resetAt: number | undefined,
  now: number,
  fallbackMinutes: number,
): number {
  if (s === "limited") {
    return resetAt === undefined
      ? now + fallbackMinutes * MINUTE
      : resetAt > now
        ? resetAt
        : now + MINUTE;
  }
  return now + (s === "unknown" ? 15 * MINUTE : 60 * MINUTE);
}

function makeModel(
  found: Found,
  r: ProbeResult & {
    recoveredAt?: number;
    limitKind?: "free" | "rate" | "unknown";
  },
  prior: ModelUsage | undefined,
  source: "local" | "probe",
  fallbackMinutes: number,
  at: number,
): ModelUsage {
  const wasLimited = prior?.status === "limited" || prior?.pending === true;
  const pending = r.status === "unknown" && wasLimited;
  const recoveredAt =
    r.status === "available" && (wasLimited || r.recoveredAt === at)
      ? at
      : undefined;
  let detail = r.detail;
  if (
    prior?.status === "limited" &&
    r.status === "unknown" &&
    prior.nextAt <= at
  ) {
    const stale = "Estimated reset time passed. Availability unconfirmed.";
    detail = detail === undefined ? stale : `${stale} ${detail}`;
  }
  return {
    id: found.id,
    name: found.name,
    status: r.status,
    ...(detail === undefined ? {} : { detail }),
    ...(r.resetAt === undefined ? {} : { resetAt: r.resetAt }),
    ...(r.remaining === undefined ? {} : { remaining: r.remaining }),
    ...(r.limit === undefined ? {} : { limit: r.limit }),
    checkedAt: at,
    nextAt: nextAtFor(r.status, r.resetAt, at, fallbackMinutes),
    ...(recoveredAt === undefined ? {} : { recoveredAt }),
    ...(pending ? { pending: true } : {}),
    ...(prior?.local24h === undefined ? {} : { local24h: prior.local24h }),
    ...(prior?.localRequests24h === undefined
      ? {}
      : { localRequests24h: prior.localRequests24h }),
    ...(r.status === "limited" && r.limitKind !== undefined
      ? { limitKind: r.limitKind }
      : {}),
    source,
  };
}

function statusLabel(model: ModelUsage): string {
  if (model.status !== "limited") return model.status;
  if (model.limitKind === "free") return "Free limit";
  if (model.limitKind === "rate") return "Rate limit";
  if (model.limitKind === "unknown") return "Rate limit unconfirmed";
  return model.status;
}

const usageText = ["Usage:", "  bb opencode-usage status [--json]"].join("\n");

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    limitedFallbackMinutes: {
      type: "number",
      label: "Limited-model retry fallback (minutes)",
      description: "Used when a limited model reports no reset time",
      default: 360,
    },
    localActivity: {
      type: "boolean",
      label: "Use local OpenCode activity",
      description: "aggregate local counts and honor actual 429s",
      default: true,
    },
  });
  const { limitedFallbackMinutes, localActivity } = await settings.get();
  const localEnabled = localActivity === true;
  const fallbackMinutes = Math.min(
    43200,
    Math.max(
      1,
      Number.isFinite(limitedFallbackMinutes) ? limitedFallbackMinutes : 360,
    ),
  );

  const allowLocalReads = (): boolean => {
    if (process.env.NODE_TEST_CONTEXT === undefined) return true;
    const db = process.env.OPENCODE_DB;
    if (db === undefined || db === "") return false;
    const tmp = path.resolve(os.tmpdir());
    const target = path.resolve(db);
    return target !== tmp && target.startsWith(`${tmp}${path.sep}`);
  };

  let models: ModelUsage[] = [];
  let lastRefreshAt = 0;
  let error: string | undefined;
  let discoverBackoffUntil = 0;
  let signal: AbortSignal | undefined;
  let busy = false;
  let lastLocalReadAt = 0;

  const snapshot = (): UsageResult => {
    const now = Date.now();
    return {
      models: models.map((m) => ({ ...m })),
      checking: busy,
      ...(error === undefined ? {} : { error }),
      ...(lastRefreshAt > 0 && now < lastRefreshAt + REFRESH_COOLDOWN
        ? { refreshAt: lastRefreshAt + REFRESH_COOLDOWN }
        : {}),
    };
  };

  const persist = async (previous?: string) => {
    if (signal?.aborted) return;
    const state = stateSchema.parse({ models, lastRefreshAt });
    if (previous !== undefined && JSON.stringify(state) === previous) return;
    await bb.storage.kv.set(KV_KEY, state);
  };

  const serializedState = () => JSON.stringify({ models, lastRefreshAt });

  const readLocal = (ids: string[], now: number): LocalRead | null => {
    if (!localEnabled || ids.length === 0 || signal?.aborted) return null;
    if (!allowLocalReads()) return null;
    lastLocalReadAt = now;
    const rawCounts = readHistory(ids, now);
    const counts =
      rawCounts && typeof rawCounts === "object" && !Array.isArray(rawCounts)
        ? Object.fromEntries(
            Object.entries(rawCounts).filter(
              ([id, count]) =>
                ids.includes(id) && Number.isFinite(count) && count >= 0,
            ),
          )
        : null;
    const rawRequests = readRequestHistory(ids, now);
    const requests =
      rawRequests && typeof rawRequests === "object" && !Array.isArray(rawRequests)
        ? Object.fromEntries(
            Object.entries(rawRequests).filter(
              ([id, count]) =>
                ids.includes(id) && Number.isFinite(count) && count >= 0,
            ),
          )
        : null;
    const rawSignals = readSignals(ids, now);
    const signals: Record<string, LocalSignal> = {};
    for (const id of ids) {
      const candidate = rawSignals[id];
      if (!candidate || typeof candidate !== "object") continue;
      const at = candidate.at;
      const s = candidate.status;
      if (
        !Number.isFinite(at) ||
        at <= 0 ||
        at > now ||
        at < now - DAY ||
        (s !== "available" && s !== "limited")
      )
        continue;
      const resetAt = candidate.resetAt;
      const recoveredAt = candidate.recoveredAt;
      const limitKind = candidate.limitKind;
      signals[id] = {
        at,
        status: s,
        ...(resetAt !== undefined && Number.isFinite(resetAt) && resetAt > at
          ? { resetAt }
          : {}),
        ...(s === "available" && recoveredAt === at ? { recoveredAt } : {}),
        ...(s === "limited" &&
        (limitKind === "free" || limitKind === "rate" || limitKind === "unknown")
          ? { limitKind }
          : {}),
      };
    }
    return { counts, requests, signals };
  };

  const isFutureLimit = (m: ModelUsage, now: number): boolean =>
    m.status === "limited" &&
    (m.resetAt !== undefined || m.nextAt > now) &&
    (m.resetAt ?? m.nextAt) > now;

  const applyLocal = (
    read: LocalRead | null,
    ids: string[],
    includeNew: boolean,
    found: Map<string, Found>,
  ) => {
    if (!read || signal?.aborted) return;
    for (const id of ids) {
      const current = models.find((m) => m.id === id);
      const count = read.counts?.[id];
      const requests = read.requests?.[id];
      const s = read.signals[id];
      if (current) {
        if (current.local24h !== count) {
          if (count === undefined) delete current.local24h;
          else current.local24h = count;
        }
        if (current.localRequests24h !== requests) {
          if (requests === undefined) delete current.localRequests24h;
          else current.localRequests24h = requests;
        }
        if (!s || s.at <= current.checkedAt) continue;
        const f = found.get(id);
        if (!f) continue;
        // A local success inside an active limited retry/reset window does not
        // override a probe or local 429; wait for the window to pass or for a
        // probe to confirm recovery.
        if (s.status === "available" && isFutureLimit(current, s.at)) continue;
        models[models.indexOf(current)] = makeModel(
          f,
          s,
          current,
          "local",
          fallbackMinutes,
          s.at,
        );
      } else if (includeNew && s) {
        const f = found.get(id);
        if (!f) continue;
        const next = makeModel(f, s, undefined, "local", fallbackMinutes, s.at);
        if (count !== undefined) next.local24h = count;
        if (requests !== undefined) next.localRequests24h = requests;
        models.push(next);
      }
    }
  };

  const applyProbe = (
    found: Map<string, Found>,
    probed: Array<{
      id: string;
      result: ProbeResult;
      checkedAt: number;
    } | null>,
  ) => {
    if (signal?.aborted) return;
    for (const item of probed) {
      if (!item) continue;
      const f = found.get(item.id);
      if (!f) continue;
      const current = models.find((m) => m.id === item.id);
      if (current && item.checkedAt <= current.checkedAt) continue;
      const next = makeModel(
        f,
        item.result,
        current,
        "probe",
        fallbackMinutes,
        item.checkedAt,
      );
      if (current) models[models.indexOf(current)] = next;
      else models.push(next);
    }
  };

  const run = async (forceAll: boolean) => {
    if (busy || signal?.aborted) return;
    if (!forceAll && Date.now() < discoverBackoffUntil) return;
    busy = true;
    error = undefined;
    try {
      let found: Found[];
      try {
        found = await discover();
      } catch (cause) {
        discoverBackoffUntil = Date.now() + 15 * MINUTE;
        error = messageOf(cause);
        return;
      }
      if (signal?.aborted) return;
      discoverBackoffUntil = 0;
      if (found.length === 0) {
        models = [];
        discoverBackoffUntil = Date.now() + 15 * MINUTE;
        await persist();
        return;
      }
      const byId = new Map<string, Found>();
      for (const f of found) {
        if (
          f &&
          typeof f.id === "string" &&
          typeof f.name === "string" &&
          !byId.has(f.id)
        )
          byId.set(f.id, f);
      }
      const knownIds = [...byId.keys()];
      const before = serializedState();
      if (localEnabled) {
        applyLocal(readLocal(knownIds, Date.now()), knownIds, true, byId);
      }
      const now = Date.now();
      const ids = forceAll
        ? knownIds.filter((id) => {
            const m = models.find((candidate) => candidate.id === id);
            return m === undefined || !isFutureLimit(m, now);
          })
        : knownIds.filter((id) => {
            const m = models.find((candidate) => candidate.id === id);
            return (
              m === undefined ||
              m.nextAt <= now ||
              (isFutureLimit(m, now) && m.checkedAt > now)
            );
          });
      const probed = await mapLimit(ids, 3, async (id) => {
        if (signal?.aborted) return null;
        try {
          const result = probeResultSchema.parse(await probe(id));
          return {
            id,
            result,
            checkedAt: Date.now(),
          };
        } catch (cause) {
          if (signal?.aborted) return null;
          error ??= messageOf(cause);
          return {
            id,
            result: { status: "unknown" as const, detail: messageOf(cause) },
            checkedAt: Date.now(),
          };
        }
      });
      if (signal?.aborted) return;
      applyProbe(byId, probed);
      models = [...byId.keys()]
        .map((id) => models.find((m) => m.id === id))
        .filter((m): m is ModelUsage => m !== undefined);
      await persist(before);
    } catch (cause) {
      if (!signal?.aborted) {
        error = messageOf(cause);
        bb.log.error(`OpenCode usage check failed: ${error}`);
      }
    } finally {
      busy = false;
    }
  }

  const raw = await bb.storage.kv.get<unknown>(KV_KEY);
  const parsed = stateSchema.safeParse(raw);
  if (parsed.success) {
    models = parsed.data.models.map((m) => ({
      ...m,
      checkedAt: Number.isFinite(m.checkedAt) ? m.checkedAt : Date.now(),
      nextAt: Number.isFinite(m.nextAt) ? m.nextAt : 0,
    }));
    lastRefreshAt = parsed.data.lastRefreshAt;
  } else if (raw !== undefined) {
    bb.log.warn("Discarding invalid persisted usage state");
  }

  if (!localEnabled) {
    const cleaned = models
      .filter((m) => m.source !== "local")
      .map((m) => {
        const {
          local24h: _local24h,
          localRequests24h: _localRequests24h,
          limitKind: _limitKind,
          ...rest
        } = m;
        return rest;
      });
    if (JSON.stringify(cleaned) !== JSON.stringify(models)) {
      models = cleaned;
      await persist();
    }
  }

  bb.rpc.register(rpcContract, {
    usage: () => snapshot(),
    refresh: () => {
      const now = Date.now();
      if (!busy && now - lastRefreshAt >= REFRESH_COOLDOWN) {
        lastRefreshAt = now;
        void run(true);
      }
      return snapshot();
    },
  });

  bb.background.service("usage-monitor", {
    start(s) {
      signal = s;
      return (async () => {
        while (!s.aborted) {
          const now = Date.now();
          if (
            !busy &&
            now >= discoverBackoffUntil &&
            (models.length === 0 || models.some((m) => m.nextAt <= now))
          )
            void run(false);
          if (localEnabled && !busy && now - lastLocalReadAt >= REFRESH_COOLDOWN) {
            const ids = [...new Set(models.map((m) => m.id))];
            if (ids.length > 0) {
              const found = new Map<string, Found>(
                ids.map((id) => [
                  id,
                  { id, name: models.find((m) => m.id === id)!.name },
                ]),
              );
              const before = serializedState();
              applyLocal(readLocal(ids, now), ids, false, found);
              await persist(before);
            }
          }
          await sleep(5_000, s);
        }
      })();
    },
  });

  bb.cli.register({
    name: "opencode-usage",
    summary: "Inspect OpenCode model usage",
    commands: [
      {
        name: "status",
        summary: "Show model availability",
        usage: "bb opencode-usage status [--json]",
      },
    ],
    async run(argv) {
      const json = argv.includes("--json");
      const [command] = argv.filter((a) => a !== "--json");
      if (!command || command === "help" || command === "--help")
        return { exitCode: 0, stdout: usageText };
      if (command !== "status") return { exitCode: 1, stderr: usageText };
      const snap = snapshot();
      if (json) return { exitCode: 0, stdout: JSON.stringify(snap) };
      const lines = snap.models.map((m) => {
        const parts = [
          statusLabel(m),
          m.source === "local" ? "source: local" : null,
          m.local24h === undefined ? null : `local24h: ${m.local24h}`,
          m.localRequests24h === undefined
            ? null
            : `localRequests24h: ${m.localRequests24h}`,
          m.remaining === undefined
            ? null
            : `${m.remaining}/${m.limit ?? "?"} left`,
          m.resetAt === undefined
            ? null
            : `retry at ${new Date(m.resetAt).toISOString()}`,
          m.detail,
        ].filter((p): p is string => typeof p === "string" && p !== "");
        return `${m.id} (${m.name}): ${parts.join("; ")}`;
      });
      if (snap.checking) lines.push("Checking now…");
      if (snap.error !== undefined) lines.push(`Error: ${snap.error}`);
      return {
        exitCode: 0,
        stdout: lines.length === 0 ? "No models." : lines.join("\n"),
      };
    },
  });

  bb.onDispose(() => {
    bb.log.info("disposed");
  });
}

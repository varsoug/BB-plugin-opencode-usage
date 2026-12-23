import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  definePluginApp,
  experimental_Icon as Icon,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import type { ExperimentalSidebarFooterDisclosureProps } from "@get-bb/plugin-sdk/app";
import type { rpcContract, UsageResult as ServerUsage } from "./server";

type UsageModel = ServerUsage["models"][number] & {
  local24h?: number;
  source?: "local" | "probe";
};
type Usage = ServerUsage;
const POLL_MS = 20_000,
  CHECKING_POLL_MS = 2_000,
  CLOCK_MS = 1_000,
  REFRESH_COOLDOWN_MS = 60_000;
const DOT = {
  available: "bg-emerald-500",
  limited: "bg-amber-500",
  unknown: "bg-muted-foreground",
} as const;
const LABEL = {
  available: "text-emerald-700 dark:text-emerald-300",
  limited: "text-amber-700 dark:text-amber-300",
  unknown: "text-muted-foreground",
} as const;
const STATUS = {
  available: "Available",
  limited: "Limited",
  unknown: "Unknown",
} as const;
const ICON_BUTTON =
  "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

function message(cause: unknown, fallback: string): string {
  if (cause instanceof Error && cause.message.trim() !== "")
    return cause.message;
  const value = String(cause).trim();
  return value === "" ? fallback : value;
}
function clock(value: number): string {
  return new Intl.DateTimeFormat("en", {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).format(value);
}
function countdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const hours = Math.floor(total / 3600),
    minutes = Math.floor((total % 3600) / 60),
    seconds = total % 60;
  return hours > 0
    ? `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
    : `${minutes}:${String(seconds).padStart(2, "0")}`;
}
function statusLabel(model: UsageModel): string {
  if (model.status !== "limited") return STATUS[model.status];
  if (model.limitKind === "free") return "Free limit";
  if (model.limitKind === "rate") return "Rate limit";
  if (model.limitKind === "unknown") return "Rate limit unconfirmed";
  return STATUS.limited;
}
function statusRank(status: UsageModel["status"]): number {
  return status === "available" ? 0 : status === "limited" ? 1 : 2;
}
function sortedModels(models: UsageModel[]): UsageModel[] {
  return [...models].sort(
    (a, b) =>
      statusRank(a.status) - statusRank(b.status) ||
      (a.status === "limited"
        ? a.nextAt - b.nextAt
        : b.checkedAt - a.checkedAt),
  );
}
function earliestRetry(models: UsageModel[]): number | undefined {
  let earliest: number | undefined;
  for (const model of models) {
    if (
      model.status === "limited" &&
      (earliest === undefined || model.nextAt < earliest)
    )
      earliest = model.nextAt;
  }
  return earliest;
}

function useUsage() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<Usage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const inFlight = useRef<Promise<void> | null>(null);
  const load = useCallback(
    (method: "usage" | "refresh"): Promise<void> => {
      if (inFlight.current) {
        if (method === "refresh") {
          setRefreshing(true);
          return inFlight.current.then(() => load("refresh"));
        }
        return inFlight.current;
      }
      if (method === "refresh") setRefreshing(true);
      const request = (
        method === "usage" ? rpc.call("usage", null) : rpc.call("refresh", null)
      )
        .then((result) => {
          setData(result);
          setError(result.error ?? null);
        })
        .catch((cause: unknown) =>
          setError(message(cause, "Could not load usage.")),
        )
        .finally(() => {
          setRefreshing(false);
          inFlight.current = null;
        });
      inFlight.current = request;
      return request;
    },
    [rpc],
  );
  useEffect(() => {
    void load("usage");
  }, [load]);
  useEffect(() => {
    const timer = window.setInterval(
      () => void load("usage"),
      data?.checking ? CHECKING_POLL_MS : POLL_MS,
    );
    return () => window.clearInterval(timer);
  }, [data?.checking, load]);
  const refresh = useCallback(() => load("refresh"), [load]);
  return { data, error, refreshing, refresh };
}

function ModelRow({ model, now }: { model: UsageModel; now: number }) {
  const remaining = model.remaining,
    limit = model.limit;
  const source = model.source === "local" ? "OpenCode" : "Probe";
  const hasRemaining = remaining !== undefined,
    hasLimit = limit !== undefined;
  const percent =
    hasRemaining && hasLimit && limit > 0
      ? Math.max(0, Math.min(100, (remaining / limit) * 100))
      : 0;
  const countsText =
    hasRemaining && hasLimit
      ? `${remaining} / ${limit}`
      : hasRemaining
        ? `${remaining} remaining`
        : hasLimit
          ? `Limit ${limit}`
          : "";
  const nextIn = model.nextAt - now;
  const estimatedRetry =
    model.status === "limited" && model.resetAt === undefined;
  const dueText =
    nextIn <= 0
      ? model.status === "limited"
        ? "Retry window reached"
        : "Next check due"
      : estimatedRetry
        ? `Estimated retry in ${countdown(nextIn)}`
        : `Next check in ${countdown(nextIn)}`;
  const recovered =
    model.status === "available" && model.recoveredAt !== undefined;
  const recoveredEstimated =
    model.pending === true || (estimatedRetry && nextIn <= 0);
  const recoveredTitle =
    model.recoveredAt === undefined
      ? undefined
      : recoveredEstimated
        ? `Limit refreshed (estimated) at ${clock(model.recoveredAt)} · awaiting verification`
        : `Limit refreshed at ${clock(model.recoveredAt)}`;
  const recoveredText = recoveredEstimated
    ? "Limit refreshed (estimated)"
    : "Limit refreshed";
  const showRecovered =
    recovered ||
    (recoveredEstimated &&
      (estimatedRetry ||
        model.detail?.includes("Estimated reset time passed") === true));
  return (
    <li className="border-b border-border/50 py-1 last:border-b-0">
      <div className="flex min-w-0 items-center gap-1.5">
        <span
          className={`size-1.5 shrink-0 rounded-full ${DOT[model.status]}`}
          aria-hidden="true"
        />
        <span
          className="min-w-0 flex-1 truncate text-xs font-medium text-foreground"
          title={`${model.name} · ${model.id} · ${source}`}
        >
          {model.name}
        </span>
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {source}
        </span>
        <span
          className={`shrink-0 text-[11px] font-medium ${LABEL[model.status]}`}
        >
          {statusLabel(model)}
        </span>
      </div>
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pl-3 text-[11px] leading-tight text-muted-foreground">
        {countsText !== "" ? (
          <span
            className="flex min-w-0 items-center gap-1.5"
            title={`${countsText}${hasRemaining && hasLimit ? " remaining" : ""}`}
          >
            <span className="whitespace-nowrap">{countsText}</span>
            {hasRemaining && hasLimit ? (
              <span
                className="h-1 w-12 overflow-hidden rounded-full bg-muted"
                aria-hidden="true"
              >
                <span
                  className="block h-full bg-foreground/50"
                  style={{ width: `${percent}%` }}
                />
              </span>
            ) : null}
          </span>
        ) : null}
        {model.local24h === undefined ? null : (
          <span
            className="whitespace-nowrap"
            title="Local OpenCode assistant messages in the last 24 hours. Activity count, not a quota."
          >
            24h · {model.local24h} replies
          </span>
        )}
        {model.localRequests24h === undefined ? null : (
          <span
            className="whitespace-nowrap"
            title="Local OpenCode generation steps in the last 24 hours, including compaction. Lower-bound activity, not a quota."
          >
            24h · {model.localRequests24h} requests
          </span>
        )}
        <span title={new Date(model.checkedAt).toLocaleString("en")}>
          Checked {clock(model.checkedAt)}
        </span>
        <span title={new Date(model.nextAt).toLocaleString("en")}>
          {dueText}
        </span>
        {showRecovered ? (
          <span
            className="text-emerald-700 dark:text-emerald-300"
            title={recoveredTitle}
          >
            {recoveredText}
            {model.recoveredAt === undefined
              ? ""
              : ` ${clock(model.recoveredAt)}`}
          </span>
        ) : null}
        {model.detail && model.source !== "local" ? (
          <span
            className="min-w-0 truncate"
            title={model.detail}
          >
            {model.detail}
          </span>
        ) : null}
      </div>
    </li>
  );
}

function UsageDisclosure({
  dismiss,
}: ExperimentalSidebarFooterDisclosureProps) {
  const usage = useUsage();
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), CLOCK_MS);
    return () => window.clearInterval(timer);
  }, []);
  const models = usage.data?.models ?? [];
  const sorted = useMemo(() => sortedModels(models), [usage.data]);
  const earliest = earliestRetry(models);
  const summary = useMemo(() => {
    return {
      available: models.filter((model) => model.status === "available").length,
      total: models.length,
    };
  }, [usage.data]);
  const serverRefreshAt = usage.data?.refreshAt;
  const cooldownEnd =
    serverRefreshAt === undefined ? cooldownUntil : serverRefreshAt;
  const refresh = () => {
    setCooldownUntil(Date.now() + REFRESH_COOLDOWN_MS);
    void usage.refresh();
  };
  const refreshDisabled = usage.refreshing || usage.data?.checking === true;
  const cooldownRemaining = Math.max(0, cooldownEnd - now);
  const refreshTitle = refreshDisabled
    ? "Checking now"
    : cooldownRemaining > 0
      ? `Retry in ${countdown(cooldownRemaining)}`
      : "Refresh";
  return (
    <section
      aria-labelledby="opencode-usage-title"
      className="w-full min-w-0 overflow-hidden rounded-lg border border-border bg-card text-card-foreground shadow-lg"
    >
      <header className="flex min-w-0 items-center gap-1.5 border-b border-border px-2 py-1">
        <h2
          id="opencode-usage-title"
          className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground"
        >
          OpenCode Usage
        </h2>
        <button
          type="button"
          className={ICON_BUTTON}
          aria-label={refreshTitle}
          title={refreshTitle}
          disabled={refreshDisabled || cooldownRemaining > 0}
          onClick={refresh}
        >
          <Icon
            name={refreshDisabled ? "LoaderCircle" : "RefreshCw"}
            className={`size-3.5 ${refreshDisabled ? "animate-spin" : ""}`}
            aria-hidden="true"
          />
        </button>
        <button
          type="button"
          className={ICON_BUTTON}
          aria-label="Close"
          title="Close"
          onClick={dismiss}
        >
          <Icon name="X" className="size-3.5" aria-hidden="true" />
        </button>
      </header>
      <div className="border-b border-border bg-muted/30 px-2 py-1 text-[11px] text-muted-foreground">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          <span>
            {summary.available} of {summary.total} free models available
          </span>
          {earliest === undefined ? null : (
            <span>Retry {clock(earliest)}</span>
          )}
          {refreshDisabled ? (
            <span className="inline-flex items-center gap-1 text-foreground">
              <Icon
                name="LoaderCircle"
                className="size-3 animate-spin"
                aria-hidden="true"
              />
              Checking
            </span>
          ) : cooldownRemaining > 0 ? (
            <span>Retry in {countdown(cooldownRemaining)}</span>
          ) : null}
        </div>
      </div>
      {usage.error && !usage.data?.checking ? (
        <p
          role="alert"
          className="mx-2 mt-1 rounded-md border border-destructive/30 bg-destructive/10 px-2 py-1 text-[11px] text-destructive"
        >
          {usage.error}
        </p>
      ) : null}
      <div className="max-h-60 overflow-y-auto px-2">
        {usage.data === null ? (
          <p
            className="flex items-center gap-2 py-2 text-xs text-muted-foreground"
            role="status"
          >
            <Icon
              name="LoaderCircle"
              className="size-3.5 animate-spin"
              aria-hidden="true"
            />
            Loading usage…
          </p>
        ) : usage.data.models.length === 0 ? (
          <p className="py-2 text-center text-xs text-muted-foreground">
            No free models reported.
          </p>
        ) : (
          <ul className="flex flex-col">
            {sorted.map((model) => (
              <ModelRow key={model.id} model={model} now={now} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

export default definePluginApp((app) => {
  app.experimental_sidebarFooter.register({
    id: "opencode-usage",
    label: "OpenCode Usage",
    icon: "opencode-usage/opencode",
    kind: "disclosure",
    component: UsageDisclosure,
  });
});

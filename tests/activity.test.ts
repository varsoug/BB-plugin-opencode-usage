import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, test } from "node:test";

import plugin from "../server.ts";

const MINUTE = 60_000;
const MODELS_URL = "https://opencode.ai/inference/v1/models";
const CHAT_URL = "https://opencode.ai/inference/openai/v1/chat/completions";
const NOW = 1_700_000_000_000;

type StoredState = Record<string, unknown>;

type SeedRow = {
  id: string;
  timeCreated: number;
  timeUpdated: number;
  data: Record<string, unknown>;
};

type Harness = {
  start(): AbortController;
  stop(controller: AbortController): Promise<void>;
  rpc: Record<string, (input: unknown) => unknown>;
  fetchCalls: Array<{ url: string }>;
  appendRows(rows: SeedRow[]): void;
  setProbe(probe: () => Response): void;
};

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const originalDb = process.env.OPENCODE_DB;
const originalTestContext = process.env.NODE_TEST_CONTEXT;
const active = new Set<AbortController>();
const tempDirs: string[] = [];

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function catalog(): Response {
  return json({
    data: [
      {
        id: "big-pickle",
        name: "Big Pickle",
        type: "chat",
        recommended_api: "chat-completions",
        api: { "chat-completions": {} },
        cost: { text: { input: { price: 0 }, output: { price: 0 } } },
      },
    ],
  });
}

function probeResponse(): Response {
  return json({ choices: [{ message: { content: "OK" } }] });
}

function fakeFetch(h: Harness, getProbe: () => () => Response): typeof globalThis.fetch {
  return async (input: string | URL | Request): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    h.fetchCalls.push({ url });
    if (url === MODELS_URL) return catalog();
    if (url === CHAT_URL) return getProbe()();
    throw new Error(`unexpected fetch: ${url}`);
  };
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function settle(): Promise<void> {
  await nextTick();
  await nextTick();
}

function noop() {}

function successRow(at: number, id = "msg-success"): SeedRow {
  return {
    id,
    timeCreated: at,
    timeUpdated: at,
    data: {
      model: { providerID: "opencode", id: "big-pickle" },
      time: { created: at, completed: at },
      finish: "stop",
      tokens: { output: 10 },
    },
  };
}

function errorRow(at: number, retryAfterMs: number, id = "msg-error"): SeedRow {
  return {
    id,
    timeCreated: at,
    timeUpdated: at,
    data: {
      model: { providerID: "opencode", id: "big-pickle" },
      time: { created: at, completed: at },
      error: { status: 429, retryAfterMs },
    },
  };
}

function seedDatabase(dbPath: string, rows: SeedRow[]): void {
  const db = new DatabaseSync(dbPath);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS session_message(id TEXT PRIMARY KEY, type TEXT, time_created INTEGER, time_updated INTEGER, data TEXT)",
    );
    const insert = db.prepare(
      "INSERT INTO session_message(id, type, time_created, time_updated, data) VALUES(?, ?, ?, ?, ?)",
    );
    for (const row of rows) {
      insert.run(
        row.id,
        "assistant",
        row.timeCreated,
        row.timeUpdated,
        JSON.stringify(row.data),
      );
    }
  } finally {
    db.close();
  }
}

async function makeHarness(
  options: { rows?: SeedRow[]; probe?: () => Response } = {},
): Promise<Harness> {
  const dir = mkdtempSync(join(tmpdir(), "bb-opencode-activity-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "opencode.db");
  seedDatabase(dbPath, options.rows ?? []);
  process.env.OPENCODE_DB = dbPath;
  process.env.NODE_TEST_CONTEXT = "activity";

  let stored: StoredState | undefined;
  let serviceStart: ((signal: AbortSignal) => unknown) | undefined;
  let dispose: () => void = noop;
  let probe: () => Response = options.probe ?? probeResponse;

  const h: Harness = {
    rpc: {},
    fetchCalls: [],
    appendRows(rows) {
      seedDatabase(dbPath, rows);
    },
    setProbe(next) {
      probe = next;
    },
    start() {
      const controller = new AbortController();
      active.add(controller);
      void serviceStart!(controller.signal);
      return controller;
    },
    async stop(controller) {
      controller.abort();
      await nextTick();
      active.delete(controller);
      dispose();
    },
  };

  globalThis.fetch = fakeFetch(h, () => probe);
  await plugin({
    settings: {
      define: () => ({
        get: async () => ({ localActivity: true, limitedFallbackMinutes: 360 }),
      }),
    },
    storage: {
      kv: {
        get: async () => stored,
        set: async (_key: string, value: StoredState) => {
          stored = value;
        },
      },
    },
    rpc: {
      register: (
        _contract: unknown,
        handlers: Record<string, (input: unknown) => unknown>,
      ) => {
        h.rpc = handlers;
      },
    },
    background: {
      service: (
        _name: string,
        service: { start(signal: AbortSignal): unknown },
      ) => {
        serviceStart = service.start;
      },
    },
    cli: { register: noop },
    onDispose(callback: () => void) {
      dispose = callback;
    },
    log: { error: noop, warn: noop, info: noop },
  } as never);

  return h;
}

function model(h: Harness): Record<string, unknown> {
  const snap = h.rpc.usage(null) as {
    models: Array<Record<string, unknown>>;
  };
  const found = snap.models.find((m) => m.id === "big-pickle");
  assert.ok(
    found,
    `big-pickle model missing from snapshot: ${JSON.stringify(snap)}`,
  );
  return found;
}

function probeCalls(h: Harness): number {
  return h.fetchCalls.filter((call) => call.url === CHAT_URL).length;
}

afterEach(async () => {
  for (const controller of [...active]) {
    controller.abort();
    await nextTick();
    active.delete(controller);
  }
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
  if (originalDb === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = originalDb;
  if (originalTestContext === undefined) delete process.env.NODE_TEST_CONTEXT;
  else process.env.NODE_TEST_CONTEXT = originalTestContext;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("activity: local 429 sets limited status, local source and resetAt", async () => {
  let now = NOW;
  Date.now = () => now;
  const retryAfterMs = 10 * MINUTE;
  const h = await makeHarness({ rows: [errorRow(now, retryAfterMs)] });
  const controller = h.start();
  await settle();

  const m = model(h);
  assert.equal(m.status, "limited");
  assert.equal(m.source, "local");
  assert.equal(m.limitKind, "unknown");
  assert.equal(m.resetAt, now + retryAfterMs);
  assert.equal(probeCalls(h), 0, "probe skipped while local limit is pending");
  await h.stop(controller);
});

test("activity: probe skipped until local reset time is due", async () => {
  let now = NOW;
  Date.now = () => now;
  const retryAfterMs = 10 * MINUTE;
  const h = await makeHarness({
    rows: [errorRow(now, retryAfterMs)],
  });
  const controller = h.start();
  await settle();

  assert.equal(probeCalls(h), 0, "no probe at start while local limit pending");
  h.rpc.refresh(null);
  await settle();
  assert.equal(probeCalls(h), 0, "refresh before resetAt skips probe");

  now = now + retryAfterMs + 1;
  h.rpc.refresh(null);
  await settle();
  assert.equal(probeCalls(h), 1, "probe runs once resetAt has passed");
  await h.stop(controller);
});

test("activity: initial local success does not record recovery", async () => {
  let now = NOW;
  Date.now = () => now;
  const h = await makeHarness({ rows: [successRow(now - MINUTE)] });
  const controller = h.start();
  await settle();

  const m = model(h);
  assert.equal(m.status, "available");
  assert.equal(m.source, "local");
  assert.equal(m.recoveredAt, undefined);
  await h.stop(controller);
});

test("activity: recent local success replaces older limit and records recovery", async () => {
  let now = NOW;
  Date.now = () => now;
  const errorAt = now - 10 * MINUTE;
  const successAt = now - MINUTE;
  const h = await makeHarness({
    rows: [errorRow(errorAt, 60 * MINUTE), successRow(successAt)],
  });
  const controller = h.start();
  await settle();

  const m = model(h);
  assert.equal(m.status, "available");
  assert.equal(m.source, "local");
  assert.equal(m.recoveredAt, successAt);
  await h.stop(controller);
});

test("activity: local24h counts assistant messages in the last day", async () => {
  let now = NOW;
  Date.now = () => now;
  const day = 24 * 60 * MINUTE;
  const h = await makeHarness({
    rows: [
      successRow(now - MINUTE, "recent-1"),
      successRow(now - 2 * MINUTE, "recent-2"),
      successRow(now - 3 * MINUTE, "recent-3"),
      successRow(now - day - MINUTE, "old-1"),
    ],
  });
  const controller = h.start();
  await settle();

  const snap = h.rpc.usage(null) as Record<string, unknown> & {
    models: Array<Record<string, unknown>>;
  };
  const m = model(h);
  assert.equal(m.local24h ?? snap.local24h, 3);
  await h.stop(controller);
});

test("activity: newer probe result is not overridden by an older local limit", async () => {
  let now = NOW;
  Date.now = () => now;
  const errorAt = now - 2 * 60 * MINUTE;
  const h = await makeHarness({
    rows: [errorRow(errorAt, MINUTE)],
  });
  const controller = h.start();
  await settle();

  const m = model(h);
  assert.equal(m.status, "available");
  assert.equal(m.source, "probe");
  assert.equal(probeCalls(h), 1, "expired local limit allows a fresh probe");
  await h.stop(controller);
});

test("activity: manual refresh respects a future local Retry-After", async () => {
  let now = NOW;
  Date.now = () => now;
  const retryAfterMs = 30 * MINUTE;
  const h = await makeHarness({
    rows: [errorRow(now, retryAfterMs)],
  });
  const controller = h.start();
  await settle();

  assert.equal(model(h).status, "limited");
  assert.equal(model(h).source, "local");
  assert.equal(probeCalls(h), 0);

  h.rpc.refresh(null);
  await settle();
  assert.equal(model(h).status, "limited", "refresh keeps local limit until resetAt");
  assert.equal(probeCalls(h), 0, "refresh does not probe before resetAt");

  now = now + retryAfterMs + MINUTE;
  h.rpc.refresh(null);
  await settle();
  assert.equal(probeCalls(h), 1, "refresh probes once Retry-After elapsed");
  assert.equal(model(h).status, "available");
  assert.equal(model(h).source, "probe");
  await h.stop(controller);
});

function limitedProbeResponse(retryAfterSeconds: number): Response {
  return new Response(JSON.stringify({ error: { message: "slow down" } }), {
    status: 429,
    headers: {
      "content-type": "application/json",
      "retry-after": String(retryAfterSeconds),
    },
  });
}

test("activity: local successes do not override a fresh probe limit inside its retry window", async () => {
  let now = NOW;
  Date.now = () => now;
  const retryAfterMs = 10 * MINUTE;
  const h = await makeHarness({
    probe: () => limitedProbeResponse(retryAfterMs / 1000),
  });
  const controller = h.start();
  await settle();

  const limited = model(h);
  assert.equal(limited.status, "limited");
  assert.equal(limited.source, "probe");
  assert.equal(limited.resetAt, now + retryAfterMs);
  assert.equal(probeCalls(h), 1);

  h.appendRows([successRow(now + MINUTE, "local-after-probe")]);
  now += 2 * MINUTE;
  h.rpc.refresh(null);
  await settle();

  assert.equal(model(h).status, "limited", "local success stays inside retry window");
  assert.equal(model(h).source, "probe");
  assert.equal(model(h).checkedAt, limited.checkedAt);
  assert.equal(model(h).resetAt, limited.resetAt);
  assert.equal(model(h).local24h, 1, "activity counts still update");
  assert.equal(probeCalls(h), 1, "refresh respects the future retry window");

  h.appendRows([successRow(now, "local-after-refresh")]);
  now += MINUTE;
  h.rpc.refresh(null);
  await settle();
  assert.equal(model(h).status, "limited");
  assert.equal(probeCalls(h), 1);
  await h.stop(controller);
});

test("activity: local success waits for an active local limit window before recovering", async () => {
  let now = NOW;
  Date.now = () => now;
  const retryAfterMs = 10 * MINUTE;
  const h = await makeHarness({ rows: [errorRow(now, retryAfterMs)] });
  const controller = h.start();
  await settle();

  const limited = model(h);
  assert.equal(limited.status, "limited");
  assert.equal(limited.source, "local");
  assert.equal(limited.resetAt, now + retryAfterMs);

  h.appendRows([successRow(now + MINUTE, "early-success")]);
  now += 2 * MINUTE;
  h.rpc.refresh(null);
  await settle();
  assert.equal(
    model(h).status,
    "limited",
    "local success inside local retry window is deferred",
  );
  assert.equal(model(h).checkedAt, limited.checkedAt);
  assert.equal(model(h).resetAt, limited.resetAt);
  assert.equal(model(h).local24h, 1);

  const recoveryAt = (limited.resetAt as number) + MINUTE;
  now = recoveryAt;
  h.appendRows([successRow(recoveryAt, "recovery")]);
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (model(h).status === "available") break;
    await delay(50);
  }

  const recovered = model(h);
  assert.equal(recovered.status, "available");
  assert.equal(recovered.source, "local");
  assert.equal(recovered.recoveredAt, recoveryAt);
  assert.equal(probeCalls(h), 0, "local recovery skips an unnecessary probe");
  await h.stop(controller);
});

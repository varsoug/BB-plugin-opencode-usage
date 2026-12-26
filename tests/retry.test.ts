import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import plugin from "../server.ts";

const MINUTE = 60_000;
const KV_KEY = "opencode-usage-state";
const MODELS_URL = "https://opencode.ai/inference/v1/models";
const CHAT_URL = "https://opencode.ai/inference/openai/v1/chat/completions";

type StoredState = Record<string, unknown>;
type ProbeMode = "limited" | "available" | "unknown";

type Harness = {
  start(): AbortController;
  stop(controller: AbortController): Promise<void>;
  stored(): StoredState | undefined;
  setStored(state: StoredState | undefined): void;
  setSettings(settings: Record<string, unknown>): void;
  rpc: Record<string, (input: unknown) => unknown>;
  probe: ProbeMode;
  retryAfter: string | null;
};

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const active = new Set<AbortController>();

function json(
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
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

function probeResponse(h: Harness): Response {
  if (h.probe === "limited") {
    return json(
      { error: { message: "slow down" } },
      429,
      h.retryAfter === null ? {} : { "retry-after": h.retryAfter },
    );
  }
  if (h.probe === "unknown") throw new Error("offline");
  return json({ choices: [{ message: { content: "OK" } }] });
}

function fakeFetch(h: Harness): typeof globalThis.fetch {
  return async (input: string | URL | Request): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url === MODELS_URL) return catalog();
    if (url === CHAT_URL) return probeResponse(h);
    throw new Error(`unexpected fetch: ${url}`);
  };
}

function nextTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function noop() {}

async function makeHarness(
  initialState: StoredState | undefined,
  options: {
    settings?: Record<string, unknown>;
    probe?: ProbeMode;
    retryAfter?: string | null;
  } = {},
): Promise<Harness> {
  let stored = initialState;
  let settings = { limitedFallbackMinutes: 360, ...options.settings };
  let serviceStart: ((signal: AbortSignal) => unknown) | undefined;
  let dispose: () => void = noop;

  const h: Harness = {
    probe: options.probe ?? "limited",
    retryAfter: options.retryAfter === undefined ? "3600" : options.retryAfter,
    rpc: {},
    setStored(state) {
      stored = state;
    },
    setSettings(next) {
      settings = { ...settings, ...next };
    },
    stored() {
      return stored;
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

  globalThis.fetch = fakeFetch(h);
  await plugin({
    settings: {
      define: () => ({ get: async () => settings }),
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

function result(h: Harness): {
  models: Array<Record<string, unknown>>;
  checking: boolean;
} {
  return h.rpc.usage(null) as {
    models: Array<Record<string, unknown>>;
    checking: boolean;
  };
}

async function settle(): Promise<void> {
  await nextTick();
}

afterEach(async () => {
  for (const controller of [...active]) {
    controller.abort();
    await nextTick();
    active.delete(controller);
  }
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
});

test("server retry: exact nextAt, persistence, direct recovery, and recovery after unknown", async () => {
  let now = 1_700_000_000_000;
  Date.now = () => now;

  const h = await makeHarness(undefined, { retryAfter: "3600" });
  const first = h.start();
  await settle();

  let model = result(h).models[0];
  assert.equal(model.status, "limited");
  assert.equal(model.resetAt, now + 3_600_000);
  assert.equal(model.nextAt, now + 3_600_000);
  assert.deepEqual(h.stored(), { models: [model], lastRefreshAt: 0 });
  await h.stop(first);

  const persisted = h.stored()!;
  const beforeDue = await makeHarness(persisted, { retryAfter: "3600" });
  const before = beforeDue.start();
  await settle();
  assert.equal(result(beforeDue).models[0].nextAt, now + 3_600_000);
  assert.equal(beforeDue.stored(), persisted);
  await beforeDue.stop(before);

  now += 3_600_000;
  const due = await makeHarness(persisted, { retryAfter: "3600" });
  const atDue = due.start();
  await settle();
  model = result(due).models[0];
  assert.equal(model.status, "limited");
  assert.equal(model.resetAt, now + 3_600_000);
  assert.equal(model.nextAt, now + 3_600_000);
  await due.stop(atDue);

  const withoutHeader = await makeHarness(undefined, { retryAfter: null });
  const noHeader = withoutHeader.start();
  await settle();
  model = result(withoutHeader).models[0];
  assert.equal(model.status, "limited");
  assert.equal(model.resetAt, undefined);
  assert.equal(model.nextAt, now + 360 * MINUTE);
  await withoutHeader.stop(noHeader);

  const direct = await makeHarness(h.stored(), { probe: "available" });
  const directController = direct.start();
  await settle();
  model = result(direct).models[0];
  assert.equal(model.status, "available");
  assert.equal(model.recoveredAt, now);
  assert.equal(model.nextAt, now + 60 * MINUTE);
  await direct.stop(directController);

  const unknownState = {
    models: [
      {
        id: "big-pickle",
        name: "Big Pickle",
        status: "limited",
        resetAt: now - MINUTE,
        checkedAt: now - MINUTE,
        nextAt: now - MINUTE,
      },
    ],
    lastRefreshAt: 0,
  };
  const afterUnknown = await makeHarness(unknownState, { probe: "unknown" });
  const unknownController = afterUnknown.start();
  await settle();
  model = result(afterUnknown).models[0];
  assert.equal(model.status, "unknown");
  assert.equal(model.pending, true);
  assert.equal(model.nextAt, now + 15 * MINUTE);
  assert.match(
    model.detail,
    /^Estimated reset time passed\. Availability unconfirmed\./,
  );
  await afterUnknown.stop(unknownController);

  now += 15 * MINUTE;
  const recovered = await makeHarness(afterUnknown.stored(), {
    probe: "available",
  });
  const recoveredController = recovered.start();
  await settle();
  model = result(recovered).models[0];
  assert.equal(model.status, "available");
  assert.equal(model.recoveredAt, now);
  assert.equal(model.nextAt, now + 60 * MINUTE);
  assert.equal(model.pending, undefined);
  await recovered.stop(recoveredController);
});

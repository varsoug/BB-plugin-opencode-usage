import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

import plugin, { type UsageResult } from "../server.ts";

const KV_KEY = "opencode-usage-state";
const MODELS_URL = "https://opencode.ai/inference/v1/models";
const CHAT_URL = "https://opencode.ai/inference/openai/v1/chat/completions";
const RESPONSES_URL = "https://opencode.ai/inference/openai/v1/responses";
const SYSTEMONE_URL = "https://opencode.ai/inference/systemone/v1/systemone";
const MINUTE = 60_000;

type Api = "chat-completions" | "responses" | "systemone";

type ModelOptions = {
  id: string;
  api?: Api;
  cost?: { input: number; output: number };
};

type ResponseSpec = {
  status?: number;
  headers?: Record<string, string>;
  body?: unknown;
};

type FetchState = {
  calls: Array<{ url: string; init?: RequestInit }>;
  probe: (id: string, api: Api) => ResponseSpec | Error;
  discovery: () => ResponseSpec | Error;
};

function freeCatalog(models: ModelOptions[]): Record<string, unknown> {
  return {
    object: "list",
    data: models.map((model) => {
      const api = model.api ?? "chat-completions";
      const cost = model.cost ?? { input: 0, output: 0 };
      return {
        id: model.id,
        name: `Catalog ${model.id}`,
        type: "chat",
        recommended_api: api,
        api: { [api]: { base_url: "https://opencode.ai/inference/openai/v1" } },
        cost: {
          text: {
            input: { price: cost.input },
            output: { price: cost.output },
          },
        },
      };
    }),
  };
}

function response(spec: ResponseSpec): Response {
  return new Response(JSON.stringify(spec.body ?? { choices: [] }), {
    status: spec.status ?? 200,
    headers: { "content-type": "application/json", ...spec.headers },
  });
}

function installFetch(state: FetchState): void {
  mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    state.calls.push({ url, init });

    if (url === MODELS_URL) {
      const result = state.discovery();
      if (result instanceof Error) throw result;
      return response(result);
    }

    const api: Api =
      url === CHAT_URL
        ? "chat-completions"
        : url === RESPONSES_URL
          ? "responses"
          : url === SYSTEMONE_URL
            ? "systemone"
            : "chat-completions";
    let id = "";
    try {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        model?: unknown;
      };
      id = typeof body.model === "string" ? body.model : "";
    } catch {
      id = "";
    }
    const result = state.probe(id, api);
    if (result instanceof Error) throw result;
    return response(result);
  });
}

async function waitForSnapshot(
  read: () => Promise<UsageResult>,
  predicate: (snapshot: UsageResult) => boolean,
): Promise<UsageResult> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const snapshot = await read();
    if (predicate(snapshot)) return snapshot;
    await delay(5);
  }
  throw new Error("timed out waiting for usage snapshot");
}

async function settleAfterFetch(
  state: FetchState,
  expectedCalls: number,
  read: () => Promise<UsageResult>,
): Promise<void> {
  await waitForSnapshot(read, () => state.calls.length >= expectedCalls);
  await waitForSnapshot(read, (snapshot) => !snapshot.checking);
}

describe("plugin scheduling and persistence", () => {
  let hosts: Array<{ lifecycle: { dispose(): Promise<void> } }>;

  beforeEach(() => {
    hosts = [];
  });

  afterEach(async () => {
    mock.restoreAll();
    for (const host of hosts.reverse()) await host.lifecycle.dispose();
  });

  async function load(
    options: {
      stored?: unknown;
      discovery?: () => ResponseSpec | Error;
      probe?: (id: string, api: Api) => ResponseSpec | Error;
      settings?: Record<string, number>;
    } = {},
  ) {
    const state: FetchState = {
      calls: [],
      discovery:
        options.discovery ??
        (() => ({ body: freeCatalog([{ id: "big-pickle" }]) })),
      probe: options.probe ?? (() => ({ body: { choices: [] } })),
    };
    installFetch(state);
    const host = createFakePluginHost({
      pluginId: "opencode-usage",
      settings: options.settings,
    });
    if (options.stored !== undefined) {
      await host.bb.storage.kv.set(KV_KEY, options.stored);
    }
    await plugin(host.bb);
    hosts.push(host.harness);
    return { host, state };
  }

  it("registers a background service and read-only RPC surface", async () => {
    const { host } = await load();

    assert.deepEqual(host.harness.inspection.registrations.rpcMethods.sort(), [
      "refresh",
      "usage",
    ]);
    assert.deepEqual(
      host.harness.inspection.registrations.services.map(
        (service) => service.name,
      ),
      ["usage-monitor"],
    );

    const initial = (await host.harness.behavior.callRpc(
      "usage",
      null,
    )) as UsageResult;
    assert.deepEqual(initial, { models: [], checking: false });
  });

  it("checks due models, persists state, and schedules the next check by status", async () => {
    const now = Date.now();
    const { host, state } = await load({
      stored: {
        lastRefreshAt: 0,
        models: [
          {
            id: "big-pickle",
            name: "Catalog big-pickle",
            status: "available",
            checkedAt: now - 2 * MINUTE,
            nextAt: now - MINUTE,
          },
          {
            id: "iceman-free",
            name: "Catalog iceman-free",
            status: "limited",
            checkedAt: now - MINUTE,
            nextAt: now - MINUTE,
          },
        ],
      },
      discovery: () => ({
        body: freeCatalog([{ id: "big-pickle" }, { id: "iceman-free" }]),
      }),
      probe: (id) => {
        if (id === "big-pickle") {
          return {
            status: 200,
            headers: {
              "x-ratelimit-remaining-requests": "42",
              "x-ratelimit-limit-requests": "60",
            },
            body: { choices: [] },
          };
        }
        return {
          status: 429,
          headers: { "retry-after": "120" },
          body: { error: { message: "slow down" } },
        };
      },
    });

    const service = host.harness.behavior.runService("usage-monitor");
    await settleAfterFetch(
      state,
      3,
      () =>
        host.harness.behavior.callRpc("usage", null) as Promise<UsageResult>,
    );

    const snapshot = (await host.harness.behavior.callRpc(
      "usage",
      null,
    )) as UsageResult;
    const available = snapshot.models.find(
      (model) => model.id === "big-pickle",
    )!;
    const limited = snapshot.models.find(
      (model) => model.id === "iceman-free",
    )!;

    assert.equal(available.status, "available");
    assert.equal(available.remaining, 42);
    assert.equal(available.limit, 60);
    assert.ok(available.nextAt >= available.checkedAt + 59 * MINUTE);
    assert.equal(limited.status, "limited");
    assert.ok(limited.nextAt >= limited.checkedAt + 110_000);
    assert.ok(limited.nextAt <= limited.checkedAt + 121_000);

    const stored = await host.bb.storage.kv.get<any>(KV_KEY);
    assert.equal(
      stored.models.find((model: any) => model.id === "big-pickle").status,
      "available",
    );
    assert.equal(
      stored.models.find((model: any) => model.id === "iceman-free").status,
      "limited",
    );

    assert.equal(
      state.calls.filter((call) => call.url !== MODELS_URL).length,
      2,
    );
    service.controller.abort();
    await service.done;
  });

  it("marks network failures unknown and schedules a 15-minute retry", async () => {
    const now = Date.now();
    const { host, state } = await load({
      stored: {
        lastRefreshAt: 0,
        models: [
          {
            id: "big-pickle",
            name: "Catalog big-pickle",
            status: "available",
            checkedAt: now - 2 * MINUTE,
            nextAt: now - MINUTE,
          },
        ],
      },
      probe: () => new Error("socket closed"),
    });

    host.harness.behavior.runService("usage-monitor");
    const snapshot = await waitForSnapshot(
      () =>
        host.harness.behavior.callRpc("usage", null) as Promise<UsageResult>,
      (value) => value.models.some((model) => model.status === "unknown"),
    );
    const model = snapshot.models[0];

    assert.equal(model.detail, "socket closed");
    assert.ok(model.nextAt >= model.checkedAt + 15 * MINUTE);
    assert.ok(model.nextAt <= model.checkedAt + 15 * MINUTE);
    assert.equal(state.calls.length, 2);
  });

  it("records recovery after a limited model succeeds again", async () => {
    const now = Date.now();
    const { host, state } = await load({
      stored: {
        lastRefreshAt: 0,
        models: [
          {
            id: "big-pickle",
            name: "Catalog big-pickle",
            status: "limited",
            resetAt: now - MINUTE,
            checkedAt: now - 5 * MINUTE,
            nextAt: now - MINUTE,
          },
        ],
      },
      probe: () => ({ status: 200, body: { choices: [] } }),
    });

    host.harness.behavior.runService("usage-monitor");
    const snapshot = await waitForSnapshot(
      () =>
        host.harness.behavior.callRpc("usage", null) as Promise<UsageResult>,
      (value) => value.models.some((model) => model.recoveredAt !== undefined),
    );
    const model = snapshot.models[0];

    assert.equal(model.status, "available");
    assert.equal(model.recoveredAt, model.checkedAt);
    assert.ok(model.nextAt >= model.checkedAt + 59 * MINUTE);

    const stored = await host.bb.storage.kv.get<any>(KV_KEY);
    assert.equal(stored.models[0].recoveredAt, model.checkedAt);
    assert.equal(state.calls.length, 2);
  });

  it("refreshes manually at most once per minute", async () => {
    const { host, state } = await load();

    const first = (await host.harness.behavior.callRpc(
      "refresh",
      null,
    )) as UsageResult;
    assert.equal(first.checking, true);
    await settleAfterFetch(
      state,
      2,
      () =>
        host.harness.behavior.callRpc("usage", null) as Promise<UsageResult>,
    );

    const cached = (await host.harness.behavior.callRpc(
      "refresh",
      null,
    )) as UsageResult;
    assert.equal(cached.checking, false);
    assert.equal(state.calls.length, 2);
  });

  it("restores persisted state on reload", async () => {
    const now = Date.now();
    const stored = {
      lastRefreshAt: now,
      models: [
        {
          id: "big-pickle",
          name: "Catalog big-pickle",
          status: "available",
          checkedAt: now,
          nextAt: now + 30 * MINUTE,
        },
      ],
    };
    const { host } = await load({ stored });

    const snapshot = (await host.harness.behavior.callRpc(
      "usage",
      null,
    )) as UsageResult;
    assert.equal(snapshot.models[0].id, "big-pickle");
    assert.equal(snapshot.models[0].nextAt, now + 30 * MINUTE);
  });
});

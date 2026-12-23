import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it, mock } from "node:test";

import { discover, probe } from "../zen.ts";

type FetchCall = { url: string; init?: RequestInit };

const MODELS_URL = "https://opencode.ai/inference/v1/models";
const CHAT_URL = "https://opencode.ai/inference/openai/v1/chat/completions";
const RESPONSES_URL = "https://opencode.ai/inference/openai/v1/responses";
const SYSTEMONE_URL = "https://opencode.ai/inference/systemone/v1/systemone";

function freeModel(
  id: string,
  name: string,
  api: "chat-completions" | "responses" | "systemone" = "chat-completions",
): Record<string, unknown> {
  return {
    id,
    name,
    recommended_api: api,
    api: { [api]: { base_url: "https://opencode.ai/inference/openai/v1" } },
    cost: { text: { input: { price: 0 }, output: { price: 0 } } },
  };
}

function paidModel(): Record<string, unknown> {
  return {
    id: "claude-fable-5",
    name: "Claude Fable 5",
    recommended_api: "messages",
    api: {
      messages: { base_url: "https://opencode.ai/inference/anthropic/v1" },
    },
    cost: { text: { input: { price: 10 }, output: { price: 50 } } },
  };
}

const catalog = {
  object: "list",
  data: [
    freeModel("big-pickle", "Big Pickle"),
    freeModel("mimo-v2.6-flash-free", "MiMo-V2.6-Flash Free"),
    freeModel("deepseek-v4.1-flash-free", "DeepSeek V4.1 Flash 1214 Free"),
    freeModel("iceman-free", "Iceman Free"),
    freeModel("jev-1.13-free", "Jev 1.13 Free", "systemone"),
    paidModel(),
  ],
};

function jsonResponse(
  body: unknown,
  init: {
    status?: number;
    headers?: Record<string, string>;
    rawBody?: string;
  } = {},
): Response {
  return new Response(init.rawBody ?? JSON.stringify(body), {
    status: init.status ?? 200,
    headers: init.headers ?? { "content-type": "application/json" },
  });
}

function installFetch(
  handler: (call: FetchCall) => Promise<Response> | Response,
) {
  const calls: FetchCall[] = [];
  const replacement = mock.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler({ url, init });
  });
  mock.method(globalThis, "fetch", replacement);
  return { calls, replacement };
}

describe("zen", () => {
  beforeEach(() => {
    assert.equal(typeof globalThis.fetch, "function");
  });

  afterEach(() => {
    mock.restoreAll();
  });

  it("discovers only free models and records their probe API", async () => {
    const { calls } = installFetch(({ url }) => {
      if (url === MODELS_URL) return jsonResponse(catalog);
      return jsonResponse({ choices: [] });
    });

    const models = await discover();

    assert.deepEqual(
      models.map((model) => model.id),
      [
        "big-pickle",
        "mimo-v2.6-flash-free",
        "deepseek-v4.1-flash-free",
        "iceman-free",
        "jev-1.13-free",
      ],
    );
    assert.deepEqual(models[1], {
      id: "mimo-v2.6-flash-free",
      name: "MiMo-V2.6-Flash Free",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init?.redirect, "error");

    const systemone = await probe("jev-1.13-free");
    assert.equal(systemone.status, "available");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, SYSTEMONE_URL);
    assert.equal(calls[1].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), {
      model: "jev-1.13-free",
      state: "OK",
      questions: { ok: { type: "noul", instructions: "Is the state OK?" } },
    });
  });

  it("probes a discovered free model with the catalog's recommended API", async () => {
    const { calls } = installFetch(({ url }) => {
      if (url === MODELS_URL) return jsonResponse(catalog);
      return jsonResponse({ choices: [{ message: { content: "OK" } }] });
    });

    await discover();
    const result = await probe("mimo-v2.6-flash-free");

    assert.deepEqual(result, { status: "available" });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, CHAT_URL);
    assert.equal(calls[1].init?.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[1].init?.body)), {
      model: "mimo-v2.6-flash-free",
      messages: [{ role: "user", content: "Reply OK" }],
      max_tokens: 16,
    });
  });

  it("maps 429 Retry-After and rate-limit headers to a limited result", async () => {
    installFetch(({ url }) => {
      if (url === MODELS_URL) return jsonResponse(catalog);
      return jsonResponse(
        { error: { message: "slow down" } },
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": "45",
            "x-ratelimit-remaining-requests": "0",
            "x-ratelimit-limit-requests": "60",
          },
        },
      );
    });

    await discover();
    const before = Date.now();
    const result = await probe("big-pickle");
    const after = Date.now();

    assert.equal(result.status, "limited");
    assert.equal(result.remaining, 0);
    assert.equal(result.limit, 60);
    assert.ok(result.resetAt !== undefined);
    assert.ok(result.resetAt >= before + 45_000);
    assert.ok(result.resetAt <= after + 45_000);
  });

  it("reports network failures and malformed successful responses as unknown", async () => {
    installFetch(({ url }) => {
      if (url === MODELS_URL) return jsonResponse(catalog);
      throw new Error("socket closed");
    });

    await discover();
    assert.deepEqual(await probe("big-pickle"), {
      status: "unknown",
      detail: "socket closed",
    });

    mock.restoreAll();
    installFetch(({ url }) => {
      if (url === MODELS_URL) return jsonResponse(catalog);
      return jsonResponse({}, { rawBody: "not json" });
    });
    await discover();
    assert.deepEqual(await probe("big-pickle"), {
      status: "unknown",
      detail: "invalid response",
    });
  });
});

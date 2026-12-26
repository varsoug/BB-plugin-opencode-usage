import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { discover, probe } from "../zen.ts";

type FetchCall = { url: string; init?: RequestInit };

const originalFetch = globalThis.fetch;
const calls: FetchCall[] = [];

function response(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

function stubFetch(
  handler: (call: FetchCall) => Response | Promise<Response>,
): void {
  globalThis.fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const call = {
      url:
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      init,
    };
    calls.push(call);
    return handler(call);
  };
}

function resetCalls(): void {
  calls.length = 0;
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetCalls();
});

function modelEntry(
  id: string,
  name: string,
  api: string,
  price: number | null = 0,
) {
  return {
    id,
    name,
    type: "chat",
    recommended_api: api,
    api: {
      [api]: {
        url: `https://example.invalid/${api}`,
      },
    },
    cost: {
      text: {
        input: { price },
        output: { price },
      },
    },
  };
}

async function discoverModels(entries: unknown[]): Promise<void> {
  resetCalls();
  stubFetch(() => response({ data: entries }));
  await discover();
}

test("discover filters zero-price dynamic models including Big Pickle and rejects missing cost", async () => {
  const dynamic = modelEntry("big-pickle", "Big Pickle", "responses");
  dynamic.cost.text.input.price = 0.0000001;
  const paid = modelEntry("paid-model", "Paid Model", "chat-completions", 0.01);
  const noCost = modelEntry("no-cost", "No Cost", "responses");
  delete (noCost as Record<string, unknown>).cost;

  await discoverModels([
    modelEntry("a", "Model A", "chat-completions"),
    dynamic,
    paid,
    noCost,
    modelEntry("b", "Model B", "responses"),
  ]);

  assert.deepEqual(await discover(), [
    { id: "a", name: "Model A" },
    { id: "b", name: "Model B" },
  ]);
  assert.equal(calls[0]?.url, "https://opencode.ai/inference/v1/models");
});

test("all three probe APIs send their exact payloads and request headers", async () => {
  await discoverModels([
    modelEntry("chat", "Chat", "chat-completions"),
    modelEntry("resp", "Responses", "responses"),
    modelEntry("sys", "System One", "systemone"),
  ]);

  const expectedPayloads = {
    "https://opencode.ai/inference/openai/v1/chat/completions": {
      model: "chat",
      messages: [{ role: "user", content: "Reply OK" }],
      max_tokens: 16,
    },
    "https://opencode.ai/inference/openai/v1/responses": {
      model: "resp",
      input: "Reply OK",
      max_output_tokens: 16,
    },
    "https://opencode.ai/inference/systemone/v1/systemone": {
      model: "sys",
      state: "OK",
      questions: {
        ok: { type: "noul", instructions: "Is the state OK?" },
      },
    },
  };

  for (const [url, expectedPayload] of Object.entries(expectedPayloads)) {
    resetCalls();
    stubFetch(() => response({ output: [], error: null }));
    assert.deepEqual(await probe(String(expectedPayload.model)), {
      status: "available",
    });

    const call = calls[0];
    assert.equal(call?.url, url);
    assert.equal(call?.init?.method, "POST");
    assert.deepEqual(
      Object.fromEntries(Object.entries(call?.init?.headers ?? {})),
      {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
    );
    assert.deepEqual(JSON.parse(String(call?.init?.body)), expectedPayload);
  }
});

test("success validation accepts Responses API with error null and rejects non-null error", async () => {
  await discoverModels([modelEntry("m", "Model", "responses")]);

  resetCalls();
  stubFetch(() => response({ id: "resp_1", output: [], error: null }));
  assert.deepEqual(await probe("m"), { status: "available" });

  resetCalls();
  stubFetch(() =>
    response({ id: "resp_2", output: [], error: { message: "bad" } }),
  );
  assert.deepEqual(await probe("m"), {
    status: "unknown",
    detail: "invalid response",
  });
});

test("429 Retry-After values are validated without fake remaining or limit counts", async () => {
  await discoverModels([modelEntry("m", "Model", "responses")]);

  const now = Date.now();
  resetCalls();
  stubFetch(() =>
    response(
      { error: { message: "slow down" } },
      {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "0",
          "x-ratelimit-remaining-requests": "0",
          "x-ratelimit-limit-requests": "10",
        },
      },
    ),
  );
  const valid = await probe("m");
  assert.equal(valid.status, "limited");
  assert.ok(
    valid.resetAt !== undefined &&
      valid.resetAt >= now &&
      valid.resetAt <= Date.now() + 1000,
  );
  assert.equal(valid.remaining, 0);
  assert.equal(valid.limit, 10);

  for (const retryAfter of ["99999999999999999999"]) {
    resetCalls();
    stubFetch(() =>
      response(
        { error: { message: "slow down" } },
        {
          status: 429,
          headers: {
            "content-type": "application/json",
            "retry-after": retryAfter,
          },
        },
      ),
    );
    assert.deepEqual(await probe("m"), { status: "limited" });
  }
});

test("retry-after-ms takes precedence over Retry-After and clamps negative delays", async () => {
  await discoverModels([modelEntry("m", "Model", "responses")]);

  resetCalls();
  stubFetch(() =>
    response(
      { error: { message: "slow down" } },
      {
        status: 429,
        headers: { "retry-after-ms": "2500", "retry-after": "60" },
      },
    ),
  );
  const before = Date.now();
  const milliseconds = await probe("m");
  const after = Date.now();
  assert.ok(milliseconds.resetAt !== undefined);
  assert.ok(milliseconds.resetAt >= before + 2500);
  assert.ok(milliseconds.resetAt <= after + 2500);

  for (const headers of [
    { "retry-after-ms": "-500", "retry-after": "60" },
    { "retry-after": "-1" },
  ]) {
    resetCalls();
    stubFetch(() =>
      response({ error: { message: "slow down" } }, { status: 429, headers }),
    );
    const beforeNegative = Date.now();
    const negative = await probe("m");
    const afterNegative = Date.now();
    assert.ok(negative.resetAt !== undefined);
    assert.ok(negative.resetAt >= beforeNegative);
    assert.ok(negative.resetAt <= afterNegative);
  }
});

test("invalid retry-after-ms falls back to compatible seconds and HTTP dates", async () => {
  await discoverModels([modelEntry("m", "Model", "responses")]);

  for (const milliseconds of ["invalid", "Infinity", ""]) {
    resetCalls();
    stubFetch(() =>
      response(
        { error: { message: "slow down" } },
        {
          status: 429,
          headers: { "retry-after-ms": milliseconds, "retry-after": "3" },
        },
      ),
    );
    const before = Date.now();
    const result = await probe("m");
    const after = Date.now();
    assert.ok(result.resetAt !== undefined);
    assert.ok(result.resetAt >= before + 3000);
    assert.ok(result.resetAt <= after + 3000);
  }

  const date = new Date(Date.now() + 60_000).toUTCString();
  resetCalls();
  stubFetch(() =>
    response(
      { error: { message: "slow down" } },
      {
        status: 429,
        headers: { "retry-after-ms": "invalid", "retry-after": date },
      },
    ),
  );
  assert.equal((await probe("m")).resetAt, Date.parse(date));
});

test("probe returns unknown on network failure", async () => {
  await discoverModels([modelEntry("m", "Model", "chat-completions")]);

  resetCalls();
  stubFetch(() => {
    throw new Error("socket exploded");
  });
  assert.deepEqual(await probe("m"), {
    status: "unknown",
    detail: "socket exploded",
  });
});

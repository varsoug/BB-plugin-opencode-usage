import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { discover, probe } from "../zen.ts";

const originalFetch = globalThis.fetch;

function response(body: unknown, init?: ResponseInit): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
    ...init,
  });
}

async function stubModel(handler: () => Response): Promise<void> {
  globalThis.fetch = async (
    input: string | URL | Request,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    if (url === "https://opencode.ai/inference/v1/models") {
      return response({
        data: [
          {
            id: "m",
            name: "Model",
            type: "chat",
            recommended_api: "responses",
            api: { responses: { url: "https://example.invalid/responses" } },
            cost: { text: { input: { price: 0 }, output: { price: 0 } } },
          },
        ],
      });
    }
    return handler();
  };
  await discover();
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("429 FreeUsageLimitError stays limited without claiming quota exhaustion", async () => {
  await stubModel(() =>
    response(
      {
        error: {
          type: "FreeUsageLimitError",
          message: "Free usage limit reached. Free models work in OpenCode",
        },
      },
      { status: 429 },
    ),
  );

  const result = await probe("m");
  assert.equal(result.status, "limited");
  assert.equal(
    result.detail,
    "Free request rejected; quota exhaustion and OpenCode-client validation are indistinguishable from this probe.",
  );
  assert.equal("quotaExhausted" in result, false);
  assert.ok(!result.detail?.includes("Free models work in OpenCode"));
});

test("429 free-limit text is ambiguous from an anonymous probe", async () => {
  for (const message of [
    "Free usage limit reached",
    "Your free usage limit exceeded for today",
  ]) {
    await stubModel(() =>
      response({ error: { message } }, { status: 429 }),
    );
    const result = await probe("m");
    assert.equal(result.status, "limited");
    assert.equal(
      result.detail,
      "Free request rejected; quota exhaustion and OpenCode-client validation are indistinguishable from this probe.",
    );
    assert.equal("quotaExhausted" in result, false);
  }
});

test("bare 429 without Retry-After keeps limited status and adds safe throttle detail", async () => {
  await stubModel(() => response({}, { status: 429 }));
  assert.deepEqual(await probe("m"), {
    status: "limited",
    detail: "Service throttled the request. Free quota unknown.",
  });

  await stubModel(() =>
    response({ error: { message: "slow down" } }, { status: 429 }),
  );
  assert.deepEqual(await probe("m"), {
    status: "limited",
    detail: "Service throttled the request. Free quota unknown.",
  });
});

test("generic 429 with Retry-After keeps existing response shape", async () => {
  await stubModel(() =>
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

  const result = await probe("m");
  assert.equal(result.status, "limited");
  assert.ok(result.resetAt !== undefined);
  assert.equal(result.remaining, 0);
  assert.equal(result.limit, 10);
  assert.equal(result.detail, undefined);
  assert.equal("quotaExhausted" in result, false);
});

test("OpenCode-only and FreeTier 429s become unknown with safe detail", async () => {
  for (const body of [
    { error: { message: "This model is only usable within OpenCode" } },
    { error: { message: "Requires an OpenCode client" } },
    { error: { type: "FreeTierError", message: "Sign in to continue" } },
  ]) {
    await stubModel(() => response(body, { status: 429 }));
    const result = await probe("m");
    assert.equal(result.status, "unknown");
    assert.equal(result.detail, "Service requires the OpenCode client. Free quota unknown.");
    assert.equal("quotaExhausted" in result, false);
  }
});

test("429 never leaks raw marketing detail", async () => {
  const marketing =
    "Upgrade to Pro today for unlimited access! Visit opencode.ai/pro pricing";
  await stubModel(() =>
    response(
      { error: { type: "FreeUsageLimitError", message: marketing } },
      { status: 429 },
    ),
  );
  const quota = await probe("m");
  assert.ok(!JSON.stringify(quota).includes("Upgrade to Pro"));

  await stubModel(() =>
    response({ error: { message: marketing } }, { status: 429 }),
  );
  const throttled = await probe("m");
  assert.ok(!JSON.stringify(throttled).includes("Upgrade to Pro"));
});

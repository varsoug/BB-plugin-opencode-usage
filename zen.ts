export type ZenModel = {
  id: string;
  name: string;
};

export type ZenProbeStatus = "available" | "limited" | "unknown";

export type ZenProbeResult = {
  status: ZenProbeStatus;
  resetAt?: number;
  remaining?: number;
  limit?: number;
  detail?: string;
};

const THROTTLE_DETAIL = "Service throttled the request. Free quota unknown.";
const FREE_REJECTION_DETAIL =
  "Free request rejected; quota exhaustion and OpenCode-client validation are indistinguishable from this probe.";

const MODELS_URL = "https://opencode.ai/inference/v1/models";
const CHAT_COMPLETIONS_URL =
  "https://opencode.ai/inference/openai/v1/chat/completions";
const RESPONSES_URL = "https://opencode.ai/inference/openai/v1/responses";
const SYSTEMONE_URL = "https://opencode.ai/inference/systemone/v1/systemone";
const REQUEST_TIMEOUT_MS = 12_000;
const MAX_ERROR_DETAIL = 300;

type Api = "chat-completions" | "responses" | "systemone";

const API_URLS: Readonly<Record<Api, string>> = {
  "chat-completions": CHAT_COMPLETIONS_URL,
  responses: RESPONSES_URL,
  systemone: SYSTEMONE_URL,
};

const recommendedApis = new Map<string, Api>();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isApi(value: unknown): value is Api {
  return (
    value === "chat-completions" ||
    value === "responses" ||
    value === "systemone"
  );
}

function isFree(entry: Record<string, unknown>): boolean {
  const cost = entry.cost;
  if (!isRecord(cost)) return false;
  const text = cost.text;
  if (!isRecord(text)) return false;
  const input = text.input;
  const output = text.output;
  if (!isRecord(input) || !isRecord(output)) return false;
  return input.price === 0 && output.price === 0;
}

function issue(response: Response): string {
  return response.status === 429 ? "rate limited" : `HTTP ${response.status}`;
}

async function readText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return "";
  }
}

async function request(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      ...init?.headers,
    },
  });
}

function clampReset(timestamp: number, now: number): number | undefined {
  return Number.isFinite(timestamp) && timestamp <= 8640000000000000
    ? Math.max(timestamp, now)
    : undefined;
}

function parseRetryAfter(value: string | null, now: number): number | undefined {
  if (!value) return undefined;
  const text = value.trim();
  const timestamp = /^-?\d+$/.test(text)
    ? now + Number(text) * 1000
    : /^[A-Za-z]{3}, /.test(text)
      ? Date.parse(text)
      : NaN;
  return clampReset(timestamp, now);
}

function retryAt(headers: Headers): number | undefined {
  const now = Date.now();
  const milliseconds = headers.get("retry-after-ms")?.trim();
  if (milliseconds) {
    const parsed = Number(milliseconds);
    if (Number.isFinite(parsed)) return clampReset(now + parsed, now);
  }
  return parseRetryAfter(headers.get("retry-after"), now);
}

function readLimit(value: string | null): number | undefined {
  if (value === null) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function firstHeader(headers: Headers, names: string[]): string | null {
  for (const name of names) {
    const value = headers.get(name);
    if (value !== null && value.trim()) return value;
  }
  return null;
}

function limitHeaders(response: Response): {
  remaining?: number;
  limit?: number;
} {
  const remaining = readLimit(
    firstHeader(response.headers, [
      "x-ratelimit-remaining-requests",
      "x-ratelimit-remaining",
    ]),
  );
  const limit = readLimit(
    firstHeader(response.headers, [
      "x-ratelimit-limit-requests",
      "x-ratelimit-limit",
    ]),
  );
  return {
    ...(remaining === undefined ? {} : { remaining }),
    ...(limit === undefined ? {} : { limit }),
  };
}

function errorDetail(body: string): string | undefined {
  if (!body) return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) return body.slice(0, MAX_ERROR_DETAIL);
    const error = isRecord(parsed.error) ? parsed.error : parsed;
    const message = error.message ?? error.type;
    return typeof message === "string"
      ? message.slice(0, MAX_ERROR_DETAIL)
      : undefined;
  } catch {
    return body.slice(0, MAX_ERROR_DETAIL);
  }
}

function errorText(body: string): {
  type: string;
  message: string;
  error?: Record<string, unknown>;
} {
  let type = "";
  let message = "";
  let error: Record<string, unknown> | undefined;
  if (body) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (isRecord(parsed)) {
        error = isRecord(parsed.error) ? parsed.error : parsed;
        type = typeof error.type === "string" ? error.type : "";
        message = typeof error.message === "string" ? error.message : "";
        if (!message && !type) message = body;
      } else {
        message = body;
      }
    } catch {
      message = body;
    }
  }
  return { type: type.trim().toLowerCase(), message: message.trim(), error };
}

function hasFreeQuotaEvidence(text: {
  type: string;
  message: string;
}): boolean {
  if (text.type === "freeusagelimiterror") return true;
  const message = text.message.toLowerCase();
  return (
    /free\s+usage\s+limit\s+(?:reached|exceeded)/.test(message) ||
    /free\s+(?:tier\s+)?(?:quota|limit)\s+(?:reached|exceeded)/.test(message)
  );
}

function isOpenCodeOnlyError(text: {
  type: string;
  message: string;
  error?: Record<string, unknown>;
}): boolean {
  const type = text.type;
  if (type === "freetiererror") return true;
  const values: string[] = [text.message];
  if (text.error) {
    for (const key of ["type", "code", "message"]) {
      const value = text.error[key];
      if (typeof value === "string") values.push(value);
    }
  }
  const combined = values.join(" ").toLowerCase();
  return (
    /only\s+usable\s+(?:within|in)\s+opencode/.test(combined) ||
    /requires?\s+(?:an?\s+)?opencode\s+client/.test(combined) ||
    /opencode\s+client\s+required/.test(combined)
  );
}

async function validateResponse(
  response: Response,
): Promise<string | undefined> {
  const body = await readText(response);
  if (!body) return "invalid response";
  try {
    const parsed: unknown = JSON.parse(body);
    if (!isRecord(parsed)) return "invalid response";
    if ("error" in parsed && parsed.error !== null) return "invalid response";
    return undefined;
  } catch {
    return "invalid response";
  }
}

function payload(id: string, api: Api): string {
  if (api === "chat-completions") {
    return JSON.stringify({
      model: id,
      messages: [{ role: "user", content: "Reply OK" }],
      max_tokens: 16,
    });
  }
  if (api === "responses") {
    return JSON.stringify({
      model: id,
      input: "Reply OK",
      max_output_tokens: 16,
    });
  }
  return JSON.stringify({
    model: id,
    state: "OK",
    questions: {
      ok: { type: "noul", instructions: "Is the state OK?" },
    },
  });
}

export async function discover(): Promise<ZenModel[]> {
  const response = await request(MODELS_URL);
  if (!response.ok)
    throw new Error(`Model discovery failed: ${issue(response)}`);

  const parsed: unknown = await response.json();
  if (!isRecord(parsed) || !Array.isArray(parsed.data))
    throw new Error("Model discovery returned an invalid list");

  const found = new Map<string, ZenModel>();
  const apis = new Map<string, Api>();
  for (const entry of parsed.data) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id.trim() : "";
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    // Only chat models are exposed to OpenCode clients; other free catalog
    // entries (e.g. System One decision models) use non-chat APIs the client
    // cannot run and can succeed anonymously, producing false "available" rows.
    if (entry.type !== "chat" || !id || !name || !isFree(entry)) continue;

    const api = entry.recommended_api;
    if (!isApi(api)) continue;
    const config = entry.api;
    if (!isRecord(config) || !isRecord(config[api])) continue;

    found.set(id, { id, name });
    apis.set(id, api);
  }

  recommendedApis.clear();
  for (const [id, api] of apis) recommendedApis.set(id, api);
  return [...found.values()];
}

export async function probe(id: string): Promise<ZenProbeResult> {
  const api = recommendedApis.get(id);
  if (api === undefined)
    return {
      status: "unknown",
      detail: "model is not available for anonymous probing",
    };

  try {
    const response = await request(API_URLS[api], {
      method: "POST",
      body: payload(id, api),
    });

    const base = limitHeaders(response);

    if (response.ok) {
      const invalid = await validateResponse(response);
      return invalid === undefined
        ? { status: "available", ...base }
        : { status: "unknown", ...base, detail: invalid };
    }

    const body = await readText(response);
    const detail = errorDetail(body);
    const retryAfter = response.headers.get("retry-after");
    const resetAt = retryAt(response.headers);

    if (response.status === 429) {
      const parsed = errorText(body);
      if (isOpenCodeOnlyError(parsed)) {
        return {
          status: "unknown",
          ...base,
          detail: "Service requires the OpenCode client. Free quota unknown.",
        };
      }
      if (hasFreeQuotaEvidence(parsed)) {
        return {
          status: "limited",
          ...(resetAt === undefined ? {} : { resetAt }),
          ...base,
          detail: FREE_REJECTION_DETAIL,
        };
      }
      return {
        status: "limited",
        ...(resetAt === undefined ? {} : { resetAt }),
        ...base,
        ...(resetAt === undefined && retryAfter === null
          ? { detail: THROTTLE_DETAIL }
          : {}),
      };
    }

    return {
      status: "unknown",
      ...base,
      detail: detail ?? issue(response),
    };
  } catch (error) {
    return {
      status: "unknown",
      detail:
        error instanceof Error
          ? error.message.slice(0, MAX_ERROR_DETAIL)
          : String(error).slice(0, MAX_ERROR_DETAIL),
    };
  }
}

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { readSignals } from "../signals.ts";

const NOW = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

let db: DatabaseSync | undefined;
let dir: string | undefined;
let previousDb: string | undefined;

function message(partial: Record<string, unknown>): string {
  return JSON.stringify({
    type: "assistant",
    time_created: NOW,
    data: {
      model: { providerID: "opencode", id: "model-a" },
      time: { completed: NOW },
      error: null,
      ...partial,
    },
  });
}

function insert(...rows: Array<Record<string, unknown>>): void {
  const stmt = db!.prepare(
    "INSERT INTO session_message (session_id, type, time_created, data) VALUES (?, ?, ?, ?)",
  );
  for (const row of rows) {
    const data = row.data as Record<string, unknown>;
    stmt.run(
      "session-1",
      (row.type as string | undefined) ?? "assistant",
      (row.time_created as number | undefined) ?? (data.time as Record<string, number>).completed,
      JSON.stringify(data),
    );
  }
}

function payload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    model: { providerID: "opencode", id: "model-a" },
    time: { completed: NOW },
    error: null,
    ...overrides,
  };
}

function row(data: Record<string, unknown>, timeCreated = NOW): Record<string, unknown> {
  return { type: "assistant", time_created: timeCreated, data };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "signals-test-"));
  previousDb = process.env.OPENCODE_DB;
  process.env.OPENCODE_DB = join(dir, "opencode.db");
  db = new DatabaseSync(process.env.OPENCODE_DB);
  db.exec(
    "CREATE TABLE session_message (id INTEGER PRIMARY KEY, session_id TEXT, type TEXT, seq INTEGER, time_created INTEGER, time_updated INTEGER, data TEXT)",
  );
});

afterEach(() => {
  try {
    db?.close();
  } catch {
    // ignore
  }
  if (previousDb === undefined) delete process.env.OPENCODE_DB;
  else process.env.OPENCODE_DB = previousDb;
  if (dir) rmSync(dir, { recursive: true, force: true });
  db = undefined;
  dir = undefined;
});

test("returns latest success per allowed id with completion time", () => {
  insert(
    row(payload({ time: { completed: NOW - 1000 } })),
    row(payload({ time: { completed: NOW - 500 } })),
    row(payload({ model: { providerID: "opencode", id: "model-b" }, time: { completed: NOW - 100 } })),
    row(payload({ model: { providerID: "opencode", id: "model-c" }, time: { completed: NOW } })),
  );

  assert.deepEqual(readSignals(["model-a", "model-b"], NOW), {
    "model-a": { at: NOW - 500, status: "available" },
    "model-b": { at: NOW - 100, status: "available" },
  });
});

test("429 signals include resetAt derived from completed time plus retryAfterMs", () => {
  insert(
    row(payload({
      time: { completed: NOW - 10_000 },
      error: { status: 429, retryAfterMs: 30_000 },
    })),
    row(payload({
      time: { completed: NOW - 2000 },
      error: { status: 429, retryAfterMs: 5000 },
    })),
  );

  assert.deepEqual(readSignals(["model-a"], NOW), {
    "model-a": {
      at: NOW - 2000,
      status: "limited",
      resetAt: NOW + 3000,
      limitKind: "unknown",
    },
  });
});

test("429 without retryAfterMs has no resetAt", () => {
  insert(row(payload({ error: { status: 429 } })));
  assert.deepEqual(readSignals(["model-a"], NOW), {
    "model-a": { at: NOW, status: "limited", limitKind: "unknown" },
  });
});

test("later success supersedes earlier limit and later limit supersedes earlier success", () => {
  insert(
    row(payload({ time: { completed: NOW - 3000 }, error: { status: 429, retryAfterMs: 1000 } })),
    row(payload({ time: { completed: NOW - 2000 } })),
    row(payload({ model: { providerID: "opencode", id: "model-b" }, time: { completed: NOW - 3000 } })),
    row(payload({
      model: { providerID: "opencode", id: "model-b" },
      time: { completed: NOW - 1000 },
      error: { status: 429, retryAfterMs: 7000 },
    })),
  );

  const signals = readSignals(["model-a", "model-b"], NOW);
  assert.equal(signals["model-a"].status, "available");
  assert.equal(signals["model-a"].at, NOW - 2000);
  assert.equal("resetAt" in signals["model-a"], false);
  assert.equal(signals["model-b"].status, "limited");
  assert.equal(signals["model-b"].resetAt, NOW + 6000);
});

test("classifies free, rate and bare legacy 429 limits", () => {
  insert(
    row(payload({
      time: { completed: NOW - 3000 },
      error: { status: 429, type: "provider.free-limit" },
    })),
    row(payload({
      model: { providerID: "opencode", id: "model-b" },
      time: { completed: NOW - 2000 },
      error: { status: 429, type: "provider.rate-limit" },
    })),
    row(payload({
      model: { providerID: "opencode", id: "model-c" },
      time: { completed: NOW - 1000 },
      error: { status: 429 },
    })),
  );

  const signals = readSignals(["model-a", "model-b", "model-c"], NOW);
  assert.equal(signals["model-a"].limitKind, "free");
  assert.equal(signals["model-b"].limitKind, "rate");
  assert.equal(signals["model-c"].limitKind, "unknown");
});

test("does not turn typed non-limit provider errors into rate limits", () => {
  for (const [index, type] of [
    "provider.auth",
    "provider.internal",
    "provider.quota",
    "provider.invalid-request",
    "provider.aborted",
  ].entries()) {
    insert(row(payload({
      time: { completed: NOW - index },
      error: { status: 429, type },
    })));
  }

  assert.deepEqual(readSignals(["model-a"], NOW), {});
});

test("429 from wrong provider or wrong model id is ignored", () => {
  insert(
    row(payload({
      model: { providerID: "openai", id: "model-a" },
      error: { status: 429 },
    })),
    row(payload({
      model: { providerID: "opencode", id: "model-b" },
      error: { status: 429 },
    })),
  );

  assert.deepEqual(readSignals(["model-a"], NOW), {});
});

test("error object without a numeric status is ignored", () => {
  insert(
    row(payload({ error: { message: "oops" } })),
    row(payload({ error: { status: "429" } })),
    row(payload({ error: { status: null } })),
  );

  assert.deepEqual(readSignals(["model-a"], NOW), {});
});

test("ignores malformed, non-opencode, incomplete and other-error rows", () => {
  insert(
    row({ ...payload(), time: undefined }),
    { type: "user", time_created: NOW, data: payload() },
    row(payload({ model: { providerID: "openai", id: "model-a" } })),
    row(payload({ time: { completed: "not-a-number" } })),
    row(payload({ time: {} })),
    row(payload({ error: { status: 500 } })),
    row(payload({ error: { message: "oops" } })),
    row(payload({ error: { status: 429, retryAfterMs: "30" } })),
    row(payload({ time: { completed: NOW - 30_000 }, error: { status: 429, retryAfterMs: 100_000_000 } })),
  );
  db!.prepare("INSERT INTO session_message (session_id, type, time_created, data) VALUES (?, ?, ?, ?)")
    .run("session-1", "assistant", NOW, "{not json");

  assert.deepEqual(readSignals(["model-a"], NOW), {});
});

test("window is 24 hours and excludes future completions", () => {
  insert(
    row(payload({ time: { completed: NOW - DAY - 1 } })),
    row(payload({ time: { completed: NOW - DAY } })),
    row(payload({ time: { completed: NOW + 1 } })),
  );

  assert.deepEqual(readSignals(["model-a"], NOW), {
    "model-a": { at: NOW - DAY, status: "available" },
  });
});

test("ignores older rows whose time_created falls outside the window", () => {
  insert(
    row(payload({ time: { completed: NOW - 1000 } }), NOW - DAY - 1000),
    row(payload({ time: { completed: NOW - 500 } })),
  );

  assert.deepEqual(readSignals(["model-a"], NOW), {
    "model-a": { at: NOW - 500, status: "available" },
  });
});

test("empty ids, missing database and unsupported environment return an empty object", () => {
  insert(row(payload()));

  assert.deepEqual(readSignals([], NOW), {});
  db!.close();
  db = undefined;
  process.env.OPENCODE_DB = join(dir!, "missing.db");
  assert.deepEqual(readSignals(["model-a"], NOW), {});
});

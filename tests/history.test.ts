import assert from "node:assert/strict";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { DatabaseSync } from "node:sqlite";

import { readHistory, readRequestHistory } from "../history.ts";

const SCHEMA = `
CREATE TABLE session_message (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  type TEXT NOT NULL,
  time_created INTEGER NOT NULL,
  data TEXT NOT NULL
);
`;

const REQUEST_SCHEMA = `
CREATE TABLE session_v2 (
  id TEXT PRIMARY KEY,
  fork_session_id TEXT,
  time_created INTEGER NOT NULL
);
CREATE TABLE session_part (
  message_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL,
  PRIMARY KEY (message_id, ordinal)
);
`;

const NOW = 1_800_000_000_000;
const DAY = 86_400_000;

type Message = {
  type?: string;
  model?: { id?: unknown; providerID?: unknown };
  time?: { completed?: unknown };
  error?: unknown;
  content?: unknown;
};

function insertMessage(
  db: DatabaseSync,
  options: {
    id: string;
    type?: string;
    sessionId?: string;
    timeCreated?: number;
    data: Message | string;
  },
): void {
  const data =
    typeof options.data === "string"
      ? options.data
      : JSON.stringify(options.data);
  db.prepare(
    `INSERT INTO session_message (id, session_id, type, time_created, data)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    options.id,
    options.sessionId ?? "session",
    options.type ?? "assistant",
    options.timeCreated ?? NOW,
    data,
  );
}

function insertSession(
  db: DatabaseSync,
  id: string,
  forkSessionId: string | null,
  timeCreated: number,
): void {
  db.prepare(
    "INSERT INTO session_v2 (id, fork_session_id, time_created) VALUES (?, ?, ?)",
  ).run(id, forkSessionId, timeCreated);
}

function insertStep(
  db: DatabaseSync,
  messageId: string,
  ordinal: number,
  sessionId = "session",
): void {
  db.prepare(
    `INSERT INTO session_part (message_id, session_id, ordinal, type, data)
     VALUES (?, ?, ?, 'step-finish', '{}')`,
  ).run(messageId, sessionId, ordinal);
}

function data(
  id: unknown,
  providerID: unknown,
  completed: unknown,
  error?: unknown,
): Message {
  const message: Message = {
    type: "assistant",
    model: { id, providerID },
    time: { completed },
    content: [],
  };
  if (error !== undefined) message.error = error;
  return message;
}

function withDb<T>(
  fn: (path: string, db: DatabaseSync, close: () => void) => T,
): T {
  const dir = mkdtempSync(join(tmpdir(), "bb-history-"));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec(SCHEMA);
  let closed = false;
  const close = () => {
    if (!closed) {
      db.close();
      closed = true;
    }
  };
  try {
    return fn(path, db, close);
  } finally {
    close();
    rmSync(dir, { recursive: true, force: true });
  }
}

function withEnv<T>(
  values: Partial<
    Record<"OPENCODE_DB" | "HOME" | "XDG_DATA_HOME", string | undefined>
  >,
  fn: () => T,
): T {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(values)) {
    previous.set(key, process.env[key]);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe("readHistory", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "bb-history-"));
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("counts completed assistant rows per model in the rolling 24h window", () => {
    withDb((path, db, close) => {
      insertMessage(db, { id: "a1", data: data("big-pickle", "opencode", NOW - 60_000) });
      insertMessage(db, { id: "a2", data: data("big-pickle", "opencode", NOW - 120_000) });
      insertMessage(db, { id: "a3", data: data("mimo-v2.5-free", "opencode", NOW - DAY + 1) });
      insertMessage(db, { id: "a4", data: data("big-pickle", "opencode", NOW - DAY - 1) });
      insertMessage(db, { id: "a5", data: data("big-pickle", "opencode", NOW + 1) });
      insertMessage(db, { id: "a6", data: data("big-pickle", "openai", NOW - 30_000) });
      insertMessage(db, { id: "a7", data: data("big-pickle", "opencode", NOW - 30_000, null) });
      insertMessage(db, {
        id: "a8",
        data: data("big-pickle", "opencode", NOW - 30_000, { name: "ProviderError" }),
      });
      insertMessage(db, {
        id: "a9",
        type: "user",
        data: data("big-pickle", "opencode", NOW - 30_000),
      });
      close();

      const result = withEnv({ OPENCODE_DB: path }, () =>
        readHistory(["big-pickle", "mimo-v2.5-free", "missing"], NOW),
      );
      assert.deepEqual(result, {
        "big-pickle": 3,
        "mimo-v2.5-free": 1,
        missing: 0,
      });
    });
  });

  it("ignores malformed rows without guessing fallbacks", () => {
    withDb((path, db, close) => {
      insertMessage(db, { id: "a1", data: "not json" });
      insertMessage(db, { id: "a2", data: data("big-pickle", "opencode", "not-a-number") });
      insertMessage(db, { id: "a3", data: data(42, "opencode", NOW - 1) });
      insertMessage(db, { id: "a4", data: data("big-pickle", 42, NOW - 1) });
      insertMessage(db, { id: "a5", data: data("big-pickle", "opencode", null) });
      insertMessage(db, {
        id: "a6",
        data: {
          type: "assistant",
          model: { id: "big-pickle" },
          time: { completed: NOW - 1 },
        },
      });
      insertMessage(db, {
        id: "a7",
        data: data("big-pickle", "opencode", NOW - 1, { status: 429 }),
      });
      close();

      const result = withEnv({ OPENCODE_DB: path }, () =>
        readHistory(["big-pickle"], NOW),
      );
      assert.deepEqual(result, { "big-pickle": 0 });
    });
  });

  it("counts each generation step separately from assistant replies", () => {
    withDb((path, db, close) => {
      db.exec(REQUEST_SCHEMA);
      insertSession(db, "session", null, NOW - DAY);
      insertMessage(db, {
        id: "a1",
        data: data("big-pickle", "opencode", NOW - 60_000),
      });
      insertStep(db, "a1", 0);
      insertStep(db, "a1", 1);
      insertMessage(db, {
        id: "a2",
        data: data("mimo-v2.5-free", "opencode", NOW - 30_000),
      });
      insertStep(db, "a2", 0);
      close();

      const result = withEnv({ OPENCODE_DB: path }, () => ({
        replies: readHistory(["big-pickle", "mimo-v2.5-free"], NOW),
        requests: readRequestHistory(
          ["big-pickle", "mimo-v2.5-free", "missing"],
          NOW,
        ),
      }));
      assert.deepEqual(result, {
        replies: { "big-pickle": 1, "mimo-v2.5-free": 1 },
        requests: { "big-pickle": 2, "mimo-v2.5-free": 1, missing: 0 },
      });
    });
  });

  it("includes compaction steps with parent model and completion metadata", () => {
    withDb((path, db, close) => {
      db.exec(REQUEST_SCHEMA);
      insertSession(db, "session", null, NOW - DAY);
      insertMessage(db, {
        id: "compact",
        type: "compaction",
        data: data("big-pickle", "opencode", NOW - 60_000),
      });
      insertStep(db, "compact", 0);
      close();

      const result = withEnv({ OPENCODE_DB: path }, () => ({
        replies: readHistory(["big-pickle"], NOW),
        requests: readRequestHistory(["big-pickle"], NOW),
      }));
      assert.deepEqual(result, {
        replies: { "big-pickle": 0 },
        requests: { "big-pickle": 1 },
      });
    });
  });

  it("excludes messages copied into a fork before its creation boundary", () => {
    withDb((path, db, close) => {
      db.exec(REQUEST_SCHEMA);
      insertSession(db, "session", null, NOW - DAY);
      insertSession(db, "fork", "session", NOW - 2 * 60 * 60_000);
      insertMessage(db, {
        id: "original",
        timeCreated: NOW - 3 * 60 * 60_000,
        data: data("big-pickle", "opencode", NOW - 3 * 60 * 60_000),
      });
      insertStep(db, "original", 0);
      insertMessage(db, {
        id: "copied",
        sessionId: "fork",
        timeCreated: NOW - 3 * 60 * 60_000,
        data: data("big-pickle", "opencode", NOW - 3 * 60 * 60_000),
      });
      insertStep(db, "copied", 0, "fork");
      insertMessage(db, {
        id: "new-in-fork",
        sessionId: "fork",
        timeCreated: NOW - 60_000,
        data: data("big-pickle", "opencode", NOW - 60_000),
      });
      insertStep(db, "new-in-fork", 0, "fork");
      close();

      const result = withEnv({ OPENCODE_DB: path }, () =>
        readRequestHistory(["big-pickle"], NOW),
      );
      assert.deepEqual(result, { "big-pickle": 2 });
    });
  });

  it("returns null request counts for older schemas and missing databases", () => {
    withDb((path, db, close) => {
      insertMessage(db, {
        id: "a1",
        data: data("big-pickle", "opencode", NOW - 60_000),
      });
      close();

      const result = withEnv({ OPENCODE_DB: path }, () => ({
        replies: readHistory(["big-pickle"], NOW),
        requests: readRequestHistory(["big-pickle"], NOW),
      }));
      assert.deepEqual(result, {
        replies: { "big-pickle": 1 },
        requests: null,
      });
    });

    const missing = join(dir, "missing-requests.db");
    const result = withEnv(
      {
        OPENCODE_DB: missing,
        HOME: "/nonexistent-request-home",
        XDG_DATA_HOME: "/nonexistent-request-xdg",
      },
      () => readRequestHistory(["big-pickle"], NOW),
    );
    assert.equal(result, null);
  });

  it("uses HOME/.bb/opencode.db before XDG when OPENCODE_DB is unset", () => {
    withDb((bbPath, db, close) => {
      insertMessage(db, { id: "a1", data: data("bb-free", "opencode", NOW - 1) });
      close();
      const homeDir = join(dir, "home");
      const bbDir = join(homeDir, ".bb");
      mkdirSync(bbDir, { recursive: true });
      copyFileSync(bbPath, join(bbDir, "opencode.db"));

      const result = withEnv(
        { OPENCODE_DB: undefined, HOME: homeDir, XDG_DATA_HOME: undefined },
        () => readHistory(["bb-free"], NOW),
      );
      assert.deepEqual(result, { "bb-free": 1 });
    });
  });

  it("uses OPENCODE_DB when set, even when HOME/.bb exists", () => {
    withDb((envPath, db, close) => {
      insertMessage(db, { id: "a1", data: data("custom-free", "opencode", NOW - 1) });
      close();
      withDb((bbPath, bbDb, closeBb) => {
        insertMessage(bbDb, { id: "a2", data: data("bb-free", "opencode", NOW - 1) });
        closeBb();
        const result = withEnv(
          {
            OPENCODE_DB: envPath,
            HOME: join(dir, "home"),
            XDG_DATA_HOME: undefined,
          },
          () => readHistory(["custom-free", "bb-free"], NOW),
        );
        assert.deepEqual(result, { "custom-free": 1, "bb-free": 0 });
      });
    });
  });

  it("returns zeroes for a valid empty DB and null when no DB is available", () => {
    withDb((path, _db, close) => {
      close();
      const result = withEnv({ OPENCODE_DB: path }, () =>
        readHistory(["big-pickle", "missing"], NOW),
      );
      assert.deepEqual(result, { "big-pickle": 0, missing: 0 });
    });

    const missing = join(dir, "missing.db");
    const result = withEnv(
      {
        OPENCODE_DB: missing,
        HOME: "/nonexistent-bb-home",
        XDG_DATA_HOME: "/nonexistent-bb-xdg",
      },
      () => readHistory(["big-pickle"], NOW),
    );
    assert.equal(result, null);
  });

  it("returns null for invalid input", () => {
    assert.equal(readHistory([], NOW), null);
    assert.equal(readHistory(["big-pickle"], Number.NaN), null);
  });
});

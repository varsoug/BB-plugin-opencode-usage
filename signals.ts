export type Signal = {
  at: number;
  status: "available" | "limited";
  resetAt?: number;
  recoveredAt?: number;
  limitKind?: "free" | "rate" | "unknown";
};

import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_DELAY_MS = DAY_MS;

function candidatePaths(): string[] {
  const paths: string[] = [];
  const envPath = process.env.OPENCODE_DB;
  if (envPath && envPath.trim()) paths.push(envPath.trim());

  const home = process.env.HOME?.trim();
  if (home) {
    const bbPath = join(home, ".bb", "opencode.db");
    if (!envPath?.trim() && existsSync(bbPath)) paths.push(bbPath);
  }

  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) {
    paths.push(join(xdg, "opencode", "opencode.db"));
  } else if (home) {
    paths.push(join(home, ".local", "share", "opencode", "opencode.db"));
  }
  return paths;
}

function findDb(): string | undefined {
  return candidatePaths().find((path) => {
    try {
      return existsSync(path);
    } catch {
      return false;
    }
  });
}

type Row = {
  modelId: string;
  completed: number;
  status: number | null;
  delay: number | null;
  errorType: string | null;
};

function readRows(db: DatabaseSync, since: number, now: number, ids: string[]): Row[] {
  const placeholders = ids.map(() => "?");
  const conditions = [
    "type = 'assistant'",
    "time_created >= ?",
    "time_created <= ?",
    "json_valid(data)",
    "json_type(data, '$.model.providerID') = 'text'",
    "json_type(data, '$.model.id') = 'text'",
    "json_type(data, '$.time.completed') = 'integer'",
    "json_extract(data, '$.time.completed') >= ?",
    "json_extract(data, '$.time.completed') <= ?",
    "json_extract(data, '$.model.providerID') = 'opencode'",
    "(" +
      "(" +
      "(json_type(data, '$.error') IS NULL OR json_type(data, '$.error') = 'null')" +
      " OR " +
      "(" +
      "json_type(data, '$.error') = 'object'" +
      " AND json_type(data, '$.error.status') = 'integer'" +
      " AND json_extract(data, '$.error.status') = 429" +
      " AND (" +
      "json_type(data, '$.error.retryAfterMs') IS NULL" +
      " OR json_type(data, '$.error.retryAfterMs') = 'integer'" +
      " OR json_type(data, '$.error.retryAfterMs') = 'real'" +
      ")" +
      " AND (" +
      "json_type(data, '$.error.retryAfterMs') IS NULL" +
      " OR (json_type(data, '$.error.retryAfterMs') IN ('integer', 'real')" +
      " AND json_extract(data, '$.error.retryAfterMs') BETWEEN 0 AND ?)" +
      ")" +
      ")" +
      ")" +
      ")",
    `json_extract(data, '$.model.id') IN (${placeholders.join(", ")})`,
  ];
  const sql = `SELECT json_extract(data, '$.model.id') AS modelId,
                      CAST(json_extract(data, '$.time.completed') AS INTEGER) AS completed,
                      CASE WHEN json_type(data, '$.error') IS NULL
                             OR json_type(data, '$.error') = 'null'
                           THEN NULL
                           ELSE json_extract(data, '$.error.status')
                      END AS status,
                      CASE WHEN json_type(data, '$.error.retryAfterMs') = 'integer'
                                OR json_type(data, '$.error.retryAfterMs') = 'real'
                           THEN CAST(json_extract(data, '$.error.retryAfterMs') AS INTEGER)
                           ELSE NULL
                      END AS delay,
                      json_extract(data, '$.error.type') AS errorType
               FROM session_message
               WHERE ${conditions.join(" AND ")}
               ORDER BY completed`;
  return db.prepare(sql).all(since, now, since, now, MAX_DELAY_MS, ...ids) as Row[];
}

export function readSignals(ids: string[], now: number): Record<string, Signal> {
  const result: Record<string, Signal> = {};
  if (!Number.isFinite(now) || ids.length === 0) return result;

  const allowed = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && id) allowed.add(id);
  }
  if (allowed.size === 0) return result;

  const path = findDb();
  if (!path) return result;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const since = now - DAY_MS;
    const selected = new Map<string, Row>();
    const recovered = new Set<string>();
    for (const row of readRows(db, since, now, [...allowed])) {
      if (!allowed.has(row.modelId)) continue;
      if (row.status !== null && row.status !== 429) continue;
      if (typeof row.completed !== "number" || !Number.isFinite(row.completed)) continue;
      if (row.completed < since || row.completed > now) continue;
      if (row.status !== null && (typeof row.status !== "number" || !Number.isFinite(row.status))) {
        continue;
      }
      if (row.errorType !== null && typeof row.errorType !== "string") continue;
      if (
        row.status === 429 &&
        row.errorType !== null &&
        row.errorType !== "provider.free-limit" &&
        row.errorType !== "provider.rate-limit"
      ) {
        continue;
      }
      if (
        row.delay !== null &&
        (typeof row.delay !== "number" ||
          !Number.isFinite(row.delay) ||
          row.delay < 0 ||
          row.delay > MAX_DELAY_MS)
      ) {
        continue;
      }
      const previous = selected.get(row.modelId);
      if (!previous || row.completed > previous.completed) {
        if (row.status === null && previous?.status === 429) {
          recovered.add(row.modelId);
        } else {
          recovered.delete(row.modelId);
        }
        selected.set(row.modelId, row);
      }
    }

    for (const [id, row] of selected) {
      const signal: Signal = {
        at: row.completed,
        status: row.status === null ? "available" : "limited",
      };
      if (signal.status === "limited") {
        signal.limitKind =
          row.errorType === "provider.free-limit"
            ? "free"
            : row.errorType === "provider.rate-limit"
              ? "rate"
              : "unknown";
        if (row.delay !== null) signal.resetAt = row.completed + row.delay;
      }
      if (signal.status === "available" && recovered.has(id)) {
        signal.recoveredAt = row.completed;
      }
      result[id] = signal;
    }
  } catch {
    return {};
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failures
    }
  }
  return result;
}

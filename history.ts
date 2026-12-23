import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";

const DAY_MS = 24 * 60 * 60 * 1000;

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
  count: number;
};

function countRows(db: DatabaseSync, since: number, now: number, ids: string[]): Row[] {
  const placeholders = ids.map(() => "?");
  const jsonType = (path: string) =>
    `CASE WHEN json_valid(data) THEN json_type(data, '${path}') END`;
  const jsonExtract = (path: string) =>
    `CASE WHEN json_valid(data) THEN json_extract(data, '${path}') END`;
  const conditions = [
    "type = 'assistant'",
    "json_valid(data)",
    `${jsonType('$.model.providerID')} = 'text'`,
    `${jsonType('$.model.id')} = 'text'`,
    `${jsonType('$.time.completed')} = 'integer'`,
    `${jsonExtract('$.time.completed')} >= ?`,
    `${jsonExtract('$.time.completed')} <= ?`,
    `(${jsonType('$.error')} IS NULL OR ${jsonType('$.error')} = 'null')`,
    `${jsonExtract('$.model.providerID')} = 'opencode'`,
    `${jsonExtract('$.model.id')} IN (${placeholders.join(", ")})`,
  ];
  const sql = `SELECT ${jsonExtract('$.model.id')} AS modelId,
                      COUNT(*) AS count
               FROM session_message
               WHERE ${conditions.join(" AND ")}
               GROUP BY modelId`;
  return db.prepare(sql).all(since, now, ...ids) as Row[];
}

function hasColumns(
  db: DatabaseSync,
  table: string,
  required: string[],
): boolean {
  const found = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table);
  if (!found) return false;
  const columns = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>)
      .map((column) => column.name),
  );
  return required.every((column) => columns.has(column));
}

function countRequestRows(
  db: DatabaseSync,
  since: number,
  now: number,
  ids: string[],
): Row[] {
  const placeholders = ids.map(() => "?");
  const jsonType = (path: string) =>
    `CASE WHEN json_valid(m.data) THEN json_type(m.data, '${path}') END`;
  const jsonExtract = (path: string) =>
    `CASE WHEN json_valid(m.data) THEN json_extract(m.data, '${path}') END`;
  const conditions = [
    "p.type = 'step-finish'",
    "json_valid(m.data)",
    `${jsonType('$.model.providerID')} = 'text'`,
    `${jsonType('$.model.id')} = 'text'`,
    `${jsonType('$.time.completed')} = 'integer'`,
    `${jsonExtract('$.time.completed')} >= ?`,
    `${jsonExtract('$.time.completed')} <= ?`,
    `${jsonExtract('$.model.providerID')} = 'opencode'`,
    `json_extract(m.data, '$.model.id') IN (${placeholders.join(", ")})`,
    "(s.fork_session_id IS NULL OR m.time_created >= s.time_created)",
  ];
  const sql = `SELECT json_extract(m.data, '$.model.id') AS modelId,
                      COUNT(*) AS count
               FROM session_part p
               JOIN session_message m
                 ON m.id = p.message_id AND m.session_id = p.session_id
               JOIN session_v2 s ON s.id = m.session_id
               WHERE ${conditions.join(" AND ")}
               GROUP BY modelId`;
  return db.prepare(sql).all(since, now, ...ids) as Row[];
}

export function readRequestHistory(
  ids: string[],
  now: number,
): Record<string, number> | null {
  if (!Number.isFinite(now) || ids.length === 0) return null;
  const wanted = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && id) wanted.add(id);
  }
  if (wanted.size === 0) return null;

  const path = findDb();
  if (!path) return null;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    if (
      !hasColumns(db, "session_part", ["message_id", "session_id", "type"]) ||
      !hasColumns(db, "session_message", [
        "id",
        "session_id",
        "time_created",
        "data",
      ]) ||
      !hasColumns(db, "session_v2", [
        "id",
        "fork_session_id",
        "time_created",
      ])
    ) {
      return null;
    }

    const result = Object.fromEntries([...wanted].map((id) => [id, 0]));
    const since = now - DAY_MS;
    for (const row of countRequestRows(db, since, now, [...wanted])) {
      if (!wanted.has(row.modelId)) continue;
      const count = Number(row.count);
      if (!Number.isFinite(count) || count < 0) continue;
      result[row.modelId] = count;
    }
    return result;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close failures
    }
  }
}

export function readHistory(
  ids: string[],
  now: number,
): Record<string, number> | null {
  const result: Record<string, number> = {};
  if (!Number.isFinite(now) || ids.length === 0) return null;

  const wanted = new Set<string>();
  for (const id of ids) {
    if (typeof id === "string" && id) {
      wanted.add(id);
      result[id] = 0;
    }
  }
  if (wanted.size === 0) return null;

  const path = findDb();
  if (!path) return null;

  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const since = now - DAY_MS;
    for (const row of countRows(db, since, now, [...wanted])) {
      if (!wanted.has(row.modelId)) continue;
      const count = Number(row.count);
      if (!Number.isFinite(count) || count < 0) continue;
      result[row.modelId] = count;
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

import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 1;

class SessionStoreError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "SessionStoreError";
  }
}

function createSessionStore({ filePath }) {
  if (!filePath) throw new TypeError("session filePath is required");

  let database = null;
  let loading = null;

  async function initialize() {
    await connection();
  }

  async function get(key) {
    assertSessionKey(key);
    try {
      const row = (await connection())
        .prepare(`SELECT session_key, thread_id, basis_json, updated_at
          FROM sessions WHERE session_key = ?`)
        .get(key);
      return row ? recordFromRow(row) : null;
    } catch (error) {
      throw storageError("세션 저장소가 손상되었습니다.", error);
    }
  }

  async function set(key, record) {
    assertSessionKey(key);
    const normalized = normalizeRecord(record);
    try {
      (await connection()).prepare(`INSERT INTO sessions (
          session_key, thread_id, basis_json, updated_at
        ) VALUES (?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          thread_id = excluded.thread_id,
          basis_json = excluded.basis_json,
          updated_at = excluded.updated_at`)
        .run(
          key,
          normalized.threadId,
          normalized.basis === null ? null : JSON.stringify(normalized.basis),
          normalized.updatedAt,
        );
    } catch (error) {
      throw storageError("세션 저장소를 기록할 수 없습니다.", error);
    }
  }

  async function connection() {
    if (database) return database;
    loading ||= openDatabase(filePath);
    try {
      database ||= await loading;
      return database;
    } finally {
      loading = null;
    }
  }

  return { get, initialize, set };
}

async function openDatabase(filePath) {
  const directory = dirname(filePath);
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const handle = await open(filePath, "a", 0o600);
    await handle.close();
    await chmod(filePath, 0o600);
  } catch (error) {
    throw new SessionStoreError("세션 저장소를 열 수 없습니다.", error);
  }

  let database;
  try {
    database = new DatabaseSync(filePath);
    database.exec("PRAGMA busy_timeout = 5000");
    database.exec("PRAGMA foreign_keys = ON");
    initializeSchema(database);
    if (database.prepare("PRAGMA quick_check").get().quick_check !== "ok") {
      throw new TypeError("invalid session database");
    }
    validateRows(database);
    database.exec("PRAGMA journal_mode = WAL");
    return database;
  } catch (error) {
    try {
      database?.close();
    } catch {
      // 원래 저장소 오류를 유지한다.
    }
    throw storageError("세션 저장소가 손상되었습니다.", error);
  }
}

function initializeSchema(database) {
  const version = database.prepare("PRAGMA user_version").get().user_version;
  if (version === SCHEMA_VERSION) return;
  if (version !== 0) throw new TypeError("unsupported session schema");
  const existingTable = database.prepare(`SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`).get();
  if (existingTable) throw new TypeError("unexpected session schema");

  database.exec(`BEGIN IMMEDIATE;
    CREATE TABLE IF NOT EXISTS sessions (
      session_key TEXT PRIMARY KEY
        CHECK(length(session_key) = 64 AND session_key NOT GLOB '*[^0-9a-f]*'),
      thread_id TEXT NOT NULL CHECK(length(thread_id) BETWEEN 1 AND 200),
      basis_json TEXT CHECK(basis_json IS NULL OR json_valid(basis_json)),
      updated_at TEXT NOT NULL CHECK(length(updated_at) > 0)
    ) STRICT;
    PRAGMA user_version = ${SCHEMA_VERSION};
    COMMIT;`);
}

function validateRows(database) {
  const rows = database.prepare(`SELECT session_key, thread_id, basis_json, updated_at
    FROM sessions`).all();
  for (const row of rows) recordFromRow(row);
}

function recordFromRow(row) {
  assertSessionKey(row.session_key);
  return normalizeRecord({
    threadId: row.thread_id,
    basis: row.basis_json === null ? null : JSON.parse(row.basis_json),
    updatedAt: row.updated_at,
  });
}

function normalizeRecord(value) {
  if (!isObject(value)) throw new TypeError("invalid session record");
  const threadId = String(value.threadId || "").trim();
  const updatedAt = String(value.updatedAt || "").trim();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(threadId) || !Number.isFinite(Date.parse(updatedAt))) {
    throw new TypeError("invalid session record");
  }
  return { threadId, basis: normalizeBasis(value.basis), updatedAt };
}

function normalizeBasis(value) {
  if (value === undefined || value === null) return null;
  if (!isObject(value) || !commitSha(value.policy) || !isObject(value.repositories)) {
    throw new TypeError("invalid session basis");
  }
  const repositories = Object.entries(value.repositories)
    .map(([name, commit]) => {
      if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name) || !commitSha(commit)) {
        throw new TypeError("invalid session basis");
      }
      return [name, commit];
    })
    .sort(([left], [right]) => left.localeCompare(right));
  if (repositories.length === 0) throw new TypeError("invalid session basis");
  return {
    policy: value.policy,
    repositories: Object.fromEntries(repositories),
  };
}

function commitSha(value) {
  return typeof value === "string" &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function assertSessionKey(value) {
  if (!/^[a-f0-9]{64}$/.test(String(value || ""))) {
    throw new TypeError("invalid session key");
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function storageError(message, error) {
  return error instanceof SessionStoreError ? error : new SessionStoreError(message, error);
}

export { SessionStoreError, createSessionStore };

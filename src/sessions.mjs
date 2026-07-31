import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA_VERSION = 2;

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
      return row ? sessionFromRow(row) : null;
    } catch (error) {
      throw storageError("세션 저장소가 손상되었습니다.", error);
    }
  }

  async function startTurn(key, value) {
    assertSessionKey(key);
    const turn = normalizeNewTurn(value);
    try {
      const db = await connection();
      return transaction(db, () => {
        const existing = db.prepare(`SELECT service, environment, provider_conversation_id
          FROM conversations WHERE session_key = ?`).get(key);
        if (existing) {
          if (existing.service !== turn.service
            || existing.environment !== turn.env
            || existing.provider_conversation_id !== turn.conversationId) {
            throw new TypeError("invalid conversation identity");
          }
          db.prepare("UPDATE conversations SET updated_at = ? WHERE session_key = ?")
            .run(turn.createdAt, key);
        } else {
          db.prepare(`INSERT INTO conversations (
              session_key, service, environment, provider_conversation_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?)`)
            .run(
              key,
              turn.service,
              turn.env,
              turn.conversationId,
              turn.createdAt,
              turn.createdAt,
            );
        }
        const result = db.prepare(`INSERT INTO turns (
            session_key, status, question, created_at
          ) VALUES (?, 'pending', ?, ?)`)
          .run(key, turn.question, turn.createdAt);
        return Number(result.lastInsertRowid);
      });
    } catch (error) {
      throw storageError("대화 기록을 시작할 수 없습니다.", error);
    }
  }

  async function finishTurn(turnId, value) {
    assertTurnId(turnId);
    const completedAt = normalizeTimestamp(value?.completedAt);
    const succeeded = value?.session !== undefined;
    const session = succeeded ? normalizeSession(value.session) : null;
    const answer = succeeded ? requiredText(value.answer, "answer") : null;
    if (!succeeded && value?.answer !== undefined) throw new TypeError("invalid failed turn");

    try {
      const db = await connection();
      transaction(db, () => {
        const turn = db.prepare(`SELECT session_key FROM turns
          WHERE id = ? AND status = 'pending'`).get(turnId);
        if (!turn) throw new TypeError("invalid turn state");
        if (succeeded) upsertSession(db, turn.session_key, session);
        const result = db.prepare(`UPDATE turns SET
            status = ?, answer = ?, thread_id = ?, basis_json = ?, completed_at = ?
          WHERE id = ? AND status = 'pending'`)
          .run(
            succeeded ? "succeeded" : "failed",
            answer,
            session?.threadId ?? null,
            session?.basis === null || session === null ? null : JSON.stringify(session.basis),
            completedAt,
            turnId,
          );
        if (result.changes !== 1) throw new TypeError("invalid turn state");
        db.prepare("UPDATE conversations SET updated_at = ? WHERE session_key = ?")
          .run(completedAt, turn.session_key);
      });
    } catch (error) {
      throw storageError("대화 기록을 완료할 수 없습니다.", error);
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

  return { finishTurn, get, initialize, startTurn };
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
    if (database.prepare("PRAGMA quick_check").get().quick_check !== "ok"
      || database.prepare("PRAGMA foreign_key_check").get()) {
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
  // ponytail: 운영 데이터가 없는 v1은 변환하지 않는다. 운영 후 schema 변경부터 migration을 추가한다.
  if (version !== 0) throw new TypeError("unsupported session schema");
  const existingTable = database.prepare(`SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`).get();
  if (existingTable) throw new TypeError("unexpected session schema");

  database.exec(`BEGIN IMMEDIATE;
    CREATE TABLE conversations (
      session_key TEXT PRIMARY KEY
        CHECK(length(session_key) = 64 AND session_key NOT GLOB '*[^0-9a-f]*'),
      service TEXT NOT NULL CHECK(length(service) BETWEEN 1 AND 64),
      environment TEXT NOT NULL CHECK(length(environment) BETWEEN 1 AND 64),
      provider_conversation_id TEXT NOT NULL CHECK(length(provider_conversation_id) > 0),
      created_at TEXT NOT NULL CHECK(length(created_at) > 0),
      updated_at TEXT NOT NULL CHECK(length(updated_at) > 0),
      UNIQUE(service, environment, provider_conversation_id)
    ) STRICT;
    CREATE TABLE sessions (
      session_key TEXT PRIMARY KEY REFERENCES conversations(session_key) ON DELETE CASCADE,
      thread_id TEXT NOT NULL CHECK(length(thread_id) BETWEEN 1 AND 200),
      basis_json TEXT CHECK(basis_json IS NULL OR json_valid(basis_json)),
      updated_at TEXT NOT NULL CHECK(length(updated_at) > 0)
    ) STRICT;
    CREATE TABLE turns (
      id INTEGER PRIMARY KEY,
      session_key TEXT NOT NULL REFERENCES conversations(session_key) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK(status IN ('pending', 'succeeded', 'failed')),
      question TEXT NOT NULL CHECK(length(question) > 0),
      answer TEXT,
      thread_id TEXT CHECK(thread_id IS NULL OR length(thread_id) BETWEEN 1 AND 200),
      basis_json TEXT CHECK(basis_json IS NULL OR json_valid(basis_json)),
      created_at TEXT NOT NULL CHECK(length(created_at) > 0),
      completed_at TEXT,
      CHECK(
        (status = 'pending' AND answer IS NULL AND thread_id IS NULL AND basis_json IS NULL AND completed_at IS NULL)
        OR (status = 'succeeded' AND length(answer) > 0 AND thread_id IS NOT NULL AND completed_at IS NOT NULL)
        OR (status = 'failed' AND answer IS NULL AND thread_id IS NULL AND basis_json IS NULL AND completed_at IS NOT NULL)
      )
    ) STRICT;
    CREATE INDEX turns_session_id ON turns(session_key, id);
    PRAGMA user_version = ${SCHEMA_VERSION};
    COMMIT;`);
}

function validateRows(database) {
  for (const row of database.prepare(`SELECT session_key, service, environment,
      provider_conversation_id, created_at, updated_at FROM conversations`).all()) {
    assertSessionKey(row.session_key);
    requiredText(row.service, "service", 64);
    requiredText(row.environment, "env", 64);
    requiredText(row.provider_conversation_id, "conversationId");
    normalizeTimestamp(row.created_at);
    normalizeTimestamp(row.updated_at);
  }
  for (const row of database.prepare(`SELECT session_key, thread_id, basis_json, updated_at
      FROM sessions`).all()) {
    sessionFromRow(row);
  }
  for (const row of database.prepare(`SELECT id, status, question, answer, thread_id,
      basis_json, created_at, completed_at FROM turns`).all()) {
    turnFromRow(row);
  }
}

function upsertSession(database, key, session) {
  database.prepare(`INSERT INTO sessions (
      session_key, thread_id, basis_json, updated_at
    ) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_key) DO UPDATE SET
      thread_id = excluded.thread_id,
      basis_json = excluded.basis_json,
      updated_at = excluded.updated_at`)
    .run(
      key,
      session.threadId,
      session.basis === null ? null : JSON.stringify(session.basis),
      session.updatedAt,
    );
}

function sessionFromRow(row) {
  assertSessionKey(row.session_key);
  return normalizeSession({
    threadId: row.thread_id,
    basis: row.basis_json === null ? null : JSON.parse(row.basis_json),
    updatedAt: row.updated_at,
  });
}

function turnFromRow(row) {
  assertTurnId(row.id);
  if (!["pending", "succeeded", "failed"].includes(row.status)) {
    throw new TypeError("invalid turn status");
  }
  const question = requiredText(row.question, "question");
  const answer = row.answer === null ? null : requiredText(row.answer, "answer");
  const threadId = row.thread_id === null ? null : normalizeThreadId(row.thread_id);
  const basis = row.basis_json === null ? null : normalizeBasis(JSON.parse(row.basis_json));
  const createdAt = normalizeTimestamp(row.created_at);
  const completedAt = row.completed_at === null ? null : normalizeTimestamp(row.completed_at);
  if ((row.status === "pending"
      && (answer !== null || threadId !== null || basis !== null || completedAt !== null))
    || (row.status === "succeeded" && (answer === null || threadId === null || completedAt === null))
    || (row.status === "failed"
      && (answer !== null || threadId !== null || basis !== null || completedAt === null))) {
    throw new TypeError("invalid turn record");
  }
  return { id: row.id, status: row.status, question, answer, threadId, basis, createdAt, completedAt };
}

function normalizeNewTurn(value) {
  if (!isObject(value)) throw new TypeError("invalid turn");
  return {
    service: requiredText(value.service, "service", 64),
    env: requiredText(value.env, "env", 64),
    conversationId: requiredText(value.conversationId, "conversationId"),
    question: requiredText(value.question, "question"),
    createdAt: normalizeTimestamp(value.createdAt),
  };
}

function normalizeSession(value) {
  if (!isObject(value)) throw new TypeError("invalid session record");
  return {
    threadId: normalizeThreadId(value.threadId),
    basis: normalizeBasis(value.basis),
    updatedAt: normalizeTimestamp(value.updatedAt),
  };
}

function normalizeThreadId(value) {
  const threadId = String(value || "").trim();
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(threadId)) throw new TypeError("invalid thread ID");
  return threadId;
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
  return { policy: value.policy, repositories: Object.fromEntries(repositories) };
}

function requiredText(value, name, maxLength = Infinity) {
  if (typeof value !== "string") throw new TypeError(`invalid ${name}`);
  const text = value.trim();
  if (!text || text.length > maxLength || text.includes("\0")) throw new TypeError(`invalid ${name}`);
  return text;
}

function normalizeTimestamp(value) {
  const timestamp = String(value || "").trim();
  if (!Number.isFinite(Date.parse(timestamp))) throw new TypeError("invalid timestamp");
  return timestamp;
}

function commitSha(value) {
  return typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value);
}

function assertSessionKey(value) {
  if (!/^[a-f0-9]{64}$/.test(String(value || ""))) throw new TypeError("invalid session key");
}

function assertTurnId(value) {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError("invalid turn ID");
}

function transaction(database, operation) {
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // 원래 오류를 유지한다.
    }
    throw error;
  }
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function storageError(message, error) {
  return error instanceof SessionStoreError ? error : new SessionStoreError(message, error);
}

export { SessionStoreError, createSessionStore };

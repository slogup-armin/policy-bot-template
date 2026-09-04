import { chmod, mkdir, open } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { normalizeCodexAccountId } from "./accounts.mjs";

const SCHEMA_VERSION = 9;
const MAX_ERROR_MESSAGE_LENGTH = 4_000;
const ACCOUNT_STATUSES = new Set(["ready", "draining", "reauth_required", "disabled"]);
const DELIVERY_STATUSES = new Set(["pending", "delivered", "delivery_failed"]);
const EXECUTION_STATUSES = new Set(["queued", "processing", "succeeded", "failed", "interrupted"]);
const SCOPE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

class SessionStoreError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "SessionStoreError";
  }
}

function createSessionStore({ filePath, defaultAccountId = "default" }) {
  if (!filePath) throw new TypeError("session filePath is required");
  const configuredAccountId = normalizeCodexAccountId(defaultAccountId);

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
        if (turn.eventKey) {
          const claimed = db.prepare(`SELECT t.session_key, e.delivery_status
            FROM teams_events e JOIN turns t ON t.id = e.turn_id
            WHERE e.event_key = ?`).get(turn.eventKey);
          if (claimed) {
            if (claimed.session_key !== key) throw new TypeError("Teams event key collision");
            return { duplicate: true, deliveryStatus: claimed.delivery_status };
          }
          if (turn.previousEventKey) {
            const previous = db.prepare(`SELECT e.delivery_status
              FROM teams_events e WHERE e.event_key = ?`).get(turn.previousEventKey);
            if (previous) return { duplicate: true, deliveryStatus: previous.delivery_status };
          }
        }
        const existing = db.prepare(`SELECT c.service, c.environment,
            c.provider_conversation_id, c.account_id, a.status AS account_status
          FROM conversations c JOIN accounts a ON a.account_id = c.account_id
          WHERE c.session_key = ?`).get(key);
        let account;
        if (existing) {
          if (existing.service !== turn.service
            || existing.environment !== turn.env
            || existing.provider_conversation_id !== turn.conversationId) {
            throw new TypeError("invalid conversation identity");
          }
          if (turn.accountId && existing.account_id !== turn.accountId) {
            throw new TypeError("conversation is assigned to a different Codex account");
          }
          account = { id: existing.account_id, status: existing.account_status };
          db.prepare("UPDATE conversations SET updated_at = ? WHERE session_key = ?")
            .run(turn.createdAt, key);
        } else {
          const selected = turn.accountId
            ? db.prepare(`SELECT account_id, status FROM accounts
              WHERE account_id = ? AND status = 'ready'`).get(turn.accountId)
            : db.prepare(`SELECT account_id, status FROM accounts
              WHERE is_default = 1 AND status = 'ready'`).get();
          if (!selected) {
            throw new TypeError(turn.accountId
              ? "requested Codex account is not ready"
              : "no ready default account");
          }
          account = { id: selected.account_id, status: selected.status };
          db.prepare(`INSERT INTO conversations (
              session_key, service, environment, provider_conversation_id,
              account_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)`)
            .run(
              key,
              turn.service,
              turn.env,
              turn.conversationId,
              account.id,
              turn.createdAt,
              turn.createdAt,
            );
        }
        const result = db.prepare(`INSERT INTO turns (
            session_key, status, execution_status, question, created_at
          ) VALUES (?, 'pending', 'queued', ?, ?)`)
          .run(key, turn.question, turn.createdAt);
        const turnId = Number(result.lastInsertRowid);
        if (turn.eventKey) {
          db.prepare(`INSERT INTO teams_events (
              event_key, turn_id, delivery_status, created_at, updated_at
            ) VALUES (?, ?, 'pending', ?, ?)`)
            .run(turn.eventKey, turnId, turn.createdAt, turn.createdAt);
        }
        return {
          turnId,
          accountId: account.id,
          accountStatus: account.status,
        };
      });
    } catch (error) {
      throw storageError("대화 기록을 시작할 수 없습니다.", error);
    }
  }

  async function markTurnProcessing(turnId) {
    assertTurnId(turnId);
    try {
      const result = (await connection()).prepare(`UPDATE turns
        SET execution_status = 'processing'
        WHERE id = ? AND status = 'pending' AND execution_status = 'queued'`).run(turnId);
      if (result.changes !== 1) throw new TypeError("invalid turn state");
    } catch (error) {
      throw storageError("대화 실행 상태를 변경할 수 없습니다.", error);
    }
  }

  async function setTurnPrompt(turnId, value) {
    assertTurnId(turnId);
    const prompt = requiredText(value, "Codex prompt");
    try {
      const result = (await connection()).prepare(`UPDATE turns
        SET codex_prompt = ?
        WHERE id = ? AND status = 'pending'
          AND execution_status IN ('queued', 'processing')`).run(prompt, turnId);
      if (result.changes !== 1) throw new TypeError("invalid turn state");
    } catch (error) {
      throw storageError("Codex 프롬프트를 저장할 수 없습니다.", error);
    }
  }

  async function interruptPendingTurns() {
    try {
      return (await connection()).prepare(`UPDATE turns SET execution_status = 'interrupted'
        WHERE status = 'pending' AND execution_status IN ('queued', 'processing')`).run().changes;
    } catch (error) {
      throw storageError("중단된 대화 상태를 복구할 수 없습니다.", error);
    }
  }

  async function finishTurn(turnId, value) {
    assertTurnId(turnId);
    const completedAt = normalizeTimestamp(value?.completedAt);
    const succeeded = value?.session !== undefined;
    const session = succeeded ? normalizeSession(value.session) : null;
    const answer = succeeded ? requiredText(value.answer, "answer") : null;
    const evidence = succeeded ? optionalText(value?.evidence, "evidence") : null;
    const errorMessage = succeeded ? null : optionalErrorMessage(value?.error);
    if ((succeeded && value?.error !== undefined)
      || (!succeeded && (value?.answer !== undefined || value?.evidence !== undefined))) {
      throw new TypeError("invalid failed turn");
    }

    try {
      const db = await connection();
      transaction(db, () => {
        const turn = db.prepare(`SELECT session_key FROM turns
          WHERE id = ? AND status = 'pending'`).get(turnId);
        if (!turn) throw new TypeError("invalid turn state");
        if (succeeded) upsertSession(db, turn.session_key, session);
        const result = db.prepare(`UPDATE turns SET
            status = ?, execution_status = ?, answer = ?, evidence = ?, error_message = ?, thread_id = ?, basis_json = ?, completed_at = ?
          WHERE id = ? AND status = 'pending'`)
          .run(
            succeeded ? "succeeded" : "failed",
            succeeded ? "succeeded" : "failed",
            answer,
            evidence,
            errorMessage,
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

  async function finishTeamsEvent(eventKey, status, completedAt) {
    const normalizedKey = normalizeEventKey(eventKey);
    const normalizedStatus = normalizeDeliveryStatus(status, false);
    const timestamp = normalizeTimestamp(completedAt);
    try {
      const result = (await connection()).prepare(`UPDATE teams_events
        SET delivery_status = ?, updated_at = ?
        WHERE event_key = ? AND delivery_status = 'pending'`)
        .run(normalizedStatus, timestamp, normalizedKey);
      if (result.changes !== 1) throw new TypeError("invalid Teams event state");
    } catch (error) {
      throw storageError("Teams 전달 상태를 저장할 수 없습니다.", error);
    }
  }

  async function setTeamsAckActivity(eventKey, activityId, updatedAt) {
    const normalizedKey = normalizeEventKey(eventKey);
    const normalizedActivityId = requiredText(activityId, "Teams activity ID", 200);
    const timestamp = normalizeTimestamp(updatedAt);
    try {
      const result = (await connection()).prepare(`UPDATE teams_events
        SET ack_activity_id = ?, updated_at = ?
        WHERE event_key = ? AND delivery_status = 'pending'`)
        .run(normalizedActivityId, timestamp, normalizedKey);
      if (result.changes !== 1) throw new TypeError("invalid Teams event state");
    } catch (error) {
      throw storageError("Teams 시작 메시지를 저장할 수 없습니다.", error);
    }
  }

  async function listAccounts() {
    try {
      return (await connection()).prepare(`SELECT a.account_id, a.status, a.is_default,
          COUNT(c.session_key) AS conversation_count
        FROM accounts a LEFT JOIN conversations c ON c.account_id = a.account_id
        GROUP BY a.account_id, a.status, a.is_default
        ORDER BY a.account_id`).all().map(accountFromRow);
    } catch (error) {
      throw storageError("Codex 계정 저장소가 손상되었습니다.", error);
    }
  }

  async function registerAccount(accountId) {
    const normalizedId = normalizeCodexAccountId(accountId);
    const createdAt = new Date().toISOString();
    try {
      const db = await connection();
      db.prepare(`INSERT INTO accounts (
          account_id, status, is_default, created_at, updated_at
        ) VALUES (?, 'reauth_required', 0, ?, ?)
        ON CONFLICT(account_id) DO NOTHING`).run(normalizedId, createdAt, createdAt);
      return accountFromRow(db.prepare(`SELECT account_id, status, is_default,
        created_at, updated_at FROM accounts WHERE account_id = ?`).get(normalizedId));
    } catch (error) {
      throw storageError("Codex 계정을 등록할 수 없습니다.", error);
    }
  }

  async function setAccountStatus(accountId, status) {
    const normalizedId = normalizeCodexAccountId(accountId);
    const normalizedStatus = normalizeAccountStatus(status);
    try {
      const db = await connection();
      return transaction(db, () => {
        const current = db.prepare(`SELECT account_id, status, is_default,
          created_at, updated_at FROM accounts WHERE account_id = ?`).get(normalizedId);
        if (!current) throw new TypeError("Codex account not found");
        if (current.is_default === 1 && normalizedStatus !== "ready") {
          throw new TypeError("default account must stay ready");
        }
        const updatedAt = new Date().toISOString();
        db.prepare("UPDATE accounts SET status = ?, updated_at = ? WHERE account_id = ?")
          .run(normalizedStatus, updatedAt, normalizedId);
        return accountFromRow({ ...current, status: normalizedStatus, updated_at: updatedAt });
      });
    } catch (error) {
      throw storageError("Codex 계정 상태를 변경할 수 없습니다.", error);
    }
  }

  async function setDefaultAccount(accountId) {
    const normalizedId = normalizeCodexAccountId(accountId);
    try {
      const db = await connection();
      configureDefaultAccount(db, normalizedId, new Date().toISOString());
      validateRows(db);
    } catch (error) {
      throw storageError("Codex 기본 계정을 변경할 수 없습니다.", error);
    }
  }

  async function deleteAccount(accountId) {
    const normalizedId = normalizeCodexAccountId(accountId);
    try {
      const db = await connection();
      return transaction(db, () => {
        const account = db.prepare(`SELECT account_id, status, is_default,
            created_at, updated_at FROM accounts WHERE account_id = ?`)
          .get(normalizedId);
        if (!account) throw new TypeError("Codex account not found");
        if (account.is_default === 1) throw new TypeError("default account cannot be deleted");
        const conversations = Number(db.prepare(
          "SELECT COUNT(*) AS count FROM conversations WHERE account_id = ?",
        ).get(normalizedId).count);
        if (conversations > 0) throw new TypeError("account has conversations");
        db.prepare("DELETE FROM accounts WHERE account_id = ?").run(normalizedId);
      });
    } catch (error) {
      throw storageError("Codex 계정을 삭제할 수 없습니다.", error);
    }
  }

  async function listConversations(options = {}) {
    const { limit, beforeUpdatedAt, beforeKey, service, env } = normalizeConversationPage(options);
    try {
      const db = await connection();
      const total = Number(db.prepare(`SELECT COUNT(*) AS count FROM conversations
        WHERE (? IS NULL OR service = ?) AND (? IS NULL OR environment = ?)`)
        .get(service, service, env, env).count);
      const rows = db.prepare(`SELECT c.session_key, c.service, c.environment,
          c.provider_conversation_id, c.account_id, c.created_at, c.updated_at,
          (SELECT COUNT(*) FROM turns t WHERE t.session_key = c.session_key) AS turn_count,
          (SELECT status FROM turns t WHERE t.session_key = c.session_key
            ORDER BY id DESC LIMIT 1) AS latest_status,
          (SELECT execution_status FROM turns t WHERE t.session_key = c.session_key
            ORDER BY id DESC LIMIT 1) AS latest_execution_status,
          (SELECT e.delivery_status FROM turns t
            LEFT JOIN teams_events e ON e.turn_id = t.id
            WHERE t.session_key = c.session_key ORDER BY t.id DESC LIMIT 1)
            AS latest_delivery_status
        FROM conversations c
        WHERE (? IS NULL OR c.service = ?) AND (? IS NULL OR c.environment = ?)
          AND (? IS NULL OR c.updated_at < ?
          OR (c.updated_at = ? AND c.session_key < ?))
        ORDER BY c.updated_at DESC, c.session_key DESC LIMIT ?`)
        .all(service, service, env, env, beforeUpdatedAt, beforeUpdatedAt,
          beforeUpdatedAt, beforeKey, limit + 1);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map(conversationFromRow);
      const last = items.at(-1);
      const nextCursor = hasMore ? { beforeUpdatedAt: last.updatedAt, beforeKey: last.key } : null;
      return { items, total, limit, nextCursor };
    } catch (error) {
      throw storageError("대화 목록을 조회할 수 없습니다.", error);
    }
  }

  async function getConversation(key, options = {}) {
    assertSessionKey(key);
    const { limit, beforeTurnId } = normalizeTurnPage(options);
    try {
      const db = await connection();
      const row = db.prepare(`SELECT c.session_key, c.service, c.environment,
          c.provider_conversation_id, c.account_id, c.created_at, c.updated_at,
          (SELECT COUNT(*) FROM turns t WHERE t.session_key = c.session_key) AS turn_count,
          (SELECT status FROM turns t WHERE t.session_key = c.session_key
            ORDER BY id DESC LIMIT 1) AS latest_status,
          (SELECT execution_status FROM turns t WHERE t.session_key = c.session_key
            ORDER BY id DESC LIMIT 1) AS latest_execution_status,
          (SELECT e.delivery_status FROM turns t
            LEFT JOIN teams_events e ON e.turn_id = t.id
            WHERE t.session_key = c.session_key ORDER BY t.id DESC LIMIT 1)
            AS latest_delivery_status
        FROM conversations c WHERE c.session_key = ?`).get(key);
      if (!row) return null;
      const conversation = conversationFromRow(row);
      const rows = db.prepare(`SELECT t.id, t.status, t.execution_status, t.question, t.codex_prompt,
          t.answer, t.evidence, t.error_message, t.thread_id, t.basis_json, t.created_at, t.completed_at,
          e.delivery_status
        FROM turns t LEFT JOIN teams_events e ON e.turn_id = t.id
        WHERE t.session_key = ? AND (? IS NULL OR t.id < ?)
        ORDER BY t.id DESC LIMIT ?`)
        .all(key, beforeTurnId, beforeTurnId, limit + 1);
      const hasMore = rows.length > limit;
      const items = rows.slice(0, limit).map(conversationTurnFromRow);
      return {
        ...conversation,
        turns: {
          items,
          total: conversation.turnCount,
          limit,
          nextBeforeTurnId: hasMore ? items.at(-1).id : null,
        },
      };
    } catch (error) {
      throw storageError("대화 기록을 조회할 수 없습니다.", error);
    }
  }

  async function connection() {
    if (database) return database;
    loading ||= openDatabase(filePath, configuredAccountId);
    try {
      database ||= await loading;
      return database;
    } finally {
      loading = null;
    }
  }

  return {
    finishTurn,
    finishTeamsEvent,
    get,
    getConversation,
    initialize,
    interruptPendingTurns,
    listAccounts,
    listConversations,
    markTurnProcessing,
    setTurnPrompt,
    deleteAccount,
    registerAccount,
    setAccountStatus,
    setDefaultAccount,
    setTeamsAckActivity,
    startTurn,
  };
}

async function openDatabase(filePath, defaultAccountId) {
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
    initializeSchema(database, defaultAccountId);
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

function initializeSchema(database, defaultAccountId) {
  let version = database.prepare("PRAGMA user_version").get().user_version;
  if (version === SCHEMA_VERSION) return;
  if (version === 3) {
    if (database.prepare("PRAGMA quick_check").get().quick_check !== "ok"
      || database.prepare("PRAGMA foreign_key_check").get()) {
      throw new TypeError("invalid session database");
    }
    validateRows(database, {
      includeTeamsEvents: false,
      includeExecutionStatus: false,
      includeCodexPrompt: false,
      includeEvidence: false,
      includeErrorMessage: false,
    });
    transaction(database, () => {
      createTeamsEventsSchema(database);
      database.exec("PRAGMA user_version = 4");
    });
    version = 4;
  }
  if (version === 4) {
    transaction(database, () => {
      const hasExecutionStatus = database.prepare("PRAGMA table_info(turns)").all()
        .some(({ name }) => name === "execution_status");
      if (!hasExecutionStatus) {
        database.exec(`ALTER TABLE turns ADD COLUMN execution_status TEXT NOT NULL DEFAULT 'processing'
          CHECK(execution_status IN ('queued', 'processing', 'succeeded', 'failed', 'interrupted'))`);
      }
      database.exec(`UPDATE turns SET execution_status = CASE
        WHEN status = 'pending' THEN 'interrupted' ELSE status END`);
      database.exec("PRAGMA user_version = 5");
    });
    version = 5;
  }
  if (version === 5) {
    transaction(database, () => {
      const hasCodexPrompt = database.prepare("PRAGMA table_info(turns)").all()
        .some(({ name }) => name === "codex_prompt");
      if (!hasCodexPrompt) database.exec("ALTER TABLE turns ADD COLUMN codex_prompt TEXT");
      const hasEvidence = database.prepare("PRAGMA table_info(turns)").all()
        .some(({ name }) => name === "evidence");
      if (!hasEvidence) database.exec("ALTER TABLE turns ADD COLUMN evidence TEXT");
      addTurnErrorColumn(database);
      addTeamsAckActivityColumn(database);
      database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    return;
  }
  if (version === 6) {
    transaction(database, () => {
      const hasEvidence = database.prepare("PRAGMA table_info(turns)").all()
        .some(({ name }) => name === "evidence");
      if (!hasEvidence) database.exec("ALTER TABLE turns ADD COLUMN evidence TEXT");
      addTurnErrorColumn(database);
      addTeamsAckActivityColumn(database);
      database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    return;
  }
  if (version === 7) {
    transaction(database, () => {
      addTurnErrorColumn(database);
      addTeamsAckActivityColumn(database);
      database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    return;
  }
  if (version === 8) {
    transaction(database, () => {
      addTurnErrorColumn(database);
      database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    });
    return;
  }
  // ponytail: v3만 운영 predecessor다. 데이터 없는 v1/v2 개발 schema는 변환하지 않는다.
  if (version !== 0) throw new TypeError("unsupported session schema");
  const existingTable = database.prepare(`SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1`).get();
  if (existingTable) throw new TypeError("unexpected session schema");

  const createdAt = new Date().toISOString();
  transaction(database, () => {
    database.exec(`CREATE TABLE accounts (
      account_id TEXT PRIMARY KEY
        CHECK(length(account_id) BETWEEN 1 AND 64
          AND account_id NOT GLOB '*[^a-z0-9._-]*'
          AND substr(account_id, 1, 1) GLOB '[a-z0-9]'),
      status TEXT NOT NULL CHECK(status IN ('ready', 'draining', 'reauth_required', 'disabled')),
      is_default INTEGER NOT NULL CHECK(is_default IN (0, 1)),
      created_at TEXT NOT NULL CHECK(length(created_at) > 0),
      updated_at TEXT NOT NULL CHECK(length(updated_at) > 0)
    ) STRICT;
    CREATE UNIQUE INDEX accounts_one_default ON accounts(is_default) WHERE is_default = 1;
    CREATE TABLE conversations (
      session_key TEXT PRIMARY KEY
        CHECK(length(session_key) = 64 AND session_key NOT GLOB '*[^0-9a-f]*'),
      service TEXT NOT NULL CHECK(length(service) BETWEEN 1 AND 64),
      environment TEXT NOT NULL CHECK(length(environment) BETWEEN 1 AND 64),
      provider_conversation_id TEXT NOT NULL CHECK(length(provider_conversation_id) > 0),
      account_id TEXT NOT NULL REFERENCES accounts(account_id) ON DELETE RESTRICT,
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
      execution_status TEXT NOT NULL CHECK(execution_status IN
        ('queued', 'processing', 'succeeded', 'failed', 'interrupted')),
      question TEXT NOT NULL CHECK(length(question) > 0),
      codex_prompt TEXT,
      answer TEXT,
      evidence TEXT,
      error_message TEXT,
      thread_id TEXT CHECK(thread_id IS NULL OR length(thread_id) BETWEEN 1 AND 200),
      basis_json TEXT CHECK(basis_json IS NULL OR json_valid(basis_json)),
      created_at TEXT NOT NULL CHECK(length(created_at) > 0),
      completed_at TEXT,
      CHECK(
        (status = 'pending' AND execution_status IN ('queued', 'processing', 'interrupted')
          AND answer IS NULL AND evidence IS NULL AND error_message IS NULL
          AND thread_id IS NULL AND basis_json IS NULL AND completed_at IS NULL)
        OR (status = 'succeeded' AND execution_status = 'succeeded'
          AND length(answer) > 0
          AND error_message IS NULL AND thread_id IS NOT NULL AND completed_at IS NOT NULL)
        OR (status = 'failed' AND execution_status = 'failed'
          AND answer IS NULL AND evidence IS NULL
          AND (error_message IS NULL OR length(error_message) > 0)
          AND thread_id IS NULL AND basis_json IS NULL AND completed_at IS NOT NULL)
      )
    ) STRICT;
    CREATE INDEX turns_session_id ON turns(session_key, id);`);
    createTeamsEventsSchema(database);
    database.prepare(`INSERT INTO accounts (
        account_id, status, is_default, created_at, updated_at
      ) VALUES (?, 'ready', 1, ?, ?)`)
      .run(defaultAccountId, createdAt, createdAt);
    database.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  });
}

function createTeamsEventsSchema(database) {
  database.exec(`CREATE TABLE teams_events (
    event_key TEXT PRIMARY KEY
      CHECK(length(event_key) = 64 AND event_key NOT GLOB '*[^0-9a-f]*'),
    turn_id INTEGER NOT NULL UNIQUE REFERENCES turns(id) ON DELETE CASCADE,
    ack_activity_id TEXT,
    delivery_status TEXT NOT NULL
      CHECK(delivery_status IN ('pending', 'delivered', 'delivery_failed')),
    created_at TEXT NOT NULL CHECK(length(created_at) > 0),
    updated_at TEXT NOT NULL CHECK(length(updated_at) > 0)
  ) STRICT;`);
}

function addTeamsAckActivityColumn(database) {
  const hasActivityId = database.prepare("PRAGMA table_info(teams_events)").all()
    .some(({ name }) => name === "ack_activity_id");
  if (!hasActivityId) database.exec("ALTER TABLE teams_events ADD COLUMN ack_activity_id TEXT");
}

function addTurnErrorColumn(database) {
  const hasError = database.prepare("PRAGMA table_info(turns)").all()
    .some(({ name }) => name === "error_message");
  if (!hasError) database.exec("ALTER TABLE turns ADD COLUMN error_message TEXT");
}

function validateRows(database, {
  includeTeamsEvents = true,
  includeExecutionStatus = true,
  includeCodexPrompt = true,
  includeEvidence = true,
  includeErrorMessage = true,
} = {}) {
  const accounts = database.prepare(`SELECT account_id, status, is_default, created_at, updated_at
    FROM accounts ORDER BY account_id`).all().map(accountFromRow);
  if (accounts.filter(({ isDefault }) => isDefault).length !== 1) {
    throw new TypeError("invalid default account");
  }
  for (const row of database.prepare(`SELECT session_key, service, environment,
      provider_conversation_id, account_id, created_at, updated_at FROM conversations`).all()) {
    assertSessionKey(row.session_key);
    requiredText(row.service, "service", 64);
    requiredText(row.environment, "env", 64);
    requiredText(row.provider_conversation_id, "conversationId");
    normalizeCodexAccountId(row.account_id);
    normalizeTimestamp(row.created_at);
    normalizeTimestamp(row.updated_at);
  }
  for (const row of database.prepare(`SELECT session_key, thread_id, basis_json, updated_at
      FROM sessions`).all()) {
    sessionFromRow(row);
  }
  const executionColumn = includeExecutionStatus ? "execution_status, " : "";
  const promptColumn = includeCodexPrompt ? "codex_prompt, " : "";
  const evidenceColumn = includeEvidence ? "evidence, " : "";
  const errorColumn = includeErrorMessage ? "error_message, " : "";
  for (const row of database.prepare(`SELECT id, status, ${executionColumn}question, ${promptColumn}answer, ${evidenceColumn}${errorColumn}thread_id,
      basis_json, created_at, completed_at FROM turns`).all()) {
    turnFromRow({
      ...row,
      execution_status: row.execution_status || (row.status === "pending" ? "processing" : row.status),
    });
  }
  if (includeTeamsEvents) {
    for (const row of database.prepare(`SELECT event_key, turn_id, delivery_status,
        ack_activity_id, created_at, updated_at FROM teams_events`).all()) {
      teamsEventFromRow(row);
    }
  }
}

function configureDefaultAccount(database, accountId, updatedAt) {
  transaction(database, () => {
    const existing = database.prepare("SELECT status FROM accounts WHERE account_id = ?")
      .get(accountId);
    if (!existing) throw new TypeError("default account not found");
    if (existing.status !== "ready") throw new TypeError("default account is not ready");
    database.prepare("UPDATE accounts SET is_default = 0, updated_at = ? WHERE is_default = 1")
      .run(updatedAt);
    database.prepare("UPDATE accounts SET is_default = 1, updated_at = ? WHERE account_id = ?")
      .run(updatedAt, accountId);
  });
}

function accountFromRow(row) {
  const id = normalizeCodexAccountId(row.account_id);
  if (!ACCOUNT_STATUSES.has(row.status)
    || ![0, 1].includes(row.is_default)) {
    throw new TypeError("invalid Codex account");
  }
  if (row.created_at !== undefined) normalizeTimestamp(row.created_at);
  if (row.updated_at !== undefined) normalizeTimestamp(row.updated_at);
  const account = { id, status: row.status, isDefault: row.is_default === 1 };
  if (row.conversation_count !== undefined) {
    const conversationCount = Number(row.conversation_count);
    if (!Number.isSafeInteger(conversationCount) || conversationCount < 0) {
      throw new TypeError("invalid Codex account conversation count");
    }
    Object.assign(account, { conversationCount, isBound: conversationCount > 0 });
  }
  return account;
}

function conversationFromRow(row) {
  assertSessionKey(row.session_key);
  const turnCount = Number(row.turn_count);
  const latestDeliveryStatus = row.latest_delivery_status === null
    ? null
    : normalizeDeliveryStatus(row.latest_delivery_status);
  const latestStatus = row.latest_status === "pending"
    ? normalizeExecutionStatus(row.latest_execution_status)
    : row.latest_status;
  if (!Number.isSafeInteger(turnCount) || turnCount < 0
    || (latestStatus !== null && !EXECUTION_STATUSES.has(latestStatus))) {
    throw new TypeError("invalid conversation summary");
  }
  return {
    key: row.session_key,
    service: requiredText(row.service, "service", 64),
    env: requiredText(row.environment, "env", 64),
    conversationId: requiredText(row.provider_conversation_id, "conversationId"),
    accountId: normalizeCodexAccountId(row.account_id),
    latestStatus,
    latestDeliveryStatus,
    turnCount,
    createdAt: normalizeTimestamp(row.created_at),
    updatedAt: normalizeTimestamp(row.updated_at),
  };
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
  const executionStatus = normalizeExecutionStatus(row.execution_status);
  const question = requiredText(row.question, "question");
  const codexPrompt = row.codex_prompt === undefined || row.codex_prompt === null
    ? null
    : requiredText(row.codex_prompt, "Codex prompt");
  const answer = row.answer === null ? null : requiredText(row.answer, "answer");
  const evidence = row.evidence === undefined || row.evidence === null
    ? null
    : requiredText(row.evidence, "evidence");
  const error = row.error_message === undefined || row.error_message === null
    ? null
    : requiredText(row.error_message, "error", MAX_ERROR_MESSAGE_LENGTH);
  const threadId = row.thread_id === null ? null : normalizeThreadId(row.thread_id);
  const basis = row.basis_json === null ? null : normalizeBasis(JSON.parse(row.basis_json));
  const createdAt = normalizeTimestamp(row.created_at);
  const completedAt = row.completed_at === null ? null : normalizeTimestamp(row.completed_at);
  const deliveryStatus = Object.hasOwn(row, "delivery_status")
    ? row.delivery_status === null ? null : normalizeDeliveryStatus(row.delivery_status)
    : undefined;
  if ((row.status === "pending"
      && (!["queued", "processing", "interrupted"].includes(executionStatus)
        || answer !== null || evidence !== null || error !== null
        || threadId !== null || basis !== null || completedAt !== null))
    || (row.status === "succeeded"
      && (executionStatus !== "succeeded" || answer === null || error !== null
        || threadId === null || completedAt === null))
    || (row.status === "failed"
      && (executionStatus !== "failed"
        || answer !== null || evidence !== null || threadId !== null || basis !== null || completedAt === null))) {
    throw new TypeError("invalid turn record");
  }
  return {
    id: row.id,
    status: executionStatus,
    executionStatus,
    question,
    codexPrompt,
    answer,
    evidence,
    error,
    threadId,
    basis,
    createdAt,
    completedAt,
    ...(deliveryStatus !== undefined ? { deliveryStatus } : {}),
  };
}

function conversationTurnFromRow(row) {
  const turn = turnFromRow(row);
  const split = turn.answer === null
    ? { answer: null, evidence: null }
    : splitAnswerEvidence(turn.answer);
  const description = turn.error ? errorExplanation(turn.error) : null;
  return {
    id: turn.id,
    status: turn.status,
    question: turn.question,
    codexPrompt: turn.codexPrompt,
    answer: split.answer,
    evidence: turn.evidence || split.evidence,
    error: turn.error,
    ...(description
      ? { errorDescription: description }
      : {}),
    deliveryStatus: turn.deliveryStatus,
    createdAt: turn.createdAt,
    completedAt: turn.completedAt,
  };
}

function splitAnswerEvidence(value) {
  const full = String(value || "").trim();
  const marker = /(?:^|\n)[ \t]*(?:[-*][ \t]*)?(?:\*\*)?근거(?:\*\*)?[ \t]*:[ \t]*(?:\*\*)?/u.exec(full);
  if (!marker) return { answer: full, evidence: null };
  const answer = full.slice(0, marker.index).trim();
  const evidence = full.slice(marker.index + marker[0].length).trim();
  return answer && evidence ? { answer, evidence } : { answer: full, evidence: null };
}

function teamsEventFromRow(row) {
  normalizeEventKey(row.event_key);
  assertTurnId(row.turn_id);
  if (row.ack_activity_id !== undefined && row.ack_activity_id !== null) {
    requiredText(row.ack_activity_id, "Teams activity ID", 200);
  }
  normalizeDeliveryStatus(row.delivery_status);
  normalizeTimestamp(row.created_at);
  normalizeTimestamp(row.updated_at);
}

function normalizeAccountStatus(value) {
  const status = String(value || "");
  if (!ACCOUNT_STATUSES.has(status)) throw new TypeError("invalid Codex account status");
  return status;
}

function normalizeDeliveryStatus(value, allowPending = true) {
  const status = String(value || "");
  if (!DELIVERY_STATUSES.has(status) || (!allowPending && status === "pending")) {
    throw new TypeError("invalid Teams delivery status");
  }
  return status;
}

function normalizeExecutionStatus(value) {
  const status = String(value || "");
  if (!EXECUTION_STATUSES.has(status)) throw new TypeError("invalid execution status");
  return status;
}

function normalizeEventKey(value) {
  const key = String(value || "");
  if (!/^[a-f0-9]{64}$/.test(key)) throw new TypeError("invalid Teams event key");
  return key;
}

function normalizeConversationPage({
  limit = 50,
  beforeUpdatedAt = null,
  beforeKey = null,
  service = null,
  env = null,
} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
    || (beforeUpdatedAt === null) !== (beforeKey === null)) {
    throw new TypeError("invalid pagination");
  }
  const normalizedService = optionalScopeId(service);
  const normalizedEnv = optionalScopeId(env);
  if (beforeUpdatedAt === null) {
    return {
      limit,
      beforeUpdatedAt: null,
      beforeKey: null,
      service: normalizedService,
      env: normalizedEnv,
    };
  }
  const normalizedKey = String(beforeKey || "");
  assertSessionKey(normalizedKey);
  return {
    limit,
    beforeUpdatedAt: normalizeTimestamp(beforeUpdatedAt),
    beforeKey: normalizedKey,
    service: normalizedService,
    env: normalizedEnv,
  };
}

function optionalScopeId(value) {
  if (value === null || value === undefined || value === "") return null;
  const normalized = String(value);
  if (!SCOPE_ID.test(normalized)) throw new TypeError("invalid scope filter");
  return normalized;
}

function normalizeTurnPage({ limit = 50, beforeTurnId = null } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new TypeError("invalid pagination");
  }
  if (beforeTurnId !== null) assertTurnId(beforeTurnId);
  return { limit, beforeTurnId };
}

function normalizeNewTurn(value) {
  if (!isObject(value)) throw new TypeError("invalid turn");
  const eventKey = value.eventKey == null ? null : normalizeEventKey(value.eventKey);
  const previousEventKey = value.previousEventKey == null
    ? null
    : normalizeEventKey(value.previousEventKey);
  if (previousEventKey && (!eventKey || previousEventKey === eventKey)) {
    throw new TypeError("invalid previous Teams event key");
  }
  return {
    service: requiredText(value.service, "service", 64),
    env: requiredText(value.env, "env", 64),
    conversationId: requiredText(value.conversationId, "conversationId"),
    question: requiredText(value.question, "question"),
    createdAt: normalizeTimestamp(value.createdAt),
    eventKey,
    previousEventKey,
    accountId: value.accountId == null ? null : normalizeCodexAccountId(value.accountId),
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
  const context = value.context === undefined ? null : String(value.context || "");
  if (context !== null && !/^[a-f0-9]{64}$/.test(context)) {
    throw new TypeError("invalid session basis");
  }
  return {
    policy: value.policy,
    repositories: Object.fromEntries(repositories),
    ...(context ? { context } : {}),
  };
}

function requiredText(value, name, maxLength = Infinity) {
  if (typeof value !== "string") throw new TypeError(`invalid ${name}`);
  const text = value.trim();
  if (!text || text.length > maxLength || text.includes("\0")) throw new TypeError(`invalid ${name}`);
  return text;
}

function optionalText(value, name, maxLength = Infinity) {
  if (value === undefined || value === null || value === "") return null;
  return requiredText(value, name, maxLength);
}

function optionalErrorMessage(value) {
  if (value === undefined || value === null || value === "") return null;
  return safeErrorDetail(value);
}

function safeErrorDetail(error) {
  const name = String(error?.name || "").trim().replace(/\s+/g, " ").slice(0, 80);
  const code = String(error?.code || "").trim().replace(/\s+/g, " ").slice(0, 80);
  const exitCode = Number.isInteger(error?.exitCode) ? String(error.exitCode) : "";
  const signal = String(error?.signal || "").trim().replace(/\s+/g, " ").slice(0, 40);
  const raw = error instanceof Error
    ? error.message
    : error?.message || error?.stderrTail || error?.stdoutTail || error;
  let message = String(raw || "unknown error").replace(/\s+/g, " ").trim();
  message = redactSensitiveText(message);
  const parts = [];
  if (name) parts.push(`name=${name}`);
  if (code) parts.push(`code=${code}`);
  if (exitCode) parts.push(`exitCode=${exitCode}`);
  if (signal) parts.push(`signal=${signal}`);
  if (message) parts.push(`message=${message}`);
  return parts.join(" ").slice(0, MAX_ERROR_MESSAGE_LENGTH) || "unknown error";
}

const ERROR_EXPLANATIONS = [
  [/(?:name=AbortError\b|code=ABORT_ERR\b)/i,
    "실행 중인 작업이 중단되었습니다. 재배포·서버 재시작 중이었다면 정상적인 종료 과정에서 발생할 수 있습니다."],
  [/name=CodexTimeoutError\b|Codex timed out/i,
    "Codex 응답이 제한 시간(30분) 안에 완료되지 않아 중단되었습니다."],
  [/unsupported_value|reasoning\.effort/i,
    "선택한 모델이 해당 추론 수준을 지원하지 않습니다. 모델별 지원 목록을 확인하세요."],
  [/QUEUE_FULL|QueueFullError|project queue is full/i,
    "동시에 처리 중인 질문이 많아 대기열이 가득 찼습니다. 잠시 후 다시 시도하세요."],
  [/Codex account is (?:not authenticated|unavailable)|authentication.*(?:failed|error)|login.*failed/i,
    "Codex 계정이 인증되지 않았거나 사용할 수 없습니다. 관리자에서 계정 상태를 확인하세요."],
  [/RepositorySyncError|REPOSITORY_SYNC_FAILED|repository synchronization failed/i,
    "정책·코드 저장소를 동기화하지 못했습니다. 저장소 설정과 접근 권한을 확인하세요."],
  [/SessionStoreError|session storage unavailable/i,
    "대화 기록 저장소를 읽거나 쓰지 못했습니다. 관리자 로그를 확인하세요."],
  [/invalid structured response|empty response/i,
    "Codex가 약속된 응답 형식(JSON)으로 답변하지 않았습니다."],
];

function errorExplanation(error) {
  const detail = typeof error === "string" ? error : safeErrorDetail(error);
  return ERROR_EXPLANATIONS.find(([pattern]) => pattern.test(detail))?.[1] || null;
}

function redactSensitiveText(value) {
  return String(value)
    .replace(/\b(?:authorization|cookie)\s*:\s*\S+(?:\s+\S+)?/gi, "[redacted]")
    .replace(/\b(?:bearer|basic)\s+\S+/gi, "[redacted]")
    .replace(/\S*(?:token|secret|password|api[_-]?key|authorization|cookie)\S*/gi, "[redacted]")
    .replace(/\S*auth\.json\S*/gi, "[redacted-auth-path]")
    .replace(/\b(CODEX_HOME|CODEX_SQLITE_HOME|CLIENT_SECRET|ACCESS_TOKEN|REFRESH_TOKEN)=\S+/gi, "$1=[redacted]");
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

export { SessionStoreError, createSessionStore, errorExplanation, safeErrorDetail };

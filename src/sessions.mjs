import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

class SessionStoreError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = "SessionStoreError";
  }
}

function createSessionStore({ filePath }) {
  if (!filePath) throw new TypeError("session filePath is required");

  let state = null;
  let loading = null;
  let writeTail = Promise.resolve();

  async function initialize() {
    await currentState();
  }

  async function get(key) {
    assertSessionKey(key);
    const record = (await currentState()).sessions[key];
    return record ? structuredClone(record) : null;
  }

  async function set(key, record) {
    assertSessionKey(key);
    const normalized = normalizeRecord(record);
    const operation = writeTail.catch(() => {}).then(async () => {
      const current = await currentState();
      const next = {
        version: 1,
        sessions: { ...current.sessions, [key]: normalized },
      };
      await writeState(filePath, next);
      state = next;
    });
    writeTail = operation;
    await operation;
  }

  async function currentState() {
    if (state) return state;
    loading ||= readState(filePath);
    try {
      state = await loading;
      return state;
    } finally {
      loading = null;
    }
  }

  return { get, initialize, set };
}

async function readState(filePath) {
  let text;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { version: 1, sessions: {} };
    throw new SessionStoreError("세션 저장소를 읽을 수 없습니다.", error);
  }

  try {
    return normalizeState(JSON.parse(text));
  } catch (error) {
    throw new SessionStoreError("세션 저장소가 손상되었습니다.", error);
  }
}

function normalizeState(value) {
  if (!isObject(value) || value.version !== 1 || !isObject(value.sessions)) {
    throw new TypeError("invalid session state");
  }
  return {
    version: 1,
    sessions: Object.fromEntries(
      Object.entries(value.sessions).map(([key, record]) => {
        assertSessionKey(key);
        return [key, normalizeRecord(record)];
      }),
    ),
  };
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

async function writeState(filePath, value) {
  const directory = dirname(filePath);
  const temporaryPath = join(directory, `.sessions-${process.pid}-${randomUUID()}.tmp`);
  await mkdir(directory, { recursive: true, mode: 0o700 });

  let handle;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryPath, filePath);
    await syncDirectory(directory);
  } catch (error) {
    await handle?.close().catch(() => {});
    await unlink(temporaryPath).catch(() => {});
    throw new SessionStoreError("세션 저장소를 기록할 수 없습니다.", error);
  }
}

async function syncDirectory(directory) {
  const handle = await open(directory, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export { SessionStoreError, createSessionStore };

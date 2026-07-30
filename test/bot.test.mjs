import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import {
  CodexTimeoutError,
  codexClientOptions,
  codexEnvironment,
  createCodexQa,
} from "../src/codex.mjs";
import { createPolicyBotRequestHandler, listen } from "../src/server.mjs";
import { SessionStoreError, createSessionStore } from "../src/sessions.mjs";

const temporaryDirectories = [];
const SERVICE = "orders";
const ENV = "dev";
const BASIS = {
  policy: "a".repeat(40),
  repositories: {
    backend: "b".repeat(40),
    frontend: "c".repeat(40),
  },
};

after(async () => {
  const { rm } = await import("node:fs/promises");
  await Promise.all(temporaryDirectories.map((path) => rm(path, { recursive: true, force: true })));
});

test("첫 질문을 저장하고 재시작 후 기존 Codex thread를 재개한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.json");
  const firstCodex = fakeCodex();
  const firstQa = createCodexQa({
    codex: firstCodex,
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath }),
    now: () => new Date("2026-07-30T00:00:00.000Z"),
  });

  const first = await firstQa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "conversation-1",
    message: "정책은?",
  });
  assert.equal(first.resumed, false);
  assert.deepEqual(first.basis, BASIS);
  assert.deepEqual(firstCodex.calls.map(({ type }) => type), ["start", "run"]);

  const secondCodex = fakeCodex();
  const secondQa = createCodexQa({
    codex: secondCodex,
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath }),
  });
  const second = await secondQa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "conversation-1",
    message: "근거는?",
  });

  assert.equal(second.resumed, true);
  assert.deepEqual(secondCodex.calls.slice(0, 2), [
    { type: "resume", id: "thread-1", options: readOnlyOptions(root) },
    { type: "run", id: "thread-1", message: secondCodex.calls[1].message },
  ]);
  assert.match(secondCodex.calls[1].message, /질문:\n근거는\?/);
  assert.match(secondCodex.calls[1].message, new RegExp(BASIS.policy));
});

test("같은 scope의 동시 질문을 직렬화한다", async () => {
  const root = await temporaryDirectory();
  const codex = fakeCodex({ waitForRelease: true });
  const qa = createCodexQa({
    codex,
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath: join(root, "sessions.json") }),
  });

  const first = qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "first",
    message: "첫 질문",
  });
  await codex.started;
  const second = qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "second",
    message: "둘째 질문",
  });
  assert.equal(codex.calls.filter(({ type }) => type === "run").length, 1);
  codex.release();
  await Promise.all([first, second]);

  assert.deepEqual(codex.calls.filter(({ type }) => type === "run").map(({ id }) => id), [
    "thread-1",
    "thread-2",
  ]);
});

test("basis가 바뀌면 기존 thread를 재개하지 않는다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.json") });
  const repositories = fakeRepositories(root);
  await createCodexQa({ codex: fakeCodex(), repositories, sessions }).ask({
    service: SERVICE,
    env: ENV,
    conversationId: "conversation",
    message: "첫 질문",
  });

  repositories.setBasis({
    ...BASIS,
    repositories: {
      ...BASIS.repositories,
      frontend: "d".repeat(40),
    },
  });
  const codex = fakeCodex();
  const result = await createCodexQa({ codex, repositories, sessions }).ask({
    service: SERVICE,
    env: ENV,
    conversationId: "conversation",
    message: "변경 후 질문",
  });

  assert.equal(result.resumed, false);
  assert.equal(result.rotated, true);
  assert.deepEqual(codex.calls.map(({ type }) => type), ["start", "run"]);
});

test("사라진 Codex thread는 한 번 새 thread로 교체한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.json");
  const sessions = createSessionStore({ filePath });
  const repositories = fakeRepositories(root);
  const initialCodex = fakeCodex();
  await createCodexQa({ codex: initialCodex, repositories, sessions })
    .ask({
      service: SERVICE,
      env: ENV,
      conversationId: "conversation",
      message: "첫 질문",
    });

  const codex = fakeCodex({ missingThreadId: "thread-1" });
  const result = await createCodexQa({ codex, repositories, sessions })
    .ask({
      service: SERVICE,
      env: ENV,
      conversationId: "conversation",
      message: "후속 질문",
    });

  assert.equal(result.resumed, false);
  assert.equal(result.rotated, true);
  assert.deepEqual(codex.calls.map(({ type }) => type), ["resume", "run", "start", "run"]);
});

test("Codex 제한 시간을 전용 오류로 반환한다", async () => {
  const root = await temporaryDirectory();
  const qa = createCodexQa({
    codex: fakeCodex({ waitForAbort: true }),
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath: join(root, "sessions.json") }),
    timeoutMs: 1,
  });

  await assert.rejects(
    qa.ask({
      service: SERVICE,
      env: ENV,
      conversationId: "timeout",
      message: "질문",
    }),
    CodexTimeoutError,
  );
});

test("손상된 세션 저장소를 덮어쓰지 않는다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.json");
  await writeFile(filePath, "not-json\n");
  const store = createSessionStore({ filePath });

  await assert.rejects(store.initialize(), SessionStoreError);
  assert.equal(await readFile(filePath, "utf8"), "not-json\n");
});

test("잘못된 commit basis가 있는 세션 저장소를 거부한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.json");
  await writeFile(filePath, JSON.stringify({
    version: 1,
    sessions: {
      ["a".repeat(64)]: {
        threadId: "thread-1",
        basis: {
          policy: "b".repeat(41),
          repositories: { backend: "c".repeat(40) },
        },
        updatedAt: "2026-07-30T00:00:00.000Z",
      },
    },
  }));

  await assert.rejects(
    createSessionStore({ filePath }).initialize(),
    SessionStoreError,
  );
});

test("Codex 자식 환경에서 일반 secret을 제외한다", () => {
  assert.deepEqual(
    codexEnvironment({ HOME: "/home/bot", PATH: "/bin", OPENAI_API_KEY: "secret", TEAMS_SECRET: "secret" }),
    { PATH: "/bin", HOME: "/home/bot" },
  );
  const options = codexClientOptions({ HOME: "/home/bot", PATH: "/bin" });
  assert.match(options.config.developer_instructions, /secret/);
  assert.equal(options.config.features.apps, false);
});

test("HTTP 경계가 정상 요청과 과대 요청을 구분한다", async () => {
  const calls = [];
  const handler = createPolicyBotRequestHandler({
    qa: { ask: async (input) => (calls.push(input), { answer: "답", resumed: false, usage: null }) },
  });

  const health = await request(handler, { method: "GET", url: "/health" });
  assert.equal(health.status, 200);

  const chat = await request(handler, {
    method: "POST",
    url: "/api/chat",
    body: chatBody("질문"),
  });
  assert.equal(chat.status, 200);
  assert.deepEqual(calls, [{
    service: SERVICE,
    env: ENV,
    conversationId: "conversation",
    message: "질문",
  }]);

  const boundary = await request(handler, {
    method: "POST",
    url: "/api/chat",
    body: chatBody("a".repeat(8192)),
  });
  assert.equal(boundary.status, 200);

  const messageTooLarge = await request(handler, {
    method: "POST",
    url: "/api/chat",
    body: chatBody("a".repeat(8193)),
  });
  assert.equal(messageTooLarge.status, 400);

  const large = await request(handler, {
    method: "POST",
    url: "/api/chat",
    body: chatBody("a".repeat(10 * 1024)),
  });
  assert.equal(large.status, 413);

  const timedOut = await createPolicyBotRequestHandler({
    qa: { ask: async () => { throw new CodexTimeoutError(); } },
  });
  const timeoutResponse = await request(timedOut, {
    method: "POST",
    url: "/api/chat",
    body: chatBody("질문"),
  });
  assert.equal(timeoutResponse.status, 504);
});

test("서버 시작 오류를 호출자에게 반환한다", async () => {
  const server = new EventEmitter();
  server.listen = () => queueMicrotask(() => server.emit("error", new Error("bind failed")));
  await assert.rejects(listen(server, 5050), /bind failed/);
});

async function temporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), "policy-bot-test-"));
  temporaryDirectories.push(path);
  return path;
}

function chatBody(message) {
  return JSON.stringify({
    service: SERVICE,
    env: ENV,
    conversationId: "conversation",
    message,
  });
}

function fakeRepositories(workingDirectory, initialBasis = BASIS) {
  let basis = structuredClone(initialBasis);
  return {
    async sync() {
      return { workingDirectory, basis: structuredClone(basis) };
    },
    setBasis(value) {
      basis = structuredClone(value);
    },
  };
}

function fakeCodex({ missingThreadId = null, waitForAbort = false, waitForRelease = false } = {}) {
  const calls = [];
  let release;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let nextId = missingThreadId === "thread-1" ? 2 : 1;

  function thread(id) {
    const value = { id };
    value.run = async (message, { signal } = {}) => {
      value.id ||= `thread-${nextId++}`;
      calls.push({ type: "run", id: value.id, message });
      markStarted();
      if (value.id === missingThreadId) throw new Error(`thread ${value.id} not found`);
      if (waitForAbort) {
        await new Promise((resolve, reject) => {
          const keepAlive = setTimeout(resolve, 1000);
          signal.addEventListener("abort", () => {
            clearTimeout(keepAlive);
            reject(signal.reason);
          }, { once: true });
        });
      }
      if (waitForRelease && calls.filter(({ type }) => type === "run").length === 1) await gate;
      return { finalResponse: "답변", usage: null };
    };
    return value;
  }

  return {
    calls,
    started,
    release,
    startThread(options) {
      calls.push({ type: "start", options });
      return thread(null);
    },
    resumeThread(id, options) {
      calls.push({ type: "resume", id, options });
      return thread(id);
    },
  };
}

function readOnlyOptions(workingDirectory) {
  return {
    workingDirectory,
    skipGitRepoCheck: true,
    sandboxMode: "read-only",
    networkAccessEnabled: false,
    webSearchMode: "disabled",
    approvalPolicy: "never",
  };
}

async function request(handler, { method, url, body = "" }) {
  const input = Readable.from(body ? [Buffer.from(body)] : []);
  input.method = method;
  input.url = url;
  input.headers = body
    ? { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)) }
    : {};
  const output = {
    status: null,
    headers: null,
    body: "",
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(value = "") {
      this.body += value;
    },
  };
  await handler(input, output);
  return output;
}

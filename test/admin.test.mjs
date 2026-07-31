import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { after, test } from "node:test";
import { codexAccountEnvironment } from "../src/accounts.mjs";
import { adminConfiguration, createAdminRequestHandler } from "../src/admin.mjs";
import { createDeviceLoginManager } from "../src/device-login.mjs";
import { createSessionStore } from "../src/sessions.mjs";

const temporaryDirectories = [];

after(async () => {
  await Promise.all(temporaryDirectories.map((path) => rm(path, { recursive: true, force: true })));
});

test("device login 완료 후 검증된 계정만 ready로 바꾼다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  await sessions.initialize();
  const children = [];
  const verified = [];
  const manager = createDeviceLoginManager({
    accountEnvironment: (accountId) => codexAccountEnvironment({
      CODEX_HOME: join(root, "codex"),
      POLICY_BOT_ADMIN_TOKEN: "must-not-leak",
    }, accountId),
    dataDirectory: join(root, "data"),
    sessions,
    spawnImpl: respondingSpawn(children),
    verifyLogin: async ({ codexEnv }) => { verified.push(["login", codexEnv.CODEX_HOME]); },
    verifySandbox: async ({ codexEnv }) => { verified.push(["sandbox", codexEnv.CODEX_HOME]); },
  });

  const login = await manager.start("account-a");
  assert.deepEqual(login, {
    accountId: "account-a",
    status: "pending",
    verificationUrl: "https://auth.openai.com/codex/device",
    userCode: "ABCD-1234",
    pollAfterMs: 1_000,
  });
  assert.equal(children[0].spawnOptions.env.POLICY_BOT_ADMIN_TOKEN, undefined);
  assert.match(children[0].spawnOptions.env.CODEX_HOME, /account-a$/);
  children[0].complete(true);
  await waitFor(() => manager.get("account-a").status === "completed");

  assert.deepEqual(verified.map(([type]) => type), ["login", "sandbox"]);
  assert.deepEqual((await sessions.listAccounts()).find(({ id }) => id === "account-a"), {
    id: "account-a",
    status: "ready",
    isDefault: false,
    conversationCount: 0,
    isBound: false,
  });
  assert.deepEqual(manager.get("account-a"), {
    accountId: "account-a",
    status: "completed",
    verificationUrl: null,
    userCode: null,
    pollAfterMs: 1_000,
  });
});

test("device login 취소와 실패는 code와 원시 오류를 남기지 않는다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  await sessions.initialize();
  const children = [];
  const manager = createDeviceLoginManager({
    accountEnvironment: (accountId) => codexAccountEnvironment({
      CODEX_HOME: join(root, "codex"),
    }, accountId),
    dataDirectory: join(root, "data"),
    sessions,
    spawnImpl: respondingSpawn(children),
    verifyLogin: async () => { throw new Error("token=private-secret"); },
    verifySandbox: async () => {},
  });

  await manager.start("cancelled");
  assert.equal(manager.cancel("cancelled"), true);
  assert.equal(children[0].messages.some(({ method }) => method === "account/login/cancel"), true);
  assert.equal(manager.get("cancelled").status, "cancelled");
  assert.equal(manager.get("cancelled").userCode, null);

  await manager.start("failed");
  children[1].complete(true, "token=private-secret");
  await waitFor(() => manager.get("failed").status === "failed");
  assert.equal(JSON.stringify(manager.get("failed")).includes("private-secret"), false);
  assert.equal((await sessions.listAccounts()).find(({ id }) => id === "failed").status,
    "reauth_required");
  await assert.rejects(manager.start("default"), /기존 Codex 계정은 새 ID/);
  await manager.dispose();
});

test("device login 준비 중 취소가 시작 Promise와 child를 종료한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  await sessions.initialize();
  const children = [];
  const manager = createDeviceLoginManager({
    accountEnvironment: (accountId) => codexAccountEnvironment({
      CODEX_HOME: join(root, "codex"),
    }, accountId),
    dataDirectory: join(root, "data"),
    sessions,
    spawnImpl: silentSpawn(children),
    verifyLogin: async () => {},
    verifySandbox: async () => {},
  });

  const starting = manager.start("starting");
  await waitFor(() => children.length === 1);
  assert.equal(manager.cancel("starting"), true);
  await assert.rejects(starting, /취소/);
  assert.equal(manager.get("starting").status, "cancelled");
  assert.deepEqual(children[0].killSignals, ["SIGTERM"]);
});

test("device login 검증 중 종료가 계정을 ready로 바꾸지 않는다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  await sessions.initialize();
  const children = [];
  let releaseReady;
  let readyStarted = false;
  const readyGate = new Promise((resolve) => { releaseReady = resolve; });
  const guardedSessions = {
    ...sessions,
    async setAccountStatus(accountId, status) {
      if (status === "ready") {
        readyStarted = true;
        await readyGate;
      }
      return sessions.setAccountStatus(accountId, status);
    },
  };
  const manager = createDeviceLoginManager({
    accountEnvironment: (accountId) => codexAccountEnvironment({
      CODEX_HOME: join(root, "codex"),
    }, accountId),
    dataDirectory: join(root, "data"),
    sessions: guardedSessions,
    spawnImpl: respondingSpawn(children),
    verifyLogin: async () => {},
    verifySandbox: async () => {},
  });

  await manager.start("verifying");
  children[0].complete(true);
  await waitFor(() => readyStarted);
  const stopping = manager.dispose();
  releaseReady();
  await stopping;

  assert.equal(manager.get("verifying").status, "cancelled");
  assert.equal((await sessions.listAccounts()).find(({ id }) => id === "verifying").status,
    "reauth_required");
});

test("device login 종료가 응답 없는 child를 강제 종료할 때까지 기다린다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  await sessions.initialize();
  const children = [];
  const manager = createDeviceLoginManager({
    accountEnvironment: (accountId) => codexAccountEnvironment({
      CODEX_HOME: join(root, "codex"),
    }, accountId),
    dataDirectory: join(root, "data"),
    sessions,
    spawnImpl: stubbornSpawn(children),
    verifyLogin: async () => {},
    verifySandbox: async () => {},
    killGraceMs: 5,
  });

  const starting = manager.start("stubborn");
  await waitFor(() => children.length === 1);
  const stopping = manager.dispose();
  await assert.rejects(starting, /취소/);
  await stopping;

  assert.deepEqual(children[0].killSignals, ["SIGTERM", "SIGKILL"]);
});

test("관리자 API가 token, loopback, same-origin 뒤에서 계정과 대화를 관리한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const key = "a".repeat(64);
  const { turnId } = await sessions.startTurn(key, {
    service: "orders",
    env: "dev",
    conversationId: "teams-conversation",
    question: "정책은?",
    createdAt: "2026-07-31T00:00:00.000Z",
    eventKey: "e".repeat(64),
  });
  await sessions.finishTurn(turnId, { completedAt: "2026-07-31T00:00:01.000Z" });
  await sessions.finishTeamsEvent(
    "e".repeat(64),
    "delivery_failed",
    "2026-07-31T00:00:02.000Z",
  );
  await sessions.registerAccount("account-b");
  await sessions.setAccountStatus("account-b", "ready");
  const token = "a".repeat(32);
  const loginCalls = [];
  const verificationCalls = [];
  let verificationAllowed = false;
  const handler = createAdminRequestHandler({
    sessions,
    token,
    verifyAccount: async (accountId) => {
      verificationCalls.push(accountId);
      if (!verificationAllowed) throw new Error("token=must-not-leak");
    },
    logins: {
      cancel: () => true,
      get: () => null,
      start: async (accountId) => {
        loginCalls.push(accountId);
        return { accountId, status: "pending", userCode: "CODE", verificationUrl: "https://example.test" };
      },
    },
  });

  assert.equal((await adminRequest(handler, { url: "/api/admin/accounts" })).status, 401);
  assert.equal((await adminRequest(handler, {
    url: "/api/admin/accounts", token, host: "attacker.example",
  })).status, 421);
  const page = await adminRequest(handler, { url: "/admin" });
  assert.equal(page.status, 200);
  assert.match(page.body, /Policy Bot 운영실/);
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);

  const accounts = await adminRequest(handler, { url: "/api/admin/accounts", token });
  assert.equal(accounts.status, 200);
  assert.equal(JSON.parse(accounts.body).data.length, 2);
  assert.equal(accounts.body.includes(token), false);

  const rejectedMutation = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/accounts/account-b/default",
    token,
    body: "{}",
    origin: "http://evil.example",
  });
  assert.equal(rejectedMutation.status, 403);
  assert.equal((await sessions.listAccounts()).find(({ id }) => id === "default").isDefault, true);

  const unverified = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/accounts/account-b/default",
    token,
    body: "{}",
  });
  assert.equal(unverified.status, 409);
  assert.equal(unverified.body.includes("must-not-leak"), false);
  assert.equal((await sessions.listAccounts()).find(({ id }) => id === "default").isDefault, true);

  verificationAllowed = true;
  const changed = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/accounts/account-b/default",
    token,
    body: "{}",
  });
  assert.equal(changed.status, 200);
  assert.deepEqual(verificationCalls, ["account-b", "account-b"]);
  assert.equal((await sessions.listAccounts()).find(({ id }) => id === "account-b").isDefault, true);

  const conversations = await adminRequest(handler, {
    url: "/api/admin/conversations?limit=10",
    token,
  });
  const conversation = JSON.parse(conversations.body).data.items[0];
  assert.equal(conversation.conversationId, "teams-conversation");
  assert.equal(conversation.latestDeliveryStatus, "delivery_failed");
  const detail = await adminRequest(handler, {
    url: `/api/admin/conversations/${key}?limit=10`,
    token,
  });
  const detailData = JSON.parse(detail.body).data;
  assert.equal(detailData.turns.items[0].question, "정책은?");
  assert.equal(detailData.turns.items[0].deliveryStatus, "delivery_failed");
  assert.equal(Object.hasOwn(detailData.turns.items[0], "threadId"), false);

  const login = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/accounts/new-account/device-login",
    token,
    body: "{}",
  });
  assert.equal(login.status, 202);
  assert.deepEqual(loginCalls, ["new-account"]);
  assert.equal(JSON.parse(login.body).data.userCode, "CODE");

  assert.deepEqual(adminConfiguration({}), null);
  assert.throws(
    () => adminConfiguration({ POLICY_BOT_ADMIN_TOKEN: "short" }),
    /32-256/,
  );
});

function respondingSpawn(children) {
  return (command, args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.messages = [];
    child.killSignals = [];
    child.spawnArgs = [command, args];
    child.spawnOptions = options;
    child.stdin = {
      write(chunk) {
        const message = JSON.parse(String(chunk).trim());
        child.messages.push(message);
        if (message.method === "initialize") {
          queueMicrotask(() => respond(child, { id: 1, result: {} }));
        }
        if (message.method === "account/login/start") {
          queueMicrotask(() => respond(child, {
            id: 2,
            result: {
              type: "chatgptDeviceCode",
              loginId: `login-${children.length}`,
              verificationUrl: "https://auth.openai.com/codex/device",
              userCode: "ABCD-1234",
            },
          }));
        }
        if (message.method === "account/read") {
          queueMicrotask(() => respond(child, {
            id: 3,
            result: {
              account: { type: "chatgpt", email: "admin@example.test", planType: "plus" },
              requiresOpenaiAuth: true,
            },
          }));
        }
        return true;
      },
      end() {},
      on() {},
    };
    child.kill = (signal) => {
      child.killSignals.push(signal);
      queueMicrotask(() => child.emit("close", 0));
      return true;
    };
    child.complete = (success, error = null) => respond(child, {
      method: "account/login/completed",
      params: { loginId: `login-${children.indexOf(child) + 1}`, success, error },
    });
    children.push(child);
    return child;
  };
}

function silentSpawn(children) {
  return (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.spawnOptions = options;
    child.killSignals = [];
    child.stdin = { write() { return true; }, end() {}, on() {} };
    child.kill = (signal) => {
      child.killSignals.push(signal);
      queueMicrotask(() => child.emit("close", 0));
      return true;
    };
    children.push(child);
    return child;
  };
}

function stubbornSpawn(children) {
  return (_command, _args, options) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.spawnOptions = options;
    child.killSignals = [];
    child.stdin = { write() { return true; }, end() {}, on() {} };
    child.kill = (signal) => {
      child.killSignals.push(signal);
      if (signal === "SIGKILL") queueMicrotask(() => child.emit("close", 0));
      return true;
    };
    children.push(child);
    return child;
  };
}

function respond(child, message) {
  child.stdout.write(`${JSON.stringify(message)}\n`);
}

async function waitFor(predicate, timeoutMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("condition timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function adminRequest(handler, {
  method = "GET",
  url,
  token,
  body = "",
  host = "127.0.0.1:5051",
  origin,
} = {}) {
  const input = Readable.from(body ? [Buffer.from(body)] : []);
  input.method = method;
  input.url = url;
  input.headers = { host };
  if (token) input.headers.authorization = `Bearer ${token}`;
  if (origin) input.headers.origin = origin;
  if (method !== "GET") {
    input.headers["content-type"] = "application/json";
    input.headers["x-policy-bot-admin"] = "1";
  }
  const output = {
    status: null,
    headers: {},
    chunks: [],
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
    },
    end(value = "") {
      this.chunks.push(Buffer.isBuffer(value) ? value : Buffer.from(value));
    },
  };
  await handler(input, output);
  return { ...output, body: Buffer.concat(output.chunks).toString("utf8") };
}

async function temporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), "policy-bot-admin-test-"));
  temporaryDirectories.push(path);
  return path;
}

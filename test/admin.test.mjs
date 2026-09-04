import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { after, test } from "node:test";
import { codexAccountEnvironment } from "../src/accounts.mjs";
import {
  adminConfiguration,
  createAdminRequestHandler,
  operationalReadiness,
} from "../src/admin.mjs";
import { createDeviceLoginManager } from "../src/device-login.mjs";
import { RepositorySyncError } from "../src/repositories.mjs";
import { createSessionStore } from "../src/sessions.mjs";
import { createSettingsStore } from "../src/settings.mjs";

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

test("device login은 app-server account/read 후 별도 사전검증 없이 계정을 ready로 만든다", async () => {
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
    verifyLogin: null,
    verifySandbox: null,
  });

  await manager.start("without-sandbox");
  children[0].complete(true);
  await waitFor(() => manager.get("without-sandbox").status === "completed");

  assert.equal((await sessions.listAccounts()).find(({ id }) => id === "without-sandbox").status,
    "ready");
  await manager.dispose();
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

test("운영 준비 상태는 Bot·Codex·Git·공개 endpoint를 안전하게 요약한다", () => {
  const project = adminProject();
  project.teams = { ...project.teams, passwordConfigured: true };
  const readiness = operationalReadiness({
    settings: {
      restartRequired: false,
      network: {
        gitTokenConfigured: true,
        publicDomain: "company.example.com",
        tunnelTokenConfigured: true,
      },
      projects: [project],
    },
    accounts: [{ id: "account-b", status: "ready" }],
    runtime: { mode: "teams", configured: true, ready: true, listening: true, draining: false },
  });

  assert.equal(readiness.overall, "ready");
  assert.deepEqual(readiness.checks.map(({ id, status }) => ({ id, status })), [
    { id: "bot", status: "ready" },
    { id: "codex", status: "ready" },
    { id: "git", status: "ready" },
    { id: "ingress", status: "ready" },
  ]);
  assert.deepEqual(readiness.blockers, []);
  assert.equal(JSON.stringify(readiness).includes("teams-secret-value"), false);
});

test("관리자 API가 프로젝트·계정·대화를 보호하고 내부망 무인증을 지원한다", async () => {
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
  await sessions.setTurnPrompt(turnId, "자료 기준 commit:\n질문:\n정책은?");
  await sessions.finishTurn(turnId, { completedAt: "2026-07-31T00:00:01.000Z" });
  await sessions.finishTeamsEvent(
    "e".repeat(64),
    "delivery_failed",
    "2026-07-31T00:00:02.000Z",
  );
  await sessions.registerAccount("account-b");
  await sessions.setAccountStatus("account-b", "ready");
  const settings = createSettingsStore({ filePath: join(root, "settings.json") });
  await settings.initialize();
  const token = "a".repeat(32);
  const loginCalls = [];
  const inspectionCalls = [];
  const verificationCalls = [];
  let settingsChanges = 0;
  let verificationAllowed = false;
  const handler = createAdminRequestHandler({
    sessions,
    settings,
    runtimeStatus: () => ({
      mode: "teams", configured: true, ready: true, listening: true, draining: false,
    }),
    inspectSource: async (source) => {
      inspectionCalls.push(source);
      if (source.url.includes("unreachable")) {
        throw new RepositorySyncError("GIT_COMMAND_FAILED");
      }
      return {
        commit: "a".repeat(40),
        entries: [
          { path: ".", type: "directory" },
          { path: "docs/policy.md", type: "file" },
        ],
        truncated: false,
      };
    },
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
    onSettingsChanged: async () => { settingsChanges += 1; },
  });

  assert.equal((await adminRequest(handler, { url: "/api/admin/accounts" })).status, 401);
  assert.equal((await adminRequest(handler, {
    url: "/api/admin/accounts", token, host: "attacker.example",
  })).status, 421);
  const page = await adminRequest(handler, { url: "/admin" });
  assert.equal(page.status, 200);
  assert.match(page.body, /Policy Bot 운영실/);
  assert.match(page.body, /프로젝트 추가/);
  assert.match(page.body, /운영 준비 상태/);
  assert.match(page.body, /Client secret 값/);
  assert.match(page.body, /프로젝트명 · URL path/);
  assert.match(page.body, /이 봇이 사용할 계정/);
  assert.match(page.body, /project-endpoint-preview/);
  assert.doesNotMatch(page.body, /id="project-id"/);
  assert.match(page.body, /모든 프로젝트가 Git 인증과 공개 endpoint 하나를 공유/);
  assert.match(page.body, /source-picker-dialog/);
  assert.match(page.body, /읽을 파일·폴더 선택/);
  assert.match(page.body, /source-path-notes/);
  assert.match(page.body, /id="prompt-settings-title"/);
  assert.match(page.body, /공통 --help/);
  assert.match(page.body, /id="save-ai-settings"/);
  assert.match(page.body, /추가 지침 \(선택\)/);
  assert.match(page.body, /최종 프롬프트/);
  assert.match(page.body, /reading-prompt-preview/);
  assert.match(page.body, /AI 전달 프롬프트 미리보기/);
  assert.match(page.body, /id="git-token"/);
  assert.match(page.body, /id="git-token-toggle"/);
  assert.match(page.body, /id="tunnel-token-toggle"/);
  assert.match(page.body, /id="teams-password-toggle"/);
  assert.match(page.body, /class="secret-field"/);
  assert.match(page.body, /Classic PAT는 쓰기 권한도 포함/);
  assert(page.body.indexOf('aria-label="공통 설정"') < page.body.indexOf('aria-labelledby="settings-title"'));
  assert.match(page.headers["content-security-policy"], /frame-ancestors 'none'/);
  const adminScript = await adminRequest(handler, { url: "/admin/admin.js" });
  assert.equal(adminScript.status, 200);
  assert.match(adminScript.body, /\/api\/admin\/sources\/inspect/);
  assert.match(adminScript.body, /\/api\/admin\/readiness/);
  assert.match(adminScript.body, /Git 확인/);
  assert.match(adminScript.body, /path-tree-node/);
  assert.match(adminScript.body, /탐색 인덱스/);
  assert.match(adminScript.body, /이번 turn 참조 범위/);
  assert.match(adminScript.body, /Codex 공통 지침 \(수정 불가\)/);
  assert.match(adminScript.body, /응답 형식 \(서버 고정\)/);
  assert.match(adminScript.body, /Codex 공통 지침 \(서버 고정\)/);
  assert.match(adminScript.body, /짧은 구조화 보고서형/);
  assert.match(adminScript.body, /추가로 확인하면 좋은 내용/);
  assert.match(adminScript.body, /후속 질문을 1~3개 반드시 제안한다/);
  assert.match(adminScript.body, /turn별 프롬프트 예시/);
  assert.match(adminScript.body, /참조 조건/);
  assert.match(adminScript.body, /내용 설명/);
  assert.match(adminScript.body, /연결 삭제/);
  assert.match(adminScript.body, /function toggleSecretField/);
  assert.match(adminScript.body, /window\.isSecureContext/);
  assert.match(adminScript.body, /document\.addEventListener\("copy"/);
  assert.match(adminScript.body, /document\.execCommand\("copy"\)/);
  const conversationPage = await adminRequest(handler, { url: "/admin/conversations" });
  assert.equal(conversationPage.status, 200);
  assert.match(conversationPage.body, /대화 목록/);
  assert.match(conversationPage.body, /project-filter/);
  assert.match(conversationPage.body, /<dialog id="conversation-dialog"/);
  const conversationScript = await adminRequest(handler, { url: "/admin/conversations.js" });
  assert.equal(conversationScript.status, 200);
  assert.match(conversationScript.body, /api\/admin\/conversations/);
  assert.match(conversationScript.body, /Teams 질문/);
  assert.match(conversationScript.body, /Codex 프롬프트/);
  assert.match(conversationScript.body, /최종 답변/);
  assert.match(conversationScript.body, /근거/);

  const accounts = await adminRequest(handler, { url: "/api/admin/accounts", token });
  assert.equal(accounts.status, 200);
  assert.equal(JSON.parse(accounts.body).data.length, 2);
  assert.equal(accounts.body.includes(token), false);

  const network = await adminRequest(handler, {
    method: "PATCH",
    url: "/api/admin/network",
    token,
    body: JSON.stringify({
      gitToken: "git-secret-value",
      publicDomain: "company.example.com",
      tunnelToken: "tunnel-secret-value",
    }),
  });
  assert.equal(network.status, 200);
  assert.equal(network.body.includes("tunnel-secret-value"), false);
  assert.equal(network.body.includes("git-secret-value"), false);
  assert.equal(settingsChanges, 1);
  const promptSettings = await adminRequest(handler, {
    method: "PATCH",
    url: "/api/admin/prompt-settings",
    token,
    body: JSON.stringify({
      helpText: "**도움말**",
      globalInstructions: "결론부터 작성한다.",
      model: "gpt-5.5",
      reasoningEffort: "medium",
    }),
  });
  assert.equal(promptSettings.status, 200);
  assert.deepEqual(JSON.parse(promptSettings.body).data, {
    helpText: "**도움말**",
    globalInstructions: "결론부터 작성한다.",
    model: "gpt-5.5",
    reasoningEffort: "medium",
  });
  const project = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/projects",
    token,
    body: JSON.stringify(adminProject()),
  });
  assert.equal(project.status, 201);
  assert.equal(project.body.includes("teams-secret-value"), false);
  assert.equal(JSON.parse(project.body).data.messagingEndpoint,
    "https://company.example.com/api/messages/orders-dev");
  assert.equal(JSON.parse(project.body).data.codexAccountId, "account-b");
  assert.equal(settingsChanges, 2);
  const readiness = await adminRequest(handler, { url: "/api/admin/readiness", token });
  assert.equal(readiness.status, 200);
  assert.equal(JSON.parse(readiness.body).data.overall, "attention");
  assert.equal(JSON.parse(readiness.body).data.checks[0].status, "warning");
  assert.equal(readiness.body.includes("secret-value"), false);
  const configured = await adminRequest(handler, { url: "/api/admin/settings", token });
  assert.equal(configured.status, 200);
  assert.equal(JSON.parse(configured.body).data.projects.length, 1);
  assert.equal(configured.body.includes("secret-value"), false);
  const inspected = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/sources/inspect",
    token,
    body: JSON.stringify({ url: "https://git.example/policy.git", branch: "main" }),
  });
  assert.equal(inspected.status, 200);
  assert.deepEqual(JSON.parse(inspected.body).data.entries, [
    { path: ".", type: "directory" },
    { path: "docs/policy.md", type: "file" },
  ]);
  assert.deepEqual(inspectionCalls, [
    { url: "https://git.example/policy.git", branch: "main" },
  ]);
  const inspectionFailure = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/sources/inspect",
    token,
    body: JSON.stringify({ url: "https://unreachable.example/private.git", branch: "main" }),
  });
  assert.equal(inspectionFailure.status, 502);
  assert.equal(inspectionFailure.body.includes("unreachable.example"), false);
  const duplicate = await adminRequest(handler, {
    method: "POST",
    url: "/api/admin/projects",
    token,
    body: JSON.stringify(adminProject()),
  });
  assert.equal(duplicate.status, 409);
  const updated = await adminRequest(handler, {
    method: "PATCH",
    url: "/api/admin/projects/orders-dev",
    token,
    body: JSON.stringify({ name: "orders-dev", teams: { password: "" } }),
  });
  assert.equal(updated.status, 200);
  assert.equal((await settings.get({ secrets: true })).projects[0].teams.password,
    "teams-secret-value");
  assert.equal(settingsChanges, 3);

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
  const filteredConversations = await adminRequest(handler, {
    url: "/api/admin/conversations?limit=10&service=orders&env=dev",
    token,
  });
  assert.equal(JSON.parse(filteredConversations.body).data.total, 1);
  const rejectedFilter = await adminRequest(handler, {
    url: "/api/admin/conversations?service=../orders",
    token,
  });
  assert.equal(rejectedFilter.status, 400);
  const detail = await adminRequest(handler, {
    url: `/api/admin/conversations/${key}?limit=10`,
    token,
  });
  const detailData = JSON.parse(detail.body).data;
  assert.equal(detailData.turns.items[0].question, "정책은?");
  assert.equal(detailData.turns.items[0].codexPrompt, "자료 기준 commit:\n질문:\n정책은?");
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

  const removed = await adminRequest(handler, {
    method: "DELETE",
    url: "/api/admin/projects/orders-dev",
    token,
  });
  assert.equal(removed.status, 200);
  assert.equal((await settings.get()).projects.length, 0);
  assert.equal(settingsChanges, 4);

  assert.deepEqual(adminConfiguration({}), {
    allowedHosts: [],
    host: "127.0.0.1",
    port: 5051,
    token: "",
  });
  assert.throws(
    () => adminConfiguration({ POLICY_BOT_ADMIN_TOKEN: "short" }),
    /32-256/,
  );
  assert.deepEqual(adminConfiguration({
    POLICY_BOT_ADMIN_ALLOWED_HOSTS: "admin.internal.example,10.0.0.8",
  }).allowedHosts, ["admin.internal.example", "10.0.0.8"]);

  const unprotected = createAdminRequestHandler({
    sessions,
    settings,
    inspectSource: async () => ({ commit: "a".repeat(40), entries: [], truncated: false }),
    token: "",
    allowedHosts: ["admin.internal.example"],
    verifyAccount: async () => {},
    logins: { cancel() {}, get() { return null; }, async start() {} },
  });
  const internal = await adminRequest(unprotected, {
    url: "/api/admin/settings",
    host: "admin.internal.example:5051",
  });
  assert.equal(internal.status, 200);
  const internalMutation = await adminRequest(unprotected, {
    method: "PATCH",
    url: "/api/admin/network",
    host: "admin.internal.example:5051",
    origin: "http://admin.internal.example:5051",
    body: JSON.stringify({ publicDomain: "internal.example.com", tunnelToken: "" }),
  });
  assert.equal(internalMutation.status, 200);
});

test("Codex 계정은 참조가 없을 때만 관리자에서 삭제한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  await sessions.initialize();
  await sessions.registerAccount("removable");
  await sessions.setAccountStatus("removable", "ready");
  const settings = createSettingsStore({ filePath: join(root, "settings.json") });
  await settings.initialize();
  const handler = createAdminRequestHandler({
    sessions,
    settings,
    inspectSource: async () => ({ commit: "a".repeat(40), entries: [], truncated: false }),
    token: "",
    verifyAccount: async () => {},
    logins: { cancel() {}, get() { return null; }, async start() {} },
  });

  const deleted = await adminRequest(handler, {
    method: "DELETE",
    url: "/api/admin/accounts/removable",
  });
  assert.equal(deleted.status, 200);
  assert.equal((await sessions.listAccounts()).some(({ id }) => id === "removable"), false);

  const defaultDelete = await adminRequest(handler, {
    method: "DELETE",
    url: "/api/admin/accounts/default",
  });
  assert.equal(defaultDelete.status, 409);

  await sessions.registerAccount("project-bound");
  await settings.createProject({ ...adminProject(), id: "bound", name: "bound", enabled: false,
    codexAccountId: "project-bound" });
  const projectDelete = await adminRequest(handler, {
    method: "DELETE",
    url: "/api/admin/accounts/project-bound",
  });
  assert.equal(projectDelete.status, 409);
});

function adminProject() {
  return {
    id: "orders-dev",
    name: "orders-dev",
    enabled: true,
    codexAccountId: "account-b",
    teams: {
      appId: "11111111-1111-4111-8111-111111111111",
      password: "teams-secret-value",
      tenantId: "22222222-2222-4222-8222-222222222222",
      allowedUserIds: ["user-1"],
      allowedTeamIds: [],
    },
    sources: [
      { name: "policy", role: "policy", url: "https://git.example/policy.git", branch: "main" },
      { name: "backend", role: "backend", url: "https://git.example/backend.git", branch: "main" },
    ],
    readingGuide: { instructions: "정책 우선", entries: [] },
  };
}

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

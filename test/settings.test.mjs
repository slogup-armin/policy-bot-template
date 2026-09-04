import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import {
  createSettingsStore,
  normalizeSettings,
  settingsFromLegacyProjects,
  settingsProjects,
} from "../src/settings.mjs";
import {
  DEFAULT_HELP_MESSAGE,
  reasoningEffortOptionsForModel,
} from "../src/prompt-settings.mjs";

const temporaryDirectories = [];
const APP_ID = "11111111-1111-4111-8111-111111111111";
const TENANT_ID = "22222222-2222-4222-8222-222222222222";

after(async () => {
  await Promise.all(temporaryDirectories.map((path) => rm(path, { recursive: true, force: true })));
});

test("설정을 원자 파일에 저장하고 secret은 공개 결과에서 제거한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "data", "settings.json");
  const store = createSettingsStore({ filePath });
  assert.deepEqual(await store.initialize(), {
    version: 1,
    network: {
      gitTokenConfigured: false,
      publicDomain: "",
      tunnelTokenConfigured: false,
    },
    promptSettings: {
      helpText: DEFAULT_HELP_MESSAGE,
      globalInstructions: "",
      model: "gpt-5.6-luna",
      reasoningEffort: "high",
    },
    projects: [],
    restartRequired: false,
  });
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);

  await store.updateNetwork({
    gitToken: "git-private-token",
    publicDomain: "https://company.example.com",
    tunnelToken: "tunnel-private-token",
  });
  assert.equal((await store.get()).restartRequired, false);
  const created = await store.createProject(project());
  assert.equal(created.teams.passwordConfigured, true);
  assert.equal(created.messagingEndpoint,
    "https://company.example.com/api/messages/orders-dev");
  assert.equal(JSON.stringify(created).includes("teams-private-secret"), false);

  const publicValue = await store.get();
  assert.equal(publicValue.network.tunnelTokenConfigured, true);
  assert.equal(publicValue.network.gitTokenConfigured, true);
  assert.equal(publicValue.restartRequired, true);
  assert.equal(JSON.stringify(publicValue).includes("private"), false);
  const stored = JSON.parse(await readFile(filePath, "utf8"));
  assert.equal(stored.network.tunnelToken, "tunnel-private-token");
  assert.equal(stored.network.gitToken, "git-private-token");
  assert.equal(stored.projects[0].teams.password, "teams-private-secret");
});

test("기존 ngrok 네트워크 키를 공개 endpoint 키로 호환한다", () => {
  const normalized = normalizeSettings({
    version: 1,
    network: {
      gitToken: "git-token",
      ngrokDomain: "https://legacy.example.com",
      ngrokAuthtoken: "legacy-tunnel-token",
    },
    projects: [],
  });
  assert.deepEqual(normalized.network, {
    gitToken: "git-token",
    publicDomain: "legacy.example.com",
    tunnelToken: "legacy-tunnel-token",
  });
});

test("재시작 뒤 설정 변경이 있을 때만 재시작 필요로 표시한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "settings.json");
  const store = createSettingsStore({ filePath });
  await store.initialize(() => settings([project()]));
  assert.equal((await store.get()).restartRequired, false);
  assert.equal((await store.get()).projects[0].restartRequired, false);

  await store.updateProject("orders-dev", { readingGuide: { instructions: "변경" } });
  assert.equal((await store.get()).restartRequired, false);
  await store.updateProject("orders-dev", { helpAppendix: "이 프로젝트 안내" });
  assert.equal((await store.get()).restartRequired, false);
  await store.updatePromptSettings({ globalInstructions: "결론부터 작성" });
  assert.equal((await store.get()).restartRequired, false);
  await store.updateProject("orders-dev", { teams: { allowedTeamIds: ["team-1"] } });
  assert.equal((await store.get()).restartRequired, false);
  await store.updateProject("orders-dev", { codexAccountId: "another-account" });
  assert.equal((await store.get()).restartRequired, false);
  await store.updateProject("orders-dev", {
    teams: { appId: "33333333-3333-4333-8333-333333333333" },
  });
  assert.equal((await store.get()).restartRequired, true);
  assert.equal((await store.get()).projects[0].restartRequired, true);

  const restarted = createSettingsStore({ filePath });
  await restarted.initialize();
  assert.equal((await restarted.get()).restartRequired, false);
});

test("빈 secret 수정은 보존하고 null은 비활성 프로젝트에서 삭제한다", async () => {
  const root = await temporaryDirectory();
  const store = createSettingsStore({ filePath: join(root, "settings.json") });
  await store.initialize();
  await store.updateNetwork({
    gitToken: "git-token-a",
    tunnelToken: "token-a",
    publicDomain: "bot.example.com",
  });
  await store.createProject(project({ enabled: false }));

  await store.updateNetwork({ gitToken: "", tunnelToken: "" });
  await store.updateProject("orders-dev", { teams: { password: "", appId: APP_ID } });
  let settings = await store.get({ secrets: true });
  assert.equal(settings.network.tunnelToken, "token-a");
  assert.equal(settings.network.gitToken, "git-token-a");
  assert.equal(settings.projects[0].teams.password, "teams-private-secret");

  await store.updateNetwork({ gitToken: null, tunnelToken: null });
  await store.updateProject("orders-dev", { teams: { password: null } });
  settings = await store.get({ secrets: true });
  assert.equal(settings.network.tunnelToken, "");
  assert.equal(settings.network.gitToken, "");
  assert.equal(settings.projects[0].teams.password, "");
});

test("활성 프로젝트의 Teams·정책 및 코드 source를 검증한다", () => {
  assert.equal(normalizeSettings(settings([
    project({ name: "기존 표시 이름" }),
  ])).projects[0].name, "orders-dev");
  assert.throws(
    () => normalizeSettings(settings([project({ codexAccountId: "" })])),
    /Codex account/,
  );
  assert.throws(
    () => normalizeSettings(settings([project({ id: "주문" })])),
    /project name must use lowercase/,
  );
  assert.throws(
    () => normalizeSettings(settings([project({ teams: { ...project().teams, password: "" } })])),
    /Teams credentials/,
  );
  assert.equal(normalizeSettings(settings([project({
    teams: { ...project().teams, allowedUserIds: [], allowedTeamIds: [] },
  })])).projects[0].enabled, true);
  assert.throws(
    () => normalizeSettings(settings([project({
      sources: project().sources.filter(({ name }) => name !== "policy"),
      readingGuide: { instructions: "", entries: [] },
    })])),
    /policy and code/,
  );
});

test("Git credential과 위험 경로 및 중복 Teams app을 거부한다", () => {
  assert.throws(
    () => normalizeSettings(settings([project({
      sources: [
        { ...project().sources[0], url: "https://user:secret@git.example/policy.git" },
        project().sources[1],
      ],
    })])),
    /must not contain credentials/,
  );
  assert.throws(
    () => normalizeSettings(settings([project({
      readingGuide: {
        instructions: "",
        entries: [{ source: "policy", path: "../secret", readWhen: "", note: "" }],
      },
    })])),
    /safe repository-relative path/,
  );
  assert.throws(
    () => normalizeSettings(settings([project(), project({ id: "other", name: "other" })])),
    /Teams app IDs must be unique/,
  );
});

test("활성 설정을 기존 repository runtime 형식으로 변환한다", () => {
  const projects = settingsProjects(settings([
    project(),
    project({
      id: "draft",
      name: "draft",
      enabled: false,
      teams: blankTeams(),
      sources: [],
      readingGuide: { instructions: "", entries: [] },
    }),
  ]));
  assert.deepEqual(projects, [{
    codexAccountId: "default",
    service: "orders-dev",
    env: "default",
    policy: { url: "https://git.example/policy.git", branch: "main" },
    repositories: [{
      name: "backend-api",
      url: "https://git.example/backend.git",
      branch: "main",
    }],
    context: {
      sources: [
        { name: "policy", role: "policy" },
        { name: "backend-api", role: "backend" },
      ],
      readingGuide: {
        instructions: "정책을 먼저 읽는다.",
        entries: [{ source: "policy", path: "docs", readWhen: "항상", note: "정책" }],
      },
    },
    promptSettings: {
      helpText: DEFAULT_HELP_MESSAGE,
      globalInstructions: "",
      model: "gpt-5.6-luna",
      reasoningEffort: "high",
      projectHelpAppendix: "",
    },
  }]);
});

test("기존 정적 프로젝트와 Teams 환경을 첫 설정 파일로 가져온다", async () => {
  const legacy = [{
    service: "orders",
    env: "dev",
    policy: { url: "https://git.example/policy.git", branch: "main" },
    repositories: [
      { name: "backend-api", url: "https://git.example/backend.git", branch: "main" },
      { name: "frontend-web", url: "https://git.example/frontend.git", branch: "main" },
    ],
  }];
  const migrated = settingsFromLegacyProjects(legacy, {
    CLIENT_ID: APP_ID,
    CLIENT_SECRET: "legacy-teams-secret",
    TENANT_ID,
    TEAMS_SERVICE: "orders",
    TEAMS_ENV: "dev",
    TEAMS_ALLOWED_USERS: "user-1,user-2",
    POLICY_BOT_CODEX_ACCOUNT_ID: "legacy-account",
    NGROK_DOMAIN: "legacy.ngrok.app",
    NGROK_AUTHTOKEN: "legacy-ngrok-secret",
  });
  assert.equal(migrated.projects[0].id, "orders-dev");
  assert.equal(migrated.projects[0].enabled, true);
  assert.equal(migrated.projects[0].codexAccountId, "legacy-account");
  assert.equal(migrated.projects[0].messagingPath, "/api/messages");
  assert.deepEqual(migrated.projects[0].scope, { service: "orders", env: "dev" });
  assert.deepEqual(migrated.projects[0].sources.map(({ name, role }) => ({ name, role })), [
    { name: "policy", role: "policy" },
    { name: "backend-api", role: "backend" },
    { name: "frontend-web", role: "frontend" },
  ]);

  const root = await temporaryDirectory();
  const store = createSettingsStore({ filePath: join(root, "settings.json") });
  await store.initialize(() => migrated);
  const stored = await store.get({ secrets: true });
  assert.equal(stored.projects[0].teams.password, "legacy-teams-secret");
  assert.equal(stored.network.tunnelToken, "legacy-ngrok-secret");
  assert.deepEqual(settingsProjects(stored)[0].service, "orders");

  await store.initialize(() => { throw new Error("must not replace existing settings"); });
  assert.equal((await store.get()).projects[0].id, "orders-dev");
});

test("여러 기존 프로젝트의 Teams 대상이 불명확하면 가져오기를 거부한다", () => {
  const legacy = ["one", "two"].map((service) => ({
    service,
    env: "dev",
    policy: { url: `https://git.example/${service}-policy.git`, branch: "main" },
    repositories: [{
      name: "backend",
      url: `https://git.example/${service}-backend.git`,
      branch: "main",
    }],
  }));
  assert.throws(() => settingsFromLegacyProjects(legacy, {
    CLIENT_ID: APP_ID,
    CLIENT_SECRET: "secret",
    TENANT_ID,
  }), /TEAMS_SERVICE and TEAMS_ENV/);
});

test("손상 설정을 자동 덮어쓰지 않는다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "settings.json");
  await writeFile(filePath, "{broken", { mode: 0o600 });
  const store = createSettingsStore({ filePath });
  await assert.rejects(store.initialize(), /settings storage unavailable/);
  assert.equal(await readFile(filePath, "utf8"), "{broken");
});

test("지원하지 않는 Luna minimal 추론 수준을 기본값으로 보정한다", () => {
  const normalized = normalizeSettings({
    ...settings([]),
    promptSettings: {
      helpText: DEFAULT_HELP_MESSAGE,
      globalInstructions: "",
      model: "gpt-5.6-luna",
      reasoningEffort: "minimal",
    },
  });
  assert.equal(normalized.promptSettings.model, "gpt-5.6-luna");
  assert.equal(normalized.promptSettings.reasoningEffort, "high");
  assert.deepEqual(reasoningEffortOptionsForModel("gpt-5.6-luna"), [
    "low", "medium", "high", "xhigh", "max",
  ]);
  assert.deepEqual(reasoningEffortOptionsForModel("gpt-5.5"), [
    "none", "low", "medium", "high", "xhigh",
  ]);
  const legacyMax = normalizeSettings({
    ...settings([]),
    promptSettings: {
      helpText: DEFAULT_HELP_MESSAGE,
      globalInstructions: "",
      model: "gpt-5.5",
      reasoningEffort: "max",
    },
  });
  assert.equal(legacyMax.promptSettings.reasoningEffort, "high");
});

function settings(projects) {
  return {
    version: 1,
    network: {
      gitToken: "git-token",
      publicDomain: "company.example.com",
      tunnelToken: "token",
    },
    projects,
  };
}

function project(overrides = {}) {
  const value = {
    id: "orders-dev",
    name: "orders-dev",
    enabled: true,
    teams: {
      appId: APP_ID,
      password: "teams-private-secret",
      tenantId: TENANT_ID,
      allowedUserIds: ["user-1"],
      allowedTeamIds: [],
      ...overrides.teams,
    },
    sources: [
      { name: "policy", role: "policy", url: "https://git.example/policy.git", branch: "main" },
      { name: "backend-api", role: "backend", url: "https://git.example/backend.git", branch: "main" },
    ],
    readingGuide: {
      instructions: "정책을 먼저 읽는다.",
      entries: [{ source: "policy", path: "docs", readWhen: "항상", note: "정책" }],
    },
  };
  return { ...value, ...overrides, teams: { ...value.teams, ...overrides.teams } };
}

function blankTeams() {
  return { appId: "", password: "", tenantId: "", allowedUserIds: [], allowedTeamIds: [] };
}

async function temporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), "policy-bot-settings-test-"));
  temporaryDirectories.push(path);
  return path;
}

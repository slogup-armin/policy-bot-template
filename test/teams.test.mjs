import assert from "node:assert/strict";
import { test } from "node:test";
import {
  BUSY_MESSAGE,
  EMPTY_MESSAGE,
  ERROR_MESSAGE,
  LARGE_MESSAGE,
  botCodexEnvironment,
  createProjectBots,
  createTeamsShutdown,
  createTeamsMessageHandler,
  registerHealthRoute,
  startTeamsApps,
  teamsEventKey,
  threadRootMessageId,
} from "../src/teams.mjs";

const TENANT_ID = "tenant-1";
const SERVICE = "pharma-mall";
const ENV = "dev";

test("DM 질문을 백그라운드에서 답하고 Teams conversation을 세션 키로 쓴다", async () => {
  const gate = deferred();
  const harness = createHarness({ qa: { ask: () => gate.promise } });

  await harness.handler.handle(harness.context(activity({ text: " 정책은? " })));
  assert.deepEqual(harness.sent, [{ type: "typing" }]);
  assert.equal(harness.proactive.length, 0);

  gate.resolve({ answer: "근거 답변" });
  await harness.handler.waitForIdle();
  const [{ signal, ...call }] = harness.calls;
  assert(signal instanceof AbortSignal);
  assert.deepEqual(call, {
    service: SERVICE,
    env: ENV,
    conversationId: "conversation-1",
    message: "정책은?",
    eventKey: teamsEventKey(TENANT_ID, "conversation-1", "100"),
  });
  assert.deepEqual(harness.proactive, [{
    conversationId: "conversation-1",
    conversationType: "personal",
    rootMessageId: "100",
    text: "근거 답변",
  }]);
  assert.deepEqual(harness.deliveries.map(({ eventKey, status }) => ({ eventKey, status })), [{
    eventKey: teamsEventKey(TENANT_ID, "conversation-1", "100"),
    status: "delivered",
  }]);
});

test("채널은 bot mention만 처리하고 해당 mention만 질문에서 제거한다", async () => {
  const harness = createHarness({ allowedUserIds: [], allowedTeamIds: ["team-1"] });
  const noMention = activity({ conversationType: "channel", teamId: "team-1", text: "정책은?" });
  await harness.handler.handle(harness.context(noMention));
  assert.equal(harness.calls.length, 0);

  const mentioned = activity({
    conversationType: "channel",
    conversationId: "channel-1;messageid=777",
    aadObjectId: "other-user",
    teamId: "team-1",
    text: "<at>Policy Bot</at> <at>Kim</at> 정책은?",
    entities: [
      { type: "mention", mentioned: { id: "bot-1" }, text: "<at>Policy Bot</at>" },
      { type: "mention", mentioned: { id: "user-2" }, text: "<at>Kim</at>" },
    ],
  });
  await harness.handler.handle(harness.context(mentioned));
  await harness.handler.waitForIdle();

  assert.equal(harness.calls[0].message, "<at>Kim</at> 정책은?");
  assert.equal(harness.proactive[0].rootMessageId, "777");
  assert.equal(harness.proactive[0].conversationType, "channel");
});

test("채널 링크의 groupId로 해당 Team을 허용한다", async () => {
  const harness = createHarness({ allowedUserIds: [], allowedTeamIds: ["group-1"] });
  const incoming = activity({
    conversationType: "channel",
    aadObjectId: "other-user",
    teamId: "internal-team-1",
    teamAadGroupId: "group-1",
    text: "<at>Policy Bot</at> 테스트",
    entities: [{ type: "mention", mentioned: { id: "bot-1" }, text: "<at>Policy Bot</at>" }],
  });

  await harness.handler.handle(harness.context(incoming));
  await harness.handler.waitForIdle();

  assert.equal(harness.calls.length, 1);
});

test("다른 tenant, 빈 질문, 과대 질문을 Codex에 보내지 않는다", async () => {
  const harness = createHarness();
  await harness.handler.handle(harness.context(activity({ tenantId: "other" })));
  await harness.handler.handle(harness.context(activity({ id: "unauthorized", aadObjectId: "other" })));
  await harness.handler.handle(harness.context(activity({ id: "101", text: "   " })));
  await harness.handler.handle(harness.context(activity({ id: "102", text: "가".repeat(8193) })));

  assert.equal(harness.calls.length, 0);
  assert.deepEqual(harness.sent, [EMPTY_MESSAGE, LARGE_MESSAGE]);

  const teamOnly = createHarness({ allowedUserIds: [], allowedTeamIds: ["team-1"] });
  await teamOnly.handler.handle(teamOnly.context(activity({ teamId: "team-1" })));
  assert.equal(teamOnly.calls.length, 0);
});

test("동시 중복 activity는 한 번만 처리한다", async () => {
  const gate = deferred();
  const harness = createHarness({ qa: { ask: () => gate.promise }, maxPending: 1 });
  const incoming = activity({ id: "duplicate" });

  await Promise.all([
    harness.handler.handle(harness.context(incoming)),
    harness.handler.handle(harness.context(incoming)),
  ]);
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.sent, [{ type: "typing" }]);

  await harness.handler.handle(harness.context(incoming));
  assert.deepEqual(harness.sent, [{ type: "typing" }]);

  gate.resolve({ answer: "답" });
  await harness.handler.waitForIdle();
});

test("outstanding 한도를 넘으면 busy 응답한다", async () => {
  const gates = [deferred(), deferred(), deferred()];
  let index = 0;
  const harness = createHarness({
    qa: { ask: () => gates[index++]?.promise || Promise.resolve({ answer: "답" }) },
  });

  await Promise.all(["1", "2", "3"].map((id) => (
    harness.handler.handle(harness.context(activity({ id })))
  )));
  await harness.handler.handle(harness.context(activity({ id: "4" })));
  assert.equal(harness.calls.length, 3);
  assert.equal(harness.sent.at(-1), BUSY_MESSAGE);

  for (const gate of gates) gate.resolve({ answer: "답" });
  await harness.handler.waitForIdle();
  await harness.handler.handle(harness.context(activity({ id: "4" })));
  await harness.handler.waitForIdle();
  assert.equal(harness.calls.length, 4);
});

test("내부 오류 내용은 사용자 응답과 로그에 노출하지 않는다", async () => {
  const secret = "private-token-value";
  const harness = createHarness({
    qa: { ask: async () => { throw new Error(secret); } },
  });

  await harness.handler.handle(harness.context(activity()));
  await harness.handler.waitForIdle();

  assert.equal(harness.proactive[0].text, ERROR_MESSAGE);
  assert.equal(harness.deliveries[0].status, "delivered");
  assert.equal(JSON.stringify(harness.proactive).includes(secret), false);
  assert.equal(harness.logs.join(" ").includes(secret), false);
});

test("답변 전송 실패는 오류 안내를 중복 전송하지 않고 실패로 기록한다", async () => {
  const harness = createHarness({
    sendProactively: async () => { throw new Error("Teams unavailable"); },
  });

  await harness.handler.handle(harness.context(activity()));
  await harness.handler.waitForIdle();

  assert.equal(harness.proactive.length, 1);
  assert.equal(harness.proactive[0].text, "답");
  assert.equal(harness.deliveries[0].status, "delivery_failed");
  assert.deepEqual(harness.logs, ["Teams reply failed"]);
});

test("전달 상태 저장 실패는 성공한 답변을 다시 보내지 않는다", async () => {
  const harness = createHarness({
    eventStore: { async finishTeamsEvent() { throw new Error("database unavailable"); } },
  });

  await harness.handler.handle(harness.context(activity()));
  await harness.handler.waitForIdle();

  assert.equal(harness.proactive.length, 1);
  assert.deepEqual(harness.logs, ["Teams delivery status failed"]);
});

test("영속 중복 판정은 Codex 답변과 전달을 다시 실행하지 않는다", async () => {
  const harness = createHarness({ qa: { ask: async () => ({ duplicate: true }) } });

  await harness.handler.handle(harness.context(activity()));
  await harness.handler.waitForIdle();

  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.proactive, []);
  assert.deepEqual(harness.deliveries, []);
});

test("종료 시 진행 질문을 abort하고 새 질문을 받지 않는다", async () => {
  let observedSignal;
  const harness = createHarness({
    qa: {
      ask: ({ signal }) => {
        observedSignal = signal;
        return new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      },
    },
  });

  await harness.handler.handle(harness.context(activity()));
  harness.handler.stop();
  await harness.handler.waitForIdle();
  await harness.handler.handle(harness.context(activity({ id: "after-stop" })));

  assert.equal(observedSignal.aborted, true);
  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.proactive, []);
  assert.deepEqual(harness.logs, []);
});

test("종료 후 늦게 끝난 Codex 답변을 보내지 않는다", async () => {
  const gate = deferred();
  const harness = createHarness({ qa: { ask: () => gate.promise } });

  await harness.handler.handle(harness.context(activity()));
  harness.handler.stop();
  gate.resolve({ answer: "늦은 답" });
  await harness.handler.waitForIdle();

  assert.deepEqual(harness.proactive, []);
});

test("Codex 환경과 thread root를 검증한다", () => {
  assert.throws(() => botCodexEnvironment({ POLICY_BOT_CODEX_HOME: "relative" }), /must be absolute/);
  assert.throws(() => botCodexEnvironment({
    HOME: "/home/me",
    POLICY_BOT_CODEX_HOME: "/home/me/.codex",
  }), /must not use the personal Codex home/);
  assert.equal(botCodexEnvironment({
    HOME: "/home/me",
    POLICY_BOT_CODEX_HOME: "/home/me/.codex",
    POLICY_BOT_ALLOW_PERSONAL_CODEX_HOME_FOR_LOCAL_TEST: "true",
  }).CODEX_HOME, "/home/me/.codex");
  const isolated = botCodexEnvironment({
    HOME: "/home/me",
    POLICY_BOT_CODEX_HOME: "/srv/policy-bot/codex",
    TEAMS_SECRET: "not-forwarded-by-codexEnvironment",
  });
  assert.equal(isolated.HOME, "/srv/policy-bot/codex");
  assert.equal(isolated.CODEX_HOME, "/srv/policy-bot/codex");
  assert.equal(botCodexEnvironment({ HOME: "/home/me" }, "/srv/default-codex").CODEX_HOME,
    "/srv/default-codex");

  assert.equal(threadRootMessageId(activity({ replyToId: "90" })), "90");
  assert.equal(threadRootMessageId(activity()), "100");
  assert.match(teamsEventKey(TENANT_ID, "conversation-1", "100"), /^[a-f0-9]{64}$/);
  assert.notEqual(
    teamsEventKey(TENANT_ID, "conversation-1", "100"),
    teamsEventKey(TENANT_ID, "conversation-2", "100"),
  );
  assert.notEqual(
    teamsEventKey(TENANT_ID, "conversation-1", "100", "project-a"),
    teamsEventKey(TENANT_ID, "conversation-1", "100", "project-b"),
  );
  assert.throws(() => createTeamsMessageHandler({
    qa: { ask() {} },
    eventStore: { finishTeamsEvent() {} },
    tenantId: TENANT_ID,
    service: SERVICE,
    env: ENV,
    proactiveSend() {},
  }), /allowlist is required/);
});

test("프로젝트별 Teams 자격증명과 endpoint를 별도 App에 연결한다", async () => {
  const options = [];
  const apps = [];
  const qaCalls = [];
  const bots = createProjectBots({
    adapter: { name: "shared" },
    projects: [teamsProject("orders"), teamsProject("billing", {
      appId: "33333333-3333-4333-8333-333333333333",
    }), { ...teamsProject("disabled"), enabled: false }],
    qa: { async ask(input) { qaCalls.push(input); return { answer: "답" }; } },
    eventStore: { async finishTeamsEvent() {} },
    createApp(appOptions) {
      options.push(appOptions);
      const app = {
        on(_name, handler) { this.handler = handler; },
        async send() {},
        async reply() {},
      };
      apps.push(app);
      return app;
    },
  });

  assert.equal(bots.length, 2);
  assert.deepEqual(options.map(({ clientId, clientSecret, tenantId, messagingEndpoint }) => ({
    clientId, clientSecret, tenantId, messagingEndpoint,
  })), [
    {
      clientId: "11111111-1111-4111-8111-111111111111",
      clientSecret: "secret-orders",
      tenantId: TENANT_ID,
      messagingEndpoint: "/api/messages/orders",
    },
    {
      clientId: "33333333-3333-4333-8333-333333333333",
      clientSecret: "secret-billing",
      tenantId: TENANT_ID,
      messagingEndpoint: "/api/messages/billing",
    },
  ]);
  assert.equal(options.every(({ httpServerAdapter }) => httpServerAdapter.name === "shared"), true);

  await apps[1].handler({
    activity: activity({ tenantId: TENANT_ID }),
    send: async () => {},
  });
  await bots[1].handler.waitForIdle();
  assert.equal(qaCalls[0].service, "billing");
  assert.equal(qaCalls[0].env, "default");
  assert.equal(qaCalls[0].accountId, "codex-billing");
  assert.equal(qaCalls[0].eventKey,
    teamsEventKey(TENANT_ID, "conversation-1", "100", "billing"));
  assert.equal(qaCalls[0].previousEventKey,
    teamsEventKey(TENANT_ID, "conversation-1", "100"));
});

test("여러 Teams App을 초기화한 뒤 공유 adapter를 한 번 시작한다", async () => {
  const calls = [];
  const bots = ["a", "b"].map((name) => ({
    app: { async initialize() { calls.push(`init-${name}`); } },
  }));
  const adapter = { async start(port) { calls.push(`start-${port}`); } };
  await startTeamsApps({ adapter, bots, port: 3978 });
  assert.deepEqual(calls, ["init-a", "init-b", "start-3978"]);

  const error = new Error("invalid app");
  let started = false;
  await assert.rejects(startTeamsApps({
    adapter: { async start() { started = true; } },
    bots: [{ app: { async initialize() { throw error; } } }],
    port: 3978,
  }), error);
  assert.equal(started, false);
});

test("setup·repair·draining health와 종료 순서를 보장한다", async () => {
  const state = { configured: false, ready: false, draining: false };
  let healthHandler;
  registerHealthRoute({
    get(path, handler) {
      assert.equal(path, "/health");
      healthHandler = handler;
    },
  }, state);
  assert.deepEqual(healthResponse(healthHandler), {
    status: 200,
    body: { ok: true, configured: false },
  });
  state.configured = true;
  assert.deepEqual(healthResponse(healthHandler), {
    status: 503,
    body: { ok: false, configured: true },
  });
  state.ready = true;
  assert.deepEqual(healthResponse(healthHandler), {
    status: 200,
    body: { ok: true, configured: true },
  });

  const calls = [];
  const shutdown = createTeamsShutdown({
    admin: { async stop() { calls.push("admin"); } },
    adapter: { async stop() { calls.push("stop"); } },
    handlers: ["a", "b"].map((name) => ({
      stop() { calls.push(`abort-${name}`); },
      async waitForIdle() { calls.push(`idle-${name}`); },
    })),
    state,
  });
  const first = shutdown();
  const second = shutdown();
  assert.equal(first, second);
  assert.deepEqual(healthResponse(healthHandler), {
    status: 503,
    body: { ok: false, configured: true },
  });
  await first;
  assert.deepEqual(calls, ["abort-a", "abort-b", "stop", "admin", "idle-a", "idle-b"]);
});

function teamsProject(id, teamsOverrides = {}) {
  return {
    id,
    enabled: true,
    codexAccountId: `codex-${id}`,
    scope: { service: id, env: "default" },
    messagingPath: `/api/messages/${id}`,
    teams: {
      appId: "11111111-1111-4111-8111-111111111111",
      password: `secret-${id}`,
      tenantId: TENANT_ID,
      allowedUserIds: ["user-aad-1"],
      allowedTeamIds: [],
      ...teamsOverrides,
    },
  };
}

function createHarness({
  qa = { ask: async () => ({ answer: "답" }) },
  eventStore = null,
  sendProactively = async () => {},
  allowedUserIds = ["user-aad-1"],
  allowedTeamIds = [],
  maxPending = 3,
} = {}) {
  const calls = [];
  const proactive = [];
  const sent = [];
  const logs = [];
  const deliveries = [];
  const handler = createTeamsMessageHandler({
    qa: { ask: async (input) => (calls.push(input), qa.ask(input)) },
    eventStore: eventStore || {
      async finishTeamsEvent(eventKey, status, completedAt) {
        deliveries.push({ eventKey, status, completedAt });
      },
    },
    tenantId: TENANT_ID,
    service: SERVICE,
    env: ENV,
    maxPending,
    allowedUserIds,
    allowedTeamIds,
    proactiveSend: async (value) => {
      proactive.push(value);
      await sendProactively(value);
    },
    logError: (message) => { logs.push(message); },
  });
  return {
    calls,
    deliveries,
    proactive,
    sent,
    logs,
    handler,
    context: (incoming) => ({
      activity: incoming,
      send: async (value) => { sent.push(value); },
    }),
  };
}

function activity({
  id = "100",
  tenantId = TENANT_ID,
  conversationId = "conversation-1",
  conversationType = "personal",
  text = "질문",
  entities = [],
  replyToId,
  aadObjectId = "user-aad-1",
  teamId,
  teamAadGroupId,
} = {}) {
  const value = {
    type: "message",
    id,
    text,
    replyToId,
    from: { aadObjectId },
    recipient: { id: "bot-1" },
    conversation: { id: conversationId, conversationType },
    channelData: {
      tenant: { id: tenantId },
      team: teamId ? { id: teamId, aadGroupId: teamAadGroupId } : undefined,
    },
    entities,
  };
  value.isRecipientMentioned = () => value.entities.some(
    (entity) => entity.type === "mention" && entity.mentioned.id === value.recipient.id,
  );
  value.stripMentionsText = ({ accountId }) => {
    let stripped = value.text;
    for (const entity of value.entities) {
      if (entity.type === "mention" && entity.mentioned.id === accountId) {
        stripped = stripped.replace(entity.text, "").trim();
      }
    }
    return { ...value, text: stripped };
  };
  return value;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function healthResponse(handler) {
  const result = {};
  const response = {
    set(name, value) {
      assert.equal(name, "cache-control");
      assert.equal(value, "no-store");
      return this;
    },
    status(value) {
      result.status = value;
      return this;
    },
    json(value) {
      result.body = value;
      return this;
    },
  };
  handler({}, response);
  return result;
}

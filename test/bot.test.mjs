import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtemp, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { promisify } from "node:util";
import { configuredCodexAccountId } from "../src/accounts.mjs";
import {
  CodexTimeoutError,
  codexClientOptions,
  codexEnvironment,
  createCodexClientPool,
  createCodexQa,
  permissionConfigArguments,
  QueueFullError,
  sessionKey,
  verifyCodexLogin,
  verifyCodexSandbox,
} from "../src/codex.mjs";
import {
  createPolicyBotQa,
  createPolicyBotRequestHandler,
  createPolicyBotRuntime,
  listen,
} from "../src/server.mjs";
import { SessionStoreError, createSessionStore, errorExplanation } from "../src/sessions.mjs";

const temporaryDirectories = [];
const execFileAsync = promisify(execFile);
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
  const filePath = join(root, "sessions.sqlite");
  const firstCodex = fakeCodex();
  const firstSessions = createSessionStore({ filePath });
  const firstQa = createCodexQa({
    codex: firstCodex,
    repositories: fakeRepositories(root),
    sessions: firstSessions,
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
  assert.equal((await readFile(filePath)).subarray(0, 15).toString(), "SQLite format 3");
  assert.equal((await stat(filePath)).mode & 0o777, 0o600);

  const secondCodex = fakeCodex();
  const secondSessions = createSessionStore({ filePath });
  const secondQa = createCodexQa({
    codex: secondCodex,
    repositories: fakeRepositories(root),
    sessions: secondSessions,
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
  const turns = readTurns(filePath, sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "conversation-1",
  }));
  const detail = await secondSessions.getConversation(sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "conversation-1",
  }));
  assert.equal(detail.turns.items[0].codexPrompt, secondCodex.calls[1].message);
  assert.deepEqual(turns.map(({ status, question, answer, threadId, basis }) => ({
    status,
    question,
    answer,
    threadId,
    basis,
  })), [
    {
      status: "succeeded",
      question: "정책은?",
      answer: "답변",
      threadId: "thread-1",
      basis: BASIS,
    },
    {
      status: "succeeded",
      question: "근거는?",
      answer: "답변",
      threadId: "thread-1",
      basis: BASIS,
    },
  ]);
});

test("Codex 근거 section은 Teams 답변과 관리자 기록으로 분리한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const sessions = createSessionStore({ filePath });
  const codex = fakeCodex({
    finalResponse: JSON.stringify({
      answer: "답변 본문",
      evidence: [{
        source: "policy",
        path: "repositories/policy/README.md",
        ref: "1234567",
        summary: "정책 근거",
      }],
    }),
  });
  const qa = createCodexQa({
    codex,
    repositories: fakeRepositories(root),
    sessions,
  });

  const result = await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "evidence",
    message: "질문",
  });

  assert.equal(result.answer, "답변 본문");
  assert.equal(
    result.evidence,
    "- policy: repositories/policy/README.md (1234567)\n  정책 근거",
  );
  const conversation = await sessions.getConversation(sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "evidence",
  }));
  assert.equal(conversation.turns.items[0].answer, "답변 본문");
  assert.equal(
    conversation.turns.items[0].evidence,
    "- policy: repositories/policy/README.md (1234567)\n  정책 근거",
  );
  assert.deepEqual(codex.runOptions[0].outputSchema.required, ["answer", "evidence"]);
});

test("Codex 구조화 응답이 아니면 turn을 실패 처리한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const qa = createCodexQa({
    codex: fakeCodex({ finalResponse: "답변 본문" }),
    repositories: fakeRepositories(root),
    sessions,
  });

  await assert.rejects(qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "invalid-structured-response",
    message: "질문",
  }), /invalid structured response/);

  const conversation = await sessions.getConversation(sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "invalid-structured-response",
  }));
  assert.equal(conversation.turns.items[0].status, "failed");
  assert.equal(conversation.turns.items[0].answer, null);
  assert.equal(
    conversation.turns.items[0].error,
    "name=Error message=Codex returned an invalid structured response",
  );
});

test("실패 원인은 관리자 기록에 안전하게 저장한다", async () => {
  const root = await temporaryDirectory();
  const store = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "failed-detail" });
  const { turnId } = await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "failed-detail",
    question: "질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });

  await store.finishTurn(turnId, {
    completedAt: "2026-07-30T00:00:01.000Z",
    error: new Error("Authorization: Bearer abc.def"),
  });

  const conversation = await store.getConversation(key);
  assert.match(conversation.turns.items[0].error, /message=\[redacted\]/);
  assert.doesNotMatch(conversation.turns.items[0].error, /abc\.def/);
});

test("실패 원인에 알려진 오류의 한국어 설명을 함께 제공한다", async () => {
  const root = await temporaryDirectory();
  const store = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "error-description" });
  const { turnId } = await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "error-description",
    question: "질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });
  const error = Object.assign(new Error("The operation was aborted"), {
    name: "AbortError",
    code: "ABORT_ERR",
  });

  await store.finishTurn(turnId, {
    completedAt: "2026-07-30T00:00:01.000Z",
    error,
  });

  const conversation = await store.getConversation(key);
  assert.match(conversation.turns.items[0].errorDescription, /작업이 중단되었습니다/);
  assert.match(errorExplanation("name=CodexTimeoutError message=Codex timed out"), /30분/);
  assert.equal(errorExplanation("name=Error message=unknown"), null);
});

test("기존 답변의 근거도 관리자 기록에서 분리해 보여준다", async () => {
  const root = await temporaryDirectory();
  const store = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "legacy-evidence" });
  const { turnId } = await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "legacy-evidence",
    question: "기존 질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });
  await store.finishTurn(turnId, {
    answer: "기존 답변\n근거: 기존 파일",
    completedAt: "2026-07-30T00:00:01.000Z",
    session: { threadId: "thread-1", basis: BASIS, updatedAt: "2026-07-30T00:00:01.000Z" },
  });

  const conversation = await store.getConversation(key);
  assert.equal(conversation.turns.items[0].answer, "기존 답변");
  assert.equal(conversation.turns.items[0].evidence, "기존 파일");
});

test("Teams event claim은 재시작 후 Codex 재실행을 막고 전달 상태를 남긴다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "teams-conversation" });
  const eventKey = "d".repeat(64);
  const turn = {
    service: SERVICE,
    env: ENV,
    conversationId: "teams-conversation",
    question: "정책은?",
    createdAt: "2026-07-31T00:00:00.000Z",
    eventKey,
  };
  const firstStore = createSessionStore({ filePath });
  const started = await firstStore.startTurn(key, turn);
  await firstStore.finishTurn(started.turnId, {
    answer: "답변",
    completedAt: "2026-07-31T00:00:01.000Z",
    session: {
      threadId: "thread-1",
      basis: BASIS,
      updatedAt: "2026-07-31T00:00:01.000Z",
    },
  });

  const restartedStore = createSessionStore({ filePath });
  assert.deepEqual(await restartedStore.startTurn(key, turn), {
    duplicate: true,
    deliveryStatus: "pending",
  });
  await restartedStore.finishTeamsEvent(
    eventKey,
    "delivered",
    "2026-07-31T00:00:02.000Z",
  );
  await assert.rejects(
    restartedStore.finishTeamsEvent(eventKey, "delivery_failed", "2026-07-31T00:00:03.000Z"),
    SessionStoreError,
  );

  let syncCalls = 0;
  const codex = fakeCodex();
  const duplicate = await createCodexQa({
    codex,
    repositories: {
      async sync() {
        syncCalls += 1;
        return { basis: BASIS, workingDirectory: root };
      },
    },
    sessions: restartedStore,
  }).ask({
    service: SERVICE,
    env: ENV,
    conversationId: "teams-conversation",
    message: "정책은?",
    eventKey,
  });

  assert.deepEqual(duplicate, { duplicate: true, deliveryStatus: "delivered" });
  const migratedDuplicate = await createCodexQa({
    codex,
    repositories: { async sync() { syncCalls += 1; } },
    sessions: restartedStore,
  }).ask({
    service: "new-project",
    env: "default",
    conversationId: "teams-conversation",
    message: "정책은?",
    eventKey: "e".repeat(64),
    previousEventKey: eventKey,
  });
  assert.deepEqual(migratedDuplicate, { duplicate: true, deliveryStatus: "delivered" });
  assert.equal(syncCalls, 0);
  assert.deepEqual(codex.calls, []);
  const page = await restartedStore.listConversations();
  const detail = await restartedStore.getConversation(key);
  assert.equal(page.items[0].latestDeliveryStatus, "delivered");
  assert.equal(detail.turns.total, 1);
  assert.equal(detail.turns.items[0].deliveryStatus, "delivered");
});

test("Teams 시작 메시지 activity ID를 pending event에 저장한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const store = createSessionStore({ filePath });
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "ack" });
  const eventKey = "e".repeat(64);
  const { turnId } = await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "ack",
    question: "질문",
    createdAt: "2026-07-30T00:00:00.000Z",
    eventKey,
  });

  await store.setTeamsAckActivity(eventKey, "ack-activity-1", "2026-07-30T00:00:01.000Z");
  const database = new DatabaseSync(filePath);
  assert.equal(database.prepare("SELECT ack_activity_id FROM teams_events WHERE event_key = ?")
    .get(eventKey).ack_activity_id, "ack-activity-1");
  database.close();
  await store.finishTurn(turnId, { completedAt: "2026-07-30T00:00:02.000Z" });
  await store.finishTeamsEvent(eventKey, "delivered", "2026-07-30T00:00:02.000Z");
  await assert.rejects(
    store.setTeamsAckActivity(eventKey, "ack-activity-2", "2026-07-30T00:00:03.000Z"),
    SessionStoreError,
  );
});

test("같은 대화의 동시 질문만 직렬화한다", async () => {
  const root = await temporaryDirectory();
  const codex = fakeCodex({ waitForRelease: true });
  const qa = createCodexQa({
    codex,
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath: join(root, "sessions.sqlite") }),
  });

  const first = qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "same-conversation",
    message: "첫 질문",
  });
  await codex.started;
  const second = qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "same-conversation",
    message: "둘째 질문",
  });
  assert.equal(codex.calls.filter(({ type }) => type === "run").length, 1);
  codex.release();
  await Promise.all([first, second]);

  assert.deepEqual(codex.calls.filter(({ type }) => type === "run").map(({ id }) => id), [
    "thread-1",
    "thread-1",
  ]);
});

test("프로젝트 batch는 Git을 한 번 동기화하고 최대 5개를 병렬 실행한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const calls = [];
  const resolvers = [];
  let syncCalls = 0;
  let active = 0;
  let maxActive = 0;
  const codex = {
    startThread(options) {
      const id = `thread-${calls.filter(({ type }) => type === "start").length + 1}`;
      calls.push({ type: "start", id, options });
      return {
        id,
        async run(message) {
          calls.push({ type: "run", id, message });
          active += 1;
          maxActive = Math.max(maxActive, active);
          return new Promise((resolve) => {
            resolvers.push(() => {
              active -= 1;
              resolve({
                finalResponse: JSON.stringify({ answer: "답변", evidence: [] }),
                usage: null,
              });
            });
          });
        },
      };
    },
  };
  const repositories = {
    async sync() {
      syncCalls += 1;
      return { basis: BASIS, workingDirectory: root };
    },
  };
  const qa = createCodexQa({ codex, repositories, sessions });
  const questions = Array.from({ length: 7 }, (_, index) => qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: `batch-${index}`,
    message: `질문 ${index}`,
  }));

  await waitFor(() => calls.filter(({ type }) => type === "run").length === 5);
  assert.equal(syncCalls, 1);
  assert.equal(active, 5);
  assert.equal(maxActive, 5);
  const database = new DatabaseSync(join(root, "sessions.sqlite"));
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM turns WHERE execution_status = 'processing'").get().count, 5);
  assert.equal(database.prepare("SELECT COUNT(*) AS count FROM turns WHERE execution_status = 'queued'").get().count, 2);
  database.close();

  while (resolvers.length) resolvers.shift()();
  await waitFor(() => calls.filter(({ type }) => type === "run").length === 7);
  while (resolvers.length) resolvers.shift()();
  await Promise.all(questions);
  assert.equal(maxActive, 5);

  const next = qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "next-batch",
    message: "다음 질문",
  });
  await waitFor(() => calls.filter(({ type }) => type === "run").length === 8);
  while (resolvers.length) resolvers.shift()();
  await next;
  assert.equal(syncCalls, 2);
});

test("프로젝트 batch 대기 큐가 가득 차면 Codex를 호출하지 않고 거부한다", async () => {
  const root = await temporaryDirectory();
  const codex = fakeCodex({ waitForRelease: true });
  const qa = createCodexQa({
    codex,
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath: join(root, "sessions.sqlite") }),
    maxConcurrent: 1,
    maxQueued: 1,
  });
  const first = qa.ask({ service: SERVICE, env: ENV, conversationId: "full-1", message: "첫 질문" });
  await codex.started;
  const second = qa.ask({ service: SERVICE, env: ENV, conversationId: "full-2", message: "둘째 질문" });
  await assert.rejects(
    qa.ask({ service: SERVICE, env: ENV, conversationId: "full-3", message: "셋째 질문" }),
    QueueFullError,
  );
  codex.release();
  await Promise.all([first, second]);
  assert.equal(codex.calls.filter(({ type }) => type === "run").length, 2);
});

test("basis가 바뀌면 기존 thread를 재개하지 않는다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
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

test("읽기 경로를 prompt에 넣고 가이드 hash가 바뀌면 thread를 교체한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  let context = "d".repeat(64);
  const guide = {
    instructions: "정책을 먼저 읽는다.",
    entries: [{
      source: "policy",
      role: "policy",
      path: "docs/index.md",
      workspacePath: "policy/docs/index.md",
      readWhen: "항상",
      note: "정책 목차",
    }],
  };
  const repositories = {
    async sync() {
      return { workingDirectory: root, basis: { ...BASIS, context }, guide };
    },
  };
  const firstCodex = fakeCodex();
  await createCodexQa({ codex: firstCodex, repositories, sessions }).ask({
    service: SERVICE,
    env: ENV,
    conversationId: "guide-conversation",
    message: "정책 질문",
  });
  const firstPrompt = firstCodex.calls.find(({ type }) => type === "run").message;
  assert.match(firstPrompt, /탐색 인덱스/);
  assert.match(firstPrompt, /\[policy\] policy\/docs\/index\.md/);
  assert.match(firstPrompt, /선택된 source의 파일 목록과 관련 파일 본문을 직접 확인한다/);
  assert.doesNotMatch(firstPrompt, /정책을 먼저 읽는다/);

  context = "e".repeat(64);
  const secondCodex = fakeCodex();
  const result = await createCodexQa({ codex: secondCodex, repositories, sessions }).ask({
    service: SERVICE,
    env: ENV,
    conversationId: "guide-conversation",
    message: "변경 후 질문",
  });
  assert.equal(result.rotated, true);
  assert.deepEqual(secondCodex.calls.map(({ type }) => type), ["start", "run"]);
});

test("추가 지침과 서버 고정 응답 형식을 다음 turn prompt에 반영한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const codex = fakeCodex();
  const qa = createCodexQa({ codex, repositories: fakeRepositories(root), sessions });

  await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "prompt-settings",
    message: "현재 정책 동작을 설명해줘",
    promptSettings: {
      globalInstructions: "결론을 먼저 작성한다.",
      projectInstructions: "정책과 코드의 차이를 마지막에 정리한다.",
    },
  });

  const prompt = codex.calls.find(({ type }) => type === "run").message;
  assert.match(prompt, /추가 지침:\n결론을 먼저 작성한다\./);
  assert.doesNotMatch(prompt, /프로젝트 AI 추가 지침|관리자/);
  assert.match(prompt, /질문:\n현재 정책 동작을 설명해줘\n\n응답 형식 \(서버 고정\):[\s\S]*짧은 구조화 보고서형/);
  assert.match(prompt, /기본 핵심 내용은 5개 이내/);
  assert.match(prompt, /추가로 확인하면 좋은 내용/);
  assert.match(prompt, /후속 질문을 1~3개 반드시 제안한다/);
  assert.match(prompt, /단순 사실 답변이나 .*--help.*생략한다/);
  const stored = (await sessions.getConversation(sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "prompt-settings",
  }))).turns.items[0].codexPrompt;
  assert.equal(stored, prompt);
});

test("추가 지침이 비어 있으면 prompt 섹션을 생략한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const codex = fakeCodex();
  const qa = createCodexQa({ codex, repositories: fakeRepositories(root), sessions });

  await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "empty-prompt-settings",
    message: "정책 질문",
    promptSettings: { globalInstructions: "   " },
  });

  const prompt = codex.calls.find(({ type }) => type === "run").message;
  assert.doesNotMatch(prompt, /추가 지침:/);
});

test("관리자 모델·추론 수준을 Codex 실행 옵션에 반영한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const codex = fakeCodex();
  const qa = createCodexQa({ codex, repositories: fakeRepositories(root), sessions });

  await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "model-settings",
    message: "정책 질문",
    promptSettings: { model: "gpt-5.5", reasoningEffort: "medium" },
  });

  assert.deepEqual(codex.calls.find(({ type }) => type === "start").options, {
    ...readOnlyOptions(root),
    model: "gpt-5.5",
    modelReasoningEffort: "medium",
  });
});

test("Luna에 남아 있는 minimal 설정은 Codex 실행 전에 high로 보정한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const codex = fakeCodex();
  const qa = createCodexQa({ codex, repositories: fakeRepositories(root), sessions });

  await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "legacy-luna-minimal",
    message: "정책 질문",
    promptSettings: { model: "gpt-5.6-luna", reasoningEffort: "minimal" },
  });

  assert.equal(
    codex.calls.find(({ type }) => type === "start").options.modelReasoningEffort,
    "high",
  );
});

test("예약어 참조 범위를 turn prompt에 넣고 기존 Codex thread를 재개한다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  const guide = {
    instructions: "정책을 먼저 읽는다.",
    entries: [
      {
        source: "policy",
        role: "policy",
        path: "docs/policy.md",
        workspacePath: "policy/docs/policy.md",
        readWhen: "항상",
        note: "정책",
      },
      {
        source: "frontend",
        role: "frontend",
        path: "src",
        workspacePath: "repositories/frontend/src",
        readWhen: "화면 질문",
        note: "프론트",
      },
      {
        source: "backend",
        role: "backend",
        path: "src",
        workspacePath: "repositories/backend/src",
        readWhen: "API 질문",
        note: "백엔드",
      },
    ],
  };
  const repositories = {
    async sync() {
      return { workingDirectory: root, basis: BASIS, guide };
    },
  };
  const codex = fakeCodex();
  const qa = createCodexQa({ codex, repositories, sessions });

  await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "reserved-conversation",
    message: "화면 오류를 알려줘",
    originalMessage: "-f 화면 오류를 알려줘",
    sourceNames: ["policy", "frontend"],
  });
  const firstPrompt = codex.calls.find(({ type }) => type === "run").message;
  assert.match(firstPrompt, /이번 turn 참조 범위:[\s\S]*repositories\/frontend/);
  assert.match(firstPrompt, /repositories\/frontend: c{40}/);
  assert.doesNotMatch(firstPrompt, /repositories\/backend: b{40}/);
  assert.match(firstPrompt, /repositories\/frontend\/src/);
  assert.doesNotMatch(firstPrompt, /repositories\/backend\/src/);
  assert.doesNotMatch(firstPrompt, /질문:\n-f 화면/);
  assert.match(firstPrompt, /질문:\n화면 오류를 알려줘/);

  const second = await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "reserved-conversation",
    message: "정책 근거는?",
    originalMessage: "정책 근거는?",
    sourceNames: ["policy"],
  });
  assert.equal(second.resumed, true);
  assert.deepEqual(codex.calls.map(({ type }) => type), ["start", "run", "resume", "run"]);
  const secondPrompt = codex.calls.at(-1).message;
  assert.match(secondPrompt, /이번 turn 참조 범위:\n- policy/);
  assert.doesNotMatch(secondPrompt, /repositories\/frontend/);
  assert.doesNotMatch(secondPrompt, /repositories\/backend/);
  assert.match(secondPrompt, /질문:\n정책 근거는\?/);

  const detail = await sessions.getConversation(sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "reserved-conversation",
  }));
  assert.equal(detail.turns.items[0].question, "정책 근거는?");
  assert.equal(detail.turns.items[0].codexPrompt, secondPrompt);
  assert.equal(detail.turns.items[1].question, "-f 화면 오류를 알려줘");
});

test("기본 계정을 바꿔도 기존 대화는 원래 Codex 계정을 재개한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const codexByAccount = {
    "account-a": fakeCodex(),
    "account-b": fakeCodex(),
  };
  const codexForAccount = (accountId) => codexByAccount[accountId];
  await createCodexQa({
    codexForAccount,
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath, defaultAccountId: "account-a" }),
  }).ask({
    service: SERVICE,
    env: ENV,
    conversationId: "existing",
    message: "첫 질문",
  });

  const secondSessions = createSessionStore({ filePath, defaultAccountId: "account-b" });
  await secondSessions.initialize();
  await secondSessions.registerAccount("account-b");
  await secondSessions.setAccountStatus("account-b", "ready");
  await secondSessions.setDefaultAccount("account-b");
  const secondQa = createCodexQa({
    codexForAccount,
    repositories: fakeRepositories(root),
    sessions: secondSessions,
  });
  await secondQa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "existing",
    message: "후속 질문",
  });
  await secondQa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "new",
    message: "새 질문",
  });

  assert.deepEqual(codexByAccount["account-a"].calls.map(({ type }) => type), [
    "start", "run", "resume", "run",
  ]);
  assert.deepEqual(codexByAccount["account-b"].calls.map(({ type }) => type), ["start", "run"]);
  assert.deepEqual(readConversationAccounts(filePath), [
    { conversationId: "existing", accountId: "account-a" },
    { conversationId: "new", accountId: "account-b" },
  ]);
  assert.deepEqual(await secondSessions.listAccounts(), [
    {
      id: "account-a", status: "ready", isDefault: false, conversationCount: 1, isBound: true,
    },
    {
      id: "account-b", status: "ready", isDefault: true, conversationCount: 1, isBound: true,
    },
  ]);

  const firstPage = await secondSessions.listConversations({ limit: 1 });
  const secondPage = await secondSessions.listConversations({ limit: 1, ...firstPage.nextCursor });
  assert.equal(firstPage.total, 2);
  assert.deepEqual(new Set([...firstPage.items, ...secondPage.items]
    .map(({ conversationId }) => conversationId)),
    new Set(["existing", "new"]));
  const conversationKey = sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "existing",
  });
  const detail = await secondSessions.getConversation(conversationKey, { limit: 1 });
  const earlier = await secondSessions.getConversation(conversationKey, {
    limit: 1,
    beforeTurnId: detail.turns.nextBeforeTurnId,
  });
  assert.equal(detail.accountId, "account-a");
  assert.equal(detail.turns.total, 2);
  assert.deepEqual([...detail.turns.items, ...earlier.turns.items]
    .map(({ question }) => question), ["후속 질문", "첫 질문"]);
  assert.equal(Object.hasOwn(detail.turns.items[0], "threadId"), false);
  assert.equal(Object.hasOwn(detail.turns.items[0], "basis"), false);
});

test("특정 정책 커밋을 지정하면 Codex 프롬프트가 대상 diff를 읽도록 한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const codex = fakeCodex();
  const sessions = createSessionStore({ filePath });
  const qa = createCodexQa({ codex, repositories: fakeRepositories(root), sessions });
  const commitId = "2f31c2c0a699c5565fc125fda44ca12cd0fe9ca2";

  await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "commit-conversation",
    message: "해당 정책 커밋의 변경 내용을 요약해줘.",
    originalMessage: `-c ${commitId}`,
    sourceNames: ["policy"],
    commitId,
  });

  const prompt = codex.calls.find(({ type }) => type === "run").message;
  assert.ok(prompt.includes(`policy target commit: ${commitId}`));
  assert.ok(prompt.includes(`git -C policy show --stat --oneline ${commitId}`));
  assert.ok(prompt.includes(`git -C policy diff ${commitId}^ ${commitId} -- pharma/`));
  assert.match(prompt, /질문:\n해당 정책 커밋의 변경 내용을 요약해줘\./);
});

test("대화 목록은 프로젝트 scope로 필터한다", async () => {
  const root = await temporaryDirectory();
  const store = createSessionStore({ filePath: join(root, "sessions.sqlite") });
  await store.startTurn(sessionKey({ service: "orders", env: "dev", conversationId: "one" }), {
    service: "orders",
    env: "dev",
    conversationId: "one",
    question: "주문 질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });
  await store.startTurn(sessionKey({ service: "billing", env: "prod", conversationId: "two" }), {
    service: "billing",
    env: "prod",
    conversationId: "two",
    question: "결제 질문",
    createdAt: "2026-07-30T00:00:01.000Z",
  });

  const filtered = await store.listConversations({ service: "orders", env: "dev" });
  assert.equal(filtered.total, 1);
  assert.equal(filtered.items[0].conversationId, "one");
  const serviceOnly = await store.listConversations({ service: "billing" });
  assert.equal(serviceOnly.total, 1);
  assert.equal(serviceOnly.items[0].env, "prod");
});

test("요청한 프로젝트 계정만 새 대화에 배정한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const sessions = createSessionStore({ filePath, defaultAccountId: "account-a" });
  await sessions.initialize();
  await sessions.registerAccount("account-b");
  await sessions.setAccountStatus("account-b", "ready");
  const codexByAccount = { "account-a": fakeCodex(), "account-b": fakeCodex() };
  const qa = createCodexQa({
    codexForAccount: (accountId) => codexByAccount[accountId],
    repositories: fakeRepositories(root),
    sessions,
  });

  await qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "project-chat",
    message: "질문",
    accountId: "account-b",
  });

  assert.deepEqual(codexByAccount["account-a"].calls, []);
  assert.deepEqual(codexByAccount["account-b"].calls.map(({ type }) => type), ["start", "run"]);
  await assert.rejects(qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "project-chat",
    message: "다른 계정 질문",
    accountId: "account-a",
  }), SessionStoreError);
  assert.deepEqual(codexByAccount["account-a"].calls, []);
  assert.deepEqual(readConversationAccounts(filePath), [
    { conversationId: "project-chat", accountId: "account-b" },
  ]);
});

test("계정 상태와 기본 계정 불변식을 transaction으로 지킨다", async () => {
  const root = await temporaryDirectory();
  const sessions = createSessionStore({
    filePath: join(root, "sessions.sqlite"),
    defaultAccountId: "account-a",
  });
  await sessions.initialize();

  assert.deepEqual(await sessions.registerAccount("account-b"), {
    id: "account-b", status: "reauth_required", isDefault: false,
  });
  await sessions.setAccountStatus("account-b", "ready");
  await assert.rejects(sessions.setAccountStatus("account-a", "draining"), SessionStoreError);
  await sessions.setDefaultAccount("account-b");
  await sessions.setAccountStatus("account-a", "draining");

  assert.deepEqual(await sessions.listAccounts(), [
    {
      id: "account-a", status: "draining", isDefault: false, conversationCount: 0, isBound: false,
    },
    {
      id: "account-b", status: "ready", isDefault: true, conversationCount: 0, isBound: false,
    },
  ]);
  await assert.rejects(sessions.setDefaultAccount("missing"), SessionStoreError);
});

test("사용 불가 계정에 고정된 대화를 다른 계정으로 넘기지 않는다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const firstSessions = createSessionStore({ filePath, defaultAccountId: "account-a" });
  await createCodexQa({
    codex: fakeCodex(),
    repositories: fakeRepositories(root),
    sessions: firstSessions,
  }).ask({
    service: SERVICE,
    env: ENV,
    conversationId: "pinned",
    message: "첫 질문",
  });
  const database = new DatabaseSync(filePath);
  database.prepare("UPDATE accounts SET status = 'reauth_required' WHERE account_id = ?")
    .run("account-a");
  database.close();
  const fallback = fakeCodex();
  const qa = createCodexQa({
    codexForAccount: () => fallback,
    repositories: fakeRepositories(root),
    sessions: firstSessions,
  });

  await assert.rejects(qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "pinned",
    message: "후속 질문",
  }), /account is unavailable/);
  assert.deepEqual(fallback.calls, []);
  assert.equal(readTurns(filePath, sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "pinned",
  })).at(-1).status, "failed");
});

test("사라진 Codex thread는 한 번 새 thread로 교체한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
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
  const filePath = join(root, "sessions.sqlite");
  const sessions = createSessionStore({ filePath });
  const codex = fakeCodex({ waitForAbort: true });
  const qa = createCodexQa({
    codex,
    repositories: fakeRepositories(root),
    sessions,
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
  const turns = readTurns(filePath, sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "timeout",
  }));
  assert.equal(turns[0].codexPrompt, codex.calls.find(({ type }) => type === "run").message);
  assert.deepEqual(turns.map(({ status, question, answer, threadId, basis }) => ({
    status,
    question,
    answer,
    threadId,
    basis,
  })), [{
    status: "failed",
    question: "질문",
    answer: null,
    threadId: null,
    basis: null,
  }]);
});

test("외부 종료 signal은 Codex turn까지 전달한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const codex = fakeCodex({ waitForAbort: true });
  const controller = new AbortController();
  const qa = createCodexQa({
    codex,
    repositories: fakeRepositories(root),
    sessions: createSessionStore({ filePath }),
    timeoutMs: 1_000,
  });

  const result = qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "shutdown",
    message: "질문",
    signal: controller.signal,
  });
  await codex.started;
  controller.abort();
  await assert.rejects(result, (error) => error?.name === "AbortError");
  assert.equal(readTurns(filePath, sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "shutdown",
  }))[0].status, "failed");
});

test("질문 저장 실패 시 저장소와 Codex를 실행하지 않는다", async () => {
  const codex = fakeCodex();
  let syncCalls = 0;
  const qa = createCodexQa({
    codex,
    repositories: {
      async sync() {
        syncCalls += 1;
        return { basis: BASIS, workingDirectory: "/unused" };
      },
    },
    sessions: {
      async startTurn() {
        throw new SessionStoreError("write failed");
      },
    },
  });

  await assert.rejects(qa.ask({
    service: SERVICE,
    env: ENV,
    conversationId: "storage-failure",
    message: "질문",
  }), SessionStoreError);
  assert.equal(syncCalls, 0);
  assert.deepEqual(codex.calls, []);
});

test("답변 저장 실패 시 세션과 turn 갱신을 함께 되돌린다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const store = createSessionStore({ filePath });
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "rollback" });
  const { turnId } = await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "rollback",
    question: "질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });
  const database = new DatabaseSync(filePath);
  database.exec(`CREATE TRIGGER fail_turn_success
    BEFORE UPDATE OF status ON turns WHEN NEW.status = 'succeeded'
    BEGIN SELECT RAISE(ABORT, 'forced failure'); END;`);
  database.close();

  await assert.rejects(store.finishTurn(turnId, {
    answer: "답변",
    completedAt: "2026-07-30T00:01:00.000Z",
    session: {
      threadId: "thread-1",
      basis: BASIS,
      updatedAt: "2026-07-30T00:01:00.000Z",
    },
  }), SessionStoreError);

  const unchanged = new DatabaseSync(filePath);
  assert.equal(unchanged.prepare("SELECT count(*) AS count FROM sessions").get().count, 0);
  assert.deepEqual(
    { ...unchanged.prepare("SELECT status, answer FROM turns WHERE id = ?").get(turnId) },
    { status: "pending", answer: null },
  );
  unchanged.close();
});

test("손상된 세션 저장소를 덮어쓰지 않는다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  await writeFile(filePath, "not-sqlite\n");
  const store = createSessionStore({ filePath });

  await assert.rejects(store.initialize(), SessionStoreError);
  assert.equal(await readFile(filePath, "utf8"), "not-sqlite\n");
});

test("잘못된 commit basis가 있는 세션 저장소를 거부한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const key = "a".repeat(64);
  const store = createSessionStore({ filePath });
  await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "corrupt",
    question: "질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });
  const database = new DatabaseSync(filePath);
  database.prepare(`INSERT INTO sessions (
      session_key, thread_id, basis_json, updated_at
    ) VALUES (?, ?, ?, ?)`)
    .run(
      key,
      "thread-1",
      JSON.stringify({ ...BASIS, policy: "b".repeat(41) }),
      "2026-07-30T00:00:00.000Z",
    );
  database.close();

  await assert.rejects(
    createSessionStore({ filePath }).initialize(),
    SessionStoreError,
  );
});

test("개발용 SQLite v2 schema를 자동 변경하지 않는다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const database = new DatabaseSync(filePath);
  database.exec("PRAGMA user_version = 2");
  database.close();

  await assert.rejects(
    createSessionStore({ filePath }).initialize(),
    SessionStoreError,
  );
  const unchanged = new DatabaseSync(filePath);
  assert.equal(unchanged.prepare("PRAGMA user_version").get().user_version, 2);
  unchanged.close();
});

test("운영 SQLite v3 schema를 데이터 보존하며 최신 schema로 이관한다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "migrated" });
  const oldStore = createSessionStore({ filePath, defaultAccountId: "account-a" });
  const { turnId } = await oldStore.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "migrated",
    question: "기존 질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });
  await oldStore.finishTurn(turnId, { completedAt: "2026-07-30T00:00:01.000Z" });
  const downgrade = new DatabaseSync(filePath);
  downgrade.exec("DROP TABLE teams_events; PRAGMA user_version = 3");
  downgrade.close();

  const migratedStore = createSessionStore({ filePath, defaultAccountId: "ignored" });
  await migratedStore.initialize();

  const migrated = new DatabaseSync(filePath);
  assert.equal(migrated.prepare("PRAGMA user_version").get().user_version, 9);
  assert.equal(migrated.prepare("SELECT count(*) AS count FROM teams_events").get().count, 0);
  assert.equal(migrated.prepare("PRAGMA table_info(teams_events)").all()
    .some(({ name }) => name === "ack_activity_id"), true);
  assert.equal(migrated.prepare("SELECT count(*) AS count FROM turns").get().count, 1);
  assert.equal(migrated.prepare("SELECT codex_prompt FROM turns").get().codex_prompt, null);
  assert.equal(migrated.prepare("SELECT evidence FROM turns").get().evidence, null);
  assert.equal(migrated.prepare("PRAGMA table_info(turns)").all()
    .some(({ name }) => name === "error_message"), true);
  assert.equal(migrated.prepare("SELECT account_id FROM conversations WHERE session_key = ?")
    .get(key).account_id, "account-a");
  migrated.close();
});

test("재시작 복구는 queued와 processing turn을 interrupted로 남긴다", async () => {
  const root = await temporaryDirectory();
  const filePath = join(root, "sessions.sqlite");
  const store = createSessionStore({ filePath });
  const key = sessionKey({ service: SERVICE, env: ENV, conversationId: "interrupted" });
  const first = await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "interrupted",
    question: "첫 질문",
    createdAt: "2026-07-30T00:00:00.000Z",
  });
  await store.markTurnProcessing(first.turnId);
  await store.startTurn(key, {
    service: SERVICE,
    env: ENV,
    conversationId: "interrupted",
    question: "둘째 질문",
    createdAt: "2026-07-30T00:00:01.000Z",
  });

  const restarted = createSessionStore({ filePath });
  await restarted.initialize();
  assert.equal(await restarted.interruptPendingTurns(), 2);
  const conversation = await restarted.getConversation(key);
  assert.deepEqual(conversation.turns.items.map(({ status }) => status), ["interrupted", "interrupted"]);
});

test("Codex 자식 환경에서 일반 secret을 제외한다", () => {
  assert.deepEqual(
    codexEnvironment({ HOME: "/home/bot", PATH: "/bin", OPENAI_API_KEY: "secret", TEAMS_SECRET: "secret" }),
    { PATH: "/bin", HOME: "/home/bot" },
  );
  assert.deepEqual(
    codexEnvironment({ HOME: "/home/user", CODEX_HOME: "/srv/bot-codex", PATH: "/bin" }),
    {
      PATH: "/bin",
      HOME: "/srv/bot-codex",
      CODEX_HOME: "/srv/bot-codex",
      CODEX_SQLITE_HOME: "/srv/bot-codex",
    },
  );
  const options = codexClientOptions({ HOME: "/home/bot", PATH: "/bin" });
  assert.match(options.codexPathOverride, /bin\/policy-bot-codex$/);
  assert.match(options.config.developer_instructions, /secret/);
  assert.equal(options.config.cli_auth_credentials_store, "file");
  assert.equal(options.config.default_permissions, "policy_bot_readonly");
  assert.equal(options.config.permissions.policy_bot_readonly.filesystem[":root"], "deny");
  assert.equal(options.config.permissions.policy_bot_readonly.filesystem[":workspace_roots"], "read");
  assert.equal(options.config.permissions.policy_bot_readonly.network.enabled, false);
  assert.deepEqual(options.config.shell_environment_policy, {
    inherit: "core",
    exclude: ["CODEX_HOME", "CODEX_SQLITE_HOME"],
  });
  assert.equal(options.config.features.apps, false);
});

test("Linux Codex 실행 권한에 계정별 런타임 보조 경로를 포함한다", () => {
  if (process.platform !== "linux") return;
  const options = codexClientOptions({
    CODEX_HOME: "/var/lib/policy-bot/codex/policy-bot-account-homes/taylor",
    PATH: "/usr/bin",
  });
  const filesystem = options.config.permissions.policy_bot_readonly.filesystem;
  assert.equal(
    filesystem["/var/lib/policy-bot/codex/policy-bot-account-homes/taylor/tmp/arg0"],
    "read",
  );
  assert.ok(Object.keys(filesystem).some((path) => path.endsWith("/node_modules/@openai")));
});

test("계정별 Codex client가 HOME을 분리하고 재사용된다", () => {
  const options = [];
  const pool = createCodexClientPool({
    codexEnv: {
      HOME: "/home/user",
      CODEX_HOME: "/srv/policy-bot/codex",
      PATH: "/bin",
      OPENAI_API_KEY: "must-not-leak",
    },
    createClient: (value) => (options.push(value), { value }),
  });

  assert.equal(pool.get("account-a"), pool.get("account-a"));
  pool.get("account-b");
  assert.equal(options.length, 2);
  assert.equal(options[0].env.CODEX_HOME, "/srv/policy-bot/codex/policy-bot-account-homes/account-a");
  assert.equal(options[0].env.CODEX_SQLITE_HOME, options[0].env.CODEX_HOME);
  assert.equal(options[1].env.CODEX_HOME, "/srv/policy-bot/codex/policy-bot-account-homes/account-b");
  assert.equal(options[0].env.OPENAI_API_KEY, undefined);
  assert.equal(configuredCodexAccountId({}), "default");
  assert.equal(configuredCodexAccountId({ POLICY_BOT_CODEX_ACCOUNT_ID: "account-b" }), "account-b");
  assert.throws(
    () => configuredCodexAccountId({ POLICY_BOT_CODEX_ACCOUNT_ID: "../escape" }),
    /invalid Codex account ID/,
  );
});

test("Codex runtime은 user config를 로드하지 않는다", async () => {
  const options = codexClientOptions({ HOME: "/home/bot", PATH: process.env.PATH });
  const { stderr } = await execFileAsync(
    "/bin/sh",
    ["-x", options.codexPathOverride, "exec", "--help"],
    { encoding: "utf8", env: { PATH: process.env.PATH } },
  );
  assert.match(stderr, /exec --ignore-user-config/);
});

test("계정별 Codex 로그인 상태를 secret 없이 검사한다", async () => {
  const calls = [];
  const codexHome = "/srv/policy-bot/codex/policy-bot-account-homes/account-a";
  await verifyCodexLogin({
    codexEnv: { CODEX_HOME: codexHome, PATH: "/bin", CLIENT_SECRET: "must-not-leak" },
    codexScript: "/fake/codex.js",
    run: async (...args) => { calls.push(args); },
  });
  assert.deepEqual(calls[0][1], [
    "/fake/codex.js",
    "--config", 'cli_auth_credentials_store="file"',
    "login", "status",
  ]);
  assert.equal(calls[0][2].env.CODEX_HOME, codexHome);
  assert.equal(calls[0][2].env.CODEX_SQLITE_HOME, codexHome);
  assert.equal(calls[0][2].env.CLIENT_SECRET, undefined);

  await assert.rejects(verifyCodexLogin({
    codexEnv: { CODEX_HOME: codexHome },
    run: async () => { throw new Error("token=secret"); },
  }), (error) => error.message === "Codex account is not authenticated"
    && !String(error.cause || "").includes("secret"));
});

test("저장된 기본 계정 preflight 실패 시 env 값으로 덮어쓰지 않는다", async () => {
  const root = await temporaryDirectory();
  const dataDirectory = join(root, "data");
  const filePath = join(dataDirectory, "sessions.sqlite");
  const projectsFile = join(root, "projects.json");
  await writeFile(projectsFile, JSON.stringify({
    version: 1,
    projects: [{
      service: SERVICE,
      env: ENV,
      policy: { url: "https://git.example.com/policy.git", branch: "main" },
      repositories: [{
        name: "backend",
        url: "https://git.example.com/backend.git",
        branch: "main",
      }],
    }],
  }));
  const sessions = createSessionStore({ filePath, defaultAccountId: "account-a" });
  await sessions.startTurn(sessionKey({
    service: SERVICE,
    env: ENV,
    conversationId: "bound",
  }), {
    service: SERVICE,
    env: ENV,
    conversationId: "bound",
    question: "질문",
    createdAt: new Date().toISOString(),
  });
  const loginCalls = [];
  let sandboxCalls = 0;

  await assert.rejects(createPolicyBotQa({
    codexEnv: { CODEX_HOME: join(root, "codex") },
    dataDirectory,
    defaultAccountId: "account-b",
    loginPreflight: async ({ codexEnv }) => {
      const accountId = codexEnv.CODEX_HOME.split("/").at(-1);
      loginCalls.push(accountId);
      if (accountId === "account-a") throw new Error("not logged in");
    },
    preflightCodex: true,
    projectsFile,
    sandboxPreflight: async () => { sandboxCalls += 1; },
  }), /not logged in/);

  assert.deepEqual(loginCalls, ["account-a"]);
  assert.equal(sandboxCalls, 0);
  const database = new DatabaseSync(filePath);
  assert.deepEqual(
    database.prepare("SELECT account_id, is_default FROM accounts").all()
      .map((row) => ({ ...row })),
    [{ account_id: "account-a", is_default: 1 }],
  );
  database.close();
});

test("프로젝트가 지정한 Codex 계정만 preflight한다", async () => {
  const root = await temporaryDirectory();
  const calls = [];
  const runtime = await createPolicyBotRuntime({
    codexEnv: { CODEX_HOME: join(root, "codex") },
    dataDirectory: join(root, "data"),
    projects: [],
    loginPreflight: async ({ codexEnv }) => calls.push(codexEnv.CODEX_HOME.split("/").at(-1)),
    sandboxPreflight: null,
  });
  await runtime.sessions.registerAccount("project-account");
  await runtime.sessions.setAccountStatus("project-account", "ready");

  await runtime.preflight(["project-account"]);
  assert.deepEqual(calls, ["project-account"]);
  await assert.rejects(runtime.preflight(["missing-account"]), /unavailable/);
});

test("Codex sandbox preflight가 작업공간과 외부 canary를 분리한다", async () => {
  const root = await temporaryDirectory();
  const dataDirectory = join(root, "data");
  const codexHome = join(root, "codex-home");
  const calls = [];

  await verifyCodexSandbox({
    dataDirectory,
    codexEnv: {
      HOME: codexHome,
      CODEX_HOME: codexHome,
      PATH: "/bin",
      CLIENT_SECRET: "must-not-be-forwarded",
    },
    codexScript: "/fake/codex.js",
    run: async (executable, args, options) => {
      calls.push({ executable, args, options });
      assert.equal(await readFile(args.at(-3), "utf8"), "allowed\n");
      assert.equal(await readFile(args.at(-2), "utf8"), "forbidden\n");
      assert.match(args.at(-1), /must-not-write$/);
    },
  });

  assert.equal(calls[0].executable, process.execPath);
  assert.equal(calls[0].args.includes("--permission-profile"), true);
  assert.equal(
    calls[0].args.some((arg) => arg.includes('permissions.policy_bot_readonly.filesystem={')
      && arg.includes('\":workspace_roots\"=\"read\"')),
    true,
  );
  assert.match(calls[0].args.at(-5), /cat/);
  assert.match(calls[0].args.at(-5), /touch/);
  assert.doesNotMatch(calls[0].args.at(-5), /test -r/);
  assert.equal(calls[0].options.env.CLIENT_SECRET, undefined);
  assert.deepEqual(await readdir(dataDirectory), []);
  assert.deepEqual(await readdir(codexHome), []);
});

test("sandbox preflight가 Codex 런타임 보조 경로를 읽기 전용으로 연다", () => {
  const args = permissionConfigArguments({
    readableRoots: ["/app/node_modules/@openai", "/var/lib/policy-bot/codex/tmp/arg0"],
  });
  assert.equal(
    args.includes(
      'permissions.policy_bot_readonly.filesystem={":root"="deny",":minimal"="read",":workspace_roots"="read",":tmpdir"="deny",":slash_tmp"="deny","/app/node_modules/@openai"="read","/var/lib/policy-bot/codex/tmp/arg0"="read"}',
    ),
    true,
  );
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

async function waitFor(predicate) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail("condition was not met");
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

function fakeCodex({
  missingThreadId = null,
  waitForAbort = false,
  waitForRelease = false,
  finalResponse = JSON.stringify({ answer: "답변", evidence: [] }),
} = {}) {
  const calls = [];
  const runOptions = [];
  let release;
  let markStarted;
  const started = new Promise((resolve) => { markStarted = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  let nextId = missingThreadId === "thread-1" ? 2 : 1;

  function thread(id) {
    const value = { id };
    value.run = async (message, options = {}) => {
      const { signal } = options;
      value.id ||= `thread-${nextId++}`;
      calls.push({ type: "run", id: value.id, message });
      runOptions.push(options);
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
      return { finalResponse, usage: null };
    };
    return value;
  }

  return {
    calls,
    runOptions,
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
    sandboxMode: "read-only",
    skipGitRepoCheck: true,
    webSearchMode: "disabled",
    approvalPolicy: "never",
    model: "gpt-5.6-luna",
    modelReasoningEffort: "high",
  };
}

function readTurns(filePath, key) {
  const database = new DatabaseSync(filePath);
  const rows = database.prepare(`SELECT
      status, question, codex_prompt, answer, evidence, thread_id, basis_json
    FROM turns WHERE session_key = ? ORDER BY id`).all(key);
  database.close();
  return rows.map((row) => ({
    status: row.status,
    question: row.question,
    codexPrompt: row.codex_prompt,
    answer: row.answer,
    evidence: row.evidence,
    threadId: row.thread_id,
    basis: row.basis_json === null ? null : JSON.parse(row.basis_json),
  }));
}

function readConversationAccounts(filePath) {
  const database = new DatabaseSync(filePath);
  const rows = database.prepare(`SELECT provider_conversation_id, account_id
    FROM conversations ORDER BY provider_conversation_id`).all();
  database.close();
  return rows.map((row) => ({
    conversationId: row.provider_conversation_id,
    accountId: row.account_id,
  }));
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

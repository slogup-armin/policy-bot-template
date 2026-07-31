import { App, ExpressAdapter } from "@microsoft/teams.apps";
import { createHash } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startAdminServer } from "./admin.mjs";
import { MAX_MESSAGE_BYTES, createPolicyBotRuntime, portNumber } from "./server.mjs";

const BUSY_MESSAGE = "현재 처리 중인 질문이 많습니다. 잠시 후 다시 시도해 주세요.";
const EMPTY_MESSAGE = "질문을 입력해 주세요.";
const ERROR_MESSAGE = "응답 생성에 실패했습니다.";
const LARGE_MESSAGE = "질문이 너무 깁니다.";

function createTeamsMessageHandler({
  qa,
  eventStore,
  tenantId,
  service,
  env,
  proactiveSend,
  allowedUserIds = [],
  allowedTeamIds = [],
  maxPending = 3,
  dedupeTtlMs = 10 * 60_000,
  maxDedupeEntries = 1_000,
  now = Date.now,
  logError = (message) => console.error(message),
}) {
  if (!qa?.ask) throw new TypeError("qa.ask is required");
  if (!eventStore?.finishTeamsEvent) throw new TypeError("eventStore.finishTeamsEvent is required");
  if (typeof proactiveSend !== "function") throw new TypeError("proactiveSend is required");
  for (const [name, value] of Object.entries({ tenantId, service, env })) {
    if (!String(value || "").trim()) throw new TypeError(`${name} is required`);
  }
  if (!Number.isInteger(maxPending) || maxPending < 1) throw new TypeError("invalid maxPending");
  if (!Number.isInteger(dedupeTtlMs) || dedupeTtlMs < 1) throw new TypeError("invalid dedupeTtlMs");
  if (!Number.isInteger(maxDedupeEntries) || maxDedupeEntries < 1) {
    throw new TypeError("invalid maxDedupeEntries");
  }
  const allowedUsers = idSet(allowedUserIds, "allowedUserIds");
  const allowedTeams = idSet(allowedTeamIds, "allowedTeamIds");
  if (!allowedUsers.size && !allowedTeams.size) throw new TypeError("Teams allowlist is required");

  const recent = new Map();
  const tasks = new Set();
  const abortController = new AbortController();
  let accepting = true;
  let pending = 0;

  async function handle({ activity, send }) {
    if (!accepting) return;
    if (!trustedActivity(activity, tenantId)) return;

    const conversationType = activity.conversation.conversationType;
    if (!supportedConversation(conversationType)) return;
    if (conversationType !== "personal" && !activity.isRecipientMentioned()) return;
    if (!allowedActivity(activity, allowedUsers, allowedTeams)) return;

    const message = normalizedQuestion(activity, conversationType);
    if (!message) return send(EMPTY_MESSAGE);
    if (Buffer.byteLength(message, "utf8") > MAX_MESSAGE_BYTES) return send(LARGE_MESSAGE);

    const time = now();
    pruneRecent(recent, time);
    const eventKey = teamsEventKey(tenantId, activity.conversation.id, activity.id);
    if (recent.has(eventKey)) return;

    if (pending >= maxPending) return send(BUSY_MESSAGE);

    while (recent.size >= maxDedupeEntries) recent.delete(recent.keys().next().value);
    recent.set(eventKey, time + dedupeTtlMs);

    pending += 1;
    try {
      await send({ type: "typing" });
    } catch (error) {
      pending -= 1;
      recent.delete(eventKey);
      throw error;
    }

    const target = {
      conversationId: activity.conversation.id,
      conversationType,
      rootMessageId: threadRootMessageId(activity),
    };
    const task = answerInBackground({
      qa,
      eventStore,
      eventKey,
      service,
      env,
      message,
      target,
      proactiveSend,
      logError,
      now,
      signal: abortController.signal,
    })
      .finally(() => {
        pending -= 1;
        tasks.delete(task);
      });
    tasks.add(task);
  }

  async function waitForIdle() {
    await Promise.allSettled([...tasks]);
  }

  function stop() {
    accepting = false;
    abortController.abort();
  }

  return { handle, stop, waitForIdle };
}

async function answerInBackground({
  qa,
  eventStore,
  eventKey,
  service,
  env,
  message,
  target,
  proactiveSend,
  logError,
  now,
  signal,
}) {
  let answer;
  try {
    const result = await qa.ask({
      service,
      env,
      conversationId: target.conversationId,
      message,
      signal,
      eventKey,
    });
    if (result?.duplicate || signal.aborted) return;
    answer = String(result?.answer || "").trim();
    if (!answer) throw new Error("empty answer");
  } catch {
    if (signal.aborted) return;
    logError("Teams question failed");
    try {
      await proactiveSend({ ...target, text: ERROR_MESSAGE });
      await recordDelivery(eventStore, eventKey, "delivered", now, logError);
    } catch {
      logError("Teams reply failed");
      await recordDelivery(eventStore, eventKey, "delivery_failed", now, logError);
    }
    return;
  }
  try {
    await proactiveSend({ ...target, text: answer });
  } catch {
    logError("Teams reply failed");
    await recordDelivery(eventStore, eventKey, "delivery_failed", now, logError);
    return;
  }
  await recordDelivery(eventStore, eventKey, "delivered", now, logError);
}

async function recordDelivery(eventStore, eventKey, status, now, logError) {
  try {
    await eventStore.finishTeamsEvent(eventKey, status, new Date(now()).toISOString());
  } catch {
    logError("Teams delivery status failed");
  }
}

function teamsEventKey(tenantId, conversationId, activityId) {
  return createHash("sha256")
    .update(JSON.stringify(["teams-event", tenantId, conversationId, activityId]))
    .digest("hex");
}

function trustedActivity(activity, tenantId) {
  return Boolean(
    activity
    && activity.type === "message"
    && activity.id
    && activity.conversation?.id
    && activity.recipient?.id
    && activity.channelData?.tenant?.id === tenantId
    && typeof activity.isRecipientMentioned === "function"
    && typeof activity.stripMentionsText === "function",
  );
}

function supportedConversation(value) {
  return value === "personal" || value === "groupChat" || value === "channel";
}

function allowedActivity(activity, allowedUsers, allowedTeams) {
  return allowedUsers.has(activity.from?.aadObjectId)
    || (activity.conversation.conversationType === "channel"
      && allowedTeams.has(activity.channelData?.team?.id));
}

function idSet(values, name) {
  const input = [...values];
  if (input.some((value) => typeof value !== "string" || !value.trim())) {
    throw new TypeError(`invalid ${name}`);
  }
  return new Set(input.map((value) => value.trim()));
}

function normalizedQuestion(activity, conversationType) {
  const source = conversationType === "personal"
    ? activity
    : activity.stripMentionsText({ accountId: activity.recipient.id });
  return String(source?.text || "").trim();
}

function threadRootMessageId(activity) {
  return activity.conversation.id.match(/;messageid=([^;]+)/)?.[1]
    || activity.replyToId
    || activity.id;
}

function pruneRecent(recent, time) {
  for (const [key, expiresAt] of recent) {
    if (expiresAt <= time) recent.delete(key);
  }
}

async function main() {
  const clientId = requiredEnvironment("CLIENT_ID");
  const clientSecret = requiredEnvironment("CLIENT_SECRET");
  const tenantId = requiredEnvironment("TENANT_ID");
  const service = requiredEnvironment("TEAMS_SERVICE");
  const env = requiredEnvironment("TEAMS_ENV");
  const allowedUserIds = commaSeparatedIds(process.env.TEAMS_ALLOWED_USERS);
  const allowedTeamIds = commaSeparatedIds(process.env.TEAMS_ALLOWED_TEAMS);
  const codexEnv = botCodexEnvironment();
  const dataDirectory = resolve(process.env.DATA_DIR || "data");
  const runtime = await createPolicyBotRuntime({ codexEnv, dataDirectory, preflightCodex: true });
  let admin;
  let app;
  try {
    admin = await startAdminServer({
      accountEnvironment: runtime.accountEnvironment,
      dataDirectory,
      sessions: runtime.sessions,
      verifyAccount: runtime.verifyAccount,
    });
    const state = { draining: false };
    const httpAdapter = new ExpressAdapter();
    registerHealthRoute(httpAdapter, state);
    app = new App({ clientId, clientSecret, tenantId, httpServerAdapter: httpAdapter });
    const handler = createTeamsMessageHandler({
      qa: runtime.qa,
      eventStore: runtime.sessions,
      tenantId,
      service,
      env,
      allowedUserIds,
      allowedTeamIds,
      proactiveSend: ({ conversationId, conversationType, rootMessageId, text }) => (
        conversationType === "channel"
          ? app.reply(conversationId, rootMessageId, text)
          : app.send(conversationId, text)
      ),
    });
    app.on("message", handler.handle);
    const port = portNumber(process.env.TEAMS_PORT || "3978");
    await startTeamsApp(app, port);
    console.log(`Policy Bot Teams endpoint listening on port ${port}`);
    if (admin) console.log(`Policy Bot admin endpoint listening on port ${admin.port}`);
    const shutdown = createTeamsShutdown({ admin, app, handler, state });
    for (const signal of ["SIGTERM", "SIGINT"]) {
      process.once(signal, () => {
        void shutdown().catch(() => {
          console.error("Policy Bot Teams shutdown failed");
          process.exitCode = 1;
        });
      });
    }
  } catch (error) {
    await Promise.allSettled([app?.stop(), admin?.stop()]);
    throw error;
  }
}

function requiredEnvironment(name, source = process.env) {
  const value = String(source[name] || "").trim();
  if (!value) throw new TypeError(`${name} is required`);
  return value;
}

function commaSeparatedIds(value) {
  return String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

function botCodexEnvironment(source = process.env) {
  const configured = requiredEnvironment("POLICY_BOT_CODEX_HOME", source);
  if (!isAbsolute(configured)) throw new TypeError("POLICY_BOT_CODEX_HOME must be absolute");
  const botHome = resolve(configured);
  if (source.HOME && botHome === resolve(source.HOME, ".codex")) {
    throw new TypeError("POLICY_BOT_CODEX_HOME must not use the personal Codex home");
  }
  return { ...source, HOME: botHome, CODEX_HOME: botHome };
}

async function startTeamsApp(app, port) {
  let startupError;
  app.event("error", ({ error }) => { startupError ||= error; });
  await app.start(port);
  if (startupError) throw startupError;
}

function registerHealthRoute(adapter, state) {
  adapter.get("/health", (_request, response) => {
    const ok = !state.draining;
    response.set("cache-control", "no-store").status(ok ? 200 : 503).json({ ok });
  });
}

function createTeamsShutdown({ admin, app, handler, state }) {
  let shutdown;
  return () => {
    if (!shutdown) {
      state.draining = true;
      handler.stop();
      shutdown = Promise.resolve()
        .then(() => Promise.all([app.stop(), admin?.stop()]))
        .then(() => handler.waitForIdle());
    }
    return shutdown;
  };
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch(() => {
    console.error("Policy Bot Teams server failed to start");
    process.exitCode = 1;
  });
}

export {
  BUSY_MESSAGE,
  EMPTY_MESSAGE,
  ERROR_MESSAGE,
  LARGE_MESSAGE,
  botCodexEnvironment,
  commaSeparatedIds,
  createTeamsShutdown,
  createTeamsMessageHandler,
  registerHealthRoute,
  requiredEnvironment,
  startTeamsApp,
  teamsEventKey,
  threadRootMessageId,
};

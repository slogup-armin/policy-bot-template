import { App, ExpressAdapter } from "@microsoft/teams.apps";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startAdminServer } from "./admin.mjs";
import { loadProjects } from "./repositories.mjs";
import { MAX_MESSAGE_BYTES, createPolicyBotRuntime, portNumber } from "./server.mjs";
import {
  createSettingsStore,
  settingsFromLegacyProjects,
  settingsProjects,
} from "./settings.mjs";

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
  accountId = null,
  botId = "",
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
    const eventKey = teamsEventKey(tenantId, activity.conversation.id, activity.id, botId);
    const previousEventKey = botId
      ? teamsEventKey(tenantId, activity.conversation.id, activity.id)
      : null;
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
      previousEventKey,
      service,
      env,
      accountId,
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
  previousEventKey,
  service,
  env,
  accountId,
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
      ...(accountId ? { accountId } : {}),
      ...(previousEventKey ? { previousEventKey } : {}),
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

function teamsEventKey(tenantId, conversationId, activityId, botId = "") {
  const values = botId
    ? ["teams-event", botId, tenantId, conversationId, activityId]
    : ["teams-event", tenantId, conversationId, activityId];
  return createHash("sha256")
    .update(JSON.stringify(values))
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
      && (allowedTeams.has(activity.channelData?.team?.id)
        || allowedTeams.has(activity.channelData?.team?.aadGroupId)));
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
  const dataDirectory = resolve(process.env.DATA_DIR || "data");
  const settingsStore = createSettingsStore({ filePath: join(dataDirectory, "settings.json") });
  const legacyProjectsFile = resolve(process.env.PROJECTS_FILE || "config/projects.json");
  await settingsStore.initialize(() => loadInitialSettings(legacyProjectsFile, process.env));
  const settings = await settingsStore.get({ secrets: true });
  const projects = settingsProjects(settings);
  const codexEnv = botCodexEnvironment(process.env, join(dataDirectory, "codex"));
  const runtime = await createPolicyBotRuntime({ codexEnv, dataDirectory, projects });
  let admin;
  let adapter;
  let bots = [];
  let teamsStarted = false;
  const state = {
    mode: "teams",
    configured: projects.length > 0,
    ready: false,
    listening: false,
    draining: false,
  };
  try {
    admin = await startAdminServer({
      accountEnvironment: runtime.accountEnvironment,
      dataDirectory,
      sessions: runtime.sessions,
      settingsStore,
      verifyAccount: runtime.verifyAccount,
      runtimeStatus: () => state,
    });
    let codexReady = state.configured;
    if (state.configured) {
      try {
        await runtime.preflight(projects.map(({ codexAccountId }) => codexAccountId));
      } catch {
        codexReady = false;
        console.error("Policy Bot Codex preflight failed; admin repair mode");
      }
    }
    state.ready = codexReady;
    adapter = new ExpressAdapter();
    registerHealthRoute(adapter, state);
    bots = codexReady ? createProjectBots({
      adapter,
      projects: settings.projects,
      qa: runtime.qa,
      eventStore: runtime.sessions,
    }) : [];
    const port = portNumber(process.env.TEAMS_PORT || "3978");
    await startTeamsApps({ adapter, bots, port });
    teamsStarted = true;
    state.listening = true;
    console.log(bots.length
      ? `Policy Bot ${bots.length} Teams endpoint(s) listening on port ${port}`
      : `Policy Bot ${state.configured ? "repair" : "setup"} mode listening on port ${port}`);
    console.log(`Policy Bot admin endpoint listening on port ${admin.port}`);
    const shutdown = createTeamsShutdown({ admin, adapter, handlers: bots.map(({ handler }) => handler), state });
    for (const signal of ["SIGTERM", "SIGINT"]) {
      process.once(signal, () => {
        void shutdown().catch(() => {
          console.error("Policy Bot Teams shutdown failed");
          process.exitCode = 1;
        });
      });
    }
  } catch (error) {
    for (const { handler } of bots) handler.stop();
    await Promise.allSettled([
      teamsStarted ? adapter?.stop() : null,
      admin?.stop(),
      ...bots.map(({ handler }) => handler.waitForIdle()),
    ]);
    throw error;
  }
}

async function loadInitialSettings(projectsFile, source = process.env) {
  let projects = [];
  try {
    await access(projectsFile);
    projects = await loadProjects(projectsFile);
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
  return settingsFromLegacyProjects(projects, source);
}

function botCodexEnvironment(source = process.env, defaultHome = "") {
  const configured = String(source.POLICY_BOT_CODEX_HOME || defaultHome).trim();
  if (!configured) throw new TypeError("POLICY_BOT_CODEX_HOME is required");
  if (!isAbsolute(configured)) throw new TypeError("POLICY_BOT_CODEX_HOME must be absolute");
  const botHome = resolve(configured);
  if (source.HOME && botHome === resolve(source.HOME, ".codex")
    && source.POLICY_BOT_ALLOW_PERSONAL_CODEX_HOME_FOR_LOCAL_TEST !== "true") {
    throw new TypeError("POLICY_BOT_CODEX_HOME must not use the personal Codex home");
  }
  return { ...source, HOME: botHome, CODEX_HOME: botHome };
}

function createProjectBots({
  adapter,
  projects,
  qa,
  eventStore,
  createApp = (options) => new App(options),
}) {
  if (!adapter || !Array.isArray(projects)) throw new TypeError("Teams projects are required");
  return projects.filter(({ enabled }) => enabled).map((project) => {
    const endpoint = project.messagingPath;
    const app = createApp({
      clientId: project.teams.appId,
      clientSecret: project.teams.password,
      tenantId: project.teams.tenantId,
      messagingEndpoint: endpoint,
      httpServerAdapter: adapter,
    });
    const handler = createTeamsMessageHandler({
      qa,
      eventStore,
      botId: project.id,
      tenantId: project.teams.tenantId,
      service: project.scope.service,
      env: project.scope.env,
      accountId: project.codexAccountId,
      allowedUserIds: project.teams.allowedUserIds,
      allowedTeamIds: project.teams.allowedTeamIds,
      proactiveSend: ({ conversationId, conversationType, rootMessageId, text }) => (
        conversationType === "channel"
          ? app.reply(conversationId, rootMessageId, text)
          : app.send(conversationId, text)
      ),
    });
    app.on("message", handler.handle);
    return { app, endpoint, handler, projectId: project.id };
  });
}

async function startTeamsApps({ adapter, bots, port }) {
  if (!adapter?.start || !Array.isArray(bots)) throw new TypeError("Teams apps are required");
  for (const { app } of bots) await app.initialize();
  await adapter.start(port);
}

function registerHealthRoute(adapter, state) {
  adapter.get("/health", (_request, response) => {
    const ok = !state.draining && (!state.configured || state.ready);
    response.set("cache-control", "no-store").status(ok ? 200 : 503).json({
      ok,
      configured: Boolean(state.configured),
    });
  });
}

function createTeamsShutdown({ admin, adapter, handlers, state }) {
  if (!adapter?.stop || !Array.isArray(handlers)) throw new TypeError("Teams shutdown is invalid");
  let shutdown;
  return () => {
    if (!shutdown) {
      state.draining = true;
      for (const handler of handlers) handler.stop();
      shutdown = Promise.resolve()
        .then(() => Promise.all([adapter.stop(), admin?.stop()]))
        .then(() => Promise.all(handlers.map((handler) => handler.waitForIdle())));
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
  createProjectBots,
  createTeamsShutdown,
  createTeamsMessageHandler,
  registerHealthRoute,
  startTeamsApps,
  teamsEventKey,
  threadRootMessageId,
};

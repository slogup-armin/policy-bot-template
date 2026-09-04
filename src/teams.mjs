import { App, ExpressAdapter } from "@microsoft/teams.apps";
import { createHash } from "node:crypto";
import { access } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { startAdminServer } from "./admin.mjs";
import { loadProjects, normalizeCommitId } from "./repositories.mjs";
import { MAX_MESSAGE_BYTES, createPolicyBotRuntime, portNumber } from "./server.mjs";
import {
  createSettingsStore,
  settingsFromLegacyProjects,
  settingsProjects,
} from "./settings.mjs";
import { DEFAULT_HELP_MESSAGE, helpMessage } from "./prompt-settings.mjs";
import { errorExplanation, safeErrorDetail } from "./sessions.mjs";

const BUSY_MESSAGE = "현재 처리 중인 질문이 많습니다. 잠시 후 다시 시도해 주세요.";
const EMPTY_MESSAGE = "질문을 입력해 주세요.";
const ERROR_MESSAGE = "응답 생성에 실패했습니다.";
const START_MESSAGE = "확인했습니다. 답변 준비 중입니다…";
const LARGE_MESSAGE = "질문이 너무 깁니다.";
const HELP_MESSAGE = DEFAULT_HELP_MESSAGE;
const FOLLOW_UP_HEADING = "추가로 확인하면 좋은 내용";
const FOLLOW_UP_SECTION_PATTERN = /(^|\n)\s*(?:#{1,6}\s*|\*{1,2}\s*|[-*]\s*)?추가로 확인하면 좋은 내용:?\s*(?:\*{1,2})?\s*(?=\n|$)/m;
const UNKNOWN_FLAG_MESSAGE = (flag) => (
  `지원하지 않는 플래그입니다: ${flag}\n사용법은 --help를 입력하세요.`
);
const QUESTION_REQUIRED_MESSAGE = "질문 내용을 입력해 주세요.\n예: -f 로그인 화면 오류 원인을 알려줘";
const COMMIT_REQUIRED_MESSAGE = "커밋 ID를 입력해 주세요.\n예: -c 40자리커밋ID";
const COMMIT_INVALID_MESSAGE = "커밋 ID는 40자리 또는 64자리 16진수여야 합니다.";
const COMMIT_SUMMARY_QUESTION = "해당 정책 커밋의 변경 내용을 요약해줘.";
const MISSING_SOURCE_MESSAGE = (role) => (
  `${role} 저장소가 이 프로젝트에 설정되지 않았습니다. 관리자 설정을 확인하세요.`
);
const MAX_PENDING = 5 + 50;
const RESERVED_ROLES = ["policy", "frontend", "backend"];

function createTeamsMessageHandler({
  qa,
  eventStore,
  tenantId,
  service,
  env,
  accountId = null,
  botId = "",
  proactiveSend,
  sourceNamesByRole = { policy: ["policy"], frontend: [], backend: [] },
  maxPending = MAX_PENDING,
  dedupeTtlMs = 10 * 60_000,
  maxDedupeEntries = 1_000,
  getPromptSettings = null,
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
  const normalizedSourceNamesByRole = normalizeSourceNamesByRole(sourceNamesByRole);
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

    const message = normalizedQuestion(activity, conversationType);
    if (!message) return send(EMPTY_MESSAGE);
    if (Buffer.byteLength(message, "utf8") > MAX_MESSAGE_BYTES) return send(LARGE_MESSAGE);
    const command = parseReservedMessage(message);
    if (command.kind === "error") return send(command.message);
    let promptSettings = null;
    try {
      promptSettings = typeof getPromptSettings === "function" ? await getPromptSettings() : null;
    } catch (error) {
      logError(`Teams prompt settings failed: ${safeErrorDetail(error)}`);
      return send(ERROR_MESSAGE);
    }
    if (command.kind === "help") {
      return send(helpMessage(promptSettings?.helpText, promptSettings?.projectHelpAppendix));
    }
    const runtimeSourceNamesByRole = promptSettings?.sourceNamesByRole
      ? normalizeSourceNamesByRole(promptSettings.sourceNamesByRole)
      : normalizedSourceNamesByRole;
    const selected = sourceNamesForRoles(command.roles, runtimeSourceNamesByRole);
    if (selected.error) return send(selected.error);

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
    let ackActivityId = null;
    try {
      const acknowledgement = await send(START_MESSAGE);
      ackActivityId = optionalActivityId(acknowledgement?.id);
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
    const targetService = String(promptSettings?.service || service).trim();
    const targetEnv = String(promptSettings?.env || env).trim();
    const targetAccountId = promptSettings?.accountId || accountId;
    const task = answerInBackground({
      qa,
      eventStore,
      eventKey,
      previousEventKey,
      service: targetService,
      env: targetEnv,
      accountId: targetAccountId,
      message: command.question,
      originalMessage: message,
      sourceNames: selected.names,
      ...(promptSettings ? { promptSettings } : {}),
      ...(command.commitId ? { commitId: command.commitId } : {}),
      target,
      ackActivityId,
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
  originalMessage,
  sourceNames,
  promptSettings,
  commitId,
  target,
  ackActivityId,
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
      originalMessage,
      sourceNames,
      ...(promptSettings ? { promptSettings } : {}),
      ...(commitId ? { commitId } : {}),
      signal,
      eventKey,
      ...(accountId ? { accountId } : {}),
      ...(previousEventKey ? { previousEventKey } : {}),
      ...(ackActivityId ? { ackActivityId } : {}),
    });
    if (result?.duplicate || signal.aborted) return;
    answer = formatTeamsAnswer(result?.answer);
    if (!answer) throw new Error("empty answer");
  } catch (error) {
    if (signal.aborted) return;
    logError(`Teams question failed: ${safeErrorDetail(error)}`);
    try {
      const explanation = errorExplanation(error);
      const text = explanation ? `${ERROR_MESSAGE}\n\n상황: ${explanation}` : ERROR_MESSAGE;
      await deliverMessage({ proactiveSend, target, activityId: ackActivityId, text });
      await recordDelivery(eventStore, eventKey, "delivered", now, logError);
    } catch (error) {
      logError(`Teams reply failed: ${safeErrorDetail(error)}`);
      await recordDelivery(eventStore, eventKey, "delivery_failed", now, logError);
    }
    return;
  }
  try {
    await deliverMessage({ proactiveSend, target, activityId: ackActivityId, text: answer });
  } catch (error) {
    logError(`Teams reply failed: ${safeErrorDetail(error)}`);
    await recordDelivery(eventStore, eventKey, "delivery_failed", now, logError);
    return;
  }
  await recordDelivery(eventStore, eventKey, "delivered", now, logError);
}

async function deliverMessage({ proactiveSend, target, activityId, text }) {
  try {
    await proactiveSend({ ...target, ...(activityId ? { activityId } : {}), text });
  } catch (error) {
    if (!activityId) throw error;
    await proactiveSend({ ...target, text });
  }
}

function formatTeamsAnswer(value) {
  const text = String(value || "").trim();
  const match = FOLLOW_UP_SECTION_PATTERN.exec(text);
  if (!match) return text;
  const headingStart = match.index + match[1].length;
  const before = text.slice(0, headingStart).trim();
  const after = text.slice(match.index + match[0].length).trim();
  return [before, "---", `**${FOLLOW_UP_HEADING}**`, after].filter(Boolean).join("\n\n");
}

function optionalActivityId(value) {
  const id = String(value || "").trim();
  return id && id.length <= 200 && !id.includes("\0") ? id : null;
}

async function recordDelivery(eventStore, eventKey, status, now, logError) {
  try {
    await eventStore.finishTeamsEvent(eventKey, status, new Date(now()).toISOString());
  } catch (error) {
    logError(`Teams delivery status failed: ${safeErrorDetail(error)}`);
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

function parseReservedMessage(message) {
  const input = String(message || "").trim();
  const tokens = [...input.matchAll(/\S+/g)];
  const roles = new Set(["policy"]);
  let questionStart = input.length;
  let commitId = null;
  for (let index = 0; index < tokens.length; index += 1) {
    const tokenMatch = tokens[index];
    const token = tokenMatch[0];
    const tokenIndex = tokenMatch.index;
    if (!token.startsWith("-")) {
      questionStart = tokenIndex;
      break;
    }
    if (token === "--help") return { kind: "help" };
    if (token === "-f") roles.add("frontend");
    else if (token === "-b") roles.add("backend");
    else if (token === "-c") {
      const value = tokens[index + 1]?.[0];
      if (!value || value.startsWith("-")) {
        return { kind: "error", message: COMMIT_REQUIRED_MESSAGE };
      }
      try {
        commitId = normalizeCommitId(value, "commit ID");
      } catch {
        return { kind: "error", message: COMMIT_INVALID_MESSAGE };
      }
      index += 1;
    } else return { kind: "error", message: UNKNOWN_FLAG_MESSAGE(token) };
    questionStart = index + 1 < tokens.length ? tokens[index + 1].index : input.length;
  }
  const question = input.slice(questionStart).trim();
  if (!question && !commitId) return { kind: "error", message: QUESTION_REQUIRED_MESSAGE };
  return {
    kind: "question",
    question: question || COMMIT_SUMMARY_QUESTION,
    roles: [...roles],
    ...(commitId ? { commitId } : {}),
  };
}

function normalizeSourceNamesByRole(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("sourceNamesByRole is required");
  }
  const result = {};
  for (const role of RESERVED_ROLES) {
    const names = value[role] === undefined ? [] : value[role];
    if (!Array.isArray(names)) throw new TypeError("sourceNamesByRole is invalid");
    result[role] = [...new Set(names.map((name) => normalizeSourceName(name)))];
  }
  if (!result.policy.includes("policy")) throw new TypeError("policy source is required");
  return result;
}

function normalizeSourceName(value) {
  const name = String(value || "").trim();
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) {
    throw new TypeError("source name is invalid");
  }
  return name;
}

function sourceNamesForRoles(roles, sourceNamesByRole) {
  const names = [];
  for (const role of RESERVED_ROLES) {
    if (!roles.includes(role)) continue;
    const sourceNames = sourceNamesByRole[role];
    if (sourceNames.length === 0) return { error: MISSING_SOURCE_MESSAGE(role) };
    names.push(...sourceNames);
  }
  return { names: [...new Set(names)] };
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
  const runtime = await createPolicyBotRuntime({
    codexEnv,
    dataDirectory,
    gitToken: settings.network.gitToken,
    projects,
  });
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
      onSettingsChanged: async () => {
        const latest = await settingsStore.get({ secrets: true });
        await runtime.reload({
          gitToken: latest.network.gitToken,
          projects: settingsProjects(latest),
        });
      },
      runtimeStatus: () => state,
    });
    let codexReady = state.configured;
    if (state.configured) {
      try {
        await runtime.preflight(projects.map(({ codexAccountId }) => codexAccountId));
      } catch {
        codexReady = false;
        console.error("Policy Bot Codex account check failed; admin repair mode");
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
      getPromptSettings: async (projectId) => {
        const latest = await settingsStore.get();
        const project = latest.projects.find(({ id }) => id === projectId);
        if (!project) return null;
        return {
          helpText: latest.promptSettings.helpText,
          globalInstructions: latest.promptSettings.globalInstructions,
          model: latest.promptSettings.model,
          reasoningEffort: latest.promptSettings.reasoningEffort,
          projectHelpAppendix: project.helpAppendix,
          service: project.scope.service,
          env: project.scope.env,
          accountId: project.codexAccountId,
          sourceNamesByRole: sourceNamesForProject(project.sources),
        };
      },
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
  getPromptSettings = null,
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
      sourceNamesByRole: sourceNamesForProject(project.sources),
      getPromptSettings: typeof getPromptSettings === "function"
        ? () => getPromptSettings(project.id)
        : () => project.promptSettings || null,
      proactiveSend: ({ conversationId, conversationType, rootMessageId, activityId, text }) => {
        const message = activityId ? { type: "message", id: activityId, text } : text;
        return conversationType === "channel"
          ? app.reply(conversationId, rootMessageId, message)
          : app.send(conversationId, message);
      },
    });
    app.on("message", handler.handle);
    return { app, endpoint, handler, projectId: project.id };
  });
}

function sourceNamesForProject(sources) {
  if (!Array.isArray(sources)) return undefined;
  return sources.reduce((result, source) => {
    if (Object.hasOwn(result, source.role)) result[source.role].push(source.name);
    return result;
  }, { policy: [], frontend: [], backend: [] });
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
  START_MESSAGE,
  HELP_MESSAGE,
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

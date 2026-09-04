import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { configuredCodexAccountId, normalizeCodexAccountId } from "./accounts.mjs";
import { startAdminServer } from "./admin.mjs";
import {
  CodexTimeoutError,
  createCodexClientPool,
  createCodexQa,
  QueueFullError,
} from "./codex.mjs";
import {
  ProjectNotFoundError,
  RepositorySyncError,
  createRepositoryManager,
  loadProjects,
} from "./repositories.mjs";
import { SessionStoreError, createSessionStore } from "./sessions.mjs";

const MAX_MESSAGE_BYTES = 8 * 1024;
const MAX_BODY_BYTES = MAX_MESSAGE_BYTES + 1024;

function createPolicyBotServer({ qa }) {
  return createServer(createPolicyBotRequestHandler({ qa }));
}

function createPolicyBotRequestHandler({ qa }) {
  if (!qa) throw new TypeError("qa is required");

  return async function policyBotRequestHandler(request, response) {
    const url = new URL(request.url || "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname === "/health") {
      return sendJson(response, 200, { ok: true });
    }
    if (request.method !== "POST" || url.pathname !== "/api/chat") {
      return sendJson(response, 404, { ok: false, error: "not found" });
    }

    try {
      const body = await readJson(request);
      const service = requiredText(body.service, "service", 64);
      const env = requiredText(body.env, "env", 64);
      const conversationId = requiredText(body.conversationId, "conversationId", 256);
      const message = requiredText(body.message, "message", MAX_MESSAGE_BYTES);
      const result = await qa.ask({ service, env, conversationId, message });
      return sendJson(response, 200, { ok: true, data: result });
    } catch (error) {
      const status = error instanceof RequestError
        ? error.status
        : error instanceof ProjectNotFoundError
          ? 404
          : error instanceof RepositorySyncError
            ? 503
            : error instanceof SessionStoreError
              ? 503
              : error instanceof CodexTimeoutError
                ? 504
                : error instanceof QueueFullError
                  ? 429
                : 502;
      const message = error instanceof RequestError
        ? error.message
        : error instanceof ProjectNotFoundError
          ? "project not found"
          : error instanceof RepositorySyncError
            ? "repository synchronization failed"
            : status === 503
              ? "session storage unavailable"
              : status === 504
                ? "Codex timed out"
                : status === 429
                  ? "project queue is full"
                : "Codex request failed";
      return sendJson(response, status, { ok: false, error: message });
    }
  };
}

async function readJson(request) {
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new RequestError(415, "content-type must be application/json");
  }
  const declaredLength = Number(request.headers["content-length"] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    request.resume();
    throw new RequestError(413, "request body is too large");
  }

  let size = 0;
  let tooLarge = false;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      tooLarge = true;
      continue;
    }
    chunks.push(chunk);
  }
  if (tooLarge) throw new RequestError(413, "request body is too large");

  try {
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new RequestError(400, "request body must be a JSON object");
  }
}

function requiredText(value, name, maxLength) {
  if (typeof value !== "string") throw new RequestError(400, `${name} is required`);
  const normalized = value.trim();
  if (!normalized) throw new RequestError(400, `${name} is required`);
  if (Buffer.byteLength(normalized, "utf8") > maxLength) {
    throw new RequestError(400, `${name} is too long`);
  }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(normalized)) {
    throw new RequestError(400, `${name} contains control characters`);
  }
  return normalized;
}

function sendJson(response, status, value) {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(`${JSON.stringify(value)}\n`);
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "RequestError";
    this.status = status;
  }
}

async function main() {
  const runtime = await createPolicyBotRuntime();
  let admin;
  try {
    admin = await startAdminServer({
      accountEnvironment: runtime.accountEnvironment,
      dataDirectory: resolve(process.env.DATA_DIR || "data"),
      sessions: runtime.sessions,
      verifyAccount: runtime.verifyAccount,
    });
    const server = createPolicyBotServer({ qa: runtime.qa });
    const port = portNumber(process.env.PORT || "5050");
    await listen(server, port);
    console.log(`Policy Bot listening on http://127.0.0.1:${port}`);
    if (admin) console.log(`Policy Bot admin listening on http://127.0.0.1:${admin.port}/admin`);
  } catch (error) {
    await Promise.allSettled([admin?.stop()]);
    throw error;
  }
}

async function createPolicyBotQa(options = {}) {
  return (await createPolicyBotRuntime(options)).qa;
}

async function createPolicyBotRuntime({
  dataDirectory = resolve(process.env.DATA_DIR || "data"),
  gitToken = "",
  projectsFile = resolve(process.env.PROJECTS_FILE || "config/projects.json"),
  projects,
  codexEnv,
  defaultAccountId = configuredCodexAccountId(codexEnv),
  loginPreflight = null,
  preflightCodex = false,
  sandboxPreflight = null,
} = {}) {
  const configuredProjects = projects === undefined ? await loadProjects(projectsFile) : projects;
  const repositories = createRepositoryManager({
    dataDirectory,
    gitToken,
    projects: configuredProjects,
  });
  const clients = createCodexClientPool({ codexEnv });
  const preflightAccount = async (accountId) => {
    const accountEnv = clients.environment(accountId);
    if (loginPreflight) await loginPreflight({ codexEnv: accountEnv });
    if (sandboxPreflight) await sandboxPreflight({ dataDirectory, codexEnv: accountEnv });
  };
  const sessions = createSessionStore({
    filePath: join(dataDirectory, "sessions.sqlite"),
    defaultAccountId,
  });
  await sessions.initialize();
  await sessions.interruptPendingTurns();
  const preflight = async (requiredAccountIds = []) => {
    const accounts = await sessions.listAccounts();
    const required = new Set(requiredAccountIds.map(normalizeCodexAccountId));
    for (const accountId of required) {
      const account = accounts.find(({ id }) => id === accountId);
      if (!account || !["ready", "draining"].includes(account.status)) {
        throw new Error(`Codex account ${accountId} is unavailable`);
      }
    }
    await Promise.all(accounts
      .filter(({ id, isBound, isDefault, status }) => (required.size
        ? required.has(id)
        : isDefault || isBound)
        && (status === "ready" || status === "draining"))
      .map(({ id }) => preflightAccount(id)));
  };
  if (preflightCodex) await preflight();
  const qa = createCodexQa({ codexForAccount: clients.get, repositories, sessions });
  const reload = async ({ gitToken: nextGitToken = "", projects: nextProjects } = {}) => {
    await repositories.update({ gitToken: nextGitToken, projects: nextProjects });
    qa.reload?.();
  };
  return {
    accountEnvironment: clients.environment,
    preflight,
    qa,
    reload,
    sessions,
    verifyAccount: preflightAccount,
  };
}

function listen(server, port) {
  return new Promise((resolve, reject) => {
    const onError = (error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, "127.0.0.1");
  });
}

function portNumber(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("PORT must be an integer from 1 through 65535");
  }
  return port;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : "Policy Bot failed to start");
    process.exitCode = 1;
  });
}

export {
  MAX_BODY_BYTES,
  MAX_MESSAGE_BYTES,
  RequestError,
  createPolicyBotQa,
  createPolicyBotRuntime,
  createPolicyBotRequestHandler,
  createPolicyBotServer,
  listen,
  portNumber,
  requiredText,
};

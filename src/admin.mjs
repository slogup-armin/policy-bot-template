import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeCodexAccountId } from "./accounts.mjs";
import { DeviceLoginError, createDeviceLoginManager } from "./device-login.mjs";
import { RepositorySyncError, inspectRepository } from "./repositories.mjs";
import { SessionStoreError } from "./sessions.mjs";
import { SettingsError, createSettingsStore } from "./settings.mjs";

const MAX_ADMIN_BODY_BYTES = 64 * 1024;
const ASSET_DIRECTORY = fileURLToPath(new URL("../public", import.meta.url));
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

class AdminRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "AdminRequestError";
    this.status = status;
  }
}

function operationalReadiness({ settings, accounts, runtime = {} }) {
  const enabledProjects = settings.projects.filter(({ enabled }) => enabled);
  const blockers = [];
  const requiredAccounts = new Set(enabledProjects.map(({ codexAccountId }) => codexAccountId));
  const availableAccounts = new Set(accounts
    .filter(({ status }) => status === "ready" || status === "draining")
    .map(({ id }) => id));
  const unavailableAccounts = [...requiredAccounts].filter((id) => !availableAccounts.has(id));

  let botStatus = "ready";
  let botSummary = "Teams listener 실행 중";
  if (!enabledProjects.length) {
    botStatus = "setup";
    botSummary = "활성 프로젝트 없음";
    blockers.push("활성 프로젝트를 추가하세요.");
  } else if (settings.restartRequired) {
    botStatus = "warning";
    botSummary = "설정 변경 후 재시작 필요";
    blockers.push("Teams 서버를 재시작해 변경 설정을 적용하세요.");
  } else if (runtime.mode !== "teams" || !runtime.listening) {
    botStatus = "blocked";
    botSummary = "Teams listener 중지";
    blockers.push("Teams 서버 실행 상태를 확인하세요.");
  } else if (runtime.draining) {
    botStatus = "warning";
    botSummary = "종료 처리 중";
    blockers.push("진행 중인 종료가 끝날 때까지 기다리세요.");
  } else if (!runtime.ready) {
    botStatus = "blocked";
    botSummary = "Codex 계정 준비 실패";
    blockers.push("Codex 계정 상태와 프로젝트 배정을 확인하세요.");
  }

  const sourceCount = enabledProjects.reduce((count, project) => count + project.sources.length, 0);
  const checks = [
    { id: "bot", label: "Bot", status: botStatus, summary: botSummary },
    {
      id: "codex",
      label: "Codex",
      status: !requiredAccounts.size ? "setup" : unavailableAccounts.length ? "blocked" : "ready",
      summary: `${requiredAccounts.size - unavailableAccounts.length}/${requiredAccounts.size} 계정 준비`,
    },
    {
      id: "git",
      label: "Git",
      status: enabledProjects.length && sourceCount ? "ready" : "setup",
      summary: sourceCount ? `${sourceCount}개 source · 질문 시 동기화` : "source 미설정",
    },
    {
      id: "ingress",
      label: "공개 endpoint",
      status: settings.network.publicDomain ? "ready" : "blocked",
      summary: settings.network.publicDomain ? "도메인 설정됨 · 터널 별도 확인" : "도메인 미설정",
    },
  ];
  if (unavailableAccounts.length) blockers.push("프로젝트의 Codex 계정을 연결하세요.");
  if (!sourceCount && enabledProjects.length) blockers.push("정책과 코드 Git source를 추가하세요.");
  if (!settings.network.publicDomain) blockers.push("공개 endpoint 도메인을 설정하세요.");

  return {
    overall: !enabledProjects.length ? "setup" : blockers.length ? "attention" : "ready",
    checks,
    blockers,
  };
}

function adminConfiguration(source = process.env) {
  const token = String(source.POLICY_BOT_ADMIN_TOKEN || "");
  if (token && (Buffer.byteLength(token, "utf8") < 32 || Buffer.byteLength(token, "utf8") > 256
    || /\s/.test(token))) {
    throw new TypeError("POLICY_BOT_ADMIN_TOKEN must be 32-256 non-whitespace bytes");
  }
  const host = String(source.POLICY_BOT_ADMIN_HOST || "127.0.0.1").trim();
  if (host !== "127.0.0.1" && host !== "0.0.0.0") {
    throw new TypeError("POLICY_BOT_ADMIN_HOST must be 127.0.0.1 or 0.0.0.0");
  }
  const port = Number(source.POLICY_BOT_ADMIN_PORT || "5051");
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new TypeError("POLICY_BOT_ADMIN_PORT must be an integer from 1 through 65535");
  }
  const allowedHosts = commaSeparatedHosts(source.POLICY_BOT_ADMIN_ALLOWED_HOSTS);
  return { allowedHosts, host, port, token };
}

function createAdminRequestHandler({
  sessions,
  logins,
  settings,
  inspectSource,
  token,
  verifyAccount,
  runtimeStatus = () => ({}),
  onSettingsChanged = null,
  allowedHosts = [],
  assetDirectory = ASSET_DIRECTORY,
  removeAccountHome,
}) {
  if (!sessions?.listAccounts || !sessions?.listConversations || !sessions?.getConversation
    || !sessions?.setAccountStatus || !sessions?.setDefaultAccount || !sessions?.deleteAccount) {
    throw new TypeError("admin sessions are required");
  }
  if (!logins?.start || !logins?.get || !logins?.cancel) {
    throw new TypeError("admin device login manager is required");
  }
  if (!settings?.get || !settings?.updateNetwork || !settings?.updatePromptSettings || !settings?.createProject
    || !settings?.updateProject || !settings?.deleteProject) {
    throw new TypeError("admin settings store is required");
  }
  if (typeof inspectSource !== "function") throw new TypeError("repository inspection is required");
  if (typeof verifyAccount !== "function") throw new TypeError("account verification is required");
  if (typeof runtimeStatus !== "function") throw new TypeError("runtime status is required");
  if (onSettingsChanged !== null && typeof onSettingsChanged !== "function") {
    throw new TypeError("settings change callback is invalid");
  }
  const expectedToken = token ? tokenDigest(token) : null;
  const acceptedHosts = new Set([...LOOPBACK_HOSTS, ...allowedHosts]);
  const assets = new Map([
    ["/admin", ["admin.html", "text/html; charset=utf-8"]],
    ["/admin/", ["admin.html", "text/html; charset=utf-8"]],
    ["/admin/admin.css", ["admin.css", "text/css; charset=utf-8"]],
    ["/admin/admin.js", ["admin.js", "text/javascript; charset=utf-8"]],
    ["/admin/conversations", ["conversations.html", "text/html; charset=utf-8"]],
    ["/admin/conversations/", ["conversations.html", "text/html; charset=utf-8"]],
    ["/admin/conversations.js", ["conversations.js", "text/javascript; charset=utf-8"]],
  ]);

  return async function adminRequestHandler(request, response) {
    try {
      const host = validatedHost(request.headers.host, acceptedHosts);
      const url = new URL(request.url || "/", `http://${host}`);
      const asset = request.method === "GET" ? assets.get(url.pathname) : null;
      if (asset) return sendAsset(response, assetDirectory, ...asset);
      if (!url.pathname.startsWith("/api/admin/")) {
        return sendJson(response, 404, { ok: false, error: "not found" });
      }
      if (!authorized(request.headers.authorization, expectedToken)) {
        return sendJson(response, 401, { ok: false, error: "unauthorized" }, {
          "www-authenticate": 'Bearer realm="policy-bot-admin"',
        });
      }

      if (request.method === "GET" && url.pathname === "/api/admin/settings") {
        return sendJson(response, 200, { ok: true, data: await settings.get() });
      }
      if (request.method === "GET" && url.pathname === "/api/admin/readiness") {
        return sendJson(response, 200, {
          ok: true,
          data: operationalReadiness({
            settings: await settings.get(),
            accounts: await sessions.listAccounts(),
            runtime: runtimeStatus(),
          }),
        });
      }
      if (request.method === "POST" && url.pathname === "/api/admin/sources/inspect") {
        requireMutation(request, host);
        const body = await readJson(request);
        try {
          return sendJson(response, 200, {
            ok: true,
            data: await inspectSource({ url: body.url, branch: body.branch }),
          });
        } catch (error) {
          if (!(error instanceof RepositorySyncError)) throw error;
          const status = error.code === "REPOSITORY_CONFIG_INVALID"
            ? 400
            : error.code === "REPOSITORY_INSPECTION_BUSY" ? 409 : 502;
          const message = status === 400
            ? "Git 주소 또는 브랜치가 올바르지 않습니다."
            : status === 409
              ? "다른 Git 확인이 진행 중입니다."
              : "Git 저장소를 확인할 수 없습니다.";
          throw new AdminRequestError(status, message);
        }
      }
      if (request.method === "PATCH" && url.pathname === "/api/admin/network") {
        requireMutation(request, host);
        const data = await settings.updateNetwork(await readJson(request));
        await onSettingsChanged?.();
        return sendJson(response, 200, {
          ok: true,
          data,
        });
      }
      if (request.method === "PATCH" && url.pathname === "/api/admin/prompt-settings") {
        requireMutation(request, host);
        return sendJson(response, 200, {
          ok: true,
          data: await settings.updatePromptSettings(await readJson(request)),
        });
      }
      if (request.method === "POST" && url.pathname === "/api/admin/projects") {
        requireMutation(request, host);
        const data = await settings.createProject(await readJson(request));
        await onSettingsChanged?.();
        return sendJson(response, 201, {
          ok: true,
          data,
        });
      }
      const projectMatch = url.pathname.match(/^\/api\/admin\/projects\/([^/]+)$/);
      if (projectMatch && (request.method === "PATCH" || request.method === "DELETE")) {
        const projectId = projectIdFromPath(projectMatch[1]);
        requireMutation(request, host);
        if (request.method === "PATCH") {
          const data = await settings.updateProject(projectId, await readJson(request));
          await onSettingsChanged?.();
          return sendJson(response, 200, {
            ok: true,
            data,
          });
        }
        if (request.method === "DELETE") {
          await settings.deleteProject(projectId);
          await onSettingsChanged?.();
          return sendJson(response, 200, { ok: true });
        }
      }

      if (request.method === "GET" && url.pathname === "/api/admin/accounts") {
        const accounts = await sessions.listAccounts();
        return sendJson(response, 200, {
          ok: true,
          data: accounts.map((account) => ({ ...account, login: logins.get(account.id) })),
        });
      }
      if (request.method === "GET" && url.pathname === "/api/admin/conversations") {
        return sendJson(response, 200, {
          ok: true,
          data: await sessions.listConversations(conversationPagination(url)),
        });
      }
      const conversationMatch = url.pathname.match(/^\/api\/admin\/conversations\/([a-f0-9]{64})$/);
      if (request.method === "GET" && conversationMatch) {
        const conversation = await sessions.getConversation(conversationMatch[1], turnPagination(url));
        if (!conversation) throw new AdminRequestError(404, "conversation not found");
        return sendJson(response, 200, { ok: true, data: conversation });
      }

      const loginMatch = url.pathname.match(/^\/api\/admin\/accounts\/([^/]+)\/device-login$/);
      if (loginMatch) {
        const accountId = accountIdFromPath(loginMatch[1]);
        if (request.method === "GET") {
          const login = logins.get(accountId);
          if (!login) throw new AdminRequestError(404, "login not found");
          return sendJson(response, 200, { ok: true, data: login });
        }
        requireMutation(request, host);
        if (request.method === "POST") {
          await readJson(request);
          return sendJson(response, 202, { ok: true, data: await logins.start(accountId) });
        }
        if (request.method === "DELETE") {
          if (!logins.cancel(accountId)) throw new AdminRequestError(409, "login is not active");
          return sendJson(response, 200, { ok: true, data: logins.get(accountId) });
        }
      }

      const defaultMatch = url.pathname.match(/^\/api\/admin\/accounts\/([^/]+)\/default$/);
      if (request.method === "POST" && defaultMatch) {
        requireMutation(request, host);
        await readJson(request);
        const accountId = accountIdFromPath(defaultMatch[1]);
        const account = await existingAccount(sessions, accountId);
        if (account.status !== "ready") throw new AdminRequestError(409, "account is not ready");
        await requireVerifiedAccount(verifyAccount, accountId);
        await sessions.setDefaultAccount(accountId);
        return sendJson(response, 200, { ok: true, data: await sessions.listAccounts() });
      }

      const accountMatch = url.pathname.match(/^\/api\/admin\/accounts\/([^/]+)$/);
      if (request.method === "PATCH" && accountMatch) {
        requireMutation(request, host);
        const accountId = accountIdFromPath(accountMatch[1]);
        const body = await readJson(request);
        if (body.status !== "ready" && body.status !== "draining") {
          throw new AdminRequestError(400, "status must be ready or draining");
        }
        const account = await existingAccount(sessions, accountId);
        if (account.status !== "ready" && account.status !== "draining") {
          throw new AdminRequestError(409, "account requires login");
        }
        if (account.isDefault && body.status !== "ready") {
          throw new AdminRequestError(409, "default account must stay ready");
        }
        if (body.status === "ready") await requireVerifiedAccount(verifyAccount, accountId);
        await sessions.setAccountStatus(accountId, body.status);
        return sendJson(response, 200, { ok: true, data: await sessions.listAccounts() });
      }
      if (request.method === "DELETE" && accountMatch) {
        requireMutation(request, host);
        const accountId = accountIdFromPath(accountMatch[1]);
        const account = await existingAccount(sessions, accountId);
        if (account.isDefault) throw new AdminRequestError(409, "기본 계정은 삭제할 수 없습니다.");
        if (account.isBound) throw new AdminRequestError(409, "대화가 있는 계정은 삭제할 수 없습니다.");
        const currentSettings = await settings.get();
        if (currentSettings.projects.some(({ codexAccountId }) => codexAccountId === accountId)) {
          throw new AdminRequestError(409, "프로젝트에 배정된 계정은 삭제할 수 없습니다.");
        }
        const login = logins.get(accountId);
        if (login && ["starting", "pending", "verifying"].includes(login.status)) {
          throw new AdminRequestError(409, "로그인 진행 중인 계정은 삭제할 수 없습니다.");
        }
        await sessions.deleteAccount(accountId);
        await removeAccountHome?.(accountId);
        return sendJson(response, 200, { ok: true, data: await sessions.listAccounts() });
      }

      return sendJson(response, 404, { ok: false, error: "not found" });
    } catch (error) {
      const status = error instanceof AdminRequestError || error instanceof DeviceLoginError
        ? error.status
        : error instanceof SettingsError
          ? settingsErrorStatus(error)
          : error instanceof SessionStoreError
            ? 503
            : 500;
      const message = error instanceof AdminRequestError || error instanceof DeviceLoginError
        ? error.message
        : error instanceof SettingsError && error.code !== "STORAGE"
          ? error.message
          : status === 503
            ? "admin storage unavailable"
            : "admin request failed";
      return sendJson(response, status, { ok: false, error: message });
    }
  };
}

async function startAdminServer({
  accountEnvironment,
  dataDirectory,
  sessions,
  source = process.env,
  loginManager,
  settingsStore,
  verifyAccount,
  runtimeStatus,
  onSettingsChanged,
} = {}) {
  const config = adminConfiguration(source);
  const settings = settingsStore || createSettingsStore({
    filePath: join(dataDirectory, "settings.json"),
  });
  await settings.initialize();
  const logins = loginManager || createDeviceLoginManager({
    accountEnvironment,
    dataDirectory,
    sessions,
  });
  let inspectionActive = false;
  const inspectSource = async ({ url, branch }) => {
    if (inspectionActive) throw new RepositorySyncError("REPOSITORY_INSPECTION_BUSY");
    inspectionActive = true;
    try {
      const current = await settings.get({ secrets: true });
      return await inspectRepository({
        dataDirectory,
        gitToken: current.network.gitToken,
        url,
        branch,
      });
    } finally {
      inspectionActive = false;
    }
  };
  const server = createServer(createAdminRequestHandler({
    sessions,
    logins,
    settings,
    inspectSource,
    token: config.token,
    verifyAccount,
    runtimeStatus,
    onSettingsChanged,
    removeAccountHome: async (accountId) => {
      const accountHome = accountEnvironment(accountId)?.CODEX_HOME;
      if (accountHome) await rm(accountHome, { recursive: true, force: true });
    },
    allowedHosts: config.allowedHosts,
  }));
  await listen(server, config.port, config.host);
  return {
    host: config.host,
    port: config.port,
    async stop() {
      await Promise.all([close(server), logins.dispose?.()]);
    },
  };
}

function projectIdFromPath(segment) {
  try {
    const value = decodeURIComponent(segment);
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(value)) throw new Error();
    return value;
  } catch {
    throw new AdminRequestError(400, "invalid project ID");
  }
}

function settingsErrorStatus(error) {
  return ({ INVALID: 400, NOT_FOUND: 404, CONFLICT: 409, STORAGE: 503 })[error.code] || 500;
}

async function existingAccount(sessions, accountId) {
  const account = (await sessions.listAccounts()).find(({ id }) => id === accountId);
  if (!account) throw new AdminRequestError(404, "account not found");
  return account;
}

async function requireVerifiedAccount(verifyAccount, accountId) {
  try {
    await verifyAccount(accountId);
  } catch {
    throw new AdminRequestError(409, "account verification failed");
  }
}

function accountIdFromPath(segment) {
  try {
    return normalizeCodexAccountId(decodeURIComponent(segment));
  } catch {
    throw new AdminRequestError(400, "invalid account ID");
  }
}

function pageLimit(url) {
  const limit = url.searchParams.has("limit") ? Number(url.searchParams.get("limit")) : 50;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new AdminRequestError(400, "invalid pagination");
  }
  return limit;
}

function conversationPagination(url) {
  const limit = pageLimit(url);
  const beforeUpdatedAt = url.searchParams.get("beforeUpdatedAt");
  const beforeKey = url.searchParams.get("beforeKey");
  const service = scopeFilter(url.searchParams.get("service"));
  const env = scopeFilter(url.searchParams.get("env"));
  if ((beforeUpdatedAt === null) !== (beforeKey === null)
    || (beforeUpdatedAt !== null && (!Number.isFinite(Date.parse(beforeUpdatedAt))
      || beforeUpdatedAt.length > 64 || !/^[a-f0-9]{64}$/.test(beforeKey)))) {
    throw new AdminRequestError(400, "invalid pagination");
  }
  return { limit, beforeUpdatedAt, beforeKey, service, env };
}

function scopeFilter(value) {
  if (value === null || value === "") return null;
  if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(value)) {
    throw new AdminRequestError(400, "invalid conversation filter");
  }
  return value;
}

function turnPagination(url) {
  const limit = pageLimit(url);
  const value = url.searchParams.get("beforeTurnId");
  const beforeTurnId = value === null ? null : Number(value);
  if (beforeTurnId !== null && (!Number.isSafeInteger(beforeTurnId) || beforeTurnId < 1)) {
    throw new AdminRequestError(400, "invalid pagination");
  }
  return { limit, beforeTurnId };
}

function validatedHost(value, allowedHosts = LOOPBACK_HOSTS) {
  try {
    const host = String(value || "");
    if (!host || !allowedHosts.has(new URL(`http://${host}`).hostname.toLowerCase())) throw new Error();
    return host;
  } catch {
    throw new AdminRequestError(421, "admin host is not allowed");
  }
}

function commaSeparatedHosts(value) {
  return String(value || "").split(",").map((item) => item.trim().toLowerCase()).filter(Boolean)
    .map((host) => {
      try {
        const url = new URL(`http://${host}`);
        if (url.hostname.toLowerCase() !== host || url.port || url.pathname !== "/") throw new Error();
        return host;
      } catch {
        throw new TypeError("POLICY_BOT_ADMIN_ALLOWED_HOSTS must contain hostnames without ports");
      }
    });
}

function requireMutation(request, host) {
  if (request.headers["x-policy-bot-admin"] !== "1") {
    throw new AdminRequestError(403, "admin mutation header required");
  }
  const origin = String(request.headers.origin || "");
  if (origin && origin !== `http://${host}`) throw new AdminRequestError(403, "invalid origin");
}

function tokenDigest(value) {
  const token = String(value || "");
  if (Buffer.byteLength(token, "utf8") < 32) throw new TypeError("admin token is required");
  return createHash("sha256").update(token).digest();
}

function authorized(value, expectedToken) {
  if (expectedToken === null) return true;
  const match = String(value || "").match(/^Bearer ([^\s]+)$/);
  if (!match) return false;
  return timingSafeEqual(createHash("sha256").update(match[1]).digest(), expectedToken);
}

async function readJson(request) {
  const contentType = String(request.headers["content-type"] || "").toLowerCase();
  if (!contentType.startsWith("application/json")) {
    throw new AdminRequestError(415, "content-type must be application/json");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_ADMIN_BODY_BYTES) throw new AdminRequestError(413, "request body is too large");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error();
    return body;
  } catch {
    throw new AdminRequestError(400, "request body must be a JSON object");
  }
}

async function sendAsset(response, directory, filename, contentType) {
  try {
    const body = await readFile(join(directory, filename));
    response.writeHead(200, securityHeaders({ "content-type": contentType }));
    response.end(body);
  } catch {
    sendJson(response, 500, { ok: false, error: "admin asset unavailable" });
  }
}

function sendJson(response, status, value, headers = {}) {
  response.writeHead(status, securityHeaders({
    "content-type": "application/json; charset=utf-8",
    ...headers,
  }));
  response.end(`${JSON.stringify(value)}\n`);
}

function securityHeaders(headers) {
  return {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    ...headers,
  };
}

function listen(server, port, host) {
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
    server.listen(port, host);
  });
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

export {
  AdminRequestError,
  adminConfiguration,
  createAdminRequestHandler,
  operationalReadiness,
  startAdminServer,
};

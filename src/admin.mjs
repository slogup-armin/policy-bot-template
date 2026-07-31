import { createHash, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { normalizeCodexAccountId } from "./accounts.mjs";
import { DeviceLoginError, createDeviceLoginManager } from "./device-login.mjs";
import { SessionStoreError } from "./sessions.mjs";

const MAX_ADMIN_BODY_BYTES = 4 * 1024;
const ASSET_DIRECTORY = fileURLToPath(new URL("../public", import.meta.url));
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

class AdminRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "AdminRequestError";
    this.status = status;
  }
}

function adminConfiguration(source = process.env) {
  const token = String(source.POLICY_BOT_ADMIN_TOKEN || "");
  if (!token) return null;
  if (Buffer.byteLength(token, "utf8") < 32 || Buffer.byteLength(token, "utf8") > 256
    || /\s/.test(token)) {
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
  return { host, port, token };
}

function createAdminRequestHandler({
  sessions,
  logins,
  token,
  verifyAccount,
  assetDirectory = ASSET_DIRECTORY,
}) {
  if (!sessions?.listAccounts || !sessions?.listConversations || !sessions?.getConversation
    || !sessions?.setAccountStatus || !sessions?.setDefaultAccount) {
    throw new TypeError("admin sessions are required");
  }
  if (!logins?.start || !logins?.get || !logins?.cancel) {
    throw new TypeError("admin device login manager is required");
  }
  if (typeof verifyAccount !== "function") throw new TypeError("account verification is required");
  const expectedToken = tokenDigest(token);
  const assets = new Map([
    ["/admin", ["admin.html", "text/html; charset=utf-8"]],
    ["/admin/", ["admin.html", "text/html; charset=utf-8"]],
    ["/admin/admin.css", ["admin.css", "text/css; charset=utf-8"]],
    ["/admin/admin.js", ["admin.js", "text/javascript; charset=utf-8"]],
  ]);

  return async function adminRequestHandler(request, response) {
    try {
      const host = validatedHost(request.headers.host);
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

      return sendJson(response, 404, { ok: false, error: "not found" });
    } catch (error) {
      const status = error instanceof AdminRequestError || error instanceof DeviceLoginError
        ? error.status
        : error instanceof SessionStoreError
          ? 503
          : 500;
      const message = error instanceof AdminRequestError || error instanceof DeviceLoginError
        ? error.message
        : status === 503
          ? "session storage unavailable"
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
  verifyAccount,
} = {}) {
  const config = adminConfiguration(source);
  if (!config) return null;
  const logins = loginManager || createDeviceLoginManager({
    accountEnvironment,
    dataDirectory,
    sessions,
  });
  const server = createServer(createAdminRequestHandler({
    sessions,
    logins,
    token: config.token,
    verifyAccount,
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
  if ((beforeUpdatedAt === null) !== (beforeKey === null)
    || (beforeUpdatedAt !== null && (!Number.isFinite(Date.parse(beforeUpdatedAt))
      || beforeUpdatedAt.length > 64 || !/^[a-f0-9]{64}$/.test(beforeKey)))) {
    throw new AdminRequestError(400, "invalid pagination");
  }
  return { limit, beforeUpdatedAt, beforeKey };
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

function validatedHost(value) {
  try {
    const host = String(value || "");
    if (!host || !LOOPBACK_HOSTS.has(new URL(`http://${host}`).hostname)) throw new Error();
    return host;
  } catch {
    throw new AdminRequestError(421, "loopback host required");
  }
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
  startAdminServer,
};

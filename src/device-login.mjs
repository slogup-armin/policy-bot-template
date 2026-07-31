import { spawn } from "node:child_process";
import { chmod, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { codexEnvironment, verifyCodexLogin, verifyCodexSandbox } from "./codex.mjs";
import { normalizeCodexAccountId } from "./accounts.mjs";

const MAX_BUFFER_CHARS = 1024 * 1024;
const TERMINAL_STATUSES = new Set(["completed", "failed", "cancelled"]);

class DeviceLoginError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "DeviceLoginError";
    this.status = status;
  }
}

function createDeviceLoginManager({
  accountEnvironment,
  dataDirectory,
  sessions,
  codexScript = resolve("node_modules/@openai/codex/bin/codex.js"),
  spawnImpl = spawn,
  verifyLogin = verifyCodexLogin,
  verifySandbox = verifyCodexSandbox,
  loginTimeoutMs = 10 * 60_000,
  killGraceMs = 1_000,
} = {}) {
  if (typeof accountEnvironment !== "function") throw new TypeError("accountEnvironment is required");
  if (!dataDirectory || !sessions?.registerAccount || !sessions?.setAccountStatus) {
    throw new TypeError("device login dependencies are required");
  }
  if (!Number.isInteger(loginTimeoutMs) || loginTimeoutMs < 1
    || !Number.isInteger(killGraceMs) || killGraceMs < 1) {
    throw new TypeError("invalid device login timeout");
  }

  const logins = new Map();
  let active = null;
  let disposed = false;
  let startInFlight = null;

  async function start(accountId) {
    if (disposed) throw new DeviceLoginError(503, "Codex 계정 로그인이 종료되었습니다.");
    const id = normalizeCodexAccountId(accountId);
    if (active && !TERMINAL_STATUSES.has(active.status)) {
      if (active.accountId === id && active.startPromise) return active.startPromise;
      throw new DeviceLoginError(409, "다른 Codex 계정 로그인이 진행 중입니다.");
    }
    if (startInFlight) throw new DeviceLoginError(409, "Codex 계정 로그인을 준비 중입니다.");
    startInFlight = begin(id).finally(() => { startInFlight = null; });
    return startInFlight;
  }

  async function begin(id) {
    const existing = (await sessions.listAccounts()).find(({ id: accountId }) => accountId === id);
    if (existing && (existing.status !== "reauth_required" || existing.isBound)) {
      throw new DeviceLoginError(409, "기존 Codex 계정은 새 ID로 다시 연결해야 합니다.");
    }
    await sessions.registerAccount(id);
    const accountEnv = accountEnvironment(id);
    if (!accountEnv?.CODEX_HOME) throw new TypeError("Codex account HOME is required");
    await mkdir(accountEnv.CODEX_HOME, { recursive: true, mode: 0o700 });
    await chmod(accountEnv.CODEX_HOME, 0o700);
    if (disposed) throw new DeviceLoginError(503, "Codex 계정 로그인이 종료되었습니다.");

    const session = {
      accountEnv,
      accountId: id,
      accountReadAttempts: 0,
      accountReadTimer: null,
      child: null,
      closePromise: null,
      forceKillTimer: null,
      loginId: null,
      rejectStart: null,
      startPromise: null,
      status: "starting",
      stopping: false,
      timeout: null,
      userCode: null,
      verificationUrl: null,
      verificationPromise: null,
    };
    active = session;
    logins.set(id, session);
    session.startPromise = run(session);
    return session.startPromise;
  }

  function get(accountId) {
    const session = logins.get(normalizeCodexAccountId(accountId));
    return session ? publicLogin(session) : null;
  }

  function cancel(accountId) {
    const session = logins.get(normalizeCodexAccountId(accountId));
    if (!session || !["starting", "pending"].includes(session.status)) return false;
    if (session.loginId) send(session, {
      method: "account/login/cancel",
      id: 4,
      params: { loginId: session.loginId },
    });
    session.rejectStart?.(new DeviceLoginError(409, "Codex 계정 로그인이 취소되었습니다."));
    session.rejectStart = null;
    settle(session, "cancelled");
    return true;
  }

  async function dispose() {
    disposed = true;
    const pending = startInFlight ? [startInFlight] : [];
    for (const session of logins.values()) {
      if (!TERMINAL_STATUSES.has(session.status) && !cancel(session.accountId)) {
        settle(session, "cancelled");
      }
      if (session.verificationPromise) pending.push(session.verificationPromise);
      if (session.closePromise) pending.push(session.closePromise);
    }
    await Promise.allSettled(pending);
  }

  function run(session) {
    return new Promise((resolveStart, rejectStart) => {
      let buffer = "";
      let initialized = false;
      let startSettled = false;
      session.rejectStart = rejectStart;

      function reject(message) {
        if (!startSettled) {
          startSettled = true;
          session.rejectStart = null;
          rejectStart(new DeviceLoginError(503, message));
        }
      }

      function fail(message = "Codex 계정 로그인에 실패했습니다.") {
        if (TERMINAL_STATUSES.has(session.status)) return;
        if (session.status === "pending" && session.loginId) send(session, {
          method: "account/login/cancel",
          id: 4,
          params: { loginId: session.loginId },
        });
        settle(session, "failed");
        reject(message);
      }

      async function verifyAccount() {
        if (session.status !== "verifying") return;
        stopChild(session);
        try {
          await verifyLogin({ codexEnv: session.accountEnv });
          if (session.status !== "verifying") return;
          await verifySandbox({ dataDirectory, codexEnv: session.accountEnv });
          if (session.status !== "verifying") return;
          await sessions.setAccountStatus(session.accountId, "ready");
          if (session.status !== "verifying") {
            await sessions.setAccountStatus(session.accountId, "reauth_required");
            return;
          }
          settle(session, "completed");
        } catch {
          fail("Codex 로그인 후 계정 검증에 실패했습니다.");
        }
      }

      function requestAccountRead() {
        if (session.status !== "verifying") return;
        session.accountReadAttempts += 1;
        if (!send(session, {
          method: "account/read",
          id: 3,
          params: { refreshToken: false },
        })) fail();
      }

      function handle(message) {
        if (!message || typeof message !== "object" || Array.isArray(message)) return fail();
        if (message.id === 1 && !initialized) {
          if (message.error || !Object.hasOwn(message, "result")) return fail();
          initialized = true;
          if (!send(session, { method: "initialized", params: {} }) || !send(session, {
            method: "account/login/start",
            id: 2,
            params: { type: "chatgptDeviceCode" },
          })) fail();
          return;
        }
        if (message.id === 2 && session.status === "starting") {
          const result = normalizeLoginStart(message);
          if (!result) return fail();
          Object.assign(session, result, { status: "pending" });
          startSettled = true;
          session.rejectStart = null;
          resolveStart(publicLogin(session));
          return;
        }
        if (message.method === "account/login/completed"
          && message.params?.loginId === session.loginId) {
          if (message.params.success !== true) return fail();
          session.status = "verifying";
          requestAccountRead();
          return;
        }
        if (message.id === 3 && session.status === "verifying") {
          if (message.error) return fail("Codex 로그인 후 계정 확인에 실패했습니다.");
          if (message.result?.account?.type === "chatgpt") {
            session.verificationPromise = verifyAccount();
            return;
          }
          if (message.result?.account == null && message.result?.requiresOpenaiAuth === true) {
            const delayMs = Math.min(2_000, 100 * (2 ** Math.min(session.accountReadAttempts - 1, 5)));
            session.accountReadTimer = setTimeout(requestAccountRead, delayMs);
            session.accountReadTimer.unref?.();
            return;
          }
          fail("Codex 로그인 후 계정 확인에 실패했습니다.");
        }
      }

      function onData(chunk) {
        if (TERMINAL_STATUSES.has(session.status)) return;
        buffer += chunk.toString();
        if (buffer.length > MAX_BUFFER_CHARS) return fail();
        let newline = buffer.indexOf("\n");
        while (newline !== -1) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          if (line) {
            try {
              handle(JSON.parse(line));
            } catch {
              fail();
            }
          }
          newline = buffer.indexOf("\n");
        }
      }

      try {
        session.child = spawnImpl(process.execPath, [
          codexScript,
          "--config", 'cli_auth_credentials_store="file"',
          "app-server",
        ], {
          env: codexEnvironment(session.accountEnv),
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        fail("Codex 로그인 프로세스를 시작하지 못했습니다.");
        return;
      }
      session.closePromise = new Promise((resolveClose) => session.child.once("close", resolveClose));
      session.timeout = setTimeout(
        () => fail("Codex 계정 인증 시간이 만료되었습니다."),
        loginTimeoutMs,
      );
      session.timeout.unref?.();
      session.child.stdout?.on("data", onData);
      session.child.stderr?.resume?.();
      session.child.stdin?.on?.("error", () => fail());
      session.child.on("error", () => fail("Codex 로그인 프로세스를 시작하지 못했습니다."));
      session.child.on("close", () => {
        if (!TERMINAL_STATUSES.has(session.status) && !session.stopping) fail();
      });
      if (!send(session, {
        method: "initialize",
        id: 1,
        params: {
          clientInfo: { name: "policy_bot", title: "Policy Bot", version: "0.1.0" },
        },
      })) fail();
    });
  }

  function settle(session, status) {
    session.rejectStart = null;
    session.status = status;
    session.userCode = null;
    session.verificationUrl = null;
    if (active === session) active = null;
    stopChild(session);
  }

  function stopChild(session) {
    if (session.timeout) clearTimeout(session.timeout);
    if (session.accountReadTimer) clearTimeout(session.accountReadTimer);
    session.timeout = null;
    session.accountReadTimer = null;
    session.stopping = true;
    const child = session.child;
    if (!child || session.forceKillTimer) return;
    try {
      child.stdin?.end();
    } catch {
      // Child may already be closed.
    }
    try {
      child.kill("SIGTERM");
    } catch {
      return;
    }
    session.forceKillTimer ||= setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Child already exited.
      }
    }, killGraceMs);
    session.forceKillTimer.unref?.();
    child.once?.("close", () => {
      if (session.forceKillTimer) clearTimeout(session.forceKillTimer);
      session.forceKillTimer = null;
    });
  }

  return { cancel, dispose, get, start };
}

function send(session, message) {
  try {
    session.child?.stdin?.write(`${JSON.stringify(message)}\n`);
    return true;
  } catch {
    return false;
  }
}

function normalizeLoginStart(message) {
  if (message.error || message.result?.type !== "chatgptDeviceCode") return null;
  const loginId = boundedText(message.result.loginId, 256);
  const userCode = boundedText(message.result.userCode, 128);
  let verificationUrl;
  try {
    const url = new URL(message.result.verificationUrl);
    if (url.protocol !== "https:") return null;
    verificationUrl = url.href;
  } catch {
    return null;
  }
  return loginId && userCode ? { loginId, userCode, verificationUrl } : null;
}

function boundedText(value, maxLength) {
  const text = typeof value === "string" ? value.trim() : "";
  return text && text.length <= maxLength && !text.includes("\0") ? text : null;
}

function publicLogin(session) {
  return {
    accountId: session.accountId,
    status: session.status,
    verificationUrl: session.verificationUrl,
    userCode: session.userCode,
    pollAfterMs: 1_000,
  };
}

export { DeviceLoginError, createDeviceLoginManager };

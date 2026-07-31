import { homedir } from "node:os";
import { join, resolve } from "node:path";

const ACCOUNT_HOMES_DIRECTORY = "policy-bot-account-homes";
const ACCOUNT_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function normalizeCodexAccountId(value) {
  const accountId = String(value || "").trim();
  if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new TypeError("invalid Codex account ID");
  return accountId;
}

function configuredCodexAccountId(source = process.env) {
  return normalizeCodexAccountId(source.POLICY_BOT_CODEX_ACCOUNT_ID || "default");
}

function codexAccountEnvironment(source, accountId) {
  const normalizedId = normalizeCodexAccountId(accountId);
  const baseHome = resolve(source?.CODEX_HOME || join(source?.HOME || homedir(), ".codex"));
  const accountHome = normalizedId === "default"
    ? baseHome
    : join(baseHome, ACCOUNT_HOMES_DIRECTORY, normalizedId);
  return {
    ...source,
    HOME: accountHome,
    CODEX_HOME: accountHome,
    CODEX_SQLITE_HOME: accountHome,
  };
}

export { codexAccountEnvironment, configuredCodexAccountId, normalizeCodexAccountId };

import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { chmod, mkdir, open, rename, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { normalizeCodexAccountId } from "./accounts.mjs";
import {
  CODEX_MODEL_OPTIONS,
  DEFAULT_CODEX_MODEL,
  DEFAULT_CODEX_REASONING_EFFORT,
  DEFAULT_HELP_MESSAGE,
  MAX_PROMPT_TEXT_BYTES,
  normalizeCodexReasoningEffort,
} from "./prompt-settings.mjs";
import { normalizeRepository } from "./repositories.mjs";

const SETTINGS_VERSION = 1;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const SCOPE_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
const SOURCE_ROLES = new Set(["policy", "backend", "frontend"]);
const EMPTY_SETTINGS = Object.freeze({
  version: SETTINGS_VERSION,
  network: Object.freeze({ gitToken: "", publicDomain: "", tunnelToken: "" }),
  promptSettings: Object.freeze({
    helpText: DEFAULT_HELP_MESSAGE,
    globalInstructions: "",
    model: DEFAULT_CODEX_MODEL,
    reasoningEffort: DEFAULT_CODEX_REASONING_EFFORT,
  }),
  projects: Object.freeze([]),
});

class SettingsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SettingsError";
    this.code = code;
  }
}

function createSettingsStore({ filePath }) {
  if (!filePath) throw new TypeError("settings file path is required");
  let writes = Promise.resolve();
  let restartRequired = false;

  async function initialize(initialSettings = EMPTY_SETTINGS) {
    return serialize(async () => {
      await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
      try {
        const settings = await readSettings(filePath);
        await chmod(filePath, 0o600);
        restartRequired = false;
        return publicSettings(settings, restartRequired);
      } catch (error) {
        if (error?.code !== "ENOENT") throw storeFailure(error);
        const initial = normalizeSettings(typeof initialSettings === "function"
          ? await initialSettings()
          : initialSettings);
        await writeSettings(filePath, initial);
        restartRequired = false;
        return publicSettings(initial, restartRequired);
      }
    });
  }

  async function get({ secrets = false } = {}) {
    await writes;
    try {
      const settings = await readSettings(filePath);
      return structuredClone(secrets ? settings : publicSettings(settings, restartRequired));
    } catch (error) {
      throw storeFailure(error);
    }
  }

  async function updateNetwork(patch) {
    return serialize(async () => {
      const current = await existingSettings(filePath);
      const network = mergeNetwork(current.network, patch);
      const next = normalizeSettings({ ...current, network });
      await writeSettings(filePath, next);
      return publicSettings(next).network;
    });
  }

  async function updatePromptSettings(patch) {
    return serialize(async () => {
      const current = await existingSettings(filePath);
      const promptSettings = mergePromptSettings(current.promptSettings, patch);
      const next = normalizeSettings({ ...current, promptSettings });
      await writeSettings(filePath, next);
      return structuredClone(next.promptSettings);
    });
  }

  async function createProject(input) {
    return serialize(async () => {
      const current = await existingSettings(filePath);
      const project = normalizeProject(input);
      if (current.projects.some(({ id }) => id === project.id)) {
        throw new SettingsError("CONFLICT", "project ID already exists");
      }
      const next = normalizeSettings({
        ...current,
        projects: [...current.projects, project],
      });
      await writeSettings(filePath, next);
      restartRequired = true;
      return publicProject(project, current.network, restartRequired);
    });
  }

  async function updateProject(id, patch) {
    return serialize(async () => {
      const current = await existingSettings(filePath);
      const index = current.projects.findIndex((project) => project.id === id);
      if (index < 0) throw new SettingsError("NOT_FOUND", "project not found");
      const currentProject = current.projects[index];
      const project = normalizeProject(mergeProject(currentProject, patch));
      if (project.id !== id) throw new SettingsError("INVALID", "project ID cannot be changed");
      const projects = [...current.projects];
      projects[index] = project;
      const next = normalizeSettings({ ...current, projects });
      await writeSettings(filePath, next);
      if (projectNeedsRestart(currentProject, project)) restartRequired = true;
      return publicProject(project, current.network, restartRequired);
    });
  }

  async function deleteProject(id) {
    return serialize(async () => {
      const current = await existingSettings(filePath);
      const projects = current.projects.filter((project) => project.id !== id);
      if (projects.length === current.projects.length) {
        throw new SettingsError("NOT_FOUND", "project not found");
      }
      const next = normalizeSettings({ ...current, projects });
      await writeSettings(filePath, next);
      restartRequired = true;
    });
  }

  function serialize(operation) {
    const result = writes.then(operation);
    writes = result.catch(() => {});
    return result;
  }

  return {
    createProject,
    deleteProject,
    get,
    initialize,
    updateNetwork,
    updateProject,
    updatePromptSettings,
  };
}

function normalizeSettings(value) {
  if (!isObject(value) || value.version !== SETTINGS_VERSION || !isObject(value.network)
    || !Array.isArray(value.projects)) {
    throw new SettingsError("INVALID", "settings must have version 1, network, and projects");
  }
  const network = normalizeNetwork(value.network);
  const promptSettings = normalizePromptSettings(value.promptSettings);
  const projects = value.projects.map((project) => normalizeProject(project));
  const ids = new Set();
  const appIds = new Set();
  const messagingPaths = new Set();
  const scopes = new Set();
  for (const project of projects) {
    if (ids.has(project.id)) throw new SettingsError("INVALID", "project names must be unique");
    ids.add(project.id);
    if (messagingPaths.has(project.messagingPath)) {
      throw new SettingsError("INVALID", "project messaging paths must be unique");
    }
    messagingPaths.add(project.messagingPath);
    const scope = JSON.stringify([project.scope.service, project.scope.env]);
    if (project.enabled && scopes.has(scope)) {
      throw new SettingsError("INVALID", "enabled project scopes must be unique");
    }
    if (project.enabled) scopes.add(scope);
    if (project.teams.appId) {
      const appId = project.teams.appId.toLowerCase();
      if (appIds.has(appId)) throw new SettingsError("INVALID", "Teams app IDs must be unique");
      appIds.add(appId);
    }
  }
  return { version: SETTINGS_VERSION, network, promptSettings, projects };
}

function normalizeNetwork(value) {
  if (!isObject(value)) throw new SettingsError("INVALID", "network settings are invalid");
  const configuredDomain = value.publicDomain === undefined
    ? value.ngrokDomain
    : value.publicDomain;
  const configuredToken = value.tunnelToken === undefined
    ? value.ngrokAuthtoken
    : value.tunnelToken;
  return {
    gitToken: secret(value.gitToken, "Git token"),
    publicDomain: domain(configuredDomain),
    tunnelToken: secret(configuredToken, "TUNNEL_TOKEN"),
  };
}

function normalizePromptSettings(value) {
  if (value === undefined) {
    return {
      helpText: DEFAULT_HELP_MESSAGE,
      globalInstructions: "",
      model: DEFAULT_CODEX_MODEL,
      reasoningEffort: DEFAULT_CODEX_REASONING_EFFORT,
    };
  }
  if (!isObject(value)) throw new SettingsError("INVALID", "prompt settings are invalid");
  const model = value.model === undefined ? DEFAULT_CODEX_MODEL : String(value.model || "").trim();
  if (!CODEX_MODEL_OPTIONS.includes(model)) {
    throw new SettingsError("INVALID", "Codex model is invalid");
  }
  const reasoningEffort = normalizeCodexReasoningEffort(
    value.reasoningEffort,
    model,
  );
  return {
    helpText: value.helpText === undefined
      ? DEFAULT_HELP_MESSAGE
      : requiredText(value.helpText, "help text", MAX_PROMPT_TEXT_BYTES),
    globalInstructions: optionalText(
      value.globalInstructions,
      "global AI instructions",
      MAX_PROMPT_TEXT_BYTES,
    ),
    model,
    reasoningEffort,
  };
}

function normalizeProject(value) {
  if (!isObject(value)) throw new SettingsError("INVALID", "project is invalid");
  const id = String(value.id || "").trim();
  if (!PROJECT_ID.test(id)) {
    throw new SettingsError(
      "INVALID",
      "project name must use lowercase letters, numbers, and hyphens",
    );
  }
  // 기존 display name은 읽을 때 URL-safe project name으로 자동 통합한다.
  const name = id;
  if (typeof value.enabled !== "boolean") {
    throw new SettingsError("INVALID", "project enabled must be boolean");
  }
  const teams = normalizeTeams(value.teams);
  const codexAccountId = value.codexAccountId === undefined
    ? "default"
    : optionalAccountId(value.codexAccountId);
  const scope = normalizeScope(value.scope, id);
  const messagingPath = normalizeMessagingPath(value.messagingPath, id);
  const sources = normalizeSources(value.sources);
  const readingGuide = normalizeReadingGuide(value.readingGuide, sources);
  const helpAppendix = optionalText(value.helpAppendix, "project help appendix", MAX_PROMPT_TEXT_BYTES);
  if (value.enabled) {
    if (!codexAccountId) {
      throw new SettingsError("INVALID", "enabled project requires a Codex account");
    }
    if (!teams.appId || !teams.password || !teams.tenantId) {
      throw new SettingsError("INVALID", "enabled project requires Teams credentials");
    }
    if (!sources.some(({ name: sourceName, role }) => sourceName === "policy" && role === "policy")
      || sources.length < 2) {
      throw new SettingsError("INVALID", "enabled project requires policy and code sources");
    }
  }
  return {
    id,
    name,
    enabled: value.enabled,
    codexAccountId,
    scope,
    messagingPath,
    teams,
    sources,
    readingGuide,
    helpAppendix,
  };
}

function optionalAccountId(value) {
  if (value === undefined || value === null || String(value).trim() === "") return "";
  try {
    return normalizeCodexAccountId(value);
  } catch {
    throw new SettingsError("INVALID", "Codex account ID is invalid");
  }
}

function normalizeMessagingPath(value, projectId) {
  const path = value === undefined ? `/api/messages/${projectId}` : String(value || "").trim();
  if (path !== "/api/messages" && path !== `/api/messages/${projectId}`) {
    throw new SettingsError("INVALID", "project messaging path is invalid");
  }
  return path;
}

function normalizeScope(value, projectId) {
  const scope = value === undefined ? { service: projectId, env: "default" } : value;
  if (!isObject(scope)) throw new SettingsError("INVALID", "project scope is invalid");
  const service = String(scope.service || "").trim();
  const env = String(scope.env || "").trim();
  if (!SCOPE_ID.test(service) || !SCOPE_ID.test(env)) {
    throw new SettingsError("INVALID", "project scope must contain lowercase identifiers");
  }
  return { service, env };
}

function normalizeTeams(value) {
  if (!isObject(value)) throw new SettingsError("INVALID", "Teams settings are invalid");
  return {
    appId: optionalUuid(value.appId, "TEAMS_APP_ID"),
    password: secret(value.password, "TEAMS_PASSWORD"),
    tenantId: optionalUuid(value.tenantId, "TEAMS_TENANT_ID"),
    allowedUserIds: idList(value.allowedUserIds || [], "Teams users"),
    allowedTeamIds: idList(value.allowedTeamIds || [], "Teams teams"),
  };
}

function normalizeSources(value) {
  if (!Array.isArray(value)) throw new SettingsError("INVALID", "project sources are invalid");
  const names = new Set();
  return value.map((source, index) => {
    if (!isObject(source) || !SOURCE_ROLES.has(source.role)) {
      throw new SettingsError("INVALID", `sources[${index}] is invalid`);
    }
    let repository;
    try {
      repository = normalizeRepository(source, `sources[${index}]`);
    } catch (error) {
      throw new SettingsError("INVALID", error.message);
    }
    if (names.has(repository.name)) {
      throw new SettingsError("INVALID", "source names must be unique");
    }
    if (repository.name === "policy" && source.role !== "policy") {
      throw new SettingsError("INVALID", "the policy source must have the policy role");
    }
    names.add(repository.name);
    return { ...repository, role: source.role };
  });
}

function normalizeReadingGuide(value, sources) {
  if (!isObject(value) || !Array.isArray(value.entries)) {
    throw new SettingsError("INVALID", "reading guide is invalid");
  }
  const sourceNames = new Set(sources.map(({ name }) => name));
  return {
    instructions: optionalText(value.instructions, "reading instructions", 8 * 1024),
    entries: value.entries.map((entry, index) => {
      if (!isObject(entry) || !sourceNames.has(entry.source)) {
        throw new SettingsError("INVALID", `readingGuide.entries[${index}] source is invalid`);
      }
      return {
        source: entry.source,
        path: sourcePath(entry.path, `readingGuide.entries[${index}].path`),
        readWhen: optionalText(entry.readWhen, "readWhen", 500),
        note: optionalText(entry.note, "note", 1_000),
      };
    }),
  };
}

function settingsProjects(value) {
  const normalized = normalizeSettings(value);
  return normalized.projects
    .filter(({ enabled }) => enabled)
    .map((project) => {
      const policy = project.sources.find(({ name }) => name === "policy");
      return {
        codexAccountId: project.codexAccountId,
        service: project.scope.service,
        env: project.scope.env,
        policy: { url: policy.url, branch: policy.branch },
        repositories: project.sources
          .filter(({ name }) => name !== "policy")
          .map(({ name, url, branch }) => ({ name, url, branch })),
        context: {
          sources: project.sources.map(({ name, role }) => ({ name, role })),
          readingGuide: project.readingGuide,
        },
        promptSettings: {
          helpText: normalized.promptSettings.helpText,
          globalInstructions: normalized.promptSettings.globalInstructions,
          model: normalized.promptSettings.model,
          reasoningEffort: normalized.promptSettings.reasoningEffort,
          projectHelpAppendix: project.helpAppendix,
        },
      };
    });
}

function settingsFromLegacyProjects(projects, source = {}) {
  if (!Array.isArray(projects)) throw new TypeError("legacy projects are required");
  const appId = firstValue(source.TEAMS_APP_ID, source.CLIENT_ID);
  const password = firstValue(source.TEAMS_PASSWORD, source.CLIENT_SECRET);
  const tenantId = firstValue(source.TEAMS_TENANT_ID, source.TENANT_ID);
  const allowedUserIds = commaSeparatedValues(source.TEAMS_ALLOWED_USERS);
  const allowedTeamIds = commaSeparatedValues(source.TEAMS_ALLOWED_TEAMS);
  const legacyCredentials = [appId, password, tenantId].some(Boolean);
  if (!projects.length && legacyCredentials) {
    throw new SettingsError("INVALID", "legacy Teams credentials require a project configuration");
  }
  const targetService = firstValue(source.TEAMS_SERVICE);
  const targetEnv = firstValue(source.TEAMS_ENV);
  if (projects.length > 1 && legacyCredentials && (!targetService || !targetEnv)) {
    throw new SettingsError("INVALID", "legacy TEAMS_SERVICE and TEAMS_ENV are required");
  }
  const target = projects.length === 1 && (!targetService || !targetEnv)
    ? projects[0]
    : projects.find(({ service, env }) => service === targetService && env === targetEnv);
  if (legacyCredentials && !target) {
    throw new SettingsError("INVALID", "legacy Teams project was not found");
  }
  const usedIds = new Set();
  const migrated = projects.map((project) => {
    const id = legacyProjectId(project.service, project.env, usedIds);
    const selected = project === target;
    const teams = {
      appId: selected ? appId : "",
      password: selected ? password : "",
      tenantId: selected ? tenantId : "",
      allowedUserIds: selected ? allowedUserIds : [],
      allowedTeamIds: selected ? allowedTeamIds : [],
    };
    const sources = [
      { name: "policy", role: "policy", ...project.policy },
      ...project.repositories.map((repository) => ({
        ...repository,
        role: sourceRole(repository.name),
      })),
    ];
    return {
      id,
      name: id,
      enabled: selected && Boolean(appId && password && tenantId),
      codexAccountId: firstValue(source.POLICY_BOT_CODEX_ACCOUNT_ID) || "default",
      scope: { service: project.service, env: project.env },
      messagingPath: selected ? "/api/messages" : `/api/messages/${id}`,
      teams,
      sources,
      readingGuide: {
        instructions: "정책을 먼저 확인하고 코드와 다르면 차이를 명시한다.",
        entries: sources.map(({ name, role }) => ({
          source: name,
          path: ".",
          readWhen: role === "policy" ? "항상" : "관련 구현 질문",
          note: role === "policy" ? "승인 정책" : "구현 근거",
        })),
      },
    };
  });
  return normalizeSettings({
    version: SETTINGS_VERSION,
    network: {
      gitToken: firstValue(source.POLICY_BOT_GIT_TOKEN),
      publicDomain: firstValue(source.PUBLIC_DOMAIN, source.NGROK_DOMAIN),
      tunnelToken: firstValue(source.TUNNEL_TOKEN, source.NGROK_AUTHTOKEN),
    },
    projects: migrated,
  });
}

function legacyProjectId(service, env, usedIds) {
  const raw = `${service}-${env}`;
  let id = raw.replace(/[._]+/g, "-").replace(/-+/g, "-").slice(0, 63);
  if (!PROJECT_ID.test(id) || usedIds.has(id)) {
    const suffix = createHash("sha256").update(JSON.stringify([service, env])).digest("hex").slice(0, 8);
    id = `${id.replace(/-+$/, "").slice(0, 54)}-${suffix}`;
  }
  if (!PROJECT_ID.test(id) || usedIds.has(id)) {
    throw new SettingsError("INVALID", "legacy project IDs could not be migrated");
  }
  usedIds.add(id);
  return id;
}

function sourceRole(name) {
  if (/(?:front|web|ui)/i.test(name)) return "frontend";
  if (/policy/i.test(name)) return "policy";
  return "backend";
}

function firstValue(...values) {
  return values.map((value) => String(value || "").trim()).find(Boolean) || "";
}

function commaSeparatedValues(value) {
  return String(value || "").split(",").map((item) => item.trim()).filter(Boolean);
}

function mergeNetwork(current, patch) {
  if (!isObject(patch)) throw new SettingsError("INVALID", "network patch is invalid");
  const preserveSecret = (value, saved) => value === "" || value === undefined
    ? saved
    : value === null ? "" : value;
  return {
    gitToken: preserveSecret(patch.gitToken, current.gitToken),
    publicDomain: patch.publicDomain === undefined
      ? patch.ngrokDomain === undefined ? current.publicDomain : patch.ngrokDomain
      : patch.publicDomain,
    tunnelToken: preserveSecret(
      patch.tunnelToken === undefined ? patch.ngrokAuthtoken : patch.tunnelToken,
      current.tunnelToken,
    ),
  };
}

function mergePromptSettings(current, patch) {
  if (!isObject(patch)) throw new SettingsError("INVALID", "prompt settings patch is invalid");
  return { ...current, ...patch };
}

function mergeProject(current, patch) {
  if (!isObject(patch)) throw new SettingsError("INVALID", "project patch is invalid");
  const teamsPatch = patch.teams === undefined ? {} : patch.teams;
  if (!isObject(teamsPatch)) throw new SettingsError("INVALID", "Teams patch is invalid");
  const password = teamsPatch.password === "" || teamsPatch.password === undefined
    ? current.teams.password
    : teamsPatch.password === null ? "" : teamsPatch.password;
  const readingGuidePatch = patch.readingGuide;
  if (readingGuidePatch !== undefined && !isObject(readingGuidePatch)) {
    throw new SettingsError("INVALID", "reading guide patch is invalid");
  }
  return {
    ...current,
    ...patch,
    teams: { ...current.teams, ...teamsPatch, password },
    sources: patch.sources === undefined ? current.sources : patch.sources,
    readingGuide: readingGuidePatch === undefined
      ? current.readingGuide
      : { ...current.readingGuide, ...readingGuidePatch },
  };
}

function projectNeedsRestart(left, right) {
  const runtimeProject = (project) => ({
    enabled: project.enabled,
    messagingPath: project.messagingPath,
    teams: {
      appId: project.teams.appId,
      password: project.teams.password,
      tenantId: project.teams.tenantId,
    },
  });
  return JSON.stringify(runtimeProject(left)) !== JSON.stringify(runtimeProject(right));
}

function publicSettings(settings, restartRequired = false) {
  return {
    version: settings.version,
    network: {
      gitTokenConfigured: Boolean(settings.network.gitToken),
      publicDomain: settings.network.publicDomain,
      tunnelTokenConfigured: Boolean(settings.network.tunnelToken),
    },
    promptSettings: settings.promptSettings,
    projects: settings.projects.map((project) => (
      publicProject(project, settings.network, restartRequired)
    )),
    restartRequired,
  };
}

function publicProject(project, network, restartRequired = false) {
  const { password, ...teams } = project.teams;
  const host = network.publicDomain;
  return {
    ...project,
    teams: { ...teams, passwordConfigured: Boolean(password) },
    messagingEndpoint: host ? `https://${host}${project.messagingPath}` : null,
    restartRequired,
  };
}

async function existingSettings(filePath) {
  try {
    return await readSettings(filePath);
  } catch (error) {
    throw storeFailure(error);
  }
}

async function readSettings(filePath) {
  const handle = await open(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) throw new SettingsError("STORAGE", "settings file is invalid");
    return normalizeSettings(JSON.parse(await handle.readFile("utf8")));
  } finally {
    await handle.close();
  }
}

async function writeSettings(filePath, value) {
  const temporaryPath = `${filePath}.${randomUUID()}.tmp`;
  let handle;
  try {
    handle = await open(temporaryPath, "wx", 0o600);
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`, "utf8");
    await handle.sync();
    await handle.close();
    handle = null;
    await rename(temporaryPath, filePath);
    await chmod(filePath, 0o600);
  } catch (error) {
    await handle?.close().catch(() => {});
    await rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

function domain(value) {
  const input = String(value || "").trim().toLowerCase();
  const normalized = input.replace(/^https:\/\//, "");
  if (!normalized) return "";
  try {
    const url = new URL(`https://${normalized}`);
    if (url.host !== normalized || url.hostname !== normalized || url.pathname !== "/"
      || url.username || url.password || !url.hostname.includes(".")) throw new Error();
  } catch {
    throw new SettingsError("INVALID", "PUBLIC_DOMAIN must be a hostname with optional https scheme");
  }
  return normalized;
}

function optionalUuid(value, label) {
  const normalized = String(value || "").trim();
  if (!normalized) return "";
  if (!UUID.test(normalized)) throw new SettingsError("INVALID", `${label} must be a UUID`);
  return normalized.toLowerCase();
}

function secret(value, label) {
  const normalized = String(value || "").trim();
  if (!normalized) return "";
  if (Buffer.byteLength(normalized, "utf8") > 4 * 1024 || /\s/.test(normalized)) {
    throw new SettingsError("INVALID", `${label} is invalid`);
  }
  return normalized;
}

function idList(value, label) {
  if (!Array.isArray(value)) throw new SettingsError("INVALID", `${label} list is invalid`);
  const ids = value.map((item) => requiredText(item, label, 256));
  if (new Set(ids).size !== ids.length) throw new SettingsError("INVALID", `${label} must be unique`);
  return ids;
}

function sourcePath(value, label) {
  const path = String(value || "").trim();
  const parts = path.split("/");
  if (!path || path.length > 1_024 || path.startsWith("/") || path.includes("\\")
    || path.includes("//") || /[\u0000-\u001f\u007f]/.test(path)
    || parts.some((part) => !part || part === ".." || part === ".git")
    || (path !== "." && parts.includes("."))) {
    throw new SettingsError("INVALID", `${label} must be a safe repository-relative path`);
  }
  return path;
}

function requiredText(value, label, maxLength) {
  const normalized = optionalText(value, label, maxLength);
  if (!normalized) throw new SettingsError("INVALID", `${label} is required`);
  return normalized;
}

function optionalText(value, label, maxLength) {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") throw new SettingsError("INVALID", `${label} is invalid`);
  const normalized = value.trim();
  if (Buffer.byteLength(normalized, "utf8") > maxLength || normalized.includes("\0")) {
    throw new SettingsError("INVALID", `${label} is invalid`);
  }
  return normalized;
}

function storeFailure(error) {
  if (error instanceof SettingsError) return error;
  return new SettingsError("STORAGE", "settings storage unavailable");
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export {
  SETTINGS_VERSION,
  SettingsError,
  createSettingsStore,
  normalizeSettings,
  settingsFromLegacyProjects,
  settingsProjects,
};

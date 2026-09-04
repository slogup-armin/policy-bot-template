import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import {
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const IDENTIFIER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_INSPECTION_ENTRIES = 10_000;
const GIT_ASKPASS = fileURLToPath(new URL("../bin/policy-bot-git-askpass", import.meta.url));

class ProjectNotFoundError extends Error {
  constructor() {
    super("project not found");
    this.name = "ProjectNotFoundError";
  }
}

class RepositorySyncError extends Error {
  constructor(code = "REPOSITORY_SYNC_FAILED") {
    super("repository synchronization failed");
    this.name = "RepositorySyncError";
    this.code = code;
  }
}

async function loadProjects(filePath) {
  if (!filePath) throw new TypeError("PROJECTS_FILE is required");
  let value;
  try {
    value = JSON.parse(await readFile(filePath, "utf8"));
  } catch {
    throw new TypeError("project configuration could not be read");
  }
  return normalizeProjects(value);
}

function createRepositoryManager({
  dataDirectory,
  gitToken = "",
  projects,
  runGitCommand = runGit,
}) {
  if (!dataDirectory) throw new TypeError("dataDirectory is required");
  const normalizedProjects = Array.isArray(projects) && projects.length === 0
    ? []
    : normalizeProjects({ version: 1, projects });
  let projectMap = new Map(
    normalizedProjects.map((project) => [projectKey(project), project]),
  );
  let currentGitToken = String(gitToken || "");

  async function sync(input, { signal } = {}) {
    const scope = normalizeScope(input);
    const project = projectMap.get(projectKey(scope));
    if (!project) throw new ProjectNotFoundError();
    const runGitWithSignal = (args, cwd, options = {}) => {
      signal?.throwIfAborted();
      return runGitCommand(args, cwd, {
        ...options,
        ...(gitNetworkCommand(args) && currentGitToken ? { gitToken: currentGitToken } : {}),
        signal,
      });
    };

    try {
      return await syncProject({
        dataDirectory,
        project,
        runGitCommand: runGitWithSignal,
      });
    } catch (error) {
      throw new RepositorySyncError(safeFailureCode(error));
    }
  }

  async function update({ gitToken: nextGitToken = "", projects: nextProjects } = {}) {
    if (!Array.isArray(nextProjects)) throw new TypeError("projects are required");
    const normalized = nextProjects.length === 0
      ? []
      : normalizeProjects({ version: 1, projects: nextProjects });
    projectMap = new Map(normalized.map((project) => [projectKey(project), project]));
    currentGitToken = String(nextGitToken || "");
  }

  return { sync, update };
}

async function inspectRepository({
  dataDirectory,
  gitToken = "",
  url,
  branch,
  runGitCommand = runGit,
} = {}) {
  if (!dataDirectory) throw new TypeError("dataDirectory is required");
  let repository;
  try {
    repository = normalizeRepository({ name: "inspection", url, branch }, "source");
  } catch {
    throw new RepositorySyncError("REPOSITORY_CONFIG_INVALID");
  }

  const parent = join(resolve(dataDirectory), "repository-inspections");
  const temporaryPath = join(parent, randomUUID());
  try {
    await mkdir(parent, { recursive: true, mode: 0o700 });
    await runGitCommand(
      [
        "clone",
        "--depth", "1",
        "--filter=blob:none",
        "--no-checkout",
        "--single-branch",
        "--branch", repository.branch,
        "--no-tags",
        repository.url,
        temporaryPath,
      ],
      parent,
      { ...(gitToken ? { gitToken } : {}), timeoutMs: 300_000 },
    );
    const [commit, tree] = await Promise.all([
      revision("HEAD", temporaryPath, runGitCommand),
      runGitCommand(
        ["ls-tree", "-r", "-z", "--full-tree", "HEAD"],
        temporaryPath,
        { maxBufferBytes: 8 * 1024 * 1024 },
      ),
    ]);
    return { commit, ...inspectionEntries(tree) };
  } catch (error) {
    throw error instanceof RepositorySyncError
      ? error
      : new RepositorySyncError(safeFailureCode(error));
  } finally {
    await rm(temporaryPath, { recursive: true, force: true }).catch(() => {});
  }
}

function inspectionEntries(tree) {
  const entries = new Map([[".", { path: ".", type: "directory" }]]);
  let truncated = false;
  for (const record of tree.split("\0")) {
    const match = record.match(/^(100644|100755) blob [a-f0-9]+\t([\s\S]+)$/);
    if (!match) continue;
    const path = match[2];
    try {
      contextPath(path, "repository path");
    } catch {
      continue;
    }
    const parts = path.split("/");
    const additions = [];
    for (let index = 1; index < parts.length; index += 1) {
      const directory = parts.slice(0, index).join("/");
      if (!entries.has(directory)) additions.push({ path: directory, type: "directory" });
    }
    if (!entries.has(path)) additions.push({ path, type: "file" });
    if (entries.size + additions.length > MAX_INSPECTION_ENTRIES) {
      truncated = true;
      break;
    }
    for (const entry of additions) entries.set(entry.path, entry);
  }
  return {
    entries: [...entries.values()].sort((left, right) => (
      left.path === "." ? -1 : right.path === "." ? 1 : left.path.localeCompare(right.path)
    )),
    truncated,
  };
}

async function syncProject({ dataDirectory, project, runGitCommand }) {
  const workingDirectory = join(
    resolve(dataDirectory),
    "scopes",
    scopeId(project.service, project.env, project),
  );
  const definitions = [
    {
      ...project.policy,
      name: "policy",
      path: join(workingDirectory, "policy"),
    },
    ...project.repositories.map((repository) => ({
      ...repository,
      path: join(workingDirectory, "repositories", repository.name),
    })),
  ];
  await assertWorkspaceLayout(
    workingDirectory,
    project.repositories.map(({ name }) => name),
  );
  const results = [];
  for (const definition of definitions) {
    results.push(await syncRepository(definition, runGitCommand));
  }
  await assertWorkspaceLayout(
    workingDirectory,
    project.repositories.map(({ name }) => name),
  );
  const guide = project.context ? projectGuide(project.context) : null;
  if (guide) await assertGuidePaths(workingDirectory, guide.entries);

  return {
    workingDirectory,
    guide,
    basis: {
      policy: results[0].commit,
      repositories: Object.fromEntries(
        results.slice(1)
          .map(({ name, commit }) => [name, commit])
          .sort(([left], [right]) => left.localeCompare(right)),
      ),
      ...(project.context ? { context: contextHash(project.context) } : {}),
    },
  };
}

function projectGuide(context) {
  const roles = new Map(context.sources.map(({ name, role }) => [name, role]));
  return {
    instructions: context.readingGuide.instructions,
    entries: context.readingGuide.entries.map((entry) => {
      const prefix = entry.source === "policy"
        ? "policy"
        : `repositories/${entry.source}`;
      return {
        ...entry,
        role: roles.get(entry.source),
        workspacePath: entry.path === "." ? prefix : `${prefix}/${entry.path}`,
      };
    }),
  };
}

async function assertGuidePaths(workingDirectory, entries) {
  const roots = new Map();
  for (const entry of entries) {
    try {
      const sourceRoot = entry.source === "policy"
        ? join(workingDirectory, "policy")
        : join(workingDirectory, "repositories", entry.source);
      const root = roots.get(entry.source) || await realpath(sourceRoot);
      roots.set(entry.source, root);
      const target = entry.path === "."
        ? sourceRoot
        : join(sourceRoot, ...entry.path.split("/"));
      const stats = await lstat(target);
      const resolved = await realpath(target);
      if (!stats.isSymbolicLink() && (resolved === root || resolved.startsWith(`${root}${sep}`))) {
        continue;
      }
    } catch {
      // 아래의 안전한 오류 분류로 통일한다.
    }
    throw repositoryFailure("READING_PATH_INVALID");
  }
}

function contextHash(context) {
  return createHash("sha256").update(JSON.stringify(context)).digest("hex");
}

async function syncRepository(definition, runGitCommand) {
  if (!(await optionalStats(definition.path))) {
    await cloneRepository(definition, runGitCommand);
  }

  await assertRepositoryIdentity(definition, runGitCommand);
  await assertRepositoryClean(definition.path, runGitCommand);
  const previousCommit = await revision("HEAD", definition.path, runGitCommand);
  const remoteRef = `refs/remotes/origin/${definition.branch}`;
  await runGitCommand(
    [
      "fetch",
      "origin",
      `+refs/heads/${definition.branch}:${remoteRef}`,
    ],
    definition.path,
    { timeoutMs: 120_000 },
  );
  const remoteCommit = await revision(remoteRef, definition.path, runGitCommand);

  if (
    previousCommit !== remoteCommit &&
    !(await isAncestor(previousCommit, remoteCommit, definition.path, runGitCommand))
  ) {
    throw repositoryFailure("REPOSITORY_NON_FAST_FORWARD");
  }
  if (previousCommit !== remoteCommit) {
    await runGitCommand(
      ["merge", "--ff-only", remoteRef],
      definition.path,
    );
  }

  const currentCommit = await revision("HEAD", definition.path, runGitCommand);
  if (currentCommit !== remoteCommit) {
    throw repositoryFailure("REPOSITORY_HEAD_MISMATCH");
  }
  await assertRepositoryIdentity(definition, runGitCommand);
  await assertRepositoryClean(definition.path, runGitCommand);
  return { name: definition.name, commit: currentCommit };
}

async function cloneRepository(definition, runGitCommand) {
  const parent = dirname(definition.path);
  const temporaryPath = `${definition.path}.clone-${randomUUID()}`;
  await mkdir(parent, { recursive: true, mode: 0o700 });
  try {
    await runGitCommand(
      [
        "clone",
        "--origin",
        "origin",
        "--branch",
        definition.branch,
        "--single-branch",
        definition.url,
        temporaryPath,
      ],
      parent,
      { timeoutMs: 300_000 },
    );
    const temporaryDefinition = { ...definition, path: temporaryPath };
    await assertRepositoryIdentity(temporaryDefinition, runGitCommand);
    await assertRepositoryClean(temporaryPath, runGitCommand);
    await rename(temporaryPath, definition.path);
  } catch (error) {
    await rm(temporaryPath, { recursive: true, force: true });
    throw error;
  }
}

async function assertRepositoryIdentity(definition, runGitCommand) {
  const pathStats = await lstat(definition.path);
  if (!pathStats.isDirectory() || pathStats.isSymbolicLink()) {
    throw repositoryFailure("REPOSITORY_PATH_INVALID");
  }
  const inside = await runGitCommand(
    ["rev-parse", "--is-inside-work-tree"],
    definition.path,
  );
  if (inside.trim() !== "true") throw repositoryFailure("REPOSITORY_PATH_INVALID");

  const topLevel = (
    await runGitCommand(["rev-parse", "--show-toplevel"], definition.path)
  ).trim();
  const [configuredRoot, repositoryRoot] = await Promise.all([
    realpath(definition.path),
    realpath(topLevel),
  ]);
  if (configuredRoot !== repositoryRoot) {
    throw repositoryFailure("REPOSITORY_PATH_INVALID");
  }

  const gitDirectory = join(definition.path, ".git");
  const gitStats = await lstat(gitDirectory);
  if (!gitStats.isDirectory() || gitStats.isSymbolicLink()) {
    throw repositoryFailure("REPOSITORY_COMMON_DIR_INVALID");
  }
  const commonDirectory = (
    await runGitCommand(["rev-parse", "--git-common-dir"], definition.path)
  ).trim();
  const [configuredGitDirectory, repositoryCommonDirectory] = await Promise.all([
    realpath(gitDirectory),
    realpath(resolve(definition.path, commonDirectory)),
  ]);
  if (configuredGitDirectory !== repositoryCommonDirectory) {
    throw repositoryFailure("REPOSITORY_COMMON_DIR_INVALID");
  }

  const remotes = (
    await runGitCommand(["remote"], definition.path)
  ).trim().split(/\r?\n/).filter(Boolean);
  if (remotes.length !== 1 || remotes[0] !== "origin") {
    throw repositoryFailure("REPOSITORY_REMOTE_MISMATCH");
  }
  const [remoteUrl, branch] = await Promise.all([
    runGitCommand(["remote", "get-url", "origin"], definition.path),
    runGitCommand(["symbolic-ref", "--short", "HEAD"], definition.path),
  ]);
  if (remoteUrl.trim() !== definition.url) {
    throw repositoryFailure("REPOSITORY_REMOTE_MISMATCH");
  }
  if (branch.trim() !== definition.branch) {
    throw repositoryFailure("REPOSITORY_BRANCH_MISMATCH");
  }
}

async function assertRepositoryClean(repositoryPath, runGitCommand) {
  const status = await runGitCommand(
    [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignored=matching",
    ],
    repositoryPath,
  );
  if (status) throw repositoryFailure("REPOSITORY_DIRTY");
}

async function assertWorkspaceLayout(workingDirectory, repositoryNames) {
  const workspaceStats = await optionalStats(workingDirectory);
  if (
    workspaceStats &&
    (!workspaceStats.isDirectory() || workspaceStats.isSymbolicLink())
  ) {
    throw repositoryFailure("WORKSPACE_LAYOUT_INVALID");
  }
  const rootEntries = await directoryEntries(workingDirectory);
  if (
    rootEntries.some((entry) =>
      !["policy", "repositories"].includes(entry.name) ||
      !entry.isDirectory() ||
      entry.isSymbolicLink())
  ) {
    throw repositoryFailure("WORKSPACE_LAYOUT_INVALID");
  }
  const repositoryEntries = await directoryEntries(
    join(workingDirectory, "repositories"),
  );
  const expected = new Set(repositoryNames);
  if (
    repositoryEntries.some((entry) =>
      !expected.has(entry.name) ||
      !entry.isDirectory() ||
      entry.isSymbolicLink())
  ) {
    throw repositoryFailure("WORKSPACE_LAYOUT_INVALID");
  }
}

async function directoryEntries(path) {
  try {
    return await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}

async function optionalStats(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}

async function revision(ref, repositoryPath, runGitCommand) {
  const value = (
    await runGitCommand(["rev-parse", "--verify", `${ref}^{commit}`], repositoryPath)
  ).trim();
  if (!COMMIT.test(value)) throw repositoryFailure("REPOSITORY_COMMIT_INVALID");
  return value;
}

async function isAncestor(ancestor, descendant, repositoryPath, runGitCommand) {
  try {
    await runGitCommand(
      ["merge-base", "--is-ancestor", ancestor, descendant],
      repositoryPath,
    );
    return true;
  } catch (error) {
    if (error?.exitCode === 1) return false;
    throw error;
  }
}

async function runGit(args, cwd, {
  gitToken = "",
  timeoutMs = 120_000,
  signal,
  maxBufferBytes = 1024 * 1024,
} = {}) {
  try {
    const { stdout } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      env: gitEnvironment(process.env, gitToken),
      maxBuffer: maxBufferBytes,
      signal,
      timeout: timeoutMs,
    });
    return stdout;
  } catch (error) {
    const failure = repositoryFailure("GIT_COMMAND_FAILED");
    failure.exitCode = typeof error?.code === "number" ? error.code : null;
    throw failure;
  }
}

function gitEnvironment(env = process.env, gitToken = "") {
  const allowed = [
    "PATH",
    "HOME",
    "USERPROFILE",
    "XDG_CONFIG_HOME",
    "SSH_AUTH_SOCK",
    "SSH_AGENT_PID",
    "GIT_ASKPASS",
    "GIT_SSH_COMMAND",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "TZ",
    "SystemRoot",
  ];
  const result = {
    ...Object.fromEntries(
      allowed.flatMap((name) => env[name] ? [[name, env[name]]] : []),
    ),
    GIT_TERMINAL_PROMPT: "0",
    LC_ALL: "C",
  };
  if (!gitToken) return result;
  return {
    ...result,
    GIT_ASKPASS,
    GIT_ASKPASS_REQUIRE: "force",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "",
    POLICY_BOT_GIT_TOKEN: gitToken,
  };
}

function gitNetworkCommand(args) {
  return args[0] === "clone" || args[0] === "fetch";
}

function normalizeProjects(value) {
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.projects)) {
    throw new TypeError("project configuration must have version 1 and projects");
  }
  if (value.projects.length === 0) {
    throw new TypeError("project configuration must contain a project");
  }

  const seen = new Set();
  return value.projects.map((project, index) => {
    if (!isObject(project)) throw new TypeError(`projects[${index}] is invalid`);
    const service = identifier(project.service, `projects[${index}].service`);
    const env = identifier(project.env, `projects[${index}].env`);
    const key = projectKey({ service, env });
    if (seen.has(key)) throw new TypeError("service/env must be unique");
    seen.add(key);
    if (!Array.isArray(project.repositories) || project.repositories.length === 0) {
      throw new TypeError(`projects[${index}].repositories must not be empty`);
    }
    const repositoryNames = new Set();
    const repositories = project.repositories.map((repository, repositoryIndex) => {
      const normalized = normalizeRepository(
        repository,
        `projects[${index}].repositories[${repositoryIndex}]`,
      );
      if (normalized.name === "policy" || repositoryNames.has(normalized.name)) {
        throw new TypeError(`projects[${index}] repository names must be unique`);
      }
      repositoryNames.add(normalized.name);
      return normalized;
    });
    return {
      service,
      env,
      policy: normalizeRepository(project.policy, `projects[${index}].policy`, "policy"),
      repositories,
      ...(project.context === undefined
        ? {}
        : { context: normalizeProjectContext(project.context, repositoryNames, `projects[${index}]`) }),
    };
  });
}

function normalizeProjectContext(value, repositoryNames, label) {
  if (!isObject(value) || !Array.isArray(value.sources) || !isObject(value.readingGuide)
    || !Array.isArray(value.readingGuide.entries)) {
    throw new TypeError(`${label}.context is invalid`);
  }
  const expected = new Set(["policy", ...repositoryNames]);
  const sources = value.sources.map((source, index) => {
    if (!isObject(source)) throw new TypeError(`${label}.context.sources[${index}] is invalid`);
    const name = identifier(source.name, `${label}.context.sources[${index}].name`);
    const role = String(source.role || "");
    if (!expected.delete(name) || !["policy", "backend", "frontend"].includes(role)
      || (name === "policy" && role !== "policy")) {
      throw new TypeError(`${label}.context.sources[${index}] is invalid`);
    }
    return { name, role };
  }).sort(({ name: left }, { name: right }) => left.localeCompare(right));
  if (expected.size) throw new TypeError(`${label}.context sources must match repositories`);
  const names = new Set(sources.map(({ name }) => name));
  const readingGuide = {
    instructions: contextText(value.readingGuide.instructions, 8 * 1024),
    entries: value.readingGuide.entries.map((entry, index) => {
      if (!isObject(entry) || !names.has(entry.source)) {
        throw new TypeError(`${label}.context.readingGuide.entries[${index}] is invalid`);
      }
      return {
        source: entry.source,
        path: contextPath(entry.path, `${label}.context.readingGuide.entries[${index}].path`),
        readWhen: contextText(entry.readWhen, 500),
        note: contextText(entry.note, 1_000),
      };
    }),
  };
  return { sources, readingGuide };
}

function contextPath(value, label) {
  const path = String(value || "").trim();
  const parts = path.split("/");
  if (!path || path.length > 1_024 || path.startsWith("/") || path.includes("\\")
    || path.includes("//") || /[\u0000-\u001f\u007f]/.test(path)
    || parts.some((part) => !part || part === ".." || part === ".git")
    || (path !== "." && parts.includes("."))) {
    throw new TypeError(`${label} is invalid`);
  }
  return path;
}

function contextText(value, maxLength) {
  const text = String(value || "").trim();
  if (Buffer.byteLength(text, "utf8") > maxLength || text.includes("\0")) {
    throw new TypeError("project context text is invalid");
  }
  return text;
}

function normalizeRepository(value, label, fixedName = null) {
  if (!isObject(value)) throw new TypeError(`${label} is invalid`);
  return {
    name: fixedName || identifier(value.name, `${label}.name`),
    url: remoteUrl(value.url, `${label}.url`),
    branch: branchName(value.branch, `${label}.branch`),
  };
}

function normalizeCommitId(value, label = "commit") {
  const commit = String(value || "").trim().toLowerCase();
  if (!COMMIT.test(commit)) throw new TypeError(`${label} is invalid`);
  return commit;
}

function normalizeScope(value) {
  if (!isObject(value)) throw new ProjectNotFoundError();
  try {
    return {
      service: identifier(value.service, "service"),
      env: identifier(value.env, "env"),
    };
  } catch {
    throw new ProjectNotFoundError();
  }
}

function identifier(value, label) {
  const normalized = String(value || "").trim();
  if (!IDENTIFIER.test(normalized)) {
    throw new TypeError(`${label} must be a lowercase identifier`);
  }
  return normalized;
}

function branchName(value, label) {
  const branch = String(value || "").trim();
  const invalid = !branch ||
    branch.length > 255 ||
    branch.startsWith("-") ||
    branch.startsWith(".") ||
    branch.endsWith(".") ||
    branch.endsWith("/") ||
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.includes("//") ||
    /[\u0000-\u0020\u007f~^:?*[\\]/.test(branch) ||
    branch.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock"));
  if (invalid) throw new TypeError(`${label} is invalid`);
  return branch;
}

function remoteUrl(value, label) {
  const url = String(value || "").trim();
  if (
    !url ||
    url.length > 2048 ||
    url.startsWith("-") ||
    /[\u0000-\u001f\u007f]/.test(url)
  ) {
    throw new TypeError(`${label} is invalid`);
  }
  if (/[?#]/.test(url)) {
    throw new TypeError(`${label} must not contain query or fragment`);
  }
  const scpUrl = /^[a-z0-9._-]+@[a-z0-9.-]+:[^\s]+$/i.test(url);
  if (!isAbsolute(url) && !scpUrl) {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      throw new TypeError(`${label} is invalid`);
    }
    if (!["file:", "git:", "http:", "https:", "ssh:"].includes(parsed.protocol)) {
      throw new TypeError(`${label} protocol is not allowed`);
    }
    if (
      parsed.password ||
      (["http:", "https:"].includes(parsed.protocol) && parsed.username)
    ) {
      throw new TypeError(`${label} must not contain credentials`);
    }
  }
  return url;
}

function scopeId(service, env, project = null) {
  const sourceIdentity = project ? {
    policy: project.policy && {
      url: project.policy.url,
      branch: project.policy.branch,
    },
    repositories: (project.repositories || [])
      .map(({ name, url, branch }) => ({ name, url, branch }))
      .sort(({ name: left }, { name: right }) => left.localeCompare(right)),
  } : null;
  return createHash("sha256")
    .update(JSON.stringify(project ? [service, env, sourceIdentity] : [service, env]))
    .digest("hex");
}

function projectKey({ service, env }) {
  return JSON.stringify([service, env]);
}

function repositoryFailure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function safeFailureCode(error) {
  return /^[A-Z][A-Z0-9_]{0,63}$/.test(String(error?.code || ""))
    ? error.code
    : "REPOSITORY_SYNC_FAILED";
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export {
  ProjectNotFoundError,
  RepositorySyncError,
  createRepositoryManager,
  inspectRepository,
  loadProjects,
  normalizeCommitId,
  normalizeRepository,
  scopeId,
};

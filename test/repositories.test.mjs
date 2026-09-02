import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { after, test } from "node:test";
import { pathToFileURL } from "node:url";
import { inspect, promisify } from "node:util";
import { createCodexQa } from "../src/codex.mjs";
import {
  ProjectNotFoundError,
  RepositorySyncError,
  createRepositoryManager,
  inspectRepository,
  loadProjects,
  scopeId,
} from "../src/repositories.mjs";
import { createPolicyBotRequestHandler } from "../src/server.mjs";
import { createSessionStore } from "../src/sessions.mjs";

const execFileAsync = promisify(execFile);
const temporaryDirectories = [];
const scope = { service: "orders", env: "dev" };

after(async () => {
  await Promise.all(
    temporaryDirectories.map((path) => rm(path, { recursive: true, force: true })),
  );
});

test("같은 basis는 resume하고 저장소 HEAD 하나가 바뀌면 rotate한다", async () => {
  const fixture = await projectFixture();
  const sessions = createSessionStore({ filePath: join(fixture.root, "sessions.sqlite") });

  const firstCodex = fakeCodex();
  const first = await createCodexQa({
    codex: firstCodex,
    repositories: fixture.repositories,
    sessions,
  }).ask(question());
  assert.equal(first.resumed, false);
  assert.deepEqual(first.basis, {
    policy: await fixture.policy.head(),
    repositories: {
      backend: await fixture.backend.head(),
      frontend: await fixture.frontend.head(),
    },
  });

  const secondCodex = fakeCodex();
  const second = await createCodexQa({
    codex: secondCodex,
    repositories: fixture.repositories,
    sessions: createSessionStore({ filePath: join(fixture.root, "sessions.sqlite") }),
  }).ask(question("같은 기준"));
  assert.equal(second.resumed, true);
  assert.deepEqual(secondCodex.calls.map(({ type }) => type), ["resume", "run"]);

  const previousBasis = structuredClone(second.basis);
  await fixture.frontend.advance();
  const thirdCodex = fakeCodex();
  const third = await createCodexQa({
    codex: thirdCodex,
    repositories: fixture.repositories,
    sessions,
  }).ask(question("변경 후"));
  assert.equal(third.resumed, false);
  assert.equal(third.rotated, true);
  assert.deepEqual(thirdCodex.calls.map(({ type }) => type), ["start", "run"]);
  assert.equal(third.basis.policy, previousBasis.policy);
  assert.equal(third.basis.repositories.backend, previousBasis.repositories.backend);
  assert.notEqual(third.basis.repositories.frontend, previousBasis.repositories.frontend);
});

test("Git source 설정이 바뀌면 이전 cache가 아닌 새 scope를 동기화한다", async () => {
  const fixture = await projectFixture();
  await fixture.repositories.sync(scope);

  const policy = await gitRepository(fixture.root, "policy-new");
  const backend = await gitRepository(fixture.root, "backend-new");
  const frontend = await gitRepository(fixture.root, "frontend-new");
  const changedProject = {
    ...scope,
    policy: { url: policy.url, branch: "main" },
    repositories: [
      { name: "backend", url: backend.url, branch: "main" },
      { name: "frontend", url: frontend.url, branch: "main" },
    ],
  };
  const changedRepositories = createRepositoryManager({
    dataDirectory: fixture.dataDirectory,
    projects: [changedProject],
  });

  const synced = await changedRepositories.sync(scope);

  assert.notEqual(synced.workingDirectory, fixture.scopePath);
  assert.equal(synced.basis.policy, await policy.head());
  assert.equal(synced.basis.repositories.backend, await backend.head());
  assert.equal(synced.basis.repositories.frontend, await frontend.head());
  assert.notDeepEqual(await readdir(fixture.scopePath), []);
});

test("dirty checkout은 Codex 실행 전에 거부한다", async () => {
  const fixture = await projectFixture();
  await fixture.repositories.sync(scope);
  const backendPath = fixture.repositoryPath("backend");
  await writeFile(join(backendPath, "tracked.txt"), "dirty\n");
  const codex = fakeCodex();

  await assert.rejects(
    createCodexQa({
      codex,
      repositories: fixture.repositories,
      sessions: createSessionStore({ filePath: join(fixture.root, "sessions.sqlite") }),
    }).ask(question()),
    RepositorySyncError,
  );
  assert.deepEqual(codex.calls, []);
});

test("diverged checkout을 reset하지 않고 거부한다", async () => {
  const fixture = await projectFixture();
  await fixture.repositories.sync(scope);
  const backendPath = fixture.repositoryPath("backend");
  await writeFile(join(backendPath, "local.txt"), "local\n");
  await git(["add", "local.txt"], backendPath);
  await commit(backendPath, "local");
  const localHead = await gitText(["rev-parse", "HEAD"], backendPath);
  await fixture.backend.advance();
  const codex = fakeCodex();

  await assert.rejects(
    createCodexQa({
      codex,
      repositories: fixture.repositories,
      sessions: createSessionStore({ filePath: join(fixture.root, "sessions.sqlite") }),
    }).ask(question()),
    RepositorySyncError,
  );
  assert.deepEqual(codex.calls, []);
  assert.equal(await gitText(["rev-parse", "HEAD"], backendPath), localHead);
  assert.notEqual(localHead, await fixture.backend.head());
});

test("공유 Git common directory를 거부한다", async () => {
  const fixture = await projectFixture();
  await fixture.repositories.sync(scope);
  const backendPath = fixture.repositoryPath("backend");
  await rename(join(backendPath, ".git"), join(backendPath, ".git-real"));
  await symlink(".git-real", join(backendPath, ".git"));
  const codex = fakeCodex();

  await assert.rejects(
    createCodexQa({
      codex,
      repositories: fixture.repositories,
      sessions: createSessionStore({ filePath: join(fixture.root, "sessions.sqlite") }),
    }).ask(question()),
    RepositorySyncError,
  );
  assert.deepEqual(codex.calls, []);
});

test("설정에 없는 저장소가 scope에 남아 있으면 거부한다", async () => {
  const fixture = await projectFixture();
  await fixture.repositories.sync(scope);
  await mkdir(join(fixture.scopePath, "repositories", "removed-repository"));
  const codex = fakeCodex();

  await assert.rejects(
    createCodexQa({
      codex,
      repositories: fixture.repositories,
      sessions: createSessionStore({ filePath: join(fixture.root, "sessions.sqlite") }),
    }).ask(question()),
    RepositorySyncError,
  );
  assert.deepEqual(codex.calls, []);
});

test("clone 실패는 fail-closed이고 URL을 오류에 노출하지 않는다", async () => {
  const marker = "GIT_TOKEN_MUST_NOT_LEAK_7F3A";
  const fixture = await projectFixture({
    backendUrl: pathToFileURL(join(tmpdir(), `${marker}.git`)).href,
  });
  const codex = fakeCodex();
  const qa = createCodexQa({
    codex,
    repositories: fixture.repositories,
    sessions: createSessionStore({ filePath: join(fixture.root, "sessions.sqlite") }),
  });

  const error = await qa.ask(question()).then(
    () => null,
    (caught) => caught,
  );
  assert(error instanceof RepositorySyncError);
  assert.doesNotMatch(inspect(error, { depth: null }), new RegExp(marker));
  assert.deepEqual(codex.calls, []);

  const response = await request(createPolicyBotRequestHandler({ qa }), {
    method: "POST",
    url: "/api/chat",
    body: JSON.stringify(question()),
  });
  assert.equal(response.status, 503);
  assert.equal(response.body, '{"ok":false,"error":"repository synchronization failed"}\n');
  assert.doesNotMatch(response.body, new RegExp(marker));
  assert.deepEqual(codex.calls, []);
});

test("중단된 clone은 임시 경로를 남기지 않는다", async () => {
  const root = await temporaryDirectory();
  const dataDirectory = join(root, "data");
  const controller = new AbortController();
  const started = deferred();
  const repositories = createRepositoryManager({
    dataDirectory,
    projects: [{
      ...scope,
      policy: { url: "https://git.example.com/policy.git", branch: "main" },
      repositories: [
        { name: "backend", url: "https://git.example.com/backend.git", branch: "main" },
      ],
    }],
    runGitCommand: async (_args, _cwd, { signal }) => {
      assert.equal(signal, controller.signal);
      started.resolve();
      await new Promise((resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });
    },
  });

  const syncing = repositories.sync(scope, { signal: controller.signal });
  await started.promise;
  controller.abort();
  await assert.rejects(syncing, RepositorySyncError);

  const path = join(dataDirectory, "scopes", scopeId(scope.service, scope.env, {
    ...scope,
    policy: { url: "https://git.example.com/policy.git", branch: "main" },
    repositories: [{ name: "backend", url: "https://git.example.com/backend.git", branch: "main" }],
  }));
  assert.deepEqual(await readdir(path), []);
});

test("설정 중복과 URL credential을 거부한다", async () => {
  const root = await temporaryDirectory();
  const duplicatePath = join(root, "duplicate.json");
  const project = {
    service: "orders",
    env: "dev",
    policy: { url: "https://git.example.com/policy.git", branch: "main" },
    repositories: [
      { name: "backend", url: "https://git.example.com/backend.git", branch: "main" },
    ],
  };
  await writeFile(
    duplicatePath,
    JSON.stringify({ version: 1, projects: [project, project] }),
  );
  await assert.rejects(loadProjects(duplicatePath), /service\/env must be unique/);

  const credentialPath = join(root, "credential.json");
  await writeFile(
    credentialPath,
    JSON.stringify({
      version: 1,
      projects: [{
        ...project,
        policy: {
          url: "https://user:secret@git.example.com/policy.git",
          branch: "main",
        },
      }],
    }),
  );
  await assert.rejects(loadProjects(credentialPath), /must not contain credentials/);

  const queryPath = join(root, "query.json");
  await writeFile(
    queryPath,
    JSON.stringify({
      version: 1,
      projects: [{
        ...project,
        policy: {
          url: "https://git.example.com/policy.git?access_token=secret",
          branch: "main",
        },
      }],
    }),
  );
  await assert.rejects(loadProjects(queryPath), /query or fragment/);

  const protocolPath = join(root, "protocol.json");
  await writeFile(
    protocolPath,
    JSON.stringify({
      version: 1,
      projects: [{
        ...project,
        policy: { url: "ext::malicious-helper", branch: "main" },
      }],
    }),
  );
  await assert.rejects(loadProjects(protocolPath), /protocol is not allowed/);
});

test("프로젝트가 없는 초기 설정은 관리자 부팅을 위해 빈 manager를 만든다", async () => {
  const root = await temporaryDirectory();
  const repositories = createRepositoryManager({ dataDirectory: root, projects: [] });
  await assert.rejects(repositories.sync(scope), ProjectNotFoundError);
});

test("선택 경로를 검증하고 구조화된 읽기 가이드와 hash를 만든다", async () => {
  const context = {
    sources: [
      { name: "policy", role: "policy" },
      { name: "backend", role: "backend" },
      { name: "frontend", role: "frontend" },
    ],
    readingGuide: {
      instructions: "정책 우선",
      entries: [
        { source: "policy", path: "tracked.txt", readWhen: "항상", note: "정책" },
        { source: "backend", path: ".", readWhen: "구현 질문", note: "백엔드" },
      ],
    },
  };
  const fixture = await projectFixture({ context });
  const synced = await fixture.repositories.sync(scope);
  assert.match(synced.basis.context, /^[a-f0-9]{64}$/);
  assert.deepEqual(synced.guide, {
    instructions: "정책 우선",
    entries: [
      {
        source: "policy",
        role: "policy",
        path: "tracked.txt",
        workspacePath: "policy/tracked.txt",
        readWhen: "항상",
        note: "정책",
      },
      {
        source: "backend",
        role: "backend",
        path: ".",
        workspacePath: "repositories/backend",
        readWhen: "구현 질문",
        note: "백엔드",
      },
    ],
  });

  const invalid = await projectFixture({
    context: {
      ...context,
      readingGuide: {
        instructions: "",
        entries: [{ source: "policy", path: "missing.md", readWhen: "", note: "" }],
      },
    },
  });
  await assert.rejects(invalid.repositories.sync(scope), (error) => (
    error instanceof RepositorySyncError && error.code === "READING_PATH_INVALID"
  ));
});

test("Git source를 임시 clone해 선택 가능한 tracked 경로만 반환한다", async () => {
  const root = await temporaryDirectory();
  const repository = await gitRepository(root, "inspection");
  await mkdir(join(repository.source, "docs"));
  await writeFile(join(repository.source, "docs", "guide.md"), "guide\n");
  await symlink("tracked.txt", join(repository.source, "linked.txt"));
  await git(["add", "docs/guide.md", "linked.txt"], repository.source);
  await commit(repository.source, "add inspection paths");
  await git(["push", "origin", "main"], repository.source);

  const dataDirectory = join(root, "data");
  const result = await inspectRepository({
    dataDirectory,
    url: repository.url,
    branch: "main",
  });
  assert.equal(result.commit, await repository.head());
  assert.deepEqual(result.entries, [
    { path: ".", type: "directory" },
    { path: "docs", type: "directory" },
    { path: "docs/guide.md", type: "file" },
    { path: "tracked.txt", type: "file" },
  ]);
  assert.equal(result.truncated, false);
  assert.deepEqual(await readdir(join(dataDirectory, "repository-inspections")), []);

  await assert.rejects(
    inspectRepository({ dataDirectory, url: repository.url, branch: "../invalid" }),
    (error) => error instanceof RepositorySyncError
      && error.code === "REPOSITORY_CONFIG_INVALID",
  );
  const marker = "must-not-leak";
  await assert.rejects(
    inspectRepository({
      dataDirectory,
      url: repository.url,
      branch: "main",
      runGitCommand: async (args) => {
        if (args[0] === "clone") await mkdir(args.at(-1));
        throw new Error(marker);
      },
    }),
    (error) => error instanceof RepositorySyncError
      && error.code === "REPOSITORY_SYNC_FAILED"
      && !inspect(error, { depth: null }).includes(marker),
  );
  assert.deepEqual(await readdir(join(dataDirectory, "repository-inspections")), []);
});

test("Git 토큰은 원격 clone에만 전달하고 결과에는 노출하지 않는다", async () => {
  const root = await temporaryDirectory();
  const token = "git-private-token";
  const calls = [];
  const result = await inspectRepository({
    dataDirectory: join(root, "data"),
    gitToken: token,
    url: "https://github.com/example/private.git",
    branch: "main",
    runGitCommand: async (args, _cwd, options = {}) => {
      calls.push({ args, options });
      if (args[0] === "clone") return "";
      if (args[0] === "rev-parse") return `${"a".repeat(40)}\n`;
      return "100644 blob 0123456789abcdef\tREADME.md\0";
    },
  });

  assert.equal(calls[0].options.gitToken, token);
  assert(calls.slice(1).every(({ options }) => options.gitToken === undefined));
  assert.equal(JSON.stringify(result).includes(token), false);
});

async function projectFixture({ backendUrl = null, context } = {}) {
  const root = await temporaryDirectory();
  const policy = await gitRepository(root, "policy");
  const backend = backendUrl ? null : await gitRepository(root, "backend");
  const frontend = await gitRepository(root, "frontend");
  const configPath = join(root, "projects.json");
  await writeFile(
    configPath,
    `${JSON.stringify({
      version: 1,
      projects: [{
        ...scope,
        ...(context ? { context } : {}),
        policy: { url: policy.url, branch: "main" },
        repositories: [
          { name: "backend", url: backendUrl || backend.url, branch: "main" },
          { name: "frontend", url: frontend.url, branch: "main" },
        ],
      }],
    }, null, 2)}\n`,
  );
  const dataDirectory = join(root, "data");
  const project = {
    ...scope,
    policy: { url: policy.url, branch: "main" },
    repositories: [
      { name: "backend", url: backendUrl || backend.url, branch: "main" },
      { name: "frontend", url: frontend.url, branch: "main" },
    ],
  };
  const scopePath = join(
    dataDirectory,
    "scopes",
    scopeId(scope.service, scope.env, project),
  );
  return {
    root,
    dataDirectory,
    policy,
    backend,
    frontend,
    scopePath,
    repositories: createRepositoryManager({
      dataDirectory,
      projects: await loadProjects(configPath),
    }),
    repositoryPath(name) {
      return join(scopePath, "repositories", name);
    },
  };
}

async function gitRepository(root, name) {
  const remote = join(root, `${name}.git`);
  const source = join(root, `${name}-source`);
  await git(["init", "--bare", "--initial-branch=main", remote], root);
  await git(["init", "--initial-branch=main", source], root);
  let revision = 1;
  await writeFile(join(source, "tracked.txt"), `${name}-${revision}\n`);
  await git(["add", "tracked.txt"], source);
  await commit(source, "initial");
  const url = pathToFileURL(remote).href;
  await git(["remote", "add", "origin", url], source);
  await git(["push", "--set-upstream", "origin", "main"], source);

  return {
    url,
    source,
    async advance() {
      revision += 1;
      await writeFile(join(source, "tracked.txt"), `${name}-${revision}\n`);
      await git(["add", "tracked.txt"], source);
      await commit(source, `revision ${revision}`);
      await git(["push", "origin", "main"], source);
    },
    head() {
      return gitText(["rev-parse", "HEAD"], source);
    },
  };
}

async function temporaryDirectory() {
  const path = await mkdtemp(join(tmpdir(), "policy-bot-repositories-test-"));
  temporaryDirectories.push(path);
  return path;
}

async function commit(repositoryPath, message) {
  await git(
    [
      "-c",
      "user.name=Policy Bot Test",
      "-c",
      "user.email=policy-bot@example.invalid",
      "commit",
      "-m",
      message,
    ],
    repositoryPath,
  );
}

async function git(args, cwd) {
  await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    maxBuffer: 1024 * 1024,
  });
}

async function gitText(args, cwd) {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" },
    maxBuffer: 1024 * 1024,
  });
  return stdout.trim();
}

function fakeCodex() {
  const calls = [];
  function thread(id) {
    return {
      id,
      async run(message) {
        calls.push({ type: "run", id, message });
        return {
          finalResponse: JSON.stringify({ answer: "답변", evidence: [] }),
          usage: null,
        };
      },
    };
  }
  return {
    calls,
    startThread(options) {
      calls.push({ type: "start", options });
      return thread("thread-1");
    },
    resumeThread(id, options) {
      calls.push({ type: "resume", id, options });
      return thread(id);
    },
  };
}

function question(message = "질문") {
  return {
    ...scope,
    conversationId: "conversation",
    message,
  };
}

async function request(handler, { method, url, body }) {
  const input = Readable.from([Buffer.from(body)]);
  input.method = method;
  input.url = url;
  input.headers = {
    "content-type": "application/json",
    "content-length": String(Buffer.byteLength(body)),
  };
  const output = {
    status: null,
    body: "",
    writeHead(status) {
      this.status = status;
    },
    end(value = "") {
      this.body += value;
    },
  };
  await handler(input, output);
  return output;
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

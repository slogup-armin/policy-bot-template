(() => {
  "use strict";

  const PAGE_SIZE = 25;
  const PATH_RENDER_LIMIT = 500;
  const TURN_PAGE_SIZE = 50;
  const elements = Object.fromEntries([
    "account-count", "account-form", "account-id", "accounts", "account-details", "account-summary", "add-guide-entry", "add-source", "admin-token",
    "apply-source-paths",
    "cancel-login", "cancel-project", "close-conversation",
    "close-login", "close-project", "close-source-picker", "connection-state", "conversation-count", "conversation-dialog",
    "conversation-meta", "conversation-summary-count", "conversation-title", "conversations", "copy-code", "copy-reading-prompt", "dashboard",
    "device-account", "device-code", "device-link", "device-pending", "device-status", "git-token", "git-token-state", "guide-rows",
    "login-dialog", "login-form", "login-panel", "logout-button", "more-turns", "network-form",
    "new-project-button", "next-page", "ngrok-authtoken", "ngrok-domain", "ngrok-token-state",
    "network-details", "network-summary", "notice", "page-state", "previous-page", "project-count", "project-dialog", "project-dialog-title",
    "project-account-connect", "project-account-id", "project-codex-account", "project-enabled",
    "project-endpoint-preview", "project-form", "project-name", "project-status", "projects",
    "readiness-blockers", "readiness-checks", "readiness-overall", "reading-instructions", "reading-prompt-preview",
    "refresh-button", "source-names", "source-path-filter", "source-path-notes", "source-paths",
    "source-picker-dialog", "source-picker-meta", "source-picker-title", "source-rows", "teams-app-id",
    "teams-password", "teams-password-state", "teams-tenant-id", "turns",
  ].map((id) => [id, document.getElementById(id)]));

  let adminToken = "";
  let authGeneration = 0;
  let conversationCursor = null;
  let conversationNextCursor = null;
  let conversationCursorHistory = [];
  let conversationRequestId = 0;
  let conversationPollTimer = null;
  let currentConversation = null;
  let editingProjectId = null;
  let editingProjectPasswordConfigured = false;
  let loginAccountId = null;
  let projectLoginAccountId = null;
  let loginTimer = null;
  let sourcePicker = null;
  let settings = { network: {}, projects: [] };
  let accounts = [];

  elements["login-form"].addEventListener("submit", async (event) => {
    event.preventDefault();
    authGeneration += 1;
    const generation = authGeneration;
    adminToken = elements["admin-token"].value;
    elements["admin-token"].value = "";
    await unlock(generation);
  });
  elements["logout-button"].addEventListener("click", logout);
  elements["refresh-button"].addEventListener("click", refresh);
  elements["account-form"].addEventListener("submit", startLoginFromForm);
  elements["previous-page"].addEventListener("click", () => changePage(-1));
  elements["next-page"].addEventListener("click", () => changePage(1));
  elements["close-login"].addEventListener("click", closeLoginDialog);
  elements["login-dialog"].addEventListener("cancel", (event) => {
    event.preventDefault();
    void closeLoginDialog();
  });
  elements["cancel-login"].addEventListener("click", cancelLogin);
  elements["copy-code"].addEventListener("click", copyDeviceCode);
  elements["close-conversation"].addEventListener("click", () => elements["conversation-dialog"].close());
  elements["conversation-dialog"].addEventListener("close", () => {
    conversationRequestId += 1;
    currentConversation = null;
  });
  elements["more-turns"].addEventListener("click", loadMoreTurns);
  elements["network-form"].addEventListener("submit", saveNetwork);
  elements["new-project-button"].addEventListener("click", () => openProjectForm());
  elements["project-form"].addEventListener("submit", saveProject);
  elements["close-project"].addEventListener("click", closeProjectForm);
  elements["cancel-project"].addEventListener("click", closeProjectForm);
  elements["project-dialog"].addEventListener("cancel", (event) => {
    event.preventDefault();
    closeProjectForm();
  });
  elements["add-source"].addEventListener("click", () => appendSourceRow());
  elements["add-guide-entry"].addEventListener("click", () => appendGuideRow());
  elements["project-enabled"].addEventListener("change", syncProjectRequirements);
  elements["project-account-connect"].addEventListener("click", startProjectLogin);
  elements["project-name"].addEventListener("input", updateProjectEndpointPreview);
  elements["close-source-picker"].addEventListener("click", closeSourcePicker);
  elements["source-picker-dialog"].addEventListener("cancel", (event) => {
    event.preventDefault();
    closeSourcePicker();
  });
  elements["source-path-filter"].addEventListener("input", renderSourcePaths);
  elements["apply-source-paths"].addEventListener("click", applySourcePaths);
  elements["reading-instructions"].addEventListener("input", updateReadingPromptPreview);
  elements["copy-reading-prompt"].addEventListener("click", copyReadingPrompt);

  async function unlock(generation) {
    try {
      await refresh();
      if (generation !== authGeneration) return;
      elements["login-panel"].hidden = true;
      elements.dashboard.hidden = false;
      elements["logout-button"].hidden = !adminToken;
      elements["connection-state"].textContent = "연결됨";
      elements["connection-state"].classList.add("connected");
      setNotice("연결됨", "success");
    } catch (error) {
      if (generation !== authGeneration) {
        if (error.lockedByUnauthorized && !adminToken) setLoginError(error.message);
        return;
      }
      lock();
      setLoginError(error.message);
    }
  }

  function lock() {
    authGeneration += 1;
    adminToken = "";
    currentConversation = null;
    conversationRequestId += 1;
    conversationCursor = null;
    conversationNextCursor = null;
    conversationCursorHistory = [];
    clearTimeout(loginTimer);
    clearTimeout(conversationPollTimer);
    conversationPollTimer = null;
    loginTimer = null;
    loginAccountId = null;
    projectLoginAccountId = null;
    sourcePicker = null;
    if (elements["source-picker-dialog"].open) elements["source-picker-dialog"].close();
    elements["admin-token"].value = "";
    elements["account-id"].value = "";
    elements.dashboard.hidden = true;
    elements["login-panel"].hidden = false;
    elements["logout-button"].hidden = true;
    elements["connection-state"].textContent = "잠김";
    elements["connection-state"].classList.remove("connected");
    elements.accounts.replaceChildren();
    elements["account-count"].textContent = "0";
    elements["account-summary"].textContent = "0개";
    elements.conversations.replaceChildren();
    elements["conversation-count"].textContent = "";
    elements["conversation-summary-count"].textContent = "0";
    elements["page-state"].textContent = "";
    elements.notice.textContent = "";
    elements["conversation-title"].textContent = "";
    elements["conversation-meta"].replaceChildren();
    elements.turns.replaceChildren();
    settings = { network: {}, projects: [] };
    accounts = [];
    elements["project-count"].textContent = "0";
    elements["readiness-overall"].textContent = "확인 중";
    elements["readiness-overall"].className = "badge setup";
    elements["readiness-checks"].replaceChildren();
    elements["readiness-blockers"].replaceChildren();
    elements["readiness-blockers"].hidden = true;
    editingProjectId = null;
    editingProjectPasswordConfigured = false;
    elements.projects.replaceChildren();
    elements["network-form"].reset();
    elements["source-rows"].replaceChildren();
    elements["guide-rows"].replaceChildren();
    elements["reading-prompt-preview"].textContent = "";
    elements["more-turns"].hidden = true;
    elements["device-account"].textContent = "";
    elements["device-code"].textContent = "";
    elements["device-status"].textContent = "";
    elements["device-link"].removeAttribute("href");
    elements["device-pending"].hidden = true;
    elements["cancel-login"].hidden = true;
    if (elements["login-dialog"].open) elements["login-dialog"].close();
    if (elements["conversation-dialog"].open) elements["conversation-dialog"].close();
    if (elements["project-dialog"].open) elements["project-dialog"].close();
  }

  function logout() {
    const accountId = loginAccountId;
    const cancellation = accountId && !elements["cancel-login"].hidden
      ? api(`/api/admin/accounts/${encodeURIComponent(accountId)}/device-login`, {
        method: "DELETE",
      })
      : null;
    lock();
    void cancellation?.catch(() => {});
  }

  async function refresh() {
    await Promise.all([loadSettings(), loadAccounts(), loadConversations(), loadReadiness()]);
  }

  async function loadReadiness() {
    const { data } = await api("/api/admin/readiness");
    renderReadiness(data);
  }

  function renderReadiness(readiness) {
    const overallLabels = { ready: "준비 완료", attention: "확인 필요", setup: "설정 필요" };
    elements["readiness-overall"].textContent = overallLabels[readiness.overall] || readiness.overall;
    elements["readiness-overall"].className = `badge ${readiness.overall}`;
    elements["readiness-checks"].replaceChildren(...readiness.checks.map((check) => {
      const card = element("article", "readiness-card");
      const header = document.createElement("header");
      const title = document.createElement("h3");
      title.textContent = check.label;
      header.append(title, statusBadge(check.status));
      const summary = document.createElement("p");
      summary.textContent = check.summary;
      card.append(header, summary);
      return card;
    }));
    elements["readiness-blockers"].replaceChildren(...readiness.blockers.map((message) => {
      const item = document.createElement("li");
      item.textContent = message;
      return item;
    }));
    elements["readiness-blockers"].hidden = readiness.blockers.length === 0;
  }

  async function loadSettings() {
    const { data } = await api("/api/admin/settings");
    settings = data;
    renderSettings();
  }

  function renderSettings() {
    elements["git-token"].value = "";
    elements["git-token-state"].textContent = settings.network?.gitTokenConfigured
      ? "(저장됨)"
      : "(미설정)";
    elements["ngrok-domain"].value = settings.network?.ngrokDomain || "";
    elements["ngrok-authtoken"].value = "";
    elements["ngrok-token-state"].textContent = settings.network?.ngrokAuthtokenConfigured
      ? "(저장됨)"
      : "(미설정)";
    elements["network-summary"].textContent = settings.network?.ngrokDomain || "미설정";
    elements["network-details"].open = !settings.network?.ngrokDomain;
    elements["project-count"].textContent = String(settings.projects.length);

    if (!settings.projects.length) {
      const empty = element("p", "empty-state");
      empty.textContent = "프로젝트를 추가하세요.";
      elements.projects.replaceChildren(empty);
      return;
    }
    elements.projects.replaceChildren(...settings.projects.map(projectCard));
  }

  function projectCard(project) {
    const card = element("article", "project-card");
    const header = document.createElement("header");
    const identity = document.createElement("div");
    const title = document.createElement("h3");
    title.textContent = project.id;
    identity.append(title);

    const actions = element("div", "project-actions");
    actions.append(
      statusBadge(project.enabled ? "ready" : "disabled"),
      actionButton("수정", () => openProjectForm(project), "quiet-button"),
      actionButton("삭제", () => deleteProject(project), "danger-button"),
    );
    header.append(identity, actions);
    card.append(header);

    const credentials = element("div", "project-meta");
    credentials.append(
      projectMeta("Codex", project.codexAccountId || "미지정"),
      projectMeta("Teams", project.teams.appId || "미설정"),
      projectMeta("Secret", project.teams.passwordConfigured ? "설정됨" : "필요"),
    );
    if (project.messagingEndpoint) {
      credentials.append(projectMeta("주소", project.messagingEndpoint, true));
    }
    card.append(credentials);
    if (project.restartRequired) {
      const restart = document.createElement("p");
      restart.textContent = "재시작 필요";
      restart.className = "notice error";
      card.append(restart);
    }
    const sources = element("div", "source-summary");
    sources.append(...project.sources.map((source) => {
      const item = document.createElement("span");
      item.textContent = `${source.role}: ${source.name}`;
      return item;
    }));
    card.append(sources);
    return card;
  }

  async function saveNetwork(event) {
    event.preventDefault();
    try {
      await api("/api/admin/network", {
        method: "PATCH",
        body: JSON.stringify({
          gitToken: elements["git-token"].value.trim(),
          ngrokDomain: elements["ngrok-domain"].value.trim(),
          ngrokAuthtoken: elements["ngrok-authtoken"].value.trim(),
        }),
      });
      await Promise.all([loadSettings(), loadReadiness()]);
      setNotice("공통 연결 설정을 저장했습니다. Git 확인에는 즉시 적용됩니다.", "success");
    } catch (error) {
      setNotice(error.message, "error");
    }
  }

  function openProjectForm(project = null) {
    editingProjectId = project?.id || null;
    editingProjectPasswordConfigured = project?.teams.passwordConfigured || false;
    elements["project-form"].reset();
    elements["project-dialog-title"].textContent = project ? "프로젝트 수정" : "프로젝트 추가";
    elements["project-name"].value = project?.id || "";
    elements["project-name"].disabled = Boolean(project);
    elements["project-enabled"].checked = project?.enabled ?? true;
    syncProjectAccountOptions(project?.codexAccountId || "");
    elements["teams-app-id"].value = project?.teams.appId || "";
    elements["teams-tenant-id"].value = project?.teams.tenantId || "";
    elements["teams-password"].value = "";
    elements["teams-password-state"].textContent = project?.teams.passwordConfigured ? "(저장됨)" : "(미설정)";
    elements["reading-instructions"].value = project?.readingGuide.instructions || "";
    elements["source-rows"].replaceChildren();
    elements["guide-rows"].replaceChildren();
    for (const source of project?.sources || [
      { name: "policy", role: "policy", branch: "main" },
      { name: "backend", role: "backend", branch: "main" },
    ]) appendSourceRow(source);
    for (const entry of project?.readingGuide.entries || []) appendGuideRow(entry);
    syncProjectRequirements();
    updateProjectEndpointPreview();
    updateReadingPromptPreview();
    elements["project-status"].textContent = "";
    elements["project-dialog"].showModal();
  }

  function closeProjectForm() {
    if (elements["source-picker-dialog"].open) closeSourcePicker();
    editingProjectId = null;
    editingProjectPasswordConfigured = false;
    elements["project-dialog"].close();
  }

  function syncProjectRequirements() {
    const required = elements["project-enabled"].checked;
    elements["project-codex-account"].required = required;
    elements["teams-app-id"].required = required;
    elements["teams-tenant-id"].required = required;
    elements["teams-password"].required = required && !editingProjectPasswordConfigured;
  }

  function updateProjectEndpointPreview() {
    const name = elements["project-name"].value.trim() || "<프로젝트명>";
    const domain = settings.network?.ngrokDomain || "<ngrok-domain>";
    elements["project-endpoint-preview"].textContent =
      `주소: https://${domain}/api/messages/${name}`;
  }

  function appendSourceRow(source = {}) {
    const row = element("div", "repeating-row source-row");
    const name = input("name", source.name || "", { required: true, pattern: "[a-z0-9][a-z0-9._-]{0,63}" });
    name.addEventListener("input", () => {
      refreshSourceNames();
      updateReadingPromptPreview();
    });
    const role = document.createElement("select");
    role.name = "role";
    for (const [value, label] of [["policy", "정책"], ["backend", "백엔드"], ["frontend", "프론트엔드"]]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      role.append(option);
    }
    role.value = source.role || "policy";
    role.addEventListener("change", updateReadingPromptPreview);
    const inspectButton = actionButton(
      "Git 확인",
      () => inspectSourceRow(row, inspectButton),
      "quiet-button source-inspect",
    );
    const remove = actionButton("삭제", () => {
      row.remove();
      refreshSourceNames();
      updateReadingPromptPreview();
    }, "danger-button row-remove");
    remove.setAttribute("aria-label", "Git 소스 삭제");
    const status = element("p", "source-status");
    status.setAttribute("role", "status");
    status.setAttribute("aria-live", "polite");
    row.append(
      field("이름", "source-name", name),
      field("역할", "source-role", role),
      field("Git 주소", "source-url", input("url", source.url || "", { required: true })),
      field("브랜치", "source-branch", input("branch", source.branch || "main", { required: true })),
      inspectButton,
      remove,
      status,
    );
    elements["source-rows"].append(row);
    refreshSourceNames();
  }

  async function inspectSourceRow(row, button) {
    const name = row.querySelector('[name="name"]').value.trim();
    const url = row.querySelector('[name="url"]').value.trim();
    const branch = row.querySelector('[name="branch"]').value.trim();
    const status = row.querySelector(".source-status");
    if (!name || !url || !branch) {
      status.textContent = "이름, Git 주소, 브랜치를 먼저 입력하세요.";
      status.className = "source-status error";
      return;
    }
    button.disabled = true;
    status.textContent = "Git 저장소를 확인하고 있습니다.";
    status.className = "source-status";
    try {
      const { data } = await api("/api/admin/sources/inspect", {
        method: "POST",
        body: JSON.stringify({ url, branch }),
      });
      if (!row.isConnected || !elements["project-dialog"].open) return;
      status.textContent = `${data.entries.length}개 경로를 확인했습니다.`;
      openSourcePicker(name, data);
    } catch (error) {
      if (!row.isConnected) return;
      status.textContent = error.message;
      status.className = "source-status error";
    } finally {
      if (row.isConnected) button.disabled = false;
    }
  }

  function openSourcePicker(sourceName, data) {
    const entryPaths = new Set(data.entries.map(({ path }) => path));
    const descriptions = new Map();
    for (const row of elements["guide-rows"].querySelectorAll(".guide-row")) {
      const entry = guideRowEntry(row);
      if (entry.source === sourceName && entryPaths.has(entry.path)) {
        descriptions.set(entry.path, { readWhen: entry.readWhen, note: entry.note });
      }
    }
    const children = new Map();
    for (const entry of data.entries) {
      const parent = pathParent(entry.path);
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(entry);
    }
    for (const entries of children.values()) {
      entries.sort((left, right) => (
        (left.type === right.type ? 0 : left.type === "directory" ? -1 : 1)
        || left.path.localeCompare(right.path)
      ));
    }
    sourcePicker = {
      ...data,
      children,
      descriptions,
      entryPaths,
      selected: new Set(descriptions.keys()),
      sourceName,
    };
    elements["source-picker-title"].textContent = `${sourceName} 읽을 파일·폴더 선택`;
    elements["source-path-filter"].value = "";
    renderSourcePaths();
    elements["source-picker-dialog"].showModal();
    elements["source-path-filter"].focus();
  }

  function renderSourcePaths() {
    if (!sourcePicker) return;
    const query = elements["source-path-filter"].value.trim().toLowerCase();
    const matches = sourcePicker.entries.filter(({ path }) => path.toLowerCase().includes(query));
    const allowed = query ? new Set() : null;
    for (const entry of matches.slice(0, PATH_RENDER_LIMIT)) {
      for (let path = entry.path; path !== null; path = pathParent(path)) allowed?.add(path);
    }
    const roots = (sourcePicker.children.get(null) || [])
      .filter(({ path }) => !allowed || allowed.has(path))
      .map((entry) => sourcePathNode(entry, allowed, Boolean(query)));
    const options = roots;
    if (!options.length) {
      const empty = element("p", "empty-state");
      empty.textContent = "일치하는 경로가 없습니다.";
      options.push(empty);
    }
    elements["source-paths"].replaceChildren(...options);
    elements["source-paths"].scrollTop = 0;
    renderSourcePathNotes();
    updateSourcePickerMeta(matches.length);
  }

  function sourcePathNode(entry, allowed, expand) {
    const row = element(entry.type === "directory" ? "summary" : "label", "path-option");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = sourcePicker.selected.has(entry.path);
    checkbox.setAttribute("aria-label", `${entry.path} ${entry.type === "directory" ? "폴더" : "파일"}`);
    checkbox.addEventListener("click", (event) => event.stopPropagation());
    checkbox.addEventListener("change", () => {
      if (checkbox.checked) {
        sourcePicker.selected.add(entry.path);
        if (!sourcePicker.descriptions.has(entry.path)) {
          sourcePicker.descriptions.set(entry.path, { readWhen: "", note: "" });
        }
      } else {
        sourcePicker.selected.delete(entry.path);
      }
      renderSourcePathNotes();
      updateSourcePickerMeta(sourceMatches().length);
    });
    const path = document.createElement("code");
    path.textContent = expand ? entry.path : pathName(entry.path);
    const type = element("span", "path-type");
    type.textContent = entry.type === "directory" ? "폴더" : "파일";
    row.append(checkbox, path, type);
    if (entry.type !== "directory") return row;

    const details = element("details", `path-tree-node${entry.path === "." ? " root" : ""}`);
    let rendered = false;
    const renderChildren = () => {
      if (rendered) return;
      rendered = true;
      const container = element("div", "path-tree-children");
      container.append(...(sourcePicker.children.get(entry.path) || [])
        .filter(({ path: childPath }) => !allowed || allowed.has(childPath))
        .map((child) => sourcePathNode(child, allowed, expand)));
      details.append(container);
    };
    details.append(row);
    details.addEventListener("toggle", () => {
      if (details.open) renderChildren();
    });
    if (entry.path === "." || expand) {
      details.open = true;
      renderChildren();
    }
    return details;
  }

  function renderSourcePathNotes() {
    if (!sourcePicker) return;
    const rows = [...sourcePicker.selected].sort().map((path) => {
      const values = sourcePicker.descriptions.get(path) || { readWhen: "", note: "" };
      const row = element("div", "selected-path-note");
      const name = document.createElement("code");
      name.textContent = path;
      const readWhen = input("readWhen", values.readWhen, {
        placeholder: "예: 결제 정책 질문일 때",
      });
      const note = input("note", values.note, {
        placeholder: "예: 결제·환불 정책 원문",
      });
      readWhen.setAttribute("aria-label", `${path} 참조 조건`);
      note.setAttribute("aria-label", `${path} 내용 설명`);
      const update = () => sourcePicker.descriptions.set(path, {
        readWhen: readWhen.value,
        note: note.value,
      });
      readWhen.addEventListener("input", update);
      note.addEventListener("input", update);
      row.append(
        name,
        field("참조 조건", "selected-path-field", readWhen),
        field("내용 설명", "selected-path-field", note),
      );
      return row;
    });
    if (!rows.length) {
      elements["source-path-notes"].replaceChildren();
      return;
    }
    const heading = document.createElement("h3");
    heading.textContent = "선택 경로 설명";
    const hint = element("p", "field-hint");
    hint.textContent = "선택 사항입니다. 참조 조건은 언제 볼지, 내용 설명은 무엇이 있는지 AI에 알려줍니다.";
    elements["source-path-notes"].replaceChildren(heading, hint, ...rows);
  }

  function sourceMatches() {
    const query = elements["source-path-filter"].value.trim().toLowerCase();
    return sourcePicker.entries.filter(({ path }) => path.toLowerCase().includes(query));
  }

  function pathParent(path) {
    if (path === ".") return null;
    const separator = path.lastIndexOf("/");
    return separator < 0 ? "." : path.slice(0, separator);
  }

  function pathName(path) {
    return path === "." ? path : path.slice(path.lastIndexOf("/") + 1);
  }

  function updateSourcePickerMeta(matchCount) {
    if (!sourcePicker) return;
    const limited = matchCount > PATH_RENDER_LIMIT
      ? ` · 검색 결과 중 ${PATH_RENDER_LIMIT}개 표시`
      : "";
    const truncated = sourcePicker.truncated ? " · 저장소 경로가 많아 일부만 제공" : "";
    elements["source-picker-meta"].textContent = [
      `commit ${sourcePicker.commit.slice(0, 12)}`,
      `${sourcePicker.selected.size}개 선택${limited}${truncated}`,
    ].join(" · ");
  }

  function applySourcePaths() {
    if (!sourcePicker) return;
    const rows = [...elements["guide-rows"].querySelectorAll(".guide-row")];
    for (const row of rows) {
      const source = row.querySelector('[name="source"]').value.trim();
      const path = row.querySelector('[name="path"]').value.trim();
      if (source === sourcePicker.sourceName && sourcePicker.entryPaths.has(path)
        && !sourcePicker.selected.has(path)) row.remove();
    }
    const existing = new Map(
      [...elements["guide-rows"].querySelectorAll(".guide-row")]
        .map((row) => [JSON.stringify([guideRowEntry(row).source, guideRowEntry(row).path]), row]),
    );
    for (const path of [...sourcePicker.selected].sort()) {
      const key = JSON.stringify([sourcePicker.sourceName, path]);
      const description = sourcePicker.descriptions.get(path) || { readWhen: "", note: "" };
      const row = existing.get(key);
      if (row) {
        row.querySelector('[name="readWhen"]').value = description.readWhen;
        row.querySelector('[name="note"]').value = description.note;
      } else {
        appendGuideRow({ source: sourcePicker.sourceName, path, ...description });
      }
    }
    closeSourcePicker();
    updateReadingPromptPreview();
  }

  function closeSourcePicker() {
    sourcePicker = null;
    elements["source-path-filter"].value = "";
    elements["source-paths"].replaceChildren();
    elements["source-path-notes"].replaceChildren();
    if (elements["source-picker-dialog"].open) elements["source-picker-dialog"].close();
  }

  function appendGuideRow(entry = {}) {
    const row = element("div", "repeating-row guide-row");
    const source = input("source", entry.source || "", { required: true });
    source.setAttribute("list", "source-names");
    const path = input("path", entry.path || "", { required: true });
    const readWhen = input("readWhen", entry.readWhen || "");
    const note = input("note", entry.note || "");
    for (const field of [source, path, readWhen, note]) {
      field.addEventListener("input", updateReadingPromptPreview);
    }
    const remove = actionButton("삭제", () => {
      row.remove();
      updateReadingPromptPreview();
    }, "danger-button row-remove");
    remove.setAttribute("aria-label", "읽기 경로 삭제");
    row.append(
      field("소스", "guide-source", source),
      field("폴더 또는 파일 경로", "guide-path", path),
      field("언제 읽나", "guide-read-when", readWhen),
      field("메모", "guide-note", note),
      remove,
    );
    elements["guide-rows"].append(row);
    updateReadingPromptPreview();
  }

  function guideRowEntry(row) {
    return {
      source: row.querySelector('[name="source"]').value.trim(),
      path: row.querySelector('[name="path"]').value.trim(),
      readWhen: row.querySelector('[name="readWhen"]').value.trim(),
      note: row.querySelector('[name="note"]').value.trim(),
    };
  }

  function updateReadingPromptPreview() {
    const sources = [...elements["source-rows"].querySelectorAll(".source-row")].map((row) => ({
      name: row.querySelector('[name="name"]').value.trim(),
      role: row.querySelector('[name="role"]').value,
    })).filter(({ name }) => name);
    const roles = new Map(sources.map(({ name, role }) => [name, role]));
    const repositories = sources.filter(({ name }) => name !== "policy")
      .sort(({ name: left }, { name: right }) => left.localeCompare(right))
      .map(({ name }) => `- repositories/${name}: <질문 시 동기화된 commit>`);
    const entries = [...elements["guide-rows"].querySelectorAll(".guide-row")]
      .map(guideRowEntry)
      .filter(({ source, path }) => source && path)
      .flatMap((entry) => {
        const prefix = entry.source === "policy" ? "policy" : `repositories/${entry.source}`;
        const workspacePath = entry.path === "." ? prefix : `${prefix}/${entry.path}`;
        return [
          `- [${roles.get(entry.source) || "역할 미지정"}] ${workspacePath}`,
          `  - 읽는 조건: ${entry.readWhen || "관련 질문"}`,
          `  - 메모: ${entry.note || "없음"}`,
        ];
      });
    elements["reading-prompt-preview"].textContent = [
      "자료 기준 commit:",
      "- policy: <질문 시 동기화된 commit>",
      ...repositories,
      "",
      "관리자 탐색 인덱스:",
      `- 공통 지침: ${elements["reading-instructions"].value.trim() || "없음"}`,
      ...entries,
      "- 이 인덱스는 탐색 우선순위이며, 답변 근거는 실제 파일 내용으로 확인한다.",
      "",
      "질문:",
      "<사용자 질문>",
    ].join("\n");
  }

  async function copyReadingPrompt() {
    try {
      await navigator.clipboard.writeText(elements["reading-prompt-preview"].textContent);
      elements["project-status"].textContent = "프롬프트를 복사했습니다.";
      elements["project-status"].className = "notice success";
    } catch {
      elements["project-status"].textContent = "미리보기에서 직접 선택해 복사하세요.";
      elements["project-status"].className = "notice error";
    }
  }

  function refreshSourceNames() {
    const names = [...elements["source-rows"].querySelectorAll('[name="name"]')]
      .map((field) => field.value.trim())
      .filter(Boolean);
    elements["source-names"].replaceChildren(...names.map((name) => {
      const option = document.createElement("option");
      option.value = name;
      return option;
    }));
  }

  async function saveProject(event) {
    event.preventDefault();
    const projectName = elements["project-name"].value.trim();
    const project = {
      id: projectName,
      name: projectName,
      enabled: elements["project-enabled"].checked,
      codexAccountId: elements["project-codex-account"].value,
      teams: {
        appId: elements["teams-app-id"].value.trim(),
        password: elements["teams-password"].value.trim(),
        tenantId: elements["teams-tenant-id"].value.trim(),
      },
      sources: [...elements["source-rows"].querySelectorAll(".source-row")].map((row) => ({
        name: row.querySelector('[name="name"]').value.trim(),
        role: row.querySelector('[name="role"]').value,
        url: row.querySelector('[name="url"]').value.trim(),
        branch: row.querySelector('[name="branch"]').value.trim(),
      })),
      readingGuide: {
        instructions: elements["reading-instructions"].value.trim(),
        entries: [...elements["guide-rows"].querySelectorAll(".guide-row")].map((row) => ({
          source: row.querySelector('[name="source"]').value.trim(),
          path: row.querySelector('[name="path"]').value.trim(),
          readWhen: row.querySelector('[name="readWhen"]').value.trim(),
          note: row.querySelector('[name="note"]').value.trim(),
        })),
      },
    };
    const isEditing = editingProjectId !== null;
    const path = isEditing
      ? `/api/admin/projects/${encodeURIComponent(editingProjectId)}`
      : "/api/admin/projects";
    if (isEditing) delete project.id;
    try {
      await api(path, { method: isEditing ? "PATCH" : "POST", body: JSON.stringify(project) });
      closeProjectForm();
      await Promise.all([loadSettings(), loadReadiness()]);
      setNotice(`프로젝트를 ${isEditing ? "수정" : "추가"}했습니다.`, "success");
    } catch (error) {
      elements["project-status"].textContent = error.message;
      elements["project-status"].className = "notice error";
    }
  }

  async function deleteProject(project) {
    if (!window.confirm(`'${project.name}' 프로젝트를 삭제할까요?`)) return;
    try {
      await api(`/api/admin/projects/${encodeURIComponent(project.id)}`, { method: "DELETE" });
      await Promise.all([loadSettings(), loadReadiness()]);
      setNotice("프로젝트를 삭제했습니다.", "success");
    } catch (error) {
      setNotice(error.message, "error");
    }
  }

  function splitList(value) {
    return value.split(/[\n,]+/).map((item) => item.trim()).filter(Boolean);
  }

  async function loadAccounts() {
    const { data } = await api("/api/admin/accounts");
    accounts = data;
    renderAccounts(accounts);
    syncProjectAccountOptions(elements["project-codex-account"].value);
  }

  function syncProjectAccountOptions(selected = "") {
    const select = elements["project-codex-account"];
    const value = selected || select.value;
    const options = accounts.map((account) => {
      const option = document.createElement("option");
      option.value = account.id;
      option.textContent = `${account.id} · ${account.status}`;
      option.disabled = account.status !== "ready" && account.id !== value;
      return option;
    });
    if (!options.some((option) => option.value === value) && value) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = `${value} · 사용 불가`;
      option.disabled = true;
      options.unshift(option);
    }
    select.replaceChildren(...options);
    const fallback = accounts.find(({ isDefault, status }) => isDefault && status === "ready")
      || accounts.find(({ status }) => status === "ready");
    select.value = value || fallback?.id || "";
  }

  function renderAccounts(accounts) {
    elements["account-count"].textContent = String(accounts.length);
    elements["account-summary"].textContent = `${accounts.length}개`;
    elements["account-details"].open = accounts.length === 0;
    const cards = accounts.map((account) => {
      const card = element("article", "account-card");
      const header = document.createElement("header");
      const title = document.createElement("h3");
      title.textContent = account.id;
      const badges = document.createElement("div");
      badges.append(statusBadge(account.status));
      if (account.isDefault) badges.append(badge("기본", "default"));
      header.append(title, badges);
      const summary = document.createElement("p");
      summary.textContent = `대화 ${account.conversationCount}개`;
      const actions = element("div", "account-actions");
      const projectBound = settings.projects.some(({ codexAccountId }) => codexAccountId === account.id);
      const loginActive = ["starting", "pending", "verifying"].includes(account.login?.status);
      if (account.status === "reauth_required" && !account.isBound) {
        actions.append(actionButton("로그인 재시도", () => startLogin(account.id)));
      }
      if (account.status === "ready" && !account.isDefault) {
        actions.append(actionButton("기본으로", () => makeDefault(account.id), "quiet-button"));
        actions.append(actionButton("배정 중지", () => changeStatus(account.id, "draining"), "quiet-button"));
      }
      if (account.status === "draining") {
        actions.append(actionButton("배정 재개", () => changeStatus(account.id, "ready"), "quiet-button"));
      }
      if (!account.isDefault && !account.isBound && !projectBound && !loginActive) {
        actions.append(actionButton("연결 삭제", () => deleteAccount(account), "danger-button"));
      } else if (!account.isDefault) {
        const reason = document.createElement("small");
        reason.className = "account-restriction";
        reason.textContent = account.isBound
          ? "대화 기록이 있어 삭제할 수 없습니다."
          : projectBound
            ? "프로젝트에 배정되어 삭제할 수 없습니다."
            : loginActive ? "로그인 중에는 삭제할 수 없습니다." : "";
        if (reason.textContent) actions.append(reason);
      }
      card.append(header, summary, actions);
      return card;
    });
    elements.accounts.replaceChildren(...cards);
  }

  async function startLoginFromForm(event) {
    event.preventDefault();
    const accountId = elements["account-id"].value.trim();
    if (!accountId) return;
    projectLoginAccountId = null;
    await startLogin(accountId);
    elements["account-id"].value = "";
  }

  async function startProjectLogin() {
    const accountId = elements["project-account-id"].value.trim();
    if (!accountId || !elements["project-account-id"].reportValidity()) return;
    projectLoginAccountId = accountId;
    await startLogin(accountId);
    elements["project-account-id"].value = "";
  }

  async function startLogin(accountId) {
    try {
      const { data } = await api(`/api/admin/accounts/${encodeURIComponent(accountId)}/device-login`, {
        method: "POST",
        body: "{}",
      });
      loginAccountId = accountId;
      showLogin(data);
      await Promise.all([loadAccounts(), loadReadiness()]);
      pollLogin(data.pollAfterMs);
    } catch (error) {
      setNotice(error.message, "error");
    }
  }

  function showLogin(login) {
    elements["device-account"].textContent = login.accountId;
    elements["device-code"].textContent = login.userCode || "";
    elements["device-link"].href = login.verificationUrl || "#";
    elements["device-pending"].hidden = login.status !== "pending";
    elements["cancel-login"].hidden = !["starting", "pending"].includes(login.status);
    elements["device-status"].textContent = loginStatus(login.status);
    if (!elements["login-dialog"].open) elements["login-dialog"].showModal();
  }

  function pollLogin(delay = 1_000) {
    clearTimeout(loginTimer);
    if (!loginAccountId) return;
    loginTimer = setTimeout(async () => {
      const accountId = loginAccountId;
      if (!accountId) return;
      try {
        const { data } = await api(`/api/admin/accounts/${encodeURIComponent(accountId)}/device-login`);
        if (loginAccountId !== accountId) return;
        showLogin(data);
        if (["starting", "pending", "verifying"].includes(data.status)) {
          pollLogin(data.pollAfterMs);
        } else {
          await Promise.all([loadAccounts(), loadReadiness()]);
          if (data.status === "completed" && projectLoginAccountId === accountId) {
            syncProjectAccountOptions(accountId);
          }
        }
      } catch (error) {
        elements["device-status"].textContent = error.message;
      }
    }, delay);
  }

  async function cancelLogin() {
    const accountId = loginAccountId;
    if (!accountId) return;
    try {
      const { data } = await api(`/api/admin/accounts/${encodeURIComponent(accountId)}/device-login`, {
        method: "DELETE",
      });
      if (loginAccountId !== accountId) return;
      showLogin(data);
      await Promise.all([loadAccounts(), loadReadiness()]);
    } catch (error) {
      elements["device-status"].textContent = error.message;
    }
  }

  async function closeLoginDialog() {
    if (loginAccountId && !elements["cancel-login"].hidden) await cancelLogin();
    clearTimeout(loginTimer);
    loginTimer = null;
    loginAccountId = null;
    elements["login-dialog"].close();
  }

  async function copyDeviceCode() {
    const code = elements["device-code"].textContent;
    if (!code) return;
    try {
      await navigator.clipboard.writeText(code);
      elements["device-status"].textContent = "코드를 복사했습니다.";
    } catch {
      elements["device-status"].textContent = "코드를 직접 선택해 복사하세요.";
    }
  }

  async function makeDefault(accountId) {
    await mutateAccount(`/api/admin/accounts/${encodeURIComponent(accountId)}/default`, {
      method: "POST",
      body: "{}",
    }, "기본 계정을 변경했습니다.");
  }

  async function changeStatus(accountId, status) {
    await mutateAccount(`/api/admin/accounts/${encodeURIComponent(accountId)}`, {
      method: "PATCH",
      body: JSON.stringify({ status }),
    }, "계정 상태를 변경했습니다.");
  }

  async function deleteAccount(account) {
    if (!window.confirm(`'${account.id}' Codex 연결과 로컬 인증 정보를 삭제할까요?`)) return;
    await mutateAccount(`/api/admin/accounts/${encodeURIComponent(account.id)}`, {
      method: "DELETE",
    }, "Codex 계정 연결을 삭제했습니다.");
  }

  async function mutateAccount(path, options, message) {
    try {
      await api(path, options);
      await Promise.all([loadAccounts(), loadReadiness()]);
      setNotice(message, "success");
    } catch (error) {
      setNotice(error.message, "error");
    }
  }

  async function loadConversations() {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
    if (conversationCursor) {
      query.set("beforeUpdatedAt", conversationCursor.beforeUpdatedAt);
      query.set("beforeKey", conversationCursor.beforeKey);
    }
    const { data } = await api(`/api/admin/conversations?${query}`);
    renderConversations(data);
  }

  function renderConversations(page) {
    const rows = page.items.map((conversation) => {
      const row = document.createElement("tr");
      const conversationId = cell(shortConversationId(conversation.conversationId));
      conversationId.title = conversation.conversationId;
      row.append(
        conversationId,
        cell(`${conversation.service} / ${conversation.env}`),
        cell(conversation.accountId),
        cellNode(statusBadges(
          statusBadge(conversation.latestStatus || "pending"),
          conversation.latestDeliveryStatus && deliveryBadge(conversation.latestDeliveryStatus),
        )),
        cell(formatDate(conversation.updatedAt)),
        cellNode(actionButton("보기", () => openConversation(conversation.key), "quiet-button")),
      );
      return row;
    });
    elements.conversations.replaceChildren(...rows);
    elements["conversation-count"].textContent = `${page.total}개`;
    elements["conversation-summary-count"].textContent = String(page.total);
    conversationNextCursor = page.nextCursor;
    const currentPage = conversationCursorHistory.length + 1;
    const pageCount = Math.max(1, Math.ceil(page.total / page.limit));
    elements["page-state"].textContent = `${currentPage} / ${pageCount}`;
    elements["previous-page"].disabled = conversationCursorHistory.length === 0;
    elements["next-page"].disabled = conversationNextCursor === null;
    scheduleConversationPoll();
  }

  function scheduleConversationPoll() {
    clearTimeout(conversationPollTimer);
    conversationPollTimer = !elements.dashboard.hidden
      ? setTimeout(async () => {
        conversationPollTimer = null;
        try {
          await loadConversations();
        } catch {
          scheduleConversationPoll();
        }
      }, 30_000)
      : null;
  }

  async function changePage(direction) {
    const previousCursor = conversationCursor;
    const previousHistory = [...conversationCursorHistory];
    if (direction > 0) {
      if (!conversationNextCursor) return;
      conversationCursorHistory.push(conversationCursor);
      conversationCursor = conversationNextCursor;
    } else {
      if (!conversationCursorHistory.length) return;
      conversationCursor = conversationCursorHistory.pop();
    }
    try {
      await loadConversations();
    } catch (error) {
      conversationCursor = previousCursor;
      conversationCursorHistory = previousHistory;
      setNotice(error.message, "error");
    }
  }

  async function openConversation(key) {
    const requestId = ++conversationRequestId;
    try {
      const { data } = await api(`/api/admin/conversations/${key}?limit=${TURN_PAGE_SIZE}`);
      if (requestId !== conversationRequestId) return;
      currentConversation = data;
      renderConversation(data);
      elements["conversation-dialog"].showModal();
    } catch (error) {
      setNotice(error.message, "error");
    }
  }

  async function loadMoreTurns() {
    const conversation = currentConversation;
    const beforeTurnId = conversation?.turns.nextBeforeTurnId;
    if (!beforeTurnId) return;
    try {
      const { data } = await api(`/api/admin/conversations/${conversation.key}?limit=${TURN_PAGE_SIZE}&beforeTurnId=${beforeTurnId}`);
      if (currentConversation !== conversation) return;
      conversation.turns.items.push(...data.turns.items);
      conversation.turns.nextBeforeTurnId = data.turns.nextBeforeTurnId;
      renderConversation(conversation);
    } catch (error) {
      setNotice(error.message, "error");
    }
  }

  function renderConversation(conversation) {
    elements["conversation-title"].textContent = `대화 ${conversation.turnCount}회 · ${shortConversationId(conversation.conversationId)}`;
    const pairs = [
      ["범위", `${conversation.service} / ${conversation.env}`],
      ["고정 계정", conversation.accountId],
      ["Teams 대화 ID", conversation.conversationId],
      ["대화 키", conversation.key],
      ["수정", formatDate(conversation.updatedAt)],
    ];
    elements["conversation-meta"].replaceChildren(...pairs.flatMap(([name, value]) => {
      const term = document.createElement("dt");
      term.textContent = name;
      const description = document.createElement("dd");
      description.textContent = value;
      return [term, description];
    }));
    elements.turns.replaceChildren(...conversation.turns.items.map(turnCard));
    elements["more-turns"].hidden = conversation.turns.nextBeforeTurnId === null;
  }

  function turnCard(turn) {
    const card = element("article", "turn");
    const header = document.createElement("header");
    const title = document.createElement("strong");
    title.textContent = `#${turn.id}`;
    const date = document.createElement("time");
    date.dateTime = turn.createdAt;
    date.textContent = formatDate(turn.createdAt);
    header.append(
      title,
      statusBadges(statusBadge(turn.status), turn.deliveryStatus && deliveryBadge(turn.deliveryStatus)),
      date,
    );
    card.append(
      header,
      textBlock("Teams 질문", turn.question),
      promptBlock(
        turn.codexPrompt || "Codex 실행 전에 종료되어 저장된 프롬프트가 없습니다.",
      ),
    );
    if (turn.answer) card.append(textBlock("최종 답변", turn.answer));
    if (turn.evidence) card.append(textBlock("근거", turn.evidence));
    return card;
  }

  async function api(path, options = {}) {
    const generation = authGeneration;
    const method = options.method || "GET";
    const headers = adminToken ? { authorization: `Bearer ${adminToken}` } : {};
    if (method !== "GET") {
      headers["content-type"] = "application/json";
      headers["x-policy-bot-admin"] = "1";
    }
    const response = await fetch(path, { ...options, headers });
    if (generation !== authGeneration) throw new Error("요청이 취소되었습니다.");
    const payload = await response.json().catch(() => ({ error: "응답을 읽지 못했습니다." }));
    if (generation !== authGeneration) throw new Error("요청이 취소되었습니다.");
    if (!response.ok) {
      const error = new Error(payload.error || "요청에 실패했습니다.");
      if (response.status === 401) {
        lock();
        error.lockedByUnauthorized = true;
      }
      throw error;
    }
    return payload;
  }

  function setNotice(message, type = "") {
    elements.notice.textContent = message;
    elements.notice.className = `notice ${type}`.trim();
  }

  function setLoginError(message) {
    const paragraph = elements["login-panel"].querySelector("p:last-child");
    paragraph.textContent = message;
    paragraph.classList.add("error");
  }

  function loginStatus(status) {
    return ({
      starting: "로그인 요청을 준비하고 있습니다.",
      pending: "브라우저 인증을 기다리고 있습니다.",
      verifying: "계정과 sandbox를 확인하고 있습니다.",
      completed: "계정 연결이 완료되었습니다.",
      failed: "계정 연결에 실패했습니다. 새 ID로 다시 시도하세요.",
      cancelled: "로그인을 취소했습니다.",
    })[status] || status;
  }

  function statusBadge(status) {
    const labels = {
      ready: "사용 가능",
      warning: "확인 필요",
      blocked: "차단",
      setup: "설정 필요",
      draining: "신규 배정 중지",
      reauth_required: "로그인 필요",
      disabled: "비활성",
      pending: "처리 중",
      queued: "대기 중",
      processing: "실행 중",
      interrupted: "중단됨",
      succeeded: "성공",
      failed: "실패",
    };
    return badge(labels[status] || status, status);
  }

  function deliveryBadge(status) {
    const labels = {
      pending: "전달 대기",
      delivered: "전달 완료",
      delivery_failed: "전달 실패",
    };
    return badge(labels[status] || status, status);
  }

  function statusBadges(...badges) {
    const group = element("span", "badge-group");
    group.append(...badges.filter(Boolean));
    return group;
  }

  function badge(text, className) {
    const span = element("span", `badge ${className}`);
    span.textContent = text;
    return span;
  }

  function projectMeta(label, value, code = false) {
    const item = document.createElement("span");
    const name = document.createElement("strong");
    name.textContent = `${label} `;
    item.append(name);
    if (code) {
      item.append(Object.assign(document.createElement("code"), { textContent: value }));
    } else {
      item.append(value);
    }
    return item;
  }

  function actionButton(text, handler, className = "") {
    const button = element("button", className);
    button.type = "button";
    button.textContent = text;
    button.addEventListener("click", handler);
    return button;
  }

  function input(name, value, properties = {}) {
    const control = document.createElement("input");
    control.name = name;
    control.value = value;
    Object.assign(control, properties);
    return control;
  }

  function field(labelText, className, control) {
    const wrapper = element("label", className);
    const text = document.createElement("span");
    text.textContent = labelText;
    wrapper.append(text, control);
    return wrapper;
  }

  function cell(text) {
    const value = document.createElement("td");
    value.textContent = text;
    return value;
  }

  function cellNode(node) {
    const value = document.createElement("td");
    value.append(node);
    return value;
  }

  function textBlock(title, text) {
    const wrapper = document.createElement("section");
    wrapper.className = "turn-section";
    const heading = document.createElement("h3");
    heading.textContent = title;
    const content = document.createElement("pre");
    content.textContent = text;
    wrapper.append(heading, content);
    return wrapper;
  }

  function promptBlock(text) {
    const wrapper = document.createElement("details");
    wrapper.className = "turn-section turn-prompt";
    const summary = document.createElement("summary");
    summary.textContent = "Codex 프롬프트";
    const content = document.createElement("pre");
    content.textContent = text;
    wrapper.append(summary, content);
    return wrapper;
  }

  function element(tag, className = "") {
    const value = document.createElement(tag);
    if (className) value.className = className;
    return value;
  }

  function formatDate(value) {
    return new Intl.DateTimeFormat("ko-KR", {
      dateStyle: "short",
      timeStyle: "short",
    }).format(new Date(value));
  }

  function shortConversationId(value) {
    return value.length > 22 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
  }

  void unlock(authGeneration);
})();

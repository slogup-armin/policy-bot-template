(() => {
  "use strict";

  const PAGE_SIZE = 25;
  const TURN_PAGE_SIZE = 50;
  const ids = [
    "admin-token", "close-conversation", "connection-state", "conversation-count", "conversation-dialog",
    "conversation-filter", "conversation-meta", "conversations", "dashboard", "detail-status", "detail-title",
    "login-form", "login-panel", "logout-button", "more-turns", "next-page", "notice", "page-state",
    "previous-page", "project-filter", "refresh-button", "turns",
  ];
  const elements = Object.fromEntries(ids.map((id) => [id, document.getElementById(id)]));

  let adminToken = "";
  let authGeneration = 0;
  let conversationCursor = null;
  let conversationNextCursor = null;
  let conversationCursorHistory = [];
  let conversationPollTimer = null;
  let conversationRequestId = 0;
  let currentConversation = null;
  let projects = [];
  let selectedKey = null;

  elements["login-form"].addEventListener("submit", async (event) => {
    event.preventDefault();
    authGeneration += 1;
    const generation = authGeneration;
    adminToken = elements["admin-token"].value;
    elements["admin-token"].value = "";
    await unlock(generation);
  });
  elements["logout-button"].addEventListener("click", lock);
  elements["refresh-button"].addEventListener("click", refresh);
  elements["conversation-filter"].addEventListener("submit", (event) => {
    event.preventDefault();
    conversationCursor = null;
    conversationNextCursor = null;
    conversationCursorHistory = [];
    selectedKey = null;
    showEmpty();
    void loadConversations().catch((error) => setNotice(error.message, "error"));
  });
  elements["previous-page"].addEventListener("click", () => void changePage(-1));
  elements["next-page"].addEventListener("click", () => void changePage(1));
  elements["more-turns"].addEventListener("click", loadMoreTurns);
  elements["close-conversation"].addEventListener("click", () => elements["conversation-dialog"].close());
  elements["conversation-dialog"].addEventListener("cancel", (event) => {
    event.preventDefault();
    elements["conversation-dialog"].close();
  });
  elements["conversation-dialog"].addEventListener("close", () => {
    conversationRequestId += 1;
    currentConversation = null;
  });

  async function unlock(generation) {
    try {
      await loadSettings();
      await loadConversations();
      if (generation !== authGeneration) return;
      elements["login-panel"].hidden = true;
      elements.dashboard.hidden = false;
      elements["logout-button"].hidden = !adminToken;
      elements["connection-state"].textContent = "연결됨";
      elements["connection-state"].classList.add("connected");
      scheduleConversationPoll();
      setNotice("연결됨", "success");
    } catch (error) {
      if (generation !== authGeneration) {
        if (error.lockedByUnauthorized) setLoginError(error.message);
        return;
      }
      lock();
      setLoginError(error.message);
    }
  }

  function lock() {
    authGeneration += 1;
    adminToken = "";
    clearTimeout(conversationPollTimer);
    conversationPollTimer = null;
    conversationCursor = null;
    conversationNextCursor = null;
    conversationCursorHistory = [];
    currentConversation = null;
    conversationRequestId += 1;
    selectedKey = null;
    projects = [];
    elements["admin-token"].value = "";
    elements.dashboard.hidden = true;
    elements["login-panel"].hidden = false;
    elements["logout-button"].hidden = true;
    elements["connection-state"].textContent = "잠김";
    elements["connection-state"].classList.remove("connected");
    elements.conversations.replaceChildren();
    elements["conversation-count"].textContent = "";
    elements["page-state"].textContent = "";
    elements["conversation-meta"].replaceChildren();
    elements["turns"].replaceChildren();
    elements["project-filter"].replaceChildren(new Option("전체 프로젝트", ""));
    elements["more-turns"].hidden = true;
    elements["detail-title"].textContent = "";
    elements["detail-status"].replaceChildren();
    if (elements["conversation-dialog"].open) elements["conversation-dialog"].close();
    showEmpty();
  }

  async function refresh() {
    try {
      await loadSettings();
      await loadConversations();
      if (currentConversation) await openConversation(currentConversation.key);
      setNotice("새로고침 완료", "success");
    } catch (error) {
      setNotice(error.message, "error");
    }
  }

  async function loadSettings() {
    const { data } = await api("/api/admin/settings");
    projects = data.projects || [];
    renderProjectFilter();
  }

  function renderProjectFilter() {
    const selected = elements["project-filter"].value;
    const options = [new Option("전체 프로젝트", "")];
    for (const project of [...projects].sort((left, right) => left.id.localeCompare(right.id))) {
      options.push(new Option(project.id, project.id));
    }
    elements["project-filter"].replaceChildren(...options);
    elements["project-filter"].value = projects.some(({ id }) => id === selected) ? selected : "";
  }

  async function loadConversations() {
    const query = new URLSearchParams({ limit: String(PAGE_SIZE) });
    const project = projects.find(({ id }) => id === elements["project-filter"].value);
    if (project?.scope?.service) query.set("service", project.scope.service);
    if (project?.scope?.env) query.set("env", project.scope.env);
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
      row.dataset.key = conversation.key;
      row.tabIndex = 0;
      row.setAttribute("aria-label", `${conversation.conversationId} 대화 열기`);
      if (conversation.key === selectedKey) row.className = "selected";
      const project = projectFor(conversation);
      row.addEventListener("click", (event) => {
        if (!event.target.closest("button")) void openConversation(conversation.key);
      });
      row.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          void openConversation(conversation.key);
        }
      });
      const conversationButton = document.createElement("button");
      conversationButton.type = "button";
      conversationButton.className = "table-link";
      conversationButton.textContent = shortConversationId(conversation.conversationId);
      conversationButton.title = conversation.conversationId;
      conversationButton.addEventListener("click", () => void openConversation(conversation.key));
      row.append(
        cell(project?.id || `${conversation.service} / ${conversation.env}`),
        cellNode(conversationButton),
        cellNode(statusBadges(
          statusBadge(conversation.latestStatus || "pending"),
          conversation.latestDeliveryStatus && deliveryBadge(conversation.latestDeliveryStatus),
        )),
        cell(String(conversation.turnCount)),
        cell(formatDate(conversation.updatedAt)),
      );
      return row;
    });
    if (!rows.length) {
      const row = document.createElement("tr");
      const empty = document.createElement("td");
      empty.colSpan = 5;
      empty.className = "empty-state";
      empty.textContent = "대화 기록이 없습니다.";
      row.append(empty);
      rows.push(row);
    }
    elements.conversations.replaceChildren(...rows);
    elements["conversation-count"].textContent = `${page.total}개`;
    conversationNextCursor = page.nextCursor;
    const pageNumber = conversationCursorHistory.length + 1;
    const pageCount = Math.max(1, Math.ceil(page.total / page.limit));
    elements["page-state"].textContent = `${pageNumber} / ${pageCount}`;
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
      selectedKey = null;
      showEmpty();
      await loadConversations();
    } catch (error) {
      conversationCursor = previousCursor;
      conversationCursorHistory = previousHistory;
      setNotice(error.message, "error");
    }
  }

  async function openConversation(key) {
    selectedKey = key;
    for (const row of elements.conversations.querySelectorAll("tr")) {
      row.classList.toggle("selected", row.dataset.key === key);
    }
    const requestId = ++conversationRequestId;
    try {
      const { data } = await api(`/api/admin/conversations/${key}?limit=${TURN_PAGE_SIZE}`);
      if (requestId !== conversationRequestId) return;
      currentConversation = data;
      renderConversation(data);
      if (!elements["conversation-dialog"].open) elements["conversation-dialog"].showModal();
    } catch (error) {
      if (requestId === conversationRequestId) setNotice(error.message, "error");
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
    const project = projectFor(conversation);
    elements["detail-title"].textContent = `대화 ${conversation.turnCount}회 · ${shortConversationId(conversation.conversationId)}`;
    elements["detail-status"].replaceChildren(statusBadge(conversation.latestStatus || "pending"),
      conversation.latestDeliveryStatus && deliveryBadge(conversation.latestDeliveryStatus));
    const pairs = [
      ["프로젝트", project?.id || "확인 불가"],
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

  function showEmpty() {
    currentConversation = null;
    conversationRequestId += 1;
    if (elements["conversation-dialog"].open) elements["conversation-dialog"].close();
    elements["detail-title"].textContent = "";
    elements["detail-status"].replaceChildren();
    elements["conversation-meta"].replaceChildren();
    elements.turns.replaceChildren();
    elements["more-turns"].hidden = true;
  }

  function turnCard(turn) {
    const card = document.createElement("article");
    card.className = "turn";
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
    if (turn.error) {
      if (turn.errorDescription) {
        const explanation = textBlock("상황 설명", turn.errorDescription);
        explanation.classList.add("turn-error");
        card.append(explanation);
      }
      const error = textBlock("원본 오류", turn.error);
      error.classList.add("turn-error");
      card.append(error);
    }
    if (turn.answer) card.append(textBlock("최종 답변", turn.answer));
    if (turn.evidence) card.append(textBlock("근거", turn.evidence));
    return card;
  }

  function projectFor(conversation) {
    return projects.find(({ scope }) => scope?.service === conversation.service
      && scope?.env === conversation.env);
  }

  async function api(path) {
    const generation = authGeneration;
    const headers = adminToken ? { authorization: `Bearer ${adminToken}` } : {};
    const response = await fetch(path, { headers });
    if (generation !== authGeneration) throw new Error("요청이 취소되었습니다.");
    const payload = await response.json().catch(() => ({ error: "응답을 읽지 못했습니다." }));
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

  function statusBadge(status) {
    const labels = {
      pending: "처리 중", queued: "대기 중", processing: "실행 중", interrupted: "중단됨",
      succeeded: "성공", failed: "실패",
    };
    return badge(labels[status] || status, status);
  }

  function deliveryBadge(status) {
    const labels = { pending: "전달 대기", delivered: "전달 완료", delivery_failed: "전달 실패" };
    return badge(labels[status] || status, status);
  }

  function statusBadges(...badges) {
    const group = document.createElement("span");
    group.className = "badge-group";
    group.append(...badges.filter(Boolean));
    return group;
  }

  function badge(text, className) {
    const span = document.createElement("span");
    span.className = `badge ${className}`;
    span.textContent = text;
    return span;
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

  function formatDate(value) {
    return new Intl.DateTimeFormat("ko-KR", { dateStyle: "short", timeStyle: "short" })
      .format(new Date(value));
  }

  function shortConversationId(value) {
    return value.length > 22 ? `${value.slice(0, 10)}…${value.slice(-8)}` : value;
  }

  void unlock(authGeneration);
})();

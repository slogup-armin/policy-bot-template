(() => {
  "use strict";

  const PAGE_SIZE = 25;
  const TURN_PAGE_SIZE = 50;
  const elements = Object.fromEntries([
    "account-form", "account-id", "accounts", "admin-token", "cancel-login", "close-conversation",
    "close-login", "connection-state", "conversation-count", "conversation-dialog",
    "conversation-meta", "conversation-title", "conversations", "copy-code", "dashboard",
    "device-account", "device-code", "device-link", "device-pending", "device-status", "login-dialog",
    "login-form", "login-panel", "logout-button", "more-turns", "next-page", "notice", "page-state",
    "previous-page", "refresh-button", "turns",
  ].map((id) => [id, document.getElementById(id)]));

  let adminToken = "";
  let authGeneration = 0;
  let conversationCursor = null;
  let conversationNextCursor = null;
  let conversationCursorHistory = [];
  let conversationRequestId = 0;
  let currentConversation = null;
  let loginAccountId = null;
  let loginTimer = null;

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

  async function unlock(generation) {
    try {
      await refresh();
      if (generation !== authGeneration) return;
      elements["login-panel"].hidden = true;
      elements.dashboard.hidden = false;
      elements["logout-button"].hidden = false;
      elements["connection-state"].textContent = "연결됨";
      elements["connection-state"].classList.add("connected");
      setNotice("운영 데이터에 연결했습니다.", "success");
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
    loginTimer = null;
    loginAccountId = null;
    elements["admin-token"].value = "";
    elements["account-id"].value = "";
    elements.dashboard.hidden = true;
    elements["login-panel"].hidden = false;
    elements["logout-button"].hidden = true;
    elements["connection-state"].textContent = "잠김";
    elements["connection-state"].classList.remove("connected");
    elements.accounts.replaceChildren();
    elements.conversations.replaceChildren();
    elements["conversation-count"].textContent = "";
    elements["page-state"].textContent = "";
    elements.notice.textContent = "";
    elements["conversation-title"].textContent = "";
    elements["conversation-meta"].replaceChildren();
    elements.turns.replaceChildren();
    elements["more-turns"].hidden = true;
    elements["device-account"].textContent = "";
    elements["device-code"].textContent = "";
    elements["device-status"].textContent = "";
    elements["device-link"].removeAttribute("href");
    elements["device-pending"].hidden = true;
    elements["cancel-login"].hidden = true;
    if (elements["login-dialog"].open) elements["login-dialog"].close();
    if (elements["conversation-dialog"].open) elements["conversation-dialog"].close();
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
    await Promise.all([loadAccounts(), loadConversations()]);
  }

  async function loadAccounts() {
    const { data } = await api("/api/admin/accounts");
    renderAccounts(data);
  }

  function renderAccounts(accounts) {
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
      summary.textContent = `고정 대화 ${account.conversationCount}개`;
      const actions = element("div", "account-actions");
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
      card.append(header, summary, actions);
      return card;
    });
    elements.accounts.replaceChildren(...cards);
  }

  async function startLoginFromForm(event) {
    event.preventDefault();
    const accountId = elements["account-id"].value.trim();
    if (!accountId) return;
    await startLogin(accountId);
    elements["account-id"].value = "";
  }

  async function startLogin(accountId) {
    try {
      const { data } = await api(`/api/admin/accounts/${encodeURIComponent(accountId)}/device-login`, {
        method: "POST",
        body: "{}",
      });
      loginAccountId = accountId;
      showLogin(data);
      await loadAccounts();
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
          await loadAccounts();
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
      await loadAccounts();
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

  async function mutateAccount(path, options, message) {
    try {
      await api(path, options);
      await loadAccounts();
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
      row.append(
        cell(conversation.conversationId),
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
    elements["conversation-count"].textContent = `총 ${page.total}개`;
    conversationNextCursor = page.nextCursor;
    const currentPage = conversationCursorHistory.length + 1;
    const pageCount = Math.max(1, Math.ceil(page.total / page.limit));
    elements["page-state"].textContent = `${currentPage} / ${pageCount}`;
    elements["previous-page"].disabled = conversationCursorHistory.length === 0;
    elements["next-page"].disabled = conversationNextCursor === null;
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
    elements["conversation-title"].textContent = conversation.conversationId;
    const pairs = [
      ["범위", `${conversation.service} / ${conversation.env}`],
      ["고정 계정", conversation.accountId],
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
    card.append(header, textBlock("질문", turn.question));
    if (turn.answer) card.append(textBlock("답변", turn.answer));
    return card;
  }

  async function api(path, options = {}) {
    const generation = authGeneration;
    const method = options.method || "GET";
    const headers = { authorization: `Bearer ${adminToken}` };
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
      draining: "신규 배정 중지",
      reauth_required: "로그인 필요",
      disabled: "비활성",
      pending: "처리 중",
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

  function actionButton(text, handler, className = "") {
    const button = element("button", className);
    button.type = "button";
    button.textContent = text;
    button.addEventListener("click", handler);
    return button;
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
    const wrapper = document.createElement("div");
    const heading = document.createElement("h3");
    heading.textContent = title;
    const content = document.createElement("pre");
    content.textContent = text;
    wrapper.append(heading, content);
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
})();

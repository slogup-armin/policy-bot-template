import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

test("대화 모달을 닫은 뒤 새로고침해도 모달을 다시 열지 않는다", async () => {
  const elements = Object.fromEntries([
    "admin-token", "close-conversation", "connection-state", "conversation-count", "conversation-dialog",
    "conversation-filter", "conversation-meta", "conversations", "dashboard", "detail-status", "detail-title",
    "login-form", "login-panel", "logout-button", "more-turns", "next-page", "notice", "page-state",
    "previous-page", "project-filter", "refresh-button", "turns",
  ].map((id) => [id, new FakeElement(id)]));
  elements.dashboard.hidden = true;
  const conversation = {
    key: "a".repeat(64),
    conversationId: "conversation-1",
    service: "service",
    env: "dev",
    turnCount: 1,
    updatedAt: "2026-09-04T00:00:00.000Z",
    latestStatus: "succeeded",
    latestDeliveryStatus: "delivered",
  };
  let detailCalls = 0;
  const context = {
    document: new FakeDocument(elements),
    Option: class {
      constructor(text, value) {
        this.textContent = text;
        this.value = value;
      }
    },
    fetch: async (url) => {
      const path = String(url);
      const data = path.endsWith("/settings")
        ? { projects: [{ id: "project", enabled: true, scope: { service: "service", env: "dev" } }] }
        : path.includes("/api/admin/conversations/")
          ? (detailCalls += 1, {
            ...conversation,
            accountId: "default",
            turns: { items: [], nextBeforeTurnId: null },
          })
          : { items: [conversation], total: 1, limit: 25, nextCursor: null };
      return { ok: true, status: 200, async json() { return { data }; } };
    },
    setTimeout: () => 1,
    clearTimeout: () => {},
    console,
    Intl,
    URLSearchParams,
  };
  const source = await readFile(new URL("../public/conversations.js", import.meta.url), "utf8");
  vm.runInNewContext(source, context, { filename: "public/conversations.js" });

  await settle();
  await elements.conversations.children[0].dispatch("click");
  await settle();
  assert.equal(elements["conversation-dialog"].open, true);

  await elements["close-conversation"].dispatch("click");
  assert.equal(elements["conversation-dialog"].open, false);
  await elements["refresh-button"].dispatch("click");
  await settle();

  assert.equal(elements["conversation-dialog"].open, false);
  assert.equal(detailCalls, 1);
});

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

class FakeDocument {
  constructor(elements) {
    this.elements = elements;
  }

  getElementById(id) {
    return this.elements[id];
  }

  createElement(tagName) {
    return new FakeElement("", tagName);
  }
}

class FakeElement {
  constructor(id = "", tagName = "div") {
    this.id = id;
    this.tagName = tagName;
    this.children = [];
    this.listeners = new Map();
    this.dataset = {};
    this.className = "";
    this.classList = {
      toggle: (name, enabled) => {
        const classes = new Set(this.className.split(/\s+/u).filter(Boolean));
        if (enabled) classes.add(name);
        else classes.delete(name);
        this.className = [...classes].join(" ");
      },
      add: (name) => { this.className = `${this.className} ${name}`.trim(); },
      remove: (name) => { this.className = this.className.split(/\s+/u).filter((value) => value !== name).join(" "); },
    };
    this.hidden = false;
    this.open = false;
    this.value = "";
    this.textContent = "";
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  dispatch(type, event = {}) {
    const listeners = this.listeners.get(type) || [];
    return Promise.all(listeners.map((listener) => listener({ target: this, preventDefault() {}, ...event })));
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
  }

  querySelectorAll(selector) {
    if (selector !== "tr") return [];
    return this.children.filter(({ tagName }) => tagName === "tr");
  }

  setAttribute() {}

  closest() {
    return null;
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
    void this.dispatch("close");
  }
}

import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { createWorkspaceState } from "../src/runtime/workspace-state.js";
import { bindApplicationEvents } from "../src/runtime/application-events.js";
import { initializeAppShell } from "../src/shell/bootstrap.js";
import { queryAppDom } from "../src/shell/dom-bindings.js";
import { createApiClient, resolveApiBase } from "../src/shell/api.js";
import { createFeedbackShell } from "../src/shell/feedback.js";
import { createPreferencesShell } from "../src/shell/preferences.js";
import {
  FakeDocument,
  FakeElement,
  findByText,
  nextTicks,
} from "./support/fake-dom.mjs";

const originalCustomEvent = globalThis.CustomEvent;

afterEach(() => {
  if (originalCustomEvent === undefined) delete globalThis.CustomEvent;
  else globalThis.CustomEvent = originalCustomEvent;
});

class TestEventTarget {
  constructor() {
    this.listeners = new Map();
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.set(
      type,
      (this.listeners.get(type) || []).filter((value) => value !== listener),
    );
  }

  async emit(type, values = {}) {
    const event = {
      type,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      target: this,
      ...values,
    };
    for (const listener of [...(this.listeners.get(type) || [])]) {
      await listener(event);
    }
    return event;
  }

  dispatchEvent(event) {
    return this.emit(event.type, event);
  }
}

class TestDocument extends FakeDocument {
  constructor(...roots) {
    super(...roots);
    this.listeners = new Map();
    this.activeElement = null;
    this.body = roots.find((root) => root.tagName === "BODY") || roots[0];
    const properties = new Map();
    this.documentElement = {
      dataset: {},
      style: {
        getPropertyValue: (name) => properties.get(name) || "",
        setProperty: (name, value) => properties.set(name, String(value)),
      },
    };
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    this.listeners.set(
      type,
      (this.listeners.get(type) || []).filter((value) => value !== listener),
    );
  }

  async emit(type, values = {}) {
    const event = {
      type,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.propagationStopped = true;
      },
      target: this,
      ...values,
    };
    for (const listener of [...(this.listeners.get(type) || [])]) {
      await listener(event);
    }
    return event;
  }

  dispatchEvent(event) {
    return this.emit(event.type, event);
  }
}

function element(id, tagName = "div") {
  const value = new FakeElement(tagName);
  value.id = id;
  value.setAttribute("id", id);
  value.focus = function focus() {
    this.focused = true;
    if (this.ownerDocument) this.ownerDocument.activeElement = this;
  };
  value.contains = function contains(candidate) {
    return candidate === this || this.querySelectorAll("*").includes(candidate);
  };
  return value;
}

function attachDocument(document, ...values) {
  for (const value of values) {
    value.ownerDocument = document;
    for (const child of value.children) attachDocument(document, child);
  }
}

function storage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    getItem: (key) => values.get(key) ?? null,
    removeItem: (key) => values.delete(key),
    setItem: (key, value) => values.set(key, String(value)),
    values,
  };
}

function jsonResponse(payload, options = {}) {
  return {
    ok: options.ok ?? true,
    status: options.status ?? 200,
    statusText: options.statusText ?? "OK",
    text: async () =>
      options.raw === undefined ? JSON.stringify(payload) : options.raw,
  };
}

function createWorkspaceHarness() {
  let entity = { status: "idle" };
  let account = { signedIn: { id: "alexey" }, scope: { id: "grace" } };
  const snapshots = {
    docs: { source: "docs", state: "loading" },
    quality: { source: "quality", loaded: false },
    recurring: { source: "recurring", loaded: false },
    work: { source: "work", loaded: false },
  };
  const state = createWorkspaceState({
    emptyOperationsDocsSnapshot: () => snapshots.docs,
    emptyOperationsQualitySnapshot: () => snapshots.quality,
    emptyOperationsRecurringSnapshot: () => snapshots.recurring,
    emptyOperationsWorkSnapshot: () => snapshots.work,
    getAccountIdentityState: () => account,
    getWorkspaceEntityState: () => entity,
    setWorkspaceEntityState: (value) => {
      entity = value;
    },
  });
  return {
    get account() {
      return account;
    },
    set account(value) {
      account = value;
    },
    get entity() {
      return entity;
    },
    snapshots,
    state,
  };
}

function createPreferenceHarness(options = {}) {
  const body = element("body", "body");
  const sidebar = element("sidebar", "aside");
  const sidebarButton = element("sidebar-action", "button");
  sidebarButton.offsetParent = sidebar;
  sidebar.append(sidebarButton);
  const sidebarScrim = element("sidebar-scrim");
  const mobileMenuButton = element("mobile-menu-button", "button");
  const pageShell = element("page-shell", "main");
  const sidebarExpandButton = element("sidebar-expand-button", "button");
  const themeToggleButton = element("theme-toggle-button", "button");
  const themeLabel = new FakeElement("span");
  themeLabel.className = "settings-theme-label";
  themeToggleButton.append(themeLabel);
  const document = new TestDocument(
    body,
    sidebar,
    sidebarScrim,
    mobileMenuButton,
    pageShell,
    sidebarExpandButton,
    themeToggleButton,
  );
  attachDocument(document, ...document.roots);
  const media = { matches: Boolean(options.mobile) };
  const store = storage(options.storage);
  const shell = createPreferencesShell({
    body,
    documentRef: document,
    HTMLElementClass: FakeElement,
    matchMedia: () => media,
    mobileMenuButton,
    pageShell,
    sidebar,
    sidebarExpandButton,
    sidebarScrim,
    storage: store,
    themeToggleButton,
  });
  return {
    body,
    document,
    media,
    mobileMenuButton,
    pageShell,
    shell,
    sidebar,
    sidebarButton,
    sidebarExpandButton,
    sidebarScrim,
    store,
    themeLabel,
    themeToggleButton,
  };
}

function createFeedbackHarness() {
  const ids = [
    "confirm-modal",
    "confirm-message",
    "confirm-backdrop",
    "confirm-ok",
    "confirm-cancel",
    "undo-toast",
    "undo-toast-text",
    "undo-toast-button",
  ];
  const values = Object.fromEntries(
    ids.map((id) => [id, element(id, id.includes("button") ? "button" : "div")]),
  );
  values["confirm-modal"].hidden = true;
  values["undo-toast"].hidden = true;
  const body = element("body", "body");
  const document = new TestDocument(body, ...Object.values(values));
  attachDocument(document, ...document.roots);
  const timers = [];
  const cleared = [];
  const shell = createFeedbackShell({
    clearTimeoutImpl: (id) => cleared.push(id),
    documentRef: document,
    HTMLElementClass: FakeElement,
    labelizeWorkValue: (value) =>
      String(value || "").replace(/^./, (letter) => letter.toUpperCase()),
    requestAnimationFrameImpl: (callback) => callback(),
    setTimeoutImpl: (callback, delay) => {
      const timer = { callback, delay };
      timers.push(timer);
      return timer;
    },
  });
  return { cleared, document, shell, timers, values };
}

function createBindingDom() {
  const names = [
    "lintOpenButton",
    "lintBackdrop",
    "lintModalClose",
    "knowledgeStatusButton",
    "helpBackdrop",
    "helpClose",
    "helpButton",
    "taskPanelClose",
    "taskModalBackdrop",
    "cardPanelClose",
    "cardModalBackdrop",
    "mobileMenuButton",
    "sidebarCloseButton",
    "sidebarScrim",
    "sidebarCollapseButton",
    "sidebarExpandButton",
    "themeToggleButton",
    "changesSaveAll",
    "changesDiscardAll",
    "historyButton",
    "historyClose",
    "historyBackdrop",
    "clearFiltersButton",
    "editorSaveButton",
    "editorDiscardButton",
    "viewToggleButton",
    "docMenuButton",
    "documentTitle",
    "editor",
    "searchForm",
    "searchInput",
    "filtersSection",
    "domainFilter",
    "typeFilter",
    "systemFilter",
    "tagFilter",
    "newDocForm",
    "cancelCreateButton",
    "diffBackdrop",
    "diffClose",
    "lightbox",
    "quickNavBackdrop",
    "quickNavInput",
  ];
  const dom = Object.fromEntries(names.map((name) => [name, element(name, "button")]));
  dom.body = element("body", "body");
  dom.changesSection = element("changes-section");
  dom.helpModal = element("help-modal");
  dom.diffModal = element("diff-modal");
  dom.lightbox = element("lightbox");
  dom.quickNavInput = element("quick-nav-input", "input");
  dom.searchInput = element("search-input", "input");
  dom.editor = element("editor", "textarea");
  dom.documentTitle = element("document-title", "input");
  dom.workspaceNavButtons = [element("home-nav", "button")];
  dom.workspaceNavButtons[0].dataset.workspaceTarget = "tasks";
  const inventoryNav = element("inventory-nav", "button");
  inventoryNav.dataset.workspaceView = "inventory";
  inventoryNav.setAttribute("href", "/inventory");
  dom.workspaceNavButtons.push(inventoryNav);
  dom.tasksNavSectionButtons = [element("cards-nav", "button")];
  dom.tasksNavSectionButtons[0].dataset.tasksSection = "cards";
  dom.helpModal.hidden = true;
  dom.diffModal.hidden = true;
  dom.lightbox.hidden = true;
  dom.filtersSection.open = false;
  return dom;
}

describe("runtime and shell production behavior", () => {
  test("resolves and executes authenticated JSON API requests with stable failures", async () => {
    const metaDocument = {
      querySelector: () => ({ content: " https://api.example.test/base " }),
    };
    assert.equal(
      resolveApiBase({
        documentRef: metaDocument,
        windowRef: { location: { origin: "https://ignored.test" } },
      }),
      "https://api.example.test/base",
    );
    assert.equal(
      resolveApiBase({
        documentRef: { querySelector: () => null },
        windowRef: { location: { origin: "https://portal.test" } },
      }),
      "https://portal.test",
    );

    const calls = [];
    const store = storage({ dataops_token: "secret-token" });
    const client = createApiClient({
      apiBase: "https://portal.test",
      fetchImpl: async (url, options) => {
        calls.push({ url: String(url), options });
        return jsonResponse({ ok: true });
      },
      storage: store,
    });
    assert.equal(String(client.apiUrl("/api/tasks")), "https://portal.test/api/tasks");
    assert.deepEqual(await client.request(client.apiUrl("/api/tasks")), { ok: true });
    assert.equal(calls[0].options.headers.Authorization, "Bearer secret-token");
    assert.equal(calls[0].options.headers["content-type"], "application/json");

    const explicit = createApiClient({
      apiBase: "https://portal.test",
      fetchImpl: async (_url, options) => {
        assert.equal(options.headers.Authorization, "Bearer explicit");
        return jsonResponse(null, { raw: "" });
      },
      storage: store,
    });
    assert.deepEqual(
      await explicit.request(new URL("/api", "https://portal.test"), {
        headers: { Authorization: "Bearer explicit" },
      }),
      {},
    );

    for (const [response, message, status] of [
      [jsonResponse(null, { raw: "html" }), "Unexpected non-JSON API response", 200],
      [jsonResponse(null, { ok: false, raw: "bad", status: 502, statusText: "Bad Gateway" }), "HTTP 502 Bad Gateway", 502],
      [jsonResponse({ error: "Denied", code: "role_denied" }, { ok: false, status: 403 }), "Denied", 403],
    ]) {
      const failing = createApiClient({
        apiBase: "https://portal.test",
        fetchImpl: async () => response,
        storage: storage(),
      });
      await assert.rejects(
        failing.request(new URL("/api", "https://portal.test")),
        (error) => error.message === message && error.status === status,
      );
    }
  });

  test("keeps all workspace surface adapters synchronized without duplicating state", () => {
    const harness = createWorkspaceHarness();
    const { state, snapshots } = harness;
    assert.equal(state.workSnapshot, snapshots.work);
    assert.equal(state.workModelState.workSnapshot, snapshots.work);
    assert.equal(state.tasksSurfaceState.recurringSnapshot, snapshots.recurring);
    assert.equal(state.docsSnapshot, snapshots.docs);
    assert.equal(state.workModelState.docsSnapshot, snapshots.docs);
    assert.deepEqual(state.knowledgeState.allDocuments, []);
    assert.equal(state.documentState.hasDraft, false);

    const work = { loaded: true, tasks: [{ id: "task-1" }] };
    const quality = { loaded: true, findings: [{ id: "finding-1" }] };
    state.workModelState.workSnapshot = work;
    state.qualitySnapshot = quality;
    assert.equal(state.workDetailState.workSnapshot, work);
    assert.equal(state.tasksSurfaceState.qualitySnapshot, quality);

    const docs = { state: "unavailable", error: "docs down", status: 503 };
    state.docsSnapshot = docs;
    assert.equal(state.workModelState.docsSnapshot, docs);

    const filters = { severity: "error" };
    state.qualityFiltersState.value = filters;
    state.activeTasksSection = "cards";
    state.activeWorkspaceView = "tasks";
    assert.equal(state.qualityFilters, filters);
    assert.equal(state.activeTasksSection, "cards");
    assert.equal(state.activeWorkspaceView, "tasks");

    const entity = { status: "ready", id: "task-1" };
    state.workDetailState.workspaceEntity = entity;
    assert.equal(harness.entity, entity);
    assert.equal(state.workDetailState.workspaceEntity, entity);

    const nextAccount = { signedIn: { id: "alexey" }, scope: { id: "valeriia" } };
    harness.account = nextAccount;
    assert.equal(state.workModelState.accountIdentity, nextAccount);
  });

  test("initializes shell preferences before routing and exposes a controlled work refresh", async () => {
    const calls = [];
    let resolveDocuments;
    const documentsReady = new Promise((resolve) => {
      resolveDocuments = resolve;
    });
    const windowRef = {};
    const result = initializeAppShell({
      loadDocuments: () => {
        calls.push("load-documents");
        return documentsReady;
      },
      navigationShell: {
        initializeRouting: (ready) => {
          assert.equal(ready, documentsReady);
          calls.push("routing");
        },
      },
      refreshChangesPanel: () => calls.push("changes"),
      refreshKnowledgeStatus: () => calls.push("git"),
      refreshOperationsWorkSnapshot: async (options) => {
        calls.push(`work:${options.background}`);
        return "refreshed";
      },
      refreshUsersSurface: async (options) => {
        calls.push(`users:${options.background}`);
        return "users-refreshed";
      },
      restoreDarkMode: () => calls.push("theme"),
      restoreSidebarCollapsed: () => calls.push("collapsed"),
      showLibrary: (options) => calls.push(`library:${options.updateUrl}`),
      syncSidebarShellState: () => calls.push("sidebar-state"),
      updateSaveState: () => calls.push("save-state"),
      windowRef,
    });
    assert.equal(result.documentsReady, documentsReady);
    assert.deepEqual(calls.slice(0, 3), [
      "library:false",
      "changes",
      "save-state",
    ]);
    assert.ok(calls.indexOf("load-documents") < calls.indexOf("routing"));
    assert.equal(await windowRef.__dataopsRefreshWork(), "refreshed");
    assert.equal(calls.at(-1), "work:true");
    assert.equal(await windowRef.__dataopsRefreshUsers(), "users-refreshed");
    assert.equal(calls.at(-1), "users:true");
    resolveDocuments();
  });

  test("renders confirm, entity recovery, undo, and error feedback with focus safety", async () => {
    const harness = createFeedbackHarness();
    const opener = element("opener", "button");
    opener.ownerDocument = harness.document;
    harness.document.activeElement = opener;
    const confirmation = harness.shell.confirmDialog("Delete this item?", {
      danger: true,
      okText: "Delete",
    });
    assert.equal(harness.values["confirm-modal"].hidden, false);
    assert.equal(harness.values["confirm-message"].textContent, "Delete this item?");
    assert.equal(harness.values["confirm-ok"].classList.contains("is-danger"), true);
    await harness.values["confirm-ok"].click();
    assert.equal(await confirmation, true);
    assert.equal(opener.focused, true);

    const cancelled = harness.shell.confirmDialog("Leave?");
    await harness.document.emit("keydown", { key: "Escape" });
    assert.equal(await cancelled, false);

    const container = element("entity-state");
    let retried = 0;
    let returned = 0;
    const state = harness.shell.renderEntityLoadState(container, {
      error: "Request failed",
      id: "task-404",
      kind: "task",
      retry: () => {
        retried += 1;
      },
      returnToList: () => {
        returned += 1;
      },
      status: "not-found",
    });
    assert.equal(state.getAttribute("role"), "status");
    assert.equal(findByText(state, "Task not found", "h3").textContent, "Task not found");
    const stateButtons = state.querySelectorAll("button");
    await stateButtons[0].click();
    await stateButtons[1].click();
    assert.equal(retried, 1);
    assert.equal(returned, 1);
    assert.equal(state.focused, true);
    harness.shell.renderEntityLoadingState(container, "card", "card-1");
    assert.equal(container.textContent, "Loading card card-1…");

    let restored = 0;
    harness.shell.showUndoToast("Task completed", () => {
      restored += 1;
    });
    assert.equal(harness.values["undo-toast"].hidden, false);
    assert.equal(harness.timers.at(-1).delay, 8000);
    await harness.values["undo-toast-button"].click();
    assert.equal(restored, 1);
    assert.equal(harness.values["undo-toast"].hidden, true);

  });

  test("binds application events to canonical navigation, editor, and keyboard actions", async () => {
    globalThis.CustomEvent = class CustomEvent {
      constructor(type, options = {}) {
        this.type = type;
        this.detail = options.detail;
      }
    };
    const dom = createBindingDom();
    const roots = Object.values(dom).flat().filter((value) => value instanceof FakeElement);
    const document = new TestDocument(dom.body, ...roots);
    attachDocument(document, ...document.roots);
    const windowRef = new TestEventTarget();
    const calls = [];
    const callbacks = new Proxy(
      {
        debounce: (callback) => callback,
        clearDocumentFilters: () => calls.push(["clearDocumentFilters"]),
        handleWorkspaceEntityModalKeydown: (event) =>
          calls.push(["entity-key", event.key]),
        isSettingsMenuOpen: () => false,
        navigateCanonicalWorkspace: (path) => calls.push(["navigate", path]),
        setDarkMode: (value) => calls.push(["dark", value]),
        setTasksNavExpanded: (value) => calls.push(["tasks-expanded", value]),
        showWorkspaceSurface: (view) => calls.push(["workspace", view]),
        workspacePath: (_view, section) => `/tasks/${section}`,
      },
      {
        get(target, property) {
          if (property in target) return target[property];
          return (...args) => calls.push([String(property), ...args]);
        },
      },
    );
    const workspaceState = {
      activeTasksSection: "queue",
      documentState: { currentDoc: { path: "process/example.md" } },
    };
    callbacks.closeSidebar = () => calls.push(["close-sidebar"]);
    bindApplicationEvents({
      callbacks,
      documentRef: document,
      dom,
      navigationShell: {
        scheduleCurrentBrowserLocation: () => calls.push(["schedule-route"]),
      },
      surfaceBridge: {
        getKnowledgeSurface: () => ({
          handleQuickNavKeydown: (event) => calls.push(["quick-key", event.key]),
        }),
      },
      windowRef,
      workspaceState,
    });

    await dom.tasksNavSectionButtons[0].click();
    assert.equal(calls.some(([name, path]) => name === "navigate" && path === "/tasks/cards"), true);

    // Inventory is its own workspace view: the click asks for it, and the
    // canonical address for that view is /inventory.
    await dom.workspaceNavButtons[1].click();
    assert.equal(calls.some(([name, view]) => name === "workspace" && view === "inventory"), true);
    assert.equal(calls.some(([name, view]) => name === "workspace" && view === "bookkeeping"), false);
    await dom.editor.dispatch("input");
    assert.equal(calls.some(([name]) => name === "storeDraft"), true);
    assert.equal(calls.some(([name]) => name === "updateSaveState"), true);

    await dom.clearFiltersButton.click();
    assert.equal(
      calls.some(([name]) => name === "clearDocumentFilters"),
      true,
    );

    const saveEvent = await document.emit("keydown", {
      ctrlKey: true,
      key: "s",
      metaKey: false,
      shiftKey: false,
    });
    assert.equal(saveEvent.defaultPrevented, true);
    assert.equal(calls.some(([name]) => name === "saveCurrentDocument"), true);
    const quickEvent = await document.emit("keydown", {
      ctrlKey: true,
      key: "p",
      metaKey: false,
    });
    assert.equal(quickEvent.defaultPrevented, true);
    assert.equal(calls.some(([name]) => name === "openQuickNav"), true);

    dom.quickNavInput.value = "newsletter";
    await dom.quickNavInput.dispatch("input");
    assert.equal(
      calls.some(
        ([name, value]) => name === "updateQuickNavMatches" && value === "newsletter",
      ),
      true,
    );
    await dom.quickNavInput.dispatch("keydown", { key: "ArrowDown" });
    assert.equal(calls.some(([name]) => name === "quick-key"), true);
    await windowRef.emit("popstate");
    assert.equal(calls.some(([name]) => name === "schedule-route"), true);
  });

  test("queries the canonical DOM registry and route button collections", () => {
    const body = element("body", "body");
    const sidebar = element("sidebar");
    const pageShell = element("page", "main");
    pageShell.className = "page-shell";
    const workspace = element("newsletter", "button");
    workspace.dataset.workspaceView = "newsletter";
    // The Tasks sections are top-level nav buttons in their own right.
    const cards = element("cards", "button");
    cards.dataset.tasksSection = "cards";
    const document = new TestDocument(body, sidebar, pageShell, workspace, cards);
    document.body = body;
    const dom = queryAppDom(document);
    assert.equal(dom.body, body);
    assert.equal(dom.sidebar, sidebar);
    assert.equal(dom.pageShell, pageShell);
    assert.deepEqual(dom.workspaceNavButtons, [workspace]);
    assert.deepEqual(dom.tasksNavSectionButtons, [cards]);
  });
});

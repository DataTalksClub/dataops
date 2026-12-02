import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  WORKSPACE_ROUTE_DEFINITIONS,
  canonicalWorkspaceUrl,
  parseWorkspaceLocation,
  workspaceRouteFor,
} from "../src/core/workspace.js";
import { emptyOperationsDocsSnapshot } from "../src/core/operations-model.js";
import { createNavigationShell } from "../src/shell/navigation.js";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";

const originalSetTimeout = globalThis.setTimeout;
const originalClearTimeout = globalThis.clearTimeout;

afterEach(() => {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
});

function visibleButton(className, dataset) {
  const button = new FakeElement("button");
  button.className = className;
  Object.assign(button.dataset, dataset);
  button.offsetParent = {};
  return button;
}

function createNavigationHarness(options = {}) {
  const documentList = new FakeElement("main");
  const routeHeading = new FakeElement("h2");
  routeHeading.textContent = "Current route";
  routeHeading.offsetParent = {};
  documentList.append(routeHeading);
  const searchInput = new FakeElement("input");
  const templateRow = visibleButton("dk-split__item", {});
  const selectedTemplateRow = visibleButton("dk-split__item", {});
  selectedTemplateRow.setAttribute("aria-current", "true");
  const taskButton = visibleButton("ops-queue-row", { taskId: "task-1" });
  const queueTaskButton = visibleButton("queue-task-action", { taskId: "queue-task" });
  const nestedTask = visibleButton("card-checklist-label", {
    taskId: "task-nested",
  });
  const cardButton = visibleButton("ops-workflow-card", { cardId: "card-1" });
  const recurring = new FakeElement("section");
  recurring.className = "ops-recurring-section";
  const body = new FakeElement("body");
  const document = new FakeDocument(
    body,
    documentList,
    searchInput,
    templateRow,
    selectedTemplateRow,
    taskButton,
    queueTaskButton,
    nestedTask,
    cardButton,
    recurring,
  );
  document.body = body;
  document.activeElement = null;
  for (const node of document.roots) {
    node.focus = function focus() {
      this.focused = true;
      document.activeElement = this;
    };
  }

  const location = {
    hash: "",
    pathname: options.pathname ?? options.path ?? "/",
    search: options.search ?? "",
  };
  const history = {
    pushed: [],
    replaced: [],
    state: null,
    pushState(state, _unused, url) {
      this.state = state;
      this.pushed.push({ state, url });
    },
    replaceState(state, _unused, url) {
      this.state = state;
      this.replaced.push({ state, url });
    },
  };
  const knowledge = {
    allDocuments: options.documents || [],
    selectedFolder: "existing-folder",
  };
  const active = { tasksSection: "queue", view: "home" };
  const calls = [];
  let allowLeave = options.allowLeave ?? true;
  const shell = createNavigationShell({
    canLeaveCurrentDocument: async () => allowLeave,
    canonicalWorkspaceUrl,
    restoreDocumentFilters: (params) =>
      calls.push(["restore-filters", [...params]]),
    closeSettingsMenu: () => calls.push(["close-settings"]),
    closeSidebar: () => calls.push(["close-sidebar"]),
    closeWorkBellPanel: (value) => calls.push(["close-bell", value]),
    docPathFromLocation: () => options.docPath || "",
    documentList,
    documentRef: document,
    ensureSharedSnapshots: (...args) => calls.push(["ensure-snapshots", ...args]),
    folderExists: (path) => path === "known-folder",
    folderPathFromLocation: () => options.folderPath || "",
    getDocsAvailability: () =>
      options.docsAvailability || emptyOperationsDocsSnapshot(),
    getKnowledgeState: () => knowledge,
    getTasksSectionForLegacyView: (view) =>
      ({
        artifacts: "artifacts",
        cards: "workflows",
        templates: "templates",
        workflows: "workflows",
      })[view],
    historyRef: history,
    HTMLElementClass: FakeElement,
    hydrateCardPanel: async (id, token) => calls.push(["hydrate-card", id, token]),
    hydrateTaskPanel: async (id, token, value) =>
      calls.push(["hydrate-task", id, token, value]),
    locationRef: location,
    openDocument: async (...args) => calls.push(["open-doc", ...args]),
    parseWorkspaceLocation: (hash) => parseWorkspaceLocation(hash, location),
    prepareCardPanel: (id) => calls.push(["prepare-card", id]),
    prepareTaskPanel: (id) => calls.push(["prepare-task", id]),
    refreshDocuments: () => {
      calls.push(["refresh-docs"]);
      documentList.append(routeHeading);
    },
    refreshOperationsArtifactSnapshot: async (value) => calls.push(["artifacts", value]),
    refreshPodcastEpisodes: async (value) => calls.push(["podcast", value]),
    refreshUsersSurface: async (value) => calls.push(["users", value]),
    renderWorkspaceNav: () => ({
      activeTasksSection: active.tasksSection,
      activeWorkspaceView: active.view,
    }),
    requestAnimationFrameImpl: (callback) => callback(),
    resetCardPanel: () => calls.push(["reset-card"]),
    resetTaskPanel: () => calls.push(["reset-task"]),
    resolveTaskQueueRouteContext: async (...args) => calls.push(["resolve-queue", ...args]),
    resolveTemplateRouteEntity: async (...args) => calls.push(["resolve-template", ...args]),
    searchInput,
    setActiveTasksSection: (value) => {
      active.tasksSection = value;
      calls.push(["tasks-section", value]);
    },
    setActiveWorkspaceView: (value) => {
      active.view = value;
      calls.push(["workspace-view", value]);
    },
    setRuntimeTemplateRoute: (...args) => calls.push(["template-route", ...args]),
    setTaskRouteContextFromRoute: (route) => calls.push(["task-context", route.path]),
    setView: (view) => calls.push(["set-view", view]),
    showLibrary: (value) => calls.push(["show-library", value]),
    showWorkspaceSurface: async (value) => calls.push(["show-home", value]),
    workspaceRouteFor: (path, params) => workspaceRouteFor(path, params, location),
    reportViewOpened: options.reportViewOpened || (() => {}),
  });
  return {
    active,
    calls,
    cardButton,
    document,
    documentList,
    history,
    knowledge,
    location,
    nestedTask,
    recurring,
    routeHeading,
    searchInput,
    selectedTemplateRow,
    templateRow,
    setAllowLeave: (value) => {
      allowLeave = value;
    },
    shell,
    taskButton,
    queueTaskButton,
  };
}

describe("canonical navigation shell behavior", () => {
  test("each route render reports one view open, not re-renders or dialog changes", async () => {
    const reported = [];
    const harness = createNavigationHarness({ pathname: "/sponsors/deals/deal-1", reportViewOpened: (route) => reported.push(route.path) });
    await harness.shell.initializeRouting(Promise.resolve());
    assert.deepEqual(reported, ["/sponsors/deals/deal-1"]);
    await harness.shell.navigateCanonicalWorkspace("/sponsors/deals/deal-1", { card: "card-1" }).ready;
    assert.deepEqual(reported, ["/sponsors/deals/deal-1"]);
    await harness.shell.navigateCanonicalWorkspace("/calendar").ready;
    assert.deepEqual(reported, ["/sponsors/deals/deal-1", "/calendar"]);
  });

  test("direct workspace paths open without rewriting or waiting for the document catalog", async () => {
    for (const [pattern, definition] of Object.entries(WORKSPACE_ROUTE_DEFINITIONS)) {
      if (definition.canonicalPath) continue;
      const path = pattern.replace(/:[A-Za-z]+/g, "record-1");
      const harness = createNavigationHarness({ hash: "", pathname: path });
      await harness.shell.initializeRouting(new Promise(() => {}));
      assert.equal(harness.shell.getActiveWorkspaceRoute().path, path);
      assert.deepEqual(harness.history.replaced, []);
      assert.deepEqual(harness.history.pushed, []);
    }
  });

  test("direct links retain validated entity queries and discard unrelated parameters", async () => {
    const harness = createNavigationHarness({ hash: "", pathname: "/cards/", search: "?taskId=task-1&cardId=card-1&tracking=demo" });
    await harness.shell.initializeRouting(Promise.resolve());
    assert.equal(harness.shell.getActiveWorkspaceRoute().canonicalUrl, "/cards?cardId=card-1&taskId=task-1");
    assert.equal(harness.history.replaced.at(-1).url, "/cards?cardId=card-1&taskId=task-1");
  });

  test("bare /sponsors opens the default Sponsors tab", async () => {
    const harness = createNavigationHarness({ hash: "", pathname: "/sponsors", search: "?dealId=old" });
    await harness.shell.initializeRouting(Promise.resolve());
    assert.equal(harness.shell.getActiveWorkspaceRoute().canonicalUrl, "/sponsors/pipeline");
    assert.equal(harness.history.replaced.at(-1).url, "/sponsors/pipeline");
  });

  test("invalid direct-link parameters return to Queue instead of becoming document paths", async () => {
    for (const [pathname, search] of [["/tasks", "?date=2026-02-30"], ["/cards", "?taskId=orphan"], ["/sponsors/bogus", ""]]) {
      const harness = createNavigationHarness({ hash: "", pathname, search });
      await harness.shell.initializeRouting(Promise.resolve());
      assert.equal(harness.shell.getActiveWorkspaceRoute().path, "/");
      assert.equal(harness.history.replaced.at(-1).url, "/");
      assert.equal(harness.calls.some(([name]) => name === "open-doc"), false);
    }
  });

  test("browser history applies direct workspace URLs and preserves entity queries", async () => {
    let routeCallback;
    globalThis.setTimeout = (callback) => { routeCallback = callback; return 1; };
    globalThis.clearTimeout = () => {};
    const harness = createNavigationHarness({ path: "/tasks" });
    await harness.shell.initializeRouting(Promise.resolve());
    harness.location.hash = "";
    harness.location.pathname = "/sponsors/deals/deal-1";
    harness.location.search = "";
    harness.shell.scheduleCurrentBrowserLocation();
    routeCallback();
    await nextTicks();
    assert.equal(harness.shell.getActiveWorkspaceRoute().path, "/sponsors/deals/deal-1");
    assert.equal(harness.shell.getActiveWorkspaceRoute().params.get("dealId"), "deal-1");
    assert.deepEqual(harness.history.replaced, []);
  });

  test("render:false records an in-place selection without re-rendering", async () => {
    const harness = createNavigationHarness();
    await harness.shell.initializeRouting(Promise.resolve());
    const before = harness.calls.length;
    const result = harness.shell.navigateCanonicalWorkspace("/sponsors/newsletters/n-1", {}, { render: false });
    assert.equal(result.route.params.get("newsletterId"), "n-1");
    assert.equal(harness.shell.getActiveWorkspaceRoute().canonicalUrl, "/sponsors/newsletters/n-1");
    assert.equal(harness.history.pushed.at(-1).url, "/sponsors/newsletters/n-1");
    assert.deepEqual(harness.calls.slice(before), []);
  });

  test("commits canonical entity routes before hydrating their panels", async () => {
    const harness = createNavigationHarness();
    const result = harness.shell.navigateCanonicalWorkspace("/cards", {
      cardId: "card-1",
      taskId: "task-nested",
    });
    assert.equal(result.route.canonicalUrl, "/cards?cardId=card-1&taskId=task-nested");
    assert.equal(result.token, 1);
    assert.equal(harness.history.pushed[0].url, result.route.canonicalUrl);
    assert.equal(harness.active.view, "tasks");
    assert.equal(harness.active.tasksSection, "workflows");
    assert.equal(harness.knowledge.selectedFolder, "");
    assert.equal(harness.searchInput.value, "");
    assert.ok(
      harness.calls.findIndex(([name]) => name === "prepare-card") <
        harness.calls.findIndex(([name]) => name === "hydrate-card"),
    );
    await result.ready;
    assert.deepEqual(
      harness.calls.find(([name]) => name === "hydrate-task"),
      ["hydrate-task", "task-nested", 1, { expectedCardId: "card-1" }],
    );
    assert.equal(harness.shell.getPendingLegacyRoute().token, 1);
    assert.equal(harness.shell.isWorkspaceRouteFresh(1), true);
  });

  test("hydrates only the APIs owned by each canonical route", async () => {
    const cases = [
      ["/tasks", { taskId: "task-1" }, "resolve-queue"],
      ["/templates", { templateId: "template-1" }, "resolve-template"],
      ["/podcast", {}, "podcast"],
      ["/podcast/episode-1", {}, "podcast"],
      ["/users", {}, "users"],
    ];
    for (const [path, params, expected] of cases) {
      const harness = createNavigationHarness();
      await harness.shell.navigateCanonicalWorkspace(path, params).ready;
      assert.equal(harness.calls.some(([name]) => name === expected), true, path);
    }

    const recurring = createNavigationHarness();
    await recurring.shell.navigateCanonicalWorkspace("/recurring").ready;
    assert.equal(recurring.recurring.focused, true);
    assert.equal(recurring.recurring.tabIndex, -1);
  });

  test("rejects invalid programmatic destinations without changing history or state", async () => {
    const harness = createNavigationHarness();
    const result = harness.shell.navigateCanonicalWorkspace("/not-a-route");
    await result.ready;
    assert.equal(result.route.invalid, true);
    assert.equal(result.token, 0);
    assert.deepEqual(harness.history.pushed, []);
    assert.equal(harness.shell.getActiveWorkspaceRoute(), null);
  });

  test("preserves the prior canonical route when a dirty surface cancels browser navigation", async () => {
    const harness = createNavigationHarness({ path: "/tasks" });
    await harness.shell.initializeRouting(Promise.resolve());
    harness.setAllowLeave(false);
    const incoming = workspaceRouteFor("/calendar", {}, harness.location);
    await harness.shell.applyWorkspaceRoute(incoming);
    assert.equal(harness.shell.getActiveWorkspaceRoute().path, "/tasks");
    assert.equal(harness.history.replaced.at(-1).url, "/tasks");
  });

  test("closes open creation dialogs only after navigation is accepted", async () => {
    const harness = createNavigationHarness();
    await harness.shell.initializeRouting(Promise.resolve());
    const overlay = new FakeElement("div");
    overlay.className = "quick-form-overlay";
    let closed = 0;
    overlay.close = () => { closed += 1; overlay.remove(); };
    harness.document.body.append(overlay);
    harness.setAllowLeave(false);
    await harness.shell.applyWorkspaceRoute(workspaceRouteFor("/templates", {}, harness.location));
    assert.equal(closed, 0);
    harness.setAllowLeave(true);
    await harness.shell.navigateCanonicalWorkspace("/templates").ready;
    assert.equal(closed, 1);
    assert.equal(harness.shell.getActiveWorkspaceRoute().path, "/templates");
  });

  test("normal navigation clears composer input and closes the mobile shell", async () => {
    const harness = createNavigationHarness();
    harness.searchInput.value = "stale search";

    await harness.shell.navigateCanonicalWorkspace("/tasks").ready;

    assert.equal(harness.searchInput.value, "");
    assert.deepEqual(harness.calls.find(([name]) => name === "close-sidebar"), [
      "close-sidebar",
    ]);
    assert.deepEqual(harness.calls.find(([name]) => name === "restore-filters"), [
      "restore-filters",
      [],
    ]);
  });

  test("document-filter navigation preserves composer input and keeps the shell open", async () => {
    const harness = createNavigationHarness();
    harness.searchInput.value = "keep this search";

    const result = harness.shell.navigateCanonicalWorkspace(
      "/processes",
      { domain: "operations", type: "process", system: "portal", tag: "people" },
      { preserveDocumentComposer: true },
    );
    await result.ready;

    assert.equal(result.route.canonicalUrl,
      "/processes?domain=operations&type=process&system=portal&tag=people");
    assert.equal(harness.searchInput.value, "keep this search");
    assert.equal(
      harness.calls.some(([name]) => name === "close-sidebar"),
      false,
    );
    assert.deepEqual(harness.calls.find(([name]) => name === "restore-filters"), [
      "restore-filters",
      [
        ["domain", "operations"],
        ["type", "process"],
        ["system", "portal"],
        ["tag", "people"],
      ],
    ]);
  });

  test("restores focus to visible Task, Card, nested Task, and list–detail rows", async () => {
    const cases = [
      ["/tasks", { taskId: "task-1" }, { id: "task-1", kind: "task" }, "taskButton"],
      ["/cards", { cardId: "card-1" }, { id: "card-1", kind: "workflow" }, "cardButton"],
      [
        "/cards",
        { cardId: "card-1", taskId: "task-nested" },
        { id: "task-nested", kind: "task", surface: "workflows" },
        "nestedTask",
      ],
      ["/templates", {}, { kind: "split-list" }, "selectedTemplateRow"],
      ["/tasks", {}, { id: "queue-task", kind: "queue-task" }, "queueTaskButton"],
    ];
    for (const [path, params, restoreFocus, targetName] of cases) {
      const harness = createNavigationHarness();
      await harness.shell.navigateCanonicalWorkspace(path, params, { restoreFocus }).ready;
      assert.equal(harness[targetName].focused, true, targetName);
    }

    const fallback = createNavigationHarness();
    await fallback.shell.navigateCanonicalWorkspace("/tasks", {}, {
      restoreFocus: { id: "missing", kind: "task" },
    }).ready;
    assert.equal(fallback.routeHeading.focused, true);
    assert.equal(fallback.routeHeading.tabIndex, -1);
  });

  test("restores the Queue task focus recorded on a browser history entry", async () => {
    const harness = createNavigationHarness({ path: "/templates" });
    await harness.shell.navigateCanonicalWorkspace("/tasks", {}, {
      restoreFocus: { kind: "queue-task", id: "queue-task" },
    }).ready;
    assert.deepEqual(harness.history.state.restoreFocus, {
      kind: "queue-task",
      id: "queue-task",
    });
    const queueEntryState = harness.history.state;
    await harness.shell.navigateCanonicalWorkspace("/templates").ready;
    harness.queueTaskButton.focused = false;
    harness.history.state = queueEntryState;
    await harness.shell.applyWorkspaceRoute(
      workspaceRouteFor("/tasks", {}, harness.location),
    );
    assert.equal(harness.queueTaskButton.focused, true);
  });

  test("a dialog param change opens the dialog over the page without re-rendering it", async () => {
    const harness = createNavigationHarness();
    await harness.shell.navigateCanonicalWorkspace("/tasks", { assignee: "all" }).ready;
    Object.assign(harness.location, { pathname: "/tasks", search: "?assignee=all" });
    const renders = harness.calls.filter(([name]) => name === "refresh-docs").length;
    await harness.shell.navigateCanonicalWorkspace("/tasks", { assignee: "all", card: "card-1" }).ready;
    assert.equal(harness.history.pushed.at(-1).url, "/tasks?assignee=all&card=card-1");
    assert.equal(harness.calls.filter(([name]) => name === "refresh-docs").length, renders);
    assert.deepEqual(harness.calls.filter(([name]) => name.endsWith("-card")).slice(-2).map(([name, id]) => [name, id]), [
      ["prepare-card", "card-1"],
      ["hydrate-card", "card-1"],
    ]);
    assert.equal(harness.history.state.modalReturn, "/tasks?assignee=all");
  });

  test("starts document navigation by invalidating route work and closing overlays", () => {
    const harness = createNavigationHarness();
    harness.shell.navigateCanonicalWorkspace("/tasks", {}, { hydrate: false });
    const priorToken = harness.shell.getActiveWorkspaceRouteToken();
    harness.shell.beginDocumentNavigation();
    assert.equal(harness.shell.getActiveWorkspaceRoute(), null);
    assert.equal(harness.shell.isWorkspaceRouteFresh(priorToken), false);
    assert.equal(harness.calls.filter(([name]) => name === "reset-task").length, 2);
    assert.equal(harness.calls.filter(([name]) => name === "reset-card").length, 2);
  });

  test("normalizes malformed Home URLs and opens known document or folder URLs", async () => {
    const malformed = createNavigationHarness({ path: "/unknown" });
    await malformed.shell.initializeRouting(Promise.resolve());
    assert.equal(malformed.history.replaced.at(-1).url, "/ ".replace(" ", ""));
    assert.equal(malformed.shell.getActiveWorkspaceRoute().path, "/");

    const doc = createNavigationHarness({
      documents: [{ path: "process/example.md" }],
      docPath: "process/example.md",
      hash: "",
      pathname: "/process/example.md",
    });
    await doc.shell.initializeRouting(Promise.resolve());
    assert.deepEqual(doc.calls.find(([name]) => name === "open-doc"), [
      "open-doc",
      "process/example.md",
      { updateUrl: false },
    ]);

    // Missing catalog entries still reach the loader's not-found/retry UI.
    const unknownDoc = createNavigationHarness({
      documents: [],
      docPath: "process/example.md",
      hash: "",
      pathname: "/process/example.md",
    });
    await unknownDoc.shell.initializeRouting(Promise.resolve());
    assert.equal(
      unknownDoc.calls.some(([name]) => name === "open-doc"),
      true,
    );

    const outageDoc = createNavigationHarness({
      docsAvailability: {
        state: "unavailable",
        documentCount: 0,
        error: "Docs content root is unavailable: /missing/content",
        status: 503,
      },
      documents: [],
      docPath: "process/example.md",
      hash: "",
      pathname: "/process/example.md",
    });
    await outageDoc.shell.initializeRouting(Promise.resolve());
    assert.deepEqual(outageDoc.calls.find(([name]) => name === "open-doc"), [
      "open-doc",
      "process/example.md",
      { updateUrl: false },
    ]);

    const folder = createNavigationHarness({
      folderPath: "known-folder",
      hash: "",
      pathname: "/known-folder/",
    });
    await folder.shell.initializeRouting(Promise.resolve());
    assert.equal(folder.knowledge.selectedFolder, "known-folder");
    assert.equal(folder.calls.some(([name]) => name === "show-library"), true);
  });

  test("coalesces browser location changes after initial routing is ready", async () => {
    const timers = [];
    globalThis.setTimeout = (callback) => {
      const timer = { callback, cleared: false };
      timers.push(timer);
      return timer;
    };
    globalThis.clearTimeout = (timer) => {
      timer.cleared = true;
    };
    const harness = createNavigationHarness({ path: "/tasks" });
    const ready = harness.shell.initializeRouting(Promise.resolve());
    await ready;
    harness.location.pathname = "/calendar";
    harness.shell.scheduleCurrentBrowserLocation();
    harness.shell.scheduleCurrentBrowserLocation();
    assert.equal(timers.length, 2);
    assert.equal(timers[0].cleared, true);
    timers[1].callback();
    await nextTicks();
    assert.equal(harness.shell.getActiveWorkspaceRoute().path, "/calendar");
  });
});

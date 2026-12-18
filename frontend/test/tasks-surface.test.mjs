import { setAccessRole } from "../src/core/access.js";
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import {
  cardAnchorTone,
  cardsHeaderViewModel,
  compareIsoDate,
  formatCardAnchorLabel,
  formatTaskDateMeta,
  groupCardItemsByMonth,
  groupCardItemsByStage,
  isArchivedWorkCard,
  isFollowUpDueTask,
  isOpenWorkTask,
  isParkedWorkCard,
  isTaskDueToday,
  isTaskOverdue,
  isWaitingOrFollowUpTask,
  summarizeCardProgress,
  taskDate,
  taskProofState,
  tasksFromWorkPayload,
  tasksSectionTitle,
  workCardIssueNumber,
  workCardSubtitle,
  workCardTitle,
  workTaskTitle,
} from "../src/core/workspace.js";
import { createOperationsModel } from "../src/core/operations-model.js";
import { escapeHtml } from "../src/core/html.js";
import { createTasksSurface } from "../src/surfaces/tasks/index.js";
import {
  FakeDocument,
  FakeElement,
  findAllByClass,
  findByText,
  nextTicks,
} from "./support/fake-dom.mjs";
import { readAppCss, uncommentCss } from "./support/app-css.mjs";

const originalDocument = globalThis.document;
const canonicalTask = (task) => ({
  version: 1,
  taskHistory: [],
  status: "todo",
  ...task,
});

afterEach(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
});

function countLabel(count, singular, plural = `${singular}s`) {
  return `${count} ${count === 1 ? singular : plural}`;
}

function honestState(title, detail) {
  const state = new FakeElement("div");
  state.className = "honest-state";
  const heading = new FakeElement("strong");
  heading.textContent = title;
  const description = new FakeElement("p");
  description.textContent = detail;
  state.append(heading, description);
  return state;
}

const { normalizeOperationsRecurringSnapshot } = createOperationsModel({});

// Surfaces read the normalized recurring snapshot, so fixtures build it the
// same way the runtime does instead of hand-rolling derived fields.
function recurringSnapshot(configs) {
  return normalizeOperationsRecurringSnapshot({
    loaded: true,
    recurringConfigs: configs,
  });
}

/** A config as the API returns it, with the schedule fields the server owns. */
function serverSchedule(config) {
  const cron = config.cronExpression || "0 9 * * *";
  const labels = {
    "0 9 * * 1": ["Every Monday at 09:00", "2026-08-17", "Mon 17 Aug"],
    "0 9 * * 2": ["Every Tuesday at 09:00", "2026-08-18", "Tue 18 Aug"],
  };
  const [scheduleLabel, nextRunDate, nextRunLabel] = labels[cron] || [
    "Every day at 09:00",
    "2026-08-12",
    "Today",
  ];
  return { ...config, scheduleLabel, nextRunDate, nextRunLabel };
}

function baseModel(overrides = {}) {
  return {
    stats: {
      followUpTasks: 0,
      missingProofTasks: 0,
      activeCards: 0,
      cardsLoaded: true,
      liveLoaded: true,
      workErrors: [],
    },
    runtime: null,
    templates: [],
    recurring: {
      loaded: true,
      configs: [],
      enabled: [],
      disabled: [],
      errors: [],
    },
    ...overrides,
  };
}

function createHarness(options = {}) {
  const documentList = new FakeElement("main");
  const shellBody = new FakeElement("body");
  const document = new FakeDocument(documentList, shellBody);
  globalThis.document = document;

  const requests = [];
  const navigations = [];
  const openedTasks = [];
  const openedCards = [];
  const undoToasts = [];
  const entityStates = [];
  const documentRefreshes = [];
  // Most queue tests are about rows, not whose they are: they read the whole
  // queue. The assignee tests pass their own route and signed-in operator.
  let route = options.route || {
    path: "/tasks",
    params: new URLSearchParams("assignee=all"),
  };
  let taskRouteContext = options.taskRouteContext || {
    date: "",
    tasks: null,
    cardId: "",
    filterCard: null,
    contextCardId: "",
    contextCard: null,
    failures: [],
  };
  let model = options.model || baseModel();
  let activeRouteToken = 1;
  const state = {
    workSnapshot: {
      tasks: [],
      todayLoaded: true,
      overdueLoaded: true,
      waitingLoaded: true,
      cardsLoaded: true,
      cards: [],
      activeCards: [],
      cardTasks: {},
      ...(options.workSnapshot || {}),
    },
    recurringSnapshot: {},
    qualitySnapshot: {},
  };
  let api;
  const refreshRecurring = async ({ rerender } = {}) => {
    if (options.refreshRecurring) {
      await options.refreshRecurring({ rerender });
    }
    if (rerender && api) api.renderTasksSurface([], "recurring");
  };
  api = createTasksSurface({
    addBeforeUnloadListener() {},
    allWorkTasks: (snapshot) => snapshot.tasks || [],
    buildOperationsWorkModel: () => model,
    cardsHeaderViewModel,
    compareIsoDate,
    confirmDialog: options.confirmDialog || (async () => true),
    countLabel,
    debounce: (callback) => callback,
    documentList,
    escapeHtml,
    formatTaskDateMeta,
    getActiveTasksSection: () => "templates",
    getActiveWorkspaceRoute: () => route,
    getActiveWorkspaceRouteToken: () => activeRouteToken,
    getAllDocuments: () => options.documents || [],
    getCurrentOperator: () => options.currentOperator ?? null,
    getPendingLegacyRoute: () => null,
    getTaskRouteContext: () => taskRouteContext,
    getWorkspaceEntityState: () => entityStates.at(-1) || null,
    groupCardItemsByMonth,
    groupCardItemsByStage,
    isArchivedWorkCard,
    isParkedWorkCard,
    isFollowUpDueTask,
    isOpenWorkTask,
    isOperationsWorkspaceVisible: () => true,
    isTaskDueToday,
    isTaskOverdue,
    isWaitingOrFollowUpTask,
    isWorkspaceRouteFresh: (token) => token === activeRouteToken,
    listDraftPaths: () => [],
    navigateCanonicalWorkspace: (path, params = {}, navigationOptions = {}) => {
      navigations.push({ path, params, options: navigationOptions });
      return { ready: Promise.resolve() };
    },
    openCardPanel: (id) => openedCards.push(id),
    openTaskPanel: (id) => openedTasks.push(id),
    resolveDocReference: options.resolveDocReference || (() => null),
    operationItemFromCard: (card, tasks) => {
      const progress = summarizeCardProgress(card, tasks, "2026-08-12");
      return {
        cardId: card.id,
        templateId: card.templateId || "",
        title: card.title,
        subtitle: workCardSubtitle(card),
        issueNumber: workCardIssueNumber(card),
        stage: card.stage,
        risk: progress.risk,
        meta: progress.label,
        anchorDate: card.anchorDate || "",
        completedAt: card.completedAt || "",
        anchorLabel: formatCardAnchorLabel(card.anchorDate, "2026-08-12"),
        anchorTone: cardAnchorTone(card.anchorDate, "2026-08-12"),
        progress,
      };
    },
    referenceCountLabel: (name, count) => `${count} ${name}`,
    refreshDocuments: async () => documentRefreshes.push("tasks"),
    refreshOperationsRecurringSnapshot: refreshRecurring,
    refreshOperationsWorkSnapshot: async (refreshOptions = {}) => {
      if (options.refreshWork) await options.refreshWork(refreshOptions);
    },
    renderEntityLoadState: (root, entity) => {
      const marker = new FakeElement("p");
      marker.textContent = `${entity.kind} ${entity.status}`;
      root.append(marker);
    },
    renderHonestState: honestState,
    renderOperationsRuntimeState: () => null,
    renderSurfaceHeader: (title, description) => {
      const header = new FakeElement("header");
      const heading = new FakeElement("h2");
      heading.textContent = title;
      const detail = new FakeElement("p");
      detail.textContent = description;
      header.append(heading, detail);
      return header;
    },
    request: async (url, requestOptions = {}) => {
      requests.push({ url, options: requestOptions });
      return options.request ? options.request(url, requestOptions) : {};
    },
    localDocPathFromHref: (href) => (/^content\/.+\.md$/.test(href) ? href : ""),
    resolveAssigneeLabel: (id) => options.userNames?.[id] || id,
    scheduleAnimationFrame: (callback) => callback(),
    setRouteTitle() {},
    setWorkspaceEntityState: (entity) => entityStates.push(entity),
    shellBody,
    showUndoToast: (message, action) => undoToasts.push({ message, action }),
    sortWorkTasks: (tasks) => tasks,
    state,
    surfaceDescription: (section) => `${section} surface`,
    summarizeCardProgress,
    taskDate,
    taskNextActionLabel: () => "Continue work",
    taskProofState,
    taskSourceLabel: options.taskSourceLabel || (() => "DataOps"),
    tasksFromWorkPayload,
    tasksSectionTitle,
    todayIsoDate: () => "2026-08-12",
    workApiUrl: (path) => path,
    workCardTitle,
    workTaskTitle,
  });

  return {
    api,
    document,
    documentList,
    entityStates,
    navigations,
    openedCards,
    openedTasks,
    undoToasts,
    documentRefreshes,
    requests,
    shellBody,
    setActiveRouteToken: (value) => {
      activeRouteToken = value;
    },
    setModel: (value) => {
      model = value;
    },
    setRoute: (value) => {
      route = value;
    },
    setTaskRouteContext: (value) => {
      taskRouteContext = value;
    },
    state,
  };
}

function submitQuickForm(overlay) {
  // Quick forms submit natively, so keyboard Enter and the primary button take
  // the same path. Tests exercise that path instead of a synthetic click.
  return findAllByClass(overlay, "quick-form")[0].dispatch("submit");
}

function groupByHeading(root, heading) {
  return findAllByClass(root, "ops-queue-group").find((group) =>
    findByText(group, heading, "h3"),
  );
}

function queueRowTitles(root) {
  return findAllByClass(root, "ops-queue-row").map(
    (row) => row.querySelector("strong").textContent,
  );
}

// The Where column: the card a task belongs to, or where it did not come
// from. Its kind rides the cell so the test can tell a card from ad hoc work
// without matching on wording.
function queueOrigins(root) {
  return findAllByClass(root, "ops-queue-origin").map((cell) => ({
    label: cell.querySelector(".ops-queue-origin-label")?.textContent ?? cell.textContent,
    kind: cell.dataset.source,
    icon: cell.querySelector(".ops-queue-origin-icon")?.dataset.icon ?? "",
  }));
}

function queueOwners(root) {
  return findAllByClass(root, "ops-queue-owner").map((cell) =>
    cell.dataset.assignee === "none" ? null : cell.textContent,
  );
}

function queueDueCells(root) {
  return findAllByClass(root, "ops-queue-due").map((cell) => ({
    label: cell.textContent,
    due: cell.dataset.due,
  }));
}

// These tests run as an admin account, which is offered links into the
// admin-only areas; the cases that say otherwise switch the role themselves.
setAccessRole("admin");

describe("Tasks surface boundary", () => {
  test("directly imports the production factory and exposes the stable Tasks facade", () => {
    const { api } = createHarness();
    assert.deepEqual(Object.keys(api).sort(), [
      "openQuickTaskForm",
      "openQuickWorkflowForm",
      "recurringConfigTitle",
      "refreshRuntimeTemplates",
      "renderTasksSurface",
      "resolveTemplateRouteEntity",
      "setRuntimeTemplateRoute",
    ]);
  });

  test("renders one queue with source indicators and keeps route-context recovery actions canonical", async () => {
    const cardTask = canonicalTask({
      id: "card-task",
      description: "Card checklist item",
      date: "2026-08-11",
      cardId: "card-1",
      assigneeId: "grace",
    });
    const tasks = [
      canonicalTask({
        id: "overdue",
        description: "Overdue",
        date: "2026-08-11",
        assigneeId: "alexey",
      }),
      cardTask,
      canonicalTask({
        id: "follow-up",
        description: "Follow up",
        status: "waiting",
        waitingFor: "reply",
        followUpAt: "2026-08-12",
      }),
      canonicalTask({
        id: "waiting",
        description: "Waiting",
        status: "waiting",
        waitingFor: "review",
        followUpAt: "2026-08-14",
      }),
      canonicalTask({ id: "today", description: "Today", date: "2026-08-12" }),
      canonicalTask({
        id: "done",
        description: "Done",
        status: "done",
        date: "2026-08-12",
        cardId: "missing-card",
      }),
    ];
    const { api, documentList, navigations, openedTasks } = createHarness({
      userNames: { alexey: "Alexey", grace: "Grace Meyer" },
      workSnapshot: {
        cardsById: new Map([
          ["card-1", { id: "card-1", title: "Weekly newsletter" }],
        ]),
      },
      taskRouteContext: {
        date: "2026-08-12",
        tasks,
        cardId: "missing-card",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [
          {
            source: "filter-card",
            status: "not-found",
            id: "missing-card",
            error: "Not found",
          },
        ],
      },
    });

    api.renderTasksSurface([], "queue");
    // The create actions ride on the queue toolbar after the filters, not
    // in the page header: New task is the primary create, Create card the
    // secondary one.
    const header = documentList.querySelector(".dk-page-header");
    assert.equal(findByText(header, "New task", "button"), undefined);
    assert.equal(findByText(header, "Create card", "button"), undefined);
    const toolbar = documentList.querySelector(".ops-queue-filters");
    const newTask = findByText(toolbar, "New task", "button");
    assert.match(newTask.className, /dk-button--primary/);
    assert.equal(newTask.getAttribute("aria-keyshortcuts"), "c");
    const createCard = findByText(toolbar, "Create card", "button");
    assert.match(createCard.className, /dk-button--secondary/);
    assert.equal(createCard.getAttribute("aria-keyshortcuts"), null);
    assert.equal(toolbar.children.at(-1), createCard);

    // One queue: a single bordered list, no per-lane group cards.
    const board = documentList.querySelector(".ops-queue-board");
    assert.equal(board.dataset.loadState, "ready");
    assert.equal(findAllByClass(documentList, "ops-queue-group").length, 0);
    // Open work only, in urgency order; the done task folds into history.
    // Within the overdue segment the title breaks date ties.
    assert.deepEqual(queueRowTitles(documentList), [
      "Card checklist item",
      "Overdue",
      "Follow up",
      "Today",
      "Waiting",
    ]);
    // One checklist read as a table: the columns are named once, and the
    // heading row is the only place a column name appears.
    const head = board.querySelector(".ops-queue-head");
    assert.deepEqual(
      head.children.map((cell) => cell.textContent),
      ["", "Where", "Task", "", "Due", "Who"],
    );
    assert.equal(head.getAttribute("aria-hidden"), "true");
    // The Where column names the card, or says the task is not a card's.
    assert.deepEqual(queueOrigins(documentList)[0], {
      label: "Weekly newsletter",
      kind: "card",
      icon: "card",
    });
    for (const origin of queueOrigins(documentList).slice(1)) {
      assert.equal(origin.kind, "other");
      assert.equal(origin.label, "DataOps");
    }
    // Due is a quantity or a word, never a sentence.
    assert.deepEqual(queueDueCells(documentList), [
      { label: "1d late", due: "overdue" },
      { label: "1d late", due: "overdue" },
      { label: "Today", due: "today" },
      { label: "Today", due: "today" },
      { label: "14 Aug", due: "later" },
    ]);
    // Whose it is: initials for a named owner, a dash for nobody's.
    assert.deepEqual(queueOwners(documentList), ["GM", "A", null, null, null]);
    // A task with nothing blocking it is one line: only stuck rows carry a
    // blocker note, so the list scans as a checklist.
    const notes = findAllByClass(documentList, "ops-queue-note").map(
      (note) => note.textContent,
    );
    assert.deepEqual(notes, ["Waiting for reply · Today", "Waiting for review · 14 Aug"]);
    // The note is the title button's description, and its tooltip is the
    // whole note, so truncation never hides what the task waits on.
    for (const note of findAllByClass(documentList, "ops-queue-note")) {
      assert.equal(note.dataset.note, "waiting");
      assert.equal(note.title, note.textContent);
      // Beside the title button, not inside it, so it may hold a link.
      assert.equal(note.closest(".ops-queue-main"), null);
      const main = note.closest(".ops-queue-task").querySelector(".ops-queue-main");
      assert.equal(main.getAttribute("aria-describedby"), note.id);
    }
    assert.match(board.textContent, /4 actionable, most urgent first/);
    const history = findAllByClass(documentList, "ops-queue-history").find((entry) => !entry.className.includes("ops-queue-waiting"));
    assert.equal(history.tagName, "DETAILS");
    assert.match(history.textContent, /Completed history/);
    assert.equal(
      history.querySelector("[data-queue-count]").textContent,
      "View",
    );
    await history.querySelector(".ops-queue-history-row").dispatch("click");
    assert.deepEqual(openedTasks, ["done"]);
    assert.match(documentList.textContent, /Filter card not found/);
    assert.match(documentList.textContent, /Requested value: missing-card/);

    await findByText(documentList, "Retry route context", "button").dispatch(
      "click",
    );
    await findByText(documentList, "Clear queue context", "button").dispatch(
      "click",
    );
    assert.equal(navigations[0].path, "/tasks");
    assert.equal(navigations[0].options.history, "none");
    assert.equal(navigations[1].path, "/tasks");
    assert.deepEqual(navigations[1].params, { assignee: "all" });
  });

  test("caps the visible queue and expands on demand without losing order", () => {
    const tasks = [];
    for (let index = 0; index < 30; index += 1) {
      tasks.push(
        canonicalTask({
          id: `task-${index}`,
          description: `Task ${String(index).padStart(2, "0")}`,
          date: "2026-08-12",
        }),
      );
    }
    const { api, documentList } = createHarness({
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    const board = documentList.querySelector(".ops-queue-board");
    assert.equal(findAllByClass(board, "ops-queue-row").length, 25);
    assert.match(board.textContent, /Showing 25 of 30 actionable/);
    const more = findByText(board, "Show all 30", "button");
    more.dispatch("click");
    assert.equal(findAllByClass(board, "ops-queue-row").length, 30);
    assert.equal(board.querySelector(".ops-queue-more-wrap"), null);
    assert.match(board.textContent, /Showing 25 of 30 actionable/);
    assert.deepEqual(queueRowTitles(board).slice(-2), [
      "Task 28",
      "Task 29",
    ]);
  });

  test("ticking a queue checkbox marks the task done, refreshes, and offers undo", async () => {
    const task = canonicalTask({
      id: "tickable",
      description: "Tick me",
      date: "2026-08-12",
    });
    const refreshed = [];
    const {
      api,
      documentList,
      openedTasks,
      requests,
      undoToasts,
    } = createHarness({
      taskRouteContext: {
        date: "",
        tasks: [task],
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
      workSnapshot: {
        todayTasks: [{ ...task, status: "done", version: 2 }],
      },
      request: async (url) => {
        if (url === "/api/tasks/tickable")
          return { ...task, status: "done", version: 2 };
        return {};
      },
      refreshWork: async (refreshOptions) => refreshed.push(refreshOptions),
    });

    api.renderTasksSurface([], "queue");
    // The row is a group now: the title opens the task, the tick completes
    // it. Ticking never opens the panel as a side effect.
    const row = findAllByClass(documentList, "ops-queue-row")[0];
    assert.equal(row.tagName, "DIV");
    const open = findAllByClass(documentList, "ops-queue-main")[0];
    await open.dispatch("click");
    assert.deepEqual(openedTasks, ["tickable"]);

    const input = findAllByClass(documentList, "ops-queue-check-input")[0];
    assert.equal(input.disabled, false);
    assert.equal(input.getAttribute("aria-label"), "Mark Tick me as done");
    await input.dispatch("change");
    assert.equal(requests.length, 1);
    assert.equal(requests[0].url, "/api/tasks/tickable");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      status: "done",
      expectedVersion: 1,
    });
    assert.deepEqual(refreshed, [{ rerender: true }]);
    assert.equal(undoToasts.length, 1);
    assert.equal(undoToasts[0].message, "Task marked done.");

    // Undo reopens with the refreshed snapshot version, then refreshes.
    await undoToasts[0].action();
    assert.equal(requests.length, 2);
    assert.deepEqual(JSON.parse(requests[1].options.body), {
      status: "todo",
      expectedVersion: 2,
    });
    assert.deepEqual(refreshed, [{ rerender: true }, { rerender: true }]);
  });

  test("completed queue rows stay in place until a fresh page, and history fetches persisted tasks", async () => {
    const first = canonicalTask({ id: "retain-first", description: "First", date: "2026-08-12" });
    const second = canonicalTask({ id: "retain-second", description: "Second", date: "2026-08-12" });
    const saved = { ...first, status: "done", version: 2 };
    const harness = createHarness({
      workSnapshot: { todayTasks: [first, second] },
      request: async (url) => url.includes("?status=done") ? { tasks: [saved] } : saved,
    });
    harness.api.renderTasksSurface([], "queue");
    await findAllByClass(harness.documentList, "ops-queue-check-input")[0].dispatch("change");
    harness.setTaskRouteContext({ date: "", tasks: [second], cardId: "", contextCardId: "", failures: [] });
    harness.api.renderTasksSurface([], "queue");
    assert.deepEqual(queueRowTitles(harness.documentList), ["First", "Second"]);
    const [retained] = findAllByClass(harness.documentList, "ops-queue-row");
    assert.equal(retained.dataset.completed, "true");
    assert.equal(retained.querySelector("input").checked, true);
    assert.equal(retained.querySelector("input").getAttribute("aria-label"), "Reopen First");

    // A new page instance starts without in-memory completion rows and follows
    // nextCursor across pages when loading persisted completed history.
    const savedOlder = { ...canonicalTask({ id: "retain-older", description: "Older", date: "2026-08-10" }), status: "done", version: 1 };
    const reloaded = createHarness({
      workSnapshot: { todayTasks: [second] },
      request: async (url) => url.includes("cursor=page-2")
        ? { tasks: [savedOlder] }
        : { tasks: [saved], nextCursor: "page-2" },
    });
    reloaded.api.renderTasksSurface([], "queue");
    assert.deepEqual(queueRowTitles(reloaded.documentList), ["Second"]);
    const history = reloaded.documentList.querySelector(".ops-queue-history");
    history.open = true;
    await history.dispatch("toggle");
    await nextTicks();
    assert.deepEqual(
      reloaded.requests.map((entry) => entry.url),
      ["/api/tasks?status=done", "/api/tasks?status=done&cursor=page-2"],
    );
    const historyRows = findAllByClass(reloaded.documentList, "ops-queue-history-row");
    assert.equal(historyRows.length, 2);
    assert.match(historyRows[0].textContent, /First/);
    assert.match(historyRows[1].textContent, /Older/);
    await historyRows[0].dispatch("click");
    assert.deepEqual(reloaded.openedTasks, ["retain-first"]);
  });

  test("a newer task reopened from its panel replaces a retained completion", async () => {
    const task = canonicalTask({ id: "panel-reopened", description: "Reopen elsewhere", date: "2026-08-12" });
    const harness = createHarness({
      workSnapshot: { todayTasks: [task] },
      request: async () => ({ ...task, status: "done", version: 2 }),
    });
    harness.api.renderTasksSurface([], "queue");
    await harness.documentList.querySelector(".ops-queue-check-input").dispatch("change");
    harness.setTaskRouteContext({ date: "", tasks: [{ ...task, version: 3 }], cardId: "", contextCardId: "", failures: [] });
    harness.api.renderTasksSurface([], "queue");
    assert.equal(harness.documentList.querySelector(".ops-queue-row").dataset.completed, "false");
    assert.equal(harness.documentList.querySelector(".ops-queue-check-input").checked, false);
  });

  test("out-of-order completions keep baseline positions and selected resource", async () => {
    const tasks = ["A", "B", "C", "D"].map((id) => canonicalTask({
      id, description: id, date: "2026-08-12", requires: ["mail"],
    }));
    const harness = createHarness({
      workSnapshot: { todayTasks: tasks },
      request: async (url) => ({ ...tasks.find((task) => url.endsWith(`/${task.id}`)), status: "done", version: 2 }),
    });
    harness.api.renderTasksSurface([], "queue");
    const select = harness.documentList.querySelector(".ops-queue-resource-filter").querySelector("select");
    select.value = "mail";
    await select.dispatch("change");
    await findAllByClass(harness.documentList, "ops-queue-check-input")[1].dispatch("change");
    harness.api.renderTasksSurface([], "queue");
    await findAllByClass(harness.documentList, "ops-queue-check-input")[0].dispatch("change");
    harness.api.renderTasksSurface([], "queue");
    assert.deepEqual(queueRowTitles(harness.documentList), ["A", "B", "C", "D"]);
    assert.equal(harness.documentList.querySelector(".ops-queue-resource-filter").querySelector("select").value, "mail");
    assert.match(harness.documentList.querySelector(".ops-queue-total").textContent, /2 actionable.*2 completed this session/);
  });

  test("queue chronology uses next action dates across states and waiting wakeups", (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-08-12T12:00:00Z") });
    const tasks = [
      { id: "future-wait", description: "Wait until 20 Aug", status: "waiting", date: "2026-07-01", followUpAt: "2026-08-20" },
      { id: "later-wait", description: "Wait until 23 Aug", status: "waiting", date: "2026-07-01", followUpAt: "2026-08-23" },
      { id: "tomorrow", description: "Tomorrow", date: "2026-08-13" },
      { id: "late-followup", description: "Older deadline, newer follow-up", status: "waiting", date: "2026-06-01", followUpAt: "2026-08-11" },
      { id: "overdue", description: "Overdue ordinary task", date: "2026-08-10" },
      { id: "today", description: "Today", date: "2026-08-12" },
      { id: "undated", description: "Undated" },
      { id: "snoozed", description: "Snoozed past follow-up", status: "waiting", date: "2026-06-01", followUpAt: "2026-08-14", snoozedUntil: "2026-08-26" },
      { id: "scheduled", description: "Scheduled after civil midnight", date: "2026-08-12", notBeforeAt: "2026-08-19T23:30:00Z" },
    ].map(canonicalTask);
    const { api, documentList } = createHarness({ workSnapshot: { todayTasks: tasks } });
    api.renderTasksSurface([], "queue");
    const active = documentList.querySelector(".ops-queue-list");
    assert.deepEqual(queueRowTitles(active), ["Overdue ordinary task", "Older deadline, newer follow-up", "Today", "Tomorrow", "Undated"]);
    const deferred = documentList.querySelector(".ops-queue-waiting");
    assert.deepEqual(queueRowTitles(deferred), ["Wait until 20 Aug", "Scheduled after civil midnight", "Wait until 23 Aug", "Snoozed past follow-up"]);
    assert.deepEqual(queueDueCells(deferred).map(({ label }) => label), ["20 Aug", "20 Aug", "23 Aug", "26 Aug"]);
  });

  test("a queue row reads Where, Task, Due, Who and has no skip control", () => {
    const task = canonicalTask({ id: "skippable", description: "Not for this event", date: "2026-08-12" });
    const { api, documentList } = createHarness({
      taskRouteContext: {
        date: "", tasks: [task], cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [],
      },
    });
    api.renderTasksSurface([], "queue");
    const [row] = findAllByClass(documentList, "ops-queue-row");
    assert.ok(row);
    assert.equal(row.querySelectorAll("button").some((button) => /skip/i.test(button.textContent || "")), false);
    assert.equal(findAllByClass(documentList, "ops-queue-skip").length, 0);
    // Where comes first, and the DOM (so Tab) follows the columns.
    assert.deepEqual(
      row.children.map((cell) => cell.className.split(" ")[0]),
      ["ops-queue-check", "ops-queue-origin", "ops-queue-task", "ops-queue-materials-cell", "ops-queue-due", "ops-queue-owner"],
    );
    assert.deepEqual(
      findAllByClass(documentList, "ops-queue-head")[0].children.map((cell) => cell.textContent),
      ["", "Where", "Task", "", "Due", "Who"],
    );
  });

  test("marks rows assigned outside the roster as unknown, not as a teammate", async () => {
    const tasks = [
      canonicalTask({ id: "stale", description: "Stale assignment", date: "2026-08-12", assigneeId: "stale-user" }),
      canonicalTask({ id: "named", description: "Named work", date: "2026-08-12", assigneeId: "sam" }),
    ];
    const harness = createHarness({
      route: { path: "/tasks", params: new URLSearchParams("assignee=all") },
      userNames: { sam: "Sam" },
      workSnapshot: {
        users: [{ id: "sam", name: "Sam" }],
        usersById: new Map([["sam", { id: "sam", name: "Sam" }]]),
      },
      taskRouteContext: {
        date: "", tasks, cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [],
      },
    });
    harness.api.renderTasksSurface([], "queue");
    const owners = findAllByClass(harness.documentList, "ops-queue-owner");
    assert.equal(owners.length, 2);
    const byLabel = new Map(owners.map((cell) => [cell.getAttribute("aria-label"), cell]));
    const stale = byLabel.get("Assigned to unknown user stale-user");
    const named = byLabel.get("Assigned to Sam");
    assert.ok(stale, "stale assignment is marked unknown");
    assert.ok(named, "roster assignment stays named");
    assert.equal(stale.dataset.assignee, "unknown");
    assert.equal(named.dataset.assignee, "named");
  });

  test("a failed queue tick restores the checkbox and names the failure", async () => {
    const task = canonicalTask({
      id: "flaky",
      description: "Flaky",
      date: "2026-08-12",
    });
    const { api, documentList, requests, undoToasts } = createHarness({
      taskRouteContext: {
        date: "",
        tasks: [task],
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
      request: async () => {
        throw new Error("request failed");
      },
    });

    api.renderTasksSurface([], "queue");
    const input = findAllByClass(documentList, "ops-queue-check-input")[0];
    await input.dispatch("change");
    assert.equal(requests.length, 1);
    assert.equal(undoToasts.length, 0);
    assert.equal(input.disabled, false);
    assert.equal(input.checked, false);
    assert.match(input.title, /Could not update task/);
  });

  test("a blocked queue checkbox is disabled with reasons and sends nothing", async () => {
    const blocked = canonicalTask({
      id: "blocked",
      description: "Needs link",
      date: "2026-08-12",
      requiredLinkName: "PR link",
    });
    const waiting = canonicalTask({
      id: "waiting",
      description: "Waiting",
      status: "waiting",
      waitingFor: "reply",
      followUpAt: "2026-08-14",
    });
    const { api, documentList, requests } = createHarness({
      taskRouteContext: {
        date: "",
        tasks: [blocked, waiting],
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    const labels = findAllByClass(documentList, "ops-queue-check");
    const inputs = findAllByClass(documentList, "ops-queue-check-input");
    assert.equal(inputs.length, 2);
    for (const input of inputs) assert.equal(input.disabled, true);
    assert.match(labels[0].title, /Fill in PR link/);
    assert.match(labels[1].title, /Waiting for reply/);
    assert.equal(requests.length, 0);
  });

  test("leaves out tasks still waiting on a prerequisite, and counts only what is left", async () => {
    const tasks = [
      canonicalTask({ id: "transcript", cardId: "card-1", description: "Review transcript", date: "2026-08-11" }),
      canonicalTask({
        id: "page",
        cardId: "card-1",
        description: "Publish podcast page",
        date: "2026-08-10",
        dependsOn: ["spotify", "transcript"],
        prerequisites: [
          { id: "spotify", description: "Verify Spotify episode", status: "done" },
          { id: "transcript", description: "Review transcript", status: "todo" },
        ],
      }),
      canonicalTask({
        id: "share",
        cardId: "card-1",
        description: "Ask the guest to share",
        date: "2026-08-12",
        dependsOn: ["skipped"],
        prerequisites: [{ id: "skipped", description: "Optional step", status: "skipped" }],
      }),
      // The API projected its prerequisite as open, but the snapshot's own
      // row for it says done: the fresher word wins.
      canonicalTask({
        id: "announce",
        cardId: "card-1",
        description: "Announce the episode",
        date: "2026-08-12",
        dependsOn: ["recorded"],
        prerequisites: [{ id: "recorded", description: "Record the episode", status: "todo" }],
      }),
      canonicalTask({ id: "recorded", cardId: "card-1", description: "Record the episode", date: "2026-08-01", status: "done" }),
      canonicalTask({ id: "adhoc", description: "Reply to the sponsor", date: "2026-08-12" }),
    ];
    const { api, documentList, requests } = createHarness({
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    const titles = findAllByClass(documentList, "ops-queue-row")
      .filter((row) => !row.closest(".ops-queue-history") && !row.closest(".ops-queue-blocked"))
      .map((row) => row.querySelector(".ops-queue-main strong").textContent);
    assert.deepEqual(titles.sort(), [
      "Announce the episode",
      "Ask the guest to share",
      "Reply to the sponsor",
      "Review transcript",
    ]);
    assert.match(findAllByClass(documentList, "ops-queue-total")[0].textContent, /^4 actionable/);
    assert.equal(findAllByClass(documentList, "ops-queue-note").some((note) => /^after /.test(note.textContent)), false);
    assert.equal(requests.length, 0);
  });

  test("marks ad hoc and card sources distinctly from imported sources", () => {
    const tasks = [
      canonicalTask({
        id: "adhoc",
        description: "Ad hoc task",
        date: "2026-08-12",
      }),
      canonicalTask({
        id: "cardless-template",
        description: "Imported",
        date: "2026-08-12",
        templateId: "tpl-1",
      }),
    ];
    const { api, documentList } = createHarness({
      taskSourceLabel: (task) =>
        task.cardId || task.templateId ? "Template" : "Manual",
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    assert.deepEqual(queueOrigins(documentList), [
      { label: "Ad hoc", kind: "adhoc", icon: "adhoc" },
      { label: "Template", kind: "other", icon: "card" },
    ]);
  });

  test("shows no group pill, drops the bracket prefix and keeps proof needs out of the queue", () => {
    const tasks = [
      canonicalTask({
        id: "tagged",
        description: "[Podcast page] Add a podcast episode",
        date: "2026-08-12",
        requiredLinkName: "Airtable record",
      }),
      canonicalTask({
        id: "field-tag",
        description: "Upload the emails",
        date: "2026-08-12",
        tags: ["Other tasks"],
      }),
    ];
    const { api, documentList } = createHarness({
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    assert.deepEqual(queueRowTitles(documentList), [
      "Add a podcast episode",
      "Upload the emails",
    ]);
    // The group only repeated the title or the card's kind: no pill at all.
    assert.equal(findAllByClass(documentList, "ops-queue-tag").length, 0);
    assert.deepEqual(
      findAllByClass(documentList, "ops-queue-title-row").map((row) => row.children.length),
      [1, 1],
    );
    const notes = findAllByClass(documentList, "ops-queue-note").map(
      (note) => note.textContent,
    );
    assert.deepEqual(notes, []);
  });

  test("marks what each task needs and filters the queue by required resource", async () => {
    const resources = [
      { id: "youtube", name: "YouTube", icon: "video", access: "Channel" },
      { id: "luma", name: "Luma", icon: "ticket", access: "Calendar" },
      { id: "mailchimp", name: "Mailchimp", icon: "megaphone", access: "Audience" },
    ];
    const tasks = [
      canonicalTask({ id: "stream", description: "Actual stream", date: "2026-08-12", requires: ["youtube"] }),
      canonicalTask({ id: "event", description: "Create events on Luma", date: "2026-08-12", requires: ["luma", "youtube"] }),
      canonicalTask({ id: "think", description: "Plan the quarter", date: "2026-08-12" }),
    ];
    const { api, documentList } = createHarness({
      workSnapshot: {
        resources,
        resourcesById: new Map(resources.map((resource) => [resource.id, resource])),
      },
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    const marks = findAllByClass(documentList, "ops-queue-row").map((row) =>
      findAllByClass(row, "ops-resource").map((mark) => mark.getAttribute("aria-label")),
    );
    assert.deepEqual(marks, [["YouTube"], ["Luma", "YouTube"], []]);
    const firstMark = findAllByClass(documentList, "ops-resource")[0];
    assert.equal(firstMark.title, "YouTube: Channel");
    // The name stays the task's name; what it needs is its description.
    const main = findAllByClass(documentList, "ops-queue-main")[1];
    assert.equal(main.getAttribute("aria-label"), "Open task Create events on Luma");
    const needs = findAllByClass(documentList, "dk-visually-hidden")
      .find((node) => node.id === main.getAttribute("aria-describedby"));
    assert.equal(needs.textContent, "Needs Luma, YouTube");

    const filter = findAllByClass(documentList, "ops-queue-resource-filter")[0];
    const select = filter.querySelector("select");
    assert.deepEqual(
      select.children.map((option) => [option.value, option.textContent]),
      [["all", "Any resource"], ["youtube", "YouTube (2)"], ["luma", "Luma (1)"], ["none", "Nothing external (1)"]],
    );
    select.value = "luma";
    await select.dispatch("change");
    assert.deepEqual(queueRowTitles(documentList), ["Create events on Luma"]);
    const again = findAllByClass(documentList, "ops-queue-resource-filter")[0].querySelector("select");
    again.value = "none";
    await again.dispatch("change");
    assert.deepEqual(queueRowTitles(documentList), ["Plan the quarter"]);
    assert.equal(findAllByClass(documentList, "ops-queue-resource-filter").length, 1);
  });

  test("marks each task's browser need and filters by it, never trusting unclassified work as headless", async () => {
    const tasks = [
      canonicalTask({ id: "studio", description: "Fix thumbnail in Studio", date: "2026-08-12", browserRequirement: "required" }),
      canonicalTask({ id: "api", description: "Refresh metrics via API", date: "2026-08-12", browserRequirement: "headless" }),
      canonicalTask({ id: "unclear", description: "Chase the invoice", date: "2026-08-12" }),
    ];
    const { api, documentList } = createHarness({
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCard: null,
        contextCardId: "",
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    const marks = findAllByClass(documentList, "ops-queue-row").map((row) => {
      const mark = findAllByClass(row, "ops-queue-browser")[0];
      return mark ? mark.getAttribute("aria-label") : null;
    });
    assert.deepEqual(marks, [null, "Browser required", "Runs headless"]);
    // The unclassified row carries no mark: unknown is not headless-safe.
    const filter = findAllByClass(documentList, "ops-queue-browser-filter")[0];
    const select = filter.querySelector("select");
    assert.deepEqual(
      select.children.map((option) => [option.value, option.textContent]),
      [
        ["all", "Any execution need"],
        ["headless", "Headless (1)"],
        ["required", "Browser required (1)"],
        ["unclassified", "Not classified (1)"],
      ],
    );
    // Headless mode keeps only the explicit classification.
    select.value = "headless";
    await select.dispatch("change");
    assert.deepEqual(queueRowTitles(documentList), ["Refresh metrics via API"]);
    // Composing with the resource filter keeps both narrowings.
    const resourceSelect = findAllByClass(documentList, "ops-queue-resource-filter").length
      ? findAllByClass(documentList, "ops-queue-resource-filter")[0].querySelector("select")
      : null;
    if (resourceSelect) {
      resourceSelect.value = "none";
      await resourceSelect.dispatch("change");
      assert.deepEqual(queueRowTitles(documentList), ["Refresh metrics via API"]);
    }
    // Unclassified is its own honest triage bucket.
    const browserAgain = findAllByClass(documentList, "ops-queue-browser-filter")[0].querySelector("select");
    browserAgain.value = "unclassified";
    await browserAgain.dispatch("change");
    assert.deepEqual(queueRowTitles(documentList), ["Chase the invoice"]);
  });

  test("opens on the signed-in operator's tasks and moves the assignee scope through the URL", async () => {
    const mine = Array.from({ length: 27 }, (_, index) =>
      canonicalTask({
        id: `mine-${String(index).padStart(2, "0")}`,
        description: `Mine ${String(index).padStart(2, "0")}`,
        date: "2026-08-12",
        assigneeId: "user-grace",
      }));
    const tasks = [
      ...mine,
      canonicalTask({ id: "sam", description: "Sam's task", date: "2026-08-12", assigneeId: "user-sam" }),
      canonicalTask({ id: "nobody", description: "Nobody's task", date: "2026-08-12", assigneeId: null }),
      canonicalTask({ id: "gone", description: "Former member's task", date: "2026-08-12", assigneeId: "user-gone" }),
    ];
    const harness = createHarness({
      route: { path: "/tasks", params: new URLSearchParams() },
      currentOperator: { id: "user-grace", name: "Grace" },
      userNames: { "user-sam": "Sam", "user-grace": "Grace" },
      workSnapshot: {
        users: [
          { id: "user-sam", name: "Sam" },
          { id: "user-grace", name: "Grace" },
          { id: "user-off", name: "Off", disabled: true },
        ],
      },
      taskRouteContext: {
        date: "", tasks, cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [],
      },
    });
    const { api, documentList, navigations } = harness;
    const assigneeSelect = () =>
      findAllByClass(documentList, "ops-queue-assignee-filter")[0].querySelector("select");
    const total = () => findAllByClass(documentList, "ops-queue-total")[0]?.textContent;

    api.renderTasksSurface([], "queue");
    assert.equal(assigneeSelect().value, "me");
    assert.equal(assigneeSelect().getAttribute("aria-label"), "Filter queue by assignee");
    assert.deepEqual(
      assigneeSelect().querySelectorAll("option").map((option) => [option.value, option.textContent]),
      [["me", "Mine (27)"], ["unassigned", "Unassigned (1)"], ["all", "All (30)"], ["user-sam", "Sam (1)"]],
    );
    assert.equal(queueRowTitles(documentList).length, 25);
    assert.ok(queueRowTitles(documentList).every((title) => title.startsWith("Mine")));
    assert.equal(total(), "Showing 25 of 27 actionable assigned to you, most urgent first");
    await findByText(documentList, "Show all 27", "button").dispatch("click");
    assert.equal(queueRowTitles(documentList).length, 27);
    assert.ok(queueRowTitles(documentList).every((title) => title.startsWith("Mine")));

    // Choosing is navigation: the scope lands in the URL and history.
    assigneeSelect().value = "user-sam";
    await assigneeSelect().dispatch("change");
    assert.equal(navigations.at(-1).path, "/tasks");
    assert.equal(navigations.at(-1).params.get("assignee"), "user-sam");
    assert.equal(navigations.at(-1).options.history, undefined);

    harness.setRoute({ path: "/tasks", params: new URLSearchParams("assignee=user-sam") });
    api.renderTasksSurface([], "queue");
    assert.equal(assigneeSelect().value, "user-sam");
    assert.deepEqual(queueRowTitles(documentList), ["Sam's task"]);
    assert.equal(total(), "1 actionable assigned to Sam, most urgent first");

    harness.setRoute({ path: "/tasks", params: new URLSearchParams("assignee=unassigned") });
    api.renderTasksSurface([], "queue");
    assert.deepEqual(queueRowTitles(documentList), ["Nobody's task"]);
    assert.equal(total(), "1 actionable unassigned, most urgent first");

    harness.setRoute({ path: "/tasks", params: new URLSearchParams("assignee=all&taskId=sam") });
    api.renderTasksSurface([], "queue");
    assert.equal(total(), "Showing 25 of 30 actionable, most urgent first");
    // Back to Mine drops the parameter (a bare /tasks is Mine) and the open task.
    assigneeSelect().value = "me";
    await assigneeSelect().dispatch("change");
    assert.equal(navigations.at(-1).params.has("assignee"), false);
    assert.equal(navigations.at(-1).params.has("taskId"), false);

    // A deep link to someone no longer active still filters to them, named.
    harness.setRoute({ path: "/tasks", params: new URLSearchParams("assignee=user-gone") });
    api.renderTasksSurface([], "queue");
    assert.equal(assigneeSelect().value, "user-gone");
    assert.ok(
      assigneeSelect().querySelectorAll("option").some((option) =>
        option.value === "user-gone" && option.textContent === "user-gone, not active (1)"),
    );
    assert.deepEqual(queueRowTitles(documentList), ["Former member's task"]);
  });

  test("says Mine cannot be shown while the signed-in identity is unknown", () => {
    const harness = createHarness({
      route: { path: "/tasks", params: new URLSearchParams() },
      taskRouteContext: {
        date: "",
        tasks: [canonicalTask({ id: "t", description: "Someone's task", date: "2026-08-12", assigneeId: "user-sam" })],
        cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [],
      },
    });
    harness.api.renderTasksSurface([], "queue");
    assert.deepEqual(queueRowTitles(harness.documentList), []);
    assert.match(
      findAllByClass(harness.documentList, "ops-queue-assignee-empty")[0].textContent,
      /signed-in identity is not known/,
    );
  });

  test("names recurring origin with its own icon", () => {
    const tasks = [
      canonicalTask({
        id: "recurring",
        description: "Weekly standup",
        date: "2026-08-12",
        recurringConfigId: "rc-1",
      }),
    ];
    const { api, documentList } = createHarness({
      taskSourceLabel: () => "Recurring",
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    assert.deepEqual(queueOrigins(documentList), [
      { label: "Recurring", kind: "recurring", icon: "recurring" },
    ]);
  });

  test("names the card, its kind and its template icon in Where", () => {
    const tasks = [
      canonicalTask({
        id: "imported",
        cardId: "card-1",
        description: "[Emails] Send the reminder",
        date: "2026-08-12",
        tags: ["webinar"],
      }),
      canonicalTask({
        id: "legacy",
        cardId: "card-2",
        description: "Check the slides",
        date: "2026-08-12",
      }),
    ];
    const { api, documentList } = createHarness({
      workSnapshot: {
        cardsById: new Map([
          ["card-1", { id: "card-1", title: "LLM evals in practice", tags: ["webinar"] }],
          ["card-2", { id: "card-2", title: "Prompting 101", templateId: "tpl-workshop" }],
        ]),
        templates: [
          { id: "tpl-webinar", type: "webinar", name: "Webinar", icon: "video" },
          { id: "tpl-workshop", type: "workshop", name: "Workshop", icon: "wrench" },
        ],
      },
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    assert.deepEqual(queueOrigins(documentList), [
      { label: "LLM evals in practice", kind: "card", icon: "video" },
      { label: "Prompting 101", kind: "card", icon: "wrench" },
    ]);
    assert.deepEqual(
      findAllByClass(documentList, "ops-queue-origin-type").map((cell) => cell.textContent),
      ["Webinar", "Workshop"],
    );
    // Where is a link to the Card itself, named in full for assistive tech.
    const originLink = findAllByClass(documentList, "ops-queue-origin-link")[0];
    assert.equal(originLink.tagName, "A");
    assert.equal(originLink.href, "/cards?cardId=card-1");
    assert.equal(originLink.getAttribute("aria-label"), "Open card LLM evals in practice · Webinar");
    // No group pill, whatever the tag says.
    assert.equal(findAllByClass(documentList, "ops-queue-tag").length, 0);
  });

  test("names the sponsor a cardless Task is about in Where and opens the deal from it", async () => {
    const task = canonicalTask({
      id: "sponsor-task",
      description: "Chase the signed order form",
      date: "2026-08-12",
      subject: { type: "sponsor-deal", id: "deal-1", label: "Synthetic Sponsor Co", href: "/sponsors/deals/deal-1" },
    });
    const { api, documentList, navigations, openedTasks } = createHarness({
      taskRouteContext: { date: "", tasks: [task], cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [] },
    });

    api.renderTasksSurface([], "queue");
    assert.deepEqual(queueOrigins(documentList), [
      { label: "Synthetic Sponsor Co", kind: "sponsor", icon: "megaphone" },
    ]);
    const link = findAllByClass(documentList, "ops-queue-origin-link")[0];
    assert.equal(link.href, "/sponsors/deals/deal-1");
    assert.equal(link.getAttribute("aria-label"), "Open Synthetic Sponsor Co · Sponsor deal");
    await link.dispatch("click", { metaKey: true });
    assert.equal(navigations.some((entry) => entry.path === "/sponsors/deals/deal-1"), false);
    await link.click();
    assert.equal(navigations.at(-1).path, "/sponsors/deals/deal-1");
    assert.deepEqual(openedTasks, []);
  });

  test("names the sponsor without a link for an account that cannot open the CRM", () => {
    const task = canonicalTask({
      id: "sponsor-task",
      description: "Chase the signed order form",
      date: "2026-08-12",
      subject: { type: "sponsor-deal", id: "deal-1", label: "Synthetic Sponsor Co", href: "/sponsors/deals/deal-1" },
    });
    const { api, documentList } = createHarness({
      taskRouteContext: { date: "", tasks: [task], cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [] },
    });
    setAccessRole("operator");
    try {
      api.renderTasksSurface([], "queue");
    } finally {
      setAccessRole("admin");
    }
    assert.deepEqual(queueOrigins(documentList), [
      { label: "Synthetic Sponsor Co", kind: "sponsor", icon: "megaphone" },
    ]);
    assert.deepEqual(findAllByClass(documentList, "ops-queue-origin-link"), []);
  });

  test("opens the Card from Where and summarises it with its podcast episode", async () => {
    const card = {
      id: "card-pod",
      version: 1,
      title: "Engineering AI-Powered Data Products",
      templateId: "tpl-podcast",
      stage: "preparation",
      status: "active",
      anchorDate: "2026-08-10",
      taskCount: 12,
      openTaskCount: 3,
      ownerId: "grace",
      cardLinks: [{ name: "Guest brief", url: "https://docs.google.com/document/d/brief/edit" }],
      references: [{ name: "Podcast process", url: "content/process/podcast.md" }],
    };
    const tasks = [
      canonicalTask({ id: "later", cardId: card.id, description: "Publish the episode", date: "2026-08-20" }),
      canonicalTask({ id: "sooner", cardId: card.id, description: "Send the guest brief", date: "2026-08-11" }),
    ];
    const requests = [];
    const { api, documentList, openedTasks } = createHarness({
      userNames: { grace: "Grace Meyer" },
      workSnapshot: {
        cardsById: new Map([[card.id, card]]),
        templates: [{ id: "tpl-podcast", type: "podcast", name: "Podcast", icon: "mic" }],
      },
      request: async (url) => {
        requests.push(url);
        if (url === `/api/podcast-episodes?cardId=${card.id}`) {
          return {
            items: [{
              id: "ep-1",
              season: 21,
              episode: 5,
              title: "AI data products",
              guests: [{ name: "Ada Lovelace" }],
              status: "recorded",
              recordingDate: "2026-08-03",
              releaseDate: "2026-09-01",
              links: { youtube: "https://www.youtube.com/watch?v=abc", website: "https://datatalks.club/podcast/ai.html" },
            }],
          };
        }
        return {};
      },
      taskRouteContext: { date: "", tasks, cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [] },
    });

    api.renderTasksSurface([], "queue");
    const origin = findAllByClass(documentList, "ops-queue-origin")[0];
    const link = origin.querySelector(".ops-queue-origin-link");
    const info = origin.querySelector(".ops-queue-origin-info");
    assert.equal(link.href, "/cards?cardId=card-pod");
    assert.equal(info.getAttribute("aria-haspopup"), "dialog");
    assert.equal(info.getAttribute("aria-expanded"), "false");

    // The link is the Card's own page: the app opens it over the queue, a
    // modified click in a new tab. Neither opens the task.
    await link.click();
    assert.deepEqual(openedTasks, []);

    await info.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(info.getAttribute("aria-expanded"), "true");
    const summary = origin.querySelector(".card-hovercard");
    assert.equal(summary.getAttribute("role"), "dialog");
    assert.equal(summary.getAttribute("aria-label"), "Card summary: Engineering AI-Powered Data Products");
    // A few short facts, the episode's first; nothing that repeats the row
    // (title, kind), the next task, the owner, links or an Open button.
    assert.deepEqual(
      summary.querySelectorAll("dt").map((term) => term.textContent),
      ["Episode", "Guests", "Status", "Recording", "Release", "Progress", "Due"],
    );
    const text = summary.textContent;
    assert.match(text, /S21E5 · AI data products/);
    assert.match(text, /Ada Lovelace/);
    assert.match(text, /Recorded/);
    // Dates in the current year omit it, like every other task date.
    assert.match(text, /1 Sept?(?! 2026)/);
    assert.match(text, /9 of 12 tasks done/);
    assert.match(text, /10 Aug · 2 days late/);
    assert.doesNotMatch(text, /Podcast card|Send the guest brief|Grace Meyer|Unassigned/);
    assert.equal(summary.querySelectorAll("a").length, 0);
    assert.equal(summary.querySelectorAll("button").length, 0);

    // The episode loads once per Card; reopening reuses it.
    await info.click();
    assert.equal(origin.querySelector(".card-hovercard"), null);
    await info.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(origin.querySelector(".card-hovercard").textContent, /Ada Lovelace/);
    assert.equal(requests.filter((url) => url.startsWith("/api/podcast-episodes")).length, 1);
  });

  test("summarises a newsletter Card with its issue and slots first", async () => {
    const card = {
      id: "card-news",
      version: 1,
      title: "Weekly email",
      templateId: "tpl-news",
      stage: "preparation",
      status: "active",
      anchorDate: "2026-08-14",
      taskCount: 15,
      openTaskCount: 7,
      cardLinks: [{ name: "Mailchimp newsletter", url: "https://mailchimp.com/x" }],
    };
    const { api, documentList } = createHarness({
      workSnapshot: {
        cardsById: new Map([[card.id, card]]),
        templates: [{ id: "tpl-news", type: "newsletter", name: "Newsletter", icon: "newspaper" }],
      },
      request: async (url) => (url === `/api/newsletter-issues?cardId=${card.id}`
        ? { items: [{
          id: "issue-1", kind: "weekly", label: "Weekly #299", issueNumber: 299, publicationDate: "2026-08-14", status: "planned",
          slots: { primary: { sponsor: "Acme" }, secondary: {} },
        }] }
        : {}),
      taskRouteContext: {
        date: "",
        tasks: [canonicalTask({ id: "n1", cardId: card.id, description: "Write the intro", date: "2026-08-12" })],
        cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [],
      },
    });
    api.renderTasksSurface([], "queue");
    const origin = findAllByClass(documentList, "ops-queue-origin")[0];
    await origin.querySelector(".ops-queue-origin-info").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const summary = origin.querySelector(".card-hovercard");
    const rows = summary.querySelectorAll(".card-hovercard__fact")
      .map((row) => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]);
    assert.deepEqual(rows.slice(0, 4), [
      ["Issue", "Weekly #299"],
      ["Date", "14 Aug"],
      ["Slots", "Primary: Acme · Secondary: open"],
      ["Status", "planned"],
    ]);
    assert.deepEqual(rows.slice(4).map(([label]) => label), ["Progress", "Due"]);
    assert.equal(rows[4][1], "8 of 15 tasks done");
    assert.equal(summary.querySelectorAll("a").length, 0);
  });

  test("summarises a lightning-lesson-podcast Card with its linked episode too", async () => {
    const card = {
      id: "card-llp",
      version: 1,
      title: "Lightning lesson recording",
      templateId: "tpl-llp",
      stage: "preparation",
      status: "active",
      anchorDate: "2026-08-10",
      taskCount: 12,
      openTaskCount: 3,
    };
    const { api, documentList } = createHarness({
      workSnapshot: {
        cardsById: new Map([[card.id, card]]),
        templates: [{ id: "tpl-llp", type: "lightning-lesson-podcast", name: "Maven Lightning Lesson Podcast", icon: "mic" }],
      },
      request: async (url) => (url === `/api/podcast-episodes?cardId=${card.id}`
        ? { items: [{
          id: "ep-llp",
          season: 2,
          episode: 1,
          title: "Shipping LLM features",
          guests: [{ name: "Grace Meyer" }],
          status: "recorded",
          recordingDate: "2026-08-03",
          releaseDate: "2026-09-01",
        }] }
        : {}),
      taskRouteContext: {
        date: "",
        tasks: [canonicalTask({ id: "l1", cardId: card.id, description: "Publish the lesson", date: "2026-08-12" })],
        cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [],
      },
    });
    api.renderTasksSurface([], "queue");
    const origin = findAllByClass(documentList, "ops-queue-origin")[0];
    await origin.querySelector(".ops-queue-origin-info").click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const summary = origin.querySelector(".card-hovercard");
    const rows = summary.querySelectorAll(".card-hovercard__fact")
      .map((row) => [row.querySelector("dt").textContent, row.querySelector("dd").textContent]);
    assert.deepEqual(rows.slice(0, 5), [
      ["Episode", "S2E1 · Shipping LLM features"],
      ["Guests", "Grace Meyer"],
      ["Status", "Recorded"],
      ["Recording", "3 Aug"],
      ["Release", "1 Sept"],
    ]);
    assert.deepEqual(rows.slice(5).map(([label]) => label), ["Progress", "Due"]);
  });

  test("puts instructions and the task's material links behind one icon, not a note", () => {
    const tasks = [
      canonicalTask({
        id: "one",
        description: "Announce in Slack",
        date: "2026-08-12",
        instructionsUrl: "https://docs.google.com/document/d/abc123/edit",
      }),
      canonicalTask({
        id: "many",
        description: "Add the event to the webpage",
        materials: [{ url: "https://github.com/DataTalksClub/site", label: "website" }],
        date: "2026-08-12",
        instructionsUrl: "https://docs.google.com/document/d/sop1/edit",
      }),
      canonicalTask({ id: "none", description: "Plain work", date: "2026-08-12" }),
    ];
    const { api, documentList } = createHarness({
      taskRouteContext: {
        date: "",
        tasks,
        cardId: "",
        filterCard: null,
        contextCardId: "",
        contextCard: null,
        failures: [],
      },
    });

    api.renderTasksSurface([], "queue");
    assert.deepEqual(queueRowTitles(documentList), [
      "Add the event to the webpage",
      "Announce in Slack",
      "Plain work",
    ]);
    assert.deepEqual(findAllByClass(documentList, "ops-queue-note"), []);
    const cells = findAllByClass(documentList, "ops-queue-materials-cell");
    assert.equal(cells.length, 3);
    const menuTrigger = cells[0].querySelector("button");
    assert.equal(menuTrigger.getAttribute("aria-haspopup"), "menu");
    assert.match(menuTrigger.getAttribute("aria-label"), /^2 supporting materials/);
    const items = findAllByClass(cells[0], "dk-menu__item");
    assert.deepEqual(
      items.map((item) => [item.href, item.querySelector(".ops-queue-material-label").textContent]),
      [
        ["https://docs.google.com/document/d/sop1/edit", "Instructions"],
        ["https://github.com/DataTalksClub/site", "Website"],
      ],
    );
    const single = cells[1].querySelector("a");
    assert.equal(single.href, "https://docs.google.com/document/d/abc123/edit");
    assert.equal(single.getAttribute("aria-label"), "Open Instructions · Google Doc (opens in new tab)");
    assert.equal(single.target, "_blank");
    assert.equal(single.rel, "noopener noreferrer");
    for (const item of items) assert.equal(item.target, "_blank");
    assert.equal(cells[2].children.length, 0);
  });

  test("opens a task's process doc from the queue in a new tab", () => {
    const tasks = [
      canonicalTask({ id: "doc", description: "Prepare the guest", date: "2026-08-12", instructionDocId: "guest-prep" }),
      canonicalTask({ id: "gone", description: "Old step", date: "2026-08-12", instructionDocId: "removed" }),
    ];
    const { api, documentList, openedTasks } = createHarness({
      resolveDocReference: (id) =>
        id === "guest-prep" ? { id, title: "Guest prep", path: "content/process/guest-prep.md" } : null,
      taskRouteContext: { date: "", tasks, cardId: "", filterCard: null, contextCardId: "", contextCard: null, failures: [] },
    });

    api.renderTasksSurface([], "queue");
    const cells = findAllByClass(documentList, "ops-queue-materials-cell");
    const byTitle = Object.fromEntries(
      queueRowTitles(documentList).map((title, index) => [title, cells[index].children[0]]),
    );
    const doc = byTitle["Prepare the guest"];
    assert.equal(doc.tagName, "A");
    assert.equal(doc.href, "/process/guest-prep.md");
    assert.equal(doc.target, "_blank");
    assert.equal(doc.rel, "noopener noreferrer");
    assert.equal(doc.getAttribute("aria-label"), "Open process doc Guest prep · Process doc (opens in new tab)");
    // A doc the catalog cannot resolve has no address; the control opens
    // the task, which names the missing doc.
    const missing = byTitle["Old step"];
    assert.equal(missing.tagName, "BUTTON");
    missing.click();
    assert.deepEqual(openedTasks, ["gone"]);
  });

  test("renders the active Cards board as exactly three columns and keeps Done in Archive", () => {
    const active = [
      {
        id: "prep",
        version: 1,
        title: "Prepare",
        stage: "preparation",
        status: "active",
        taskCount: 0,
        openTaskCount: 0,
      },
      {
        id: "announced",
        version: 1,
        title: "Announce",
        stage: "announced",
        status: "active",
        taskCount: 0,
        openTaskCount: 0,
      },
      {
        id: "after-event",
        version: 1,
        title: "Follow up",
        stage: "after-event",
        status: "active",
        taskCount: 0,
        openTaskCount: 0,
      },
    ];
    const archived = {
      id: "done",
      version: 2,
      title: "Completed",
      stage: "done",
      status: "archived",
      taskCount: 1,
      openTaskCount: 0,
      completedAt: "2026-08-05T12:00:00.000Z",
      completedBy: "operator",
      activeStageBeforeCompletion: "after-event",
    };
    const { api, documentList, setRoute, state } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: [...active, archived],
        cardTasks: {
          prep: [],
          announced: [],
          "after-event": [],
          done: [],
        },
      },
    });

    api.renderTasksSurface([], "workflows");
    const columns = findAllByClass(documentList, "workflow-board-column");
    assert.equal(columns.length, 3);
    assert.deepEqual(
      columns.map((column) => column.querySelector("h3").textContent),
      ["Preparation", "Announced", "After event"],
    );
    assert.doesNotMatch(documentList.textContent, /Completed/);
    assert.doesNotMatch(documentList.textContent, /Done/);
    assert.match(documentList.textContent, /Archive \(1\)/);

    setRoute({ path: "/cards/archive", params: new URLSearchParams() });
    api.renderTasksSurface([], "workflows");
    assert.equal(
      findAllByClass(documentList, "workflow-board-column").length,
      0,
    );
    assert.equal(findAllByClass(documentList, "cards-archive-grid").length, 1);
    assert.match(documentList.textContent, /Completed/);
    assert.match(documentList.textContent, /Back to board/);
    assert.equal(state.workSnapshot.activeCards.length, 3);
  });

  test("a refresh redraws the Cards board without dropping focus to the page body", () => {
    const active = [{
      id: "prep",
      version: 1,
      title: "Prepare",
      stage: "preparation",
      status: "active",
      taskCount: 0,
      openTaskCount: 0,
    }];
    const { api, documentList, shellBody } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: { activeCards: active, cards: active, cardTasks: { prep: [] } },
    });
    api.renderTasksSurface([], "workflows");

    // A Card dialog closing onto the board focuses its heading; the next page
    // of Cards then redraws the board.
    const heading = documentList.querySelector("#workflow-board-title");
    heading.setAttribute("tabindex", "-1");
    heading.focus();
    api.renderTasksSurface([], "workflows");
    const redrawnHeading = documentList.querySelector("#workflow-board-title");
    assert.equal(redrawnHeading === heading, false);
    assert.equal(globalThis.document.activeElement === redrawnHeading, true);
    assert.equal(redrawnHeading.getAttribute("tabindex"), "-1");

    const card = documentList.querySelector('.ops-workflow-card[data-card-id="prep"]');
    card.focus();
    api.renderTasksSurface([], "workflows");
    const redrawnCard = documentList.querySelector('.ops-workflow-card[data-card-id="prep"]');
    assert.equal(redrawnCard === card, false);
    assert.equal(globalThis.document.activeElement === redrawnCard, true);

    // Focus outside the list stays where the operator put it.
    const outside = new FakeElement("button");
    shellBody.append(outside);
    outside.focus();
    api.renderTasksSurface([], "workflows");
    assert.equal(globalThis.document.activeElement === outside, true);
  });

  test("groups the archive into newest-first months", () => {
    const archived = [
      {
        id: "old",
        version: 2,
        title: "July card",
        status: "archived",
        stage: "done",
        taskCount: 1,
        openTaskCount: 0,
        completedAt: "2026-07-04T12:00:00.000Z",
        completedBy: "operator",
        activeStageBeforeCompletion: "preparation",
      },
      {
        id: "recent",
        version: 2,
        title: "August card",
        status: "archived",
        stage: "done",
        taskCount: 1,
        openTaskCount: 0,
        completedAt: "2026-08-02T12:00:00.000Z",
        completedBy: "operator",
        activeStageBeforeCompletion: "announced",
      },
    ];
    const { api, documentList } = createHarness({
      route: { path: "/cards/archive", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: [],
        cards: archived,
        cardTasks: { old: [], recent: [] },
      },
    });

    api.renderTasksSurface([], "workflows");
    const months = findAllByClass(documentList, "cards-archive-month-title");
    assert.deepEqual(
      months.map((month) => month.textContent),
      ["August 20261 card", "July 20261 card"],
    );
    assert.deepEqual(
      findAllByClass(documentList, "workflow-board-card").map(
        (card) => card.dataset.cardId,
      ),
      ["recent", "old"],
    );
    assert.equal(findAllByClass(documentList, "cards-archive-grid").length, 2);
  });

  test("shows people, sponsors, and issue chips on board cards", () => {
    const active = [
      {
        id: "pod",
        title: "Playbook",
        stage: "announced",
        anchorDate: "2026-08-17",
        people: ["Tony Zeljkovic", "Juan Manuel Perafan"],
      },
      {
        id: "news",
        title: "Weekly email",
        stage: "preparation",
        anchorDate: "2026-10-20",
        sponsor: "Astronomer",
        issueNumber: "298",
      },
      {
        id: "plain",
        title: "Untitled work",
        stage: "preparation",
        anchorDate: "2026-08-10",
      },
    ];
    const { api, documentList } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: active,
        cardTasks: { pod: [], news: [], plain: [] },
      },
    });

    api.renderTasksSurface([], "workflows");
    const subtitles = findAllByClass(documentList, "workflow-card-subtitle");
    assert.deepEqual(
      subtitles.map((subtitle) => subtitle.textContent),
      ["Astronomer", "Tony Zeljkovic, Juan Manuel Perafan"],
    );
    const issueChips = findAllByClass(documentList, "workflow-card-issue");
    assert.deepEqual(
      issueChips.map((chip) => chip.textContent),
      ["#298"],
    );
  });

  test("splits the archive into Done and Parked categories", async () => {
    const done = {
      id: "done-1",
      version: 2,
      title: "Done card",
      status: "archived",
      stage: "done",
      taskCount: 1,
      openTaskCount: 0,
      anchorDate: "2026-08-01",
      completedAt: "2026-08-05T10:00:00.000Z",
      completedBy: "operator",
      activeStageBeforeCompletion: "after-event",
    };
    const parked = {
      id: "parked-1",
      version: 2,
      title: "Parked card",
      status: "parked",
      stage: "announced",
      taskCount: 2,
      openTaskCount: 1,
      anchorDate: "2026-09-01",
    };
    const { api, documentList } = createHarness({
      route: { path: "/cards/archive", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: [],
        cards: [done, parked],
        cardTasks: { "done-1": [], "parked-1": [] },
        cardsComplete: true,
      },
    });

    api.renderTasksSurface([], "workflows");
    const tabs = findAllByClass(documentList, "archive-category-tab");
    assert.deepEqual(
      tabs.map((tab) => tab.textContent),
      ["Done1", "Parked1"],
    );
    assert.equal(tabs[0].getAttribute("role"), "radio");
    assert.equal(tabs[0].getAttribute("aria-checked"), "true");
    assert.deepEqual(
      findAllByClass(documentList, "workflow-board-card").map(
        (card) => card.dataset.cardId,
      ),
      ["done-1"],
    );

    await tabs[1].dispatch("click");
    api.renderTasksSurface([], "workflows");
    assert.equal(
      findAllByClass(documentList, "archive-category-tab")[1].getAttribute("aria-checked"),
      "true",
    );
    assert.deepEqual(
      findAllByClass(documentList, "workflow-board-card").map(
        (card) => card.dataset.cardId,
      ),
      ["parked-1"],
    );
    const [month] = findAllByClass(documentList, "cards-archive-month-title");
    assert.match(month.textContent, /September 2026/);
  });

  test("filters the board by the Template each Card was created from", async () => {
    const active = [
      {
        id: "news-1",
        title: "Newsletter card",
        stage: "preparation",
        anchorDate: "2026-08-10",
        templateId: "tpl-news",
      },
      {
        id: "news-2",
        title: "Second newsletter card",
        stage: "announced",
        anchorDate: "2026-08-11",
        templateId: "tpl-news",
      },
      {
        id: "pod-1",
        title: "Podcast card",
        stage: "after-event",
        anchorDate: "2026-08-03",
        templateId: "tpl-podcast",
      },
    ];
    const { api, documentList, state, requests } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: active,
        cardTasks: { "news-1": [], "news-2": [], "pod-1": [] },
      },
      request: async () => ({
        templates: [
          { id: "tpl-news", name: "Weekly email" },
          { id: "tpl-podcast", name: "Podcast episode" },
        ],
      }),
    });

    api.renderTasksSurface([], "workflows");
    // Template display names load from the same listing the create-card form
    // uses; the first render falls back to short ids until it answers.
    assert.deepEqual(
      requests.map((request) => request.url),
      ["/api/templates"],
    );
    await nextTicks();
    api.renderTasksSurface([], "workflows");
    const filterSelect = documentList.querySelector(
      ".workflow-board-filter select",
    );
    assert.equal(filterSelect.value, "");
    assert.deepEqual(
      filterSelect.children.map((option) => option.textContent),
      ["All templates", "Podcast episode", "Weekly email"],
    );

    filterSelect.value = "tpl-news";
    filterSelect.dispatch("change");
    api.renderTasksSurface([], "workflows");
    assert.deepEqual(
      findAllByClass(documentList, "workflow-board-card").map(
        (card) => card.dataset.cardId,
      ),
      ["news-1", "news-2"],
    );
    assert.doesNotMatch(documentList.textContent, /shown/);
    // The board's one create action sits in the toolbar beside the filter.
    const toolbar = documentList.querySelector(".workflow-board-filters");
    const create = findByText(toolbar, "Create card", "button");
    assert.equal(create.getAttribute("aria-keyshortcuts"), "c");
    assert.equal(documentList.querySelector(".dk-page-header__actions"), null);

    // A snapshot refresh that leaves no Card behind the chosen Template
    // heals the filter back to "All templates" instead of an empty board.
    const survivor = [active[2]];
    state.workSnapshot.activeCards = survivor;
    state.workSnapshot.cards = survivor;
    api.renderTasksSurface([], "workflows");
    const healedSelect = documentList.querySelector(
      ".workflow-board-filter select",
    );
    assert.equal(healedSelect.value, "");
    assert.equal(
      findAllByClass(documentList, "workflow-board-card").length,
      1,
    );
  });

  test("badges each card with its source Template and links the badge", async () => {
    const active = [
      {
        id: "news-1",
        title: "Weekly email #298 - Astronomer",
        stage: "preparation",
        anchorDate: "2026-10-20",
        templateId: "tpl-news",
      },
      {
        id: "plain",
        title: "Untagged card",
        stage: "preparation",
        anchorDate: "2026-08-10",
      },
    ];
    const { api, documentList, navigations, openedCards } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: active,
        cardTasks: { "news-1": [], plain: [] },
      },
      request: async () => ({
        templates: [
          { id: "tpl-news", name: "Newsletter", icon: "newspaper", type: "newsletter" },
        ],
      }),
    });

    api.renderTasksSurface([], "workflows");
    const preNews = findAllByClass(documentList, "workflow-board-card")
      .find((card) => card.dataset.cardId === "news-1");
    const [preBadge] = findAllByClass(preNews, "workflow-card-template");
    assert.equal(preBadge.textContent, "Template tpl-news");

    await nextTicks();
    api.renderTasksSurface([], "workflows");

    const cards = findAllByClass(documentList, "workflow-board-card");
    const news = cards.find((card) => card.dataset.cardId === "news-1");
    const plain = cards.find((card) => card.dataset.cardId === "plain");
    const [badge] = findAllByClass(news, "workflow-card-template");
    assert.equal(badge.textContent, "Newsletter");
    assert.equal(badge.querySelector("svg").dataset.icon, "newspaper");
    assert.equal(badge.title, "View Newsletter template");
    assert.equal(badge.dataset.templateType, "newsletter");
    // Where the card comes from opens its first row, ahead of the date and
    // issue number; the task count closes the row. No separate badge line above it.
    const [row] = findAllByClass(news, "workflow-card-header");
    assert.equal(news.children[0], row);
    assert.deepEqual(
      row.children.map((child) => child.className),
      ["workflow-card-lead", "workflow-card-count"],
    );
    assert.deepEqual(
      row.children[0].children.map((child) => child.className.split(" ")[0]),
      ["workflow-card-template", "workflow-card-anchor", "workflow-card-issue"],
    );
    assert.equal(
      findAllByClass(badge, "workflow-card-template-label")[0].textContent,
      "Newsletter",
    );
    assert.equal(findAllByClass(news, "workflow-card-meta-top").length, 0);
    assert.equal(
      findAllByClass(plain, "workflow-card-template").length,
      0,
    );

    await badge.dispatch("click", { stopPropagation() {} });
    assert.deepEqual(navigations.at(-1), {
      path: "/templates",
      params: { templateId: "tpl-news" },
      options: {},
    });
    assert.deepEqual(openedCards, []);
  });

  test("drops the template filter control when no Card carries a Template", () => {
    const active = [
      {
        id: "plain",
        title: "Imported card",
        stage: "preparation",
        anchorDate: "2026-08-10",
      },
    ];
    const { api, documentList, requests } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: active,
        cardTasks: { plain: [] },
      },
    });

    api.renderTasksSurface([], "workflows");
    assert.equal(
      findAllByClass(documentList, "workflow-board-filter").length,
      0,
    );
    // The toolbar still carries the board's actions.
    const toolbar = documentList.querySelector(".workflow-board-filters");
    assert.ok(findByText(toolbar, "Create card", "button"));
    assert.ok(findByText(toolbar, "Archive (0)", "button"));
    assert.deepEqual(requests, []);
  });

  test("does not present incomplete Cards or archive collections as empty", () => {
    const { api, documentList, setRoute } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: [],
        cards: [],
        cardTasks: {},
        cardsLoaded: true,
        cardsComplete: false,
        cardTasksComplete: false,
      },
    });

    api.renderTasksSurface([], "workflows");
    assert.match(documentList.textContent, /Card availability is unknown/);
    assert.doesNotMatch(documentList.textContent, /No active cards/);
    assert.match(
      documentList.textContent,
      /remaining pages have not been evaluated/,
    );

    setRoute({ path: "/cards/archive", params: new URLSearchParams() });
    api.renderTasksSurface([], "workflows");
    assert.match(documentList.textContent, /Archive availability is unknown/);
    assert.doesNotMatch(documentList.textContent, /Archive is empty/);
  });

  test("shows the anchor date on each card and orders columns by anchor", () => {
    const active = [
      {
        id: "late",
        title: "Late",
        stage: "preparation",
        anchorDate: "2026-09-01",
      },
      { id: "undated", title: "Undated", stage: "preparation" },
      {
        id: "soon",
        title: "Soon",
        stage: "preparation",
        anchorDate: "2026-08-13",
      },
    ];
    const { api, documentList } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: active,
        cardTasks: { late: [], undated: [], soon: [] },
      },
    });

    api.renderTasksSurface([], "workflows");
    const cards = findAllByClass(documentList, "workflow-board-card");
    assert.deepEqual(
      cards.map((card) => card.dataset.cardId),
      ["soon", "late", "undated"],
    );
    const anchors = findAllByClass(documentList, "workflow-card-anchor");
    assert.deepEqual(
      anchors.map((anchor) => anchor.dataset.anchorDate),
      ["2026-08-13", "2026-09-01"],
    );
    assert.deepEqual(
      anchors.map((anchor) => anchor.textContent),
      ["Tomorrow", "1 Sept"],
    );
    assert.deepEqual(
      anchors.map((anchor) => anchor.className),
      ["workflow-card-anchor is-upcoming", "workflow-card-anchor is-upcoming"],
    );
  });

  test("summarizes card progress as a count and severity flags instead of one meta line", () => {
    const active = [
      {
        id: "risky",
        title: "Risky",
        stage: "preparation",
        anchorDate: "2026-08-10",
      },
    ];
    const { api, documentList } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: active,
        cardTasks: {
          risky: [
            canonicalTask({
              id: "a",
              description: "Done",
              status: "done",
              date: "2026-08-01",
            }),
            canonicalTask({
              id: "b",
              description: "Late",
              date: "2026-08-05",
              requiresFile: true,
            }),
            canonicalTask({
              id: "c",
              description: "Waiting",
              status: "waiting",
              waitingFor: "reply",
            }),
          ],
        },
      },
    });

    api.renderTasksSurface([], "workflows");
    const [card] = findAllByClass(documentList, "workflow-board-card");
    assert.equal(card.className.includes("ops-risk-high"), true);
    assert.equal(
      findAllByClass(card, "workflow-card-anchor")[0].className,
      "workflow-card-anchor is-past",
    );
    assert.equal(
      findAllByClass(card, "workflow-card-count")[0].textContent,
      "1/3 tasks",
    );
    assert.deepEqual(
      findAllByClass(card, "workflow-card-flag").map((flag) => [
        flag.className,
        flag.textContent,
      ]),
      [
        ["workflow-card-flag is-danger", "1 overdue"],
        ["workflow-card-flag is-waiting", "1 waiting"],
        ["workflow-card-flag is-warning", "1 missing proof"],
      ],
    );
    assert.equal(
      card.title,
      "1/3 tasks - 1 overdue - 1 waiting - 1 missing file - 1 missing proof",
    );
  });

  test("marks a fully completed Card with a completion flag instead of an empty last line", async () => {
    const active = [
      {
        id: "done-card",
        title: "Done",
        stage: "after-event",
        anchorDate: "2026-08-10",
      },
    ];
    const { api, documentList } = createHarness({
      route: { path: "/cards", params: new URLSearchParams() },
      workSnapshot: {
        activeCards: active,
        cards: active,
        cardTasks: {
          "done-card": [
            canonicalTask({
              id: "a",
              description: "Done first",
              status: "done",
              date: "2026-08-01",
            }),
            canonicalTask({
              id: "b",
              description: "Done second",
              status: "done",
              date: "2026-08-02",
            }),
          ],
        },
      },
    });

    api.renderTasksSurface([], "workflows");
    const [card] = findAllByClass(documentList, "workflow-board-card");
    assert.equal(
      findAllByClass(card, "workflow-card-count")[0].textContent,
      "2/2 tasks",
    );
    assert.deepEqual(
      findAllByClass(card, "workflow-card-flag").map((flag) => [
        flag.className,
        flag.textContent,
      ]),
      [["workflow-card-flag is-success", "completion"]],
    );
  });

  test("restores Template route state for found, list, and not-found entities", async () => {
    const template = {
      id: "template-1",
      name: "Newsletter",
      type: "workflow",
      version: 2,
      taskDefinitions: [
        { refId: "draft", description: "Draft", offsetDays: 0 },
      ],
    };
    const { api, entityStates } = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates: [template] };
        if (url === "/api/me") return { user: { role: "operator" } };
        if (url === "/api/templates/missing") {
          const error = new Error("Not found");
          error.status = 404;
          throw error;
        }
        throw new Error(`Unexpected request ${url}`);
      },
    });

    await api.resolveTemplateRouteEntity(
      { params: new URLSearchParams({ templateId: "template-1" }) },
      1,
    );
    assert.deepEqual(entityStates.at(-1), {
      kind: "template",
      id: "template-1",
      status: "ready",
    });

    await api.resolveTemplateRouteEntity({ params: new URLSearchParams() }, 1);
    assert.equal(entityStates.at(-1), null);

    await api.resolveTemplateRouteEntity(
      { params: new URLSearchParams({ templateId: "missing" }) },
      1,
    );
    assert.deepEqual(entityStates.at(-1), {
      kind: "template",
      id: "missing",
      status: "not-found",
      error: "Not found",
    });
  });

  test("renders Authored Template projections read-only for every role", async () => {
    const template = {
      id: "template-1",
      name: "Newsletter",
      type: "workflow",
      version: 2,
      sourcePath: "workflow-templates/newsletter.yaml",
      sourceRevision: "1234567890abcdef",
      taskDefinitions: [
        { refId: "draft", description: "Draft", offsetDays: 0 },
      ],
    };
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates: [template] };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.setRuntimeTemplateRoute(
      {
        tasksSection: "templates",
        params: new URLSearchParams({ templateId: "template-1" }),
      },
      { templateId: "template-1" },
    );
    harness.api.renderTasksSurface([], "templates");

    assert.match(harness.documentList.textContent, /Authored templates/);
    assert.ok(
      findByText(harness.documentList, "Edit definition", "button"),
      "Valeria AC: templates editable via web",
    );
    assert.match(
      harness.documentList.textContent,
      /workflow-templates\/newsletter.yaml/,
    );
    assert.match(harness.documentList.textContent, /1234567890ab/);
    assert.match(harness.documentList.textContent, /knowledge repository/);
    assert.ok(findByText(harness.documentList, "Start card", "button"));
    // Nothing was edited here, so there is nothing to reset and no editor open.
    assert.equal(harness.documentList.querySelector("textarea"), null);
    assert.equal(findByText(harness.documentList, "Reset to the Git version…", "button"), undefined);
    assert.equal(findByText(harness.documentList, "Create card", "button"), undefined);
    for (const mutation of [
      "New runtime template",
      "Save template",
      "Delete template",
    ]) {
      assert.equal(
        findByText(harness.documentList, mutation, "button"),
        undefined,
      );
    }
  });

  test("pins JSON definition edits and stays on the template", async () => {
    const template = {
      id: "template-1",
      name: "Synthetic Git-authored workflow",
      type: "synthetic-git-workflow",
      version: 2,
      revision: "rev-2",
      origin: "git",
      sourcePath: "workflow-templates/synthetic-git-workflow.yaml",
      sourceRevision: "rev-2",
      taskDefinitions: [
        { refId: "prepare-output", description: "Prepare a synthetic output", offsetDays: 0 },
      ],
    };
    let current = template;
    const writes = [];
    const harness = createHarness({
      request: async (url, requestOptions = {}) => {
        if (url === "/api/templates") return { templates: [current] };
        if (url === "/api/templates/template-1" && requestOptions.method === "PUT") {
          writes.push(JSON.parse(requestOptions.body));
          current = {
            ...current,
            version: 3,
            revision: "rev-3",
            pinned: true,
            taskDefinitions: writes.at(-1).definition.taskDefinitions,
          };
          return { template: current };
        }
        throw new Error(`Unexpected request ${url} ${requestOptions.method || ""}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.setRuntimeTemplateRoute(
      {
        tasksSection: "templates",
        params: new URLSearchParams({ templateId: "template-1" }),
      },
      { templateId: "template-1" },
    );
    harness.api.renderTasksSurface([], "templates");

    await findByText(harness.documentList, "Edit definition", "button").dispatch("click");
    const editor = harness.documentList.querySelector(".template-editor");
    assert.ok(editor, "the JSON editor takes the next step's place");
    assert.equal(findByText(harness.documentList, "Start card", "button"), undefined, "one filled button while editing");
    const textarea = editor.querySelector("textarea");
    const definition = JSON.parse(textarea.value);
    definition.taskDefinitions[0].description = "Prepare a synthetic output (pinned)";
    textarea.value = JSON.stringify(definition, null, 2);
    await findByText(editor, "Save definition", "button").dispatch("click");

    assert.equal(writes.length, 1);
    assert.equal(writes[0].expectedVersion, 2);
    assert.equal(writes[0].revision, "rev-2");
    for (const owned of ["id", "version", "revision", "origin", "pinned", "base", "sourcePath", "sourceRevision", "sourceBlobSha", "baseSourceRevision", "baseSourceBlobSha"]) {
      assert.equal(writes[0].definition[owned], undefined, `${owned} is server-owned`);
    }
    // The save confirms in place: still the template detail, showing the pin.
    assert.match(harness.documentList.textContent, /Saved as version 3\. New cards use this definition/);
    assert.equal(harness.documentList.querySelector(".template-editor"), null, "the editor closes after a save");
    assert.match(harness.documentList.textContent, /Edited in DataOps/);
    const reset = findByText(harness.documentList, "Reset to the Git version…", "button");
    assert.ok(reset.classList.contains("dk-menu__item--danger"), "Reset is a destructive item in the More menu");
    assert.ok(
      harness.documentList.querySelector(".runtime-template-projection"),
      "save stays on the template instead of dropping to the queue",
    );
  });

  test("keeps one stable Templates shell from loading through ready", async () => {
    const template = {
      id: "template-1",
      name: "Newsletter",
      type: "workflow",
      version: 2,
      triggerType: "manual",
      taskDefinitions: [
        { refId: "draft", description: "Draft", offsetDays: 0 },
      ],
    };
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates: [template] };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    // Before the fetch resolves the shell is already the shell: header,
    // list, and detail regions exist, with a quiet loading note in the list.
    harness.api.renderTasksSurface([], "templates");
    const loading = harness.documentList.querySelector(".runtime-template-inspector");
    assert.ok(loading);
    assert.ok(loading.querySelector(".dk-split"));
    assert.ok(loading.querySelector(".dk-split__list"));
    assert.ok(loading.querySelector(".dk-split__detail"));
    assert.match(
      loading.querySelector(".dk-split__list").textContent,
      /Loading templates/,
    );
    // The search row is part of the shell: it renders before the fetch
    // answers so the operator can type while templates load.
    assert.ok(
      loading.querySelector(".runtime-template-search-input"),
      "the search input exists while loading",
    );

    await harness.api.refreshRuntimeTemplates();
    harness.api.renderTasksSurface([], "templates");
    const ready = harness.documentList.querySelector(".runtime-template-inspector");
    assert.ok(ready);
    assert.equal(
      ready.querySelectorAll(".runtime-template-row").length,
      1,
      "the list fills in; the shell does not swap",
    );
    // The search row is the one deliberate control in the simplified
    // surface (added for "hard to find cards" feedback); the older
    // toolbar/sort/facts experiments stay out.
    for (const removed of [
      ".runtime-template-toolbar",
      ".runtime-template-sort",
      ".runtime-template-result-count",
      ".runtime-template-facts",
      ".runtime-template-support",
      ".ops-template-grid",
    ]) {
      assert.equal(
        harness.documentList.querySelector(removed),
        null,
        `${removed} stays out of the simplified surface`,
      );
    }
  });

  test("keeps the Template list scroll when a Template is selected", async () => {
    const templates = [
      {
        id: "template-1",
        name: "Newsletter",
        type: "workflow",
        version: 2,
        triggerType: "manual",
        taskDefinitions: [],
      },
      {
        id: "template-2",
        name: "Webinar",
        type: "workflow",
        version: 2,
        triggerType: "manual",
        taskDefinitions: [],
      },
    ];
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.renderTasksSurface([], "templates");
    // The list pane's scroller (the first .dk-split__scroll in the split).
    const list = harness.documentList.querySelector(".dk-split__scroll");
    list.scrollTop = 142;
    await list.dispatch("scroll");

    const rows = harness.documentList.querySelectorAll(".runtime-template-row");
    assert.equal(rows.length, 2);
    await rows[1].click();
    assert.deepEqual(harness.navigations.at(-1).params, { templateId: "template-2" });

    // The route change re-renders the surface (and the fetch renders it
    // again); the list must not jump back to the top.
    harness.api.setRuntimeTemplateRoute(
      {
        tasksSection: "templates",
        params: new URLSearchParams({ templateId: "template-2" }),
      },
      { templateId: "template-2" },
    );
    harness.api.renderTasksSurface([], "templates");
    assert.equal(
      harness.documentList.querySelector(".dk-split__scroll").scrollTop,
      142,
    );
  });

  function templateFixture(overrides = {}) {
    return {
      version: 2,
      triggerType: "manual",
      taskDefinitions: [],
      ...overrides,
    };
  }

  test("template search filters rows, counts N of M, and clears", async () => {
    const templates = [
      templateFixture({ id: "tpl-news", name: "Newsletter", type: "newsletter", tags: ["comms"] }),
      templateFixture({ id: "tpl-web", name: "Webinar", type: "webinar", triggerType: "automatic", tags: ["events"] }),
      templateFixture({ id: "tpl-pod", name: "Podcast episode", type: "podcast" }),
    ];
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.renderTasksSurface([], "templates");

    const input = harness.documentList.querySelector(".runtime-template-search-input");
    assert.ok(input, "the list pane has a search input");
    assert.equal(input.getAttribute("aria-label"), "Search templates");
    assert.equal(input.placeholder, "Search templates…");
    const count = () => harness.documentList.querySelector(".dk-split__count").textContent;
    const rowNames = () => harness.documentList.querySelectorAll(".runtime-template-row")
      .map((row) => row.querySelector(".dk-split__name").textContent);
    assert.deepEqual(rowNames(), ["Newsletter", "Podcast episode", "Webinar"]);
    assert.equal(count(), "3");

    // Backend-only trigger modes keep their own group instead of merging.
    const groupNames = () => harness.documentList.querySelectorAll(".runtime-template-group-header")
      .map((header) => header.querySelector(".runtime-template-group-name").textContent);
    assert.deepEqual(groupNames(), ["Manual", "Automatic"]);

    input.value = "webin";
    await input.dispatch("input");
    assert.deepEqual(rowNames(), ["Webinar"]);
    assert.equal(count(), "1 of 3");
    // Typing only refreshes the scroll region: the input element survives.
    assert.equal(harness.documentList.querySelector(".runtime-template-search-input"), input);

    input.value = "comms";
    await input.dispatch("input");
    assert.deepEqual(rowNames(), ["Newsletter"], "tags are searchable");

    input.value = "automatic";
    await input.dispatch("input");
    assert.deepEqual(rowNames(), ["Webinar"], "trigger labels are searchable");

    input.value = "podcast manual";
    await input.dispatch("input");
    assert.deepEqual(rowNames(), ["Podcast episode"], "every term must match somewhere");

    input.value = "zzz-no-match";
    await input.dispatch("input");
    assert.equal(harness.documentList.querySelectorAll(".runtime-template-row").length, 0);
    assert.equal(count(), "0 of 3");
    assert.match(harness.documentList.textContent, /No templates match/);
    const clearEmpty = findByText(harness.documentList, "Clear search", "button");
    assert.ok(clearEmpty, "the empty state offers a clear action");
    await clearEmpty.dispatch("click");
    assert.equal(input.value, "");
    assert.deepEqual(rowNames(), ["Newsletter", "Podcast episode", "Webinar"]);
    assert.equal(count(), "3");

    input.value = "webin";
    await input.dispatch("input");
    const clear = harness.documentList.querySelector(".runtime-template-search-clear");
    assert.equal(clear.hidden, false);
    await clear.dispatch("click");
    assert.equal(input.value, "");
    assert.equal(count(), "3");
    assert.equal(input.focused, true, "clearing returns focus to the search input");

    input.value = "webin";
    await input.dispatch("input");
    await input.dispatch("keydown", { key: "Escape" });
    assert.equal(input.value, "");
    assert.equal(count(), "3");
  });

  test("template groups collapse persistently and open while searching", async () => {
    const templates = [
      templateFixture({ id: "tpl-news", name: "Newsletter", type: "newsletter" }),
      templateFixture({ id: "tpl-web", name: "Webinar", type: "webinar", triggerType: "scheduled" }),
    ];
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.renderTasksSurface([], "templates");

    const headers = () => harness.documentList.querySelectorAll(".runtime-template-group-header");
    assert.equal(headers().length, 2);
    assert.equal(headers()[0].getAttribute("aria-expanded"), "true");
    await headers()[0].dispatch("click");
    assert.equal(headers()[0].getAttribute("aria-expanded"), "false");
    assert.equal(
      harness.documentList.querySelectorAll(".runtime-template-group-rows")[0].hidden,
      true,
    );

    // Collapsing survives a full surface rerender (e.g. after selection).
    harness.api.renderTasksSurface([], "templates");
    assert.equal(headers()[0].getAttribute("aria-expanded"), "false");

    // A search opens collapsed groups so matches stay visible; clearing the
    // query restores the persisted collapsed set.
    const input = harness.documentList.querySelector(".runtime-template-search-input");
    input.value = "news";
    await input.dispatch("input");
    assert.equal(headers().length, 1);
    assert.equal(headers()[0].getAttribute("aria-expanded"), "true");
    assert.equal(harness.documentList.querySelectorAll(".runtime-template-row").length, 1);
    input.value = "";
    await input.dispatch("input");
    assert.equal(headers()[0].getAttribute("aria-expanded"), "false");
  });

  test("template rows show tag pills and honest trigger labels", async () => {
    const templates = [
      templateFixture({ id: "tpl-news", name: "Newsletter", type: "newsletter", tags: ["comms", "weekly"] }),
      templateFixture({ id: "tpl-web", name: "Webinar", type: "webinar", triggerType: "automatic" }),
    ];
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.renderTasksSurface([], "templates");

    const rows = harness.documentList.querySelectorAll(".runtime-template-row");
    assert.deepEqual(
      rows[0].querySelectorAll(".runtime-template-tag").map((pill) => pill.textContent),
      ["comms", "weekly"],
    );
    assert.equal(rows[1].querySelectorAll(".runtime-template-tag").length, 0);
    assert.match(rows[1].textContent, /Automatic/);
    assert.doesNotMatch(rows[1].textContent, /Manual/);
  });

  test("template search text survives selection rerenders", async () => {
    const templates = [
      templateFixture({ id: "tpl-news", name: "Newsletter", type: "newsletter" }),
      templateFixture({ id: "tpl-web", name: "Webinar", type: "webinar" }),
    ];
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.renderTasksSurface([], "templates");

    const input = harness.documentList.querySelector(".runtime-template-search-input");
    input.value = "news";
    await input.dispatch("input");
    assert.equal(harness.documentList.querySelectorAll(".runtime-template-row").length, 1);

    await harness.documentList.querySelector(".runtime-template-row").dispatch("click");
    harness.api.setRuntimeTemplateRoute(
      {
        tasksSection: "templates",
        params: new URLSearchParams({ templateId: "tpl-news" }),
      },
      { templateId: "tpl-news" },
    );
    harness.api.renderTasksSurface([], "templates");
    assert.equal(
      harness.documentList.querySelector(".runtime-template-search-input").value,
      "news",
      "the filter persists across selection rerenders",
    );
    assert.equal(harness.documentList.querySelectorAll(".runtime-template-row").length, 1);
    assert.equal(
      harness.documentList.querySelector(".runtime-template-row").getAttribute("aria-current"),
      "true",
    );
  });

  test("every Templates surface class has an app stylesheet rule", async () => {
    // Regression guard: the stylesheet split dropped the Templates design
    // CSS while the markup kept emitting its classes, so rows rendered with
    // collapsed names and jammed controls. Render the list and a selected
    // detail, collect every emitted class, and require a matching rule.
    const template = {
      id: "template-1",
      name: "Newsletter",
      type: "workflow",
      version: 2,
      sourceRevision: "rev-2",
      taskDefinitions: [
        { refId: "draft", description: "Draft", offsetDays: 0 },
        { refId: "send", description: "Send", offsetDays: 1 },
      ],
    };
    const liveCard = {
      id: "card-1",
      title: "Newsletter run",
      status: "open",
      templateId: "template-1",
      templateVersion: 2,
      templateSourceRevision: "rev-2",
      templateDefinitionSnapshot: { version: 2 },
      openTaskCount: 1,
      updatedAt: new Date().toISOString(),
    };
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates: [template] };
        throw new Error(`Unexpected request ${url}`);
      },
      workSnapshot: {
        cards: [
          liveCard,
          {
            ...liveCard,
            id: "card-2",
            title: "Old newsletter run",
            templateSourceRevision: "rev-1",
          },
        ],
      },
    });
    await harness.api.refreshRuntimeTemplates();

    const renderedClasses = new Set();
    const collectClasses = (element) => {
      for (const token of String(element.className || "").split(/\s+/)) {
        if (token) renderedClasses.add(token);
      }
      for (const child of element.children || []) collectClasses(child);
    };
    harness.api.renderTasksSurface([], "templates");
    collectClasses(harness.documentList);
    harness.api.setRuntimeTemplateRoute(
      {
        tasksSection: "templates",
        params: new URLSearchParams({ templateId: "template-1" }),
      },
      { templateId: "template-1" },
    );
    harness.api.renderTasksSurface([], "templates");
    collectClasses(harness.documentList);

    // Intentionally rule-less by design: the icon is styled by a descendant
    // selector (.runtime-template-row .dk-split__name > svg), the inspector is laid out
    // by the kit (.dk-fill, .dk-split), and the hooks gate behavior, not paint.
    const unstyledByDesign = new Set([
      "runtime-template-trigger-icon",
      "runtime-template-readonly",
      "runtime-template-inspector",
      "runtime-template-projection",
    ]);
    const styles = uncommentCss(readAppCss());
    for (const token of [...renderedClasses].sort()) {
      if (unstyledByDesign.has(token) || token.startsWith("dk-")) continue;
      assert.match(
        styles,
        new RegExp(`\\.${token}(?![\\w-])`),
        `no app stylesheet rule styles .${token} on the Templates surface`,
      );
    }
  });

  test("opens a template preview with one Start card action and navigates live cards", async () => {
    const template = {
      id: "template-1",
      name: "Newsletter",
      type: "workflow",
      version: 2,
    };
    const liveCard = {
      id: "card-1",
      title: "Newsletter run",
      status: "open",
      templateId: "template-1",
      templateVersion: 2,
      templateSourceRevision: "rev-2",
      templateDefinitionSnapshot: { version: 2 },
      openTaskCount: 1,
      updatedAt: new Date().toISOString(),
    };
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") return { templates: [template] };
        throw new Error(`Unexpected request ${url}`);
      },
      workSnapshot: { cards: [liveCard] },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.renderTasksSurface([], "templates");

    const row = harness.documentList.querySelector(".runtime-template-row");
    assert.equal(row.querySelector("button"), null, "a template row only opens the preview");
    assert.equal(findByText(harness.documentList, "Start card", "button"), undefined);
    const emptyPane = harness.documentList.querySelector(".dk-split__empty");
    assert.match(emptyPane.textContent, /Choose a template from the list/);
    await row.dispatch("click");
    assert.deepEqual(harness.navigations.at(-1), {
      path: "/templates",
      params: { templateId: "template-1" },
      options: {},
    });

    harness.api.setRuntimeTemplateRoute(
      {
        tasksSection: "templates",
        params: new URLSearchParams({ templateId: "template-1" }),
      },
      { templateId: "template-1" },
    );
    harness.api.renderTasksSurface([], "templates");

    const start = findByText(harness.documentList, "Start card", "button");
    assert.ok(start);
    assert.equal(
      harness.documentList.querySelectorAll("button").filter((button) => button.textContent === "Start card").length,
      1,
    );
    await start.dispatch("click");
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    assert.ok(overlay, "the preview action starts a card from the selected template");
    assert.equal(overlay.querySelector("select").value, template.id);
    overlay.remove();

    // A live card is a plain link to the Card; the shell turns it into a route change.
    const liveCardsList = harness.documentList.querySelector(".runtime-template-live-cards");
    const liveCardLink = liveCardsList.querySelector("li a");
    assert.equal(liveCardLink.href, "/cards?cardId=card-1");
    assert.equal(liveCardLink.textContent, "Newsletter run");
  });

  test("labels template select options with the template name", async () => {
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates") {
          return {
            templates: [
              { id: "tpl-1", name: "Newsletter" },
              { id: "tpl-2", name: "Podcast" },
            ],
          };
        }
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const select = overlay.querySelector("select");
    const optionTexts = select.children.map((opt) => opt.textContent);
    assert.deepEqual(optionTexts, ["Select template...", "Newsletter", "Podcast"]);
    overlay.remove();
  });

  test("Create card requires a title unless the Template generates one", async () => {
    const posted = [];
    const harness = createHarness({
      request: async (url, init = {}) => {
        if (url === "/api/templates") {
          return {
            templates: [
              { id: "tpl-plain", name: "Plain", taskDefinitions: [] },
              { id: "tpl-news", name: "Newsletter", type: "newsletter", cardTitle: "{date} · #{issue}", taskDefinitions: [] },
            ],
          };
        }
        if (url === "/api/cards" && init.method === "POST") {
          posted.push(JSON.parse(init.body));
          return { card: { id: "card-new" } };
        }
        return {};
      },
    });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const select = overlay.querySelector("select");
    const titleLabel = findAllByClass(overlay, "quick-form-label")
      .find((label) => /^Card title/.test(label.textContent));
    assert.match(titleLabel.textContent, /^Card title$/);

    select.value = "tpl-plain";
    await select.dispatch("change");
    await submitQuickForm(overlay);
    assert.deepEqual(posted, []);
    assert.match(overlay.textContent, /Card title is required\./);

    select.value = "tpl-news";
    await select.dispatch("change");
    assert.match(titleLabel.textContent, /^Card title \(optional\)$/);
    await submitQuickForm(overlay);
    await nextTicks();
    assert.equal(posted.length, 1);
    assert.equal(posted[0].templateId, "tpl-news");
    assert.equal(posted[0].title, undefined);
  });

  test("reviews explicit Card selections and reports partial batch conflicts without retrying", async () => {
    const template = {
      id: "template-1",
      name: "Newsletter",
      type: "workflow",
      version: 3,
      taskDefinitions: [
        { refId: "draft", description: "Draft", offsetDays: 0 },
      ],
    };
    const cards = [
      {
        id: "card-august",
        title: "August",
        templateId: template.id,
        status: "active",
      },
      {
        id: "card-september",
        title: "September",
        templateId: template.id,
        status: "active",
      },
      {
        id: "card-current",
        title: "October",
        templateId: template.id,
        status: "active",
      },
    ];
    let previewCalls = 0;
    let workRefreshes = 0;
    const calls = [];
    const previews = {
      results: [
        {
          cardId: "card-august",
          status: "ready",
          preview: {
            state: "update-available",
            targetTemplateVersion: 3,
            previewToken: "token-august",
            counts: { updated: 1 },
          },
        },
        {
          cardId: "card-september",
          status: "ready",
          preview: {
            state: "update-available",
            targetTemplateVersion: 3,
            previewToken: "token-september",
            counts: { added: 1, retainedCompleted: 1 },
          },
        },
        {
          cardId: "card-current",
          status: "ready",
          preview: {
            state: "current",
            targetTemplateVersion: 3,
            previewToken: "token-current",
            counts: {},
          },
        },
      ],
    };
    const harness = createHarness({
      workSnapshot: { cards },
      refreshWork: async () => {
        workRefreshes += 1;
      },
      request: async (url, options = {}) => {
        calls.push({ url, options });
        if (url === "/api/templates") return { templates: [template] };
        if (url === "/api/cards/template-updates/preview") {
          previewCalls += 1;
          return previews;
        }
        if (url === "/api/cards/template-updates/apply") {
          return {
            results: [
              { cardId: "card-august", status: "applied" },
              { cardId: "card-september", status: "failed" },
            ],
          };
        }
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.refreshRuntimeTemplates();
    harness.api.setRuntimeTemplateRoute(
      {
        tasksSection: "templates",
        params: new URLSearchParams({ templateId: template.id }),
      },
      { templateId: template.id },
    );
    harness.api.renderTasksSurface([], "templates");

    await findByText(
      harness.documentList,
      "Review 3 cards for updates",
      "button",
    ).dispatch("click");
    assert.equal(previewCalls, 1);
    assert.deepEqual(
      JSON.parse(
        calls.find(({ url }) => url.endsWith("/preview")).options.body,
      ),
      { cardIds: ["card-august", "card-september", "card-current"] },
    );
    assert.match(
      harness.documentList.textContent,
      /Nothing is selected automatically/,
    );
    assert.equal(
      findByText(harness.documentList, "Apply 0 selected cards", "button")
        .disabled,
      true,
    );
    const cardCheckbox = (label) =>
      harness.documentList
        .querySelectorAll("input")
        .find(
          (input) => input.getAttribute("aria-label") === `Select ${label}`,
        );
    assert.equal(cardCheckbox("October").disabled, true);

    let checkbox = cardCheckbox("August");
    checkbox.checked = true;
    await checkbox.dispatch("change");
    checkbox = cardCheckbox("September");
    checkbox.checked = true;
    await checkbox.dispatch("change");
    const apply = findByText(
      harness.documentList,
      "Apply 2 selected cards",
      "button",
    );
    assert.equal(apply.disabled, false);
    await apply.dispatch("click");

    const mutation = calls.find(({ url }) => url.endsWith("/apply"));
    assert.deepEqual(JSON.parse(mutation.options.body), {
      updates: [
        { cardId: "card-august", previewToken: "token-august" },
        { cardId: "card-september", previewToken: "token-september" },
      ],
    });
    assert.equal(workRefreshes, 1);
    assert.equal(previewCalls, 1);
    assert.match(
      harness.documentList.textContent,
      /1 card applied · 1 conflict needs a fresh preview/,
    );
    assert.match(
      harness.documentList.textContent,
      /September: conflict \(reload before retrying\)/,
    );

    await findByText(
      harness.documentList,
      "Reload batch previews",
      "button",
    ).dispatch("click");
    assert.equal(previewCalls, 2);
  });

  test("renders Recurring empty/list states and maps pause plus pause-before-delete guidance", async () => {
    const recurring = recurringSnapshot([
      serverSchedule({
        id: "recurring-1",
        description: "Weekly newsletter",
        cronExpression: "0 9 * * 1",
      }),
    ]);
    const calls = [];
    const harness = createHarness({
      model: baseModel({ recurring }),
      request: async (url, options) => {
        calls.push({ url, options });
        if (url === "/api/recurring/recurring-1" && options.method === "PUT")
          return {};
        if (
          url === "/api/recurring/recurring-1" &&
          options.method === "DELETE"
        ) {
          const error = new Error("Pause this schedule before deleting it. The tasks it already generated are kept.");
          error.status = 409;
          throw error;
        }
        throw new Error(`Unexpected request ${url}`);
      },
    });
    harness.api.renderTasksSurface([], "recurring");
    // Create rides on the Schedules list, not in the page header.
    assert.equal(harness.documentList.querySelector(".dk-page-header__actions"), null);
    const schedulesHeader = harness.documentList.querySelector(".dk-collection-header");
    assert.match(schedulesHeader.textContent, /Schedules/);
    const create = findByText(schedulesHeader, "New schedule", "button");
    assert.ok(create);
    assert.equal(create.getAttribute("aria-keyshortcuts"), "c");
    assert.match(harness.documentList.textContent, /Every Monday/);
    assert.match(harness.documentList.textContent, /Next /);

    await findByText(harness.documentList, "Pause", "button").dispatch("click");
    assert.deepEqual(JSON.parse(calls.at(-1).options.body), { enabled: false });

    await findByText(harness.documentList, "Delete", "button").dispatch(
      "click",
    );
    await nextTicks();
    assert.equal(calls.at(-1).options.method, "DELETE");
    assert.match(
      harness.documentList.textContent,
      /Pause this schedule before deleting it\. The tasks it already generated are kept\./,
    );

    harness.setModel(baseModel());
    harness.api.renderTasksSurface([], "recurring");
    assert.match(harness.documentList.textContent, /No recurring schedules yet/);
    assert.equal(harness.documentList.querySelector(".surface-summary"), null);
  });

  test("lists automations next to the schedules and lets an admin change a setting", async () => {
    let version = 3;
    let reminderDays = [14, 10, 3];
    const overview = (canEdit) => ({
      canEdit,
      settingsVersion: version,
      automations: [
        {
          id: "recurring-tasks",
          name: "Recurring tasks",
          description: "Creates the Tasks of every active recurring schedule.",
          runsIn: "Daily job (backend Lambda)",
          scheduleLabel: "Daily at 08:00 UTC",
          nextRunAt: "2026-07-14T08:00:00.000Z",
          lastRun: { at: "2026-07-13T08:00:02.000Z", ok: true, summary: "2 tasks created", source: "recorded" },
          link: null,
          settings: [],
        },
        {
          id: "sponsor-booking-alerts",
          name: "Sponsor booking alerts",
          description: "Notifies about missing sponsor materials.",
          runsIn: "Daily job (backend Lambda)",
          scheduleLabel: "Daily at 08:00 UTC",
          nextRunAt: "2026-07-14T08:00:00.000Z",
          lastRun: { at: "2026-07-13T08:00:03.000Z", ok: false, summary: "Failed: offline", source: "recorded" },
          link: null,
          settings: [{
            key: "sponsorMaterialsReminderDays",
            label: "Materials reminders",
            description: "Days before publication to chase missing sponsor materials.",
            kind: "day-list",
            value: reminderDays,
          }],
        },
        {
          id: "knowledge-publish",
          name: "Knowledge publish",
          description: "Publishes the knowledge repository.",
          runsIn: "GitHub Actions, dataops-knowledge",
          system: true,
          scheduleLabel: "Push to main",
          nextRunAt: null,
          lastRun: null,
          link: "https://github.com/example/actions",
          settings: [],
        },
      ],
      cards: [
        {
          id: "template-tax",
          name: "Tax Report card",
          scheduleLabel: "Monthly on the 1st (Europe/Berlin)",
          leadTime: "Created on the scheduled date",
          skipRule: "One Card per anchor date; missing Tasks are recovered instead of duplicating the Card",
          nextRunAt: "2026-08-01T08:00:00.000Z",
          lastRun: { at: "2026-07-01T08:00:02.000Z", ok: true, summary: "1 card created", source: "recorded" },
          templateLink: "/templates?templateId=tax",
        },
      ],
    });
    const calls = [];
    const harness = createHarness({
      model: baseModel({ recurring: recurringSnapshot([]) }),
      request: async (url, options = {}) => {
        calls.push({ url, options });
        if (url === "/api/automations") return overview(true);
        if (url === "/api/workspace-settings" && options.method === "PUT") {
          const body = JSON.parse(options.body);
          reminderDays = body.sponsorMaterialsReminderDays;
          version += 1;
          return {};
        }
        return {};
      },
    });
    harness.api.renderTasksSurface([], "recurring");
    await nextTicks();
    const section = harness.documentList.querySelector(".ops-automations-section");
    assert.ok(section);
    assert.match(section.textContent, /2 automations/);
    assert.match(section.textContent, /Automatically created cards/);
    assert.match(section.textContent, /Automations \(2\)/);
    assert.match(section.textContent, /Tax Report card/);
    assert.match(section.textContent, /Monthly on the 1st \(Europe\/Berlin\)/);
    assert.match(section.textContent, /Created on the scheduled date/);
    assert.match(section.textContent, /One Card per anchor date/);
    assert.match(section.textContent, /Next Sat 1 Aug, 10:00 CEST/);
    assert.match(section.textContent, /Last run Wed 1 Jul, 10:00 CEST: 1 card created/);
    assert.equal(findByText(section, "Open template", "a").href, "/templates?templateId=tax");
    assert.match(section.textContent, /System jobs \(1\)/);
    assert.match(section.textContent, /Daily at 10:00 CEST/);
    assert.match(section.textContent, /Next Tue 14 Jul, 10:00 CEST/);
    assert.match(section.textContent, /Last run Mon 13 Jul, 10:00 CEST: 2 tasks created/);
    assert.match(section.textContent, /Failed Mon 13 Jul, 10:00 CEST: Failed: offline/);
    assert.match(section.textContent, /Materials reminders:14, 10, 3 days/);
    assert.equal(findByText(section, "Runs on GitHub", "a").href, "https://github.com/example/actions");

    await findByText(section, "Edit", "button").dispatch("click");
    const input = section.querySelector(".automation-setting-form input");
    input.value = "21, x";
    await section.querySelector(".automation-setting-form").dispatch("submit");
    assert.match(section.textContent, /whole numbers of days/);
    assert.equal(calls.filter((call) => call.options.method === "PUT").length, 0);

    section.querySelector(".automation-setting-form input").value = "21, 7";
    await section.querySelector(".automation-setting-form").dispatch("submit");
    await nextTicks();
    const put = calls.find((call) => call.options.method === "PUT");
    assert.deepEqual(JSON.parse(put.options.body), { sponsorMaterialsReminderDays: [21, 7], expectedVersion: 3 });
    assert.match(section.textContent, /Materials reminders:21, 7 days/);
    assert.equal(section.querySelector(".automation-setting-form"), null);
  });

  test("shows automation settings read-only to someone who is not an admin", async () => {
    const harness = createHarness({
      model: baseModel({ recurring: recurringSnapshot([]) }),
      request: async (url) => (url === "/api/automations"
        ? {
          canEdit: false,
          settingsVersion: 1,
          automations: [{
            id: "newsletter-cards",
            name: "Newsletter Cards",
            description: "Creates newsletter Cards.",
            runsIn: "Daily job (backend Lambda)",
            scheduleLabel: "Daily at 08:00 UTC",
            nextRunAt: "2026-01-13T08:00:00.000Z",
            lastRun: null,
            link: null,
            settings: [{ key: "newsletterCardLeadDays", label: "Lead time", description: "Days.", kind: "days", value: 21 }],
          }],
        }
        : {}),
    });
    harness.api.renderTasksSurface([], "recurring");
    await nextTicks();
    const section = harness.documentList.querySelector(".ops-automations-section");
    assert.match(section.textContent, /Daily at 09:00 CET/);
    assert.match(section.textContent, /Lead time:21 days/);
    assert.equal(findByText(section, "Edit", "button"), undefined);
  });

  test("shows the recurring batch in Berlin time across winter and summer", () => {
    const harness = createHarness();
    for (const [date, expected] of [
      ["2026-01-12", /Next Mon 12 Jan at 09:00 CET/],
      ["2026-07-13", /Next Mon 13 Jul at 10:00 CEST/],
    ]) {
      harness.setModel(baseModel({ recurring: recurringSnapshot([{
        id: "berlin-schedule",
        description: "Weekly work",
        enabled: true,
        scheduleLabel: "Every Monday at 09:00",
        nextRunDate: date,
        nextRunLabel: date === "2026-01-12" ? "Mon 12 Jan" : "Mon 13 Jul",
      }]) }));
      harness.api.renderTasksSurface([], "recurring");
      assert.match(harness.documentList.textContent, expected);
      assert.match(harness.documentList.textContent, /Europe\/Berlin/);
      assert.equal(harness.documentList.textContent.includes("Every Monday at 09:00"), false);
    }
  });

  test("exposes recurring Active and Paused state as text without prohibited ARIA", () => {
    const harness = createHarness({
      model: baseModel({
        recurring: recurringSnapshot([
          serverSchedule({
            id: "active-schedule",
            description: "Active schedule",
            cronExpression: "0 9 * * 1",
          }),
          serverSchedule({
            id: "paused-schedule",
            description: "Paused schedule",
            cronExpression: "0 9 * * 2",
            enabled: false,
          }),
        ]),
      }),
    });

    harness.api.renderTasksSurface([], "recurring");
    const statuses = findAllByClass(harness.documentList, "recurring-status");
    assert.deepEqual(
      statuses.map((status) => status.textContent),
      ["Active", "Paused"],
    );
    assert.ok(
      statuses.every((status) => status.getAttribute("aria-label") === null),
    );
    assert.deepEqual(
      statuses.map(
        (status) => findAllByClass(status, "visually-hidden")[0]?.textContent,
      ),
      ["Active", "Paused"],
    );
  });

  test("creates and edits recurring schedules from the Recurring tab", async () => {
    const config = serverSchedule({
      id: "recurring-1",
      description: "Weekly newsletter",
      cronExpression: "0 9 * * 1",
      assigneeId: "user-grace",
    });
    const harness = createHarness({
      model: baseModel({ recurring: recurringSnapshot([config]) }),
      workSnapshot: {
        users: [
          { id: "user-grace", name: "Grace" },
          { id: "user-sam", name: "Sam" },
        ],
      },
    });
    harness.api.renderTasksSurface([], "recurring");

    await findByText(harness.documentList, "New schedule", "button").dispatch(
      "click",
    );
    const createOverlay = findAllByClass(
      harness.shellBody,
      "quick-form-overlay",
    )[0];
    const createInputs = createOverlay.querySelectorAll("input");
    createInputs[0].value = "Daily standup";
    const createSelects = createOverlay.querySelectorAll("select");
    const assigneeSelect = createSelects.at(-2);
    assert.deepEqual(
      assigneeSelect.querySelectorAll("option").map((o) => o.textContent),
      ["Unassigned", "Grace", "Sam"],
    );
    assigneeSelect.value = "user-sam";
    // The browser-need select ships with the honest default: nothing is
    // claimed about the generated tasks until a person classifies them.
    const browserSelect = createSelects.at(-1);
    assert.deepEqual(
      browserSelect.querySelectorAll("option").map((o) => o.value),
      ["unclassified", "headless", "required"],
    );
    assert.equal(browserSelect.value, "unclassified");
    await submitQuickForm(createOverlay);
    await nextTicks();
    assert.equal(harness.requests.at(-1).url, "/api/recurring");
    assert.equal(harness.requests.at(-1).options.method, "POST");
    assert.deepEqual(JSON.parse(harness.requests.at(-1).options.body), {
      description: "Daily standup",
      cronExpression: "0 9 * * *",
      enabled: true,
      assigneeId: "user-sam",
    });

    harness.api.renderTasksSurface([], "recurring");
    await findByText(harness.documentList, "Edit", "button").dispatch("click");
    const editOverlay = findAllByClass(
      harness.shellBody,
      "quick-form-overlay",
    ).at(-1);
    const editInputs = editOverlay.querySelectorAll("input");
    assert.equal(editInputs[0].value, "Weekly newsletter");
    const editSelects = editOverlay.querySelectorAll("select");
    assert.equal(editSelects[0].value, "weekly");
    assert.equal(editSelects[1].value, "1");
    assert.equal(editSelects.at(-2).value, "user-grace");
    assert.equal(editSelects.at(-1).value, "unclassified");
    // The preview echoes the cron that will be sent; the next run is the
    // server's to compute once it stores the schedule.
    assert.match(editOverlay.textContent, /0 9 \* \* 1/);
    editInputs[0].value = "Weekly newsletter prep";
    await submitQuickForm(editOverlay);
    await nextTicks();
    assert.equal(harness.requests.at(-1).url, "/api/recurring/recurring-1");
    assert.equal(harness.requests.at(-1).options.method, "PUT");
    assert.deepEqual(JSON.parse(harness.requests.at(-1).options.body), {
      description: "Weekly newsletter prep",
      cronExpression: "0 9 * * 1",
      enabled: true,
      assigneeId: "user-grace",
    });
  });

  const editButtons = (harness) =>
    findAllByClass(harness.documentList, "task-action-btn").filter((button) => button.textContent === "Edit");

  test("links each schedule to a process doc picked by typing, and lists it on the row", async () => {
    const documents = [
      { id: "sop.finance.prepare-a-bookkeeping-report", title: "Prepare a bookkeeping report", path: "content/06-finance/bookkeeping-report.md", doc_type: "sop" },
      { id: "sop.community.slack.export", title: "Create a Slack dump", path: "content/03-community/slack-export.md", doc_type: "sop" },
      { id: "reference.finance.tax-ids", title: "Bookkeeping tax ids", path: "content/06-finance/tax-ids.md", doc_type: "reference" },
    ];
    const byId = new Map(documents.map((doc) => [doc.id, doc]));
    const harness = createHarness({
      documents,
      resolveDocReference: (ref) => byId.get(ref) || null,
      model: baseModel({
        recurring: recurringSnapshot([
          serverSchedule({ id: "rc-doc", description: "Prepare a bookkeeping report", instructionDocId: "sop.finance.prepare-a-bookkeeping-report" }),
          serverSchedule({ id: "rc-none", description: "Water the plants" }),
        ]),
      }),
    });
    harness.api.renderTasksSurface([], "recurring");

    const docLink = findAllByClass(harness.documentList, "recurring-doc-link")[0];
    assert.equal(docLink.href, "/06-finance/bookkeeping-report.md");
    assert.equal(docLink.target, "_blank");
    assert.match(docLink.textContent, /Prepare a bookkeeping report/);
    assert.match(findAllByClass(harness.documentList, "recurring-fact-doc")[1].textContent, /No process doc/);

    await editButtons(harness)[0].dispatch("click");
    let overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    assert.deepEqual(
      findAllByClass(overlay, "dk-tag-input__chip").map((chip) => chip.dataset.value),
      ["sop.finance.prepare-a-bookkeeping-report"],
    );
    const open = findAllByClass(overlay, "recurring-form-doc-open")[0];
    assert.equal(open.hidden, false);
    assert.equal(open.href, "/06-finance/bookkeeping-report.md");
    assert.equal(open.target, "_blank");

    // Typing finds process docs only; a pick replaces the current doc.
    const field = overlay.querySelector('[data-form-field="instructionDocId"]');
    field.value = "book";
    await field.dispatch("input");
    assert.deepEqual(
      findAllByClass(overlay, "dk-tag-input__option").map((option) => option.dataset.value),
      [],
      "the chosen SOP is not offered again and references are not process docs",
    );
    field.value = "slack";
    await field.dispatch("input");
    await field.dispatch("keydown", { key: "Enter", preventDefault() {} });
    assert.deepEqual(
      findAllByClass(overlay, "dk-tag-input__chip").map((chip) => chip.dataset.value),
      ["sop.community.slack.export"],
    );
    assert.equal(open.href, "/03-community/slack-export.md");
    await submitQuickForm(overlay);
    await nextTicks();
    assert.equal(JSON.parse(harness.requests.at(-1).options.body).instructionDocId, "sop.community.slack.export");

    // Removing the doc clears it on the schedule.
    await editButtons(harness)[0].dispatch("click");
    overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    await findAllByClass(overlay, "dk-tag-input__remove")[0].click();
    assert.equal(findAllByClass(overlay, "recurring-form-doc-open")[0].hidden, true);
    await submitQuickForm(overlay);
    await nextTicks();
    assert.equal(JSON.parse(harness.requests.at(-1).options.body).instructionDocId, null);

    // A schedule without a doc sends none.
    await editButtons(harness)[1].dispatch("click");
    overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    await submitQuickForm(overlay);
    await nextTicks();
    assert.equal("instructionDocId" in JSON.parse(harness.requests.at(-1).options.body), false);
  });

  test("manages focus and dialog semantics for recurring create and edit forms", async () => {
    const config = serverSchedule({
      id: "recurring-focus",
      description: "Focus-safe schedule",
      cronExpression: "0 9 * * 1",
    });
    const harness = createHarness({
      model: baseModel({ recurring: recurringSnapshot([config]) }),
    });
    harness.api.renderTasksSurface([], "recurring");

    const createOpener = findByText(
      harness.documentList,
      "New schedule",
      "button",
    );
    harness.document.activeElement = createOpener;
    await createOpener.dispatch("click");
    const createOverlay = findAllByClass(
      harness.shellBody,
      "quick-form-overlay",
    )[0];
    const createPanel = createOverlay.querySelector('[role="dialog"]');
    const createTitle = createOverlay.querySelector("strong");
    assert.ok(createTitle.getAttribute("id"));
    assert.equal(
      createPanel.getAttribute("aria-labelledby"),
      createTitle.getAttribute("id"),
    );
    const createDescription = createOverlay.querySelector('input[type="text"]');
    assert.equal(createDescription.focused, true);

    const first = createOverlay.querySelector("button");
    const last = findByText(createOverlay, "Create schedule", "button");
    let prevented = false;
    harness.document.activeElement = last;
    await createOverlay.dispatch("keydown", {
      key: "Tab",
      shiftKey: false,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(first.focused, true);

    prevented = false;
    harness.document.activeElement = first;
    await createOverlay.dispatch("keydown", {
      key: "Tab",
      shiftKey: true,
      preventDefault: () => {
        prevented = true;
      },
    });
    assert.equal(prevented, true);
    assert.equal(last.focused, true);

    harness.document.activeElement = createDescription;
    await createOverlay.dispatch("keydown", {
      key: "Escape",
      preventDefault() {},
    });
    assert.equal(createOverlay.removed, true);
    assert.equal(createOpener.focused, true);

    harness.api.renderTasksSurface([], "recurring");
    const editOpener = findByText(harness.documentList, "Edit", "button");
    harness.document.activeElement = editOpener;
    await editOpener.dispatch("click");
    const editOverlay = findAllByClass(
      harness.shellBody,
      "quick-form-overlay",
    ).at(-1);
    const editPanel = editOverlay.querySelector('[role="dialog"]');
    const editTitle = editOverlay.querySelector("strong");
    assert.equal(
      editPanel.getAttribute("aria-labelledby"),
      editTitle.getAttribute("id"),
    );
    assert.equal(editOverlay.querySelector('input[type="text"]').focused, true);

    await editOverlay.dispatch("keydown", {
      key: "Escape",
      preventDefault() {},
    });
    assert.equal(editOverlay.removed, true);
    assert.equal(editOpener.focused, true);
  });

  test("reports Queue load state in the Tasks surface instead of a hidden status line", async () => {
    const loading = createHarness({
      model: baseModel({
        stats: {
          activeCards: 0,
          followUpTasks: 0,
          liveLoaded: false,
          missingProofTasks: 0,
        },
      }),
    });
    loading.api.renderTasksSurface([], "queue");
    const loadingSummary =
      loading.documentList.querySelector(".surface-summary");
    assert.equal(loadingSummary, null, "loading banner is not shown during normal loading");
    const loadingBoard = loading.documentList.querySelector(".ops-queue-board");
    assert.equal(loadingBoard.dataset.loadState, "loading");
    const skeleton = loadingBoard.querySelector(".ops-queue-skeleton");
    assert.ok(skeleton, "queue skeleton is rendered while loading");
    assert.equal(skeleton.getAttribute("aria-busy"), "true");
    assert.equal(loadingBoard.querySelector(".ops-empty"), null, "unavailable state is not rendered while loading");

    const refreshes = [];
    const failed = createHarness({
      model: baseModel({
        runtime: {
          connected: false,
          errors: ["Synthetic route failure (503)"],
        },
        stats: {
          activeCards: 0,
          followUpTasks: 0,
          liveLoaded: false,
          missingProofTasks: 0,
          workErrors: ["Synthetic route failure (503)"],
        },
      }),
      workSnapshot: {
        tasks: [],
        todayLoaded: false,
        overdueLoaded: false,
        waitingLoaded: false,
      },
      refreshWork: async (options) => refreshes.push(options),
    });
    failed.api.renderTasksSurface([], "queue");
    const outage = failed.documentList.querySelector(".surface-summary");
    assert.equal(outage.dataset.summaryState, "unavailable");
    assert.equal(
      outage.querySelector(".surface-summary-line").getAttribute("role"),
      "alert",
    );
    assert.equal(
      outage.querySelector(".surface-summary-detail").textContent,
      "Synthetic route failure (503)",
    );
    // The queue board names the outage where the rows would be; it never
    // renders an empty-looking list for data it does not have.
    const outageBoard = failed.documentList.querySelector(".ops-queue-board");
    assert.equal(outageBoard.dataset.loadState, "unavailable");
    assert.equal(
      outageBoard.querySelector(".ops-empty").dataset.state,
      "unavailable",
    );
    assert.equal(findAllByClass(outageBoard, "ops-queue-row").length, 0);
    await outage.querySelector(".surface-summary-retry").dispatch("click");
    await nextTicks();
    assert.deepEqual(refreshes, [{ rerender: false }]);
    assert.deepEqual(
      failed.documentRefreshes,
      ["tasks"],
      "the retry re-renders only through the owning-route callback",
    );

    const partial = createHarness({
      model: baseModel({
        runtime: { connected: true, errors: ["Waiting source unavailable"] },
        stats: {
          activeCards: 1,
          followUpTasks: 1,
          liveLoaded: true,
          missingProofTasks: 0,
          workErrors: ["Waiting source unavailable"],
        },
      }),
      workSnapshot: {
        tasks: [canonicalTask({ id: "task-1", description: "Ship" })],
      },
    });
    partial.api.renderTasksSurface([], "queue");
    const partialSummary =
      partial.documentList.querySelector(".surface-summary");
    assert.equal(partialSummary.dataset.summaryState, "partial");
    assert.match(partialSummary.textContent, /1 known work item/);
    assert.match(
      partialSummary.textContent,
      /follow-ups unknown/,
      "a source that did not answer has no count, not a zero",
    );
    assert.match(
      partialSummary.textContent,
      /Some task sources are unavailable/,
    );

    const empty = createHarness();
    empty.api.renderTasksSurface([], "queue");
    const emptySummary = empty.documentList.querySelector(".surface-summary");
    assert.equal(emptySummary.dataset.summaryState, "empty");
    assert.match(emptySummary.textContent, /No tasks are open in this queue/);
    assert.equal(emptySummary.querySelector(".surface-summary-retry"), null);
  });

  test("a failed queue renders an unavailable board, never zero work", () => {
    const failed = createHarness({
      model: baseModel({
        runtime: {
          connected: false,
          errors: ["Synthetic route failure (503)"],
        },
        stats: {
          activeCards: 0,
          followUpTasks: 0,
          liveLoaded: false,
          missingProofTasks: 0,
          todayLoaded: false,
          overdueLoaded: false,
          waitingLoaded: false,
          workErrors: ["Synthetic route failure (503)"],
        },
      }),
      workSnapshot: {
        tasks: [],
        todayLoaded: false,
        overdueLoaded: false,
        waitingLoaded: false,
      },
    });
    failed.api.renderTasksSurface([], "queue");
    const failedSummary = failed.documentList.querySelector(".surface-summary");
    assert.equal(failedSummary.dataset.summaryState, "unavailable");
    assert.equal(
      failedSummary.textContent.includes("0 known"),
      false,
      "unavailable work is not summarized as zero items",
    );
    const board = failed.documentList.querySelector(".ops-queue-board");
    assert.equal(board.dataset.loadState, "unavailable");
    const unavailable = board.querySelector(".ops-empty");
    assert.equal(unavailable.dataset.state, "unavailable");
    assert.match(unavailable.textContent, /Live work data unavailable/);
    assert.equal(findAllByClass(board, "ops-queue-row").length, 0);
    assert.equal(board.querySelector(".ops-queue-total"), null);
    assert.equal(
      board.querySelector(".ops-queue-history"),
      null,
      "a failed queue renders no counts, not zeros",
    );
    assert.equal(
      failed.documentList.textContent.includes(" 0 "),
      false,
      "failed sources are not interpreted as zero work",
    );

    const partialOutage = createHarness({
      model: baseModel({
        runtime: { connected: true, errors: ["Synthetic route failure (503)"] },
        stats: {
          activeCards: 0,
          followUpTasks: 0,
          liveLoaded: true,
          missingProofTasks: 0,
          todayLoaded: false,
          overdueLoaded: false,
          waitingLoaded: false,
          workErrors: ["Synthetic route failure (503)"],
        },
      }),
      workSnapshot: {
        tasks: [],
        todayLoaded: false,
        overdueLoaded: false,
        waitingLoaded: false,
      },
    });
    partialOutage.api.renderTasksSurface([], "queue");
    const partialSummary =
      partialOutage.documentList.querySelector(".surface-summary");
    assert.equal(partialSummary.dataset.summaryState, "partial");
    assert.match(partialSummary.textContent, /known work items unknown/);
    assert.equal(
      partialSummary.textContent.includes("0 known"),
      false,
      "a silent task source has no count, not a zero",
    );
  });

  test("reports Recurring and Templates load state in their own sections", async () => {
    const refreshes = [];
    const unavailable = createHarness({
      model: baseModel({
        recurring: {
          configs: [],
          disabled: [],
          enabled: [],
          errors: ["Recurring API request failed"],
          loaded: false,
        },
      }),
      refreshRecurring: async () => refreshes.push("recurring"),
    });
    unavailable.api.renderTasksSurface([], "recurring");
    const summary = unavailable.documentList.querySelector(".surface-summary");
    assert.equal(summary.dataset.summaryState, "unavailable");
    assert.equal(summary.dataset.summaryId, "tasks-recurring");
    assert.match(
      summary.textContent,
      /Recurring schedules could not be loaded/,
    );
    await summary.querySelector(".surface-summary-retry").dispatch("click");
    await nextTicks();
    assert.deepEqual(refreshes, ["recurring"]);

    const ready = createHarness({
      model: baseModel({
        recurring: recurringSnapshot([
          {
            id: "recurring-1",
            description: "Weekly newsletter",
            cronExpression: "0 9 * * 1",
            enabled: true,
          },
        ]),
      }),
    });
    ready.api.renderTasksSurface([], "recurring");
    const readySummary = ready.documentList.querySelector(".surface-summary");
    assert.equal(
      readySummary,
      null,
      "successful loads do not repeat in a READY sentence",
    );

    const templates = createHarness({
      request: async (url) => {
        if (url === "/api/templates") throw new Error("Templates unavailable");
        return {};
      },
    });
    await templates.api.refreshRuntimeTemplates();
    templates.api.renderTasksSurface([], "templates");
    const templateSummary =
      templates.documentList.querySelector(".surface-summary");
    assert.equal(templateSummary.dataset.summaryState, "partial");
    assert.equal(
      templateSummary.querySelector(".surface-summary-detail").textContent,
      "Templates unavailable",
    );
  });

  test("refreshes a stale Recurring row mutation without replacing the current view", async () => {
    const config = serverSchedule({
      id: "recurring-stale",
      description: "Weekly newsletter",
      cronExpression: "0 9 * * 1",
    });
    let releaseRequest;
    let completeMutation;
    const refreshes = [];
    const harness = createHarness({
      model: baseModel({
        recurring: recurringSnapshot([config]),
      }),
      refreshRecurring: async ({ rerender }) => {
        refreshes.push({ rerender });
        await new Promise((resolve) => {
          completeMutation = resolve;
        });
      },
      request: async () =>
        new Promise((resolve) => {
          releaseRequest = resolve;
        }),
    });
    harness.api.renderTasksSurface([], "recurring");
    const pause = findByText(harness.documentList, "Pause", "button");

    const mutation = pause.click();
    harness.setActiveRouteToken(2);
    await nextTicks();
    releaseRequest();
    await nextTicks();
    completeMutation();
    await mutation;
    await nextTicks();

    assert.deepEqual(refreshes, [{ rerender: false }]);
    assert.deepEqual(harness.documentRefreshes, []);
    assert.equal(
      pause.isConnected,
      true,
      "the stale mutation must not replace the newer view",
    );
  });

  test("keeps a stale Recurring summary retry from re-rendering the newer route", async () => {
    let finishRefresh;
    const refreshes = [];
    const harness = createHarness({
      model: baseModel({
        recurring: {
          configs: [],
          enabled: [],
          disabled: [],
          errors: ["Synthetic route failure (503)"],
          loaded: false,
        },
      }),
      refreshRecurring: async ({ rerender }) => {
        refreshes.push({ rerender });
        await new Promise((resolve) => {
          finishRefresh = resolve;
        });
      },
    });
    harness.api.renderTasksSurface([], "recurring");
    const retry = harness.documentList.querySelector(".surface-summary-retry");

    const retryClick = retry.click();
    harness.setActiveRouteToken(2);
    finishRefresh();
    await retryClick;
    await nextTicks();

    assert.deepEqual(refreshes, [{ rerender: false }]);
    assert.deepEqual(harness.documentRefreshes, []);
    assert.equal(retry.isConnected, true);
  });

  test("refreshes a stale successful quick Task without replacing the newer view", async () => {
    let releaseMutation;
    const refreshes = [];
    const harness = createHarness({
      request: (url) =>
        url === "/api/tasks"
          ? new Promise((resolve) => {
              releaseMutation = () => resolve({ task: { id: "task-created" } });
            })
          : {},
      refreshWork: async ({ rerender }) => {
        refreshes.push({ rerender });
      },
    });
    harness.api.openQuickTaskForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const inputs = overlay.querySelectorAll("input");
    inputs.find((input) => input.type === "text").value = "Prepare release";
    inputs.find((input) => input.type === "date").value = "2026-08-15";

    const mutation = submitQuickForm(overlay);
    await nextTicks();
    harness.setActiveRouteToken(2);
    releaseMutation();
    await mutation;
    await nextTicks();

    assert.deepEqual(refreshes, [{ rerender: false }]);
    assert.deepEqual(harness.openedTasks, []);
    assert.deepEqual(harness.documentRefreshes, []);
    assert.equal(overlay.removed, true);
  });

  test("offers optional task groups in the quick Card form", async () => {
    const bodies = [];
    const harness = createHarness({
      request: async (url, options = {}) => {
        if (url === "/api/templates")
          return {
            templates: [
              {
                id: "tpl-news",
                name: "Newsletter",
                taskDefinitions: [
                  { refId: "core", description: "Core", offsetDays: 0 },
                  { refId: "extra", description: "Extra", offsetDays: 1, optionalGroup: "secondary" },
                ],
              },
            ],
          };
        if (url === "/api/cards") {
          bodies.push(JSON.parse(options.body));
          return { card: { id: "card-1" } };
        }
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    overlay.querySelector("select").value = "tpl-news";
    await overlay.querySelector("select").dispatch("change");
    const boxes = overlay.querySelectorAll('.quick-form-groups input[type="checkbox"]');
    assert.equal(boxes.length, 1);
    assert.match(boxes[0].parentElement.textContent, /secondary/);
    boxes[0].checked = true;
    overlay.querySelector('input[type="text"]').value = "Synthetic issue";

    await submitQuickForm(overlay);
    assert.deepEqual(bodies, [
      {
        templateId: "tpl-news",
        anchorDate: "2026-08-12",
        title: "Synthetic issue",
        optionalGroups: ["secondary"],
      },
    ]);
    assert.deepEqual(harness.openedCards, ["card-1"]);
  });

  test("refreshes a stale successful quick Card without replacing the newer view", async () => {
    let releaseMutation;
    const refreshes = [];
    const harness = createHarness({
      request: async (url) => {
        if (url === "/api/templates")
          return { templates: [{ id: "template-uuid", name: "Newsletter" }] };
        if (url === "/api/cards") {
          return new Promise((resolve) => {
            releaseMutation = () => resolve({ card: { id: "card-created" } });
          });
        }
        throw new Error(`Unexpected request ${url}`);
      },
      refreshWork: async ({ rerender }) => {
        refreshes.push({ rerender });
      },
    });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    overlay.querySelector("select").value = "template-uuid";
    const inputs = overlay.querySelectorAll("input");
    inputs[0].value = "August newsletter";
    inputs[1].value = "2026-08-20";

    const mutation = submitQuickForm(overlay);
    await nextTicks();
    harness.setActiveRouteToken(2);
    releaseMutation();
    await mutation;
    await nextTicks();

    assert.deepEqual(refreshes, [{ rerender: false }]);
    assert.deepEqual(harness.openedCards, []);
    assert.deepEqual(harness.documentRefreshes, []);
    assert.equal(overlay.removed, true);
  });

  test("refreshes a stale successful recurring form without replacing the newer view", async () => {
    let releaseMutation;
    let finishRefresh;
    const refreshes = [];
    const harness = createHarness({
      model: baseModel({
        recurring: recurringSnapshot([]),
      }),
      refreshRecurring: async ({ rerender }) => {
        refreshes.push({ rerender });
        await new Promise((resolve) => {
          finishRefresh = resolve;
        });
      },
      request: () =>
        new Promise((resolve) => {
          releaseMutation = resolve;
        }),
    });
    harness.api.renderTasksSurface([], "recurring");
    await findByText(harness.documentList, "New schedule", "button").dispatch(
      "click",
    );
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    overlay.querySelector('input[type="text"]').value = "Daily standup";

    const mutation = submitQuickForm(overlay);
    await nextTicks();
    harness.setActiveRouteToken(2);
    releaseMutation();
    await nextTicks();
    finishRefresh();
    await mutation;
    await nextTicks();

    assert.deepEqual(refreshes, [{ rerender: false }]);
    assert.deepEqual(harness.documentRefreshes, []);
    assert.equal(overlay.removed, true);
  });

  test("keeps a failed quick Task in its own form with retained input and no toast", async () => {
    const harness = createHarness({
      request: async () => {
        const error = new Error("Synthetic route failure (503)");
        error.status = 503;
        throw error;
      },
    });
    harness.api.openQuickTaskForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const create = findByText(overlay, "Create task", "button");
    const description = overlay
      .querySelectorAll("input")
      .find((input) => input.type === "text");
    description.value = "Prepare release";
    await submitQuickForm(overlay);
    await nextTicks();

    const feedback = overlay.querySelector(".form-feedback");
    assert.equal(feedback.dataset.feedbackState, "error");
    const alertNode = feedback.querySelector(".form-feedback-error");
    assert.equal(alertNode.getAttribute("role"), "alert");
    assert.match(alertNode.textContent, /Synthetic route failure \(503\)/);
    assert.match(alertNode.textContent, /Select Create task to retry/);
    assert.equal(alertNode.focused, true);
    assert.equal(description.value, "Prepare release", "input is retained");
    assert.equal(create.disabled, false);
    assert.equal(create.getAttribute("aria-busy"), null);
    assert.equal(overlay.removed, false);
  });

  test("gives a conflicting quick Task explicit reload, retry, and discard paths", async () => {
    const refreshes = [];
    const harness = createHarness({
      request: async (url) => {
        if (url !== "/api/tasks") throw new Error(`Unexpected request ${url}`);
        const error = new Error("Work queue moved");
        error.status = 409;
        throw error;
      },
      refreshWork: async ({ rerender }) => {
        refreshes.push({ rerender });
      },
    });
    harness.api.openQuickTaskForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const inputs = overlay.querySelectorAll("input");
    inputs[0].value = "Prepare release";
    inputs[1].value = "2026-08-15";
    await submitQuickForm(overlay);
    await nextTicks();

    const feedback = overlay.querySelector(".form-feedback");
    assert.equal(feedback.dataset.feedbackState, "conflict");
    assert.match(feedback.textContent, /conflict while creating this Task/);
    assert.match(feedback.textContent, /Create task to retry/);
    assert.match(feedback.textContent, /Close to discard this draft/);
    assert.equal(inputs[0].value, "Prepare release");

    await submitQuickForm(overlay);
    await nextTicks();
    const recoveryActions = overlay.querySelectorAll(".quick-form-retry");
    assert.equal(
      recoveryActions.length,
      1,
      "a repeated conflict replaces the previous recovery action",
    );

    await findByText(overlay, "Review current work", "button").click();
    await nextTicks();
    assert.deepEqual(refreshes, [{ rerender: true }]);
    assert.equal(overlay.removed, true);
  });

  test("moves initial focus into quick Task and Card dialogs", async () => {
    const taskHarness = createHarness();
    taskHarness.api.openQuickTaskForm();
    const taskOverlay = findAllByClass(
      taskHarness.shellBody,
      "quick-form-overlay",
    )[0];
    const description = taskOverlay
      .querySelectorAll("input")
      .find((input) => input.type === "text");
    assert.equal(description.focused, true);

    const cardHarness = createHarness({
      request: async (url) =>
        url === "/api/templates"
          ? { templates: [{ id: "template-uuid", name: "Newsletter" }] }
          : {},
    });
    await cardHarness.api.openQuickWorkflowForm();
    const cardOverlay = findAllByClass(
      cardHarness.shellBody,
      "quick-form-overlay",
    )[0];
    const title = cardOverlay
      .querySelectorAll("input")
      .find((input) => input.type === "text");
    assert.equal(title.focused, true);
  });

  test("returns a failed pause to the schedule row that started it", async () => {
    const recurring = recurringSnapshot([
      {
        id: "recurring-1",
        description: "Weekly newsletter",
        cronExpression: "0 9 * * 1",
        enabled: true,
      },
    ]);
    const harness = createHarness({
      model: baseModel({ recurring }),
      request: async () => {
        throw new Error("Synthetic route failure (503)");
      },
    });
    harness.api.renderTasksSurface([], "recurring");
    const pause = findByText(harness.documentList, "Pause", "button");
    await pause.dispatch("click");
    await nextTicks();

    const rowError = harness.documentList.querySelector(".recurring-row-error");
    assert.equal(rowError.getAttribute("role"), "alert");
    assert.match(rowError.textContent, /Could not pause this schedule/);
    assert.match(rowError.textContent, /Select Pause to retry/);
    assert.equal(rowError.focused, true);
    assert.equal(
      findByText(harness.documentList, "Pause", "button").disabled,
      false,
      "the retry control stays usable",
    );
  });

  test("authoritatively reloads a conflicting recurring schedule when Cancel is used", async () => {
    const config = {
      id: "recurring-conflict",
      description: "Weekly newsletter",
      cronExpression: "0 9 * * 1",
      enabled: true,
    };
    const refreshes = [];
    const harness = createHarness({
      model: baseModel({ recurring: recurringSnapshot([config]) }),
      request: async (url, options = {}) => {
        if (url !== "/api/recurring/recurring-conflict")
          throw new Error(`Unexpected request ${url}`);
        if (options.method !== "PUT") return {};
        const error = new Error("Schedule changed elsewhere");
        error.status = 409;
        throw error;
      },
      refreshRecurring: async ({ rerender }) => {
        refreshes.push({ rerender });
      },
    });
    harness.api.renderTasksSurface([], "recurring");
    await findByText(harness.documentList, "Edit", "button").dispatch("click");
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    overlay.querySelector('input[type="text"]').value =
      "Weekly newsletter prep";
    await submitQuickForm(overlay);
    await nextTicks();

    const feedback = overlay.querySelector(".form-feedback");
    assert.equal(feedback.dataset.feedbackState, "conflict");
    assert.match(
      feedback.textContent,
      /Cancel to discard this draft and reload schedules/,
    );

    await findByText(overlay, "Cancel", "button").click();
    await nextTicks(3);
    assert.deepEqual(refreshes, [{ rerender: false }]);
    assert.deepEqual(harness.documentRefreshes, ["tasks"]);
    assert.equal(overlay.removed, true);
  });

  test("validates and creates quick Tasks with the canonical mutation shape", async () => {
    const { api, openedTasks, requests, shellBody } = createHarness({
      request: async (url) =>
        url === "/api/tasks" ? { task: { id: "task-created" } } : {},
    });
    api.openQuickTaskForm();
    const overlay = findAllByClass(shellBody, "quick-form-overlay")[0];
    const create = findByText(overlay, "Create task", "button");
    await submitQuickForm(overlay);
    const validation = findAllByClass(overlay, "field-error").filter(
      (node) => !node.hidden,
    );
    assert.deepEqual(
      validation.map((node) => node.textContent),
      ["Task description is required."],
    );
    const description = overlay
      .querySelectorAll("input")
      .find((input) => input.type === "text");
    assert.equal(description.getAttribute("aria-invalid"), "true");
    assert.equal(
      description.getAttribute("aria-describedby"),
      validation[0].getAttribute("id"),
    );
    assert.equal(description.focused, true);
    assert.equal(
      overlay.querySelector(".form-feedback-error").hidden,
      true,
      "validation stays in the form, not in a global toast",
    );
    assert.equal(requests.length, 0);

    const inputs = overlay.querySelectorAll("input");
    inputs.find((input) => input.type === "text").value = "Prepare release";
    inputs.find((input) => input.type === "date").value = "2026-08-15";
    await submitQuickForm(overlay);
    await nextTicks();
    assert.equal(requests[0].url, "/api/tasks");
    assert.equal(requests[0].options.method, "POST");
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      description: "Prepare release",
      date: "2026-08-15",
    });
    assert.deepEqual(openedTasks, ["task-created"]);
    assert.equal(overlay.removed, true);
  });

  test("creates a quick Task with the chosen browser requirement, absent when unclassified", async () => {
    const requests = [];
    const harness = createHarness({
      request: async (url, options = {}) => {
        requests.push({ url, options });
        if (url === "/api/tasks") return { id: "task-headless" };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.openQuickTaskForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    overlay.querySelectorAll("input").find((input) => input.type === "text").value = "Post the newsletter";
    overlay.querySelectorAll("input").find((input) => input.type === "date").value = "2026-08-15";
    const browserSelect = overlay.querySelectorAll("select")[0];
    browserSelect.value = "headless";
    await submitQuickForm(overlay);
    await nextTicks();
    assert.deepEqual(JSON.parse(requests[0].options.body), {
      description: "Post the newsletter",
      date: "2026-08-15",
      browserRequirement: "headless",
    });
  });

  test("validates and creates quick Cards from a live Template UUID", async () => {
    const calls = [];
    const harness = createHarness({
      request: async (url, options = {}) => {
        calls.push({ url, options });
        if (url === "/api/templates")
          return { templates: [{ id: "template-uuid", name: "Newsletter" }] };
        if (url === "/api/cards") return { card: { id: "card-created" } };
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const create = findByText(overlay, "Create card", "button");
    await submitQuickForm(overlay);
    const validation = findAllByClass(overlay, "field-error").filter(
      (node) => !node.hidden,
    );
    assert.deepEqual(
      validation.map((node) => node.textContent),
      ["Select a template."],
    );
    assert.equal(
      overlay.querySelector("select").getAttribute("aria-invalid"),
      "true",
    );
    assert.equal(calls.filter(({ url }) => url === "/api/cards").length, 0);

    const select = overlay.querySelector("select");
    select.value = "template-uuid";
    const inputs = overlay.querySelectorAll("input");
    inputs.find((input) => input.type === "text").value = "August newsletter";
    inputs.find((input) => input.type === "date").value = "2026-08-20";
    await submitQuickForm(overlay);
    await nextTicks();
    const mutation = calls.find(({ url }) => url === "/api/cards");
    assert.equal(mutation.options.method, "POST");
    assert.deepEqual(JSON.parse(mutation.options.body), {
      templateId: "template-uuid",
      anchorDate: "2026-08-20",
      title: "August newsletter",
    });
    assert.deepEqual(harness.openedCards, ["card-created"]);
    assert.equal(overlay.removed, true);
  });

  test("reloads quick Card conflicts into a fresh Template list while retaining intent", async () => {
    let cardsSubmitted = 0;
    const harness = createHarness({
      request: async (url, options = {}) => {
        if (url === "/api/templates") {
          return cardsSubmitted
            ? {
                templates: [
                  { id: "template-current", name: "Current newsletter" },
                ],
              }
            : { templates: [{ id: "template-old", name: "Old newsletter" }] };
        }
        if (url === "/api/cards" && options.method === "POST") {
          cardsSubmitted += 1;
          if (cardsSubmitted <= 2) {
            const error = new Error(
              "Template changed while the Card was being created.",
            );
            error.status = 409;
            error.code = "template_version_conflict";
            throw error;
          }
          return { card: { id: "card-created" } };
        }
        throw new Error(`Unexpected request ${url}`);
      },
    });
    await harness.api.openQuickWorkflowForm();
    const firstOverlay = findAllByClass(
      harness.shellBody,
      "quick-form-overlay",
    )[0];
    firstOverlay.querySelector("select").value = "template-old";
    const inputs = firstOverlay.querySelectorAll("input");
    inputs[0].value = "August newsletter";
    inputs[1].value = "2026-08-20";
    await submitQuickForm(firstOverlay);
    await nextTicks();

    const feedback = firstOverlay.querySelector(".form-feedback");
    assert.equal(feedback.dataset.feedbackState, "conflict");
    assert.match(
      feedback.textContent,
      /Template changed since this form was opened/,
    );
    assert.equal(inputs[0].value, "August newsletter");

    await submitQuickForm(firstOverlay);
    await nextTicks();
    assert.equal(
      firstOverlay.querySelectorAll(".quick-form-retry").length,
      1,
      "a repeated Card conflict replaces the previous recovery action",
    );

    await findByText(firstOverlay, "Review latest Templates", "button").click();
    await nextTicks(3);
    assert.equal(firstOverlay.removed, true);
    const secondOverlay = findAllByClass(
      harness.shellBody,
      "quick-form-overlay",
    ).at(-1);
    assert.notEqual(secondOverlay, firstOverlay);
    assert.equal(secondOverlay.querySelector("select").value, "");
    assert.match(secondOverlay.textContent, /Current newsletter/);

    secondOverlay.querySelector("select").value = "template-current";
    const retainedInputs = secondOverlay.querySelectorAll("input");
    assert.equal(retainedInputs[0].value, "August newsletter");
    assert.equal(retainedInputs[1].value, "2026-08-20");
  });

  test("guest event Card creation accepts email alone and keeps one key after a lost response", async () => {
    const submissions = [];
    const harness = createHarness({ request: async (url, options = {}) => {
      if (url === "/api/templates") return { templates: [{ id: "event-template", type: "podcast", name: "Guest session", guestIntake: { enabled: true } }] };
      if (url === "/api/cards") {
        submissions.push(JSON.parse(options.body));
        if (submissions.length === 1) throw new Error("Synthetic lost response");
        return { card: { id: "guest-card" } };
      }
      throw new Error(`Unexpected request ${url}`);
    } });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const select = overlay.querySelector("select");
    select.value = "event-template";
    await select.dispatch("change");
    assert.equal(overlay.querySelector('input[type="date"]').value, "");
    const email = overlay.querySelector('[data-guest-email]');
    email.value = "Guest@Example.test";
    await email.dispatch("input");
    assert.equal(overlay.querySelector('input[type="date"]').getAttribute("aria-required"), "false");
    await submitQuickForm(overlay);
    await nextTicks();
    assert.equal(submissions.length, 1);
    const first = submissions[0];
    assert.equal(first.guestEmail, "guest@example.test");
    assert.ok(first.creationKey);
    for (const field of ["title", "anchorDate", "guestName", "topic", "skipEmail"]) assert.ok(!(field in first));
    assert.match(overlay.textContent, /Synthetic lost response/);
    await submitQuickForm(overlay);
    await nextTicks();
    assert.deepEqual(submissions[1], first);
    assert.equal(overlay.removed, true);
    assert.deepEqual(harness.openedCards, ["guest-card"]);
  });

  test("guest creation preserves an explicit date and skip-email when reviewing a conflict", async () => {
    const submissions = [];
    const harness = createHarness({ request: async (url, options = {}) => {
      if (url === "/api/templates") return { templates: [{ id: "event-policy", name: "Guest session", type: "webinar", guestIntake: { enabled: true } }] };
      if (url === "/api/cards") {
        submissions.push(JSON.parse(options.body));
        throw Object.assign(new Error("Synthetic conflict"), { status: 409 });
      }
      throw new Error(`Unexpected request ${url}`);
    } });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay")[0];
    const select = overlay.querySelector("select");
    select.value = "event-policy";
    await select.dispatch("change");
    const date = overlay.querySelector('input[type="date"]');
    date.value = "2026-12-14";
    await date.dispatch("input");
    const email = overlay.querySelector('[data-guest-email]');
    email.value = "guest@example.test";
    await email.dispatch("input");
    overlay.querySelector('[data-guest-name]').value = "Synthetic Guest";
    overlay.querySelector('[data-guest-topic]').value = "Practical workflows";
    overlay.querySelector('[data-skip-email]').checked = true;
    await submitQuickForm(overlay);
    await nextTicks();
    const first = submissions[0];
    assert.equal(first.anchorDate, "2026-12-14");
    assert.equal(first.skipEmail, true);
    assert.equal(first.guestName, "Synthetic Guest");
    await findByText(overlay, "Review latest Templates", "button").click();
    await nextTicks(3);
    const reopened = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    assert.equal(reopened.querySelector('[data-skip-email]').checked, true);
    assert.equal(reopened.querySelector('[data-guest-email]').value, "guest@example.test");
    await submitQuickForm(reopened);
    await nextTicks();
    assert.deepEqual(submissions[1], first);
  });
  test("guest creation discloses automatic delivery and supports saved contacts across reload", async () => {
    const oldStorage = globalThis.sessionStorage;
    const storage = new Map();
    globalThis.sessionStorage = { getItem: key => storage.get(key) || null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) };
    try {
      const submissions = [];
      const harness = createHarness({ request: async (url, options = {}) => {
        if (url === "/api/templates") return { templates: [{ id: "podcast", type: "podcast", guestIntake: { enabled: true } }] };
        if (url.startsWith("/api/sponsor-crm/directory/people?")) return { items: [{ id: "saved-contact", name: "Saved Guest", emails: ["saved@example.test"] }] };
        if (url === "/api/cards") { submissions.push(JSON.parse(options.body)); throw new Error("Synthetic lost response"); }
        throw new Error(`Unexpected request ${url}`);
      } });
      await harness.api.openQuickWorkflowForm();
      let overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
      const select = overlay.querySelector("select"); select.value = "podcast"; await select.dispatch("change");
      await findByText(overlay, "Find guest", "button").click();
      const saved = overlay.querySelector('[data-saved-guest]'); saved.value = "saved-contact"; await saved.dispatch("change");
      assert.match(overlay.textContent, /saved@example.test will automatically receive an invitation email and a \[Proposed\] calendar invite/);
      assert.ok(findByText(overlay, "Create and send invitation", "button"));
      const skip = overlay.querySelector('[data-skip-email]'); skip.checked = true; await skip.dispatch("change");
      assert.ok(findByText(overlay, "Create without email", "button"));
      await submitQuickForm(overlay); await nextTicks();
      assert.equal(submissions[0].guestPersonId, "saved-contact");
      overlay.remove(); // Browser reload does not explicitly discard the draft.
      await harness.api.openQuickWorkflowForm();
      overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
      assert.equal(overlay.querySelector('[data-guest-email]').value, "saved@example.test");
      await submitQuickForm(overlay); await nextTicks();
      assert.deepEqual(submissions[1], submissions[0]);
      await findByText(overlay, "Close", "button").click();
      assert.equal(storage.size, 0);
    } finally { globalThis.sessionStorage = oldStorage; }
  });

  test("an account without the CRM gets no saved-guest lookup and still enters the guest by hand", async () => {
    const requests = [];
    const harness = createHarness({ request: async (url) => {
      requests.push(url);
      if (url === "/api/templates") return { templates: [{ id: "podcast", type: "podcast", guestIntake: { enabled: true } }] };
      throw new Error(`Unexpected request ${url}`);
    } });
    setAccessRole("operator");
    try {
      await harness.api.openQuickWorkflowForm();
    } finally {
      setAccessRole("admin");
    }
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    const select = overlay.querySelector("select"); select.value = "podcast"; await select.dispatch("change");
    assert.equal(overlay.querySelector("[data-saved-guest]").closest("details").hidden, true);
    assert.equal(overlay.querySelector("[data-guest-event-fields]").hidden, false);
    assert.equal(overlay.querySelector("[data-guest-email]").disabled, false);
    assert.equal(requests.some((url) => url.startsWith("/api/sponsor-crm")), false);
  });

  test("unapproved event types expose no automatic invitation fields", async () => {
    const harness = createHarness({ request: async () => ({ templates: [{ id: "other", type: "office-hours", guestIntake: { enabled: true }, eventPolicy: {} }] }) });
    await harness.api.openQuickWorkflowForm();
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    const select = overlay.querySelector("select"); select.value = "other"; await select.dispatch("change");
    assert.equal(overlay.querySelector('[data-guest-event-fields]').hidden, true);
    assert.equal(overlay.querySelector('[data-guest-email]').disabled, true);
  });

  test("guest scheduling passes explicit local clock time and both time zones", async () => {
    const calls = [];
    const harness = createHarness({ request: async (url, options = {}) => {
      if (url === "/api/templates") return { templates: [{ id: "workshop", type: "workshop", guestIntake: { enabled: true } }] };
      calls.push(JSON.parse(options.body)); return { card: { id: "scheduled-card" } };
    } });
    await harness.api.openQuickWorkflowForm({ template: { id: "workshop" }, anchorDate: "2030-12-02", guestEmail: "guest@example.test" });
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    overlay.querySelector('[data-guest-time]').value = "18:30";
    overlay.querySelector('[data-schedule-time-zone]').value = "America/New_York";
    overlay.querySelector('[data-guest-time-zone]').value = "Asia/Kolkata";
    overlay.querySelector('[data-preferred-window]').value = "evening";
    await submitQuickForm(overlay); await nextTicks();
    assert.equal(calls[0].time, "18:30"); assert.equal(calls[0].timeZone, "America/New_York");
    assert.equal(calls[0].guestTimezone, "Asia/Kolkata"); assert.equal(calls[0].window, "evening");
    assert.equal(calls[0].anchorDate, "2030-12-02");
  });

  test("changing the recipient after an unknown create outcome keeps its key and surfaces conflict", async () => {
    const submissions = [];
    const harness = createHarness({ request: async (url, options = {}) => {
      if (url === "/api/templates") return { templates: [{ id: "podcast", type: "podcast", guestIntake: { enabled: true } }] };
      if (url === "/api/cards") {
        submissions.push(JSON.parse(options.body));
        if (submissions.length === 1) throw new Error("Synthetic unknown network outcome");
        throw Object.assign(new Error("creationKey already belongs to a different Card request"), { status: 409 });
      }
      throw new Error(`Unexpected request ${url}`);
    } });
    await harness.api.openQuickWorkflowForm({ template: { id: "podcast" }, guestEmail: "first@example.test" });
    const overlay = findAllByClass(harness.shellBody, "quick-form-overlay").at(-1);
    await submitQuickForm(overlay); await nextTicks();
    const email = overlay.querySelector('[data-guest-email]');
    email.value = "second@example.test"; await email.dispatch("input");
    await submitQuickForm(overlay); await nextTicks();
    assert.equal(submissions.length, 2);
    assert.equal(submissions[0].creationKey, submissions[1].creationKey);
    assert.equal(submissions[1].guestEmail, "second@example.test");
    assert.match(overlay.textContent, /creationKey already belongs to a different Card request/);
    assert.equal(overlay.querySelector('[data-guest-email]').value, "second@example.test");
    assert.equal(overlay.removed, false);
  });

});

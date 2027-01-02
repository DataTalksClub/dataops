import "../../dakit/collection.js";
import { createPageHeader, renderDataSummary } from "../operations-overview.js";
import { createCardsSurface } from "./cards.js";
import { createQuickTaskActions } from "./quick-create.js";
import { createTaskQueue } from "./queue.js";
import { createRecurringTasks } from "./recurring.js";
import { createTemplatesSurface } from "./templates.js";

export function createTasksSurface(context) {
  const {
    addBeforeUnloadListener,
    allWorkTasks,
    buildOperationsWorkModel,
    cardsHeaderViewModel,
    compareIsoDate,
    confirmDialog,
    countLabel,
    debounce,
    documentList,
    escapeHtml,
    formatTaskDateMeta,
    getActiveTasksSection,
    getActiveWorkspaceRoute,
    getActiveWorkspaceRouteToken,
    getAllDocuments,
    getPendingLegacyRoute,
    getTaskRouteContext,
    getWorkspaceEntityState,
    groupCardItemsByStage,
    isArchivedWorkCard,
    isFollowUpDueTask,
    isOpenWorkTask,
    isOperationsWorkspaceVisible,
    isTaskDueToday,
    isTaskOverdue,
    isWaitingOrFollowUpTask,
    isWorkspaceRouteFresh,
    listDraftPaths,
    navigateCanonicalWorkspace,
    openCardPanel,
    openTaskPanel,
    operationItemFromCard,
    referenceCountLabel,
    refreshDocuments,
    refreshOperationsRecurringSnapshot,
    refreshOperationsWorkSnapshot,
    renderEntityLoadState,
    renderHonestState,
    renderOperationsRuntimeState,
    resolveAssigneeLabel,
    request,
    scheduleAnimationFrame,
    setRouteTitle,
    setWorkspaceEntityState,
    shellBody,
    sortWorkTasks,
    state,
    surfaceDescription,
    summarizeCardProgress,
    taskDate,
    taskProofState,
    taskSourceLabel,
    tasksSectionTitle,
    tasksFromWorkPayload,
    todayIsoDate,
    workApiUrl,
    workCardTitle,
    workTaskTitle,
  } = context;

  const { openQuickTaskForm, openQuickWorkflowForm, openRecurringForm } =
    createQuickTaskActions(context);
  const {
    recurringConfigTitle,
    renderRecurringSurface,
  } = createRecurringTasks({
    ...context,
    openQuickWorkflowForm,
    openRecurringForm,
  });
  const { renderWorkflowsSurface } = createCardsSurface({
    ...context,
    openQuickWorkflowForm,
  });
  // New task is the queue's one primary create; Create card is secondary.
  const queueCreateActions = () => [
    globalThis.dakitCollection.createButton({
      label: "New task",
      onClick: () => openQuickTaskForm(),
    }),
    globalThis.dakitCollection.createButton({
      label: "Create card",
      variant: "secondary",
      shortcut: false,
      onClick: () => openQuickWorkflowForm(),
    }),
  ];
  const { renderWorkQueueSurface } = createTaskQueue({ ...context, queueCreateActions });
  const {
    getRuntimeTemplateState,
    refreshRuntimeTemplates,
    renderTemplatesSurface,
    resolveTemplateRouteEntity,
    setRuntimeTemplateRoute,
  } = createTemplatesSurface({
    ...context,
    openQuickWorkflowForm,
    renderTasksSurface,
  });

  function renderTasksSurface(documents, section) {
    const model = buildOperationsWorkModel(documents, {
      draftPaths: listDraftPaths(),
      workSnapshot: state.workSnapshot,
      recurringSnapshot: state.recurringSnapshot,
      qualitySnapshot: state.qualitySnapshot,
    });
    const activeSection = section || "queue";
    documentList.classList.add("is-operations-home");
    documentList.classList.remove("is-unified-search");
    const title = tasksSectionTitle(
      activeSection,
      getActiveWorkspaceRoute()?.path === "/cards/archive",
    );
    setRouteTitle(title);

    const wrap = document.createElement("div");
    wrap.className = `operations-home ops-surface ops-surface-${activeSection}`;
    // Templates is a list–detail split that fills the content area.
    if (activeSection === "templates") wrap.classList.add("dk-fill");
    const recurringSurface = activeSection === "recurring" ? renderRecurringSurface(model) : null;
    if (activeSection !== "workflows") {
      const header = createPageHeader({
        title,
        subtitle: surfaceDescription(activeSection),
        className: "ops-surface-header",
      });
      wrap.append(header);
    }
    const summary = renderTasksSummary(activeSection, model, documents);
    // A fully loaded surface states nothing: its own content is the evidence.
    if (summary && summary.dataset.summaryState !== "ready" && summary.dataset.summaryState !== "loading") wrap.append(summary);
    const runtimeStatus = renderOperationsRuntimeState(model.runtime);
    if (runtimeStatus && activeSection === "workflows") {
      wrap.append(runtimeStatus);
    }

    if (activeSection === "queue") wrap.append(renderWorkQueueSurface(model));
    else if (activeSection === "workflows")
      wrap.append(renderWorkflowsSurface(model));
    else if (activeSection === "templates")
      wrap.append(renderTemplatesSurface());
    else if (activeSection === "recurring")
      wrap.append(recurringSurface);

    const focused = focusedListElement();
    documentList.replaceChildren(wrap);
    refocusRedrawn(focused, wrap);
  }

  // Every refresh redraws the whole list, and a refresh can land just after
  // focus moved into it (a Card dialog closing onto the board heading while
  // the next page of Cards arrives). The old element leaves the document and
  // focus falls to <body>, so the same element in the new tree takes it back.
  function focusedListElement() {
    const active = document.activeElement;
    if (!active || active === document.body || !documentList.contains(active)) return null;
    return active;
  }

  function refocusRedrawn(previous, redrawn) {
    if (!previous || redrawn.contains(previous)) return;
    const { cardId, taskId } = previous.dataset || {};
    const same = [...redrawn.querySelectorAll(previous.tagName.toLowerCase())].find((element) => {
      if (previous.id) return element.id === previous.id;
      if (!cardId && !taskId) return false;
      return element.className === previous.className
        && (element.dataset?.cardId || "") === (cardId || "")
        && (element.dataset?.taskId || "") === (taskId || "");
    });
    if (!same) return;
    // A heading made focusable for the move keeps that in its redrawn copy.
    const tabindex = previous.getAttribute("tabindex");
    if (tabindex !== null && same.getAttribute("tabindex") === null) same.setAttribute("tabindex", tabindex);
    same.focus({ preventScroll: true });
  }

  // A retry is itself an async action. The route token proves that the operator
  // is still looking at Templates before its late response can re-render.

  // Each Tasks section reports its own load state where the operator is
  // looking. A section that is still fetching, that failed, that answered with
  // nothing, or that answered only in part are four different sentences.
  function renderTasksSummary(view, model, documents) {
    const work = state.workSnapshot;
    const workErrors = (model.stats.workErrors || []).filter(Boolean);
    const retryWork = async () => {
      const routeToken = getActiveWorkspaceRouteToken();
      const refreshOptions = { rerender: false };
      if (model.stats.cardsLoaded && !model.stats.cardsComplete) {
        refreshOptions.continueCards = true;
      }
      await refreshOperationsWorkSnapshot(refreshOptions);
      if (isWorkspaceRouteFresh(routeToken)) refreshDocuments();
    };
    if (view === "queue") {
      const { date, cardId } = getTaskRouteContext();
      if (date || cardId) return null;
      const total = allWorkTasks(work).length;
      // A lane whose source did not answer has no count, not a zero.
      const sourceLoaded = (flag) =>
        flag === false ? false : flag === true ? true : Boolean(model.stats.liveLoaded);
      const tasksLoaded =
        sourceLoaded(model.stats.todayLoaded) ||
        sourceLoaded(model.stats.overdueLoaded) ||
        sourceLoaded(model.stats.waitingLoaded);
      const counts = [
        tasksLoaded
          ? countLabel(total, "known work item")
          : "known work items unknown",
        model.stats.waitingLoaded
          ? `${countLabel(model.stats.followUpTasks, "follow-up")} due`
          : "follow-ups unknown",
        model.stats.missingProofLoaded
          ? `${countLabel(model.stats.missingProofTasks, "item")} missing proof`
          : "missing proof unknown",
      ].join(" · ");
      // A fully loaded queue states nothing: the lanes themselves are the
      // evidence. Only loading, empty, partial, and failure earn a sentence.
      const summary = renderDataSummary({
        id: "tasks-queue",
        label: "Work Queue",
        loaded: model.stats.liveLoaded,
        errors: workErrors,
        empty: total === 0,
        messages: {
          loading: "Loading tasks…",
          unavailable: "The work queue could not be loaded, so no tasks are listed.",
          empty: "No tasks are open in this queue.",
          partial: `${counts}. Some task sources are unavailable.`,
          ready: `${counts}.`,
        },
        detail: model.stats.liveLoaded ? "" : undefined,
        retryLabel: "Retry loading tasks",
        onRetry: retryWork,
      });
      return summary.dataset.summaryState === "ready" || summary.dataset.summaryState === "loading" ? null : summary;
    }
    if (view === "workflows") {
      // The board renders from the snapshot, so the summary counts the same
      // cards the operator can see rather than a parallel derived number.
      const active = (work.activeCards || []).length;
      const complete =
        model.stats.cardsComplete === true &&
        model.stats.cardTasksComplete !== false;
      const counts = complete
        ? `${countLabel(active, "active card")}, at-risk first`
        : `${countLabel(active, "loaded active card")}s; total unknown`;
      // The board's own honest state is the one empty statement.
      const summary = renderDataSummary({
        id: "tasks-workflows",
        label: "Cards",
        loaded: complete
          ? Boolean(model.stats.cardsLoaded ?? model.stats.liveLoaded)
          : active > 0,
        errors: workErrors,
        empty: complete && active === 0,
        messages: {
          loading: "Loading cards…",
          unavailable: "Cards could not be loaded, so none are listed.",
          empty: "No active cards. Finished cards move to the archive.",
          partial: `${counts}. Some card sources are unavailable.`,
          ready: `${counts}.`,
        },
        retryLabel: "Retry loading cards",
        onRetry: retryWork,
      });
      return summary.dataset.summaryState === "empty" || summary.dataset.summaryState === "loading" || summary.dataset.summaryState === "ready" ? null : summary;
    }
    if (view === "recurring") {
      const recurring = model.recurring;
      const counts = [
        countLabel(recurring.configs.length, "recurring schedule"),
        `${recurring.enabled.length} enabled`,
        `${recurring.disabled.length} paused`,
      ].join(" · ");
      const summary = renderDataSummary({
        id: "tasks-recurring",
        label: "Recurring",
        loaded: recurring.loaded,
        errors: recurring.errors,
        empty: recurring.configs.length === 0,
        messages: {
          loading: "Loading recurring schedules…",
          unavailable: "Recurring schedules could not be loaded.",
          empty: "No recurring schedules yet. New schedule creates the first one.",
          partial: `${counts}. Some schedule data is unavailable.`,
          ready: `${counts}.`,
        },
        retryLabel: "Retry loading schedules",
        onRetry: async () => {
          const routeToken = getActiveWorkspaceRouteToken();
          await refreshOperationsRecurringSnapshot({ rerender: false });
          if (isWorkspaceRouteFresh(routeToken)) renderTasksSurface(documents, view);
        },
      });
      return summary.dataset.summaryState === "empty" || summary.dataset.summaryState === "loading" || summary.dataset.summaryState === "ready" ? null : summary;
    }
    if (view === "templates") {
      const routeToken = getActiveWorkspaceRouteToken();
      const runtimeState = getRuntimeTemplateState();
      const count = runtimeState.loaded
        ? runtimeState.templates.length
        : model.templates.length;
      const summary = renderDataSummary({
        id: "tasks-templates",
        label: "Templates",
        loaded: runtimeState.loaded,
        errors: runtimeState.error ? [runtimeState.error] : [],
        empty: count === 0,
        messages: {
          loading: "Loading templates…",
          unavailable: "Templates could not be loaded.",
          empty: "No templates yet.",
          partial: `${countLabel(count, "template")}. Some template data is unavailable.`,
          ready: `${countLabel(count, "template")}.`,
        },
        retryLabel: "Retry loading templates",
        onRetry: async () => {
          await refreshRuntimeTemplates();
          if (isWorkspaceRouteFresh(routeToken)) renderTasksSurface(documents, view);
        },
      });
      return summary.dataset.summaryState === "ready" || summary.dataset.summaryState === "loading" ? null : summary;
    }
    // Other sections render their own state; Tasks does not speak for
    // surfaces it does not own.
    return null;
  }

  // Process Docs owns a separate main-canvas surface. The global sidebar remains
  // navigation-only; library, filtering, creation, and editor tools belong here.

  return {
    openQuickTaskForm,
    openQuickWorkflowForm,
    recurringConfigTitle,
    refreshRuntimeTemplates,
    renderTasksSurface,
    resolveTemplateRouteEntity,
    setRuntimeTemplateRoute,
  };
}

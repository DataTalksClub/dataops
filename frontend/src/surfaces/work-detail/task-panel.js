import { renderTaskDocuments } from './task-documents.js';
import { documentHref, opensInNewTab } from "../../core/links.js";
import { cardLinkUrlForTask, isCanonicalWorkTask, isTaskOverdue } from "../../core/workspace.js";
import { skipClosureStatuses } from "../../core/task-proof.js";
import { createDisclosureMemory, recordLayout } from "../../core/record.js";
import { renderTaskCompletion } from "./task-completion.js";
import { composeTaskRecord, historySummary, taskStatusBadges } from "./task-layout.js";
import { displayCardDescription } from "./card-summary.js";
import { renderTaskContext, renderTaskInstructions, taskDisplayParts } from "./task-overview.js";
import { openSkipTaskDialog } from "./work-dialogs.js";
import { blockingPrerequisites } from "../../core/task-dependencies.js";
import { renderAddPrerequisite, renderTaskDependencies } from "./task-prerequisites.js";
import { createTaskRequires } from "./task-requires.js";
import { createTaskBrowser } from "./task-browser.js";
import { renderTaskLinkedCard } from "./task-linked-card.js";
import { renderTaskChecklist } from "./task-checklist.js";
import { renderTaskLivestream, STREAM_LINK_SOP } from "./card-livestream.js";

export function createTaskPanel(context) {
  const {
    buildTaskProcessQualityFindings,
    closeTaskPanel,
    createTaskActionButton,
    defaultNextFollowUpDate,
    detail,
    discardTaskIntent,
    formatTaskDateMeta,
    getActiveWorkspaceRoute,
    getCurrentOperator,
    hasApprovedArtifactEvidence,
    isWorkspaceRouteFresh,
    labelizeWorkValue,
    loadArtifactsForTask,
    markTaskWaiting,
    navigateCanonicalWorkspace,
    navigateTaskToWorkflow,
    openQualityFinding,
    recordTaskFollowUpSent,
    recordTaskResponseReceived,
    reviewLatestTask,
    renderEntityLoadState,
    renderTaskArtifactSection,
    renderTaskFileSection,
    reloadTaskIntent = () => undefined,
    request,
    resolveDocReference = () => null,
    saveTaskLink,
    skipTask,
    saveTaskRequires,
    saveTaskBrowser,
    saveTaskDependencies,
    saveTaskLinkedCard,
    state,
    taskPanelBody,
    taskPanelTitle,
    taskRequiresApprovedArtifact,
    todayIsoDate,
    unskipTask,
    toggleTaskChecklistItem,
    updateTaskStatus,
    retryTaskIntent,
    workApiUrl,
    workCardTitle = (card) => card?.title || "Card",
    workTaskTitle,
  } = context;

  const { renderTaskRequires } = createTaskRequires({
    createTaskActionButton,
    renderTaskPanel: (options) => renderTaskPanel(options),
    request,
    saveTaskRequires,
    state,
    taskPanelBody,
    workApiUrl,
  });

  const { renderTaskBrowser } = createTaskBrowser({
    createTaskActionButton,
    renderTaskPanel: (options) => renderTaskPanel(options),
    saveTaskBrowser,
    taskPanelBody,
  });

  const overviewDeps = {
    formatDate: (value) => formatTaskDateMeta(value, todayIsoDate()) || String(value || "").slice(0, 10),
    // The same date inside a sentence: "Completed today", "Follow up 22 Dec".
    formatDateInline: (value) => overviewDeps.formatDate(value).replace(/^(Today|Tomorrow|Yesterday)$/, (word) => word.toLowerCase()),
    // A task still waiting on a prerequisite is not late yet; its prerequisite is.
    isOverdue: (task) => isTaskOverdue(task, todayIsoDate()) && blockingPrerequisites(task).length === 0,
    navigateTaskToWorkflow: (task) => navigateTaskToWorkflow(task),
    openSubject: (subject) => navigateCanonicalWorkspace(subject.href),
    fetchCard: (cardId) =>
      request(workApiUrl(`/api/cards/${encodeURIComponent(cardId)}`))
        .then((payload) => {
          const card = payload?.card || payload;
          if (card?.id && state.workSnapshot.cardsById) state.workSnapshot.cardsById.set(cardId, card);
          return card;
        }),
    resolveAssigneeLabel: (id) => resolveAssigneeLabel(id),
    resolveCard: (cardId) => resolveCard(cardId),
    resolveCardLabel: (cardId) => resolveCardLabel(cardId),
    fetchInstructionDoc: (ref) => request(workApiUrl("/docs/resolve", { ref }))
      .then(({ document }) => document),
    resolveDocReference,
    templates: () => state.workSnapshot.templates || [],
    workCardTitle: (card) => workCardTitle(card),
    workTaskTitle,
  };

  const disclosureMemory = createDisclosureMemory();

  // A Task opens as a dialog over the page showing (`?taskId=`), above the
  // Card it was opened from; outside any workspace page, over the queue.
  function openTaskPanel(taskId) {
    const route = getActiveWorkspaceRoute();
    if (!route || route.invalid) {
      return navigateCanonicalWorkspace("/tasks", { taskId }).ready;
    }
    const params = new URLSearchParams(route.params);
    params.set("taskId", taskId);
    return navigateCanonicalWorkspace(route.path, params).ready;
  }

  async function hydrateTaskPanel(taskId, token, options = {}) {
    try {
      const payload = await request(
        workApiUrl(`/api/tasks/${encodeURIComponent(taskId)}`),
      );
      if (!isWorkspaceRouteFresh(token) || detail.activeTaskPanelId !== taskId)
        return;
      const fetched =
        payload && typeof payload === "object" && payload.id ? payload : null;
      if (fetched && !isCanonicalWorkTask(fetched)) {
        throw new Error("Task payload is not in the canonical versioned shape");
      }
      if (
        options.expectedCardId &&
        fetched &&
        fetched.cardId !== options.expectedCardId
      ) {
        detail.activeTaskPanelTask = null;
        detail.activeTaskPanelArtifacts = [];
        renderEntityLoadState(taskPanelBody, {
          kind: "task/card",
          id: taskId,
          status: "mismatch",
          error: `Task belongs to card ${fetched.cardId || "none"}, not ${options.expectedCardId}.`,
          retry: () =>
            navigateCanonicalWorkspace(
              getActiveWorkspaceRoute().path,
              getActiveWorkspaceRoute().params,
              { history: "none", reload: true },
            ),
          returnToList: () => closeTaskPanel(),
        });
        taskPanelTitle.textContent = "Task/card mismatch";
        return;
      }
      if (fetched) {
        detail.activeTaskPanelTask = fetched;
        detail.activeTaskPanelArtifacts = [];
        renderTaskPanel({ preserveDrafts: true });
      }
      const artifacts = fetched ? await loadArtifactsForTask(fetched) : [];
      if (
        !isWorkspaceRouteFresh(token) ||
        detail.activeTaskPanelId !== taskId ||
        detail.activeTaskPanelTask?.id !== fetched?.id
      )
        return;
      detail.activeTaskPanelArtifacts = artifacts;
      renderTaskPanel({ preserveDrafts: true });
    } catch (err) {
      if (isWorkspaceRouteFresh(token) && detail.activeTaskPanelId === taskId) {
        taskPanelTitle.textContent =
          err.status === 404 ? "Task not found" : "Task unavailable";
        renderEntityLoadState(taskPanelBody, {
          kind: "task",
          id: taskId,
          status: err.status === 404 ? "not-found" : "error",
          error: err.message,
          retry: () =>
            navigateCanonicalWorkspace(
              getActiveWorkspaceRoute().path,
              getActiveWorkspaceRoute().params,
              { history: "none", reload: true },
            ),
          returnToList: () => closeTaskPanel(),
        });
      }
    }
  }

  // Asynchronous rerenders (artifact and file hydration, snapshot refreshes)
  // rebuild this panel while an operator may be mid-edit. Rebuilding blindly
  // throws away pending drafts. Preserve all tagged field values, keep
  // detach-driven blur/change from committing a half-typed edit, then return
  // focus and selection only to the field the operator was actually using.
  // Explicit renders keep their existing ownership semantics: a successful
  // mutation or an operator's Discard must be allowed to replace drafts.
  let taskPanelRebuilding = false;

  function isInsideTaskPanelBody(node) {
    let current = node;
    while (current) {
      if (current === taskPanelBody) return true;
      current = current.parentElement || null;
    }
    return false;
  }

  function readFieldSelection(field) {
    try {
      if (typeof field.selectionStart !== "number") return null;
      return {
        start: field.selectionStart,
        end: field.selectionEnd,
        direction: field.selectionDirection || "none",
      };
    } catch {
      return null;
    }
  }

  function captureTaskPanelFields() {
    const fields = new Map();
    for (const field of taskPanelBody.querySelectorAll("[data-panel-field]")) {
      const key = field.dataset?.panelField;
      if (!key || fields.has(key)) continue;
      fields.set(key, {
        value: typeof field.value === "string" ? field.value : "",
        selection: readFieldSelection(field),
      });
    }
    return fields;
  }

  function getFocusedPanelFieldKey() {
    const active = document.activeElement;
    return active && isInsideTaskPanelBody(active)
      ? active.dataset?.panelField || null
      : null;
  }

  function restoreTaskPanelFields(
    capturedFields,
    focusedFieldKey,
    { restoreFocus = true } = {},
  ) {
    let focusedField = null;
    for (const [key, capture] of capturedFields) {
      const field = taskPanelBody.querySelector(
        `[data-panel-field="${key}"]`,
      );
      if (!field || field.disabled) continue;
      if (field.value !== capture.value) field.value = capture.value;
      if (key !== focusedFieldKey) continue;
      focusedField = field;
      if (capture.selection && typeof field.setSelectionRange === "function") {
        try {
          field.setSelectionRange(
            capture.selection.start,
            capture.selection.end,
            capture.selection.direction,
          );
        } catch {
          // Field types without a text selection keep the restored value only.
        }
      }
    }
    if (restoreFocus && focusedField) focusedField.focus();
  }

  function renderTaskPanelFeedback(feedback) {
    if (!feedback) return null;
    const phase = feedback.phase === "success" ? "success" :
      feedback.phase === "pending" ? "pending" : "error";
    const section = document.createElement("section");
    section.className = `task-mutation-feedback is-${phase}`;
    section.dataset.taskMutationFeedback = phase;
    section.setAttribute("role", phase === "error" ? "alert" : "status");
    section.setAttribute(
      "aria-live",
      phase === "error" ? "assertive" : "polite",
    );
    section.setAttribute("aria-atomic", "true");
    section.tabIndex = -1;

    const message = document.createElement("p");
    message.className = "task-mutation-feedback-message";
    message.textContent = String(feedback.message || "");
    section.append(message);

    if (phase === "error") {
      const controls = document.createElement("div");
      controls.className = "task-mutation-feedback-controls";
      const retry = typeof feedback.retry === "function"
        ? feedback.retry
        : feedback.intent
          ? retryTaskIntent
          : null;
      if (retry) {
        const retryButton = createTaskActionButton("Retry change", retry);
        retryButton.classList.add("is-primary");
        retryButton.dataset.taskMutationRetry = "true";
        controls.append(retryButton);
      }
      const reload = createTaskActionButton(
        "Reload current Task",
        reloadTaskIntent,
      );
      reload.dataset.taskMutationReload = "true";
      controls.append(reload);
      const discard = createTaskActionButton(
        "Discard change",
        feedback.discard || discardTaskIntent,
      );
      discard.dataset.taskMutationDiscard = "true";
      controls.append(discard);
      section.append(controls);
    }
    return section;
  }

  function renderTaskPanel(options = {}) {
    const task = detail.activeTaskPanelTask;
    const preserveDrafts = options.preserveDrafts === true;
    const capturedFields = preserveDrafts ? captureTaskPanelFields() : new Map();
    const focusedFieldKey = getFocusedPanelFieldKey();
    taskPanelTitle.textContent = task
      ? taskDisplayParts(task, overviewDeps).parts.title
      : "Task";
    // A disclosure's toggle event fires a task after the click, so a rebuild
    // landing in between would read a stale open state: take it from the
    // rows being replaced instead.
    const previousRecord = taskPanelBody.querySelector?.(".task-record");
    if (task && previousRecord?.dataset.taskRecord === String(task.id)) {
      for (const row of previousRecord.querySelectorAll("[data-task-section]")) {
        disclosureMemory.set(task.id, row.dataset.taskSection, Boolean(row.open));
      }
    }
    taskPanelRebuilding = true;
    try {
      taskPanelBody.replaceChildren();
    } finally {
      taskPanelRebuilding = false;
    }
    if (!task) return;
    let conflictClaimedFocus = false;
    let feedbackClaimedFocus = false;

    if (!isCanonicalWorkTask(task)) {
      throw new Error("Task payload is not in the canonical versioned shape");
    }
    const status = task.status;
    const panelMutationBusy = detail.activeTaskMutationBusy ||
      detail.activeCardMutationBusy ||
      detail.activeCardTemplateBusy;

    if (detail.activeTaskPanelConflict && detail.activeTaskPanelDraft) {
      const conflict = detail.activeTaskPanelConflict;
      const latest = conflict.currentTask;
      const recovery = document.createElement("section");
      recovery.className = "task-version-conflict";
      recovery.setAttribute("role", "alert");
      recovery.setAttribute("aria-live", "assertive");
      recovery.tabIndex = -1;

      const heading = document.createElement("strong");
      heading.textContent = conflict.code === "card_lifecycle_conflict"
        ? "This Card or its Tasks changed elsewhere. Review the latest work or retry your change."
        : "This Task changed elsewhere. Review the latest Task or retry your change.";
      const latestState = document.createElement("p");
      latestState.textContent = `Latest server state: version ${latest.version}, status ${latest.status}.`;
      const currentCard = conflict.currentCard || conflict.currentCards?.[0];
      if (currentCard) {
        latestState.textContent += ` Card version ${currentCard.version}, ${labelizeWorkValue(currentCard.stage)}.`;
      }
      const retained = document.createElement("p");
      retained.className = "task-conflict-draft";
      retained.textContent = `Your retained change: ${detail.activeTaskPanelDraft.label}`;

      const controls = document.createElement("div");
      controls.className = "task-conflict-controls";
      const review = createTaskActionButton("Review latest", reviewLatestTask);
      const retry = createTaskActionButton("Retry my change", retryTaskIntent);
      retry.classList.add("is-primary");
      const discard = createTaskActionButton("Discard my change", discardTaskIntent);
      review.disabled = panelMutationBusy;
      retry.disabled = panelMutationBusy;
      discard.disabled = panelMutationBusy;
      controls.append(review, retry, discard);
      recovery.append(heading, latestState, retained, controls);
      taskPanelBody.append(recovery);
      recovery.focus();
      conflictClaimedFocus = true;
    }

    if (!conflictClaimedFocus && detail.activeTaskPanelFeedback) {
      const feedback = renderTaskPanelFeedback(detail.activeTaskPanelFeedback);
      taskPanelBody.append(feedback);
      const focusSelector = detail.activeTaskPanelFeedback.focusSelector;
      const focusTarget = focusSelector
        ? taskPanelBody.querySelector(focusSelector)
        : null;
      if (focusTarget) {
        focusTarget.setAttribute("aria-invalid", "true");
        focusTarget.focus();
      } else {
        feedback.focus();
      }
      feedbackClaimedFocus = true;
    }

    const routeContextParts = [
      detail.taskRouteContext.date
        ? `Queue date ${detail.taskRouteContext.date}`
        : "",
      detail.taskRouteContext.cardId
        ? `Filtered to card ${detail.taskRouteContext.filterCard?.title || detail.taskRouteContext.cardId}`
        : "",
      detail.taskRouteContext.contextCardId
        ? `Return to ${detail.taskRouteContext.contextCard?.title || detail.taskRouteContext.contextCardId}`
        : "",
    ].filter(Boolean);
    let routeContext = null;
    if (routeContextParts.length > 0) {
      routeContext = document.createElement("p");
      routeContext.className = "task-panel-route-context";
      routeContext.setAttribute("aria-label", "Queue context");
      routeContext.textContent = routeContextParts.join(" · ");
    }

    const view = taskDisplayParts(task, overviewDeps);
    const actor = getCurrentOperator();
    const assignee = task.assigneeId
      ? state.workSnapshot.usersById?.get(task.assigneeId)
      : null;
    const parentCard = task.cardId ? resolveCard(task.cardId) : null;
    const cardTasksAtHand = detail.activeCardPanelId === task.cardId
      ? detail.activeCardPanelData?.tasks || []
      : [];
    let cardTasksRequest = null;
    const dependencyOptions = {
      openTask: (taskId) => openTaskPanel(taskId),
      busy: panelMutationBusy,
      siblings: cardTasksAtHand,
      loadCardTasks: () => {
        if (cardTasksAtHand.length) return Promise.resolve(cardTasksAtHand);
        cardTasksRequest ||= request(
          workApiUrl(`/api/tasks?cardId=${encodeURIComponent(task.cardId)}`),
        ).then((payload) => payload?.tasks || []);
        return cardTasksRequest;
      },
      onSave: (dependsOn) => saveTaskDependencies(task.id, dependsOn, task.version),
    };

    // What finishes the Task: its proof fields, then the one step.
    const proof = [];
    // The required link is pasted here and the Task marked done just above.
    if (task.requiredLinkName) {
      const wrap = document.createElement("div");
      wrap.className = "task-required-link";
      const label = document.createElement("label");
      label.textContent = `${task.requiredLinkName}`;
      const input = document.createElement("input");
      input.type = "url";
      input.dataset.panelField = "required-link";
      const savedLink = cardLinkUrlForTask(parentCard, task);
      input.value =
        detail.activeTaskPanelDraft?.kind === "link"
          ? detail.activeTaskPanelDraft.payload.link
          : savedLink;
      input.placeholder = "https://...";
      input.disabled = panelMutationBusy;
      // `change` is the normal browser commit. `blur` also covers a draft that
      // was restored after a background rerender, where the browser no longer
      // treats the restored text as a user edit. `committedLink` tracks the
      // last value sent so neither path submits the same link twice.
      let committedLink = savedLink;
      const commitLink = () => {
        if (taskPanelRebuilding) return undefined;
        const next = input.value;
        if (next === committedLink) return undefined;
        committedLink = next;
        return saveTaskLink(task.id, next, task.version);
      };
      input.addEventListener("change", commitLink);
      input.addEventListener("blur", commitLink);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          input.blur();
        }
      });
      label.append(input);
      wrap.append(label);
      proof.push(wrap);
    }

    // Skip is offered on every open Task: it is the honest way to close work
    // that does not apply, and it needs a reason instead of proof.
    const skipAction = {
      label: "Skip…",
      attrs: { "data-task-action": "skip" },
      onClick: () =>
        openSkipTaskDialog({
          taskTitle: workTaskTitle(task),
          // The menu item is gone once chosen; focus returns to the menu's trigger.
          trigger: taskPanelBody.querySelector("[data-dk-record-more]"),
          suggestions: skipClosureStatuses(task),
          onSkip: (reason) => skipTask(task.id, reason, task.version),
          // A skipped Task is finished: back to where it was opened from.
          onSkipped: () => closeTaskPanel(),
        }),
    };
    const headActions = { secondary: [], more: [] };
    let next;
    let followUp = null;
    let syncCompletionForFiles = () => {};
    if (status === "done") {
      const completed = task.taskHistory.findLast?.((event) => event.action === "completed");
      next = recordLayout.next({
        idle: true,
        text: "Nothing left to do",
        meta: completed?.createdAt ? `Completed ${overviewDeps.formatDateInline(completed.createdAt)}` : "",
        action: { label: "Reopen", attrs: { "data-task-action": "reopen" }, onClick: () => updateTaskStatus(task.id, "todo", task.version) },
      });
    } else if (status === "skipped") {
      next = recordLayout.next({
        idle: true,
        text: `Not applicable: ${task.skipReason || "no reason recorded"}`,
        meta: task.skippedAt ? `Skipped ${overviewDeps.formatDateInline(task.skippedAt)}` : "",
        action: { label: "Unskip", attrs: { "data-task-action": "unskip" }, onClick: () => unskipTask(task.id, task.version) },
      });
    } else if (status === "waiting") {
      next = recordLayout.next({
        text: `Waiting for ${task.waitingFor || "a response"}`,
        meta: task.followUpAt ? `Follow up ${overviewDeps.formatDateInline(task.followUpAt)}` : "",
        action: { label: "Response received", variant: "primary", onClick: () => recordTaskResponseReceived(task.id) },
      });
      next.classList.add("task-waiting-summary");
      const followRow = document.createElement("div");
      followRow.className = "task-follow-up-row";
      const nextLabel = document.createElement("label");
      nextLabel.textContent = "Next follow-up";
      const nextInput = document.createElement("input");
      nextInput.type = "date";
      nextInput.dataset.panelField = "follow-up-next";
      nextInput.value =
        detail.activeTaskPanelDraft?.kind === "follow-up-sent"
          ? detail.activeTaskPanelDraft.payload.nextFollowUpAt
          : defaultNextFollowUpDate();
      nextInput.disabled = panelMutationBusy;
      nextLabel.append(nextInput);
      const followUpSent = createTaskActionButton("Follow-up sent", () =>
        recordTaskFollowUpSent(task.id, nextInput.value),
      );
      followUpSent.disabled = panelMutationBusy;
      followRow.append(nextLabel, followUpSent);
      followUp = { nodes: [followRow] };
      headActions.more.push(skipAction);
    } else if (status === "todo") {
      const completion = renderTaskCompletion({
        busy: panelMutationBusy,
        closeTaskPanel,
        evidence: {
          hasFiles: () => Boolean(detail.activeTaskPanelTask?._hasFiles),
          artifacts: () => detail.activeTaskPanelArtifacts,
        },
        hasApprovedArtifactEvidence,
        parentCard,
        siblingTasks: cardTasksAtHand,
        task,
        taskRequiresApprovedArtifact,
        updateTaskStatus,
      });
      proof.push(...completion.fields);
      next = recordLayout.next({
        text: completion.stepText(),
        meta: completion.optionality?.text || "",
        action: {
          label: "Mark done",
          variant: completion.blocked ? "secondary" : "primary",
          attrs: { "data-task-action": "done" },
          onClick: completion.finish,
        },
      });
      if (completion.optionality) next.querySelector(".dk-next__meta").title = completion.optionality.title;
      completion.bind(next.querySelector(".dk-next__actions button"), next.querySelector(".dk-next__text"));
      syncCompletionForFiles = completion.syncCompletion;
      headActions.secondary.push({ label: "Mark waiting", attrs: { "data-task-action": "wait" }, onClick: () => markTaskWaiting(task.id) });
      headActions.more.push(skipAction);
    }
    next.dataset.taskNext = status;

    const contents = [];
    const checklist = renderTaskChecklist(task, {
      resolveDocReference,
      toggleTaskChecklistItem,
      busy: panelMutationBusy,
    });
    if (checklist) contents.push(checklist);
    // The stream-link Task reads the Card's livestream back; it is changed on the Card.
    if (task.cardId && task.instructionDocId === STREAM_LINK_SOP) {
      contents.push(renderTaskLivestream({ request, workApiUrl }, task.cardId));
    }
    const instructions = renderTaskInstructions(task, view, overviewDeps);
    if (instructions) contents.push(instructions);
    if (task.cardId || task.dependsOn?.length) {
      contents.push(renderTaskDependencies(task, dependencyOptions).element);
    }
    // A linked Card, or a numbered repeated Task (Workshop 2) whose Card is
    // still to be linked, shows in the open; any other Task offers the link
    // under its own disclosure below.
    const linkedCardInOpen = Boolean(task.linkedCardId || /#\d+$/.test(task.templateTaskRef || ""));
    const linkedCard = task.cardId
      ? renderTaskLinkedCard(task, {
          heading: linkedCardInOpen,
          busy: panelMutationBusy,
          createTaskActionButton,
          onSave: (cardId) => saveTaskLinkedCard(task.id, cardId, task.version),
        })
      : null;
    if (linkedCard && linkedCardInOpen) contents.push(linkedCard);

    // Rarely used editors are offered from the More menu; choosing one adds
    // its row, open, and closing the row puts it away again.
    const addPrerequisite = renderAddPrerequisite(task, dependencyOptions);
    const reveal = (key) => () => {
      disclosureMemory.set(task.id, key, true);
      renderTaskPanel({ preserveDrafts: true });
      taskPanelBody.querySelector(`[data-task-section="${key}"] > summary`)?.focus();
    };
    const revealed = (key) => disclosureMemory.isOpen(task.id, key, false);
    if (addPrerequisite && !revealed("prerequisites")) {
      headActions.more.unshift({ label: "Add a prerequisite", attrs: { "data-task-action": "add-prerequisite" }, onClick: reveal("prerequisites") });
    }
    if (linkedCard && !linkedCardInOpen && !revealed("linked-card")) {
      headActions.more.unshift({ label: "Link a Card", attrs: { "data-task-action": "link-card" }, onClick: reveal("linked-card") });
    }
    const overdue = overviewDeps.isOverdue(task);
    const delegated = Boolean(actor && assignee && String(actor.id) !== String(assignee.id));
    const head = recordLayout.head({
      context: renderTaskContext(task, view, overviewDeps),
      status: taskStatusBadges(task, { overdue, blocked: blockingPrerequisites(task, cardTasksAtHand).length > 0 }),
      facts: [
        task.date && status !== "waiting" ? { text: `Due ${overviewDeps.formatDateInline(task.date)}`, attrs: { "data-task-due": "" } } : null,
        // Someone else's Task says so; the operator acts on it as themselves.
        delegated
          ? { text: `Assigned to ${assignee.name || "a teammate"}`, title: `You’re acting as ${actor.name || "yourself"}.`, attrs: { "data-task-delegation": "" } }
          : { text: task.assigneeId ? resolveAssigneeLabel(task.assigneeId) : "Unassigned" },
        view.parts.tag ? { text: view.parts.tag } : null,
      ],
      ...headActions,
    });
    for (const button of [...head.querySelectorAll("button"), ...next.querySelectorAll("button")]) {
      if (panelMutationBusy) button.disabled = true;
    }


    // Proof the Task asks for sits in the open under the step; optional
    // attachments fold into their disclosure.
    const proofSlot = document.createElement("div");
    proofSlot.className = "task-proof";
    const attachments = document.createElement("div");
    attachments.className = "task-attachments";
    renderTaskFileSection(task, {
      onFilesSettled: syncCompletionForFiles,
      container: task.requiresFile ? proofSlot : attachments,
    });
    renderTaskArtifactSection(task, {
      container: taskRequiresApprovedArtifact(task) ? proofSlot : attachments,
    });
    if (proofSlot.children.length > 0) proof.push(proofSlot);
    // The Card's own artifacts stay on the Card; only this Task's count here.
    const optionalArtifacts = taskRequiresApprovedArtifact(task)
      ? 0
      : (detail.activeTaskPanelArtifacts || []).filter(
          (artifact) => !(task.cardId && artifact?.cardId === task.cardId && artifact?.taskId !== task.id),
        ).length;

    // Import provenance rides in some comments; like the card description,
    // it stays stored but is not operator content.
    const commentText = displayCardDescription(task.comment);
    let comment = null;
    if (commentText) {
      const commentBody = document.createElement("p");
      commentBody.className = "task-history-event";
      commentBody.textContent = commentText;
      comment = { nodes: [commentBody], meta: commentText };
    }

    // Canonical Tasks always return structured transition history.
    const historyLabel = (event) => {
      const labels = {
        "waiting-started": `Marked waiting for ${event.waitingFor || "a response"}${event.followUpAt ? `; follow up ${String(event.followUpAt).slice(0, 10)}` : ""}`,
        "follow-up-sent": `Follow-up sent${event.followUpAt ? `; next follow-up ${String(event.followUpAt).slice(0, 10)}` : ""}`,
        "response-received": "Response received",
        unblocked: "Task unblocked",
        "wait-resolved": "Wait resolved",
        completed: "Task completed",
        reopened: "Task reopened",
        skipped: "Task skipped",
        unskipped: "Task unskipped",
        "template-retired": "Task retired by Template update",
        "template-restored": "Task restored by Template update",
        "checklist-item-checked": "Checklist item checked",
        "checklist-item-unchecked": "Checklist item unchecked",
      };
      const baseLabel =
        labels[event.action] ||
        labelizeWorkValue(event.action || "updated");
      const checklistItem = event.checklistItemId
        ? task.checklistItems?.find((item) => item.id === event.checklistItemId)
        : null;
      return checklistItem ? `${baseLabel}: ${checklistItem.text}` : baseLabel;
    };
    let history = null;
    if (task.taskHistory.length) {
      const list = document.createElement("div");
      list.className = "task-history-list";
      for (const event of task.taskHistory) {
        const label = historyLabel(event);
        const note = event.note && event.note !== label ? `: ${event.note}` : "";
        const row = document.createElement("div");
        row.className = "task-history-event";
        const stamp = document.createElement("code");
        stamp.textContent = String(event.createdAt || task.updatedAt || new Date().toISOString()).slice(0, 19).replace("T", " ");
        row.append(stamp, document.createTextNode(` ${label}${note}`));
        list.append(row);
      }
      const short = {
        completed: "Completed",
        skipped: "Skipped",
        reopened: "Reopened",
        unskipped: "Unskipped",
        "waiting-started": "Marked waiting",
        "follow-up-sent": "Follow-up sent",
      };
      history = {
        nodes: [list],
        meta: historySummary(task.taskHistory, {
          label: (event) => short[event.action] || historyLabel(event).split(";")[0],
          formatDate: overviewDeps.formatDateInline,
        }),
      };
    }

    // The process doc's phase, step and validation detail.
    const processNodes = [];
    if (task.instructionDocId) processNodes.push(renderTaskInstructionDoc(task));
    const taskQuality = taskProcessQualityFindings(task);
    if (taskQuality.length > 0) processNodes.push(renderTaskQualityNotice(taskQuality));
    const processDoc = task.instructionDocId ? resolveDocReference(String(task.instructionDocId)) : null;

    const requires = renderTaskRequires(task, panelMutationBusy);
    const browser = renderTaskBrowser(task, panelMutationBusy);
    const documents = renderTaskDocuments({ task, request, workApiUrl });
    const documentsMeta = (count) =>
      Number.isNaN(count) ? "" : count ? `${count} ${count === 1 ? "document" : "documents"}` : "None yet";
    const documentsChosen = disclosureMemory.isOpen(task.id, "documents", true) === disclosureMemory.isOpen(task.id, "documents", false);
    const record = composeTaskRecord(disclosureMemory, task, {
      head,
      next,
      proof,
      contents,
      followUp,
      setup: {
        nodes: [requires, browser],
        meta: [
          (task.requires || []).length ? `Needs ${(task.requires || []).length === 1 ? "1 account" : `${task.requires.length} accounts`}` : "Nothing outside DataOps",
          browser.querySelector(".task-browser-value")?.textContent || "",
        ].filter(Boolean).join(" · "),
      },
      documents: { nodes: [documents], meta: documentsMeta(Number(documents.dataset.documentCount)) },
      attachments: {
        nodes: attachments.children.length ? [attachments] : [],
        meta: optionalArtifacts ? `${optionalArtifacts} ${optionalArtifacts === 1 ? "artifact" : "artifacts"}` : "Files and artifacts",
      },
      prerequisites: { nodes: [revealed("prerequisites") ? addPrerequisite : null] },
      linkedCard: { nodes: [linkedCard && !linkedCardInOpen && revealed("linked-card") ? linkedCard : null] },
      comment,
      history,
      process: {
        nodes: processNodes,
        meta: processDoc?.title || (taskQuality.length ? `${taskQuality.length} ${taskQuality.length === 1 ? "note" : "notes"}` : ""),
      },
      routeContext,
    });
    // The prerequisite editor loads the Card's Tasks when it opens: the row
    // above it is its only summary.
    const row = record.querySelector('[data-task-section="prerequisites"]');
    if (row) {
      const openEditor = () => { addPrerequisite.open = row.open; };
      row.addEventListener("toggle", openEditor);
      openEditor();
    }
    // Documents load after the dialog paints: the row then says how many
    // there are, and opens when the Task has any unless the operator chose.
    const documentsRow = record.querySelector('[data-task-section="documents"]');
    const showDocuments = (count) => {
      let meta = documentsRow.querySelector(".dk-disclosure__meta");
      if (!meta) {
        meta = document.createElement("span");
        meta.className = "dk-disclosure__meta";
        documentsRow.querySelector("summary").append(meta);
      }
      meta.textContent = documentsMeta(count);
      if (count > 0 && !documentsChosen) documentsRow.open = true;
    };
    documents.onDocumentsLoaded = showDocuments;
    if (documents.dataset.documentCount !== undefined) showDocuments(Number(documents.dataset.documentCount));
    taskPanelBody.append(record);

    if (feedbackClaimedFocus && detail.activeTaskPanelFeedback?.focusSelector) {
      const focusTarget = taskPanelBody.querySelector(
        detail.activeTaskPanelFeedback.focusSelector,
      );
      if (focusTarget) {
        focusTarget.setAttribute("aria-invalid", "true");
        focusTarget.focus();
      }
    }

    if (preserveDrafts) {
      restoreTaskPanelFields(
        capturedFields,
        conflictClaimedFocus || feedbackClaimedFocus ? null : focusedFieldKey,
        { restoreFocus: !conflictClaimedFocus && !feedbackClaimedFocus },
      );
    }
  }

  // The process doc by its title, with the phase, step and validation the
  // Task was generated from.
  function renderTaskInstructionDoc(task) {
    const docId = String(task.instructionDocId || "");
    const doc = resolveDocReference(docId);
    let title;
    if (doc) {
      title = document.createElement("a");
      title.className = "task-instruction-doc-link";
      title.href = documentHref(doc.path);
      title.textContent = doc.title || doc.id;
      opensInNewTab(title);
    } else {
      title = document.createElement("span");
      title.textContent = `Unavailable (${docId})`;
    }
    const instruction = recordLayout.facts([
      ["Process doc", title],
      ["Summary", doc?.summary || ""],
      ["Phase", task.phase ? labelizeWorkValue(task.phase) : ""],
      ["Step", task.instructionStepId ? String(task.instructionStepId) : ""],
      ["Validation", validationText(task.validation)],
    ], { className: "task-instruction-doc" });
    return instruction;
  }

  function taskProcessQualityFindings(task) {
    return buildTaskProcessQualityFindings(task, state.qualitySnapshot);
  }

  function renderTaskQualityNotice(findings) {
    const notice = document.createElement("div");
    notice.className = "task-quality-notice";
    const label = document.createElement("div");
    label.className = "task-history-label";
    label.textContent = `Process notes (${findings.length})`;
    notice.append(label);
    for (const finding of findings.slice(0, 3)) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = `task-quality-row ops-quality-${finding.severity}`;
      row.addEventListener("click", () => openQualityFinding(finding));
      const title = document.createElement("strong");
      title.textContent = finding.title;
      const summary = document.createElement("span");
      summary.textContent = finding.summary;
      row.append(title, summary);
      notice.append(row);
    }
    return notice;
  }

  function validationText(validation) {
    if (typeof validation === "string") return validation;
    if (!validation || typeof validation !== "object") return "";
    const parts = [];
    if (validation.requiredEvidence) parts.push(`Required evidence: ${validation.requiredEvidence}`);
    if (validation.acceptance) parts.push(String(validation.acceptance));
    return parts.join(". ");
  }

  // Resolve card/user ids to human-readable labels for the task detail meta
  // rows. Exact route-owned card responses take precedence over the coarse
  // work snapshot, which can still be hydrating on a fresh deep link. The route
  // context and active card data are both token-guarded before assignment.

  function resolveCard(cardId) {
    const exactCards = [
      detail.taskRouteContext.filterCard,
      detail.taskRouteContext.contextCard,
      detail.activeCardPanelData?.card,
    ];
    return exactCards.find((candidate) => candidate?.id === cardId) ||
      state.workSnapshot.cardsById?.get(cardId) || null;
  }

  function resolveCardLabel(cardId) {
    if (!cardId) return "Open card";
    const exactCards = [
      detail.taskRouteContext.filterCard,
      detail.taskRouteContext.contextCard,
      detail.activeCardPanelData?.card,
    ];
    const exact = exactCards.find((candidate) => candidate?.id === cardId);
    if (exact?.title) return exact.title;
    const card = state.workSnapshot.cardsById?.get(cardId);
    if (card && card.title) return card.title;
    return "Open card";
  }

  function resolveAssigneeLabel(assigneeId) {
    if (!assigneeId) return "Unassigned";
    const user = state.workSnapshot.usersById?.get(assigneeId);
    if (user && user.name) return user.name;
    return "Unassigned";
  }

  return {
    hydrateTaskPanel,
    openTaskPanel,
    renderTaskPanel,
    resolveAssigneeLabel,
    resolveCardLabel,
  };
}

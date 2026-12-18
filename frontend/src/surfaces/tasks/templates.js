import { recordSkeletonMarkup } from "../../core/record.js";
import { SPLIT_BACK_ICON } from "../split-back-icon.js";
import { createTemplateRecord } from "./template-record.js";
import { createTemplateListController } from "./template-list.js";
import { createTemplateSteps } from "./template-steps.js";

export function createTemplatesSurface(context) {
  const {
    confirmDialog,
    countLabel,
    getAllDocuments,
    getWorkspaceEntityState,
    resolveDocReference = () => null,
    isWorkspaceRouteFresh,
    navigateCanonicalWorkspace,
    openQuickWorkflowForm,
    renderHonestState,
    renderEntityLoadState,
    renderTasksSurface,
    request,
    refreshOperationsWorkSnapshot,
    setWorkspaceEntityState,
    state,
    workApiUrl,
  } = context;

  let runtimeState = {
    loaded: false,
    templates: [],
    selectedId: null,
    error: "",
    batchReview: null,
    batchBusy: false,
    batchMessage: "",
    batchApplyResults: null,
    editorBusy: false,
    editorMessage: "",
    editorOpen: false,
    editorDraft: null,
    editorError: "",
  };

  // Selecting a Template re-renders the whole surface (route change plus a
  // fresh fetch), which recreates the list element. The list controller owns
  // the scroll offset, filter text, and collapsed groups across rerenders.
  const { renderTemplateStep } = createTemplateSteps({
    dayOffsetLabel: (...args) => dayOffsetLabel(...args),
    humanize: (...args) => humanize(...args),
    resolveDocReference,
  });

  const templateList = createTemplateListController({
    renderHonestState,
    renderRow: (template) => renderTemplateRow(template),
    triggerLabel,
  });

  // The Templates page has two jobs, in this order: start a Card from a
  // Template, and reconcile live Cards when the definition changed upstream.
  // Everything on this surface is laid out in that order, so the most-wanted
  // answer is never the smallest text on screen.

  const TRIGGER_LABELS = {
    manual: "Manual",
    scheduled: "Scheduled",
    recurring: "Recurring",
    event: "Event",
  };

  // One icon language: the UI draws from the family 24-grid stroke glyphs
  // (stroke 1.8) like every other row.
  // Namespaces degrade gracefully for DOM shims without createElementNS.
  function strokeIcon(pathData) {
    const svgNs = "http://www.w3.org/2000/svg";
    const make = (tag) =>
      typeof document.createElementNS === "function"
        ? document.createElementNS(svgNs, tag)
        : document.createElement(tag);
    const icon = make("svg");
    icon.setAttribute("viewBox", "0 0 24 24");
    icon.setAttribute("width", "20");
    icon.setAttribute("height", "20");
    icon.setAttribute("fill", "none");
    icon.setAttribute("stroke", "currentColor");
    icon.setAttribute("stroke-width", "1.8");
    icon.setAttribute("stroke-linecap", "round");
    icon.setAttribute("stroke-linejoin", "round");
    icon.setAttribute("aria-hidden", "true");
    const path = make("path");
    path.setAttribute("d", pathData);
    icon.append(path);
    return icon;
  }

  // A row list of nine identical document glyphs carried no information and
  // pushed the least useful thing on the row to the front. The trigger is the
  // facet that actually varies, so it gets the leading glyph.
  const TRIGGER_GLYPHS = {
    manual: "M5 12h14M13 6l6 6-6 6",
    scheduled: "M4 8h16M4 8V6M4 8v2M20 8v2M8 4v4M16 4v4M7 12h10v8H7Z",
    recurring: "M4 12a8 8 0 0 1 13.7-5.7L20 8M20 4v4h-4M20 12a8 8 0 0 1-13.7 5.7L4 16M4 20v-4h4",
    event: "M12 4v8M12 12l-3 3M12 12l3 3M5 19h14",
  };

  function triggerIcon(triggerType) {
    const icon = strokeIcon(TRIGGER_GLYPHS[triggerType] || TRIGGER_GLYPHS.manual);
    icon.classList.add("runtime-template-trigger-icon");
    return icon;
  }

  function triggerLabel(triggerType) {
    // Backend modes outside the original four (notably "automatic") keep
    // their own label instead of misfiling as Manual.
    return TRIGGER_LABELS[triggerType] || humanize(triggerType) || TRIGGER_LABELS.manual;
  }

  // Slugs are maintainer vocabulary. Rows and headings say what an operator
  // reads; the raw slug stays in the definition detail where provenance lives.
  function humanize(value) {
    return String(value || "")
      .replace(/[-_]+/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^./, (character) => character.toUpperCase());
  }

  function dayOffsetLabel(offsetDays, anchor) {
    const days = Number(offsetDays || 0);
    const prefix = anchor === "end" ? "END " : "";
    if (days === 0) return `${prefix}Day 0`;
    if (days > 0) return `${prefix}+${days} ${days === 1 ? "day" : "days"}`;
    const magnitude = Math.abs(days);
    return `${prefix}${magnitude} ${magnitude === 1 ? "day" : "days"} before`;
  }

  async function refreshRuntimeTemplates(options = {}) {
    const token = options.token;
    try {
      const payload = await request(workApiUrl("/api/templates"));
      if (token && !isWorkspaceRouteFresh(token)) return;
      runtimeState = {
        ...runtimeState,
        loaded: true,
        templates: Array.isArray(payload) ? payload : payload.templates || [],
        error: "",
      };
    } catch (error) {
      if (token && !isWorkspaceRouteFresh(token)) return;
      runtimeState = {
        ...runtimeState,
        loaded: true,
        error: error.message || "Runtime templates are unavailable.",
      };
    }
  }

  function renderTemplatesSurface() {
    // A late work snapshot rebuilds this pane. Read the native disclosure state
    // before replacing it, including changes whose toggle event is still queued.
    templateRecord.rememberDisclosures();
    return renderRuntimeTemplateInspector();
  }

  // The inspector keeps one stable shell across loading, error, and ready
  // states: header, list, detail. Only the list region swaps its content, so
  // opening Templates never flashes one interface and then another.
  function renderRuntimeTemplateInspector() {
    const section = document.createElement("section");
    section.className = "runtime-template-inspector dk-fill";
    section.setAttribute("aria-label", "Authored templates");

    // The route decides which pane a phone shows (dakit list–detail split).
    // The list pane (search, groups, rows) renders through the list
    // controller, which persists the filter, groups, and scroll across
    // rerenders.
    const layout = document.createElement("div");
    layout.className = "dk-split";
    layout.dataset.view = runtimeState.selectedId ? "detail" : "list";
    const pane = templateList.renderListPane({
      ordered: orderedTemplates(),
      loaded: runtimeState.loaded,
      error: runtimeState.error,
    });
    layout.append(pane, renderTemplateDetail());
    section.append(layout);
    return section;
  }

  // Row anatomy follows the work queue, which is the app's strongest list:
  // name, then the facts that change the decision as quiet separated chips,
  // then one sentence of consequence. The whole row is the affordance and says
  // so on hover, because there is no second control to aim at.
  function renderTemplateRow(template) {
    const button = document.createElement("button");
    button.type = "button";
    const selected = template.id === runtimeState.selectedId;
    button.className = "dk-split__item runtime-template-row";
    if (selected) button.setAttribute("aria-current", "true");
    const facts = templateFacts(template);

    const name = document.createElement("span");
    name.className = "dk-split__name";
    name.appendChild(triggerIcon(template.triggerType));
    name.append(document.createTextNode(template.name || "Unnamed template"));

    const meta = document.createElement("div");
    meta.className = "runtime-template-meta";
    const chips = [
      [countLabel(facts.steps, "step"), ""],
      [triggerLabel(template.triggerType), ""],
      [facts.cards.length ? countLabel(facts.cards.length, "live card") : "No live cards", ""],
      [
        facts.behind ? `${countLabel(facts.behind, "card")} behind` : "",
        facts.behind ? "is-attention" : "",
      ],
    ];
    for (const [value, attention] of chips) {
      if (!value) continue;
      const chip = document.createElement("span");
      chip.className = attention ? `runtime-template-chip ${attention}` : "runtime-template-chip";
      if (/^\d/.test(value)) {
        const quantity = document.createElement("span");
        quantity.className = "dk-mono";
        quantity.textContent = value.match(/^\d+/)[0];
        chip.append(quantity, document.createTextNode(value.slice(quantity.textContent.length)));
      } else chip.textContent = value;
      meta.append(chip);
    }
    // Tags are sparse (often absent), so they render as quiet pills after the
    // fact chips rather than as a filter facet of their own.
    const rowTags = (Array.isArray(template.tags) ? template.tags : []).map(String).filter(Boolean);
    const shownTags = rowTags.slice(0, 5);
    for (const tag of shownTags) {
      const pill = document.createElement("span");
      pill.className = "runtime-template-tag";
      pill.textContent = tag;
      meta.append(pill);
    }
    if (rowTags.length > shownTags.length) {
      const rest = document.createElement("span");
      rest.className = "runtime-template-tag";
      rest.textContent = `+${rowTags.length - shownTags.length} more`;
      meta.append(rest);
    }

    const summary = document.createElement("small");
    summary.textContent = templateRowSummary(facts);

    button.append(name, meta, summary);
    button.addEventListener("click", () => {
      if (template.id === runtimeState.selectedId) return;
      templateList.saveScroll();
      navigateCanonicalWorkspace("/templates", { templateId: template.id });
    });
    return button;
  }

  function splitBack() {
    const back = document.createElement("button");
    back.type = "button";
    back.className = "dk-split__back";
    back.setAttribute("aria-label", "Back to Templates");
    back.innerHTML = `${SPLIT_BACK_ICON}Templates`;
    back.addEventListener("click", () => navigateCanonicalWorkspace(
      "/templates",
      {},
      { restoreFocus: { kind: "split-list" } },
    ));
    return back;
  }

  // The detail pane: its head holds the way back (phones) and the Template's
  // name; the record below starts at its context line. Loading, not found and
  // failed states take the record's place, so the list never disappears.
  function renderTemplateDetail() {
    const selectedId = runtimeState.selectedId;
    const selected = runtimeState.templates.find((template) => template.id === selectedId);
    const pane = document.createElement("section");
    pane.className = "dk-split__detail runtime-template-projection";
    pane.setAttribute("aria-label", "Selected template");
    const header = document.createElement("header");
    header.className = "dk-split__head";
    const heading = document.createElement("h2");
    heading.className = "dk-split__title";
    heading.tabIndex = -1;
    pane.append(header);
    if (!selectedId) {
      heading.textContent = "Template";
      header.append(heading);
      const empty = document.createElement("div");
      empty.className = "dk-split__empty";
      const state = document.createElement("div");
      state.className = "dk-empty";
      const prompt = document.createElement("p");
      prompt.className = "dk-empty__title";
      prompt.textContent = "Choose a template";
      const hint = document.createElement("p");
      hint.className = "dk-empty__desc";
      hint.textContent = "Choose a template from the list to see its steps and live cards. Use Start card there when you’re ready to begin.";
      state.append(prompt, hint);
      empty.append(state);
      pane.append(empty);
      return pane;
    }

    const scroll = document.createElement("div");
    scroll.className = "dk-split__scroll";
    pane.append(scroll);
    const entity = getWorkspaceEntityState();
    if (!selected && entity?.kind === "template" && ["not-found", "error"].includes(entity.status)) {
      heading.textContent = entity.status === "not-found" ? "Template not found" : "Template unavailable";
      header.append(splitBack(), heading);
      renderEntityLoadState(scroll, {
        ...entity,
        retry: () => navigateCanonicalWorkspace("/templates", { templateId: selectedId }, { history: "none" }),
        returnToList: () => navigateCanonicalWorkspace("/templates"),
      });
      return pane;
    }
    if (!selected) {
      heading.textContent = "Loading…";
      header.append(splitBack(), heading);
      scroll.innerHTML = recordSkeletonMarkup("Loading the template");
      return pane;
    }
    heading.textContent = selected.name || "Unnamed template";
    header.append(splitBack(), heading);
    scroll.append(templateRecord.renderRecord(selected));
    return pane;
  }

  const rerender = () => renderTasksSurface(getAllDocuments(), "templates");

  function closeEditor(message = "") {
    runtimeState = { ...runtimeState, editorOpen: false, editorBusy: false, editorDraft: null, editorError: "", editorMessage: message };
  }

  // Saving writes the whole definition with the fetched version pair, so a
  // stale form cannot overwrite a newer one.
  async function saveDefinition(template, text) {
    let definition;
    try {
      definition = JSON.parse(text);
    } catch (error) {
      definition = null;
      runtimeState.editorError = `Invalid JSON: ${error.message || "parse failed"}`;
    }
    if (definition && (typeof definition !== "object" || Array.isArray(definition))) {
      definition = null;
      runtimeState.editorError = "The definition must be a JSON object.";
    }
    if (!definition) {
      rerender();
      return;
    }
    runtimeState = { ...runtimeState, editorBusy: true, editorError: "", editorDraft: text };
    rerender();
    try {
      const payload = await request(workApiUrl(`/api/templates/${encodeURIComponent(template.id)}`), {
        method: "PUT",
        body: JSON.stringify({ definition, expectedVersion: template.version, revision: template.revision }),
      });
      const next = payload?.template || payload;
      await refreshRuntimeTemplates({ force: true });
      if (next?.id) runtimeState.selectedId = next.id;
      closeEditor(`Saved as version ${next?.version ?? "?"}. New cards use this definition.`);
    } catch (error) {
      runtimeState = { ...runtimeState, editorBusy: false, editorError: `Save failed: ${error.message || "request failed"}` };
    }
    rerender();
  }

  async function resetToGit(template) {
    const confirmed = await confirmDialog(
      `Reset ${template.name || "this template"} to the Git version? The definition edited in DataOps is discarded and new cards use the Git version.`,
      { okText: "Reset to the Git version", danger: true },
    );
    if (!confirmed) return;
    runtimeState = { ...runtimeState, editorBusy: true, editorMessage: "Resetting to the Git version…" };
    rerender();
    try {
      const payload = await request(workApiUrl(`/api/templates/${encodeURIComponent(template.id)}/reset`), {
        method: "POST",
        body: JSON.stringify({ expectedVersion: template.version, revision: template.revision }),
      });
      await refreshRuntimeTemplates({ force: true });
      closeEditor(payload?.applied === false ? "Already on the Git version." : "Reset to the Git version.");
    } catch (error) {
      closeEditor(`Reset failed: ${error.message || "request failed"}`);
    }
    rerender();
  }

  const templateRecord = createTemplateRecord({
    countLabel,
    getView: () => ({ ...runtimeState, editing: runtimeState.editorOpen }),
    humanize,
    relativeDayLabel,
    renderHonestState,
    renderTemplateStep,
    resolveDocReference,
    templateFacts,
    triggerLabel,
    actions: {
      startCard: (template) => openQuickWorkflowForm({ template }),
      openEditor: () => {
        runtimeState = { ...runtimeState, editorOpen: true, editorDraft: null, editorError: "", editorMessage: "" };
        rerender();
      },
      closeEditor: () => {
        closeEditor();
        rerender();
      },
      draftDefinition: (text) => {
        runtimeState.editorDraft = text;
      },
      saveDefinition,
      resetToGit,
      reviewCards: reviewTemplateCards,
      applyReview: applyTemplateCardBatch,
      selectForUpdate: (cardId, checked) => {
        const selected = new Set(runtimeState.batchReview?.selectedIds || []);
        if (checked) selected.add(cardId);
        else selected.delete(cardId);
        if (runtimeState.batchReview) runtimeState.batchReview.selectedIds = [...selected];
        rerender();
      },
      cancelReview: () => {
        runtimeState = { ...runtimeState, batchReview: null, batchMessage: "", batchApplyResults: null };
        rerender();
      },
    },
  });


  function cardsForTemplate(templateId) {

    return (state.workSnapshot?.cards || [])
      .filter((card) => card.templateId === templateId && card.status !== "archived");
  }

  // Every row and the inspector read these same four facts. The row must be
  // scannable, so it needs the two questions an operator actually asks before
  // starting work: how big is this, and is anything already running from it.
  function templateFacts(template) {
    const steps = (template.taskDefinitions || []).length;
    const cards = cardsForTemplate(template.id);
    // Same staleness predicate the backend uses to decide whether a Card can be
    // left alone: a Card is behind when it was projected from a different
    // definition revision or version, or carries no snapshot at all. This only
    // ranks rows; the reviewed preview remains the authority for applying.
    const isBehind = (card) => (
      (card.templateSourceRevision || null) !== (template.sourceRevision || null)
      || Number(card.templateVersion || 0) !== Number(template.version || 0)
      || !card.templateDefinitionSnapshot
    );
    const lastUsed = cards.reduce((latest, card) => (
      !latest || String(card.updatedAt || "") > String(latest) ? card.updatedAt || "" : latest
    ), "");
    return { steps, cards, behind: cards.filter(isBehind).length, lastUsed, isBehind };
  }

  function relativeDayLabel(timestamp) {
    if (!timestamp) return "";
    const then = Date.parse(timestamp);
    if (Number.isNaN(then)) return "";
    const days = Math.max(0, Math.round((Date.now() - then) / 86400000));
    if (days === 0) return "today";
    if (days === 1) return "yesterday";
    if (days < 30) return `${days} days ago`;
    return humanize(String(timestamp).slice(0, 7));
  }

  // The one sentence an operator wants before clicking: what this Template is
  // currently doing in the world. The chips above already carry the counts,
  // so the sentence says what to do about them, never the numbers again.
  function templateRowSummary(facts) {
    if (!facts.cards.length) return "New cards start from this revision.";
    if (facts.behind) return "Open it to review the behind cards for updates.";
    const used = relativeDayLabel(facts.lastUsed);
    return `All cards current${used ? ` · last used ${used}` : ""}.`;
  }

  // One fixed ordering: the Templates already carrying live work float up,
  // because that is where an operator returning to a run is looking.
  function orderedTemplates() {
    const facts = new Map(runtimeState.templates.map((template) => [template.id, templateFacts(template)]));
    const byName = (a, b) => String(a.name || "").localeCompare(String(b.name || ""));
    return [...runtimeState.templates].sort((a, b) => {
      const left = facts.get(a.id);
      const right = facts.get(b.id);
      return right.behind - left.behind
        || right.cards.length - left.cards.length
        || String(right.lastUsed || "").localeCompare(String(left.lastUsed || ""))
        || byName(a, b);
    });
  }


  // The preview request stays bounded; the pane names the first few live Cards
  // and the review list is what an operator works through explicitly.
  const BATCH_REVIEW_LIMIT = 25;

  async function reviewTemplateCards(template, cards) {
    runtimeState.batchBusy = true;
    runtimeState.batchMessage = "Loading reviewed differences…";
    runtimeState.batchApplyResults = null;
    renderTasksSurface(getAllDocuments(), "templates");
    try {
      const payload = await request(workApiUrl("/api/cards/template-updates/preview"), {
        method: "POST",
        body: JSON.stringify({ cardIds: cards.slice(0, BATCH_REVIEW_LIMIT).map(({ id }) => id) }),
      });
      runtimeState.batchReview = {
        templateId: template.id,
        results: payload.results || [],
        selectedIds: [],
      };
      const actionable = runtimeState.batchReview.results.filter((result) => (
        result.status === "ready" && result.preview?.state !== "current"
      )).length;
      runtimeState.batchMessage = actionable
        ? `${countLabel(actionable, "card")} can be selected. Nothing is selected automatically.`
        : "Every reviewed card is current.";
    } catch (error) {
      runtimeState.batchReview = null;
      runtimeState.batchMessage = `Could not preview card updates: ${error.message || "request failed"}`;
    } finally {
      runtimeState.batchBusy = false;
      renderTasksSurface(getAllDocuments(), "templates");
    }
  }

  async function applyTemplateCardBatch(template, review) {
    const selected = new Set(review.selectedIds || []);
    const updates = (review.results || [])
      .filter((result) => selected.has(result.cardId) && result.preview?.previewToken)
      .map((result) => ({ cardId: result.cardId, previewToken: result.preview.previewToken }));
    if (!updates.length) return;
    runtimeState.batchBusy = true;
    runtimeState.batchMessage = `Applying ${countLabel(updates.length, "reviewed card")}…`;
    renderTasksSurface(getAllDocuments(), "templates");
    try {
      const payload = await request(workApiUrl("/api/cards/template-updates/apply"), {
        method: "POST",
        body: JSON.stringify({ updates }),
      });
      runtimeState.batchApplyResults = payload.results || [];
      const applied = runtimeState.batchApplyResults.filter(({ status }) => status === "applied").length;
      const conflicts = runtimeState.batchApplyResults.filter(({ status }) => status === "failed").length;
      runtimeState.batchMessage = [
        `${countLabel(applied, "card")} applied`,
        conflicts ? `${countLabel(conflicts, "conflict")} needs a fresh preview` : "no conflicts",
      ].join(" · ");
      await refreshOperationsWorkSnapshot({ rerender: false });
    } catch (error) {
      runtimeState.batchMessage = `Could not apply reviewed cards: ${error.message || "request failed"}`;
    } finally {
      runtimeState.batchBusy = false;
      renderTasksSurface(getAllDocuments(), "templates");
    }
  }


  async function resolveTemplateRouteEntity(route, token) {
    await refreshRuntimeTemplates({ token });
    if (!isWorkspaceRouteFresh(token)) return;
    const templateId = route.params.get("templateId");
    if (!templateId) {
      setWorkspaceEntityState(null);
      runtimeState.selectedId = null;
      renderTasksSurface(getAllDocuments(), "templates");
      return;
    }
    let template = runtimeState.templates.find((candidate) => candidate.id === templateId);
    if (!template) {
      try {
        const payload = await request(workApiUrl(`/api/templates/${encodeURIComponent(templateId)}`));
        if (!isWorkspaceRouteFresh(token)) return;
        template = payload.template || payload;
        runtimeState.templates = [template, ...runtimeState.templates];
      } catch (error) {
        if (!isWorkspaceRouteFresh(token)) return;
        setWorkspaceEntityState({
          kind: "template",
          id: templateId,
          status: error.status === 404 ? "not-found" : "error",
          error: error.message,
        });
      }
    }
    if (template) {
      setWorkspaceEntityState({ kind: "template", id: templateId, status: "ready" });
    }
    runtimeState.selectedId = templateId;
    renderTasksSurface(getAllDocuments(), "templates");
  }

  function setRuntimeTemplateRoute(route, entity) {
    const selectedId = route?.tasksSection === "templates"
      ? (entity?.templateId ?? route.params.get("templateId"))
      : null;
    if (selectedId !== runtimeState.selectedId) closeEditor();
    runtimeState.selectedId = selectedId;
    if (runtimeState.batchReview?.templateId !== runtimeState.selectedId) {
      runtimeState.batchReview = null;
      runtimeState.batchMessage = "";
      runtimeState.batchApplyResults = null;
    }
  }

  return {
    getRuntimeTemplateState: () => runtimeState,
    refreshRuntimeTemplates,
    renderTemplatesSurface,
    resolveTemplateRouteEntity,
    setRuntimeTemplateRoute,
  };
}

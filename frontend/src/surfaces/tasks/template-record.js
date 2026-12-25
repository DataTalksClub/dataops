// One Template as a record in the Templates detail pane (dakit record detail,
// frontend/src/core/record.js). The pane head carries the way back and the
// name; the record starts at its context line: what starts it and where it is
// authored, one state badge only when the reader must know it, three facts,
// Start card as the one filled button, the cards to update as the next step,
// then its steps, the live cards, and reference material in closed rows.
import { documentHref } from "../../core/links.js";
import { copyButton, createDisclosureMemory, namedLink, recordLayout } from "../../core/record.js";
import { formatShortDate } from "../../core/workspace.js";

const STATUS_LABELS = {
  draft: "Draft",
  proposed: "Proposed",
  "review-due": "Review due",
  blocked: "Blocked",
  deprecated: "Retired",
  archived: "Archived",
};
const STATUS_TONES = { "review-due": "warning", blocked: "warning" };

/** The one state a reader must know, or null for an ordinary active template. */
export function templateStatus(template) {
  const status = String(template.status || "").toLowerCase();
  if (STATUS_LABELS[status]) return { label: STATUS_LABELS[status], tone: STATUS_TONES[status] };
  if (template.pinned) return { label: "Edited in DataOps", tone: "info" };
  return null;
}

/** Where the definition is written, in plain words. */
export function templateAuthoredLabel(template) {
  if (template.origin === "custom") return "Created in DataOps";
  if (template.origin === "git" || template.sourcePath) return "Authored in Git";
  return "";
}

/** Server-owned fields never travel back in a saved definition. */
const SERVER_FIELDS = new Set([
  "id", "version", "revision", "origin", "pinned", "base", "baseSourceRevision", "baseSourceBlobSha",
  "sourcePath", "sourceRevision", "sourceBlobSha", "createdAt", "updatedAt", "PK", "SK",
]);

export function definitionPayloadFromTemplate(template) {
  const clean = { ...template };
  for (const field of SERVER_FIELDS) delete clean[field];
  return clean;
}

export function createTemplateRecord(context) {
  const {
    actions,
    countLabel,
    getView,
    humanize,
    relativeDayLabel,
    renderHonestState,
    renderTemplateStep,
    resolveDocReference = () => null,
    templateFacts,
    triggerLabel,
  } = context;
  const disclosures = createDisclosureMemory();
  let rendered = null;

  /** Reads the open state of the rows on screen, before a rerender replaces them. */
  function rememberDisclosures() {
    if (!rendered) return;
    for (const [key, node] of rendered.rows) disclosures.set(rendered.templateId, key, Boolean(node.open));
    rendered = null;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function button(label, className, onClick, disabled = false) {
    const node = el("button", className, label);
    node.type = "button";
    node.disabled = disabled;
    node.addEventListener("click", onClick);
    return node;
  }

  function head(template, facts, view) {
    const authored = templateAuthoredLabel(template);
    const changed = formatShortDate(String(template.updatedAt || "").slice(0, 10));
    const canReset = template.origin === "git" && template.pinned === true;
    return recordLayout.head({
      context: [[`${triggerLabel(template.triggerType)} template`, authored].filter(Boolean).join(" · ")],
      status: templateStatus(template),
      facts: [
        countLabel(facts.steps, "step"),
        facts.cards.length ? countLabel(facts.cards.length, "live card") : "",
        changed ? `Changed ${changed}` : "",
      ],
      primary: view.editing ? null : { label: "Start card", onClick: () => actions.startCard(template) },
      secondary: view.editing ? [] : [{ label: "Edit definition", onClick: () => actions.openEditor(template) }],
      more: !view.editing && canReset
        ? [{ label: "Reset to the Git version…", danger: true, disabled: view.editorBusy, onClick: () => actions.resetToGit(template) }]
        : [],
    });
  }

  // The reviewed differences, one row per live card. Nothing is preselected:
  // the operator chooses which cards take the new definition.
  function reviewList(review, cards, view) {
    const selected = new Set(review.selectedIds || []);
    const list = el("div", "template-review");
    for (const result of review.results || []) {
      const card = cards.find(({ id }) => id === result.cardId);
      const preview = result.preview;
      const row = el("label", "dk-check template-review__row");
      const checkbox = el("input");
      checkbox.type = "checkbox";
      checkbox.disabled = Boolean(view.batchBusy) || !(result.status === "ready" && preview?.state !== "current");
      checkbox.checked = selected.has(result.cardId);
      checkbox.setAttribute("aria-label", `Select ${card?.title || result.cardId}`);
      checkbox.addEventListener("change", () => actions.selectForUpdate(result.cardId, checkbox.checked));
      const text = el("span", "template-review__text");
      text.append(
        el("span", "", card?.title || "A card that is no longer listed"),
        el("span", "template-review__meta", result.status === "ready" ? previewSummary(preview) : result.error || "Preview failed"),
      );
      row.append(checkbox, text);
      list.append(row);
    }
    return list;
  }

  function previewSummary(preview) {
    if (preview?.state === "current") return "Current";
    const counts = preview?.counts || {};
    const changed = ["cardFields", "added", "updated", "skipped", "retainedCompleted"]
      .reduce((sum, key) => sum + Number(counts[key] || 0), 0);
    return `${countLabel(changed, "change")} · Template v${preview?.targetTemplateVersion || "?"}`;
  }

  function resultList(results, cards) {
    const list = el("ul", "template-review template-review--results");
    for (const result of results) {
      const label = cards.find(({ id }) => id === result.cardId)?.title || "A card that is no longer listed";
      const item = el("li", "template-review__row", result.status === "failed"
        ? `${label}: conflict (reload before retrying)`
        : `${label}: ${result.status}`);
      if (result.status === "failed") item.classList.add("is-failed");
      list.append(item);
    }
    return list;
  }

  // The next step, said once: the cards that are behind this definition. A
  // started review happens in the band, so it never sits below the steps.
  function nextBand(template, facts, view) {
    const cards = facts.cards;
    const review = view.batchReview?.templateId === template.id ? view.batchReview : null;
    const reviewLabel = `Review ${countLabel(cards.length, "card")} for updates`;
    if (!cards.length) {
      return recordLayout.next({ idle: true, text: "No live cards", meta: "A card started now uses this version." });
    }
    if (!review) {
      return recordLayout.next({
        idle: !facts.behind,
        text: facts.behind
          ? `${countLabel(facts.behind, "card")} ${facts.behind === 1 ? "is" : "are"} behind this template`
          : "Every live card is on this version",
        meta: view.batchMessage || (facts.behind ? "See what would change, then choose the cards to update." : ""),
        action: { label: reviewLabel, disabled: view.batchBusy, onClick: () => actions.reviewCards(template, cards) },
      });
    }
    if (view.batchApplyResults) {
      const band = recordLayout.next({
        text: view.batchMessage || "Cards updated",
        action: { label: "Reload batch previews", disabled: view.batchBusy, onClick: () => actions.reviewCards(template, cards) },
      });
      band.querySelector(".dk-next__body").append(resultList(view.batchApplyResults, cards));
      return band;
    }
    const selected = (review.selectedIds || []).length;
    const band = recordLayout.next({
      text: "Choose the cards to update",
      meta: view.batchMessage,
      action: {
        label: `Apply ${countLabel(selected, "selected card")}`,
        attrs: view.batchBusy ? { "aria-busy": "true" } : {},
        disabled: view.batchBusy || selected === 0,
        onClick: () => actions.applyReview(template, review),
      },
    });
    band.classList.add("template-next--review");
    band.querySelector(".dk-next__body").append(reviewList(review, cards, view));
    band.querySelector(".dk-next__actions").append(
      button("Cancel batch review", "dk-button dk-button--secondary", () => actions.cancelReview(), view.batchBusy),
    );
    return band;
  }

  // Editing takes the band's place: the definition as JSON, Save and Cancel.
  function editor(template, view) {
    const section = el("section", "dk-record__section template-editor");
    section.setAttribute("aria-label", "Edit definition");
    const title = el("h3", "dk-record__section-title", "Edit definition");
    const help = el("p", "dk-hint", template.origin === "git"
      ? "The whole definition as JSON. Saving keeps this copy in DataOps and new cards use it straight away; the Git version stays underneath and can be restored."
      : "The whole definition as JSON. New cards use it as soon as it is saved.");
    help.id = "template-editor-help";
    const textarea = el("textarea", "dk-textarea dk-mono template-editor__json");
    textarea.rows = 18;
    textarea.spellcheck = false;
    textarea.setAttribute("aria-label", "Template definition JSON");
    textarea.setAttribute("aria-describedby", help.id);
    textarea.value = view.editorDraft ?? JSON.stringify(definitionPayloadFromTemplate(template), null, 2);
    textarea.disabled = view.editorBusy;
    textarea.addEventListener("input", () => actions.draftDefinition(textarea.value));
    const row = el("div", "template-editor__actions");
    const save = button("Save definition", "dk-button dk-button--primary",
      () => actions.saveDefinition(template, textarea.value), view.editorBusy);
    if (view.editorBusy) save.setAttribute("aria-busy", "true");
    row.append(
      save,
      button("Cancel", "dk-button dk-button--secondary", () => actions.closeEditor(), view.editorBusy),
    );
    section.append(title, help, textarea);
    if (view.editorError) {
      const error = el("p", "dk-field-error", view.editorError);
      error.setAttribute("role", "alert");
      section.append(error);
    }
    section.append(row);
    return section;
  }

  function stepsSection(template) {
    const list = el("ol", "runtime-template-readonly-tasks");
    for (const task of template.taskDefinitions || []) list.append(renderTemplateStep(template, task));
    const body = (template.taskDefinitions || []).length
      ? list
      : renderHonestState("This template defines no steps", "A card started from it will be empty.");
    return recordLayout.section({ title: "Steps", level: "h3", body });
  }

  // The live cards, named, each with the one fact that decides whether it
  // needs the review: whether it was created from this definition.
  function cardsSection(template, facts) {
    if (!facts.cards.length) return null;
    const list = el("ul", "runtime-template-live-cards");
    const shown = facts.cards.slice(0, 5);
    for (const card of shown) {
      const item = el("li");
      const link = el("a", "", card.title || "Untitled card");
      link.href = `/cards?cardId=${encodeURIComponent(card.id)}`;
      const behind = facts.isBehind(card);
      const state = el("span", behind ? "is-attention" : "", behind
        ? "Behind"
        : `Current · ${countLabel(Number(card.openTaskCount || 0), "open task")}`);
      item.append(link, state);
      list.append(item);
    }
    if (facts.cards.length > shown.length) {
      list.append(el("li", "runtime-template-live-cards-more", `and ${facts.cards.length - shown.length} more`));
    }
    const used = relativeDayLabel(facts.lastUsed);
    return recordLayout.section({ title: "Live cards", level: "h3", meta: used ? `Last used ${used}` : "", body: list });
  }

  function docLink(id) {
    const doc = resolveDocReference(id);
    return doc?.path ? namedLink(doc.title || humanize(id.split(".").pop()), documentHref(doc.path)) : null;
  }

  // Process documents and outside references, each by its name.
  function documentLinks(template) {
    const links = [];
    for (const id of Array.isArray(template.sourceDocIds) ? template.sourceDocIds : []) {
      const link = docLink(String(id));
      links.push(link || el("span", "", humanize(String(id).split(".").pop())));
    }
    for (const ref of Array.isArray(template.references) ? template.references : []) {
      const name = typeof ref === "string" ? ref : ref?.name || ref?.title || "";
      const url = typeof ref === "string" ? "" : ref?.url || "";
      if (!name && !url) continue;
      links.push(url ? namedLink(name || "Reference", url) : el("span", "", name));
    }
    return links;
  }

  function disclosure(template, key, options) {
    const node = recordLayout.disclosure({
      ...options,
      open: disclosures.isOpen(template.id, key),
      attrs: { "data-template-section": key },
    });
    rendered.rows.set(key, node);
    return node;
  }

  function closedRows(template) {
    const rows = el("div", "dk-disclosures");
    const links = documentLinks(template);
    if (links.length) {
      const list = el("ul", "template-links");
      for (const link of links) {
        const item = el("li");
        item.append(link);
        list.append(item);
      }
      rows.append(disclosure(template, "documents", {
        title: "Process documents",
        meta: countLabel(links.length, "document"),
        body: list,
      }));
    }

    const cardLinks = (template.cardLinkDefinitions || []).map((link) => link?.name).filter(Boolean);
    const tags = (Array.isArray(template.tags) ? template.tags : []).map(String).filter(Boolean);
    const details = [
      ["Kind", humanize(template.type)],
      ["Schedule", template.triggerSchedule],
      ["Owner", humanize(template.ownerRole)],
      ["Outcome", template.outcome],
      ["Links a card collects", cardLinks.join(", ")],
      ["Tags", tags.join(", ")],
    ];
    rows.append(disclosure(template, "details", {
      title: "Details",
      meta: [humanize(template.type), cardLinks.length ? countLabel(cardLinks.length, "card link") : ""].filter(Boolean).join(" · "),
      body: recordLayout.facts(details),
    }));

    // The file path is shown because a maintainer has to find the file: a
    // machine value with a copy control, never a label.
    let file = null;
    if (template.sourcePath) {
      file = el("span", "template-source__file");
      file.append(el("span", "dk-mono", template.sourcePath), copyButton("Copy path", template.sourcePath));
    }
    const mono = (value) => (value ? el("span", "dk-mono", String(value).slice(0, 12)) : "");
    const source = el("div", "template-source");
    source.append(recordLayout.facts([
      ["File", file],
      ["Revision", mono(template.sourceRevision)],
      ["Git blob", mono(template.sourceBlobSha)],
      ["Definition version", template.version ? String(template.version) : ""],
    ]));
    if (template.origin === "git" || template.sourcePath) {
      source.append(el("p", "dk-hint", template.pinned
        ? "New cards use the definition edited in DataOps. The Git version stays underneath; Reset to the Git version in the menu brings it back."
        : "The definition comes from the workflow file in the knowledge repository. Editing it here saves a copy in DataOps that new cards use until it is reset."));
    }
    rows.append(disclosure(template, "source", {
      title: "Source",
      meta: template.pinned ? "Git, edited in DataOps" : templateAuthoredLabel(template),
      body: source,
    }));
    return rows;
  }

  function renderRecord(template) {
    const view = getView();
    const facts = templateFacts(template);
    rendered = { templateId: template.id, rows: new Map() };
    const main = [];
    if (view.editorMessage && !view.editing) {
      const saved = el("p", "template-record__status", view.editorMessage);
      saved.setAttribute("role", "status");
      main.push(saved);
    }
    main.push(stepsSection(template));
    const cards = cardsSection(template, facts);
    if (cards) main.push(cards);
    main.push(closedRows(template));
    return recordLayout.record({
      head: head(template, facts, view),
      next: view.editing ? editor(template, view) : nextBand(template, facts, view),
      main,
    });
  }

  return { rememberDisclosures, renderRecord };
}

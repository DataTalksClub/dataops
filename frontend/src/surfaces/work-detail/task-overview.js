import { canOfferPath } from "../../core/access.js";
import { cardKind } from "../../core/card-kind.js";
import { renderIcon } from "../../core/icons.js";
import { opensInNewTab } from "../../core/links.js";
import { recordLayout } from "../../core/record.js";
import { taskMaterials, taskTitleParts } from "../../core/task-display.js";

// The Task record's own parts: which Card (or sponsor record) the Task is for,
// and how to do it. The layout is task-layout.js.

export function taskDisplayParts(task, deps) {
  const card = task?.cardId ? deps.resolveCard(task.cardId) : null;
  const kind = card ? cardKind(card, deps.templates()) : null;
  const parts = taskTitleParts(deps.workTaskTitle(task), task?.tags, kind?.type);
  return { card, kind, parts };
}

const SUBJECT_KIND = {
  plan: "Plan",
  "tuition-agreement": "Tuition agreement",
  "sponsor-company": "Sponsor",
  "sponsor-person": "Person",
};

// The record head's context line: the kind of Card (or sponsor record, plan,
// agreement) the Task belongs to, and that record by its name as the link.
export function renderTaskContext(task, view, deps) {
  const { card, kind } = view;
  const line = [];
  const add = (label, node) => {
    if (line.length) line.push(" · ");
    line.push(`${label} · `, node);
  };

  if (task.cardId) {
    const link = document.createElement("a");
    link.className = "task-context-card";
    link.href = `/cards?cardId=${encodeURIComponent(task.cardId)}`;
    link.textContent = card?.title ? deps.workCardTitle(card) : deps.resolveCardLabel(task.cardId);
    // Back to the Card the Task was opened from, or the Card in place of the Task.
    link.addEventListener("click", (event) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      deps.navigateTaskToWorkflow(task);
    });
    add(kind ? `${kind.name} card` : "Card", link);
    // A deep link can open the task before the work snapshot knows its card;
    // the card is fetched once and the name filled in when it arrives.
    if (!card?.title) {
      deps.fetchCard(task.cardId).then(
        (fetched) => {
          if (fetched?.title && link.isConnected) link.textContent = deps.workCardTitle(fetched);
        },
        (error) => {
          const failed = document.createElement("span");
          failed.className = "task-context-card-error";
          failed.setAttribute("role", "alert");
          failed.textContent = ` Could not load the card: ${error?.message || "request failed"}`;
          link.after(failed);
        },
      );
    }
  }

  // Work outside a Card names its sponsor relationship, tuition agreement or plan.
  if (task.subject?.href) {
    const type = SUBJECT_KIND[task.subject.type] || "Sponsor deal";
    // A sponsor or tuition record sits in an admin-only area: other accounts
    // read its name here without a way in.
    const canOpen = canOfferPath(task.subject.href);
    const subject = document.createElement(canOpen ? "a" : "span");
    subject.className = "task-context-subject";
    subject.textContent = task.subject.label || type;
    if (canOpen) {
      subject.href = task.subject.href;
      subject.addEventListener("click", (event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        deps.openSubject(task.subject);
      });
    }
    add(type, subject);
  }
  return line.length ? line : ["Task"];
}

// "How to do it": every supporting material as a row with its icon. Process
// docs and links both open in a new tab so the task stays open; a process
// doc the catalog cannot resolve is named without a link.
export function renderTaskInstructions(task, view, deps) {
  const materials = taskMaterials(task, { resolveDoc: deps.resolveDocReference });
  if (materials.length === 0) return null;
  const list = document.createElement("ul");
  list.className = "artifact-rows task-instruction-rows";
  for (const material of materials) {
    const row = document.createElement("li");
    row.className = "artifact-row";
    const icon = document.createElement("span");
    icon.className = "artifact-row-icon";
    icon.append(renderIcon(material.icon, { size: 16 }));
    const text = document.createElement("span");
    text.className = "artifact-row-text";
    const link = document.createElement(material.href ? "a" : "span");
    link.className = "artifact-row-label";
    link.textContent = material.label;
    if (material.href) {
      link.href = material.href;
      link.title = material.href;
      opensInNewTab(link);
    }
    const detail = document.createElement("span");
    detail.className = "artifact-row-detail";
    detail.textContent = material.detail;
    text.append(link, detail);
    row.append(icon, text);
    list.append(row);
  }
  const body = [];
  const instructionDoc = task.instructionDocId && deps.resolveDocReference(task.instructionDocId);
  const notes = instructionDoc?.operator_notes;
  if (notes) {
    const warning = document.createElement("p");
    warning.className = "template-view-warning";
    const label = document.createElement("strong");
    label.textContent = "Operator note ";
    warning.append(label, notes);
    body.push(warning);
  }
  body.push(list);
  const section = recordLayout.section({ title: "How to do it", className: "task-instructions", body });
  if (task.instructionDocId && !instructionDoc && deps.fetchInstructionDoc) {
    // A Task opened by deep link can render before the KB catalog arrives.
    deps.fetchInstructionDoc(task.instructionDocId).then(doc => {
      if (!doc || !section.isConnected) return;
      section.replaceWith(renderTaskInstructions(task, view, {
        ...deps,
        resolveDocReference: ref => ref === task.instructionDocId ? doc : deps.resolveDocReference(ref),
      }));
    }).catch(() => { /* Keep the instruction reference visible during a KB outage. */ });
  }
  return section;
}

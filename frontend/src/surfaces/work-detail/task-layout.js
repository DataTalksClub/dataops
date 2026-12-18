// The Task record's layout (dakit record detail) in its dialog: which Card
// the Task belongs to and where it stands, the one step that finishes it,
// then the proof it asks for and how to do it. Setup, documents, attachments
// and history are named disclosures that say what is inside while closed.
import { recordLayout } from "../../core/record.js";

const STATUS = {
  todo: { label: "To do", tone: "info" },
  waiting: { label: "Waiting", tone: "warning" },
  done: { label: "Done", tone: "success" },
  skipped: { label: "Skipped" },
};

/** The lifecycle state as one badge; a second only for Overdue or Blocked. */
export function taskStatusBadges(task, { overdue = false, blocked = false } = {}) {
  const state = STATUS[task.status] || { label: String(task.status || "") };
  const badges = [{ ...state, attrs: { "data-task-status": task.status } }];
  if (task.status === "todo" && blocked) badges.push({ label: "Blocked", tone: "warning", attrs: { "data-task-exception": "blocked" } });
  else if (task.status === "todo" && overdue) badges.push({ label: "Overdue", tone: "danger", attrs: { "data-task-exception": "overdue" } });
  return badges;
}

/** "Add the Recording link and the required file", or that nothing is missing. */
export function completionStepText(reasons) {
  if (!reasons.length) return "Ready to mark done";
  const [first, ...rest] = reasons;
  if (!rest.length) return first;
  return `${first}, then ${rest.map((reason) => reason.charAt(0).toLowerCase() + reason.slice(1)).join(", ")}`;
}

/** "Last: Response received, 16 Dec" for the closed History row. */
export function historySummary(events, { label, formatDate }) {
  const last = events.at(-1);
  if (!last) return "";
  const when = last.createdAt ? formatDate(last.createdAt) : "";
  return `Last: ${label(last)}${when ? `, ${when}` : ""}`;
}

/**
 * One disclosure of the Task record. `nodes` are the section's existing
 * renderers' output; with none the Task has nothing of that kind and the row
 * is left out.
 */
function group(memory, taskId, { key, title, meta = "", nodes, className = "" }) {
  const body = nodes.filter(Boolean);
  if (!body.length) return null;
  const node = recordLayout.disclosure({
    title,
    meta,
    body,
    className,
    open: memory.isOpen(taskId, key, false),
    attrs: { "data-task-section": key },
    onToggle: (open) => memory.set(taskId, key, open),
  });
  node.dataset.taskSection = key;
  return node;
}

/**
 * Assemble the Task record from its parts.
 *
 *   head, next       the record head and the step that finishes the Task
 *   proof            nodes of the proof the Task asks for (link, file, artifact)
 *   contents         the checklist, how to do it, prerequisites, a linked Card
 *   followUp         { nodes } the follow-up form of a waiting Task
 *   setup            { nodes, meta } accounts and browser the Task needs
 *   documents        { nodes, meta }
 *   attachments      { nodes, meta } optional files and artifacts
 *   prerequisites    { nodes } the editor of a Task that has none yet, once asked for
 *   linkedCard       { nodes } the link form of a Task without a linked Card, once asked for
 *   comment          { nodes, meta }
 *   history          { nodes, meta }
 *   process          { nodes, meta } the process doc and its notes
 *   routeContext     the queue filter the Task was opened under
 */
export function composeTaskRecord(memory, task, parts) {
  const proof = (parts.proof || []).filter(Boolean);
  const proofSection = proof.length
    ? recordLayout.section({ title: "Proof", className: "task-record-proof", body: proof })
    : null;
  const rows = [
    group(memory, task.id, { key: "follow-up", title: "Record a follow-up", nodes: parts.followUp?.nodes || [], className: "task-follow-up-disclosure" }),
    group(memory, task.id, { key: "setup", title: "Setup", meta: parts.setup?.meta, nodes: parts.setup?.nodes || [], className: "task-setup" }),
    group(memory, task.id, { key: "documents", title: "Documents", meta: parts.documents?.meta, nodes: parts.documents?.nodes || [] }),
    group(memory, task.id, { key: "attachments", title: "Attachments", meta: parts.attachments?.meta, nodes: parts.attachments?.nodes || [] }),
    group(memory, task.id, { key: "prerequisites", title: "Prerequisites", nodes: parts.prerequisites?.nodes || [] }),
    group(memory, task.id, { key: "linked-card", title: "Linked Card", nodes: parts.linkedCard?.nodes || [] }),
    group(memory, task.id, { key: "comment", title: "Comment", meta: parts.comment?.meta, nodes: parts.comment?.nodes || [] }),
    group(memory, task.id, { key: "history", title: "History", meta: parts.history?.meta, nodes: parts.history?.nodes || [] }),
    group(memory, task.id, { key: "process", title: "Process", meta: parts.process?.meta, nodes: parts.process?.nodes || [] }),
  ].filter(Boolean);
  let disclosures = null;
  if (rows.length) {
    disclosures = document.createElement("div");
    disclosures.className = "dk-disclosures task-record-details";
    disclosures.append(...rows);
  }
  const record = recordLayout.record({
    className: "task-record",
    head: parts.head,
    next: parts.next,
    main: [proofSection, ...(parts.contents || []), disclosures, parts.routeContext].filter(Boolean),
  });
  record.dataset.taskRecord = task.id;
  return record;
}

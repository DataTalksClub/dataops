// The Card record's layout (dakit record detail): the head and the next
// step first, then the Card's Tasks beside (on a phone: below) its details.
// Details are named disclosures that say what is inside while closed, so the
// first screen stays the Card's state, its next step and its Tasks.
import { hasRoomForAside, recordLayout } from "../../core/record.js";

const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

/** "2 of 3 added": how many of the Card's links are filled in. */
export function linksSummary(card) {
  const links = Array.isArray(card?.cardLinks) ? card.cardLinks : [];
  if (!links.length) return "";
  const filled = links.filter((link) => String(link?.url || "").trim()).length;
  return filled === links.length ? plural(filled, "link") : `${filled} of ${links.length} added`;
}

/** The first document's kind and state, plus how many more there are. */
export function materialsSummary(docs) {
  if (!docs.length) return "Staff-only documents";
  const first = docs[0];
  const ready = first.status === "submitted";
  const more = docs.length > 1 ? `, ${docs.length - 1} more` : "";
  return `${first.title || "Document"}: ${ready ? "ready" : "draft"}${more}`;
}

/** Done of total, then the attention counts that are not on the head. */
export function tasksSummary(progress) {
  if (!(progress.total > 0)) return "";
  return [
    `${progress.done} of ${progress.total} done`,
    Number(progress.missingProof) > 0 ? `${progress.missingProof} missing proof` : "",
    Number(progress.waiting) > 0 ? `${progress.waiting} waiting` : "",
  ].filter(Boolean).join(" · ");
}

/**
 * One disclosure of the Card record. `nodes` are the section's existing
 * renderers' output; an empty list means the Card has nothing of that kind
 * and the row is left out.
 */
function group(memory, cardId, { key, title, meta = "", nodes, openWhenWide = false, openFirst = false }) {
  const body = nodes.filter(Boolean);
  if (!body.length) return null;
  const node = recordLayout.disclosure({
    title,
    meta,
    body,
    open: memory.isOpen(cardId, key, openFirst || (openWhenWide && hasRoomForAside())),
    attrs: { "data-card-section": key },
    onToggle: (open) => memory.set(cardId, key, open),
  });
  node.dataset.cardSection = key;
  return node;
}

/** A group of disclosure rows; null when every row is empty. */
function rows(nodes, className) {
  const present = nodes.filter(Boolean);
  if (!present.length) return null;
  const list = document.createElement("div");
  list.className = `dk-disclosures ${className}`;
  list.append(...present);
  return list;
}

/**
 * Assemble the Card record from its parts.
 *
 *   head, next          the record head and the next step
 *   notices             alerts that need a decision now (a template update)
 *   about               the description
 *   invitation          { node, label } for a guest invitation
 *   materials           { nodes, docs, setup } documents and run flow; setup: a form awaits creation
 *   links               { nodes, card }
 *   event               { nodes, label } public listing, livestream, time, invites, Q&A
 *   issue               the newsletter issue section (hides itself when none)
 *   tasks               the Tasks section
 *   artifacts           { node, count }
 *   references          the process references section
 */
export function composeCardRecord(memory, card, parts) {
  const details = rows([
    group(memory, card.id, { key: "about", title: "About", nodes: [parts.about], openWhenWide: true }),
    group(memory, card.id, {
      key: "invitation", title: "Guest invitation", meta: parts.invitation?.label, nodes: [parts.invitation?.node],
    }),
    group(memory, card.id, {
      key: "materials",
      title: "Materials",
      // A form still to be created is a step waiting on the operator: the
      // row says so and starts open.
      meta: parts.materials?.setup ? "Form not created yet" : materialsSummary(parts.materials?.docs || []),
      nodes: parts.materials?.nodes || [],
      openFirst: Boolean(parts.materials?.setup),
    }),
    group(memory, card.id, { key: "event", title: "Event", meta: parts.event?.label, nodes: parts.event?.nodes || [] }),
    group(memory, card.id, {
      key: "links", title: "Links", meta: linksSummary(card), nodes: parts.links?.nodes || [], openWhenWide: true,
    }),
  ], "card-record-details");
  const after = rows([
    group(memory, card.id, {
      key: "artifacts", title: "Artifacts", meta: parts.artifacts?.count ? plural(parts.artifacts.count, "artifact") : "None yet",
      nodes: [parts.artifacts?.node],
    }),
  ], "card-record-after");
  // Tasks beside details needs Tasks: a Card without any keeps one column.
  const beside = parts.tasks ? [details, parts.issue] : [];
  const stacked = parts.tasks ? [] : [parts.issue, details];
  const record = recordLayout.record({
    className: "card-record",
    head: parts.head,
    next: parts.next,
    aside: beside.filter(Boolean),
    main: [...(parts.notices || []), ...stacked, parts.tasks, after, parts.references].filter(Boolean),
  });
  record.dataset.cardRecord = card.id;
  return record;
}

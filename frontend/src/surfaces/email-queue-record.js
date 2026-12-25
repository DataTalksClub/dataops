// One queued email as a record (dakit record detail) inside the queue's
// detail pane: what it is and where it came from, one state, the step that
// is expected next with its one control, then the message itself. Delivery
// facts with tags and links, and the history, are named rows that stay closed.
// The pane's head carries the way back and the subject, as a dialog's head
// carries its title; the record starts at its context.
import { canOfferPath } from "../core/access.js";
import { recordLayout } from "../core/record.js";
import { canDecide, clockText, dayLabel, nextSend, relatedLinks, sendHourText, statusInfo } from "./email-queue-model.js";

/** "once", "twice", "3 times". */
const times = (count) => (count === 1 ? "once" : count === 2 ? "twice" : `${count} times`);
const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const joined = (parts) => parts.filter(Boolean).join(" · ");

/**
 * Where the email came from, for the context line: its basis, then its sales
 * campaign and the recipient's company. The campaign is plain text and the
 * company is left out for an account that cannot open them.
 */
export function contextParts(item) {
  const campaign = item.campaignId ? `/sales-campaigns/${encodeURIComponent(item.campaignId)}` : "";
  const company = item.organizationId ? `/sponsors/companies/${encodeURIComponent(item.organizationId)}` : "";
  return [
    { text: item.basisLabel },
    campaign ? { text: "Sales campaign", ...(canOfferPath(campaign) ? { href: campaign } : {}) } : null,
    company && canOfferPath(company) ? { text: "Company", href: company } : null,
  ].filter(Boolean);
}

/** The links the context line does not already carry. */
export function otherLinks(item) {
  const inContext = new Set(contextParts(item).map((part) => part.href).filter(Boolean));
  return relatedLinks(item).filter((link) => !inContext.has(link.href));
}

/** The one fact beside the state: when it goes out, or when it went. { text, iso } or null. */
export function stateFact(item, pacing = {}) {
  if (item.sendDate) {
    const hour = sendHourText(pacing.sendHourBerlin);
    return { text: `${dayLabel(item.sendDate, pacing.today)}${hour ? `, ${hour}` : ""}`, iso: item.sendDate };
  }
  const sentAt = item.receipt?.sentAt;
  if (sentAt && (item.status === "sent" || item.status === "replied")) {
    return { text: `${item.status === "replied" ? "Sent " : ""}${clockText(sentAt)}`, iso: sentAt };
  }
  return null;
}

/**
 * What is expected next, said once: { label?, text, meta, idle, act, filled }.
 * `act` names the band's one control (approve, release, retry, reload) and
 * `filled` says whether it is the screen's filled button.
 */
export function emailStep(item, pacing = {}) {
  const at = (iso) => (iso ? clockText(iso) : "");
  if (!canDecide(item)) {
    return { text: "The queue did not say which revision this is, so no decision can be made on it yet", meta: "", idle: false, act: "reload", filled: false };
  }
  const { failure, hold, rejection, changeRequest, reply } = item;
  switch (item.status) {
    case "pending-approval": {
      const next = nextSend(pacing, item.from);
      return {
        text: "Approve it, or ask for changes",
        meta: next ? `Goes out on the next open day: ${joined([next.label, next.text])}` : "Goes out on the next open day",
        idle: false, act: "approve", filled: true,
      };
    }
    case "changes-requested":
      return {
        text: changeRequest?.note || "Make the requested changes",
        meta: joined([changeRequest?.at ? `Asked ${at(changeRequest.at)}` : "", "It comes back for approval once this is done"]),
        idle: false, act: "approve", filled: false,
      };
    case "scheduled":
      return { text: "Nothing to do: it goes out on its own", meta: "", idle: true, act: "", filled: false };
    case "sending":
      return { text: "Sending now", meta: "The receipt appears here once the provider has taken it", idle: true, act: "", filled: false };
    case "held":
      return {
        text: "Release it to send it on the next open day",
        meta: joined([hold?.reason, hold?.at ? `Held ${at(hold.at)}` : ""]),
        idle: false, act: "release", filled: true,
      };
    case "blocked":
      return {
        text: failure?.message || failure?.reason || "No reason was given",
        meta: "A send rule stopped it. Try again once that is sorted out.",
        idle: false, act: "retry", filled: true,
      };
    case "failed":
      return {
        text: failure?.message || failure?.reason || "No reason was given",
        meta: joined([
          item.attempts ? `Tried ${times(item.attempts)}` : "",
          failure?.at ? `last try ${at(failure.at)}` : "",
          item.nextAttemptAt ? `next try ${at(item.nextAttemptAt)}` : "",
        ]),
        idle: false, act: "retry", filled: true,
      };
    case "unknown":
      return {
        text: "Check the Sent folder before sending it again",
        meta: "The provider did not say whether it went",
        idle: false, act: "", filled: false,
      };
    case "replied":
      return { label: "Reply", text: reply?.snippet || "The recipient wrote back", meta: at(reply?.at), idle: false, act: "", filled: false };
    case "rejected":
      return { text: "Nothing left to do: it will not be sent", meta: joined([rejection?.note, at(rejection?.at)]), idle: true, act: "", filled: false };
    case "bounced":
      return { text: "Nothing left to do: the address did not take it", meta: "", idle: true, act: "", filled: false };
    default:
      return { text: "Nothing left to do", meta: "", idle: true, act: "", filled: false };
  }
}

/** What else this status allows: { secondary: [name], more: [name] }. Reject is always in the menu. */
export function emailActions(item) {
  if (!canDecide(item)) return { secondary: [], more: [] };
  switch (item.status) {
    case "pending-approval": return { secondary: ["request-changes"], more: ["reject"] };
    case "scheduled": return { secondary: ["hold"], more: ["reject"] };
    case "changes-requested":
    case "held":
    case "failed":
    case "blocked": return { secondary: [], more: ["reject"] };
    default: return { secondary: [], more: [] };
  }
}

const HISTORY = {
  created: "Queued",
  approved: "Approved",
  "changes-requested": "Changes requested",
  edited: "Edited",
  held: "Put on hold",
  released: "Released",
  rejected: "Rejected",
  requeued: "Put back in the queue",
  tagged: "Tags changed",
  noted: "Note",
  sent: "Sent",
  blocked: "Blocked by a send rule",
  reconciled: "Checked with the provider",
  "reconciled-sent": "Found in the Sent folder",
  "reconcile-deferred": "Provider check postponed",
  "send-failed": "Send failed",
  "send-unknown": "Send unconfirmed",
  "send-deferred": "Send postponed",
  "lease-expired": "Send did not report back",
  "crm-recorded": "Recorded in the CRM",
  "crm-record-failed": "Not recorded in the CRM",
};
/** A history entry in plain words; an action this desk does not know reads as its own words. */
export function historyLabel(entry) {
  const action = String(entry?.action || "");
  if (HISTORY[action]) return HISTORY[action];
  const words = action.replace(/[-_]+/g, " ").trim();
  return words ? capital(words) : "Changed";
}

/** "Last: Approved, 4 Dec, 17:02" for the closed History row. */
export function historySummary(history) {
  const last = history.at(-1);
  if (!last) return "";
  return `Last: ${[historyLabel(last), clockText(last.at)].filter(Boolean).join(", ")}`;
}

// Who approved is an account id on the record; the desk says how it was approved instead.
const approvalText = (approval) => (approval?.reviewedBy
  ? (approval.basis === "governed" ? "Approved automatically" : "Approved by hand")
  : "");

function slotsText(item, pacing) {
  if (!item.sendDate || item.dailyRemaining == null) return "";
  const cap = pacing.bySender?.[item.from] || pacing;
  const limit = (cap.days || []).find((day) => day.date === item.sendDate)?.limit || cap.dailyLimit;
  return `${item.dailyRemaining} of ${limit || "the day's"} slots left that day`;
}

/** What the closed Details row says: how it was approved, the room left that day, its tags and where it links. */
export function detailsSummary(item, pacing = {}, links = otherLinks(item)) {
  return joined([
    approvalText(item.approval),
    slotsText(item, pacing),
    item.tags.join(", "),
    links.length ? (links.length === 1 ? links[0].label : `${links.length} links`) : "",
  ]);
}

/**
 * The record of one email.
 *
 *   item, pacing     the email as shown and the queue's pacing
 *   documentRef      the document to build in
 *   memory           createDisclosureMemory(): which rows a person opened
 *   busy             an action is in flight: every control waits
 *   canApproveNow    the exact copy is on screen, so Approve is live
 *   form             "", "changes" or "reject": the open form replaces the step
 *   error            why the last action did not go through
 *   message          node(s): the envelope and the message
 *   on               { approve, release, retry, reload, hold, askChanges, askReject,
 *                      sendChanges(note), reject, closeForm }
 *   linkNode         (target) -> anchor for an in-app or outside link
 */
export function composeEmailRecord({ item, pacing = {}, documentRef, memory, busy = false, canApproveNow = false, form = "", error = "", message, on, linkNode }) {
  const doc = documentRef;
  const el = (tag, className = "", text = "") => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  };
  const time = (iso, text = clockText(iso)) => {
    const node = el("time", "", text);
    node.setAttribute("datetime", iso);
    return node;
  };
  const button = (variant, label, onClick, action) => {
    const node = el("button", `dk-button dk-button--${variant}`, label);
    node.type = "button";
    node.disabled = busy;
    node.setAttribute("data-action", action);
    node.addEventListener("click", onClick);
    return node;
  };

  // ── Head: context, one state, what else can be done ──
  const context = [];
  for (const part of contextParts(item)) {
    if (context.length) context.push(" · ");
    context.push(part.href ? linkNode({ href: part.href, label: part.text }) : part.text);
  }
  const fact = stateFact(item, pacing);
  const allowed = emailActions(item);
  const ACTIONS = {
    "request-changes": { label: "Request changes", onClick: on.askChanges },
    hold: { label: "Hold", onClick: on.hold },
    reject: { label: "Reject…", onClick: on.askReject, danger: true },
  };
  const action = (name) => ({ ...ACTIONS[name], disabled: busy, attrs: { "data-action": name } });
  const info = statusInfo(item.status);
  const head = recordLayout.head({
    document: doc,
    context,
    status: [{ label: info.label, tone: info.tone, attrs: { "data-status": item.status } }],
    facts: fact ? [{ text: fact.text, attrs: { "data-fact": "send" } }] : [],
    secondary: allowed.secondary.map(action),
    more: allowed.more.map(action),
    moreDisabled: busy,
  });
  // The fact keeps its machine value.
  const factNode = fact ? head.querySelector("[data-fact]") : null;
  if (factNode) factNode.replaceChildren(time(fact.iso, fact.text));

  // ── The step, or the form that took its place ──
  const step = emailStep(item, pacing);
  let next;
  if (form === "reject") {
    next = recordLayout.next({ document: doc, label: "Reject", text: "Reject this email? It will not be sent.", attrs: { "data-form": "reject" } });
    const actions = el("div", "dk-next__actions");
    actions.append(button("danger", "Reject email", on.reject, "reject-confirm"), button("secondary", "Keep", on.closeForm, "keep"));
    next.append(actions);
  } else if (form === "changes") {
    next = recordLayout.next({ document: doc, label: "Request changes", text: "What should change before you approve it?", attrs: { "data-form": "changes" } });
    next.classList.add("eq-ask");
    const note = el("textarea", "dk-textarea");
    note.rows = 3;
    note.setAttribute("aria-label", "What should change");
    const send = () => {
      const text = note.value.trim();
      if (text) { on.sendChanges(text); return; }
      // An empty request says nothing: the field is marked and takes the cursor.
      note.setAttribute("aria-invalid", "true");
      note.placeholder = "Say what should change";
      note.focus();
    };
    const actions = el("div", "dk-next__actions");
    actions.append(button("primary", "Send request", send, "send-changes"), button("secondary", "Cancel", on.closeForm, "cancel"));
    next.append(note, actions);
  } else {
    const CONTROLS = {
      approve: { label: `Approve revision ${item.revision}`, onClick: on.approve, disabled: busy || !canApproveNow },
      release: { label: "Release", onClick: on.release, disabled: busy },
      retry: { label: "Try again", onClick: on.retry, disabled: busy },
      reload: { label: "Reload the queue", onClick: on.reload, disabled: busy },
    };
    next = recordLayout.next({
      document: doc,
      ...(step.label ? { label: step.label } : {}),
      text: step.text,
      meta: step.meta,
      idle: step.idle,
      ...(step.act ? { action: { ...CONTROLS[step.act], variant: step.filled ? "primary" : "secondary", attrs: { "data-action": step.act } } } : {}),
    });
  }

  // ── Main: why the last action failed, the message, then the closed rows ──
  const main = [];
  if (error) {
    const alert = el("div", "dk-callout dk-callout--danger");
    alert.setAttribute("role", "alert");
    alert.append(el("div", "dk-callout__body", error));
    main.push(alert);
  }
  main.push(recordLayout.section({ document: doc, title: "Message", level: "h3", className: "eq-message", body: [message].flat().filter(Boolean) }));

  const row = (key, title, meta, body) => recordLayout.disclosure({
    document: doc, title, meta, body: [body],
    open: memory.isOpen(item.id, key, false),
    attrs: { "data-section": key },
    onToggle: (open) => memory.set(item.id, key, open),
  });
  const rows = [];

  const approval = approvalText(item.approval);
  const template = item.template?.sectionHeading ? `${item.template.sectionHeading}, revision ${item.template.revision}` : "";
  const rollovers = item.rollovers
    ? (item.rollovers === 1 ? "Once: the day was full, so it moved to the next open day" : `${capital(times(item.rollovers))}: those days were full`)
    : "";
  // The provider's message id, without its brackets and domain, cut to its first 8 characters.
  const providerId = String(item.receipt?.messageId || "").replace(/[<>]/g, "").split("@")[0].slice(0, 8);
  const links = otherLinks(item);
  const tags = item.tags.length ? el("span", "eq-tags") : "";
  for (const tag of item.tags) tags.append(el("span", "dk-chip", tag));
  const related = links.length ? el("span", "eq-tags") : "";
  for (const link of links) related.append(linkNode(link));
  const details = recordLayout.facts([
    ["Approval", approval ? `${approval}${item.approval.revision ? `, revision ${item.approval.revision}` : ""}` : ""],
    ["Daily slots", slotsText(item, pacing)],
    ["Rollovers", rollovers],
    ["Template", template],
    ["Provider message", providerId ? el("span", "dk-mono", providerId) : ""],
    ["Tags", tags],
    ["Links", related],
  ], { document: doc });
  if (details.children.length) rows.push(row("details", "Details", detailsSummary(item, pacing, links), details));

  if (item.history.length) {
    const list = el("dl", "dk-dl eq-history");
    for (const entry of item.history) {
      const what = el("dd", "", historyLabel(entry));
      if (entry.note) what.append(el("span", "dk-dl__note", entry.note));
      const stamp = el("dt");
      stamp.append(time(entry.at));
      list.append(stamp, what);
    }
    rows.push(row("history", "History", historySummary(item.history), list));
  }

  if (rows.length) {
    const disclosures = el("div", "dk-disclosures");
    disclosures.append(...rows);
    main.push(disclosures);
  }

  const record = recordLayout.record({ document: doc, className: "eq-record", head, next, main });
  record.setAttribute("data-email", item.id);
  return record;
}


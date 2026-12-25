import { canOfferPath } from "../core/access.js";
// Email queue model (email-queue.js renders it). Pure functions of the
// /api/email-queue payloads. Contract: backend/src/routes/emailQueue.ts.
//   GET /api/email-queue?status=&tag=&basis=&q=&campaignId=
//     -> { items: [item], pacing, backlogTask, counts }
//   The filters apply to the items only. counts covers the whole queue, by
//   group: { review, scheduled, sent, problem, all }.
//   pacing: { today, dailyLimit, timezone, sendHourBerlin, firstSendDate | null,
//             subsequentSendDates: [YYYY-MM-DD], days: [{ date, limit, used, remaining }] }
//   backlogTask: { taskId, status, date, description } | null
//   item: { id, revision, version, status, basis: "governed"|"custom", basisLabel,
//           kind: "outreach"|"transactional", channel: "email", from,
//           recipients: [{ email, name? }], cc: [email], bcc: [email], replyTo?,
//           subject, text, html, threadId, contentHash,
//           template?: { id, revision, sectionHeading? }, tags: [], links: [{ label, href }],
//           sendDate (Berlin YYYY-MM-DD, only while scheduled or sending),
//           dailyRemaining, rollovers, position,
//           approval: { basis: "governed"|"alexey", reviewedBy, reviewedAt, revision } | null,
//           receipt: { provider, messageId, threadId?, subject, to, cc, sentAt } | null,
//           failure: { at, reason, message?, fatal? } | null, reply: { at, snippet? } | null,
//           hold: { by, at, reason? } | null, rejection: { by, at, note? } | null,
//           changeRequest: { by, at, note } | null, attempts, nextAttemptAt?,
//           campaignId?, organizationId?, contactId?, dealId?, taskId?, createdAt, updatedAt,
//           history: [{ at, action, by, revision?, note? }] }
// Statuses and their tabs: pending-approval and changes-requested are to
// review; scheduled, sending and held are scheduled; sent and replied are sent;
// failed, unknown, blocked, bounced and rejected need a look.
// An approval names the exact revision its reviewer was shown. Reviewing is a
// read that returns the token for it:
//   GET  /api/email-queue/items/<id>/review
//     -> { id, revision, contentHash, reviewToken,
//          content: { from, to, cc, bcc, replyTo?, subject, text, html, threadId?, attachments } }
// Every approve carries that token, and only an account it was presented to
// can use it:
//   POST /api/email-queue/items/<id>/approve { revision, reviewToken }
//   POST /api/email-queue/approve-batch { items: [{ id, revision, reviewToken }] } (up to 50)
//     -> { approved: [{ id, revision }], failed: [{ id, code, message }] },
//        200 when all went through and 409 when any did not
// The rest are checked against the revision the desk saw (stale -> 409
// revision_conflict):
//   POST /api/email-queue/items/<id>/reject { revision, note? }
//   POST /api/email-queue/items/<id>/request-changes { revision, note }
//   POST /api/email-queue/items/<id>/hold { revision, reason? } | .../release { revision }
// A refusal is { error: { code, message }, item? }, with the item as it stands.
// Recipients are three lists, as the backend keeps them: recipients is To,
// cc and bcc are addresses. The row shows all three, each under its own name.

export const EMAIL_QUEUE_PATH = "/email-queue";
export const TIMEZONE = "Europe/Berlin";

export const STATUS_FILTERS = Object.freeze([
  ["review", "To review"],
  ["scheduled", "Scheduled"],
  ["sent", "Sent"],
  ["problem", "Needs a look"],
  ["all", "All"],
]);

const STATUS = {
  "pending-approval": { tone: "warning", label: "Needs approval", group: "review" },
  "changes-requested": { tone: "info", label: "Changes requested", group: "review" },
  scheduled: { tone: "success", label: "Scheduled", group: "scheduled" },
  sending: { tone: "info", label: "Sending", group: "scheduled" },
  held: { tone: "warning", label: "On hold", group: "scheduled" },
  sent: { tone: "", label: "Sent", group: "sent" },
  replied: { tone: "success", label: "Replied", group: "sent" },
  failed: { tone: "danger", label: "Failed", group: "problem" },
  unknown: { tone: "warning", label: "Unconfirmed", group: "problem" },
  blocked: { tone: "danger", label: "Blocked", group: "problem" },
  bounced: { tone: "danger", label: "Bounced", group: "problem" },
  rejected: { tone: "", label: "Rejected", group: "problem" },
};

export const statusInfo = (status) => STATUS[status] || { tone: "", label: String(status || "Unknown"), group: "all" };

const str = (value) => (typeof value === "string" ? value : value == null ? "" : String(value));
const list = (value) => (Array.isArray(value) ? value : []);

/** A revision (or a version) as the server numbers them: a whole number from 1. Anything else is none. */
export const revisionOf = (value) => (Number.isInteger(value) && value >= 1 ? value : null);

/** Recipients come as addresses or as { email, name } pairs. */
export function normalizeRecipients(value) {
  return list(value)
    .map((r) => (typeof r === "string" ? { email: r } : { email: str(r?.email), name: str(r?.name) }))
    .filter((r) => r.email);
}

/** The To list of a review's content: a list, or one string of addresses. */
export const toOf = (content) => normalizeRecipients(typeof content?.to === "string" ? content.to.split(/[,;]\s*/) : content?.to);

export function normalizeItem(raw) {
  const basis = raw?.basis === "governed" ? "governed" : "custom";
  return {
    id: str(raw?.id),
    // No revision is guessed: an email without one waits until the queue says it.
    revision: revisionOf(raw?.revision),
    version: revisionOf(raw?.version),
    from: str(raw?.from),
    recipients: normalizeRecipients(raw?.recipients),
    cc: list(raw?.cc).map(str).filter(Boolean),
    bcc: list(raw?.bcc).map(str).filter(Boolean),
    replyTo: str(raw?.replyTo),
    subject: str(raw?.subject),
    html: str(raw?.html),
    text: str(raw?.text),
    threadId: str(raw?.threadId),
    contentHash: str(raw?.contentHash),
    basis,

    basisLabel: str(raw?.basisLabel) || (basis === "governed" ? "Governed template" : "Custom email"),
    kind: str(raw?.kind),
    // A template's revision is the template's own version, not a count.
    template: raw?.template
      ? { id: str(raw.template.id), revision: str(raw.template.revision), sectionHeading: str(raw.template.sectionHeading) }
      : null,
    status: str(raw?.status) || "unknown",
    sendDate: str(raw?.sendDate),
    dailyRemaining: Number.isFinite(raw?.dailyRemaining) ? raw.dailyRemaining : null,
    rollovers: Number(raw?.rollovers) || 0,
    position: Number(raw?.position) || 0,
    tags: list(raw?.tags).map(str).filter(Boolean),
    links: list(raw?.links).filter((l) => l?.href).map((l) => ({ label: str(l.label) || str(l.href), href: str(l.href) })),
    approval: raw?.approval ? { ...raw.approval } : null,
    receipt: raw?.receipt ? { ...raw.receipt } : null,
    failure: raw?.failure ? { ...raw.failure } : null,
    reply: raw?.reply ? { ...raw.reply } : null,
    hold: raw?.hold ? { ...raw.hold } : null,
    rejection: raw?.rejection ? { ...raw.rejection } : null,
    changeRequest: raw?.changeRequest ? { ...raw.changeRequest } : null,
    attempts: Number(raw?.attempts) || 0,
    nextAttemptAt: str(raw?.nextAttemptAt),
    campaignId: str(raw?.campaignId),
    organizationId: str(raw?.organizationId),
    contactId: str(raw?.contactId),
    dealId: str(raw?.dealId),
    taskId: str(raw?.taskId),
    createdAt: str(raw?.createdAt),
    updatedAt: str(raw?.updatedAt),
    // What happened to it, oldest first: { at, action, note }.
    history: list(raw?.history).filter((entry) => entry?.at && entry?.action)
      .map((entry) => ({ at: str(entry.at), action: str(entry.action), note: str(entry.note) })),
  };
}

export function normalizeQueue(payload) {
  const pacing = payload?.pacing || {};
  return {
    items: list(payload?.items).map(normalizeItem),
    pacing: {
      today: str(pacing.today),
      dailyLimit: Number(pacing.dailyLimit) || 0,
      sendHourBerlin: pacing.sendHourBerlin,
      firstSendDate: str(pacing.firstSendDate),
      subsequentSendDates: list(pacing.subsequentSendDates).filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d))),
      days: normalizeDays(pacing.days),
      bySender: Object.fromEntries(Object.entries(pacing.bySender || {}).map(([sender, cap]) => [
        sender, { dailyLimit: Number(cap?.dailyLimit) || 0, days: normalizeDays(cap?.days) },
      ])),
    },
    backlogTask: payload?.backlogTask ? { ...payload.backlogTask } : null,
    // The server counts the whole queue whatever the filter; null until one has loaded.
    counts: payload?.counts
      ? Object.fromEntries(STATUS_FILTERS.map(([key]) => [key, Number(payload.counts[key]) || 0]))
      : null,
  };
}

function normalizeDays(days) {
  return list(days).map((d) => ({
    date: str(d?.date), limit: Number(d?.limit) || 0, used: Number(d?.used) || 0,
    remaining: Number.isFinite(d?.remaining) ? d.remaining : null,
  }));
}

const APPROVABLE = new Set(["pending-approval", "changes-requested"]);
/** What waits on a person. An active governed template approves its own email, so it never gets here. */
export const canApprove = (item) => APPROVABLE.has(item.status);
/** Every decision on an email names its revision, so one without a revision waits. */
export const canDecide = (item) => item.revision != null;

/**
 * Whether a review carries the envelope an approval binds: who it goes out
 * from and to. Without it the desk has only the row, and that is not what goes out.
 */
export const hasEnvelope = (review) => !!review?.content && !!str(review.content.from) && toOf(review.content).length > 0;

export function recipientsLine(item, max = 2) {
  const names = item.recipients.map((r) => r.name || r.email).filter(Boolean);
  if (!names.length) return "No recipients";
  const shown = names.slice(0, max).join(", ");
  return names.length > max ? `${shown} +${names.length - max}` : shown;
}

export function filterItems(items, { status = "review", tag = "", basis = "", query = "", campaign = "" } = {}) {
  const q = query.trim().toLowerCase();
  return items.filter((item) => {
    if (status !== "all" && statusInfo(item.status).group !== status) return false;
    if (tag && !item.tags.includes(tag)) return false;
    if (basis && item.basis !== basis) return false;
    if (campaign && item.campaignId !== campaign) return false;
    if (q && !`${item.subject} ${item.from} ${item.recipients.map((r) => `${r.name} ${r.email}`).join(" ")}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

export const allTags = (items) => [...new Set(items.flatMap((i) => i.tags))].sort();

// ── Days and times in Berlin ─────────────────────────────────────────────
const DAY = 86400000;
const noon = (iso) => `${iso}T12:00:00Z`;
export const addDays = (iso, n) => new Date(Date.parse(noon(iso)) + n * DAY).toISOString().slice(0, 10);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
export function dayLabel(iso, today = "") {
  if (!iso) return "No date";
  if (iso === today) return "Today";
  if (today && iso === addDays(today, 1)) return "Tomorrow";
  if (today && iso === addDays(today, -1)) return "Yesterday";
  const date = new Date(noon(iso));
  const label = `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
  return iso.slice(0, 4) === today.slice(0, 4) ? label : `${label} ${iso.slice(0, 4)}`;
}

/** "4 Dec, 17:02" for a timestamp, in the queue's timezone; "" when it is not a date. */
export function clockText(iso, timeZone = TIMEZONE) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" }).format(date);
}

/** The calendar day (YYYY-MM-DD) of a timestamp in the queue's timezone. */
export function dayOfTimestamp(iso, timeZone = TIMEZONE) {
  const date = new Date(iso);
  if (!iso || Number.isNaN(date.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(date);
  const get = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

/** "09:00 Berlin" from whatever sendHourBerlin holds (an hour, or "09:00"). */
export function sendHourText(value) {
  if (value == null || value === "") return "";
  if (typeof value === "number") return `${String(value).padStart(2, "0")}:00 Berlin`;
  const text = String(value).trim();
  return /^\d{1,2}$/.test(text) ? `${text.padStart(2, "0")}:00 Berlin` : `${text} Berlin`;
}

// ── Pacing ───────────────────────────────────────────────────────────────
/** "7 of 10 slots left", "1 slot left"; "" when the count is unknown. */
const slots = (remaining, limit) => {
  if (remaining == null) return "";
  const noun = `slot${remaining === 1 ? "" : "s"}`;
  return limit ? `${remaining} of ${limit} ${noun} left` : `${remaining} ${noun} left`;
};

/** The next day with a free slot: { date, label, remaining, limit, text } or null. */
export function nextSend(pacing = {}, sender) {
  const cap = pacing.bySender?.[sender] || pacing;
  const days = new Map((cap.days || []).map((d) => [d.date, d]));
  const candidates = cap !== pacing
    ? [...days.keys()]
    : [pacing.today, pacing.firstSendDate, ...(pacing.subsequentSendDates || [])].filter(Boolean);
  for (const date of candidates) {
    const day = days.get(date);
    const remaining = day ? day.remaining : cap.dailyLimit;
    if (remaining == null || remaining > 0) {
      const limit = day ? day.limit : cap.dailyLimit;
      const text = slots(remaining, limit);
      return { date, label: dayLabel(date, pacing.today), remaining, limit, text };
    }
  }
  return null;
}

/** The headline under the page title: what waits, the daily pace, the next send. */
export function subtitleText(counts, pacing = {}) {
  const parts = [`${counts?.review || 0} to review`];
  if (Object.keys(pacing.bySender || {}).length > 1) {
    if (pacing.firstSendDate) parts.push(`next send ${dayLabel(pacing.firstSendDate, pacing.today)}`);
    return parts.join(" · ");
  }
  if (pacing.dailyLimit) parts.push(`up to ${pacing.dailyLimit} a day`);
  const next = nextSend(pacing);
  if (next) parts.push(`next send ${next.label}${next.text ? ` · ${next.text}` : ""}`);
  return parts.join(" · ");
}

/** The day a row sits under: its send date, else the day it went out or failed. */
const dayOf = (item) => item.sendDate || (item.receipt?.sentAt ? dayOfTimestamp(item.receipt.sentAt) : "") || (item.failure?.at ? dayOfTimestamp(item.failure.at) : "");
const sortKey = (item) => dayOf(item);

/** Rows by Berlin send date; what has no date yet comes first, under the next open day. */
export function groupByDay(items, pacing = {}) {
  const today = pacing.today || "";
  const days = new Map((pacing.days || []).map((d) => [d.date, d]));
  const groups = new Map();
  // What has no date yet leads, then the days still ahead in order, then what
  // already went, newest first. Inside a day the queue's own order stands.
  const ahead = (item) => { const key = dayOf(item); return !key || key >= today; };
  const ordered = [...items].sort((a, b) => Number(!ahead(a)) - Number(!ahead(b))
    || (ahead(a) ? sortKey(a).localeCompare(sortKey(b)) : sortKey(b).localeCompare(sortKey(a)))
    || a.position - b.position);

  for (const item of ordered) {
    const key = dayOf(item);
    if (!groups.has(key)) {
      let label = "Not scheduled yet";
      let text = "";
      if (key) {
        const upcoming = key >= today;
        const day = days.get(key);
        label = dayLabel(key, today);
        // A day the forecast did not spell out counts as a whole open day.
        text = upcoming ? slots(day ? day.remaining : pacing.dailyLimit, day ? day.limit : pacing.dailyLimit) : "";
      } else {
        const next = nextSend(pacing);
        text = next ? `next send ${next.label}${next.text ? ` · ${next.text}` : ""}` : "";
      }
      groups.set(key, { key, label, slots: text, items: [] });
    }
    groups.get(key).items.push(item);
  }
  if (Object.keys(pacing.bySender || {}).length > 1) {
    for (const group of groups.values()) {
      group.slots = group.key && group.key >= today
        ? [...new Set(group.items.filter((item) => item.dailyRemaining !== null).map((item) => item.from))]
          .map((sender) => {
            const day = pacing.bySender[sender]?.days.find((entry) => entry.date === group.key);
            return day ? `${sender}: ${slots(day.remaining, day.limit)}` : "";
          }).filter(Boolean).join(" · ")
        : "";
    }
  }
  return [...groups.values()];
}

// ── Exact-version selection and batch ────────────────────────────────────
/** Batch selection: id -> revision, approvable items only; a changed revision drops out. */
export function pruneSelection(selection, items) {
  const byId = new Map(items.map((i) => [i.id, i]));
  const next = new Map();
  for (const [id, revision] of selection) {
    const item = byId.get(id);
    if (item && canApprove(item) && item.revision === revision) next.set(id, revision);
  }
  return next;
}

/** At most this many emails go in one approve-batch request. */
export const BATCH_LIMIT = 50;
export const chunks = (entries, size = BATCH_LIMIT) =>
  Array.from({ length: Math.ceil(entries.length / size) }, (_, at) => entries.slice(at * size, at * size + size));

/**
 * The body of POST /api/email-queue/approve-batch. Every entry carries the
 * token of the review that presented exactly its revision: the desk loads the
 * reviews a selection still lacks before it gets here.
 */
export const approvePayload = (entries) => ({ items: entries.map(({ id, revision, reviewToken }) => ({ id, revision, reviewToken })) });

// What a refusal means on the desk. Anything else is said in the server's own words.
const BATCH_REASONS = {
  revision_conflict: "changed since it was selected",
  not_approvable: "no longer needs approval",
  review_required: "needs to be looked at once more before it can be approved",
};
const refusalText = (failure) => BATCH_REASONS[str(failure?.code)] || str(failure?.message) || "could not be approved";

/**
 * One approve-batch answer, or several merged: { approved: n, failed: [{ id, text }] }.
 * An answer is { approved: [{ id, revision }], failed: [{ id, code, message }] }
 * whichever its status: 200 when everything went through, 409 when some did not.
 */
export function batchOutcome(payloads) {
  const answers = (Array.isArray(payloads) ? payloads : [payloads]).filter(Boolean);
  const failed = answers.flatMap((answer) => list(answer.failed).map((f) => ({ id: str(f?.id), text: refusalText(f) })));
  return { approved: answers.reduce((count, answer) => count + list(answer.approved).length, 0), failed };
}

/** One or two sentences from an approve-batch outcome, or null when it said nothing. */
export function batchNotice({ approved, failed }, items = []) {
  if (!approved && !failed.length) return null;
  const byId = new Map(items.map((i) => [i.id, i]));
  const names = failed.map((f) => byId.get(f.id)?.subject || "").filter(Boolean);
  const counts = new Map();
  for (const f of failed) counts.set(f.text, (counts.get(f.text) || 0) + 1);
  const reasons = [...counts].map(([text, n]) => (n === 1 ? text : `${n} ${text}`));
  const sentences = [];
  if (approved) sentences.push(`Approved ${approved === 1 ? "1 email" : `${approved} emails`}.`);
  if (failed.length) {
    const shown = names.slice(0, 3).join("; ");
    const who = names.length ? ` (${shown}${names.length > 3 ? "…" : ""})` : "";
    sentences.push(`${failed.length === 1 ? "1 email was" : `${failed.length} emails were`} not approved: ${reasons.join("; ")}${who}.`);
  }
  return { tone: failed.length ? (approved ? "warning" : "danger") : "success", text: sentences.join(" "), approved, failed };
}

// ── Links ────────────────────────────────────────────────────────────────
export const emailPath = (id) => `${EMAIL_QUEUE_PATH}?item=${encodeURIComponent(id)}`;

/**
 * Where an email leads: what the backend linked, then its campaign, CRM record
 * and task. Links into an admin-only area are left out for other accounts.
 */
export function relatedLinks(item) {
  const derived = [
    item.campaignId ? { label: "Sales campaign", href: `/sales-campaigns/${encodeURIComponent(item.campaignId)}` } : null,
    item.organizationId ? { label: "Company in CRM", href: `/sponsors/companies/${encodeURIComponent(item.organizationId)}` } : null,
    item.dealId ? { label: "Deal in CRM", href: `/sponsors/deals/${encodeURIComponent(item.dealId)}` } : null,
    item.contactId ? { label: "Contact in CRM", href: `/sponsors/people/${encodeURIComponent(item.contactId)}` } : null,
    item.taskId ? { label: "Task", href: `/tasks?taskId=${encodeURIComponent(item.taskId)}` } : null,
  ].filter(Boolean);
  const hrefs = new Set(item.links.map((l) => l.href));
  return [...item.links, ...derived.filter((l) => !hrefs.has(l.href))].filter((l) => canOfferPath(l.href));
}

export const taskPath = (taskId) => `/tasks?taskId=${encodeURIComponent(taskId)}`;

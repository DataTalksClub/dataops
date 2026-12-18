// The newsletter issue page as a record (dakit record detail,
// docs/record-detail.md): what each part of /newsletter/<issueId> says, built
// from the issue and its email draft. Pure markup and DOM builders; the page
// controller (planning-newsletter-issue.js) reads, wires and repaints them.
//
// Order: the way back to the planner, the issue's name with one state badge
// and its send date, the one next step, the few facts (Card, links, note),
// the sponsor slots, the performance of a sent issue, the email itself, then
// the email's history and technical details as closed rows.
import { canOfferPath } from "../core/access.js";
import { formatDayMonth, formatIssueDate } from "../core/dates.js";
import { escapeHtml } from "../core/html.js";
import { recordLayout } from "../core/record.js";
import { sponsorRecordPath } from "../core/sponsor-routes.js";
import { formatWhen } from "./operations/newsletter-editor-dom.js";
import { berlinLabel } from "./operations/newsletter-email-review.js";
import { SLOT_POSITIONS, plannerLabel, slotName, stageLabel } from "./planning-newsletter-slots.js";

const enc = encodeURIComponent;
const esc = escapeHtml;
const count = (value) => new Intl.NumberFormat("en-US").format(value);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const external = 'target="_blank" rel="noreferrer"';

const STATUS_TONES = { sent: "success", cancelled: "danger", drafting: "info", scheduled: "info", review: "warning" };
const closed = (item) => item.status === "sent" || item.status === "cancelled";

export const fullEmailPath = (issueId) => `/newsletter-issues/${enc(issueId)}/preview`;

/** "today", "tomorrow", "in 9 days", "in 6 weeks", "12 days ago": how far the send day is. */
export function relativeDay(isoDate, todayIso) {
  const at = Date.parse(`${String(isoDate).slice(0, 10)}T00:00:00Z`);
  const today = Date.parse(`${String(todayIso).slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(at) || !Number.isFinite(today)) return "";
  const days = Math.round((at - today) / 86400000);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  const span = Math.abs(days);
  const amount = span < 14 ? plural(span, "day") : span < 63 ? plural(Math.round(span / 7), "week") : plural(Math.round(span / 30.44), "month");
  return days > 0 ? `in ${amount}` : `${amount} ago`;
}

/** The daily run creates the Card on `cardDueDate`; until then the issue has none. */
export function canCreateCard(item) {
  return !item.card && !item.cardId && Boolean(item.cardDueDate) && !closed(item);
}

export function issueHeadMarkup(item, { today = "" } = {}) {
  return recordLayout.headMarkup({
    back: { label: "Newsletter", href: "/newsletter" },
    context: item.kind === "standalone" ? "Stand-alone email" : "Weekly issue",
    title: item.label || "Newsletter issue",
    titleAttributes: 'id="newsletter-issue-title" data-record-title tabindex="-1"',
    status: { label: plannerLabel(item.status || "planned"), tone: STATUS_TONES[item.status], attributes: "data-issue-status" },
    facts: [
      { text: formatIssueDate(item.publicationDate, { weekday: "short" }), attributes: "data-issue-date" },
      item.publicationTime ? `${item.publicationTime} Berlin` : null,
      today ? relativeDay(item.publicationDate, today) : null,
    ],
    secondary: [{ label: "Edit issue", attributes: "data-issue-edit" }],
    more: canCreateCard(item) ? [{ label: "Create card now", attributes: "data-issue-create-card" }] : [],
  });
}

/**
 * What the issue waits for, as one step with its one control. `draftState` is
 * the email draft as the page read it: `{ draft }`, `{ missing: true }` when
 * none was started, or `{ error }` when the read failed.
 */
export function issueNextStep(item, { draft = null, error = null } = {}) {
  const fullEmail = (label, variant = "secondary") => ({
    label, variant, href: fullEmailPath(item.id), attributes: `data-full-email-link ${external}`,
  });
  if (item.status === "cancelled") return { idle: true, text: "Cancelled. Nothing is due on this issue." };
  const delivery = draft?.delivery?.state || "";
  if (item.status === "sent" || delivery === "sent") {
    return { idle: true, text: "Sent. Nothing is due on this issue.", action: draft ? fullEmail("View full email") : null };
  }
  if (error) return { idle: true, text: "The email draft could not be read, so its next step is unknown." };
  if (!draft) {
    return {
      text: "Start the email draft",
      meta: "It starts empty and is built block by block. Nothing is imported.",
      action: { label: "Start the draft", variant: "primary", attributes: "data-start-draft" },
    };
  }
  const owner = Boolean(draft.canApprove);
  const review = () => fullEmail(owner ? "Review email" : "View full email", owner ? "primary" : "secondary");
  if (delivery === "sending") return { idle: true, text: "Relay is sending this email.", action: fullEmail("View full email") };
  if (delivery === "scheduled") {
    return { idle: true, text: `Scheduled to send ${berlinLabel(draft.delivery.scheduledAt)}.`, action: fullEmail("View full email") };
  }
  if (delivery === "failed") {
    return { text: "Relay did not send the email", meta: draft.delivery.error || "", action: review() };
  }
  const approval = draft.approval?.state || "none";
  const left = draft.problems?.length || 0;
  if (left) {
    return {
      text: `Finish the email: ${plural(left, "thing")} left before it can be approved`,
      meta: approval === "stale" ? "It changed after the last approval, so it needs a new one." : "",
      action: fullEmail("View full email"),
    };
  }
  const ownerNote = "Only Alexey or Orin approves, tests and schedules the newsletter.";
  if (approval !== "current") {
    const again = approval === "stale";
    return {
      text: owner
        ? again ? "The email changed after its approval: approve it again" : "Review and approve the email"
        : again ? "The email changed after its approval and needs the owner's approval again" : "The email is ready for the owner's approval",
      meta: owner ? "Approval, the test send and the schedule are on the full email." : ownerNote,
      action: review(),
    };
  }
  const approved = `Approved by ${draft.approval.approvedByName || draft.approval.approvedBy || "the owner"}, ${formatWhen(draft.approval.approvedAt)}`;
  if (!owner) return { idle: true, text: "Approved. The owner tests and schedules it.", meta: approved, action: fullEmail("View full email") };
  return {
    text: draft.testReceipt?.state === "current" ? "Schedule the approved email" : "Send yourself a test of the approved email",
    meta: approved,
    action: review(),
  };
}

export function issueNextMarkup(item, draftState) {
  const step = issueNextStep(item, draftState);
  return recordLayout.nextMarkup({ ...step, action: step.action || undefined, attributes: "data-issue-next-step" });
}

function cardFact(item, today) {
  const card = item.card;
  if (card) {
    const total = Number(card.taskCount) || 0;
    const open = Number(card.openTaskCount) || 0;
    const tasks = !total ? "no tasks" : open ? `${open} of ${plural(total, "task")} open` : `all ${plural(total, "task")} done`;
    const moved = card.anchorDate && card.anchorDate !== item.publicationDate
      ? `<span class="dk-dl__note" data-card-date-mismatch>The card is dated ${esc(formatDayMonth(card.anchorDate))}; saving the issue moves it.</span>`
      : "";
    return {
      html: `<a href="/cards?cardId=${enc(card.id)}" data-issue-card-link>Open card</a>`
        + `<span class="dk-dl__note">${esc(stageLabel(card.stage))}, ${esc(tasks)}</span>${moved}`,
    };
  }
  if (item.cardId) return { html: '<span data-issue-card-missing>Unavailable: the issue points at a card that is gone.</span>' };
  if (!canCreateCard(item)) return "";
  const days = Math.round(
    (Date.parse(`${item.cardDueDate}T00:00:00Z`) - Date.parse(`${String(today).slice(0, 10)}T00:00:00Z`)) / 86400000,
  );
  const when = !Number.isFinite(days) || days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`;
  return { html: `<span data-no-card>Not created yet. The daily run creates it ${esc(when)}.</span>` };
}

function linksFact(item) {
  const anchors = [];
  if (item.publicUrl) anchors.push(`<a href="${esc(item.publicUrl)}" data-issue-campaign-link ${external}>Sent campaign</a>`);
  for (const link of item.links || []) {
    if (link?.name && link?.url) anchors.push(`<a href="${esc(link.url)}" ${external}>${esc(link.name)}</a>`);
  }
  return anchors.length ? { html: `<span class="newsletter-issue-links" data-issue-links>${anchors.join("")}</span>` } : "";
}

/** The few facts the head does not already say. Empty ones are dropped. */
export function issueFactsMarkup(item, { today = "" } = {}) {
  return recordLayout.factsMarkup([
    ["Card", cardFact(item, today)],
    ["Links", linksFact(item)],
    ["Note", item.planningNote || ""],
  ], { attributes: "data-issue-facts" });
}

function sponsorNameMarkup(slot) {
  const path = slot.organizationId ? sponsorRecordPath("company", slot.organizationId) : "";
  return path && canOfferPath(path) ? `<a href="${esc(path)}">${esc(slot.sponsor)}</a>` : esc(slot.sponsor);
}

/**
 * One row per sponsor slot: who holds it, the sponsor's document, and the
 * controls that book, change or free it (wired by attachSlotControls). A sent
 * or cancelled issue's slots are read-only.
 */
export function issueSlotsMarkup(item) {
  const positions = SLOT_POSITIONS[item.kind] || [];
  const label = esc(item.label || "this issue");
  const id = esc(item.id);
  const rows = positions.map((position) => {
    const slot = item.slots?.[position] || {};
    const name = slotName(item, position);
    const lower = esc(name.toLowerCase());
    const doc = slot.documentUrl
      ? `<a class="newsletter-issue-slot__doc" href="${esc(slot.documentUrl)}" ${external}>Sponsor document</a>`
      : "";
    const button = (text, attributes, aria) =>
      `<button type="button" class="dk-button dk-button--secondary dk-button--sm" ${attributes} data-issue-id="${id}" aria-label="${aria}">${text}</button>`;
    let actions = "";
    if (!closed(item)) {
      actions = slot.sponsor
        ? button("Change", `data-slot-book="${position}"`, `Change the ${lower} sponsor of ${label} (${esc(slot.sponsor)})`)
          + button("Remove", `data-slot-release="${position}"`, `Remove ${esc(slot.sponsor)} from the ${lower} slot of ${label}`)
        : button("Book a sponsor", `data-slot-book="${position}"`, `Book a sponsor for the ${lower} slot of ${label}`);
    }
    return `
      <li class="newsletter-issue-slot" data-slot-position="${position}">
        <span class="newsletter-issue-slot__name">${esc(item.kind === "standalone" ? "Slot" : name)}</span>
        <span class="newsletter-issue-slot__who">${slot.sponsor
          ? `<span class="newsletter-issue-slot__sponsor">${sponsorNameMarkup(slot)}</span>${doc}`
          : '<span class="newsletter-issue-slot__open">Open</span>'}</span>
        ${actions ? `<span class="newsletter-issue-slot__actions">${actions}</span>` : ""}
      </li>`;
  }).join("");
  return `<ul class="newsletter-issue-slots" data-issue-sponsors>${rows}</ul>`;
}

function emailStats(stats) {
  if (!stats || typeof stats !== "object") return [];
  const rate = (value) => (value !== undefined ? ` (${value}%)` : "");
  const clicks = [];
  if (stats.uniqueClicks !== undefined) clicks.push(`${count(stats.uniqueClicks)} unique`);
  if (stats.clickRate !== undefined) clicks.push(`${stats.clickRate}% of recipients`);
  return [
    ["Sent", stats.sent !== undefined ? count(stats.sent) : ""],
    ["Delivered", stats.delivered !== undefined ? count(stats.delivered) : ""],
    ["Opens", stats.opens !== undefined ? `${count(stats.opens)}${rate(stats.openRate)}` : ""],
    ["Clicks", stats.clicks !== undefined ? `${count(stats.clicks)}${clicks.length ? ` (${clicks.join(", ")})` : ""}` : ""],
  ];
}

function channelLine(name, url, numbers, rate) {
  const parts = numbers.filter(([value]) => value !== undefined).map(([value, word]) => `${count(value)} ${word}`);
  if (!parts.length && !url) return "";
  const label = url ? `<a href="${esc(url)}" ${external}>${esc(name)}</a>` : esc(name);
  const ctr = rate !== undefined ? ` (${esc(rate)}% click rate)` : "";
  return `<span class="newsletter-issue-channel">${label}${parts.length ? `: ${esc(parts.join(", "))}${ctr}` : ""}</span>`;
}

function slotStats(slot) {
  const stats = slot?.stats;
  if (!stats || typeof stats !== "object") return "";
  const linkedin = [[stats.linkedinImpressions, "views"], [stats.linkedinClicks, "clicks"], [stats.linkedinReactions, "reactions"]];
  const x = [[stats.xImpressions, "views"], [stats.xClicks, "clicks"], [stats.xReactions, "reactions"]];
  return [
    channelLine("Newsletter", "", [[stats.clicks, "clicks"], [stats.uniqueClicks, "unique"]], stats.clickRate),
    channelLine("LinkedIn post", stats.linkedinPostUrl, linkedin, stats.linkedinCtr),
    channelLine("X post", stats.xPostUrl, x, stats.xCtr),
  ].join("");
}

/** How the issue did: the email's own numbers, then each sponsor's placement. Empty without stats. */
export function issuePerformanceMarkup(item) {
  const rows = emailStats(item.stats);
  for (const position of SLOT_POSITIONS[item.kind] || []) {
    const slot = item.slots?.[position];
    const lines = slotStats(slot);
    if (lines) rows.push([slot.sponsor || slotName(item, position), { html: lines }]);
  }
  return recordLayout.factsMarkup(rows, { attributes: "data-issue-stats" });
}

/** The whole page for a loaded issue. The email editor mounts into [data-issue-email]. */
export function issueRecordMarkup(item, draftState = {}, { today = "" } = {}) {
  const performance = issuePerformanceMarkup(item);
  const sponsorTitle = item.kind === "standalone" ? "Sponsor" : "Sponsors";
  const main = [
    issueFactsMarkup(item, { today }),
    recordLayout.sectionMarkup({ title: sponsorTitle, attributes: "data-issue-slots", bodyHtml: issueSlotsMarkup(item) }),
    performance ? recordLayout.sectionMarkup({ title: "Performance", bodyHtml: performance }) : "",
    recordLayout.sectionMarkup({ title: "Email", attributes: "data-issue-email-section", bodyHtml: "<div data-issue-email></div>" }),
    '<div class="dk-disclosures" data-issue-disclosures hidden></div>',
  ].join("");
  return recordLayout.markup({
    attributes: "data-issue-details",
    headHtml: issueHeadMarkup(item, { today }),
    nextHtml: `<div class="newsletter-issue-next" data-issue-next>${issueNextMarkup(item, draftState)}</div>`
      + '<p class="dk-field-error newsletter-issue-error" role="alert" data-issue-error hidden></p>',
    mainHtml: main,
  });
}

const plainHeadMarkup = (title) => recordLayout.headMarkup({
  back: { label: "Newsletter", href: "/newsletter" },
  title,
  titleAttributes: 'id="newsletter-issue-title"',
});

/** The record's shape while it loads: the way back, a title that says what is loading, a few lines. */
export function issueLoadingMarkup() {
  return `<article class="dk-record" data-issue-loading>
    ${plainHeadMarkup("Loading newsletter issue…")}
    <div class="newsletter-issue-skeleton" role="status" aria-label="Loading newsletter issue">
      <span class="dk-skeleton"></span><span class="dk-skeleton"></span><span class="dk-skeleton"></span>
    </div>
  </article>`;
}

/** Not found or failed: which record, why, and the way back or Retry, in the record's place. */
export function issueUnavailableMarkup({ notFound = false, message = "" } = {}) {
  const title = notFound ? "Newsletter issue not found" : "Newsletter issue unavailable";
  const detail = notFound
    ? "No issue has this address. It may have been removed, or the link is incomplete."
    : message || "The issue could not be read.";
  return `<article class="dk-record" ${notFound ? "data-issue-notfound" : "data-issue-failed"}>
    ${plainHeadMarkup(title)}
    <p class="newsletter-issue-unavailable" role="alert">${esc(detail)}</p>
    ${notFound ? "" : '<div><button type="button" class="dk-button dk-button--secondary" data-issue-retry>Retry</button></div>'}
  </article>`;
}

/** What the closed History row says: when the email last changed. */
export function historySummary(draft) {
  const latest = (draft.blocks || []).map((block) => block.updatedAt).filter(Boolean).sort().at(-1);
  return latest ? `Last change ${formatWhen(latest)}` : "";
}

/** The technical facts of the draft, for whoever checks what exactly was approved and sent. */
export function technicalRows(draft) {
  const approval = draft.approval || {};
  const delivery = draft.delivery;
  const relayDetail = delivery?.relayStatus && delivery.relayStatus !== delivery.state ? delivery.relayStatus : "";
  return [
    ["Approved", approval.approvedAt
      ? [approval.approvedByName || approval.approvedBy, formatWhen(approval.approvedAt), `version ${approval.draftVersion}`].filter(Boolean).join(" · ")
      : ""],
    ["Relay", delivery
      ? [plannerLabel(delivery.state), formatWhen(delivery.scheduledAt), relayDetail].filter(Boolean).join(" · ")
      : ""],
    ["Relay campaign", delivery?.campaignKey || "", true],
    ["Payload fingerprint", draft.payloadHash || "", true],
  ];
}

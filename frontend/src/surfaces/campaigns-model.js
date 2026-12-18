// Campaigns model: pure helpers that turn a campaign from
// GET /api/promotion/campaigns (an occasion with its units, `playbook` and
// `coverage`) into what the overview row and the detail page show. No DOM.
import { deliveryLine, platformDelivery, scheduleModeInfo } from "./promotion-queue.js";

export { deliveryLine, platformDelivery };

/** A plan must start this many days before the event (PLAN_LEAD_DAYS in the backend). */
export const PLAN_LEAD_DAYS = 10;
/** The track's scale: days relative to the event. */
export const TRACK_MIN = -21;
export const TRACK_MAX = 3;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const toDate = (iso) => new Date(`${iso}T12:00:00Z`);

export const diffDays = (a, b) => Math.round((toDate(a) - toDate(b)) / 864e5);
export const monthDay = (iso) => `${MONTHS[toDate(iso).getUTCMonth()]} ${toDate(iso).getUTCDate()}`;
/** "Wed 9 Dec", with the year when it is not this one. */
export function fullDay(iso, today = "") {
  const day = `${WEEKDAYS[toDate(iso).getUTCDay()]} ${toDate(iso).getUTCDate()} ${MONTHS[toDate(iso).getUTCMonth()]}`;
  return !today || iso.slice(0, 4) === today.slice(0, 4) ? day : `${day} ${iso.slice(0, 4)}`;
}
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "Today", "Tomorrow", "in 6 days", "3 days ago". */
export function relativeDay(iso, today) {
  const n = diffDays(iso, today);
  if (n === 0) return "Today";
  if (n === 1) return "Tomorrow";
  if (n === -1) return "Yesterday";
  return n > 0 ? `in ${n} days` : `${-n} days ago`;
}

const KIND_LABELS = {
  webinar: "Webinar", "aishl-workshop": "Workshop", "podcast-recording": "Podcast", launch: "Launch",
  newsletter: "Newsletter", "newsletter-standalone": "Newsletter", "maven-ll": "Lightning lesson",
  "maven-cohort": "Cohort", course: "Course", "course-deadline": "Deadline", "course-module-start": "Module",
};
export const kindLabel = (campaign) => KIND_LABELS[campaign?.kind] || campaign?.kindLabel || "Other";

/** The campaign's display name, without the id suffix some Card titles carry. */
export function campaignName(campaign) {
  return String(campaign?.title || campaign?.key || "").replace(/ · [0-9a-f]{8}.*$/, "").replace(/\s+/g, " ").trim();
}

// ── Unit status ───────────────────────────────────────────────────────────
// blockedBy is overloaded: on an approved unit "Orin" only means Orin sends it by hand.
const orinOnly = (unit) => /^(no text yet\. )?Orin\b/.test(unit.blockedBy || "");
const hasText = (unit) => Boolean(String(unit.body || "").trim());

/** The one status a post shows: what it waits on, not only its stored status. */
export function unitBucket(unit) {
  if (unit.status === "rejected") return "rejected";
  if (unit.status === "published") return "published";
  if (unit.status === "scheduled") return "scheduled";
  if (unit.status === "changes-requested") return "mira";
  if (unit.status === "draft" && !hasText(unit)) return "mira";
  if (unit.blockedBy && !(unit.status === "approved" && orinOnly(unit))) return "blocked";
  if (unit.status === "approved") return "approved";
  return unit.changeRequest?.revisedAt ? "revised" : "review";
}

const BUCKET_LABEL = {
  review: "Needs review", revised: "Revised", approved: "Approved", scheduled: "Scheduled",
  published: "Published", rejected: "Rejected",
};
const BUCKET_TONE = { review: "warning", revised: "warning", blocked: "danger", approved: "info", scheduled: "success", published: "success", rejected: "", mira: "" };
const BUCKET_DOT = { review: "warning", revised: "warning", blocked: "danger", mira: "neutral", approved: "info", scheduled: "success", published: "success", rejected: "neutral" };

function blockedLabel(unit) {
  const text = unit.blockedBy || "";
  if (/reject or delete/i.test(text)) return "Dropped";
  if (/on hold/i.test(text)) return "On hold";
  if (/orin/i.test(text)) return "Waiting on Orin";
  return "Blocked";
}

/** {label, tone, dot} for a post's status badge and track dot. */
export function unitStatus(unit) {
  const bucket = unitBucket(unit);
  let label = BUCKET_LABEL[bucket];
  if (bucket === "blocked") label = blockedLabel(unit);
  if (bucket === "mira") label = unit.status === "changes-requested" ? "With Mira" : "No text yet";
  const status = { bucket, label, tone: BUCKET_TONE[bucket], dot: BUCKET_DOT[bucket] };
  // Approved, but the scheduling queue leaves it out (`queueHold`, set by the plan): say why.
  if (bucket === "approved" && unit.queueHold) {
    Object.assign(status, { label: "Unverified approval", tone: "warning", dot: "warning", title: unit.queueHold });
  }
  // The lifecycle (bucket, stored status) is kept; the badge says how much went out.
  const delivery = platformDelivery(unit);
  if (delivery && (bucket === "published" || bucket === "scheduled" || unit.status === "draft" || unit.status === "approved")) {
    return { ...status, lifecycle: label, blocker: unit.blockedBy || "", label: `Partial ${delivery.live}/${delivery.total}`, tone: "warning", dot: "warning", delivery };
  }
  return status;
}

const NEEDS_REVIEW = new Set(["review", "revised"]);
const SENT_OR_CLEARED = new Set(["published", "scheduled", "approved", "rejected"]);
const unsent = (unit) => !SENT_OR_CLEARED.has(unitBucket(unit));

export const unitTime = (unit) => `${unit.plannedDate || ""}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`;

/** The campaign's live posts (rejected left out), in date order. */
export function campaignUnits(campaign) {
  return (campaign?.units || [])
    .filter((unit) => unit.status !== "rejected" && unit.plannedDate)
    .sort((a, b) => (a.plannedDate + (a.plannedTime || "00:00")).localeCompare(b.plannedDate + (b.plannedTime || "00:00")));
}

// ── Channels ──────────────────────────────────────────────────────────────
const CHANNEL_MARKS = {
  "alexey-social": ["X", "in"], "dtc-social": ["X", "in"], "alexey-x": ["X"], "dtc-x": ["X"],
  "alexey-linkedin": ["in"], "dtc-linkedin": ["in"], "dtc-slack": ["#"], telegram: ["TG"],
  "dtc-newsletter": ["@"], "maven-broadcast": ["@"], "aishl-newsletter": ["@"], email: ["@"],
  "alexey-substack": ["S"], "youtube-community": ["YT"],
  "alexey-shorts": ["▶"],
  "dtc-shorts": ["▶"],
};
const CHANNEL_LABELS = {
  "alexey-social": "Alexey X + LinkedIn", "dtc-social": "DTC X + LinkedIn", "alexey-x": "Alexey X",
  "dtc-x": "DTC X", "alexey-linkedin": "Alexey LinkedIn", "dtc-linkedin": "DTC LinkedIn",
  "alexey-substack": "Substack",
  "dtc-newsletter": "Newsletter", "maven-broadcast": "Maven broadcast", "aishl-newsletter": "AISHL newsletter",
  email: "Email", "dtc-slack": "Slack", "youtube-community": "YouTube", telegram: "Telegram", "alexey-shorts": "Short video", "dtc-shorts": "DTC short video", other: "Other",
};
export const channelMarks = (channel) => CHANNEL_MARKS[channel] || ["•"];
export const channelLabel = (channel) => CHANNEL_LABELS[channel] || channel || "Other";

/** Concise schedule authority label for campaign detail rows ("Typefully", "External · Maven", "Auto", "Manual"). */
export function scheduleAuthorityLabel(unit) {
  const info = scheduleModeInfo(unit);
  return info.mode === "dataops-auto" ? info.shortLabel : info.label;
}

const COVERAGE_GROUP = {
  "alexey-x": "X", "dtc-x": "X", "alexey-linkedin": "LinkedIn", "dtc-linkedin": "LinkedIn",
  "dtc-newsletter": "newsletter", "maven-broadcast": "newsletter", "aishl-newsletter": "newsletter", email: "newsletter",
};

const STAGES = { announcement: "Announcement", education: "Education post", reminder: "Reminder", recap: "Recap" };
/** A playbook step's stage as words: "announcement" -> "Announcement", a label passes through. */
export function stageLabel(step) {
  const raw = String(step?.stage || step?.key || "");
  return STAGES[raw] || STAGES[raw.split("-")[0]] || raw;
}

/** The first line of a post's text, past the LinkedIn/X section headings Mira writes. */
export function firstLine(unit) {
  const lines = String(unit.body || "").split("\n").map((line) => line.replace(/^#+\s+/, "").trim());
  const line = lines.find((text) => text && !/^(LinkedIn|X)(\s.{0,40})?$/.test(text) && !/^\d+\/\d+$/.test(text));
  return line || unit.title || "";
}

// ── Assessment ────────────────────────────────────────────────────────────
/**
 * What the row and the detail say about a campaign: the issues that need
 * someone now, a quiet state line otherwise, and the playbook coverage.
 */
export function assessCampaign(campaign, today) {
  const units = campaignUnits(campaign);
  const date = campaign.date || today;
  const daysTo = diffDays(date, today);
  const required = campaign.promotion !== "not-needed";
  const counts = {};
  for (const unit of units) {
    const bucket = unitBucket(unit);
    counts[bucket] = (counts[bucket] || 0) + 1;
  }
  const first = units[0]?.plannedDate || null;
  const lead = first ? diffDays(date, first) : null;
  const late = required && daysTo >= 0 && (lead === null || lead < PLAN_LEAD_DAYS);

  const soon = (unit, days) => unit.plannedDate >= today && diffDays(unit.plannedDate, today) <= days;
  const overdue = units.filter((unit) => unit.plannedDate < today && unsent(unit));
  const draftsSoon = units.filter((unit) => soon(unit, 2) && ["review", "revised", "mira"].includes(unitBucket(unit)));
  const blockedSoon = units.filter((unit) => soon(unit, 3) && unitBucket(unit) === "blocked");
  const issues = [];
  if (daysTo >= 0) {
    if (required && !units.length && daysTo < 14) issues.push("No posts yet");
    if (overdue.length) issues.push(`${plural(overdue.length, "post")} past ${overdue.length === 1 ? "its" : "their"} date, not sent`);
    if (draftsSoon.length) issues.push(`${plural(draftsSoon.length, "draft")} to review, first goes out ${relativeDay(draftsSoon[0].plannedDate, today).toLowerCase()}`);
    if (blockedSoon.length) issues.push(`${blockedSoon.length} blocked, going out ${relativeDay(blockedSoon[0].plannedDate, today).toLowerCase()}`);
  }

  const toReview = units.filter((unit) => NEEDS_REVIEW.has(unitBucket(unit))).length;
  let leadHint = "";
  if (required && daysTo >= 0 && late && units.length) {
    leadHint = lead > 0
      ? `Starts ${plural(lead, "day")} before, plan is ${PLAN_LEAD_DAYS}+`
      : `Starts ${lead === 0 ? "on the day" : "after the event"}, plan is ${PLAN_LEAD_DAYS}+`;
  }
  let quiet;
  if (!required) quiet = "No promotion needed";
  else if (!units.length) quiet = "No posts yet";
  else if (daysTo < 0) quiet = units.every((unit) => !unsent(unit)) ? "Done" : `${plural(units.filter(unsent).length, "post")} never went out`;
  else if (toReview) quiet = `${plural(toReview, "draft")} to review`;
  else if (leadHint) quiet = leadHint;
  else quiet = "On plan";

  const coverage = campaign.coverage || null;
  const dueInDays = coverage?.next && typeof coverage.dueInDays === "number" ? coverage.dueInDays : null;
  return { campaign, units, daysTo, counts, first, lead, late, issues, quiet, leadHint, toReview, coverage, dueInDays };
}

/** Red when the next post is due within 2 days, amber within a week. */
export const dueTone = (days) => (days <= 2 ? "danger" : days <= 7 ? "warning" : "neutral");
export const dueText = (days) => (days <= 0 ? "today" : days === 1 ? "tomorrow" : `in ${days} days`);

/** "Start today: Education post, Alexey X + LinkedIn". */
export function nextLine(row) {
  const next = row.coverage?.next;
  if (!next || row.dueInDays === null || row.daysTo < 0) return null;
  return { tone: dueTone(row.dueInDays), text: `Start ${dueText(row.dueInDays)}: ${stageLabel(next)}, ${channelLabel(next.channel)}` };
}

/** "6 posts · 1 to review · 3 blocked". */
export function countsLine(row) {
  const parts = [plural(row.units.length, "post")];
  if (row.toReview) parts.push(`${row.toReview} to review`);
  if (row.counts.blocked) parts.push(`${row.counts.blocked} blocked`);
  return parts.join(" · ");
}

/** "LinkedIn + X, Slack, newsletter": where the campaign's posts go. */
export function channelsLine(row) {
  const groups = new Set();
  for (const unit of row.units) {
    const marks = channelMarks(unit.channel);
    if (marks.includes("in") || marks.includes("X")) {
      if (marks.includes("in")) groups.add("LinkedIn");
      if (marks.includes("X")) groups.add("X");
    } else groups.add(COVERAGE_GROUP[unit.channel] || channelLabel(unit.channel));
  }
  const social = ["LinkedIn", "X"].filter((name) => groups.has(name)).join(" + ");
  return [social, ...[...groups].filter((name) => name !== "LinkedIn" && name !== "X")].filter(Boolean).join(", ");
}

/** "Dec 4 to Dec 10, 7 days": from the first post to the last. */
export function runLine(row) {
  if (!row.units.length) return "";
  const first = row.units[0].plannedDate;
  const last = row.units[row.units.length - 1].plannedDate;
  return first === last ? monthDay(first) : `${monthDay(first)} to ${monthDay(last)}, ${plural(diffDays(last, first) + 1, "day")}`;
}

/** The campaign's one state: what the badge in its head says. */
export function campaignState(row) {
  if (row.campaign.promotion === "not-needed") return { label: "No promotion", tone: "" };
  if (row.daysTo < 0) return row.quiet === "Done" ? { label: "Done", tone: "success" } : { label: "Ended", tone: "" };
  if (row.issues.length) return { label: "Needs attention", tone: "danger" };
  if (!row.units.length) return { label: "Not started", tone: "" };
  if (row.toReview) return { label: "Needs attention", tone: "warning" };
  if (row.leadHint) return { label: "Late start", tone: "warning" };
  return { label: "On plan", tone: "success" };
}

/**
 * The campaign's next step, said once: drafts to review first, then the next
 * playbook post nobody has started, then whatever else needs someone. `action`
 * is "review" (open the review desk) or "add" (add the post, `step` prefilled).
 */
export function campaignNext(row) {
  const { campaign } = row;
  const rest = (skip) => row.issues.filter((issue) => issue !== skip).join(" · ");
  if (campaign.promotion === "not-needed") {
    return { idle: true, text: "No promotion is planned for this one.", meta: campaign.notNeededReason || "" };
  }
  if (row.toReview) {
    const urgent = row.issues.find((issue) => / to review, /.test(issue));
    return {
      text: urgent || `${plural(row.toReview, "draft")} to review`,
      meta: rest(urgent),
      action: "review",
      label: `Review ${plural(row.toReview, "post")}`,
    };
  }
  if (row.daysTo < 0) {
    return { idle: true, text: row.quiet === "Done" ? "The campaign is over and every post went out." : `The campaign is over: ${row.quiet.toLowerCase()}.`, meta: "" };
  }
  const next = row.dueInDays === null ? null : row.coverage.next;
  if (next) {
    return {
      text: `${stageLabel(next)} for ${channelLabel(next.channel)}`,
      meta: [`Due ${dueText(row.dueInDays)}`, rest()].filter(Boolean).join(" · "),
      action: "add",
      step: next,
    };
  }
  if (!row.units.length) return { text: "Add the first post", meta: "Or ask Mira to draft the promotion.", action: "add", step: null };
  if (row.issues.length) return { text: row.issues[0], meta: rest(row.issues[0]) };
  return { idle: true, text: "Nothing is due right now.", meta: "" };
}

/** Track geometry: a position in percent along the 3-weeks-before -> event axis. */
export function trackPercent(offsetDays) {
  const clamped = Math.max(TRACK_MIN, Math.min(TRACK_MAX, offsetDays));
  return ((clamped - TRACK_MIN) / (TRACK_MAX - TRACK_MIN)) * 100;
}

/** Posts grouped by day offset from the event, plus how many fall before the axis. */
export function trackSlots(row) {
  const slots = new Map();
  let early = 0;
  const date = row.campaign.date;
  if (!date) return { slots: [], early: 0 };
  for (const unit of row.units) {
    const offset = diffDays(unit.plannedDate, date);
    if (offset < TRACK_MIN) {
      early += 1;
      continue;
    }
    const key = Math.min(offset, TRACK_MAX);
    slots.set(key, [...(slots.get(key) || []), unit]);
  }
  return { slots: [...slots.entries()].map(([offset, units]) => ({ offset, units })), early };
}

/** The playbook checklist, in date order. */
export function planSteps(campaign) {
  return (campaign.coverage?.steps || [])
    .slice()
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || channelLabel(a.channel).localeCompare(channelLabel(b.channel)));
}

/** The linked Cards. The model links one Card per campaign today (`cardId`). */
export function campaignCards(campaign) {
  return campaign.href && campaign.cardId ? [{ id: campaign.cardId, title: campaignName(campaign), href: campaign.href }] : [];
}

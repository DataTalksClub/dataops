// Sales campaigns model (sales-campaigns.js renders it). Pure functions of the
// /api/sales-campaigns payloads. Contract (campaigns backend, intake 136e5797):
//   GET    /api/sales-campaigns?kind&status&tag&q&limit&cursor
//            -> { items: [detail], nextCursor, complete, total }
//   POST   /api/sales-campaigns { ...fields }               -> 201 detail
//   GET    /api/sales-campaigns/<id>                        -> detail
//   PATCH  /api/sales-campaigns/<id> { version, ...fields } -> detail; 409 version_conflict
//   POST   /api/sales-campaigns/<id>/advance    { version } evergreen only: next round
//   POST   /api/sales-campaigns/<id>/reschedule { version, date }
//   detail = { campaign, timeline, pipeline: [{ key, label, date }], relevantDate,
//              outbox, outboxUrl }
//   campaign = { id, kind: "dated"|"evergreen", title, description?, status:
//                "active"|"paused"|"closed", tags, milestoneDate?, leadTimeMonths?,
//                outreachStartDate?, cadenceDays?, nextActionDate, nextAction?,
//                organizationId?, contactIds?, dealId?, emailDraftIds?, version,
//                createdAt, updatedAt, createdBy, updatedBy }
// A dated campaign counts back from its milestone (outreach starts leadTimeMonths
// before); an evergreen one repeats every cadenceDays from nextActionDate.

export const SALES_CAMPAIGNS_PATH = "/sales-campaigns";
export const DEFAULT_LEAD_TIME_MONTHS = 5;
export const MAX_LEAD_TIME_MONTHS = 12;
export const MAX_CADENCE_DAYS = 365;
export const SOON_DAYS = 7;

export const STATUS_FILTERS = Object.freeze([
  ["active", "Active"],
  ["paused", "Paused"],
  ["closed", "Closed"],
  ["all", "All"],
]);
export const KIND_FILTERS = Object.freeze([
  ["", "Dated and evergreen"],
  ["dated", "Dated"],
  ["evergreen", "Evergreen"],
]);
export const STATUS_LABEL = Object.freeze({ active: "Active", paused: "Paused", closed: "Closed" });
export const KIND_LABEL = Object.freeze({ dated: "Dated", evergreen: "Evergreen" });

const str = (value) => (typeof value === "string" ? value : value == null ? "" : String(value));
const list = (value) => (Array.isArray(value) ? value : []);
const DATE = /^\d{4}-\d{2}-\d{2}$/;
// A calendar date, not just the shape of one: JavaScript would happily read 30 February as 2 March.
export function isDate(value) {
  if (!DATE.test(String(value || ""))) return false;
  const [year, month, day] = String(value).split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function normalizeCampaign(raw) {
  return {
    id: str(raw?.id),
    kind: raw?.kind === "evergreen" ? "evergreen" : "dated",
    title: str(raw?.title) || "Untitled campaign",
    description: str(raw?.description),
    status: ["paused", "closed"].includes(raw?.status) ? raw.status : "active",
    tags: list(raw?.tags).map(str).filter(Boolean),
    milestoneDate: str(raw?.milestoneDate),
    leadTimeMonths: Number.isFinite(raw?.leadTimeMonths) ? raw.leadTimeMonths : DEFAULT_LEAD_TIME_MONTHS,
    outreachStartDate: str(raw?.outreachStartDate),
    cadenceDays: Number(raw?.cadenceDays) || 0,
    nextActionDate: str(raw?.nextActionDate),
    nextAction: str(raw?.nextAction),
    organizationId: str(raw?.organizationId),
    contactIds: list(raw?.contactIds).map(str).filter(Boolean),
    dealId: str(raw?.dealId),
    emailDraftIds: list(raw?.emailDraftIds).map(str).filter(Boolean),
    lastAdvancedAt: str(raw?.lastAdvancedAt),
    version: Number(raw?.version) || 1,
    createdAt: str(raw?.createdAt),
    updatedAt: str(raw?.updatedAt),
  };
}

export function normalizeDetail(raw) {
  const entry = (e) => ({ key: str(e?.key), label: str(e?.label), date: str(e?.date) });
  return {
    campaign: normalizeCampaign(raw?.campaign),
    timeline: list(raw?.timeline).map(entry).filter((e) => e.date),
    pipeline: list(raw?.pipeline).map(entry).filter((e) => e.date),
    relevantDate: str(raw?.relevantDate),
    outbox: list(raw?.outbox),
    outboxUrl: str(raw?.outboxUrl),
  };
}

// ── Days ─────────────────────────────────────────────────────────────────
const DAY = 86400000;
export const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
export const dayDiff = (a, b) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / DAY);
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

/** "5 Dec", with the weekday and the year when it is not this one. */
export function monthDay(iso, today = "", { weekday = false } = {}) {
  if (!isDate(iso)) return "No date";
  const date = new Date(`${iso}T12:00:00Z`);
  const day = `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
  const plain = `${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
  return `${weekday ? day : plain}${iso.slice(0, 4) === today.slice(0, 4) ? "" : ` ${iso.slice(0, 4)}`}`;
}

/** "today", "tomorrow", "in 3 days", then whole weeks, then whole months. */
export function relativeDay(iso, today) {
  if (!isDate(iso) || !isDate(today)) return "";
  const days = dayDiff(iso, today);
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  const n = Math.abs(days);
  const span = (count, unit) => `${count} ${unit}${count === 1 ? "" : "s"}`;
  // A whole number of weeks reads as weeks; past a fortnight loose days round to them, past two months to months.
  const unit = n < 14 && n % 7 !== 0 ? span(n, "day") : n < 60 ? span(Math.round(n / 7), "week") : span(Math.round(n / 30), "month");
  return days > 0 ? `in ${unit}` : `${unit} ago`;
}

export function cadenceText(days) {
  if (!days) return "No cadence set";
  if (days === 1) return "Daily";
  if (days % 30 === 0) return days === 30 ? "Monthly" : `Every ${days / 30} months`;
  if (days % 7 === 0) return days === 7 ? "Weekly" : `Every ${days / 7} weeks`;
  return `Every ${days} days`;
}

export function leadText(months) {
  if (!months) return "outreach starts on the milestone";
  return `outreach starts ${months === 1 ? "a month" : `${months} months`} before`;
}

// ── Pipeline ─────────────────────────────────────────────────────────────
/**
 * The pipeline as actions. The campaign's next action date is the pointer:
 * the entry on it is "next" (overdue once its day has passed on an active
 * campaign), the ones before it are done, the ones after are still ahead.
 */
export function pipelineRows(detail, today) {
  const { campaign, pipeline } = detail;
  const pointer = campaign.nextActionDate;
  return pipeline.map((entry, index) => {
    const step = entry.date === pointer ? "next" : pointer && entry.date < pointer ? "done" : "later";
    return {
      ...entry,
      index,
      step,
      late: step === "next" && campaign.status === "active" && isDate(today) && entry.date < today,
      // Every step but the milestone itself is an email going out.
      email: entry.key !== "milestone",
    };
  });
}

const toneFor = (date, today) => {
  const days = dayDiff(date, today);
  return days < 0 ? "danger" : days <= SOON_DAYS ? "warning" : "neutral";
};

/**
 * What the list row says is next: the step on the pointer. A pointer between
 * steps (one moved by hand) names the date itself.
 */
export function nextLine(detail, today) {
  const { campaign: c } = detail;
  if (c.status === "closed") return { tone: "", text: "Closed" };
  const rows = pipelineRows(detail, today);
  const row = rows.find((r) => r.step === "next");
  const date = row?.date || c.nextActionDate || rows.find((r) => r.step === "later")?.date;
  if (!date) return { tone: "", text: "Nothing planned" };
  const what = !row ? "Next step" : c.kind === "evergreen" && c.nextAction ? c.nextAction : row.label;
  if (c.status === "paused") return { tone: "", text: `Paused · ${what} ${monthDay(date, today)}` };
  if (row?.late) return { tone: "danger", text: `${what} overdue · ${relativeDay(date, today)}` };
  return { tone: toneFor(date, today), text: `${what} · ${monthDay(date, today, { weekday: true })}, ${relativeDay(date, today)}` };
}

export const doneCount = (rows) => rows.filter((row) => row.step === "done").length;

const STATUS_TONE = { active: "success", paused: "warning", closed: "" };

/** The head's badges: the lifecycle state, and Overdue as the one exception. */
export function campaignBadges(detail, today) {
  const { campaign: c } = detail;
  const late = c.status === "active" && isDate(c.nextActionDate) && isDate(today) && c.nextActionDate < today;
  return [{ label: STATUS_LABEL[c.status], tone: STATUS_TONE[c.status] }, ...(late ? [{ label: "Overdue", tone: "danger" }] : [])];
}

/**
 * The campaign's next step, said once. `action` names the one control that
 * goes with it: "advance" (an evergreen round is done), "step-done" (a dated
 * step is done; `to` is the date of the step after it), "resume" or "reopen".
 */
export function nextStep(detail, today) {
  const { campaign: c } = detail;
  if (c.status === "closed") return { idle: true, text: "Closed. Nothing more is due.", meta: "", action: "reopen" };
  if (c.status === "paused") return { idle: true, text: "Paused. Nothing is due until it resumes.", meta: "", action: "resume" };
  const rows = pipelineRows(detail, today);
  const row = rows.find((r) => r.step === "next");
  const date = row?.date || c.nextActionDate || rows.find((r) => r.step === "later")?.date;
  if (!date) return { idle: true, text: "Nothing planned", meta: "", action: null };
  // An evergreen round is named by what the campaign says happens on it.
  const text = c.kind === "evergreen" ? c.nextAction || row?.label || "Next round" : row?.label || c.nextAction || "Next step";
  const note = c.nextAction && c.nextAction !== text ? c.nextAction : "";
  const due = `Due ${monthDay(date, today, { weekday: true })}, ${relativeDay(date, today)}`;
  // Done with an evergreen round, the campaign moves on a cadence; done with a dated step, onto the step after it.
  const after = row ? rows[row.index + 1] : null;
  const action = c.kind === "evergreen" ? "advance" : after ? "step-done" : null;
  return { idle: false, text, meta: [due, note].filter(Boolean).join(" · "), action, ...(action === "step-done" ? { to: after.date } : {}) };
}

/** Where a campaign leads in the CRM: its company, its deal, its contacts. */
export function crmLinks(campaign) {
  const enc = encodeURIComponent;
  return [
    campaign.organizationId ? { label: "Company in CRM", href: `/sponsors/companies/${enc(campaign.organizationId)}` } : null,
    campaign.dealId ? { label: "Deal in CRM", href: `/sponsors/deals/${enc(campaign.dealId)}` } : null,
    // Several contacts are told apart by number: the campaign holds their ids, not their names.
    ...campaign.contactIds.map((id, index, all) => ({
      label: all.length > 1 ? `Contact ${index + 1} in CRM` : "Contact in CRM",
      href: `/sponsors/people/${enc(id)}`,
    })),
  ].filter(Boolean);
}

export const campaignPath = (id) => `${SALES_CAMPAIGNS_PATH}/${encodeURIComponent(id)}`;
export const campaignDraftsPath = (id) => `/email-queue?campaign=${encodeURIComponent(id)}`;

/**
 * The email drafts of a campaign: the queue emails that name it, plus the
 * ones it lists by id. An id the queue did not bring still shows, as a link,
 * rather than vanishing.
 */
export function campaignDrafts(campaign, queueItems = []) {
  const linked = new Set(campaign.emailDraftIds);
  const mine = queueItems.filter((item) => item.campaignId === campaign.id || linked.has(item.id));
  const found = new Set(mine.map((item) => item.id));
  return [...mine, ...campaign.emailDraftIds.filter((id) => !found.has(id)).map((id) => ({ id, missing: true }))];
}

// ── List filters ─────────────────────────────────────────────────────────
export function filterCampaigns(details, { status = "active", kind = "", query = "" } = {}) {
  const q = query.trim().toLowerCase();
  return details.filter(({ campaign }) => {
    if (status !== "all" && campaign.status !== status) return false;
    if (kind && campaign.kind !== kind) return false;
    if (q && !`${campaign.title} ${campaign.nextAction} ${campaign.description}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

export const statusCounts = (details) => {
  const counts = { all: details.length };
  for (const [key] of STATUS_FILTERS) if (key !== "all") counts[key] = details.filter((d) => d.campaign.status === key).length;
  return counts;
};

// ── New and Edit ─────────────────────────────────────────────────────────
/** The form's values, from a campaign (Edit) or blank (New). */
export function formOf(campaign) {
  return {
    title: campaign?.title || "",
    kind: campaign?.kind || "dated",
    milestoneDate: campaign?.milestoneDate || "",
    leadTimeMonths: campaign ? String(campaign.leadTimeMonths) : String(DEFAULT_LEAD_TIME_MONTHS),
    cadenceDays: campaign ? String(campaign.cadenceDays || "") : "",
    nextActionDate: campaign?.nextActionDate || "",
    nextAction: campaign?.nextAction || "",
    status: campaign?.status || "active",
    description: campaign?.description || "",
    tags: campaign ? campaign.tags.join(", ") : "",
    organizationId: campaign?.organizationId || "",
  };
}

/** The first problem with the form, or "". */
export function validateCampaign(form) {
  if (!form.title.trim()) return "Give the campaign a title.";
  if (form.kind === "dated") {
    if (!isDate(form.milestoneDate)) return "A dated campaign needs the date it counts back from.";
    const lead = Number(form.leadTimeMonths);
    if (!Number.isInteger(lead) || lead < 0 || lead > MAX_LEAD_TIME_MONTHS) return `The lead time is a whole number of months, 0 to ${MAX_LEAD_TIME_MONTHS}.`;
  } else {
    const cadence = Number(form.cadenceDays);
    if (!Number.isInteger(cadence) || cadence < 1 || cadence > MAX_CADENCE_DAYS) return `The cadence is a whole number of days, 1 to ${MAX_CADENCE_DAYS}.`;
    if (!isDate(form.nextActionDate)) return "An evergreen campaign needs the date of its next round.";
  }
  return "";
}

const cleanTags = (text) => [...new Set(text.split(/[,;\n]/).map((tag) => tag.trim()).filter(Boolean))];
const optional = (value) => (value === "" ? undefined : value);

/** The body of POST /api/sales-campaigns. */
export function createPayload(form) {
  const base = {
    kind: form.kind,
    title: form.title.trim(),
    status: form.status,
    tags: cleanTags(form.tags),
    ...(form.description.trim() ? { description: form.description.trim() } : {}),
    ...(form.nextAction.trim() ? { nextAction: form.nextAction.trim() } : {}),
    ...(form.organizationId ? { organizationId: form.organizationId } : {}),
  };
  if (form.kind === "dated") return { ...base, milestoneDate: form.milestoneDate, leadTimeMonths: Number(form.leadTimeMonths) };
  return { ...base, cadenceDays: Number(form.cadenceDays), nextActionDate: form.nextActionDate };
}

/**
 * The body of PATCH /api/sales-campaigns/<id>: the version plus only what
 * changed. An untouched field sent again is not free on a dated campaign: a
 * milestone or lead time in the body moves the next action back to the start.
 */
export function patchPayload(campaign, form) {
  const before = formOf(campaign);
  const body = { version: campaign.version };
  const same = (key) => String(before[key]) === String(form[key]);
  if (!same("title")) body.title = form.title.trim();
  if (before.description !== form.description) body.description = form.description.trim();
  if (before.status !== form.status) body.status = form.status;
  const tags = cleanTags(form.tags);
  if (tags.length !== campaign.tags.length || tags.some((tag, index) => tag !== campaign.tags[index])) body.tags = tags;
  if (before.nextAction !== form.nextAction) body.nextAction = form.nextAction.trim();
  if (before.organizationId !== form.organizationId) body.organizationId = optional(form.organizationId);
  if (campaign.kind === "dated") {
    if (before.milestoneDate !== form.milestoneDate) body.milestoneDate = form.milestoneDate;
    if (before.leadTimeMonths !== String(form.leadTimeMonths)) body.leadTimeMonths = Number(form.leadTimeMonths);
  } else {
    if (before.cadenceDays !== String(form.cadenceDays)) body.cadenceDays = Number(form.cadenceDays);
    if (before.nextActionDate !== form.nextActionDate) body.nextActionDate = form.nextActionDate;
  }
  return body;
}

/** Whether the edit moves a dated campaign's dates, which restarts its pipeline. */
export const movesDates = (campaign, form) => campaign.kind === "dated"
  && (campaign.milestoneDate !== form.milestoneDate || String(campaign.leadTimeMonths) !== String(form.leadTimeMonths));

import { escapeHtml } from "../../core/html.js";
import { recordLayout } from "../../core/record.js";

export function html(strings, ...values) {
  return strings.reduce(
    (markup, segment, index) =>
      markup + segment + (index < values.length ? values[index] : ""),
    "",
  );
}

export function berlinToday() {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${values.year}-${values.month}-${values.day}`;
}

export function formatNumber(value, unit = "") {
  if (value === null || value === undefined || value === "") return "–";
  const num = Number(value);
  if (!Number.isFinite(num)) return String(value);
  if (unit === "share") {
    return `${(num * 100).toFixed(1).replace(/\.0$/, "")}%`;
  }
  if (Number.isInteger(num)) return num.toLocaleString("en-US");
  return num.toLocaleString("en-US", { maximumFractionDigits: 2 });
}

export function formatDelta(delta, unit = "") {
  if (delta === null || delta === undefined || Number.isNaN(Number(delta))) return "–";
  const num = Number(delta);
  if (num === 0) return "0";
  const prefix = num > 0 ? "+" : "−";
  return `${prefix}${formatNumber(Math.abs(num), unit)}`;
}

// A plan's and a goal's state in plain words, with the status tone it means.
const GOAL_STATE = {
  "on-track": { label: "On track", tone: "success" },
  "at-risk": { label: "At risk", tone: "warning" },
  "off-track": { label: "Off track", tone: "danger" },
  "off-track-2w": { label: "Off track", tone: "danger" },
  "no-data": { label: "No data" },
};

const PLAN_STATE = {
  active: { label: "Active", tone: "success" },
  draft: { label: "Draft" },
  paused: { label: "Paused", tone: "warning" },
  done: { label: "Done", tone: "info" },
};

export const goalState = (status) => GOAL_STATE[status] || GOAL_STATE["no-data"];
export const planState = (status) => PLAN_STATE[status] || PLAN_STATE.draft;

export function statusBadge(status, kind = "goal") {
  const state = kind === "plan" ? planState(status) : goalState(status);
  return html`<span class="dk-badge${state.tone ? ` dk-badge--${state.tone}` : ""}">${escapeHtml(state.label)}</span>`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "30 Nov", with the year when it is not this year's. */
export function shortDate(value, today = berlinToday()) {
  const iso = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  const label = `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
  return iso.slice(0, 4) === String(today).slice(0, 4) ? label : `${label} ${iso.slice(0, 4)}`;
}

export const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * A plan or goal that could not be shown, in the record's place: the way
 * back, which record it was and why, and Retry when trying again can help.
 */
export function recordProblemMarkup({ back, context, title, message, retry = false }) {
  return html`<article class="dk-record" data-mkt-record-problem>
    ${recordLayout.headMarkup({ back: { ...back, attributes: "data-mkt-nav" }, context, title })}
    <div class="dk-callout dk-callout--warning" role="status">
      ${escapeHtml(message)}
      ${retry ? html`<button type="button" class="dk-button dk-button--secondary dk-button--sm" data-mkt-retry>Retry</button>` : ""}
    </div>
  </article>`;
}

// Plan and metrics reads use collection { items } envelopes and bare detail
// records.
export const normalizePlansPayload = (payload) => payload.items;
export const normalizePlanPayload = (payload) => payload;
export const normalizeGoalPayload = (payload) => ({
  goal: payload, snapshots: payload.snapshots,
});
export const normalizeSnapshotsPayload = (payload) => payload.items;

export function snapshotRange(snapshot) {
  const period = snapshot.period;
  if (/^\d{4}-W\d{2}$/.test(period)) {
    const start = new Date(Date.UTC(Number(period.slice(0, 4)), 0, 4));
    start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7)
      + (Number(period.slice(6)) - 1) * 7);
    return { from: start.toISOString().slice(0, 10),
      to: new Date(+start + 6 * 86400000).toISOString().slice(0, 10) };
  }
  if (/^\d{4}-\d{2}$/.test(period)) {
    return { from: `${period}-01`,
      to: new Date(Date.UTC(Number(period.slice(0, 4)), Number(period.slice(5)), 0))
        .toISOString().slice(0, 10) };
  }
  return { from: period, to: period };
}

export function seriesKeyForGoal(goal) {
  return `${goal?.metricKey || ""}|${goal?.scope || ""}|${goal?.source || ""}`;
}

// An owner id rendered as the team member's display name. An id the team
// directory does not know reads "Unknown user", never a raw UUID.
export const ownerName = (ownerId, ownerNames) => (ownerId ? ownerNames?.get(ownerId) || "Unknown user" : "");

export function ownerNameMarkup(ownerId, ownerNames) {
  if (!ownerId) return "–";
  const name = ownerNames?.get(ownerId);
  if (name) return escapeHtml(name);
  return html`<span title="${escapeHtml(ownerId)}">Unknown user</span>`;
}

/**
 * Content queue agenda: the Schedule tab's default view. One timeline from
 * today forward; each day lists its campaign milestones, then the posts going
 * out that day. A post row expands in place into the full unit card; a
 * milestone expands into the campaign body plus its whole run of posts.
 *
 * buildAgenda(plan, { channel, showNotNeeded, gapsOnly, includePast })
 *   → { days: [{ date, label, weekStart, milestones, posts, hiddenCount }],
 *       undated, notNeededCount }
 *   Pure. `plan` is the `/api/promotion/plan` payload.
 *   channel        Only posts on this channel id ("" or absent: all).
 *   showNotNeeded  Include "No promotion needed" campaigns as milestones.
 *   gapsOnly       true: only campaigns with any gap; a gap code string
 *                  (e.g. "no-posts"): only campaigns with that gap. Posts are
 *                  then limited to those campaigns.
 *   includePast    Start 14 days before `plan.window.today` instead of today.
 *
 *   day.date        "YYYY-MM-DD".
 *   day.label       "Wed 2 Dec · today".
 *   day.weekStart   The Monday ("YYYY-MM-DD") when this day opens a new week
 *                   after the previous listed day, else null (and null for
 *                   the first day). The view draws "Week of 7 Dec" there.
 *   day.milestones  [Milestone] campaigns dated that day.
 *   day.posts       [Post] every non-rejected post that day: posts without a
 *                   time first ("any time"), then by time. Not truncated.
 *   day.hiddenCount Posts past the first DAY_POST_LIMIT (the view collapses
 *                   them behind "Show N more").
 *   undated         [Milestone] campaigns with no date, for a "No date" group.
 *   notNeededCount  Not-needed campaigns in range, hidden or not (the
 *                   "Show campaigns without promotion (N)" toggle).
 *
 *   Milestone = { key, occasion, run: [Post] }  run = the campaign's posts on
 *               the channel filter, rejected included, in date/time order.
 *   Post      = { unit, occasion, channelLabel }
 *
 * createAgendaView(documentRef, { agenda, expanded, renderUnitCard, renderCampaignBody, onToggle })
 *   → HTMLElement (.promo-agenda)
 *   expanded            Set (or array) of expansion keys: unitKey(id),
 *                       campaignKey(key), runKey(campaignKey, unitId) for a
 *                       post inside a campaign expand, dayKey(date) for a day
 *                       showing all its posts, and EARLIER_KEY for the past.
 *   renderUnitCard      (unit, occasion, { showOccasion }) → HTMLElement, from
 *                       createUnitCardRenderer in promotion-unit-card.js.
 *   renderCampaignBody  (occasion) → HTMLElement: gaps, Open Card, Copy all.
 *                       The view appends the campaign's run of posts after it.
 *   onToggle            (key) → void. The caller flips the key in `expanded`
 *                       (re-running buildAgenda for EARLIER_KEY) and repaints.
 */
import { channelPreviewKind } from "./promotion-preview.js";
import { createBadge, el, STATUS_TONE } from "./promotion-unit-card.js";

export const DAY_POST_LIMIT = 8;
export const PAST_DAYS = 14;
export const EARLIER_KEY = "earlier";

export const unitKey = (unitId) => `unit:${unitId}`;
export const campaignKey = (occasionKey) => `campaign:${occasionKey}`;
export const runKey = (occasionKey, unitId) => `campaign:${occasionKey}:unit:${unitId}`;
export const dayKey = (date) => `day:${date}`;

const CHANNEL_GLYPH = { x: "X", linkedin: "in", social: "X+in", email: "@", message: "tg", plain: "•" };
const CHANNEL_KIND_NAME = { x: "X", linkedin: "LinkedIn", social: "X and LinkedIn", email: "Email", message: "Message", plain: "Post" };
const STATUS_SHORT = {
  draft: "Draft",
  "changes-requested": "Changes requested",
  approved: "Approved",
  rejected: "Rejected",
  scheduled: "Scheduled",
  published: "Published",
};
const COUNT_ORDER = ["draft", "changes-requested", "approved", "scheduled", "published"];

function parseDay(iso) {
  return new Date(`${iso}T12:00:00Z`);
}

function isoDay(date) {
  return date.toISOString().slice(0, 10);
}

export function addDays(iso, days) {
  const date = parseDay(iso);
  date.setUTCDate(date.getUTCDate() + days);
  return isoDay(date);
}

export function dayDiff(fromIso, toIso) {
  return Math.round((parseDay(toIso) - parseDay(fromIso)) / 86400000);
}

/** The Monday of the week containing `iso`. */
export function weekStartOf(iso) {
  const date = parseDay(iso);
  const offset = (date.getUTCDay() + 6) % 7;
  return addDays(iso, -offset);
}

function dayMonth(iso) {
  return parseDay(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
}

function relativeDays(days) {
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

export function dayLabel(iso, today) {
  const weekday = parseDay(iso).toLocaleDateString("en-GB", { weekday: "short", timeZone: "UTC" });
  return `${weekday} ${dayMonth(iso)} · ${relativeDays(dayDiff(today, iso))}`;
}

// A set for X and LinkedIn carries both variants in one body, each under a
// bare heading ("LinkedIn", "X", "X thread 1"). The heading is not the copy.
const VARIANT_HEADING = /^(?:linkedin|x|twitter)(?:\s+(?:thread|post))?(?:\s+\d+)?\s*:?$/i;

/**
 * The copy's first non-empty line, or "" when the unit has no copy. A
 * leading variant heading is skipped so the row shows what the post says.
 */
export function firstLine(body) {
  if (typeof body !== "string") return "";
  const lines = body.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.find((line) => !VARIANT_HEADING.test(line)) || lines[0] || "";
}

/** "Alexey's X + LinkedIn (Typefully set)" → "Alexey's X + LinkedIn". */
export function shortChannelLabel(label) {
  const text = String(label || "");
  return text.replace(/\s*\([^()]*\)\s*$/, "") || text;
}

function byTime(a, b) {
  const at = a.unit.plannedTime || "";
  const bt = b.unit.plannedTime || "";
  if (!at !== !bt) return at ? 1 : -1;
  return at.localeCompare(bt) || String(a.unit.channel).localeCompare(String(b.unit.channel)) || String(a.unit.id).localeCompare(String(b.unit.id));
}

function byDateTime(a, b) {
  return String(a.unit.plannedDate).localeCompare(String(b.unit.plannedDate)) || byTime(a, b);
}

function matchesGap(occasion, gapsOnly) {
  const gaps = occasion.gaps || [];
  return typeof gapsOnly === "string" ? gaps.some((gap) => gap.code === gapsOnly) : gaps.length > 0;
}

export function buildAgenda(plan, options = {}) {
  const { channel = "", showNotNeeded = false, gapsOnly = false, includePast = false } = options;
  const today = plan?.window?.today || isoDay(new Date());
  const start = includePast ? addDays(today, -PAST_DAYS) : today;
  const occasions = plan?.occasions || [];
  const labels = new Map((plan?.channels || []).map((item) => [item.id, item.label]));
  const onChannel = (unit) => !channel || unit.channel === channel;
  const post = (unit, occasion) => ({ unit, occasion, channelLabel: labels.get(unit.channel) || unit.channel });

  const byKey = new Map(occasions.map((occasion) => [occasion.key, occasion]));
  const focus = gapsOnly ? new Set(occasions.filter((occasion) => matchesGap(occasion, gapsOnly)).map((occasion) => occasion.key)) : null;

  const dayMap = new Map();
  const dayFor = (date) => {
    if (!dayMap.has(date)) dayMap.set(date, { date, milestones: [], posts: [] });
    return dayMap.get(date);
  };
  const undated = [];
  let notNeededCount = 0;

  for (const occasion of occasions) {
    const inRange = !occasion.date || occasion.date >= start;
    if (!inRange) continue;
    if (occasion.promotion === "not-needed") {
      notNeededCount += 1;
      if (!showNotNeeded) continue;
    }
    if (focus && !focus.has(occasion.key)) continue;
    const run = (occasion.units || []).filter(onChannel).map((unit) => post(unit, occasion)).sort(byDateTime);
    const milestone = { key: occasion.key, occasion, run };
    if (occasion.date) dayFor(occasion.date).milestones.push(milestone);
    else undated.push(milestone);
  }

  // A unit covering several campaigns appears in each campaign's `units`;
  // the day list shows it once, under its home campaign.
  const seen = new Set();
  for (const occasion of occasions) {
    for (const unit of occasion.units || []) {
      if (seen.has(unit.id)) continue;
      const home = byKey.get(unit.occasionKey) || occasion;
      if (home !== occasion && (home.units || []).some((item) => item.id === unit.id)) continue;
      seen.add(unit.id);
      if (unit.status === "rejected" || !onChannel(unit) || !unit.plannedDate || unit.plannedDate < start) continue;
      if (focus && !focus.has(home.key)) continue;
      dayFor(unit.plannedDate).posts.push(post(unit, home));
    }
  }

  let previousWeek = null;
  const days = [...dayMap.values()]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((day) => {
      const week = weekStartOf(day.date);
      const weekStart = previousWeek !== null && week !== previousWeek ? week : null;
      previousWeek = week;
      day.posts.sort(byTime);
      return {
        date: day.date,
        label: dayLabel(day.date, today),
        weekStart,
        milestones: day.milestones,
        posts: day.posts,
        hiddenCount: Math.max(0, day.posts.length - DAY_POST_LIMIT),
      };
    });
  return { days, undated, notNeededCount };
}

function asSet(expanded) {
  if (expanded instanceof Set) return expanded;
  return new Set(Array.isArray(expanded) ? expanded : []);
}

export function createAgendaView(documentRef, options = {}) {
  const { agenda, renderUnitCard, renderCampaignBody, onToggle = () => {} } = options;
  const expanded = asSet(options.expanded);
  const root = el(documentRef, "div", "promo-agenda");

  const toggleButton = (className, key, open) => {
    const button = el(documentRef, "button", className);
    button.type = "button";
    button.dataset.key = key;
    button.setAttribute("aria-expanded", open ? "true" : "false");
    button.addEventListener("click", () => onToggle(key));
    return button;
  };

  function postRow(item, key, { showDate = false } = {}) {
    const { unit, occasion } = item;
    const open = expanded.has(key);
    const rejected = unit.status === "rejected";
    const wrap = el(documentRef, "div", `promo-row${open ? " promo-row--open" : ""}${rejected ? " promo-row--rejected" : ""}`);
    wrap.dataset.unitId = unit.id;
    const line = toggleButton("promo-row__line", key, open);
    const time = unit.plannedTime || "any time";
    line.append(el(documentRef, "span", "promo-row__time", showDate ? `${dayMonth(unit.plannedDate)} · ${time}` : time));
    const kind = channelPreviewKind(unit.channel);
    const icon = el(documentRef, "span", `promo-row__icon promo-row__icon--${kind}`, CHANNEL_GLYPH[kind] || CHANNEL_GLYPH.plain);
    icon.setAttribute("aria-label", CHANNEL_KIND_NAME[kind] || CHANNEL_KIND_NAME.plain);
    icon.setAttribute("role", "img");
    // The row names the account; a trailing qualifier ("(Typefully set)")
    // stays in the tooltip and on the open card.
    const channel = el(documentRef, "span", "promo-row__channel", shortChannelLabel(item.channelLabel));
    channel.setAttribute("title", item.channelLabel);
    line.append(icon, channel);
    const text = firstLine(unit.body);
    line.append(el(documentRef, "span", `promo-row__copy${text ? "" : " promo-row__copy--empty"}`, text || "(No text yet)"));
    line.append(el(documentRef, "span", "promo-row__campaign", occasion?.title || ""));
    const status = el(documentRef, "span", "promo-row__status");
    status.append(createBadge(documentRef, STATUS_SHORT[unit.status] || unit.status, STATUS_TONE[unit.status]));
    if (unit.blockedBy) {
      // The row says the post is blocked; the reason is a sentence, so it
      // stays in the tooltip (and on the open card) to keep the columns even.
      const blocked = createBadge(documentRef, "Blocked", "warning");
      blocked.setAttribute("title", `Blocked: ${unit.blockedBy}`);
      blocked.append(el(documentRef, "span", "dk-visually-hidden", `: ${unit.blockedBy}`));
      status.append(blocked);
    }
    line.append(status);
    wrap.append(line);
    if (open && renderUnitCard) {
      const body = el(documentRef, "div", "promo-row__body");
      body.append(renderUnitCard(unit, occasion, { showOccasion: true }));
      wrap.append(body);
    }
    return wrap;
  }

  function milestoneBlock(milestone) {
    const { occasion, run } = milestone;
    const key = campaignKey(milestone.key);
    const open = expanded.has(key);
    const wrap = el(documentRef, "div", `promo-milestone${open ? " promo-milestone--open" : ""}`);
    wrap.dataset.occasionKey = milestone.key;
    const line = toggleButton("promo-milestone__line", key, open);
    const title = el(documentRef, "span", "promo-milestone__title");
    title.append(createBadge(documentRef, occasion.kindLabel || occasion.kind || "Campaign"), el(documentRef, "strong", "", occasion.title || milestone.key));
    const counts = el(documentRef, "span", "promo-milestone__counts");
    if (occasion.promotion === "not-needed") counts.append(createBadge(documentRef, "No promotion needed"));
    else if (!(occasion.units || []).length) counts.append(el(documentRef, "span", "", "No posts"));
    else {
      const parts = COUNT_ORDER.filter((status) => occasion.counts?.[status]).map((status) => `${occasion.counts[status]} ${STATUS_SHORT[status].toLowerCase()}`);
      counts.append(el(documentRef, "span", "", parts.join(" · ")));
    }
    const gaps = occasion.gaps || [];
    const worst = gaps.find((gap) => gap.severity === "danger") || gaps[0];
    if (worst) counts.append(createBadge(documentRef, worst.message, worst.severity));
    line.append(title, counts);
    wrap.append(line);
    if (open) {
      const body = el(documentRef, "div", "promo-milestone__body dk-stack");
      if (renderCampaignBody) body.append(renderCampaignBody(occasion));
      if (run.length) {
        const list = el(documentRef, "div", "promo-milestone__run");
        for (const item of run) list.append(postRow(item, runKey(milestone.key, item.unit.id), { showDate: true }));
        body.append(list);
      }
      wrap.append(body);
    }
    return wrap;
  }

  function dayBlock(day) {
    const section = el(documentRef, "section", "promo-day");
    section.dataset.date = day.date;
    section.append(el(documentRef, "h3", "promo-day__header", day.label));
    for (const milestone of day.milestones) section.append(milestoneBlock(milestone));
    const showAll = expanded.has(dayKey(day.date));
    const posts = showAll ? day.posts : day.posts.slice(0, DAY_POST_LIMIT);
    for (const item of posts) section.append(postRow(item, unitKey(item.unit.id)));
    if (day.hiddenCount && !showAll) {
      const more = toggleButton("dk-button dk-button--secondary dk-button--sm promo-day__more", dayKey(day.date), false);
      more.textContent = `Show ${day.hiddenCount} more`;
      section.append(more);
    }
    return section;
  }

  const earlier = toggleButton("dk-button dk-button--secondary dk-button--sm promo-agenda__earlier", EARLIER_KEY, expanded.has(EARLIER_KEY));
  earlier.textContent = expanded.has(EARLIER_KEY) ? "Hide earlier" : "Earlier";
  root.append(earlier);

  const days = agenda?.days || [];
  for (const day of days) {
    if (day.weekStart) root.append(el(documentRef, "div", "promo-week", `Week of ${dayMonth(day.weekStart)}`));
    root.append(dayBlock(day));
  }
  const undated = agenda?.undated || [];
  if (undated.length) {
    const section = el(documentRef, "section", "promo-day promo-day--undated");
    section.append(el(documentRef, "h3", "promo-day__header", "No date"));
    for (const milestone of undated) section.append(milestoneBlock(milestone));
    root.append(section);
  }
  if (!days.length && !undated.length) root.append(el(documentRef, "p", "dk-hint promo-agenda__empty", "Nothing scheduled from today."));
  return root;
}

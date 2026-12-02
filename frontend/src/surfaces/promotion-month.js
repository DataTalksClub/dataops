/**
 * Content queue month navigator.
 *
 * Month is a way to find a day, not a second place to review copy: it shows up
 * to three post chips per day plus "+N", and a flag for each campaign date.
 * Clicking a day or a chip hands off to the agenda through the callbacks; the
 * month view holds no unit cards of its own. Below ~600px the grid collapses
 * (CSS container query) to day numbers, a post count and a milestone dot.
 *
 * buildMonth(plan, "YYYY-MM", { channel, showNotNeeded })
 *   → { month, label, weeks: [[{ date, inMonth, isToday, posts, milestones, more, count }]] }
 *   Pure: Monday-start grid; "today" comes from plan.window.today (Berlin).
 *   `posts` holds at most MONTH_CHIP_LIMIT chips, `more` the rest, `count` all.
 *
 * createMonthView(documentRef, { month, onSelectDay, onSelectUnit, onMonthChange })
 *   → HTMLElement
 *   `month` is a buildMonth result. onSelectDay(date), onSelectUnit(unitId, date),
 *   onMonthChange("YYYY-MM").
 */

import { channelPreviewKind } from "./promotion-preview.js";

export const MONTH_CHIP_LIMIT = 3;

const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];
const WEEKDAYS = ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"];
const WEEKDAY_NAMES = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
const KIND_GLYPHS = { x: "X", linkedin: "in", social: "X·in", email: "@", message: "msg", plain: "•" };
const MONTH_PATTERN = /^(\d{4})-(\d{2})$/;

function pad(value) {
  return String(value).padStart(2, "0");
}

function isoDate(date) {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

function parseMonth(month) {
  const match = MONTH_PATTERN.exec(String(month || ""));
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) {
    throw new Error(`buildMonth expects a "YYYY-MM" month, got ${JSON.stringify(month)}`);
  }
  return { year: Number(match[1]), monthIndex: Number(match[2]) - 1 };
}

/** "2026-12" shifted by `delta` months, e.g. shiftMonth("2026-01", -1) → "2025-12". */
export function shiftMonth(month, delta) {
  const { year, monthIndex } = parseMonth(month);
  const shifted = new Date(Date.UTC(year, monthIndex + delta, 1));
  return `${shifted.getUTCFullYear()}-${pad(shifted.getUTCMonth() + 1)}`;
}

/** Monday = 0 … Sunday = 6. */
function mondayIndex(date) {
  return (date.getUTCDay() + 6) % 7;
}

function firstLine(text) {
  for (const line of String(text || "").split("\n")) {
    const trimmed = line.trim();
    if (trimmed) return trimmed;
  }
  return "";
}

function postLabel(unit) {
  return firstLine(unit.body) || firstLine(unit.title) || "(No text yet)";
}

function worstSeverity(gaps) {
  const severities = (gaps || []).map((gap) => gap.severity);
  if (severities.includes("danger")) return "danger";
  if (severities.includes("warning")) return "warning";
  return "";
}

/** Posts without a time go first ("any time"), then by time, then by title. */
function comparePosts(a, b) {
  if (!a.time !== !b.time) return a.time ? 1 : -1;
  return (a.time || "").localeCompare(b.time || "") || a.label.localeCompare(b.label) || a.id.localeCompare(b.id);
}

export function buildMonth(plan, month, options = {}) {
  const { year, monthIndex } = parseMonth(month);
  const channel = options.channel || "";
  const showNotNeeded = Boolean(options.showNotNeeded);
  const today = plan?.window?.today || "";

  const postsByDate = new Map();
  const milestonesByDate = new Map();
  for (const occasion of plan?.occasions || []) {
    if (occasion.date && (showNotNeeded || occasion.promotion !== "not-needed")) {
      const list = milestonesByDate.get(occasion.date) || [];
      list.push({
        key: occasion.key,
        title: occasion.title || "",
        kindLabel: occasion.kindLabel || "",
        severity: worstSeverity(occasion.gaps),
      });
      milestonesByDate.set(occasion.date, list);
    }
    for (const unit of occasion.units || []) {
      if (!unit.plannedDate || unit.status === "rejected") continue;
      if (channel && unit.channel !== channel) continue;
      const list = postsByDate.get(unit.plannedDate) || [];
      list.push({
        id: unit.id,
        channel: unit.channel || "",
        kind: channelPreviewKind(unit.channel),
        time: unit.plannedTime || "",
        label: postLabel(unit),
        status: unit.status || "",
        occasionKey: occasion.key,
        occasionTitle: occasion.title || "",
      });
      postsByDate.set(unit.plannedDate, list);
    }
  }

  const first = new Date(Date.UTC(year, monthIndex, 1));
  const last = new Date(Date.UTC(year, monthIndex + 1, 0));
  const cursor = new Date(Date.UTC(year, monthIndex, 1 - mondayIndex(first)));
  const end = new Date(Date.UTC(year, monthIndex, last.getUTCDate() + 6 - mondayIndex(last)));

  const weeks = [];
  while (cursor <= end) {
    const week = [];
    for (let day = 0; day < 7; day += 1) {
      const date = isoDate(cursor);
      const posts = (postsByDate.get(date) || []).sort(comparePosts);
      week.push({
        date,
        inMonth: cursor.getUTCMonth() === monthIndex,
        isToday: date === today,
        posts: posts.slice(0, MONTH_CHIP_LIMIT),
        milestones: milestonesByDate.get(date) || [],
        more: Math.max(0, posts.length - MONTH_CHIP_LIMIT),
        count: posts.length,
      });
      cursor.setUTCDate(cursor.getUTCDate() + 1);
    }
    weeks.push(week);
  }

  return { month: `${year}-${pad(monthIndex + 1)}`, label: `${MONTH_NAMES[monthIndex]} ${year}`, weeks };
}

function el(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function dayAriaLabel(cell, weekdayIndex) {
  const [y, m, d] = cell.date.split("-").map(Number);
  const parts = [`${WEEKDAY_NAMES[weekdayIndex]} ${d} ${MONTH_NAMES[m - 1]} ${y}`];
  if (cell.isToday) parts.push("today");
  parts.push(cell.count === 1 ? "1 post" : `${cell.count} posts`);
  for (const milestone of cell.milestones) parts.push(`campaign ${milestone.title}`);
  return parts.join(", ");
}

function chipNode(documentRef, post, date, onSelectUnit) {
  const chip = el(documentRef, "button", `promo-month__chip promo-month__chip--${post.status || "draft"}`);
  chip.type = "button";
  chip.dataset.unitId = post.id;
  chip.setAttribute("title", [post.time, post.occasionTitle, post.label].filter(Boolean).join(" · "));
  chip.append(el(documentRef, "span", "promo-month__glyph", KIND_GLYPHS[post.kind] || KIND_GLYPHS.plain));
  if (post.time) chip.append(el(documentRef, "span", "promo-month__time", post.time));
  chip.append(el(documentRef, "span", "promo-month__label", post.label));
  chip.addEventListener("click", (event) => {
    event.stopPropagation?.();
    onSelectUnit?.(post.id, date);
  });
  return chip;
}

function cellNode(documentRef, cell, weekdayIndex, { onSelectDay, onSelectUnit }) {
  const classes = ["promo-month__cell"];
  if (!cell.inMonth) classes.push("promo-month__cell--outside");
  if (cell.isToday) classes.push("promo-month__cell--today");
  if (!cell.count && !cell.milestones.length) classes.push("promo-month__cell--empty");
  const node = el(documentRef, "div", classes.join(" "));
  node.setAttribute("role", "gridcell");
  node.dataset.date = cell.date;
  node.addEventListener("click", () => onSelectDay?.(cell.date));

  // The day button carries the compact summary too: on a phone the whole
  // cell is just this button (number, post count, milestone dot).
  const day = el(documentRef, "button", "promo-month__day");
  day.type = "button";
  day.setAttribute("aria-label", dayAriaLabel(cell, weekdayIndex));
  if (cell.isToday) day.setAttribute("aria-current", "date");
  day.append(el(documentRef, "span", "promo-month__num", String(Number(cell.date.slice(8)))));
  if (cell.isToday) day.append(el(documentRef, "span", "promo-month__today", "today"));
  if (cell.count) day.append(el(documentRef, "span", "promo-month__count", String(cell.count)));
  if (cell.milestones.length) day.append(el(documentRef, "span", "promo-month__dot"));
  node.append(day);

  for (const milestone of cell.milestones) {
    const flag = el(documentRef, "span", milestone.severity ? `promo-month__flag promo-month__flag--${milestone.severity}` : "promo-month__flag");
    flag.dataset.occasionKey = milestone.key;
    flag.setAttribute("title", [milestone.kindLabel, milestone.title].filter(Boolean).join(": "));
    flag.append(el(documentRef, "span", "promo-month__flag-icon", "⚑"));
    flag.append(el(documentRef, "span", "promo-month__label", milestone.title));
    node.append(flag);
  }

  if (cell.posts.length) {
    const chips = el(documentRef, "div", "promo-month__chips");
    for (const post of cell.posts) chips.append(chipNode(documentRef, post, cell.date, onSelectUnit));
    if (cell.more) chips.append(el(documentRef, "span", "promo-month__more", `+${cell.more}`));
    node.append(chips);
  }
  return node;
}

export function createMonthView(documentRef, options = {}) {
  const { month, onSelectDay, onSelectUnit, onMonthChange } = options;
  if (!month?.month || !Array.isArray(month.weeks)) {
    throw new Error("createMonthView needs a buildMonth result as `month`");
  }

  const root = el(documentRef, "section", "promo-month");
  root.dataset.month = month.month;
  root.setAttribute("aria-label", `Content queue, ${month.label}`);

  const nav = el(documentRef, "div", "promo-month__nav");
  const prev = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm promo-month__step", "‹");
  prev.type = "button";
  prev.setAttribute("aria-label", "Previous month");
  prev.addEventListener("click", () => onMonthChange?.(shiftMonth(month.month, -1)));
  const next = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm promo-month__step", "›");
  next.type = "button";
  next.setAttribute("aria-label", "Next month");
  next.addEventListener("click", () => onMonthChange?.(shiftMonth(month.month, 1)));
  nav.append(prev, el(documentRef, "h3", "promo-month__title", month.label), next);
  root.append(nav);

  const grid = el(documentRef, "div", "promo-month__grid");
  grid.setAttribute("role", "grid");
  grid.setAttribute("aria-label", month.label);
  const head = el(documentRef, "div", "promo-month__weekdays");
  head.setAttribute("role", "row");
  WEEKDAYS.forEach((name, index) => {
    const cell = el(documentRef, "span", "promo-month__weekday", name);
    cell.setAttribute("role", "columnheader");
    cell.setAttribute("title", WEEKDAY_NAMES[index]);
    head.append(cell);
  });
  grid.append(head);

  for (const week of month.weeks) {
    const row = el(documentRef, "div", "promo-month__week");
    row.setAttribute("role", "row");
    week.forEach((cell, index) => row.append(cellNode(documentRef, cell, index, { onSelectDay, onSelectUnit })));
    grid.append(row);
  }
  root.append(grid);
  return root;
}

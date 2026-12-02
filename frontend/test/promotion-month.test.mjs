import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildMonth, createMonthView, MONTH_CHIP_LIMIT, shiftMonth } from "../src/surfaces/promotion-month.js";

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.type = "";
    this._text = "";
  }
  set textContent(v) {
    this._text = String(v ?? "");
    this.children = [];
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent || "").join("");
  }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === "string") this.children.push({ textContent: node, children: [] });
      else if (node) this.children.push(node);
    }
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    const evt = { preventDefault() {}, stopPropagation() { evt.stopped = true; }, ...event };
    for (const fn of this.listeners.get(type) || []) fn(evt);
    return evt;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      if (!node || !node.tagName) return;
      if (matches(node, selector)) out.push(node);
      for (const child of node.children || []) visit(child);
    };
    for (const child of this.children) visit(child);
    return out;
  }
}

function matches(node, selector) {
  if (selector.startsWith(".")) return (node.className || "").split(/\s+/).includes(selector.slice(1));
  const attr = /^\[data-([^=\]]+)="([^"]*)"\]$/.exec(selector);
  if (attr) {
    const camel = attr[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
    return node.dataset[camel] === attr[2];
  }
  return node.tagName.toLowerCase() === selector.toLowerCase();
}

function fakeDocument() {
  return { createElement: (tag) => new FakeElement(tag) };
}

function unit(id, plannedDate, extra = {}) {
  return { id, channel: "alexey-x", title: `Title ${id}`, body: `Copy for ${id}\nsecond line`, plannedDate, status: "draft", version: 1, ...extra };
}

function samplePlan() {
  return {
    window: { from: "2026-11-18", to: "2027-03-02", today: "2026-12-02" },
    occasions: [
      {
        key: "standalone:hwa",
        title: "Hireable With AI",
        kindLabel: "Event",
        date: "2026-12-02",
        promotion: "required",
        gaps: [{ code: "late-start", severity: "danger" }],
        units: [
          unit("u1", "2026-12-02", { plannedTime: "12:30" }),
          unit("u2", "2026-12-02", { plannedTime: "09:00", channel: "alexey-linkedin" }),
          unit("u3", "2026-12-02"),
          unit("u4", "2026-12-02", { plannedTime: "18:00", status: "approved" }),
          unit("u5", "2026-12-02", { plannedTime: "20:00", channel: "dtc-newsletter" }),
          unit("u-rejected", "2026-12-02", { status: "rejected" }),
          unit("u-nov", "2026-11-30", { body: "", title: "Recording is up" }),
        ],
      },
      {
        key: "course:mlz",
        title: "ML Zoomcamp launch",
        date: "2026-12-07",
        promotion: "required",
        gaps: [],
        units: [],
      },
      { key: "standalone:quiet", title: "Office hours", date: "2026-12-09", promotion: "not-needed", gaps: [], units: [] },
      { key: "standalone:undated", title: "Someday", date: null, promotion: "required", gaps: [], units: [unit("u-jan", "2027-01-04")] },
    ],
  };
}

test("buildMonth lays out Monday-start weeks across month edges", () => {
  const dec = buildMonth(samplePlan(), "2026-12");
  assert.equal(dec.month, "2026-12");
  assert.equal(dec.label, "December 2026");
  // 1 Dec 2026 is a Tuesday, 31 Dec a Thursday: 30 Nov … 3 Jan, five weeks.
  assert.equal(dec.weeks.length, 5);
  for (const week of dec.weeks) assert.equal(week.length, 7);
  assert.equal(dec.weeks[0][0].date, "2026-11-30");
  assert.equal(dec.weeks[0][0].inMonth, false);
  assert.equal(dec.weeks[0][1].date, "2026-12-01");
  assert.equal(dec.weeks[0][1].inMonth, true);
  assert.equal(dec.weeks[4][6].date, "2027-01-03");
  assert.equal(dec.weeks[4][6].inMonth, false);
  assert.equal(dec.weeks.flat().filter((cell) => cell.inMonth).length, 31);

  // Today comes from the plan window, not the clock.
  assert.deepEqual(dec.weeks.flat().filter((cell) => cell.isToday).map((cell) => cell.date), ["2026-12-02"]);

  // A month starting on Monday has no leading days; Feb 2027 ends on a Sunday too.
  const feb = buildMonth(samplePlan(), "2027-02");
  assert.equal(feb.weeks.length, 4);
  assert.equal(feb.weeks[0][0].date, "2027-02-01");
  assert.equal(feb.weeks[3][6].date, "2027-02-28");
  assert.equal(feb.weeks.flat().some((cell) => cell.isToday), false);

  // Leap year February and a year boundary.
  const leap = buildMonth({ occasions: [] }, "2028-02");
  assert.equal(leap.weeks.flat().filter((cell) => cell.inMonth).length, 29);
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.throws(() => buildMonth(samplePlan(), "2026-13"), /YYYY-MM/);
});

test("buildMonth caps chips at three, counts the rest, and places milestones", () => {
  const dec = buildMonth(samplePlan(), "2026-12");
  const cells = new Map(dec.weeks.flat().map((cell) => [cell.date, cell]));

  const today = cells.get("2026-12-02");
  assert.equal(MONTH_CHIP_LIMIT, 3);
  // Rejected units are left out; no-time posts first, then by time.
  assert.equal(today.count, 5);
  assert.deepEqual(today.posts.map((post) => post.id), ["u3", "u2", "u1"]);
  assert.equal(today.more, 2);
  assert.equal(today.posts[0].label, "Copy for u3");
  assert.equal(today.posts[1].kind, "linkedin");
  assert.deepEqual(today.milestones, [{ key: "standalone:hwa", title: "Hireable With AI", kindLabel: "Event", severity: "danger" }]);

  // Leading days of the next/previous month still carry their posts.
  const nov30 = cells.get("2026-11-30");
  assert.equal(nov30.count, 1);
  assert.equal(nov30.posts[0].label, "Recording is up");

  assert.equal(cells.get("2026-12-07").milestones[0].title, "ML Zoomcamp launch");
  assert.deepEqual(cells.get("2026-12-09").milestones, []);
  assert.equal(buildMonth(samplePlan(), "2026-12", { showNotNeeded: true }).weeks[1][2].milestones[0].title, "Office hours");

  // Channel filter narrows posts but keeps milestones.
  const xOnly = buildMonth(samplePlan(), "2026-12", { channel: "alexey-x" });
  const xToday = xOnly.weeks[0][2];
  assert.equal(xToday.count, 3);
  assert.equal(xToday.more, 0);
  assert.equal(xToday.milestones.length, 1);
});

test("createMonthView renders chips, +N, flags, and calls back without holding cards", () => {
  const doc = fakeDocument();
  const calls = [];
  const view = createMonthView(doc, {
    month: buildMonth(samplePlan(), "2026-12"),
    onSelectDay: (date) => calls.push(["day", date]),
    onSelectUnit: (id, date) => calls.push(["unit", id, date]),
    onMonthChange: (month) => calls.push(["month", month]),
  });

  assert.equal(view.className, "promo-month");
  assert.equal(view.querySelector(".promo-month__title").textContent, "December 2026");
  assert.deepEqual(view.querySelectorAll(".promo-month__weekday").map((n) => n.textContent), ["Mo", "Tu", "We", "Th", "Fr", "Sa", "Su"]);
  assert.equal(view.querySelectorAll(".promo-month__cell").length, 35);
  assert.equal(view.querySelector(".promo-unit"), null);

  const today = view.querySelector('[data-date="2026-12-02"]');
  assert.ok(today.className.includes("promo-month__cell--today"));
  assert.equal(today.querySelector(".promo-month__day").getAttribute("aria-current"), "date");
  const chips = today.querySelectorAll(".promo-month__chip");
  assert.deepEqual(chips.map((chip) => chip.dataset.unitId), ["u3", "u2", "u1"]);
  assert.equal(chips[1].querySelector(".promo-month__glyph").textContent, "in");
  assert.equal(chips[1].querySelector(".promo-month__time").textContent, "09:00");
  assert.equal(today.querySelector(".promo-month__more").textContent, "+2");
  const flag = today.querySelector(".promo-month__flag");
  assert.ok(flag.className.includes("promo-month__flag--danger"));
  assert.equal(flag.dataset.occasionKey, "standalone:hwa");
  assert.ok(flag.textContent.includes("Hireable With AI"));

  const outside = view.querySelector('[data-date="2026-11-30"]');
  assert.ok(outside.className.includes("promo-month__cell--outside"));
  assert.ok(view.querySelector('[data-date="2026-12-05"]').className.includes("promo-month__cell--empty"));

  // A chip click selects the unit and stops the day click from firing too.
  const evt = chips[2].dispatch("click");
  assert.equal(evt.stopped, true);
  today.dispatch("click");
  view.querySelectorAll(".promo-month__step")[0].dispatch("click");
  view.querySelectorAll(".promo-month__step")[1].dispatch("click");
  assert.deepEqual(calls, [
    ["unit", "u1", "2026-12-02"],
    ["day", "2026-12-02"],
    ["month", "2026-11"],
    ["month", "2027-01"],
  ]);
});

test("compact markup: day button carries number, post count and milestone dot", () => {
  const view = createMonthView(fakeDocument(), { month: buildMonth(samplePlan(), "2026-12") });

  const day = view.querySelector('[data-date="2026-12-02"]').querySelector(".promo-month__day");
  assert.equal(day.tagName, "BUTTON");
  assert.equal(day.querySelector(".promo-month__num").textContent, "2");
  assert.equal(day.querySelector(".promo-month__count").textContent, "5");
  assert.ok(day.querySelector(".promo-month__dot"));
  assert.equal(day.getAttribute("aria-label"), "Wednesday 2 December 2026, today, 5 posts, campaign Hireable With AI");

  const launch = view.querySelector('[data-date="2026-12-07"]').querySelector(".promo-month__day");
  assert.equal(launch.querySelector(".promo-month__count"), null);
  assert.ok(launch.querySelector(".promo-month__dot"));

  const quiet = view.querySelector('[data-date="2026-12-05"]').querySelector(".promo-month__day");
  assert.equal(quiet.querySelector(".promo-month__count"), null);
  assert.equal(quiet.querySelector(".promo-month__dot"), null);

  // The stylesheet switches to that summary through a container query.
  const css = readFileSync(new URL("../src/styles/promotion-month.css", import.meta.url), "utf8");
  assert.match(css, /container:\s*promo-month\s*\/\s*inline-size/);
  const compact = css.slice(css.indexOf("@container promo-month (max-width: 600px)"));
  assert.ok(compact.length > 0 && compact.startsWith("@container"));
  assert.match(compact, /\.promo-month__chips\s*\{\s*display:\s*none/);
  assert.match(compact, /\.promo-month__count\s*\{\s*display:\s*block/);
});

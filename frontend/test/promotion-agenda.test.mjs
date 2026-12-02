import test from "node:test";
import assert from "node:assert/strict";
import {
  buildAgenda,
  campaignKey,
  createAgendaView,
  dayKey,
  firstLine,
  DAY_POST_LIMIT,
  EARLIER_KEY,
  runKey,
  shortChannelLabel,
  unitKey,
  weekStartOf,
} from "../src/surfaces/promotion-agenda.js";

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
    const evt = { preventDefault() {}, ...event };
    for (const fn of this.listeners.get(type) || []) fn(evt);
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
  return node.tagName.toLowerCase() === selector.toLowerCase();
}

function fakeDocument() {
  return {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
  };
}

let seq = 0;
function unit(fields) {
  seq += 1;
  return { id: `u${seq}`, channel: "alexey-x", title: "Post", body: "Hello\nworld", status: "draft", plannedDate: "2026-12-02", ...fields };
}

function occasion(key, fields = {}) {
  const units = (fields.units || []).map((item) => ({ occasionKey: key, ...item }));
  return {
    key,
    title: key,
    kindLabel: "Event",
    date: "2026-12-02",
    promotion: "required",
    gaps: [],
    counts: { draft: units.filter((u) => u.status === "draft").length },
    ...fields,
    units,
  };
}

function plan(occasions) {
  return {
    window: { from: "2026-11-18", to: "2027-03-02", today: "2026-12-02", leadDays: 10 },
    channels: [
      { id: "alexey-x", label: "Alexey X" },
      { id: "dtc-newsletter", label: "DTC newsletter" },
      { id: "alexey-linkedin", label: "Alexey LinkedIn" },
    ],
    occasions,
  };
}

test("weekStartOf returns the Monday", () => {
  assert.equal(weekStartOf("2026-12-02"), "2026-11-30");
  assert.equal(weekStartOf("2026-12-07"), "2026-12-07");
  assert.equal(weekStartOf("2026-12-13"), "2026-12-07");
});

test("buildAgenda groups posts by planned day, not campaign date, from today on", () => {
  const p = plan([
    occasion("launch", {
      date: "2026-12-20",
      units: [
        unit({ id: "past", plannedDate: "2026-11-30" }),
        unit({ id: "a", plannedDate: "2026-12-02", plannedTime: "09:00" }),
        unit({ id: "b", plannedDate: "2026-12-03", plannedTime: "10:00" }),
        unit({ id: "c", plannedDate: "2026-12-20" }),
      ],
    }),
  ]);
  const agenda = buildAgenda(p);
  assert.deepEqual(agenda.days.map((day) => day.date), ["2026-12-02", "2026-12-03", "2026-12-20"]);
  assert.equal(agenda.days[0].label, "Wed 2 Dec · today");
  assert.equal(agenda.days[1].label, "Thu 3 Dec · tomorrow");
  assert.equal(agenda.days[2].label, "Sun 20 Dec · in 18 days");
  assert.deepEqual(agenda.days[0].posts.map((post) => post.unit.id), ["a"]);
  assert.equal(agenda.days[0].posts[0].channelLabel, "Alexey X");
  assert.equal(agenda.days[0].posts[0].occasion.key, "launch");
  assert.equal(agenda.days[0].milestones.length, 0);
  assert.deepEqual(agenda.days[2].milestones.map((m) => m.key), ["launch"]);
  assert.deepEqual(agenda.days[2].milestones[0].run.map((post) => post.unit.id), ["past", "a", "b", "c"]);

  const withPast = buildAgenda(p, { includePast: true });
  assert.equal(withPast.days[0].date, "2026-11-30");
  assert.equal(withPast.days[0].label, "Mon 30 Nov · 2 days ago");
});

test("buildAgenda marks week dividers when a day opens a new week", () => {
  const p = plan([
    occasion("x", {
      date: "2026-12-07",
      units: [
        unit({ plannedDate: "2026-12-02" }),
        unit({ plannedDate: "2026-12-03" }),
        unit({ plannedDate: "2026-12-08" }),
        unit({ plannedDate: "2026-12-21" }),
      ],
    }),
  ]);
  const agenda = buildAgenda(p);
  assert.deepEqual(
    agenda.days.map((day) => [day.date, day.weekStart]),
    [["2026-12-02", null], ["2026-12-03", null], ["2026-12-07", "2026-12-07"], ["2026-12-08", null], ["2026-12-21", "2026-12-21"]],
  );
});

test("buildAgenda puts posts without a time first, then sorts by time, and counts posts past the cap", () => {
  const units = [unit({ id: "late", plannedTime: "18:00" }), unit({ id: "early", plannedTime: "08:00" }), unit({ id: "any" })];
  for (let i = 0; i < 9; i += 1) units.push(unit({ id: `extra${i}`, plannedTime: `12:${String(i).padStart(2, "0")}` }));
  const agenda = buildAgenda(plan([occasion("busy", { units })]));
  const [day] = agenda.days;
  assert.equal(day.posts.length, 12);
  assert.deepEqual(day.posts.slice(0, 2).map((post) => post.unit.id), ["any", "early"]);
  assert.equal(day.posts.at(-1).unit.id, "late");
  assert.equal(day.hiddenCount, 12 - DAY_POST_LIMIT);
});

test("buildAgenda leaves rejected posts out of the day list but keeps them in the campaign run", () => {
  const agenda = buildAgenda(plan([occasion("c", { units: [unit({ id: "ok", plannedTime: "09:00" }), unit({ id: "no", status: "rejected", plannedTime: "10:00" })] })]));
  assert.deepEqual(agenda.days[0].posts.map((post) => post.unit.id), ["ok"]);
  assert.deepEqual(agenda.days[0].milestones[0].run.map((post) => post.unit.id), ["ok", "no"]);
});

test("buildAgenda hides not-needed campaigns unless asked, and counts them", () => {
  const p = plan([occasion("needed"), occasion("skip", { promotion: "not-needed", date: "2026-12-04" })]);
  const hidden = buildAgenda(p);
  assert.equal(hidden.notNeededCount, 1);
  assert.deepEqual(hidden.days.flatMap((day) => day.milestones.map((m) => m.key)), ["needed"]);
  const shown = buildAgenda(p, { showNotNeeded: true });
  assert.deepEqual(shown.days.flatMap((day) => day.milestones.map((m) => m.key)), ["needed", "skip"]);
});

test("buildAgenda collects undated campaigns, filters by channel, and narrows to gap campaigns", () => {
  const p = plan([
    occasion("dated", { units: [unit({ id: "x1" }), unit({ id: "nl", channel: "dtc-newsletter" })] }),
    occasion("nodate", { date: null, gaps: [{ code: "no-posts", severity: "danger", message: "No posts" }] }),
    occasion("late", { date: "2026-12-05", gaps: [{ code: "late-start", severity: "warning", message: "Late start" }], units: [unit({ id: "l1", plannedDate: "2026-12-04" })] }),
  ]);
  const agenda = buildAgenda(p, { channel: "dtc-newsletter" });
  assert.deepEqual(agenda.undated.map((m) => m.key), ["nodate"]);
  assert.deepEqual(agenda.days.flatMap((day) => day.posts.map((post) => post.unit.id)), ["nl"]);

  const anyGap = buildAgenda(p, { gapsOnly: true });
  assert.deepEqual(anyGap.days.map((day) => day.date), ["2026-12-04", "2026-12-05"]);
  assert.deepEqual(anyGap.undated.map((m) => m.key), ["nodate"]);
  const noPosts = buildAgenda(p, { gapsOnly: "no-posts" });
  assert.deepEqual(noPosts.days, []);
  assert.deepEqual(noPosts.undated.map((m) => m.key), ["nodate"]);
});

test("buildAgenda lists a unit that covers two campaigns once, under its home campaign", () => {
  const shared = unit({ id: "shared", occasionKey: "home", covers: ["other"] });
  const p = plan([
    { ...occasion("other", { date: "2026-12-09" }), units: [shared] },
    { ...occasion("home", { date: "2026-12-10" }), units: [shared] },
  ]);
  const posts = buildAgenda(p).days.flatMap((day) => day.posts);
  assert.equal(posts.length, 1);
  assert.equal(posts[0].occasion.key, "home");
});

test("agenda view renders day headers, week dividers, rows, the cap, and toggles", () => {
  const units = [unit({ id: "nl", channel: "dtc-newsletter", plannedTime: "12:30", body: "\nSubject: Your seat\nmore" }), unit({ id: "empty", body: "" })];
  for (let i = 0; i < 8; i += 1) units.push(unit({ id: `x${i}`, plannedTime: `09:0${i}` }));
  units.push(unit({ id: "next", plannedDate: "2026-12-08", status: "approved" }));
  const p = plan([occasion("Hireable", { units, gaps: [{ code: "late-start", severity: "danger", message: "late start" }] })]);
  const agenda = buildAgenda(p);
  const toggled = [];
  const doc = fakeDocument();
  const view = createAgendaView(doc, { agenda, expanded: new Set(), renderUnitCard: () => assert.fail("collapsed"), renderCampaignBody: () => assert.fail("collapsed"), onToggle: (key) => toggled.push(key) });

  assert.equal(view.className, "promo-agenda");
  const headers = view.querySelectorAll(".promo-day__header").map((node) => node.textContent);
  assert.deepEqual(headers, ["Wed 2 Dec · today", "Tue 8 Dec · in 6 days"]);
  assert.deepEqual(view.querySelectorAll(".promo-week").map((node) => node.textContent), ["Week of 7 Dec"]);

  const firstDay = view.querySelectorAll(".promo-day")[0];
  const rows = firstDay.querySelectorAll(".promo-row");
  assert.equal(rows.length, DAY_POST_LIMIT);
  assert.equal(rows[0].dataset.unitId, "empty");
  assert.equal(rows[0].querySelector(".promo-row__time").textContent, "any time");
  assert.equal(rows[0].querySelector(".promo-row__copy").textContent, "(No text yet)");
  const more = firstDay.querySelector(".promo-day__more");
  assert.equal(more.textContent, "Show 2 more");
  more.dispatch("click");
  assert.deepEqual(toggled, [dayKey("2026-12-02")]);

  const milestone = firstDay.querySelector(".promo-milestone");
  assert.match(milestone.textContent, /Event/);
  assert.match(milestone.textContent, /10 draft/);
  assert.match(milestone.textContent, /late start/);
  milestone.querySelector(".promo-milestone__line").dispatch("click");
  assert.equal(toggled.at(-1), campaignKey("Hireable"));

  rows[1].querySelector(".promo-row__line").dispatch("click");
  assert.equal(toggled.at(-1), unitKey(rows[1].dataset.unitId));

  view.querySelector(".promo-agenda__earlier").dispatch("click");
  assert.equal(toggled.at(-1), EARLIER_KEY);

  const all = createAgendaView(doc, { agenda, expanded: [dayKey("2026-12-02")], onToggle() {} });
  const allRows = all.querySelectorAll(".promo-day")[0].querySelectorAll(".promo-row");
  assert.equal(allRows.length, 10);
  const nl = allRows.find((row) => row.dataset.unitId === "nl");
  assert.equal(nl.querySelector(".promo-row__copy").textContent, "Subject: Your seat");
  assert.equal(nl.querySelector(".promo-row__icon").textContent, "@");
  assert.equal(nl.querySelector(".promo-row__channel").textContent, "DTC newsletter");
  assert.equal(nl.querySelector(".promo-row__campaign").textContent, "Hireable");
  assert.equal(all.querySelector(".promo-day__more"), null);
});

test("agenda view expands a row into the unit card and a milestone into the campaign body plus its run", () => {
  const p = plan([occasion("c", { units: [unit({ id: "ok", plannedTime: "09:00" }), unit({ id: "gone", status: "rejected", plannedDate: "2026-11-25" })] })]);
  const agenda = buildAgenda(p);
  const doc = fakeDocument();
  const cardCalls = [];
  const view = createAgendaView(doc, {
    agenda,
    expanded: new Set([unitKey("ok"), campaignKey("c")]),
    renderUnitCard: (u, occ, opts) => {
      cardCalls.push([u.id, occ.key, opts.showOccasion]);
      return doc.createElement("article");
    },
    renderCampaignBody: (occ) => {
      const node = doc.createElement("div");
      node.className = "campaign-body";
      node.textContent = `body ${occ.key}`;
      return node;
    },
    onToggle() {},
  });
  const milestone = view.querySelector(".promo-milestone");
  assert.match(milestone.className, /promo-milestone--open/);
  assert.equal(milestone.querySelector(".campaign-body").textContent, "body c");
  const runRows = milestone.querySelectorAll(".promo-row");
  assert.deepEqual(runRows.map((row) => row.dataset.unitId), ["gone", "ok"]);
  assert.match(runRows[0].className, /promo-row--rejected/);
  assert.equal(runRows[0].querySelector(".promo-row__time").textContent, "25 Nov · any time");
  assert.equal(runRows[0].querySelector(".promo-row__line").dataset.key, runKey("c", "gone"));

  const dayRows = view.querySelectorAll(".promo-day")[0].children.filter((node) => (node.className || "").split(" ").includes("promo-row"));
  assert.equal(dayRows.length, 1);
  assert.match(dayRows[0].className, /promo-row--open/);
  assert.equal(dayRows[0].querySelector(".promo-row__line").getAttribute("aria-expanded"), "true");
  assert.ok(dayRows[0].querySelector(".promo-row__body").querySelector("article"));
  assert.deepEqual(cardCalls, [["ok", "c", true]]);
});

test("agenda view shows a No date group and an empty state", () => {
  const doc = fakeDocument();
  const agenda = buildAgenda(plan([occasion("tbd", { date: null })]));
  const view = createAgendaView(doc, { agenda, onToggle() {} });
  const undated = view.querySelector(".promo-day--undated");
  assert.equal(undated.querySelector(".promo-day__header").textContent, "No date");
  assert.match(undated.querySelector(".promo-milestone").textContent, /No posts/);

  const empty = createAgendaView(doc, { agenda: buildAgenda(plan([])), onToggle() {} });
  assert.ok(empty.querySelector(".promo-agenda__empty"));
});

test("agenda rows show the blocked reason on blocked units", () => {
  const p = plan([occasion("Hireable", { units: [unit({ id: "ready", plannedTime: "09:00" }), unit({ id: "stuck", plannedTime: "15:00", body: "", blockedBy: "no text yet" })] })]);
  const agenda = buildAgenda(p);
  const doc = fakeDocument();
  const view = createAgendaView(doc, { agenda, expanded: new Set(), renderUnitCard: () => assert.fail("collapsed"), renderCampaignBody: () => null, onToggle() {} });
  const rows = view.querySelectorAll(".promo-row");
  const stuck = rows.find((row) => row.dataset.unitId === "stuck");
  assert.match(stuck.querySelector(".promo-row__status").textContent, /Blocked: no text yet/);
  const ready = rows.find((row) => row.dataset.unitId === "ready");
  assert.doesNotMatch(ready.querySelector(".promo-row__status").textContent, /Blocked/);
});

test("the row snippet skips a variant heading and shows what the post says", () => {
  assert.equal(firstLine("LinkedIn\nWhen models touch tabular data, a pipeline can fail silently.\n\nX thread 1\nShort."), "When models touch tabular data, a pipeline can fail silently.");
  assert.equal(firstLine("X thread 1\nFirst post"), "First post");
  assert.equal(firstLine("X:\n\nHello"), "Hello");
  assert.equal(firstLine("LinkedIn"), "LinkedIn", "a body that is only a heading still shows something");
  assert.equal(firstLine("LinkedIn is where I post most.\nMore"), "LinkedIn is where I post most.");
  assert.equal(firstLine("\n  Hi everyone,\n"), "Hi everyone,");
  assert.equal(firstLine(""), "");
  assert.equal(firstLine(null), "");
});

test("a row names the channel without its trailing qualifier", () => {
  assert.equal(shortChannelLabel("Alexey's X + LinkedIn (Typefully set)"), "Alexey's X + LinkedIn");
  assert.equal(shortChannelLabel("DTC newsletter (Relay)"), "DTC newsletter");
  assert.equal(shortChannelLabel("DTC Slack"), "DTC Slack");
  assert.equal(shortChannelLabel("(internal)"), "(internal)");
  assert.equal(shortChannelLabel(undefined), "");
});

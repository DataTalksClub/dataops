import test from "node:test";
import assert from "node:assert/strict";
import { createPromotionSurface, hasUnitCopy, isReadyForApproval, promotionReviewCount } from "../src/surfaces/promotion.js";

test("isReadyForApproval excludes blocked units and units without copy", () => {
  assert.equal(isReadyForApproval({ status: "draft", body: "Hello world" }), true);
  assert.equal(isReadyForApproval({ status: "draft", body: "   " }), false);
  assert.equal(isReadyForApproval({ status: "draft" }), false);
  assert.equal(isReadyForApproval({ status: "draft", body: "Hello", blockedBy: "Orin" }), false);
  assert.equal(isReadyForApproval({ status: "approved", body: "Hello" }), false);
  assert.equal(hasUnitCopy({ body: "Post text" }), true);
  assert.equal(hasUnitCopy({ notes: "Inventory note only" }), false);
});

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.open = false;
    this.hidden = false;
    this.value = "";
    this.type = "";
    this.checked = false;
    this.selected = false;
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
  replaceChildren(...nodes) {
    this._text = "";
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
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
    const all = this.querySelectorAll(selector);
    return all[0] || null;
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
  get lastChild() {
    return this.children[this.children.length - 1] || null;
  }
}

function matches(node, selector) {
  if (selector.startsWith(".")) return (node.className || "").split(/\s+/).includes(selector.slice(1));
  if (selector.startsWith("#")) return node.id === selector.slice(1);
  const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attr) {
    const key = attr[1];
    if (key.startsWith("data-")) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return attr[2] === undefined ? node.dataset[camel] !== undefined : node.dataset[camel] === attr[2];
    }
    return attr[2] === undefined ? node.attributes.has(key) : node.attributes.get(key) === attr[2];
  }
  return node.tagName.toLowerCase() === selector.toLowerCase();
}

function fakeDocument() {
  const doc = {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    querySelector: () => null,
  };
  return doc;
}

test("promotion surface shows full copy in Needs approval, keeps chrome in the rail, keeps internal IDs behind the overflow menu, and supports inline edit and notes", async () => {
  const doc = fakeDocument();
  const root = doc.createElement("div");
  const requests = [];
  const longBody = "Line 1: Real post text for Alexey.\n\n" + "A".repeat(260);
  const plan = {
    window: { from: "2026-11-18", to: "2027-03-02", today: "2026-12-02", leadDays: 10 },
    viewer: { owner: true },
    channels: [{ id: "alexey-social", label: "Alexey's X + LinkedIn (Typefully set)" }],
    gaps: [{ code: "late-start", severity: "danger", occasionKey: "standalone:1", title: "Hireable With AI", date: "2026-12-02", message: "Late start" }],
    occasions: [
      {
        key: "standalone:1",
        title: "Hireable With AI sessions",
        date: "2026-12-02",
        daysToGo: 0,
        kind: "launch",
        kindLabel: "Launch",
        promotion: "required",
        gaps: [],
        counts: { draft: 2, approved: 0, rejected: 0, scheduled: 0, published: 0 },
        units: [
          {
            id: "u-ready",
            occasionKey: "standalone:1",
            channel: "alexey-social",
            title: "Post: Hireable With AI sessions",
            body: longBody,
            notes: "Inventory HWA-01: internal note",
            plannedDate: "2026-12-02",
            status: "draft",
            origin: { type: "custom" },
            comments: [{ id: "c1", by: "alexey", at: "2026-12-02T16:00:00Z", body: "Tighten CTA" }],
            version: 1,
          },
          {
            id: "u-empty",
            occasionKey: "standalone:1",
            channel: "alexey-social",
            title: "Follow-up without copy",
            notes: "Inventory HWA-02: Posts file not found",
            plannedDate: "2026-12-03",
            status: "draft",
            origin: { type: "custom" },
            version: 1,
          },
        ],
      },
    ],
  };

  let activeRoute = { path: "/promotion", params: new URLSearchParams({ view: "review" }) };
  const navigations = [];
  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => activeRoute,
    navigateCanonicalWorkspace: (path, params = {}) => {
      navigations.push(path);
      activeRoute = { path, params: new URLSearchParams(params) };
    },
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    request: async (url, options = {}) => {
      requests.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      if (url === "/api/promotion/plan") return plan;
      return { unit: plan.occasions[0].units[0] };
    },
  });

  await surface.renderPromotionSurface();

  // Needs approval view only shows u-ready (not u-empty)
  const cards = root.querySelectorAll(".promo-unit");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].dataset.unitId, "u-ready");

  // Full body is shown without 220-char truncation
  const copy = cards[0].querySelector(".promo-unit__copy");
  assert.equal(copy.textContent, longBody);

  // Two-column anatomy: muted internal title + preview in main, chrome in rail
  const main = cards[0].querySelector(".promo-unit__main");
  const rail = cards[0].querySelector(".promo-unit__rail");
  assert.ok(main.querySelector(".promo-preview"));
  assert.equal(main.querySelector(".promo-unit__copy"), copy);
  const title = main.querySelector(".promo-unit__title");
  assert.equal(title.tagName, "H3");
  assert.equal(title.textContent, "Post: Hireable With AI sessions");
  // Only the preview's own X | LinkedIn toggle may put buttons in the main column
  const actionLabels = ["Approve", "Request changes", "Edit", "Comment", "Reject", "Copy to…"];
  assert.deepEqual(main.querySelectorAll("button").filter((b) => actionLabels.includes(b.textContent)), []);
  const railButtons = rail.querySelector(".promo-unit__actions").querySelectorAll("button").map((b) => b.textContent);
  assert.deepEqual(railButtons, ["Approve", "Request changes", "Edit", "Copy link"]);
  assert.ok(rail.querySelector(".promo-unit__comments"));

  // Internal metadata shows as a muted Note in the rail, with no Details disclosure
  assert.equal(cards[0].querySelector(".promo-unit__details"), null);
  assert.match(rail.querySelector(".promo-unit__note").textContent, /Inventory HWA-01: internal note/);

  // Internal identifiers stay off the card; the overflow menu copies the unit ID
  assert.doesNotMatch(cards[0].textContent, /u-ready/);
  assert.doesNotMatch(cards[0].textContent, /standalone:1/);
  const more = rail.querySelector(".promo-unit__more");
  const moreTrigger = more.querySelector(".promo-unit__more-trigger");
  assert.equal(moreTrigger.getAttribute("aria-label"), "More");
  const menu = more.querySelector(".dk-menu");
  assert.equal(menu.hidden, true);
  moreTrigger.dispatch("click");
  assert.equal(menu.hidden, false);
  const copied = [];
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => copied.push(text) } },
  });
  try {
    menu.querySelectorAll("button").find((b) => b.textContent === "Copy unit ID").dispatch("click");
    await new Promise((r) => setTimeout(r, 0));
  } finally {
    if (navigatorDescriptor) Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else delete globalThis.navigator;
  }
  assert.deepEqual(copied, ["u-ready"]);

  // Existing comment is visible
  assert.match(root.querySelector(".promo-unit__comments").textContent, /Tighten CTA/);

  // Inline Edit submits PATCH and demotes Approve to secondary while open
  const approveBefore = root.querySelector(".promo-unit").querySelectorAll("button").find((b) => b.textContent === "Approve");
  assert.match(approveBefore.className, /dk-button--primary/);
  const editBtn = root.querySelector(".promo-unit").querySelectorAll("button").find((b) => b.textContent === "Edit");
  editBtn.dispatch("click");
  const approveWhileEditing = root.querySelector(".promo-unit").querySelectorAll("button").find((b) => b.textContent === "Approve");
  assert.match(approveWhileEditing.className, /dk-button--secondary/);
  const editorForm = root.querySelector(".promo-unit__main").querySelector(".promo-unit__inline-form");
  assert.equal(root.querySelector(".promo-unit__main").querySelector(".promo-preview"), null);
  const textarea = editorForm.querySelector("textarea");
  textarea.value = "Updated post copy";
  editorForm.dispatch("submit");
  await new Promise((r) => setTimeout(r, 0));
  const patchReq = requests.find((r) => r.method === "PATCH");
  assert.equal(patchReq.url, "/api/promotion/units/u-ready");
  assert.equal(patchReq.body.body, "Updated post copy");

  // The "Add a note…" input submits POST /comments
  const commentForm = root.querySelector(".promo-unit__add-note");
  commentForm.querySelector("input").value = "Looks good after edit";
  commentForm.dispatch("submit");
  await new Promise((r) => setTimeout(r, 0));
  const commentReq = requests.find((r) => r.url === "/api/promotion/units/u-ready/comments");
  assert.equal(commentReq.method, "POST");
  assert.equal(commentReq.body.body, "Looks good after edit");

  // The tabs are links: /promotion is Schedule, /promotion?view=review is Review.
  const tabs = root.querySelectorAll(".dk-tab");
  assert.equal(tabs[0].textContent, "Schedule");
  assert.equal(tabs[0].href, "/promotion");
  assert.equal(tabs[1].href, "/promotion?view=review");
  assert.equal(tabs[1].getAttribute("aria-current"), "page");
  assert.equal(tabs[0].getAttribute("aria-current"), null);
  tabs[0].dispatch("click");
  assert.deepEqual(navigations, ["/promotion"]);
  await surface.renderPromotionSurface();
  // Schedule is the agenda; a post row expands into the full unit card.
  assert.ok(root.querySelector(".promo-agenda"));
  assert.equal(root.querySelectorAll(".promo-unit").length, 0);
  const emptyRow = root.querySelector("[data-unit-id=\"u-empty\"]");
  assert.match(emptyRow.textContent, /No text yet/);
  emptyRow.querySelector("button").dispatch("click");
  const occCards = root.querySelectorAll(".promo-unit");
  assert.equal(occCards.length, 1);
  assert.match(occCards[0].querySelector(".promo-unit__empty").textContent, /No text yet/);
});

test("nav badge counts ready drafts once each, not coverage gaps", () => {
  const ready = { id: "a", status: "draft", body: "Copy" };
  const plan = {
    gaps: [{ severity: "danger" }, { severity: "danger" }],
    occasions: [
      { units: [ready, { id: "b", status: "draft" }, { id: "c", status: "approved", body: "x" }] },
      { units: [ready, { id: "d", status: "draft", body: "y", blockedBy: "Orin" }] },
    ],
  };
  assert.equal(promotionReviewCount(plan), 1);
  assert.equal(promotionReviewCount(null), 0);
});

test("Needs approval lists Revised, New drafts, then a collapsed Waiting on Mira; request changes and save-and-approve hit the API", async () => {
  const doc = fakeDocument();
  const root = doc.createElement("div");
  const requests = [];
  const unit = (id, extra) => ({
    id,
    occasionKey: "standalone:1",
    channel: "alexey-social",
    title: `Post ${id}`,
    body: `Copy for ${id}`,
    plannedDate: "2026-12-04",
    status: "draft",
    origin: { type: "custom" },
    version: 2,
    ...extra,
  });
  const plan = {
    window: { today: "2026-12-02" },
    viewer: { owner: true },
    channels: [{ id: "alexey-social", label: "Alexey LinkedIn" }],
    gaps: [],
    occasions: [
      {
        key: "standalone:1",
        title: "Hireable With AI",
        date: "2026-12-05",
        daysToGo: 3,
        kind: "launch",
        promotion: "required",
        gaps: [],
        counts: {},
        units: [
          unit("fresh"),
          unit("revised", { changeRequest: { by: "alexey", at: "2026-12-01T08:00:00Z", body: "Shorter", previous: { body: "Long old copy" }, revisedAt: "2026-12-02T08:00:00Z" } }),
          unit("waiting", { status: "changes-requested", changeRequest: { by: "alexey", at: "2026-12-01T09:00:00Z", body: "Mention the date", previous: { body: "x" } } }),
        ],
      },
    ],
  };
  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => ({ path: "/promotion", params: new URLSearchParams({ view: "review" }) }),
    navigateCanonicalWorkspace: () => {},
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    request: async (url, options = {}) => {
      requests.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      if (url === "/api/promotion/plan") return plan;
      if (options.method === "PATCH") return { unit: { ...plan.occasions[0].units[0], version: 3, status: "draft" } };
      return { unit: plan.occasions[0].units[0] };
    },
  });
  await surface.renderPromotionSurface();

  const sections = root.querySelectorAll("[data-review-section]");
  assert.deepEqual(sections.map((section) => section.dataset.reviewSection), ["revised", "fresh", "waiting"]);
  assert.equal(sections[0].querySelector("h2").textContent, "Revised · 1");
  assert.equal(sections[1].querySelector("h2").textContent, "New drafts · 1");
  assert.equal(sections[2].tagName, "DETAILS");
  assert.equal(sections[2].open, false);
  assert.equal(sections[2].querySelector("h2").textContent, "Waiting on Mira · 1");
  assert.equal(sections[0].querySelector(".promo-unit").dataset.unitId, "revised");
  assert.equal(sections[2].querySelector(".promo-unit").dataset.unitId, "waiting");
  // The tab counts work waiting on Alexey: revised plus new drafts.
  assert.equal(root.querySelectorAll(".dk-tab")[1].querySelector(".dk-count").textContent, "2");

  // Request changes: the inline form POSTs {version, body}.
  const freshCard = () => root.querySelector("[data-review-section=\"fresh\"]").querySelector(".promo-unit");
  freshCard().querySelectorAll("button").find((b) => b.textContent === "Request changes").dispatch("click");
  const requestForm = freshCard().querySelector(".promo-unit__inline-form--request");
  requestForm.querySelector("textarea").value = "Shorter hook";
  requestForm.dispatch("submit");
  await new Promise((r) => setTimeout(r, 0));
  const requestReq = requests.find((r) => r.url === "/api/promotion/units/fresh/request-changes");
  assert.equal(requestReq.method, "POST");
  assert.deepEqual(requestReq.body, { version: 2, body: "Shorter hook" });

  // Save and approve: PATCH, then approve the version the PATCH returned.
  freshCard().querySelectorAll("button").find((b) => b.textContent === "Edit").dispatch("click");
  const editForm = freshCard().querySelector(".promo-unit__inline-form--edit");
  editForm.querySelector("textarea").value = "Better copy";
  editForm.querySelectorAll("button").find((b) => b.textContent === "Save and approve").dispatch("click");
  await new Promise((r) => setTimeout(r, 0));
  const tail = requests.slice(-3).map((r) => `${r.method} ${r.url}`);
  assert.deepEqual(tail, ["PATCH /api/promotion/units/fresh", "POST /api/promotion/units/fresh/approve", "GET /api/promotion/plan"]);
  assert.equal(requests.at(-3).body.body, "Better copy");
  assert.deepEqual(requests.at(-2).body, { version: 3 });
});

function schedulePlan() {
  const unit = (id, occasionKey, plannedDate, extra = {}) => ({
    id,
    occasionKey,
    channel: "li",
    title: `Post ${id}`,
    body: `Copy for ${id}`,
    plannedDate,
    status: "approved",
    origin: { type: "custom" },
    version: 1,
    ...extra,
  });
  const occasion = (key, title, date, units, extra = {}) => ({
    key,
    title,
    date,
    kind: "launch",
    kindLabel: "Launch",
    promotion: "required",
    gaps: [],
    counts: {},
    units,
    ...extra,
  });
  return {
    window: { from: "2026-11-18", to: "2027-03-02", today: "2026-12-02" },
    viewer: { owner: true },
    channels: [{ id: "li", label: "Alexey LinkedIn" }, { id: "x", label: "Alexey X" }],
    gaps: [],
    occasions: [
      occasion("past", "Past webinar", "2026-11-25", [unit("u-past", "past", "2026-11-24")]),
      occasion("launch", "Hireable With AI", "2026-12-05", [
        unit("u1", "launch", "2026-12-03", { status: "draft", plannedTime: "09:00" }),
        unit("u2", "launch", "2026-12-04", { channel: "x" }),
      ]),
      occasion("course", "ML Zoomcamp launch", "2026-12-07", [], {
        gaps: [{ code: "no-posts", severity: "danger", message: "No posts, 5 days to go" }],
      }),
      occasion("quiet", "Internal sync", "2026-12-10", [], { promotion: "not-needed" }),
    ],
  };
}

function mountSchedule(path, params = {}, mutate = () => {}) {
  const doc = fakeDocument();
  const root = doc.createElement("div");
  const plan = schedulePlan();
  mutate(plan);
  const requests = [];
  const navigations = [];
  const scrolled = [];
  let activeRoute = { path, params: new URLSearchParams(params) };
  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => activeRoute,
    navigateCanonicalWorkspace: (nextPath, nextParams = {}) => {
      navigations.push({ path: nextPath, params: { ...nextParams } });
      activeRoute = { path: nextPath, params: new URLSearchParams(nextParams) };
    },
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    request: async (url) => {
      requests.push(url);
      return plan;
    },
  });
  FakeElement.prototype.scrollIntoView = function scrollIntoView() {
    scrolled.push(this);
  };
  return { root, surface, requests, navigations, scrolled };
}

const flush = () => new Promise((r) => setTimeout(r, 0));
const milestoneKeys = (root) => root.querySelectorAll(".promo-milestone").map((node) => node.dataset.occasionKey);

test("Schedule: Schedule | Review tabs, Agenda | Month, only the Channel filter, no subtitle or Upcoming/Recent headers", async () => {
  const { root, surface } = mountSchedule("/promotion");
  await surface.renderPromotionSurface();

  const tabs = root.querySelector("nav").querySelectorAll(".dk-tab");
  assert.deepEqual(tabs.map((tab) => tab.href), ["/promotion", "/promotion?view=review"]);
  assert.equal(tabs[0].getAttribute("aria-current"), "page");
  assert.equal(tabs[1].textContent, "Review 1");

  const modes = root.querySelector(".promo-modes").querySelectorAll(".dk-tab");
  assert.deepEqual(modes.map((mode) => [mode.textContent, mode.href]), [["Agenda", "/promotion"], ["Month", "/promotion?view=month"]]);
  assert.equal(modes[0].getAttribute("aria-pressed"), "true");

  const selects = root.querySelectorAll("select");
  assert.deepEqual(selects.map((select) => select.getAttribute("aria-label")), ["Channel"]);
  assert.doesNotMatch(root.textContent, /Ready with text only|Only campaigns with gaps|All statuses|Upcoming ·|Recent ·|By campaign/);
  assert.equal(root.querySelector(".dk-page-header__subtitle"), null);
  assert.equal(root.querySelector(".promo-occasion"), null);

  // The agenda starts today: the past campaign stays behind "Earlier".
  assert.ok(root.querySelector(".promo-agenda"));
  assert.deepEqual(milestoneKeys(root), ["launch", "course"]);

  // The Channel filter narrows the posts.
  assert.deepEqual(root.querySelectorAll(".promo-row").map((row) => row.dataset.unitId), ["u1", "u2"]);
  selects[0].value = "x";
  selects[0].dispatch("change");
  assert.deepEqual(root.querySelectorAll(".promo-row").map((row) => row.dataset.unitId), ["u2"]);
});

test("Schedule strips: to review links to Review, no posts filters with a removable chip, and the not-needed toggle", async () => {
  const { root, surface, navigations } = mountSchedule("/promotion");
  await surface.renderPromotionSurface();

  const review = root.querySelector("[data-strip=\"review\"]");
  assert.equal(review.textContent, "1 to review →");
  assert.equal(review.href, "/promotion?view=review");
  review.dispatch("click");
  assert.deepEqual(navigations.at(-1), { path: "/promotion", params: { view: "review" } });
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".promo-strips"), null);
  assert.equal(root.querySelector(".promo-modes"), null);

  root.querySelectorAll(".dk-tab")[0].dispatch("click");
  await surface.renderPromotionSurface();
  const gaps = root.querySelector("[data-strip=\"no-posts\"]");
  assert.equal(gaps.textContent, "1 campaign has no posts");
  gaps.dispatch("click");
  assert.deepEqual(milestoneKeys(root), ["course"]);
  assert.equal(root.querySelectorAll(".promo-row").length, 0);
  const chip = root.querySelector("[data-strip=\"gap-filter\"]");
  assert.match(chip.textContent, /Campaigns with no posts/);
  assert.equal(root.querySelector("[data-strip=\"no-posts\"]"), null);
  chip.querySelector("button").dispatch("click");
  assert.deepEqual(milestoneKeys(root), ["launch", "course"]);
  assert.equal(root.querySelector("[data-strip=\"gap-filter\"]"), null);

  const toggle = root.querySelector("[data-strip=\"not-needed\"]");
  assert.equal(root.querySelector(".promo-strips__label-long").textContent, "Show campaigns without promotion (1)");
  // A phone shows the short label instead (CSS swaps the spans).
  assert.equal(root.querySelector(".promo-strips__label-short").textContent, "Show unpromoted (1)");
  toggle.checked = true;
  toggle.dispatch("change");
  assert.deepEqual(milestoneKeys(root), ["launch", "course", "quiet"]);
});

test("Month: ?view=month selects it, paging refetches /plan?from&to, and a chip opens the agenda at that day with the unit expanded", async () => {
  const { root, surface, requests, navigations, scrolled } = mountSchedule("/promotion", { view: "month" });
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".promo-agenda"), null);
  assert.equal(root.querySelector(".promo-month").dataset.month, "2026-12");
  assert.equal(root.querySelector(".promo-modes").querySelectorAll(".dk-tab")[1].getAttribute("aria-pressed"), "true");

  const step = (label) => root.querySelectorAll("button").find((b) => b.getAttribute("aria-label") === label);
  step("Next month").dispatch("click");
  await flush();
  assert.equal(requests.at(-1), "/api/promotion/plan?from=2026-12-28&to=2027-01-31");
  assert.equal(root.querySelector(".promo-month").dataset.month, "2027-01");
  step("Previous month").dispatch("click");
  await flush();
  assert.equal(requests.at(-1), "/api/promotion/plan?from=2026-11-30&to=2027-01-03");
  assert.equal(root.querySelector(".promo-month").dataset.month, "2026-12");

  root.querySelector("[data-date=\"2026-12-07\"]").dispatch("click");
  assert.deepEqual(navigations.at(-1), { path: "/promotion", params: { day: "2026-12-07" } });

  root.querySelector(".promo-month").querySelector("[data-unit-id=\"u1\"]").dispatch("click");
  assert.deepEqual(navigations.at(-1), { path: "/promotion", params: { day: "2026-12-03", unit: "u1" } });
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".promo-month"), null);
  const row = root.querySelector(".promo-agenda").querySelector("[data-unit-id=\"u1\"]");
  assert.match(row.className, /promo-row--open/);
  assert.equal(row.querySelector(".promo-unit").dataset.unitId, "u1");
  assert.equal(scrolled.at(-1), row);

  // The Agenda link goes back to the plain address.
  root.querySelector(".promo-modes").querySelectorAll(".dk-tab")[0].dispatch("click");
  assert.deepEqual(navigations.at(-1), { path: "/promotion", params: {} });
});

test("?campaign expands that milestone (revealing the past when needed) and scrolls to it; ?occasion is not read", async () => {
  const { root, surface, scrolled } = mountSchedule("/promotion", { campaign: "past" });
  await surface.renderPromotionSurface();
  const milestone = root.querySelector("[data-occasion-key=\"past\"]");
  assert.match(milestone.className, /promo-milestone--open/);
  assert.equal(scrolled.at(-1), milestone);
  assert.match(root.querySelector(".promo-agenda__earlier").textContent, /Hide earlier/);
  assert.match(milestone.textContent, /Copy for u-past/);

  const legacy = mountSchedule("/promotion", { occasion: "launch" });
  await legacy.surface.renderPromotionSurface();
  assert.equal(legacy.root.querySelector(".promo-milestone--open"), null);
  assert.equal(legacy.root.querySelector(".promo-row--open"), null);
});

test("?day without a unit scrolls to that day", async () => {
  const { root, surface, scrolled } = mountSchedule("/promotion", { day: "2026-12-04" });
  await surface.renderPromotionSurface();
  assert.equal(scrolled.at(-1), root.querySelector(".promo-agenda").querySelector("[data-date=\"2026-12-04\"]"));
  assert.equal(root.querySelector(".promo-row--open"), null);
});

test("?unit alone (no day) expands that post in the agenda and scrolls to it", async () => {
  const { root, surface, scrolled } = mountSchedule("/promotion", { unit: "u2" });
  await surface.renderPromotionSurface();
  const open = root.querySelector(".promo-row--open");
  assert.equal(open.dataset.unitId, "u2");
  assert.equal(scrolled.at(-1), open);
  assert.equal(root.querySelector(".promo-linked-pin"), null);
});

test("?unit reveals a past post under Earlier", async () => {
  const { root, surface, scrolled } = mountSchedule("/promotion", { unit: "u-past" });
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".promo-row--open").dataset.unitId, "u-past");
  assert.equal(scrolled.at(-1).dataset.unitId, "u-past");
});

test("?unit for a standalone occasion's undated unit pins it above the agenda", async () => {
  const withStandalone = (plan) => {
    plan.occasions.push({
      key: "standalone:speaker-topics",
      title: "Speaker topics",
      date: null,
      kind: "standalone",
      kindLabel: "Standalone",
      promotion: "required",
      gaps: [],
      counts: {},
      units: [{ id: "u-solo", occasionKey: "standalone:speaker-topics", channel: "li", title: "Solo post", body: "Solo copy", status: "draft", version: 1, origin: { type: "custom" } }],
    });
  };
  const { root, surface, scrolled } = mountSchedule("/promotion", { unit: "u-solo" }, withStandalone);
  await surface.renderPromotionSurface();
  const pin = root.querySelector(".promo-linked-pin");
  assert.match(pin.textContent, /Solo copy/);
  assert.equal(scrolled.at(-1).dataset.unitId, "u-solo");
  assert.match(pin.querySelector(".promo-unit__copy-link").textContent, /Copy link/);
});

test("?unit for an unknown id shows a not-found note instead of failing silently", async () => {
  const { root, surface } = mountSchedule("/promotion", { unit: "nope" });
  await surface.renderPromotionSurface();
  assert.match(root.querySelector(".promo-linked-pin").textContent, /not found/);
});

test("?unit for a draft with a stale blocker shows Approve and the reason, and Clear blocker PATCHes blockedBy to null", async () => {
  const doc = fakeDocument();
  const root = doc.createElement("div");
  const blocked = {
    id: "u-stuck",
    occasionKey: "launch",
    channel: "li",
    title: "Prompt Injection post",
    body: "Copy for u-stuck",
    plannedDate: "2026-12-03",
    plannedTime: "09:00",
    status: "draft",
    blockedBy: "Superseded by the combined AISHL post",
    origin: { type: "custom" },
    version: 4,
  };
  const plan = schedulePlan();
  plan.occasions[1].units.push(blocked);
  const requests = [];
  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => ({ path: "/promotion", params: new URLSearchParams({ unit: "u-stuck" }) }),
    navigateCanonicalWorkspace() {},
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    request: async (url, options = {}) => {
      requests.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      if (url === "/api/promotion/plan") return plan;
      if (requests.at(-1).method === "PATCH") Object.assign(blocked, { version: blocked.version + 1, blockedBy: undefined });
      return { unit: blocked };
    },
  });
  FakeElement.prototype.scrollIntoView = function scrollIntoView() {};
  await surface.renderPromotionSurface();

  const card = () => root.querySelector("[data-unit-id=\"u-stuck\"]");
  const buttons = () => card().querySelector(".promo-unit__actions").querySelectorAll("button").map((b) => b.textContent);
  // Blocked drafts stay out of the review count, but the card itself never hides Approve.
  assert.match(root.querySelector('[data-strip="review"]').textContent, /^1 to review/);
  assert.deepEqual(buttons(), ["Approve", "Request changes", "Edit", "Copy link"]);
  assert.match(card().querySelector(".promo-unit__badges").textContent, /Draft · blocked/);
  assert.equal(card().querySelector(".promo-unit__blocker-reason").textContent, "Superseded by the combined AISHL post");
  assert.equal(card().querySelector(".promo-unit__blocker-hint").textContent, "Not in Review until the blocker is cleared. Approving clears it too.");

  // Clear blocker: the unit keeps its status and loses the blocker.
  card().querySelector(".promo-unit__clear-blocker").dispatch("click");
  await flush();
  assert.deepEqual(requests.slice(-2).map((r) => `${r.method} ${r.url}`), ["PATCH /api/promotion/units/u-stuck", "GET /api/promotion/plan"]);
  assert.deepEqual(requests.at(-2).body, { version: 4, blockedBy: null });
  assert.equal(card().querySelector(".promo-unit__blocker"), null);
  assert.match(card().querySelector(".promo-unit__badges").textContent, /Draft · awaiting Alexey/);
  assert.deepEqual(buttons(), ["Approve", "Request changes", "Edit", "Copy link"]);
  assert.match(root.querySelector(".promo-status").textContent, /Cleared the blocker on “Prompt Injection post”/);

  // Approve posts the version the Clear produced.
  card().querySelector(".promo-unit__approve").dispatch("click");
  await flush();
  assert.deepEqual(requests.slice(-2).map((r) => `${r.method} ${r.url}`), ["POST /api/promotion/units/u-stuck/approve", "GET /api/promotion/plan"]);
  assert.deepEqual(requests.at(-2).body, { version: 5 });
});

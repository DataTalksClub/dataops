import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";
import {
  campaignOptions,
  createPromotionSurface,
  goingOutThisWeek,
  leadText,
  promotionReviewCount,
  queueGroups,
  unitStatus,
  upcomingGroups,
} from "../src/surfaces/promotion.js";

const TODAY = "2026-12-03"; // a Thursday; Sunday is 2026-12-06

function unit(id, extra = {}) {
  return {
    id,
    occasionKey: "card:ws",
    channel: "alexey-social",
    title: `Post ${id}`,
    body: `Copy for ${id}`,
    plannedDate: "2026-12-08",
    plannedTime: "15:00",
    status: "draft",
    origin: { type: "custom" },
    versions: [],
    version: 1,
    ...extra,
  };
}

function makePlan(units = null) {
  const list = units || [
    unit("later", { plannedDate: "2026-12-20" }),
    unit("week", { plannedDate: "2026-12-05", occasionKey: "standalone:x" }),
    unit("soon", { plannedDate: "2026-12-04", plannedTime: "09:00" }),
    unit("revised", { plannedDate: "2026-12-10", changeRequest: { by: "a", at: "2026-12-02T10:00:00Z", body: "Shorter", previous: { title: "t" }, revisedAt: "2026-12-03T07:00:00Z" } }),
    unit("blocked", { blockedBy: "Orin" }),
    unit("empty", { body: "" }),
    unit("note", { channel: "other" }),
    unit("approved", { status: "approved", plannedDate: "2026-12-05" }),
    unit("rejected", { status: "rejected", plannedDate: "2026-12-05" }),
  ];
  return {
    window: { today: TODAY },
    viewer: { owner: true },
    occasions: [
      { key: "card:ws", kind: "aishl-workshop", title: "Prompt Injection", date: "2026-12-09", units: list.filter((u) => u.occasionKey === "card:ws") },
      { key: "standalone:x", kind: "other", title: "Standalone", date: null, units: list.filter((u) => u.occasionKey === "standalone:x") },
    ],
  };
}

test("the queue holds ready drafts only, revised first, then by date, in groups", () => {
  const plan = makePlan();
  const { groups, items } = queueGroups(plan);
  assert.deepEqual(items.map(({ unit: u }) => u.id), ["revised", "soon", "week", "later"]);
  assert.deepEqual(groups.map((g) => [g.label, g.items.map(({ unit: u }) => u.id)]), [
    ["Back from Mira, check again", ["revised"]],
    ["Today and tomorrow", ["soon"]],
    ["This week", ["week"]],
    ["Later", ["later"]],
  ]);
  assert.equal(groups[0].hint, "You asked for changes; Mira rewrote these");
  assert.equal(promotionReviewCount(plan), 4);
});

test("the campaign filter narrows the queue; an occasion of kind other is no campaign", () => {
  const plan = makePlan();
  assert.deepEqual(queueGroups(plan, { campaign: "none" }).items.map(({ unit: u }) => u.id), ["week"]);
  assert.deepEqual(queueGroups(plan, { campaign: "card:ws" }).items.map(({ unit: u }) => u.id), ["revised", "soon", "later"]);
  assert.deepEqual(campaignOptions(plan), [
    { key: "card:ws", name: "Prompt Injection", date: "2026-12-09", count: 3 },
    { key: "none", name: "No campaign", date: "", count: 1 },
  ]);
});

test("going out this week counts live posts from today to Sunday", () => {
  assert.equal(goingOutThisWeek(makePlan()), 3); // soon, week, approved
});

test("lead text names the distance to the event", () => {
  const occasion = { kind: "aishl-workshop", date: "2026-12-09" };
  assert.equal(leadText({ plannedDate: "2026-12-08" }, occasion), "1 day before the workshop");
  assert.equal(leadText({ plannedDate: "2026-12-09" }, occasion), "day of the workshop");
  assert.equal(leadText({ plannedDate: "2026-12-12" }, occasion), "3 days after the workshop");
  assert.equal(leadText({ plannedDate: "2026-12-12" }, { kind: "other", date: "2026-12-09" }), "");
});

function mount({ plan = makePlan(), params = {}, owner = true, preferences = undefined, failPosts = false } = {}) {
  plan.viewer = { owner };
  const root = new FakeElement("div");
  const doc = new FakeDocument(root);
  const requests = [];
  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => ({ path: "/content", params: new URLSearchParams(params) }),
    navigateCanonicalWorkspace: () => {},
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    undoMs: 20,
    request: async (url, options = {}) => {
      requests.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      if (url === "/api/promotion/plan") return plan;
      if (url === "/api/me/preferences" && !options.method) return { preferences };
      if (failPosts && options.method === "POST") throw new Error("version_conflict");
      return { unit: {} };
    },
  });
  return { root, doc, surface, requests, plan };
}

// The rows of the "Needs you" section (the review queue), not the quiet rest.
const queued = (root) => root.querySelectorAll(".promo-queue__item").filter((n) => !n.className.includes("--quiet"));
const quiet = (root) => root.querySelectorAll(".promo-queue__item--quiet");
const selected = (root) => root.querySelector(".promo-queue__item[aria-current]")?.dataset.id;
const press = (doc, key) => doc.dispatch("keydown", { key, target: { tagName: "BODY" } });
// The Typefully sync runs on load for owners; it is not one of the post actions under test.
const mutations = (requests) => requests.filter((r) => r.method !== "GET" && r.url !== "/api/promotion/typefully/sync");

test("the page header, the grouped list and the detail head", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".dk-page-header__title").textContent, "Content queue");
  assert.match(root.querySelector(".promo-queue__subtitle").textContent, /^4 to review · 3 going out this week/);
  assert.ok(root.querySelector(".promo-queue__subtitle .promo-campaign-filter__input"));
  assert.deepEqual(root.querySelectorAll(".promo-queue__group").map((g) => g.dataset.group), ["revised", "soon", "week", "later", "day-2026-12-05", "day-2026-12-08"]);
  assert.deepEqual(root.querySelectorAll(".promo-queue__section").map((g) => g.textContent), ["Needs you4", "Coming up"]);
  assert.equal(selected(root), "revised");
  assert.equal(root.querySelector(".promo-queue__title").textContent, "Prompt Injection");
  assert.match(root.querySelector(".promo-queue__ctx").textContent, /Thu 10 Dec, 15:00/);
  // A long name is cut with an ellipsis; the tooltips keep the full text.
  assert.equal(root.querySelector(".promo-queue__title").title, "Prompt Injection");
  assert.equal(root.querySelector(".promo-queue__lead").textContent, "1 day after the workshop");
  assert.equal(root.querySelector(".promo-queue__lead").title, "1 day after the workshop");
  assert.equal(root.querySelector(".promo-queue__pos").textContent, "1 of 4");
  // No schedule views and no tabs in the header.
  assert.equal(root.querySelector(".promo-modes"), null);
  assert.equal(root.querySelector(".dk-page-header .dk-tabs"), null);
});

test("?post= opens that post, even one that is not in the queue", async () => {
  const { root, surface } = mount({ params: { post: "approved" } });
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".promo-desk").dataset.unitId, "approved");
  assert.equal(root.querySelector(".promo-queue__pos").textContent, "Not in the queue");
  assert.equal(root.querySelector('[data-act="approve"]'), null);
});

test("Move back to review posts /reopen with the version and keeps the post in focus", async () => {
  const { root, surface, requests } = mount({ params: { post: "rejected" } });
  await surface.renderPromotionSurface();
  await root.querySelector('.promo-queue__foot [data-act="reopen"]').click();
  await nextTicks(4);
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/rejected/reopen", method: "POST", body: { version: 1 } }]);
  assert.equal(root.querySelector(".promo-desk").dataset.unitId, "rejected");
  assert.ok(requests.filter((r) => r.url === "/api/promotion/plan").length >= 2, "reloads the plan");
});

test("?campaign= preselects the filter", async () => {
  const { root, surface } = mount({ params: { campaign: "none" } });
  await surface.renderPromotionSurface();
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["week"]);
  assert.equal(root.querySelector(".promo-campaign-filter__input").value, "No campaign");
  assert.ok(root.querySelector(".promo-campaign-filter__clear"));
});

test("the campaign combobox filters as you type and picks with the keyboard", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  const input = root.querySelector(".promo-campaign-filter__input");
  await input.dispatch("focus");
  assert.equal(root.querySelectorAll(".dk-tag-input__option").length, 2);
  input.value = "prompt";
  await input.dispatch("input");
  const options = root.querySelectorAll(".dk-tag-input__option");
  assert.equal(options.length, 1);
  assert.match(options[0].textContent, /Prompt Injection.*Wed 9 Dec · 3/);
  await input.dispatch("keydown", { key: "Enter" });
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["revised", "soon", "later"]);
  assert.deepEqual(quiet(root).map((n) => n.dataset.id), ["approved", "blocked", "empty"]);
  // Esc resets to all campaigns.
  await root.querySelector(".promo-campaign-filter__input").dispatch("keydown", { key: "Escape" });
  assert.equal(queued(root).length, 4);
});

test("Approve goes to the server at once and moves on, with no toast", async () => {
  const { root, doc, surface, requests } = mount();
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector('[data-act="back"]').disabled, true);
  await press(doc, "a");
  assert.equal(selected(root), "soon");
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/revised/approve", method: "POST", body: { version: 1 } }]);
  assert.equal(root.querySelector("[data-promo-toast]").hidden, true);
  assert.equal(root.querySelector('[data-act="undo"]'), null);
});

test("Back (Z or the bar button) reopens the posts acted on, last first", async () => {
  const { root, doc, surface } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "x"); // revised
  await press(doc, "a"); // soon
  assert.equal(selected(root), "week");
  await press(doc, "z");
  assert.equal(selected(root), "soon");
  const back = root.querySelector('[data-act="back"]');
  assert.equal(back.title, "Back to the last post (Z)");
  await back.click();
  assert.equal(selected(root), "revised");
  assert.equal(root.querySelector('[data-act="back"]').disabled, true);
});

test("a failed action says so in a toast", async () => {
  const { root, doc, surface } = mount({ failPosts: true });
  await surface.renderPromotionSurface();
  await press(doc, "a");
  const toast = root.querySelector("[data-promo-toast]");
  assert.equal(toast.hidden, false);
  assert.match(toast.textContent, /Could not approve “Post revised”: version_conflict/);
});

test("J and K step through the queue", async () => {
  const { root, doc, surface } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "j");
  assert.equal(selected(root), "soon");
  await press(doc, "k");
  await press(doc, "k");
  assert.equal(selected(root), "later");
});

test("Request changes turns the bottom bar into a composer with quick phrases; Send for review goes to Mira", async () => {
  const { root, doc, surface, requests } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "r");
  const form = root.querySelector(".promo-queue__foot .promo-desk__bar--request");
  assert.ok(form);
  assert.equal(form.querySelector('[data-act="send-request"]').textContent, "Send for review");
  const chips = form.querySelectorAll(".promo-desk__phrase");
  assert.deepEqual(chips.map((c) => c.textContent), ["Shorter", "Fix the opening line", "Less salesy, more concrete", "Wrong date or link", "Sounds AI-written"]);
  await chips[0].click();
  assert.equal(form.querySelector("textarea").value, "Shorter.");
  await form.querySelector('[data-act="send-request"]').click();
  assert.equal(selected(root), "soon");
  await new Promise((resolve) => setTimeout(resolve, 40));
  await nextTicks(4);
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/revised/request-changes", method: "POST", body: { version: 1, body: "Shorter." } }]);
});

test("the bar: Approve, Request changes, Edit, Reject and Show collapsed; non-owners only edit", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  const foot = root.querySelector(".promo-queue__foot");
  assert.deepEqual(foot.querySelectorAll("button").map((b) => b.dataset.act), ["back", "approve", "request", "edit", "reject", "skip"]);
  assert.ok(foot.querySelector('[data-act="collapsed"]'));
  assert.equal(foot.querySelector('[data-act="approve"]').title, "Approve (A)");

  const other = mount({ owner: false });
  await other.surface.renderPromotionSurface();
  assert.deepEqual(other.root.querySelector(".promo-queue__foot").querySelectorAll("button").map((b) => b.dataset.act), ["back", "edit", "skip"]);
});

test("Edit swaps the bar for Save and approve / Save / Cancel; Save writes the body", async () => {
  const { root, doc, surface, requests } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "e");
  const foot = root.querySelector(".promo-queue__foot");
  assert.deepEqual(foot.querySelectorAll("button").map((b) => b.dataset.act), ["save-approve", "save", "cancel-edit"]);
  assert.match(foot.textContent, /Switch to X to edit it too\. Save keeps both\./);
  await foot.querySelector('[data-act="save"]').click();
  await nextTicks(4);
  const patch = mutations(requests)[0];
  assert.equal(patch.method, "PATCH");
  assert.equal(patch.url, "/api/promotion/units/revised");
  assert.equal(patch.body.version, 1);
  assert.equal(typeof patch.body.body, "string");
});

test("versions: newest on top, a note dot, Diff disabled on v1, restore posts n", async () => {
  const versions = [
    { n: 1, kind: "draft", at: "2026-12-01T10:00:00Z", by: "m", body: "First.\n\nKeep." },
    { n: 2, kind: "edit", at: "2026-12-02T10:00:00Z", by: "a", body: "Second.\n\nKeep." },
    { n: 3, kind: "rewrite", at: "2026-12-03T10:00:00Z", by: "m", body: "Copy for revised", note: "Shorter" },
  ];
  const plan = makePlan();
  plan.occasions[0].units.find((u) => u.id === "revised").versions = versions;
  const { root, doc, surface, requests } = mount({ plan });
  await surface.renderPromotionSurface();
  const rail = () => root.querySelector(".promo-vrail");
  assert.deepEqual(rail().querySelectorAll(".promo-vrail__n").map((b) => b.textContent), ["3", "2", "1"]);
  assert.equal(rail().querySelector('[aria-current="true"]').textContent, "3");
  assert.ok(rail().querySelector('[data-ver="3"]').className.includes("promo-vrail__n--note"));
  assert.match(rail().querySelector('[data-ver="3"]').title, /Your note: Shorter/);

  await press(doc, "d");
  const diff = root.querySelector(".promo-diff");
  assert.ok(diff);
  assert.deepEqual(diff.querySelectorAll(".promo-diff__head").map((h) => h.textContent), ["v2 · Edit", "v3 · Mira rewrite after your note"]);

  await rail().querySelector('[data-ver="1"]').click();
  assert.equal(root.querySelector(".promo-diff"), null);
  assert.equal(rail().querySelector('[data-act="diff"]').disabled, true);
  await root.querySelector('[data-act="restore"]').click();
  await nextTicks(4);
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/revised/restore", method: "POST", body: { n: 1, version: 1 } }]);
});

test("a post with one version keeps the empty version column", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  const rail = root.querySelector(".promo-vrail");
  assert.ok(rail.className.includes("promo-vrail--empty"));
  assert.equal(rail.getAttribute("aria-hidden"), "true");
});

test("platform tabs are logo icons with labels; 2 switches to X", async () => {
  const { root, doc, surface } = mount();
  await surface.renderPromotionSurface();
  const tabs = root.querySelectorAll(".promo-desk__tab");
  assert.deepEqual(tabs.map((t) => t.getAttribute("aria-label")), ["LinkedIn", "X"]);
  assert.equal(tabs[0].getAttribute("aria-selected"), "true");
  await press(doc, "2");
  assert.equal(root.querySelector('[data-plat="x"]').getAttribute("aria-selected"), "true");
});

function widePlan() {
  return makePlan([
    unit("review", { plannedDate: "2026-12-08" }),
    unit("today", { status: "scheduled", plannedDate: TODAY }),
    unit("tomorrow", { status: "approved", plannedDate: "2026-12-04", occasionKey: "standalone:x" }),
    unit("mira", { status: "changes-requested", plannedDate: "2026-12-10" }),
    unit("orin", { status: "draft", blockedBy: "past date, not sent. Orin", plannedDate: "2026-12-10" }),
    unit("fresh", { status: "published", plannedDate: "2026-11-30" }),
    unit("old", { status: "published", plannedDate: "2026-11-20" }),
    unit("dropped", { status: "rejected", plannedDate: "2026-12-05" }),
    unit("note", { channel: "other", status: "approved" }),
  ]);
}

test("everything else coming up is grouped by day; recent published posts sit apart", () => {
  const { groups, published } = upcomingGroups(widePlan());
  assert.deepEqual(groups.map((g) => [g.label, g.items.map(({ unit: u }) => u.id)]), [
    ["Today", ["today"]],
    ["Tomorrow", ["tomorrow"]],
    ["Thu 10 Dec", ["mira", "orin"]],
  ]);
  assert.deepEqual(published.map(({ unit: u }) => u.id), ["fresh"]);
  assert.deepEqual(upcomingGroups(widePlan(), { campaign: "none" }).groups.map((g) => g.label), ["Tomorrow"]);
});

test("a row not waiting on Alexey says where it stands", () => {
  assert.deepEqual(unitStatus(unit("a", { status: "scheduled" })), { tone: "success", word: "Scheduled" });
  assert.deepEqual(unitStatus(unit("a", { status: "approved" })), { tone: "info", word: "Approved" });
  assert.deepEqual(unitStatus(unit("a", { status: "changes-requested" })), { tone: "info", word: "With Mira" });
  assert.equal(unitStatus(unit("a", { blockedBy: "Orin: Luma link" })).word, "Waiting on Orin");
  assert.equal(unitStatus(unit("a", { blockedBy: "no text yet. Orin" })).word, "Waiting on Orin");
  assert.equal(unitStatus(unit("a", { blockedBy: "On hold" })).word, "On hold");
  assert.deepEqual(unitStatus(unit("a", { blockedBy: "Superseded by the combined post. Reject or delete." })), { tone: "warning", word: "Blocked", title: "Superseded by the combined post. Reject or delete." });
  assert.equal(unitStatus(unit("a", { body: "" })).word, "Mira drafting");
  assert.equal(unitStatus(unit("a", { status: "published" })).word, "Published");
});

test("one list: Needs you, then the rest; Only what needs me hides the rest", async () => {
  const { root, surface } = mount({ plan: widePlan() });
  await surface.renderPromotionSurface();
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["review"]);
  assert.deepEqual(quiet(root).map((n) => n.dataset.id), ["today", "tomorrow", "mira", "orin"]);
  assert.match(quiet(root)[3].querySelector(".promo-queue__status").textContent, /Waiting on Orin/);
  // Recently published is collapsed until opened.
  const toggle = root.querySelector('[data-section="published"]');
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  await toggle.click();
  assert.deepEqual(quiet(root).map((n) => n.dataset.id), ["today", "tomorrow", "mira", "orin", "fresh"]);
  const only = root.querySelector('[data-act="only-mine"]');
  only.checked = true;
  await only.dispatch("change");
  assert.deepEqual(quiet(root), []);
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["review"]);
  // The subtitle still counts the review queue only.
  assert.match(root.querySelector(".promo-queue__subtitle").textContent, /^1 to review/);
});

test("any other row opens read-only; J/K and N of M walk the queue only", async () => {
  const { root, doc, surface } = mount({ plan: widePlan() });
  await surface.renderPromotionSurface();
  await quiet(root).find((n) => n.dataset.id === "today").dispatch("click", { button: 0, preventDefault() {} });
  assert.equal(root.querySelector(".promo-desk").dataset.unitId, "today");
  assert.equal(root.querySelector(".promo-queue__pos").textContent, "Not in the queue");
  assert.equal(root.querySelector('[data-act="approve"]'), null);
  assert.ok(root.querySelector('[data-act="request"]'));
  assert.ok(root.querySelector('[data-act="edit"]'));
  await press(doc, "j");
  assert.equal(selected(root), "review");
  assert.equal(root.querySelector(".promo-queue__pos").textContent, "1 of 1");
});

test("Show collapsed starts from the saved preference and saves a change, debounced", async () => {
  const long = `${"A long line of post copy that keeps going. ".repeat(12)}`;
  const { root, surface, requests } = mount({
    plan: makePlan([unit("long", { body: long })]),
    preferences: { "contentQueue.showCollapsed": false },
  });
  await surface.renderPromotionSurface();
  const box = root.querySelector('[data-act="collapsed"]');
  assert.equal(box.checked, false);
  box.checked = true;
  await box.dispatch("change");
  assert.equal(root.querySelector('[data-act="collapsed"]').checked, true);
  assert.deepEqual(mutations(requests), []);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(mutations(requests), [{ url: "/api/me/preferences", method: "PATCH", body: { "contentQueue.showCollapsed": true } }]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";
import { createPromotionSurface } from "../src/surfaces/promotion.js";
import {
  allGroups,
  campaignOptions,
  goingOutThisWeek,
  leadText,
  promotionReviewCount,
  queueGroups,
  unitStatus,
} from "../src/surfaces/promotion-queue.js";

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

test("the queue holds ready drafts only, one group per campaign by date, No campaign last", () => {
  const plan = makePlan();
  const { groups, items, headed } = queueGroups(plan);
  assert.deepEqual(items.map(({ unit: u }) => u.id), ["soon", "revised", "later", "week"]);
  assert.deepEqual(groups.map((g) => [g.key, g.label, g.count, g.due, g.items.map(({ unit: u }) => u.id)]), [
    ["card:ws", "Prompt Injection", 3, "2026-12-04", ["soon", "revised", "later"]],
    ["none", "No campaign", 1, "2026-12-05", ["week"]],
  ]);
  assert.equal(headed, true);
  assert.equal(promotionReviewCount(plan), 4);
});

function twoCampaigns(extra = []) {
  const plan = makePlan([
    unit("ws-1", { plannedDate: "2026-12-06", plannedTime: "10:00" }),
    unit("ws-2", { plannedDate: "2026-12-12" }),
    unit("ws-0", { plannedDate: "2026-12-06", plannedTime: "08:00" }),
    unit("loose", { plannedDate: "2026-12-04", occasionKey: "standalone:x" }),
    unit("dd-1", { plannedDate: "2026-12-07", occasionKey: "card:dd" }),
    unit("dd-2", { plannedDate: "2026-12-08", occasionKey: "card:dd" }),
    ...extra,
  ]);
  const units = [...plan.occasions[0].units, ...plan.occasions[1].units];
  plan.occasions.push({ key: "card:dd", kind: "course", title: "Data Engineering Zoomcamp", date: "2027-01-12", units: [] });
  const dd = [
    unit("dd-1", { plannedDate: "2026-12-07", occasionKey: "card:dd" }),
    unit("dd-2", { plannedDate: "2026-12-08", occasionKey: "card:dd" }),
    ...extra,
  ].filter((u) => u.occasionKey === "card:dd");
  plan.occasions[2].units = dd;
  assert.ok(units.length);
  return plan;
}

test("campaign groups go by their most urgent post, posts by time; No campaign stays last", () => {
  const { groups, items } = queueGroups(twoCampaigns());
  assert.deepEqual(groups.map((g) => g.key), ["card:ws", "card:dd", "none"]);
  assert.deepEqual(items.map(({ unit: u }) => u.id), ["ws-0", "ws-1", "ws-2", "dd-1", "dd-2", "loose"]);
  assert.equal(groups[0].due, "2026-12-06");
});

test("one campaign left, or the filter set: no group heads", () => {
  assert.equal(queueGroups(twoCampaigns(), { campaign: "card:dd" }).headed, false);
  assert.equal(queueGroups(makePlan([unit("a"), unit("b", { plannedDate: "2026-12-04" })])).headed, false);
  assert.equal(queueGroups(makePlan([unit("a", { occasionKey: "standalone:x" })])).headed, false);
});

test("a pinned group keeps its place while its posts are approved", () => {
  const plan = twoCampaigns();
  const pinned = new Map();
  queueGroups(plan, { pinned });
  const hidden = new Set(["ws-0", "ws-1"]);
  // ws-2 (12 Dec) is now later than dd-1 (7 Dec), but the group stays first.
  assert.deepEqual(queueGroups(plan, { hidden, pinned }).groups.map((g) => g.key), ["card:ws", "card:dd", "none"]);
  assert.deepEqual(queueGroups(plan, { hidden }).groups.map((g) => g.key), ["card:dd", "card:ws", "none"]);
});

test("the campaign filter narrows the queue; an occasion of kind other is no campaign", () => {
  const plan = makePlan();
  assert.deepEqual(queueGroups(plan, { campaign: "none" }).items.map(({ unit: u }) => u.id), ["week"]);
  assert.deepEqual(queueGroups(plan, { campaign: "card:ws" }).items.map(({ unit: u }) => u.id), ["soon", "revised", "later"]);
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

function mount({ plan = makePlan(), params = {}, owner = true, preferences = undefined, failPosts = false, slopError = null } = {}) {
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
      if (slopError && url.endsWith("/slop-recalculate")) {
        const error = new Error(slopError.message);
        error.status = slopError.status;
        error.code = slopError.code;
        throw error;
      }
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

test("the page header, the campaign groups and the detail head", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".dk-page-header__title").textContent, "Content queue");
  assert.match(root.querySelector(".promo-queue__subtitle").textContent, /^4 to review · 3 going out this week/);
  assert.ok(root.querySelector(".promo-queue__subtitle .promo-campaign-filter__input"));
  // "Needs you" is the default view: the queue alone, one slim head per campaign.
  assert.deepEqual(root.querySelectorAll(".promo-queue__group").map((g) => g.dataset.group), ["campaign-card:ws", "campaign-none"]);
  const head = root.querySelector(".promo-queue__group--campaign");
  assert.equal(head.querySelector(".promo-queue__groupname").title, "Prompt Injection");
  assert.equal(head.querySelector(".promo-queue__groupcount").textContent, "3");
  assert.equal(head.querySelector(".promo-queue__due").textContent, "Due Fri 4 Dec");
  // Rows under a head do not repeat the campaign; a rewritten post says so.
  assert.equal(root.querySelector(".promo-queue__camp"), null);
  assert.match(queued(root)[1].querySelector(".promo-queue__status").textContent, /Rewritten/);
  assert.deepEqual(root.querySelectorAll(".promo-queue__section"), []);
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["soon", "revised", "later", "week"]);
  // Row dates carry the month.
  assert.equal(queued(root)[0].querySelector(".promo-queue__meta .dk-mono").textContent, "Fri 4 Dec 09:00");
  assert.equal(selected(root), "soon");
  // The pane head names the post; the record under it says where it goes, its campaign (a link) and when.
  assert.equal(root.querySelector(".promo-queue__title").textContent, "Post soon");
  // A long name is cut with an ellipsis; the tooltip keeps the full text.
  assert.equal(root.querySelector(".promo-queue__title").title, "Post soon");
  const record = root.querySelector(".promo-queue__scroll .dk-record");
  assert.equal(record.querySelector(".dk-record__context a").textContent, "Prompt Injection");
  assert.equal(record.querySelector(".dk-record__context a").href, "/campaigns/card%3Aws");
  assert.deepEqual(record.querySelectorAll(".dk-record__state .dk-badge").map((n) => n.textContent), ["Needs you"]);
  assert.deepEqual(record.querySelectorAll(".dk-record__fact").map((n) => n.textContent), ["Fri 4 Dec, 09:00", "5 days before the workshop"]);
  assert.equal(root.querySelector(".promo-queue__pos").textContent, "1 of 4");
  // Nothing is pinned under the post until a form opens.
  assert.equal(root.querySelector(".promo-queue__foot"), null);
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

test("?post= naming a post the plan does not have says so and offers the queue", async () => {
  const { root, surface } = mount({ params: { post: "gone" } });
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".promo-desk"), null);
  assert.equal(root.querySelector(".promo-queue__detail .dk-split__title").textContent, "Post not found");
  assert.match(root.querySelector(".promo-queue__detail .dk-empty").textContent, /This post is not in the content plan/);
  assert.equal(root.querySelector(".promo-queue__split").dataset.view, "detail");
  await root.querySelector("[data-promo-missing]").click();
  assert.equal(root.querySelector(".promo-desk").dataset.unitId, "soon");
});

test("Move back to review posts /reopen with the version and keeps the post in focus", async () => {
  const { root, surface, requests } = mount({ params: { post: "rejected" } });
  await surface.renderPromotionSurface();
  await root.querySelector('.dk-next [data-act="reopen"]').click();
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
  const { root, surface } = mount({ preferences: { "contentQueue.view": "all" } });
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
  // One campaign: no group heads, the rows keep their campaign name.
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["soon", "revised", "later"]);
  assert.equal(root.querySelector(".promo-queue__group--campaign"), null);
  assert.deepEqual(quiet(root).map((n) => n.dataset.id), ["approved", "blocked", "empty"]);
  // Esc resets to all campaigns.
  await root.querySelector(".promo-campaign-filter__input").dispatch("keydown", { key: "Escape" });
  assert.equal(queued(root).length, 4);
});

test("Approve goes to the server at once and moves on, with no toast", async () => {
  const { root, doc, surface, requests } = mount();
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector('[data-act="back"]'), null, "nothing acted on yet");
  await press(doc, "a");
  assert.equal(selected(root), "revised");
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/soon/approve", method: "POST", body: { version: 1 } }]);
  assert.equal(root.querySelector("[data-promo-toast]").hidden, true);
  assert.equal(root.querySelector('[data-act="undo"]'), null);
});

test("Back (Z or the More menu) reopens the posts acted on, last first", async () => {
  const { root, doc, surface } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "x"); // soon: asks first
  assert.equal(selected(root), "soon");
  assert.match(root.querySelector('.dk-next[data-form="reject"]').textContent, /Reject this post\? It will not go out\./);
  await press(doc, "x"); // X again confirms
  await press(doc, "a"); // revised
  assert.equal(selected(root), "later");
  await press(doc, "z");
  assert.equal(selected(root), "revised");
  const back = root.querySelector('.dk-record__more [data-act="back"]');
  assert.equal(back.title, "Back to the last post (Z)");
  await back.click();
  assert.equal(selected(root), "soon");
  assert.equal(root.querySelector('[data-act="back"]'), null);
});

test("a failed action says so in a toast", async () => {
  const { root, doc, surface } = mount({ failPosts: true });
  await surface.renderPromotionSurface();
  await press(doc, "a");
  const toast = root.querySelector("[data-promo-toast]");
  assert.equal(toast.hidden, false);
  assert.match(toast.textContent, /Could not approve “Post soon”: version_conflict/);
});

test("J and K step through the queue", async () => {
  const { root, doc, surface } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "j");
  assert.equal(selected(root), "revised");
  await press(doc, "k");
  await press(doc, "k");
  assert.equal(selected(root), "week");
});

test("after the last post of a campaign the desk moves to the next group; N of M follows", async () => {
  const { root, doc, surface, requests } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "j");
  await press(doc, "j");
  assert.equal(selected(root), "later");
  assert.equal(root.querySelector(".promo-queue__pos").textContent, "3 of 4");
  await press(doc, "a");
  assert.equal(selected(root), "week");
  assert.equal(root.querySelector(".promo-queue__pos").textContent, "3 of 3");
  assert.deepEqual(mutations(requests).map((r) => r.url), ["/api/promotion/units/later/approve"]);
  await press(doc, "z");
  assert.equal(selected(root), "later");
});

test("the Next arrow goes to the next post in the campaign, then the next campaign", async () => {
  const { root, surface } = mount({ plan: twoCampaigns() });
  await surface.renderPromotionSurface();
  const order = [];
  for (let step = 0; step < 4; step += 1) {
    order.push(selected(root));
    await root.querySelector(".promo-queue__step--next").click();
  }
  assert.deepEqual(order, ["ws-0", "ws-1", "ws-2", "dd-1"]);
});

test("Request changes opens a composer in the pane's foot with quick phrases; Send for review goes to Mira", async () => {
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
  assert.equal(selected(root), "revised");
  await new Promise((resolve) => setTimeout(resolve, 40));
  await nextTicks(4);
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/soon/request-changes", method: "POST", body: { version: 1, body: "Shorter." } }]);
});

const acts = (node) => node.querySelectorAll("[data-act]").map((b) => b.dataset.act);

test("the record's actions: Approve in the Next band, Request changes and Edit beside the state, Reject in the menu; non-owners only edit", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  const record = root.querySelector(".promo-queue__scroll .dk-record");
  assert.deepEqual(acts(record.querySelector(".dk-next")), ["approve"]);
  assert.deepEqual(record.querySelectorAll(".dk-button--primary").map((b) => b.dataset.act), ["approve"], "one filled button");
  assert.deepEqual(record.querySelectorAll(".dk-record__actions .dk-button--secondary").map((b) => b.dataset.act).filter(Boolean), ["request", "edit"]);
  // The menu: the rarely used tools, then Reject last.
  assert.deepEqual(acts(record.querySelector(".dk-record__more .dk-menu")), ["recalculate", "add-correction", "reject"]);
  assert.ok(record.querySelector('[data-act="reject"]').classList.contains("dk-menu__item--danger"));
  assert.equal(record.querySelector('[data-act="approve"]').title, "Approve (A)");
  // Each control once: nothing in a foot, no Skip beside the Next arrow.
  assert.equal(root.querySelector(".promo-queue__foot"), null);
  assert.equal(root.querySelector('[data-act="skip"]'), null);

  const other = mount({ owner: false });
  await other.surface.renderPromotionSurface();
  const theirs = other.root.querySelector(".promo-queue__scroll .dk-record");
  assert.deepEqual(acts(theirs.querySelector(".dk-record__head")), ["edit", "add-correction"]);
  assert.match(theirs.querySelector(".dk-next").textContent, /Waiting for the owner's review/);
  assert.equal(theirs.querySelector(".dk-button--primary"), null);
});

test("Edit swaps the bar for Save and approve / Save / Cancel; Save writes the body", async () => {
  const { root, doc, surface, requests } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "e");
  const foot = root.querySelector(".promo-queue__foot");
  assert.deepEqual(foot.querySelectorAll("button").map((b) => b.dataset.act), [
    "save-approve", "save", "cancel-edit", "platform-linkedin", "platform-x",
  ]);
  assert.equal(foot.querySelector('[data-act="platform-threads"]'), null, "Threads and Substack Notes are always on: no toggle");
  await foot.querySelector('[data-act="save"]').click();
  await nextTicks(4);
  const patch = mutations(requests)[0];
  assert.equal(patch.method, "PATCH");
  assert.equal(patch.url, "/api/promotion/units/soon");
  assert.equal(patch.body.version, 1);
  assert.equal(typeof patch.body.body, "string");
  assert.equal(patch.body.platforms, undefined, "platforms are sent only when they changed");
  assert.equal(patch.body.plannedDate, undefined, "plannedDate is sent only when changed");
  assert.equal(patch.body.plannedTime, undefined, "plannedTime is sent only when changed");
});

test("edit mode exposes plannedDate and plannedTime and sends them on Save when changed", async () => {
  const { root, doc, surface, requests } = mount();
  await surface.renderPromotionSurface();
  await press(doc, "e");
  const dateInput = root.querySelector('input[name="plannedDate"]');
  const timeInput = root.querySelector('input[name="plannedTime"]');
  assert.ok(dateInput && timeInput, "plannedDate and plannedTime inputs are shown while editing");
  assert.equal(dateInput.value, "2026-12-04");
  dateInput.value = "2090-06-15";
  await dateInput.dispatch("input");
  timeInput.value = "14:30";
  await timeInput.dispatch("input");
  await root.querySelector('[data-plat="x"]').click();
  assert.equal(root.querySelector('input[name="plannedDate"]').value, "2090-06-15");
  assert.equal(root.querySelector('input[name="plannedTime"]').value, "14:30");
  await root.querySelector('.promo-queue__foot [data-act="save"]').click();
  await nextTicks(4);
  const patch = mutations(requests)[0];
  assert.equal(patch.method, "PATCH");
  assert.equal(patch.url, "/api/promotion/units/soon");
  assert.equal(patch.body.plannedDate, "2090-06-15");
  assert.equal(patch.body.plannedTime, "14:30");
});

test("editing a post without Threads brings it back with the shared text; its own text wears a dot and resets", async () => {
  const plan = makePlan();
  plan.occasions[0].units.find((u) => u.id === "soon").platforms = ["linkedin", "x"];
  const { root, doc, surface, requests } = mount({ plan });
  await surface.renderPromotionSurface();
  await press(doc, "e");
  const foot = () => root.querySelector(".promo-queue__foot");
  const tab = () => root.querySelector('[data-plat="threads"]');
  assert.ok(tab(), "a Threads tab appears while editing");
  await tab().click();
  const field = root.querySelector(".promo-threads .promo-composer__text");
  assert.equal(field.value, "Copy for soon", "Threads gets the shared text");
  assert.ok(!tab().className.includes("promo-desk__tab--own"));
  field.value = "Threads wording";
  await field.dispatch("input");
  // The dot shows on the next paint (switching tabs), never while typing.
  await root.querySelector('[data-plat="li"]').click();
  assert.ok(tab().className.includes("promo-desk__tab--own"), "own text: a dot on the tab");
  assert.match(tab().title, /its own text/);
  assert.equal(foot().querySelector('[data-act="reset-own"]'), null, "reset sits on the platform's own tab");
  await tab().click();
  assert.match(foot().querySelector('[data-act="reset-own"]').textContent, /Use LinkedIn text/);
  await foot().querySelector('[data-act="reset-own"]').click();
  assert.ok(!tab().className.includes("promo-desk__tab--own"));
  await foot().querySelector('[data-act="save"]').click();
  await nextTicks(4);
  const patch = mutations(requests)[0];
  assert.deepEqual(patch.body.platforms, ["linkedin", "x", "threads", "substack"]);
  assert.equal(patch.body.body, "Copy for soon");
});

test("related posts take an edit only when asked, where they have the same text", async () => {
  const plan = makePlan([
    unit("slack", { channel: "dtc-slack", target: "#announcements", body: "Workshop on Tuesday at 10:00. Register now." }),
    unit("tg", { channel: "telegram", target: "Chat", body: "Workshop on Tuesday at 10:00. Register now!" }),
    unit("mail", { channel: "email", target: "List", body: "Subject: Workshop\n\nHello, the workshop is on Tuesday at 10:00." }),
  ]);
  const { root, doc, surface, requests } = mount({ plan });
  await surface.renderPromotionSurface();
  await press(doc, "e");
  const foot = root.querySelector(".promo-queue__foot");
  const check = foot.querySelector('[data-act="apply-siblings"]');
  assert.ok(check, "an Apply to related posts check in the bar");
  assert.match(foot.textContent, /Apply to 2 related posts/);
  assert.equal(check.checked, false, "off by default");
  const field = root.querySelector(".promo-composer__text");
  field.value = "Workshop on Tuesday at 11:00. Register now.";
  await field.dispatch("input");
  check.checked = true;
  await check.dispatch("change");
  await foot.querySelector('[data-act="save"]').click();
  await nextTicks(8);
  const patches = mutations(requests).filter((item) => item.method === "PATCH");
  assert.deepEqual(patches.map((item) => item.url), ["/api/promotion/units/slack", "/api/promotion/units/mail", "/api/promotion/units/tg"]);
  assert.equal(patches[2].body.body, "Workshop on Tuesday at 11:00. Register now!");
  assert.equal(patches[1].body.body, "Subject: Workshop\n\nHello, the workshop is on Tuesday at 11:00.");
});

test("versions: newest on top, a note dot, Diff disabled on v1, restore posts n", async () => {
  const versions = [
    { n: 1, kind: "draft", at: "2026-12-01T10:00:00Z", by: "m", body: "First.\n\nKeep." },
    { n: 2, kind: "edit", at: "2026-12-02T10:00:00Z", by: "a", body: "Second.\n\nKeep." },
    { n: 3, kind: "rewrite", at: "2026-12-03T10:00:00Z", by: "m", body: "Copy for soon", note: "Shorter" },
  ];
  const plan = makePlan();
  plan.occasions[0].units.find((u) => u.id === "soon").versions = versions;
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
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/soon/restore", method: "POST", body: { n: 1, version: 1 } }]);
});

test("a post with one version shows no version buttons; the versions sit in the preview's head", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector(".promo-vrail"), null);
  assert.ok(root.querySelector(".promo-desk__preview .dk-record__section-head .promo-desk__tabs"));
});

test("platform tabs are logo icons with labels; 2 switches to X", async () => {
  const { root, doc, surface } = mount();
  await surface.renderPromotionSurface();
  const tabs = root.querySelectorAll(".promo-desk__tab");
  assert.deepEqual(tabs.map((t) => t.getAttribute("aria-label")), ["LinkedIn", "X", "Threads", "Substack Notes"]);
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

test("inside a day, a campaign's posts sit together under one tiny label", async () => {
  const plan = twoCampaigns([
    unit("a1", { status: "approved", plannedDate: "2026-12-09", plannedTime: "09:00" }),
    unit("b1", { status: "approved", plannedDate: "2026-12-09", plannedTime: "10:00", occasionKey: "card:dd" }),
    unit("a2", { status: "approved", plannedDate: "2026-12-09", plannedTime: "11:00" }),
    unit("b2", { status: "approved", plannedDate: "2026-12-09", plannedTime: "12:00", occasionKey: "card:dd" }),
    unit("c1", { status: "approved", plannedDate: "2026-12-09", plannedTime: "13:00", occasionKey: "standalone:x" }),
  ]);
  const day = allGroups(plan).groups.find((g) => g.key === "2026-12-09");
  assert.deepEqual(day.items.map(({ unit: u }) => u.id), ["a1", "a2", "b1", "b2", "c1"]);
  const { root, surface } = mount({ plan, preferences: { "contentQueue.view": "all" } });
  await surface.renderPromotionSurface();
  const head = root.querySelector('[data-group="day-2026-12-09"]');
  const siblings = head.parentElement.children;
  const list = siblings[siblings.indexOf(head) + 1];
  const labels = list.querySelectorAll(".promo-queue__runlabel");
  assert.deepEqual(labels.map((n) => n.textContent), ["Prompt Injection", "Data Engineering Zoomcamp"]);
  const row = (id) => quiet(root).find((n) => n.dataset.id === id);
  assert.equal(row("a1").querySelector(".promo-queue__camp"), null);
  assert.equal(row("c1").querySelector(".promo-queue__camp").textContent, "No campaign");
});

test("All is one list by day: late posts top Today, then Tomorrow and on; recent published posts sit apart", () => {
  const plan = widePlan();
  plan.occasions[0].units.push(
    unit("late-review", { plannedDate: "2026-12-01" }),
    unit("late-approved", { status: "approved", plannedDate: "2026-12-02", plannedTime: "09:00" }),
  );
  const { groups, published } = allGroups(plan);
  assert.deepEqual(groups.map((g) => [g.label, g.items.map(({ unit: u }) => u.id)]), [
    ["Today", ["late-review", "late-approved", "today"]],
    ["Tomorrow", ["tomorrow"]],
    ["Tue 8 Dec", ["review"]],
    ["Thu 10 Dec", ["mira", "orin"]],
  ]);
  assert.deepEqual(published.map(({ unit: u }) => u.id), ["fresh"]);
  assert.deepEqual(allGroups(widePlan(), { campaign: "none" }).groups.map((g) => g.label), ["Tomorrow"]);
});

test("All opens at the top on today: late rows say so, queue rows say Needs you", async () => {
  const plan = widePlan();
  plan.occasions[0].units.push(unit("late-approved", { status: "approved", plannedDate: "2026-12-01" }));
  const { root, surface } = mount({ plan, preferences: { "contentQueue.view": "all" } });
  await surface.renderPromotionSurface();
  const rows = root.querySelectorAll(".promo-queue__item");
  assert.deepEqual(rows.slice(0, 2).map((n) => n.dataset.id), ["late-approved", "today"]);
  assert.equal(rows[0].querySelector(".promo-queue__late").title, "2 days late");
  assert.equal(rows[1].querySelector(".promo-queue__late"), null);
  assert.equal(root.querySelector(".promo-queue__group").dataset.group, `day-${TODAY}`);
  assert.match(queued(root)[0].querySelector(".promo-queue__status--you").textContent, /Needs you/);
  assert.equal(root.querySelector(".promo-queue__list .dk-split__scroll").scrollTop, 0);
});

test("Needs you puts today's and late posts first, in the most urgent group", () => {
  const plan = twoCampaigns([unit("dd-late", { plannedDate: "2026-12-01", occasionKey: "card:dd" }), unit("dd-today", { plannedDate: TODAY, occasionKey: "card:dd" })]);
  const { groups, items } = queueGroups(plan);
  assert.equal(groups[0].key, "card:dd");
  assert.deepEqual(items.slice(0, 3).map(({ unit: u }) => u.id), ["dd-late", "dd-today", "dd-1"]);
});

test("a row not waiting on Alexey says where it stands", () => {
  assert.deepEqual(unitStatus(unit("a", { status: "scheduled" })), { tone: "success", word: "Scheduled" });
  assert.deepEqual(unitStatus(unit("a", { status: "approved" })), { tone: "info", word: "Approved" });
  assert.deepEqual(
    unitStatus(unit("a", { status: "approved", queueHold: "No copy to schedule" })),
    { tone: "warning", word: "Unverified approval", title: "No copy to schedule" },
  );
  assert.deepEqual(unitStatus(unit("a", { status: "changes-requested" })), { tone: "info", word: "With Mira" });
  assert.equal(unitStatus(unit("a", { blockedBy: "Orin: Luma link" })).word, "Waiting on Orin");
  assert.equal(unitStatus(unit("a", { blockedBy: "no text yet. Orin" })).word, "Waiting on Orin");
  assert.equal(unitStatus(unit("a", { blockedBy: "On hold" })).word, "On hold");
  assert.deepEqual(unitStatus(unit("a", { blockedBy: "Superseded by the combined post. Reject or delete." })), { tone: "warning", word: "Blocked", title: "Superseded by the combined post. Reject or delete." });
  assert.equal(unitStatus(unit("a", { body: "" })).word, "Mira drafting");
  assert.equal(unitStatus(unit("a", { status: "published" })).word, "Published");
});

test("Needs you | All: All shows the queue, then the rest; the choice is saved on the profile", async () => {
  const { root, surface, requests } = mount({ plan: widePlan() });
  await surface.renderPromotionSurface();
  const tabs = () => root.querySelectorAll(".promo-queue__views .dk-tab");
  assert.equal(root.querySelector(".promo-queue__views").getAttribute("role"), "radiogroup");
  assert.deepEqual(tabs().map((t) => [t.textContent, t.getAttribute("aria-checked")]), [["Needs you1", "true"], ["All6", "false"]]);
  assert.equal(root.querySelector('[data-act="only-mine"]'), null);
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["review"]);
  assert.deepEqual(quiet(root), []);
  await tabs()[1].click();
  assert.equal(tabs()[1].getAttribute("aria-checked"), "true");
  // No separate queue block: queue rows sit in their day and say so.
  assert.deepEqual(root.querySelectorAll(".promo-queue__section").map((g) => g.dataset.section), ["published"]);
  assert.deepEqual(root.querySelectorAll(".promo-queue__item").map((n) => n.dataset.id), ["today", "tomorrow", "review", "mira", "orin"]);
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["review"]);
  assert.equal(root.querySelector(".promo-queue__group--campaign"), null);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(mutations(requests), [{ url: "/api/me/preferences", method: "PATCH", body: { "contentQueue.view": "all" } }]);
  assert.match(quiet(root)[3].querySelector(".promo-queue__status").textContent, /Waiting on Orin/);
  // Recently published is collapsed until opened.
  const toggle = root.querySelector('[data-section="published"]');
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  await toggle.click();
  assert.deepEqual(quiet(root).map((n) => n.dataset.id), ["today", "tomorrow", "mira", "orin", "fresh"]);
  await tabs()[0].click();
  assert.deepEqual(quiet(root), []);
  assert.deepEqual(queued(root).map((n) => n.dataset.id), ["review"]);
  // The subtitle still counts the review queue only.
  assert.match(root.querySelector(".promo-queue__subtitle").textContent, /^1 to review/);
});

test("the saved view opens; with nothing to review the list opens on All", async () => {
  const saved = mount({ plan: widePlan(), preferences: { "contentQueue.view": "all" } });
  await saved.surface.renderPromotionSurface();
  assert.equal(saved.root.querySelector('.promo-queue__views [data-view="all"]').getAttribute("aria-checked"), "true");
  const empty = mount({ plan: makePlan([unit("done", { status: "approved" })]), preferences: { "contentQueue.view": "needs-you" } });
  await empty.surface.renderPromotionSurface();
  assert.equal(empty.root.querySelector('.promo-queue__views [data-view="all"]').getAttribute("aria-checked"), "true");
  assert.deepEqual(quiet(empty.root).map((n) => n.dataset.id), ["done"]);
});

test("any other row opens read-only; J/K and N of M walk the queue only", async () => {
  const { root, doc, surface } = mount({ plan: widePlan(), preferences: { "contentQueue.view": "all" } });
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

test("collapsed posts start from the saved preference; the More menu item saves a change, debounced", async () => {
  const long = `${"A long line of post copy that keeps going. ".repeat(12)}`;
  const { root, surface, requests } = mount({
    plan: makePlan([unit("long", { body: long })]),
    preferences: { "contentQueue.showCollapsed": false },
  });
  await surface.renderPromotionSurface();
  // One menu item that names what it will do.
  const item = () => root.querySelector('.dk-record__more [data-act="collapsed"]');
  assert.equal(item().textContent, "Show the post collapsed");
  await item().click();
  assert.equal(item().textContent, "Show the full post");
  assert.deepEqual(mutations(requests), []);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(mutations(requests), [{ url: "/api/me/preferences", method: "PATCH", body: { "contentQueue.showCollapsed": true } }]);
});

test("deep-linking ?approval=human opens All when none are waiting and focuses the first matching post", async () => {
  const { root, surface } = mount({
    plan: makePlan([
      unit("pending", { status: "draft" }),
      unit("human1", { status: "scheduled", approvalMark: "human", approvedBy: "Alexey", approvalRef: "t168u" }),
    ]),
    params: { approval: "human" },
  });
  await surface.renderPromotionSurface();
  assert.equal(root.querySelector('[data-filter="approval"]').value, "human");
  assert.equal(root.querySelector('.promo-queue__views [data-view="all"]').getAttribute("aria-checked"), "true");
  assert.deepEqual(quiet(root).map((n) => n.dataset.id), ["human1"]);
  assert.equal(root.querySelector(".promo-desk")?.dataset.unitId, "human1");
});

test("page load reads plan.typefullySync without auto-POSTing, rows show schedule authority and syncAttention, and attach/resolve call their endpoints", async () => {
  const plan = makePlan([
    unit("tf-conflict", {
      scheduleMode: "typefully",
      typefully: { draftId: "d-1", url: "https://typefully.com/d/1", syncState: "conflict", conflictDetail: "Copy differs from Typefully." },
    }),
    unit("tf-import", {
      occasionKey: "standalone:x",
      scheduleMode: "typefully",
      needsOccasion: true,
      typefully: { draftId: "d-2", url: "https://typefully.com/d/2", syncState: "synced" },
    }),
    unit("maven-1", {
      channel: "maven-broadcast",
      scheduleMode: "external",
      status: "scheduled",
      externalSchedule: { provider: "maven", externalId: "mvn-77", url: "https://maven.com/b/77", scheduledAt: "2026-12-10T12:00:00Z" },
    }),
    unit("auto-1", {
      channel: "email",
      scheduleMode: "dataops-auto",
      status: "scheduled",
    }),
  ]);
  plan.typefullySync = { lastSuccessAt: "2026-12-03T09:00:00Z", conflictCount: 1, unassignedCount: 1, hasFailures: false };
  const { root, requests, surface } = mount({ plan });
  await surface.renderPromotionSurface();

  // Never auto-POSTs /typefully/sync on page load.
  assert.equal(requests.some((r) => r.url === "/api/promotion/typefully/sync"), false);
  const syncBtn = root.querySelector("[data-promo-sync]");
  assert.equal(syncBtn.textContent, "Typefully · 1 conflict");

  // List rows show concise schedule authority short label and quiet syncAttention.
  const conflictRow = root.querySelector('.promo-queue__item[data-id="tf-conflict"]');
  assert.equal(conflictRow.querySelector(".promo-queue__mode").textContent, "Typefully");
  assert.equal(conflictRow.querySelector("[data-sync-attention]").textContent, "Sync conflict");

  const importRow = root.querySelector('.promo-queue__item[data-id="tf-import"]');
  assert.equal(importRow.querySelector("[data-sync-attention]").textContent, "Needs campaign");

  // Resolving conflict POSTs /typefully/resolve.
  root.querySelector('[data-act="resolve-take-typefully"]').click();
  await nextTicks();
  assert.deepEqual(
    requests.find((r) => r.url.includes("/typefully/resolve")),
    { url: "/api/promotion/units/tf-conflict/typefully/resolve", method: "POST", body: { resolution: "take-typefully", version: 1 } },
  );

  // Opening the imported unit and attaching to a campaign POSTs /attach-occasion.
  root.querySelector('.promo-queue__item[data-id="tf-import"]').click();
  const select = root.querySelector('[data-act="attach-occasion-select"]');
  select.value = "card:ws";
  select.dispatch("change");
  root.querySelector('[data-act="attach-occasion"]').click();
  await nextTicks();
  assert.deepEqual(
    requests.find((r) => r.url.includes("/attach-occasion")),
    { url: "/api/promotion/units/tf-import/attach-occasion", method: "POST", body: { occasionKey: "card:ws", version: 1 } },
  );
});

test("Recalculate posts /slop-recalculate with the version and keeps the post in focus", async () => {
  const { root, surface, requests } = mount({ params: { post: "soon" } });
  await surface.renderPromotionSurface();
  await root.querySelector('[data-act="recalculate"]').click();
  await nextTicks(6);
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/soon/slop-recalculate", method: "POST", body: { version: 1 } }]);
  assert.equal(root.querySelector(".promo-desk").dataset.unitId, "soon");
  assert.equal(root.querySelector("[data-promo-toast]").hidden, true, "no toast on success");
});

test("a down scorer shows Score unavailable inline and keeps the post, no crash", async () => {
  const { root, surface, requests } = mount({
    params: { post: "soon" },
    slopError: { message: "Score unavailable: the slop scorer is down", status: 503, code: "slop_scorer_unavailable" },
  });
  await surface.renderPromotionSurface();
  await root.querySelector('[data-act="recalculate"]').click();
  await nextTicks(6);
  assert.deepEqual(mutations(requests), [{ url: "/api/promotion/units/soon/slop-recalculate", method: "POST", body: { version: 1 } }]);
  assert.equal(root.querySelector(".promo-desk").dataset.unitId, "soon");
  assert.match(root.querySelector("[data-slop-section]").textContent, /Score unavailable/);
  assert.equal(root.querySelector("[data-promo-toast]").hidden, true, "no crash toast for a down scorer");
});

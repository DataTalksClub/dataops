import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";
import { createPromotionSurface } from "../src/surfaces/promotion.js";
import { attachSwipe, isPhone } from "../src/surfaces/promotion-mobile.js";

const TODAY = "2026-12-03";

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

function makePlan(body) {
  const units = [
    unit("soon", { plannedDate: "2026-12-04", plannedTime: "09:00", ...(body ? { body } : {}) }),
    unit("later", { plannedDate: "2026-12-20" }),
    unit("week", { plannedDate: "2026-12-05" }),
  ];
  return {
    window: { today: TODAY },
    viewer: { owner: true },
    occasions: [{ key: "card:ws", kind: "aishl-workshop", title: "Prompt Injection", date: "2026-12-09", units }],
  };
}

function mount({ params = {}, body } = {}) {
  const plan = makePlan(body);
  const root = new FakeElement("div");
  const doc = new FakeDocument(root);
  const requests = [];
  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => ({ path: "/content", params: new URLSearchParams(params) }),
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    request: async (url, options = {}) => {
      requests.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      if (url === "/api/promotion/plan") return plan;
      if (url === "/api/me/preferences" && !options.method) return { preferences: {} };
      return { unit: {} };
    },
  });
  return { root, doc, surface, requests };
}

const splitView = (root) => root.querySelector(".promo-queue__split").dataset.view;
const shownPost = (root) => root.querySelector(".promo-desk")?.dataset.unitId;
const posts = (requests) => requests.filter((r) => r.method === "POST" && r.url !== "/api/promotion/typefully/sync");

test("a phone opens /content on the list; a tapped row opens the post, Queue goes back to the list", async () => {
  const { root, surface } = mount();
  await surface.renderPromotionSurface();
  // dakit's split shows the list alone on a phone while data-view is not "detail".
  assert.equal(splitView(root), "list");
  const row = root.querySelectorAll(".promo-queue__item").find((item) => item.dataset.id === "later");
  await row.dispatch("click", { button: 0 });
  assert.equal(splitView(root), "detail");
  assert.equal(shownPost(root), "later");
  await root.querySelector(".promo-queue__head .dk-split__back").click();
  assert.equal(splitView(root), "list");
});

test("?post= opens straight on the post, its head naming the campaign, the date and N of M with arrows", async () => {
  const { root, surface } = mount({ params: { post: "week" } });
  await surface.renderPromotionSurface();
  assert.equal(splitView(root), "detail");
  assert.equal(shownPost(root), "week");
  const head = root.querySelector(".promo-queue__head");
  assert.equal(head.querySelector(".promo-queue__title").textContent, "Prompt Injection");
  assert.match(head.querySelector(".promo-queue__sub .promo-queue__ctx").textContent, /Sat 5 Dec, 15:00/);
  assert.equal(head.querySelector(".promo-queue__pos").textContent, "2 of 3");
  await head.querySelector(".promo-queue__step--next").click();
  assert.equal(shownPost(root), "later");
  await root.querySelector(".promo-queue__step--prev").click();
  assert.equal(shownPost(root), "week");
});

test("the More menu holds Edit, Reject, Skip, Back and Show collapsed, and runs them", async () => {
  const { root, doc, surface, requests } = mount({ params: { post: "soon" } });
  await surface.renderPromotionSurface();
  const foot = () => root.querySelector(".promo-queue__foot");
  const more = () => foot().querySelector('[data-act="more"]');
  const item = (name) => foot().querySelector(`.promo-more__menu [data-menu="${name}"]`);
  assert.equal(more().getAttribute("aria-expanded"), "false");
  assert.equal(foot().querySelector(".promo-more__menu"), null);
  // Approve and Request changes stay in the bar; the rest are minor actions a phone folds away.
  for (const act of ["approve", "request"]) assert.equal(foot().querySelector(`[data-act="${act}"]`).classList.contains("promo-desk__minor"), false, act);
  for (const act of ["edit", "reject", "skip", "back"]) assert.ok(foot().querySelector(`[data-act="${act}"]`).classList.contains("promo-desk__minor"), act);

  await more().click();
  assert.equal(more().getAttribute("aria-expanded"), "true");
  assert.deepEqual(foot().querySelectorAll(".dk-menu__item").map((node) => node.dataset.menu), ["edit", "reject", "skip", "back"]);
  assert.equal(item("back").disabled, true, "nothing acted on yet");
  // Esc closes it.
  await doc.dispatch("keydown", { key: "Escape", target: { tagName: "BODY" } });
  assert.equal(foot().querySelector(".promo-more__menu"), null);

  // Skip moves on; Reject posts and moves on; Back returns to the rejected post.
  await more().click();
  await item("skip").click();
  assert.equal(shownPost(root), "week");
  await more().click();
  await item("reject").click();
  await nextTicks(4);
  assert.deepEqual(posts(requests).map((r) => r.url), ["/api/promotion/units/week/reject"]);
  assert.equal(shownPost(root), "later");
  await more().click();
  assert.equal(item("back").disabled, false);
  await item("back").click();
  assert.equal(shownPost(root), "week");

  // Edit puts the post in edit mode: Save and Cancel take the bar.
  await more().click();
  await item("edit").click();
  assert.ok(foot().querySelector('[data-act="save"]'));
  assert.ok(foot().querySelector('[data-act="cancel-edit"]'));
  assert.equal(foot().querySelector('[data-act="more"]'), null);
});

test("the More menu offers Show collapsed as a switch when the post folds", async () => {
  const body = Array.from({ length: 12 }, (_, n) => `Line ${n} of a long post that folds under the more link.`).join("\n");
  const { root, surface, requests } = mount({ params: { post: "soon" }, body });
  await surface.renderPromotionSurface();
  const foot = () => root.querySelector(".promo-queue__foot");
  await foot().querySelector('[data-act="more"]').click();
  const toggle = () => foot().querySelector('.promo-more__menu [data-menu="collapsed"]');
  assert.equal(toggle().getAttribute("role"), "menuitemcheckbox");
  assert.equal(toggle().getAttribute("aria-checked"), "true", "collapsed by default");
  await toggle().click();
  assert.equal(foot().querySelector(".promo-more__menu"), null, "the menu closes");
  assert.equal(foot().querySelector('[data-act="collapsed"]').checked, false);
  await new Promise((resolve) => setTimeout(resolve, 700));
  assert.deepEqual(requests.filter((r) => r.method === "PATCH").map((r) => r.body), [{ "contentQueue.showCollapsed": false }]);
});

test("Request changes sends on Enter (Shift+Enter is a new line) and shows Send for review", async () => {
  const { root, doc, surface, requests } = mount({ params: { post: "soon" } });
  await surface.renderPromotionSurface();
  await doc.dispatch("keydown", { key: "r", target: { tagName: "BODY" } });
  const bar = root.querySelector(".promo-queue__foot .promo-desk__bar--request");
  const text = bar.querySelector("textarea");
  assert.equal(text.getAttribute("enterkeyhint"), "send", "the phone keyboard's Enter reads Send");
  assert.equal(bar.querySelector('[data-act="send-request"]').textContent, "Send for review");
  text.value = "Shorter, please";
  await text.dispatch("input");
  await text.dispatch("keydown", { key: "Enter", shiftKey: true });
  assert.equal(posts(requests).length, 0, "Shift+Enter does not send");
  await text.dispatch("keydown", { key: "Enter" });
  await nextTicks(4);
  assert.deepEqual(posts(requests), [{ url: "/api/promotion/units/soon/request-changes", method: "POST", body: { version: 1, body: "Shorter, please" } }]);
  assert.equal(shownPost(root), "week", "moves on to the next post");
});

function swipeTarget() {
  const listeners = {};
  return {
    addEventListener: (type, fn) => {
      listeners[type] = fn;
    },
    touch(type, x, y) {
      const point = { clientX: x, clientY: y };
      listeners[type](type === "touchstart" ? { touches: [point] } : { changedTouches: [point] });
    },
  };
}

test("a quick horizontal swipe steps through posts and never fights a text selection", () => {
  let selected = false;
  const view = { innerWidth: 390, getSelection: () => ({ isCollapsed: !selected }) };
  const steps = [];
  const node = swipeTarget();
  attachSwipe(view, node, { step: (delta) => steps.push(delta) });
  node.touch("touchstart", 300, 400);
  node.touch("touchend", 180, 410);
  node.touch("touchstart", 100, 400);
  node.touch("touchend", 220, 395);
  assert.deepEqual(steps, [1, -1], "left is the next post, right the previous");
  // Mostly vertical: a scroll, not a swipe.
  node.touch("touchstart", 300, 200);
  node.touch("touchend", 200, 420);
  // From the screen edge: the OS back gesture.
  node.touch("touchstart", 10, 400);
  node.touch("touchend", 200, 400);
  // With text selected (dragging a selection handle for an inline comment).
  selected = true;
  node.touch("touchstart", 300, 400);
  node.touch("touchend", 120, 400);
  assert.deepEqual(steps, [1, -1]);
});

test("isPhone follows the split breakpoint", () => {
  assert.equal(isPhone({ matchMedia: (query) => ({ matches: query === "(max-width: 820px)" }) }), true);
  assert.equal(isPhone({ matchMedia: () => ({ matches: false }) }), false);
  assert.equal(isPhone({}), false);
});

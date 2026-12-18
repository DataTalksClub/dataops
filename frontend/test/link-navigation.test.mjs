import assert from "node:assert/strict";
import test from "node:test";

import { parseWorkspaceLocation } from "../src/core/workspace.js";
import { bindInAppLinks, dialogLinkTarget, documentPathForClick, workspaceRouteForClick } from "../src/shell/link-navigation.js";

const locationRef = { href: "https://ops.example.test/bookkeeping", origin: "https://ops.example.test", pathname: "/bookkeeping", search: "" };
const parse = (raw) => parseWorkspaceLocation(raw, locationRef);

function anchor(href, attributes = {}) {
  const all = { href, ...attributes };
  const node = {
    getAttribute: (name) => (name in all ? all[name] : null),
    hasAttribute: (name) => name in all,
  };
  // The click lands on a child of the anchor (an icon, a label).
  return { closest: (selector) => (selector === "a[href]" ? node : null) };
}

function click(target, overrides = {}) {
  const event = {
    target, button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false,
    defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; },
    ...overrides,
  };
  return event;
}

const routeFor = (event) => workspaceRouteForClick(event, { locationRef, parseWorkspaceLocation: parse });

test("a plain click on a record link resolves to its workspace route", () => {
  const route = routeFor(click(anchor("/sponsors/deals/deal-1")));
  assert.equal(route.view, "sponsors");
  assert.equal(route.path, "/sponsors/deals/deal-1");
  assert.equal(route.params.get("dealId"), "deal-1");
  assert.equal(routeFor(click(anchor("/tasks?taskId=t1"))).modalTaskId, "t1");
  assert.equal(routeFor(click(anchor("https://ops.example.test/newsletter/issue-7"))).path, "/newsletter/issue-7");
});

test("the browser keeps every click that is not a plain in-app navigation", () => {
  const deal = "/sponsors/deals/deal-1";
  assert.equal(routeFor(click(anchor(deal), { ctrlKey: true })), null, "Ctrl-click opens a new tab");
  assert.equal(routeFor(click(anchor(deal), { metaKey: true })), null);
  assert.equal(routeFor(click(anchor(deal), { shiftKey: true })), null);
  assert.equal(routeFor(click(anchor(deal), { altKey: true })), null);
  assert.equal(routeFor(click(anchor(deal), { button: 1 })), null, "middle click");
  assert.equal(routeFor(click(anchor(deal, { target: "_blank" }))), null);
  assert.equal(routeFor(click(anchor(deal, { download: "" }))), null);
  assert.equal(routeFor(click(anchor(deal), { defaultPrevented: true })), null, "a surface that opened it in place keeps the click");
  assert.equal(routeFor(click(anchor("https://elsewhere.example/sponsors/deals/deal-1"))), null, "another origin");
  assert.equal(routeFor(click(anchor("/metrics#mtr-feeds"))), null, "a fragment scrolls, it is not a route");
  assert.equal(routeFor(click(anchor("/api/contracts/c1/pdf"))), null, "an API download is not a route");
  assert.equal(routeFor(click(anchor("/sponsor-docs/abc"))), null, "a standalone page is not a route");
  assert.equal(routeFor(click(anchor("/logout"))), null);
  assert.equal(routeFor(click(anchor("mailto:person@example.test"))), null);
  assert.equal(routeFor(click({ closest: () => null })), null, "not a link");
});

// As the knowledge surface resolves it: a `.md` address names a document under content/.
const localDocPathFromHref = (href) => (href.endsWith(".md") ? `content/${href.replace(/^\/+/, "").replace(/^content\//, "")}` : "");

function boundDocument({ canLeave = true, active = null } = {}) {
  let handler;
  const navigations = [];
  const documents = [];
  bindInAppLinks({
    canLeaveCurrentDocument: async () => canLeave,
    getActiveWorkspaceRoute: () => active,
    documentRef: { addEventListener: (type, listener) => { assert.equal(type, "click"); handler = listener; } },
    localDocPathFromHref,
    locationRef,
    openDocument: (path) => documents.push(path),
    navigateCanonicalWorkspace: (path, params, options) => navigations.push({ path, params, options }),
    parseWorkspaceLocation: parse,
  });
  return { dispatch: (event) => handler(event), navigations, documents };
}

test("an in-app link becomes one route change instead of a page load", async () => {
  const { dispatch, navigations } = boundDocument();
  const event = click(anchor("/sponsors/deals/deal-1"));
  dispatch(event);
  assert.equal(event.defaultPrevented, true, "the browser does not reload the application");
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(navigations.length, 1);
  assert.equal(navigations[0].path, "/sponsors/deals/deal-1");
  assert.equal(navigations[0].options.route.canonicalUrl, "/sponsors/deals/deal-1");
  assert.equal(navigations[0].options.history, undefined, "a pushed entry: Back returns to the page the link was on");
});

test("unsaved work can still refuse the navigation, and foreign links are left alone", async () => {
  const guarded = boundDocument({ canLeave: false });
  const event = click(anchor("/sponsors/deals/deal-1"));
  guarded.dispatch(event);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(event.defaultPrevented, true);
  assert.equal(guarded.navigations.length, 0, "the guard keeps the operator on the page");

  const { dispatch, navigations } = boundDocument();
  const external = click(anchor("https://elsewhere.example/page"));
  dispatch(external);
  await Promise.resolve();
  assert.equal(external.defaultPrevented, false);
  assert.equal(navigations.length, 0);
});

test("a link to a Task names a dialog, a link with its own page stays a page", () => {
  assert.deepEqual(dialogLinkTarget(parse("/tasks?taskId=t1")), { taskId: "t1" });
  assert.deepEqual(dialogLinkTarget(parse("/?taskId=t1")), { taskId: "t1" });
  assert.deepEqual(dialogLinkTarget(parse("/cards?cardId=c1&taskId=t1")), { cardId: "c1", taskId: "t1" });
  assert.deepEqual(dialogLinkTarget(parse("/cards?cardId=c1")), { cardId: "c1" }, "a Card is a dialog too");
  assert.deepEqual(dialogLinkTarget(parse("/cards/archive?cardId=c1")), { cardId: "c1" });
  assert.equal(dialogLinkTarget(parse("/cards")), null, "the board itself is a page");
  assert.equal(dialogLinkTarget(parse("/newsletter?card=c1")), null, "a Card over a named page opens that page");
  assert.equal(dialogLinkTarget(parse("/tasks")), null, "the queue itself is a page");
  assert.equal(dialogLinkTarget(parse("/sponsors/deals/deal-1")), null);
  assert.equal(dialogLinkTarget(parse("/sponsors/pipeline?taskId=t1")), null, "a Task over a named page opens that page");
});

test("a Task link opens its dialog over the page the operator is on", async () => {
  const active = parse("/sponsors/followups");
  const { dispatch, navigations } = boundDocument({ active, canLeave: false });
  const event = click(anchor("/?taskId=t1"));
  dispatch(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(navigations.length, 1, "no leave guard: the page under the dialog does not change");
  assert.equal(navigations[0].path, "/sponsors/followups", "the queue is not opened to carry the dialog");
  assert.equal(navigations[0].params.get("taskId"), "t1");

  const overCard = boundDocument({ active: parse("/newsletter") });
  overCard.dispatch(click(anchor("/cards?cardId=c1&taskId=t2")));
  assert.equal(overCard.navigations[0].path, "/newsletter");
  assert.equal(overCard.navigations[0].params.get("card"), "c1", "the Card opens under its Task, over this page");
  assert.equal(overCard.navigations[0].params.get("taskId"), "t2");
});

test("a Card link opens the Card dialog over the page the operator is on", () => {
  const { dispatch, navigations } = boundDocument({ active: parse("/plans/plan-1"), canLeave: false });
  const event = click(anchor("/cards?cardId=c1"));
  dispatch(event);
  assert.equal(event.defaultPrevented, true);
  assert.equal(navigations.length, 1, "no leave guard: the plan under the dialog does not change");
  assert.equal(navigations[0].path, "/plans/plan-1", "the Cards board is not opened to carry the dialog");
  assert.equal(navigations[0].params.get("card"), "c1");
  assert.equal(navigations[0].params.has("taskId"), false);

  // A Task dialog the page already shows belongs to another record: it closes.
  const overTask = boundDocument({ active: parse("/campaigns/card%3Ac0?taskId=t9") });
  overTask.dispatch(click(anchor("/cards?cardId=c1")));
  assert.equal(overTask.navigations[0].path, "/campaigns/card%3Ac0");
  assert.equal(overTask.navigations[0].params.get("card"), "c1");
  assert.equal(overTask.navigations[0].params.has("taskId"), false);
});

test("a link to a document opens it in the application instead of reloading it", () => {
  const template = "/06-finance/invoices/templates/payment-received.md";
  const deps = { locationRef, localDocPathFromHref };
  assert.equal(documentPathForClick(click(anchor(template)), deps), "content/06-finance/invoices/templates/payment-received.md");
  assert.equal(documentPathForClick(click(anchor(template), { ctrlKey: true }), deps), null, "Ctrl-click opens a new tab");
  assert.equal(documentPathForClick(click(anchor(template, { target: "_blank" })), deps), null);
  assert.equal(documentPathForClick(click(anchor("/api/files/notes.md")), deps), null, "an API download is not a document");
  assert.equal(documentPathForClick(click(anchor("/sponsor-docs/abc")), deps), null);
  assert.equal(routeFor(click(anchor("/?doc=template.finance.payment-received"))).path, "/", "a ?doc= on the queue address is just the queue");

  const { dispatch, navigations, documents } = boundDocument({ active: parse("/sponsors/deals/deal-1") });
  const event = click(anchor(template));
  dispatch(event);
  assert.equal(event.defaultPrevented, true, "the browser does not reload the application");
  assert.deepEqual(documents, ["content/06-finance/invoices/templates/payment-received.md"]);
  assert.equal(navigations.length, 0);
});

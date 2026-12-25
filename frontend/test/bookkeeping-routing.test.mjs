import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createBookkeepingRouter,
  emptyLedgerMarkup,
  LEDGER_PARAMS,
  ledgerClickAction,
  readBookkeepingRoute,
  writeBookkeepingRoute,
} from "../src/surfaces/finance/bookkeeping-ledger.js";
import { bookkeepingSurfaceMarkup } from "../src/surfaces/finance/bookkeeping-markup.js";

// Minimal DOM stub: tag + dataset + parent chain with a closest() that
// covers the selectors the ledger delegation uses. A row's link carries its
// `href`; a row finds it again through querySelector.
function node(tag, dataset = {}, parent = null, href = "") {
  const element = {
    tag: String(tag).toLowerCase(),
    dataset,
    parent,
    link: null,
    getAttribute: (name) => (name === "href" ? href : null),
    querySelector: (selector) => (element.link && selector.split(",").some((part) => matchesPart(element.link, part.trim())) ? element.link : null),
    closest(selector) {
      let current = element;
      const parts = String(selector).split(",").map((part) => part.trim());
      while (current) {
        if (parts.some((part) => matchesPart(current, part))) return current;
        current = current.parent;
      }
      return null;
    },
  };
  return element;
}

function matchesPart(element, part) {
  const tagMatch = part.match(/^([a-z]+)?(\[data-([a-z-]+)\])?$/);
  if (!tagMatch) return false;
  const [, tag, , attribute] = tagMatch;
  if (tag && element.tag !== tag) return false;
  if (attribute) {
    const key = attribute.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
    if (element.dataset?.[key] === undefined) return false;
  }
  return true;
}

test("statement evidence opens from a bank row without routing to a ledger transaction", () => {
  const row = node("tr", { bankOnly: "bank-1" });
  assert.equal(ledgerClickAction(node("td", {}, row)), null);
  const button = node("button", { viewBankStatement: "statement-1" }, row);
  assert.deepEqual(ledgerClickAction(node("svg", {}, button)), { action: "statement", id: "statement-1" });
});

test("the route is the month and the view; a row's record is not part of it", () => {
  const route = readBookkeepingRoute("?month=2026-11&tx=abc&view=");
  assert.deepEqual(route, { lens: "2026-11", view: "" });

  assert.equal(writeBookkeepingRoute({ lens: "2026-11", defaultLens: "2026-11", view: "" }), "");

  // The invoice list is a view of the ledger address; one invoice has a page of its own.
  const listQuery = writeBookkeepingRoute({ lens: "2026-11", defaultLens: "2026-10", view: "invoices" });
  assert.equal(listQuery, "?month=2026-11&view=invoices");
  assert.equal(readBookkeepingRoute("?view=invoices&invoice=draft-1").invoice, undefined);

  assert.equal(readBookkeepingRoute("?view=bogus").view, "");
  assert.equal(readBookkeepingRoute("?month=all").lens, "all");
  assert.equal(readBookkeepingRoute("?month=november").lens, "");
});

test("an old address with filter parameters opens the month unfiltered", () => {
  const route = readBookkeepingRoute("?month=2026-11&q=veselka&account=Card&dir=expense&category=Travel&tx=abc");
  assert.deepEqual(route, { lens: "2026-11", view: "" });
  // The address the surface writes back carries none of them.
  assert.equal(writeBookkeepingRoute({ ...route, defaultLens: "2026-10" }), "?month=2026-11");
  assert.deepEqual(LEDGER_PARAMS, ["month", "view"]);
});

test("the Bookkeeping view renders no filter controls", () => {
  const markup = bookkeepingSurfaceMarkup();
  const main = markup.slice(0, markup.indexOf('data-secondary="files"'));
  assert.doesNotMatch(main, /type="search"|<select|data-filter|bk-filters|data-shown-count|data-active-filters/);
  assert.doesNotMatch(main, /Search counterparty|All accounts|All categories|In &amp; out|>\s*Filters\b/);
  // Add transaction and the ⋯ menu share the header line with the month navigator.
  const header = main.slice(main.indexOf("<header"), main.indexOf("</header>"));
  assert.match(header, /data-period-toolbar[\s\S]*data-bookkeeping-add[\s\S]*data-more/);
  assert.equal(emptyLedgerMarkup({ lensTitle: "October 2026", e: (value) => value }).includes("filter"), false);
});

// A table row whose link names the record's address.
function linkedRow(dataset, href, linkDataset = {}) {
  const row = node("tr", dataset);
  const cell = node("td", {}, row);
  row.link = node("a", { recordLink: "", ...linkDataset }, cell, href);
  return { row, cell, link: row.link };
}

test("every row opens the record page its link names, from the link and from anywhere else on the row", () => {
  const posted = linkedRow({ tx: "tx-1" }, "/bookkeeping/transactions/tx-1", { openTx: "tx-1" });
  assert.deepEqual(ledgerClickAction(node("span", {}, posted.link)), { action: "record", href: "/bookkeeping/transactions/tx-1" });
  assert.deepEqual(ledgerClickAction(node("td", {}, posted.row)), { action: "record", href: "/bookkeeping/transactions/tx-1" });

  // The invoice-count icon of a payment with several invoices opens the payment.
  const iconButton = node("button", { openTx: "tx 2" }, node("td", {}, node("tr", { tx: "tx 2" })));
  assert.deepEqual(ledgerClickAction(iconButton), { action: "record", href: "/bookkeeping/transactions/tx%202" });

  // An invoice row of a split payment opens the payment.
  const allocation = linkedRow({ allocationParent: "tx-3" }, "/bookkeeping/transactions/tx-3", { openTx: "tx-3" });
  assert.deepEqual(ledgerClickAction(node("td", {}, allocation.row)), { action: "record", href: "/bookkeeping/transactions/tx-3" });

  // A forwarded invoice that is not posted yet opens its own page.
  const draft = linkedRow({ pendingInvoice: "draft-9" }, "/bookkeeping/invoices/draft-9", { openInvoiceReview: "draft-9" });
  assert.deepEqual(ledgerClickAction(node("td", {}, draft.row)), { action: "record", href: "/bookkeeping/invoices/draft-9" });
  assert.deepEqual(ledgerClickAction(draft.link), { action: "record", href: "/bookkeeping/invoices/draft-9" });

  // So does an invoice listed under the table as not paid yet, from its link and from the rest of its row.
  const unpaidRow = node("li", { unpaidInvoice: "draft-8" });
  const unpaid = node("a", { openInvoiceReview: "draft-8" }, unpaidRow, "/bookkeeping/invoices/draft-8");
  unpaidRow.link = unpaid;
  assert.deepEqual(ledgerClickAction(node("span", {}, unpaid)), { action: "record", href: "/bookkeeping/invoices/draft-8" });
  assert.deepEqual(ledgerClickAction(node("span", {}, unpaidRow)), { action: "record", href: "/bookkeeping/invoices/draft-8" });

  // A statement line without a transaction opens its page too.
  const line = linkedRow({ bankOnly: "bank-1" }, "/bookkeeping/statement-lines/2026-11/bank-1");
  assert.deepEqual(ledgerClickAction(node("span", {}, line.link)), { action: "record", href: "/bookkeeping/statement-lines/2026-11/bank-1" });
  assert.deepEqual(ledgerClickAction(node("td", {}, line.row)), { action: "record", href: "/bookkeeping/statement-lines/2026-11/bank-1" });

  // A posted owner withdrawal in the section below the table names its transaction on the row.
  assert.deepEqual(ledgerClickAction(node("td", {}, node("tr", { tx: "tx-4" }))), { action: "record", href: "/bookkeeping/transactions/tx-4" });

  const docButton = node("button", { viewDocument: "doc-1" }, node("td", {}, posted.row));
  assert.deepEqual(ledgerClickAction(docButton), { action: "document", id: "doc-1" });
});

test("form controls, deal links and empty space keep their own behavior", () => {
  const row = node("tr", { tx: "tx-7" });
  const cell = node("td", {}, row);
  assert.equal(ledgerClickAction(node("select", { inlineField: "category", id: "tx-7" }, cell)), null);
  assert.equal(ledgerClickAction(node("button", {}, cell)), null);
  assert.equal(ledgerClickAction(node("input", {}, cell)), null);
  assert.equal(ledgerClickAction(node("a", { dealLink: "" }, cell)), null);

  assert.equal(ledgerClickAction(node("td", {}, node("tbody", {}, node("table")))), null);
  assert.equal(ledgerClickAction(null), null);
});

test("opening a view pushes history; Back restores the list context", () => {
  const pushes = [], replaces = [];
  const locationRef = { pathname: "/bookkeeping", search: "" };
  const historyRef = {
    state: null,
    pushState: (_state, _title, url) => { pushes.push(url); locationRef.search = url.slice("/bookkeeping".length); },
    replaceState: (_state, _title, url) => { replaces.push(url); locationRef.search = url.slice("/bookkeeping".length); },
  };
  const listeners = new Map();
  const originalAddEventListener = globalThis.addEventListener;
  globalThis.addEventListener = (name, listener) => listeners.set(name, listener);
  let rendered = 0;
  const state = { lens: "2026-11", defaultLens: "2026-11", view: "" };
  try {
    const router = createBookkeepingRouter({
      locationRef,
      historyRef,
      getRoute: () => ({ ...state }),
      setRoute: (route) => {
        state.lens = route.lens || state.defaultLens;
        state.view = route.view;
      },
      render: () => { rendered += 1; },
    });
    // Opening the forwarded-invoice list pushes ?view= next to the list context.
    state.view = "invoices";
    router.sync({ push: true });
    assert.deepEqual(pushes, ["/bookkeeping?view=invoices"]);
    assert.deepEqual(replaces, []);

    // Browser Back drops ?view= and shows the same list.
    locationRef.search = "";
    listeners.get("popstate")();
    assert.equal(state.view, "");
    assert.equal(rendered, 1);
    // The URL already matches, so no redundant history write happens.
    assert.deepEqual(replaces, []);

    // Forward to the forwarded-invoice list shows that view again.
    locationRef.search = "?view=invoices";
    listeners.get("popstate")();
    assert.equal(state.view, "invoices");
    assert.equal(rendered, 2);

    // A re-render in another month replaces in place instead of pushing.
    state.view = "";
    state.lens = "2026-09";
    router.sync();
    assert.deepEqual(pushes, ["/bookkeeping?view=invoices"]);
    assert.equal(replaces.at(-1), "/bookkeeping?month=2026-09");
  } finally {
    globalThis.addEventListener = originalAddEventListener;
  }
});

// A router wired to counters on a fresh history stub; `route` is the
// surface state it reports.
function routerHarness({ pathname = "/bookkeeping", isLive } = {}) {
  const writes = [], signals = [];
  const listeners = new Map();
  const locationRef = { pathname, search: "" };
  const historyRef = {
    state: null,
    pushState: (state, _title, url) => { writes.push(["push", url, state]); locationRef.search = url.slice(pathname.length); historyRef.state = state; },
    replaceState: (state, _title, url) => { writes.push(["replace", url]); locationRef.search = url.slice(pathname.length); historyRef.state = state; },
  };
  const route = { lens: "", defaultLens: "", view: "" };
  const calls = { set: 0, rendered: 0 };
  const originalAddEventListener = globalThis.addEventListener;
  globalThis.addEventListener = (name, listener, options) => {
    listeners.set(name, listener);
    if (options?.signal) signals.push(options.signal);
  };
  const router = createBookkeepingRouter({
    locationRef,
    historyRef,
    getRoute: () => ({ ...route }),
    setRoute: (next) => { calls.set += 1; Object.assign(route, next); },
    render: () => { calls.rendered += 1; },
    isLive,
  });
  return {
    router, calls, writes, signals, locationRef, historyRef, route,
    popstate: () => listeners.get("popstate")?.(),
    restore: () => { globalThis.addEventListener = originalAddEventListener; },
  };
}

test("Back to another workspace is the shell's: the surface neither restores nor rewrites it", () => {
  const harness = routerHarness({ pathname: "/inventory" });
  try {
    harness.locationRef.search = "?month=2026-11";
    harness.popstate();
    harness.router.sync({ push: true });
    assert.deepEqual(harness.calls, { set: 0, rendered: 0 });
    assert.deepEqual(harness.writes, []);
  } finally {
    harness.restore();
  }
});

test("a surface the shell replaced no longer reads or writes history", () => {
  let live = true;
  const harness = routerHarness({ isLive: () => live });
  try {
    live = false;
    harness.locationRef.search = "?view=files";
    harness.popstate();
    harness.router.sync({ push: true });
    assert.equal(harness.calls.set, 0);
    assert.deepEqual(harness.writes, []);

    live = true;
    harness.popstate();
    assert.equal(harness.calls.set, 1);
  } finally {
    harness.restore();
  }
});

test("the back button of a view returns to the entry it was opened from", () => {
  const harness = routerHarness();
  let backs = 0;
  harness.historyRef.back = () => { backs += 1; };
  try {
    // A direct address has no entry to return to.
    assert.equal(harness.router.returnToPrevious(), false);

    // Opening a view pushes an entry marked as opened from the one below it.
    harness.route.view = "files";
    harness.router.sync({ push: true });
    assert.deepEqual(harness.writes, [["push", "/bookkeeping?view=files", { bookkeepingOpenedFrom: true }]]);
    assert.equal(harness.router.returnToPrevious(), true);
    assert.equal(backs, 1);

    // On the entry below, the one Back restored, there is nothing to return to.
    harness.historyRef.state = null;
    assert.equal(harness.router.returnToPrevious(), false);
    assert.equal(backs, 1);
  } finally {
    harness.restore();
  }
});

test("a new router retires the previous surface's Back/Forward listener", () => {
  const first = routerHarness();
  const second = routerHarness();
  try {
    assert.equal(first.signals.length, 1);
    assert.equal(first.signals[0].aborted, true);
    assert.equal(second.signals.length, 1);
    assert.equal(second.signals[0].aborted, false);
  } finally {
    second.restore();
  }
});

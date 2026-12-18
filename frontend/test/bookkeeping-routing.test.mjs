import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createBookkeepingRouter,
  emptyLedgerMarkup,
  LEDGER_PARAMS,
  ledgerClickAction,
  markSelectedLedgerRow,
  readBookkeepingRoute,
  writeBookkeepingRoute,
} from "../src/surfaces/finance/bookkeeping-ledger.js";
import { bookkeepingSurfaceMarkup } from "../src/surfaces/finance/bookkeeping-markup.js";

// Minimal DOM stub: tag + dataset + parent chain with a closest() that
// covers the selectors the ledger delegation uses.
function node(tag, dataset = {}, parent = null) {
  const element = {
    tag: String(tag).toLowerCase(),
    dataset,
    parent,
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

test("the route keeps the month next to the open item", () => {
  const route = readBookkeepingRoute("?month=2026-11&tx=abc&view=&invoice=");
  assert.deepEqual(route, { lens: "2026-11", tx: "abc", view: "", invoice: "" });

  const query = writeBookkeepingRoute({ lens: "2026-11", defaultLens: "2026-11", tx: "abc", view: "", invoice: "" });
  assert.equal(query, "?tx=abc");

  const invoiceQuery = writeBookkeepingRoute({
    lens: "2026-11", defaultLens: "2026-10", tx: "", view: "invoices", invoice: "draft-1",
  });
  assert.equal(invoiceQuery, "?month=2026-11&view=invoices&invoice=draft-1");

  // The invoice id never travels without the invoice review.
  const dropped = writeBookkeepingRoute({
    lens: "2026-11", defaultLens: "2026-10", tx: "", view: "", invoice: "draft-1",
  });
  assert.equal(dropped, "?month=2026-11");

  assert.equal(readBookkeepingRoute("?view=bogus").view, "");
  assert.equal(readBookkeepingRoute("?month=all").lens, "all");
  assert.equal(readBookkeepingRoute("?month=november").lens, "");
});

test("an old address with filter parameters opens the month unfiltered", () => {
  const route = readBookkeepingRoute("?month=2026-11&q=veselka&account=Card&dir=expense&category=Travel&tx=abc");
  assert.deepEqual(route, { lens: "2026-11", tx: "abc", view: "", invoice: "" });
  // The address the surface writes back carries none of them.
  assert.equal(writeBookkeepingRoute({ ...route, defaultLens: "2026-10" }), "?month=2026-11&tx=abc");
  assert.deepEqual(LEDGER_PARAMS, ["month", "tx", "view", "invoice"]);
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

test("clicking any line item opens that item, never the full invoice list", () => {
  const postedRow = node("tr", { tx: "tx-1" });
  const whoCell = node("td", {}, postedRow);
  const whoLink = node("a", { openTx: "tx-1" }, whoCell);
  assert.deepEqual(ledgerClickAction(node("span", {}, whoLink)), { action: "transaction", id: "tx-1" });

  const multiRow = node("tr", { tx: "tx-2" });
  const iconButton = node("button", { openTx: "tx-2" }, node("td", {}, multiRow));
  assert.deepEqual(ledgerClickAction(iconButton), { action: "transaction", id: "tx-2" });

  // Allocation children carry no data-tx row: the payment link must still
  // open the parent transaction instead of navigating away.
  const allocationRow = node("tr", { allocationParent: "tx-3" });
  const paymentLink = node("a", { openTx: "tx-3" }, node("td", {}, allocationRow));
  assert.deepEqual(ledgerClickAction(node("span", {}, paymentLink)), { action: "transaction", id: "tx-3" });

  // A pending draft row opens that draft for review from any cell.
  const draftRow = node("tr", { pendingInvoice: "draft-9" });
  assert.deepEqual(ledgerClickAction(node("td", {}, draftRow)), { action: "invoice", id: "draft-9" });
  const draftLink = node("a", { openInvoiceReview: "draft-9" }, node("td", {}, draftRow));
  assert.deepEqual(ledgerClickAction(draftLink), { action: "invoice", id: "draft-9" });

  // A posted row still opens its own dialog.
  assert.deepEqual(ledgerClickAction(node("td", {}, node("tr", { tx: "tx-4" }))), { action: "transaction", id: "tx-4" });

  const docButton = node("button", { viewDocument: "doc-1" }, node("td", {}, postedRow));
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

test("the open row is highlighted in the rendered table", () => {
  const seen = [];
  const ledger = {
    querySelectorAll: () => [{
      dataset: { tx: "tx-1" },
      setAttribute: (name, value) => seen.push(["tx-1", name, value]),
      removeAttribute: (name) => seen.push(["tx-1", `no-${name}`]),
    }, {
      dataset: { tx: "tx-2" },
      setAttribute: (name, value) => seen.push(["tx-2", name, value]),
      removeAttribute: (name) => seen.push(["tx-2", `no-${name}`]),
    }],
  };
  markSelectedLedgerRow(ledger, "tx-2");
  assert.deepEqual(seen, [["tx-1", "no-aria-selected"], ["tx-2", "aria-selected", "true"]]);
});

test("opening an item pushes history; Back restores the list context", () => {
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
  const entries = [{ id: "tx-1" }, { id: "tx-2" }];
  let rendered = 0, opened = null, closed = 0, drafted = null;
  const state = { lens: "2026-11", defaultLens: "2026-11", tx: "", view: "", invoice: "" };
  try {
    const router = createBookkeepingRouter({
      locationRef,
      historyRef,
      getRoute: () => ({ ...state }),
      setRoute: (route) => {
        state.lens = route.lens || state.defaultLens;
        state.view = route.view;
        state.invoice = route.invoice;
        state.tx = route.tx;
      },
      render: () => { rendered += 1; },
      findEntry: (id) => entries.find((entry) => entry.id === id) || null,
      openEntry: (entry) => { opened = entry.id; },
      closeEntry: () => { closed += 1; state.tx = ""; },
      openDraft: (invoiceId) => { drafted = invoiceId; },
    });
    // Opening a transaction pushes ?tx= next to the list context.
    state.tx = "tx-1";
    router.sync({ push: true });
    assert.deepEqual(pushes, ["/bookkeeping?tx=tx-1"]);
    assert.deepEqual(replaces, []);

    // Browser Back drops ?tx= and closes the item on the same list.
    locationRef.search = "";
    listeners.get("popstate")();
    assert.equal(state.tx, "");
    assert.equal(state.view, "");
    assert.equal(opened, null);
    assert.equal(closed, 1);
    assert.equal(rendered, 1);
    // The URL already matches, so no redundant history write happens.
    assert.deepEqual(replaces, []);

    // Back to an invoice draft reopens that draft, not the full list.
    locationRef.search = "?view=invoices&invoice=draft-9";
    listeners.get("popstate")();
    assert.equal(state.view, "invoices");
    assert.equal(drafted, "draft-9");
    assert.equal(rendered, 2);

    // A re-render in another month replaces in place instead of pushing.
    state.view = "";
    state.invoice = "";
    state.lens = "2026-09";
    router.sync();
    assert.deepEqual(pushes, ["/bookkeeping?tx=tx-1"]);
    assert.equal(replaces.at(-1), "/bookkeeping?month=2026-09");
  } finally {
    globalThis.addEventListener = originalAddEventListener;
  }
});

test("Back to the forwarded-invoice list with no open draft leaves the list on its own", () => {
  const locationRef = { pathname: "/bookkeeping", search: "" };
  const historyRef = {
    state: null,
    pushState: () => {},
    replaceState: () => {},
  };
  const listeners = new Map();
  const originalAddEventListener = globalThis.addEventListener;
  globalThis.addEventListener = (name, listener) => listeners.set(name, listener);
  const drafted = [];
  try {
    createBookkeepingRouter({
      locationRef,
      historyRef,
      getRoute: () => ({ lens: "", defaultLens: "", tx: "", view: "", invoice: "" }),
      setRoute: () => {},
      render: () => {},
      findEntry: () => null,
      openEntry: () => {},
      closeEntry: () => {},
      // An empty id is how the surface closes a draft left open by an
      // earlier visit.
      openDraft: (invoiceId) => { drafted.push(invoiceId); },
    });
    locationRef.search = "?view=invoices&invoice=draft-9";
    listeners.get("popstate")();
    locationRef.search = "?view=invoices";
    listeners.get("popstate")();
    assert.deepEqual(drafted, ["draft-9", ""]);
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
  const route = { lens: "", defaultLens: "", tx: "", view: "", invoice: "" };
  const calls = { set: 0, rendered: 0, opened: 0, closed: 0, drafted: [] };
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
    findEntry: () => null,
    openEntry: () => { calls.opened += 1; },
    closeEntry: () => { calls.closed += 1; },
    openDraft: (invoiceId) => { calls.drafted.push(invoiceId); },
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
    assert.deepEqual(harness.calls, { set: 0, rendered: 0, opened: 0, closed: 0, drafted: [] });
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
    harness.locationRef.search = "?tx=tx-1";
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

test("the back button and Close return to the entry an item was opened from", () => {
  const harness = routerHarness();
  let backs = 0;
  harness.historyRef.back = () => { backs += 1; };
  try {
    // A direct address has no entry to return to.
    assert.equal(harness.router.returnToPrevious(), false);

    // Opening an item pushes an entry marked as opened from the one below it.
    harness.route.tx = "tx-1";
    harness.router.sync({ push: true });
    assert.deepEqual(harness.writes, [["push", "/bookkeeping?tx=tx-1", { bookkeepingOpenedFrom: true }]]);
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

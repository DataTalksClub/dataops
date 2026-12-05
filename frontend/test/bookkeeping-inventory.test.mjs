import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeHtml } from "../src/core/html.js";
import { createBookkeepingInventory } from "../src/surfaces/finance/bookkeeping-inventory.js";

function fakeHost() {
  const listeners = new Map();
  return {
    listeners,
    innerHTML: "",
    addEventListener(name, handler) { listeners.set(name, handler); },
  };
}

const laptop = {
  id: "inv-laptop", transactionId: "tx-1", name: "Laptop", type: "computer",
  vendor: "Amazon", acquisitionDate: "2026-03-19", amount: "1813.58",
  currency: "EUR", amountEur: "1813.58", status: "in-use", usage: "active",
  source: {
    transactionId: "tx-1", description: "MacBook Pro 14", counterparty: "Amazon",
    date: "2026-03-19", amount: "1813.58", currency: "EUR", amountEur: "1813.58",
  },
};
const headset = {
  id: "inv-headset", transactionId: "tx-2", name: "Stereo Headset", type: "audio",
  vendor: "Amazon", acquisitionDate: "2025-06-18", amount: "35.40",
  currency: "EUR", amountEur: "35.40", status: "disposed", disposedDate: "2026-09-01",
  disposals: [{ id: "d-1", kind: "sold", date: "2026-09-01", proceeds: "20.00", currency: "EUR", notes: "eBay" }],
};

function mount({ inventoryPages, putResponses = [], putFails = false, putGate = null, loadFailures = 0 } = {}) {
  const host = fakeHost();
  const surface = {
    querySelector: (selector) => (selector === "[data-inventory]" ? host : null),
  };
  const status = [];
  const calls = [];
  const opened = [];
  const documents = [];
  let page = 0;
  let failures = loadFailures;
  const api = async (path, options = {}) => {
    calls.push([path, options.method || "GET", options.body ? JSON.parse(options.body) : undefined]);
    if (path === "/inventory") {
      if (failures > 0) {
        failures -= 1;
        throw new Error("Could not load /api/bookkeeping/inventory: the server returned an error (500).");
      }
      return { items: inventoryPages[Math.min(page++, inventoryPages.length - 1)] };
    }
    if (path.startsWith("/inventory/") && options.method === "PUT" && putFails) throw new Error("boom");
    if (path.startsWith("/inventory/") && options.method === "PUT" && putGate) {
      const id = decodeURIComponent(path.split("/").pop());
      await putGate(id);
      return { ...pendingSynthetic.find((item) => item.id === id), status: "in-use" };
    }
    if (path.startsWith("/inventory/") && options.method === "PUT") return putResponses.shift() ?? { ...laptop, ...JSON.parse(options.body) };
    throw new Error(`unexpected ${options.method || "GET"} ${path}`);
  };
  const errors = [];
  const safeAction = async (action, fallback) => {
    try { await action(); } catch (error) { errors.push(`${fallback}: ${error.message}`); }
  };
  const view = createBookkeepingInventory({
    surface, api, escapeHtml, safeAction,
    setStatus: (text) => status.push(text),
    todayIsoDate: () => "2037-03-15",
    openTransaction: (id) => opened.push(id),
    openDocument: (id) => documents.push(id),
  });
  // A target whose closest() answers every probed selector from one map.
  const dispatch = (name, probes, extra = {}) =>
    host.listeners.get(name)({ target: { closest: (probe) => probes[probe] ?? null, ...extra } });
  const click = (probes) => dispatch("click", probes);
  return { view, host, calls, status, errors, opened, documents, click };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

test("loads the inventory and renders items with the on-balance total", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, headset]] });
  await view.renderInventory();
  assert.match(host.innerHTML, /Laptop/);
  assert.match(host.innerHTML, /Stereo Headset/);
  // One total; the disposed headset has left it.
  assert.match(host.innerHTML, /1 item · €1,813\.58/);
  assert.doesNotMatch(host.innerHTML, /on balance|awaiting delivery|data-inv-pending/i);
  assert.match(host.innerHTML, /is-disposed/);
});

test("a refresh behind a rendered list keeps it in place until the new one arrives", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop], [{ ...laptop, name: "Laptop updated" }]] });
  await view.renderInventory();
  const refreshing = view.renderInventory();
  // No "Loading inventory…" flash and no jump to the top while Add refreshes the list.
  assert.match(host.innerHTML, /Laptop/);
  await refreshing;
  assert.match(host.innerHTML, /updated/);
});

test("an empty inventory explains that purchases land automatically", async () => {
  const { view, host } = mount({ inventoryPages: [[]] });
  await view.renderInventory();
  assert.match(host.innerHTML, /No inventory yet/);
  assert.match(host.innerHTML, /land here automatically/);
});

test("no row, in any state, has Details, Edit or a form control", async () => {
  const returned = { ...laptop, id: "inv-returned", status: "returned", returnedDate: "2026-09-01",
    notes: "Back to the vendor", images: [{ url: "https://example.test/a.png" }],
    disposals: [{ id: "d-2", kind: "returned", date: "2026-09-01" }] };
  const { view, host } = mount({ inventoryPages: [[laptop, headset, pendingMac, returned]] });
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /<details|<summary|Details|\bEdit\b|data-inv-(edit|details|field|dispose|remove|image|disposal|done)|<select|<textarea|<input|Payment</);
  // Stored notes, pictures and exit history stay in the data; the list is not their reader.
  assert.doesNotMatch(host.innerHTML, /Back to the vendor|a\.png|Exit records/);
});

test("Mark received is the only action, and only on pending rows", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, headset, pendingMac, { ...laptop, id: "inv-idle", usage: "idle" }]] });
  await view.renderInventory();
  assert.equal(host.innerHTML.match(/data-inv-received=/g).length, 1);
  const rowOf = (id) => host.innerHTML.slice(host.innerHTML.indexOf(`data-inv="${id}"`)).split("</li>")[0];
  assert.match(rowOf(pendingMac.id), /data-inv-received="inv-pending"[^>]*aria-label="Mark Synthetic Notebook received">Mark received<\/button>/);
  for (const id of ["inv-laptop", "inv-idle", headset.id]) assert.doesNotMatch(rowOf(id), /<button[^>]*data-inv-received/);
  // Every other button on any row is an invoice link.
  const buttons = host.innerHTML.match(/<button[^>]*>/g).filter((tag) => !/data-inv-received|data-inv-document|data-inv-source/.test(tag));
  assert.deepEqual(buttons, []);
});

test("only exceptions carry a state; both exits have a tinted chip", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, headset, pendingMac]] });
  await view.renderInventory();
  const row = (id) => host.innerHTML.slice(host.innerHTML.indexOf(`data-inv="${id}"`)).split("</li>")[0];
  // In use is the resting state and says nothing.
  assert.doesNotMatch(row("inv-laptop"), /In use|bk-inv-chip/);
  assert.match(row("inv-laptop"), /<span class="bk-inv-date">2026-03-19<\/span>/);
  assert.match(row(headset.id), /dk-badge dk-badge--danger bk-inv-chip">Disposed · 2026-09-01<\/span>/);
  assert.doesNotMatch(host.innerHTML, /bk-inv-chip">(returned|disposed|sold)/);
  const returned = { ...laptop, status: "returned", returnedDate: "2026-09-01" };
  const again = mount({ inventoryPages: [[returned]] });
  await again.view.renderInventory();
  assert.match(again.host.innerHTML, /dk-badge dk-badge--danger bk-inv-chip">Returned · 2026-09-01<\/span>/);
  const idle = mount({ inventoryPages: [[{ ...laptop, usage: "idle" }]] });
  await idle.view.renderInventory();
  assert.match(idle.host.innerHTML, /<span class="bk-inv-state">Idle<\/span>/);
});

test("an item without an allocated document opens its payment from a short Invoice link", async () => {
  const { view, host, opened, documents, click } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  assert.match(host.innerHTML, /data-inv-source="tx-1"[^>]*>Invoice<\/button>/);
  assert.doesNotMatch(host.innerHTML, /data-inv-document/);
  assert.match(host.innerHTML, /1 item · €1,813\.58/);
  // The link never repeats the bank description or the item name.
  assert.doesNotMatch(host.innerHTML, />[^<]*MacBook Pro 14[^<]*</);
  click({ "[data-inv-source]": { dataset: { invSource: "tx-1" } } });
  assert.deepEqual(opened, ["tx-1"]);
  assert.deepEqual(documents, []);
});

// Three items bought on one payment, each allocated its own invoice PDF.
const sharedPayment = ["a", "b", "c"].map((key, index) => ({
  id: `inv-shared-${key}`, transactionId: "tx-shared", allocationId: `alloc-${key}`,
  name: `Synthetic accessory with a deliberately long product title ${key.toUpperCase()}`,
  type: "accessory", vendor: "Synthetic Shop", acquisitionDate: "2026-10-0" + (index + 1),
  amount: `${(index + 1) * 10}.00`, currency: "EUR", amountEur: `${(index + 1) * 10}.00`,
  status: "in-use", usage: "active",
  source: {
    transactionId: "tx-shared", allocationId: `alloc-${key}`, documentId: `doc-${key}`,
    invoiceNumber: `SYN-00${index + 1}`, description: `Synthetic accessory ${key}`,
    counterparty: "Synthetic Shop", date: "2026-10-01", amount: `${(index + 1) * 10}.00`, currency: "EUR",
  },
}));

test("items sharing one payment each open their own allocated invoice", async () => {
  const { view, host, opened, documents, click } = mount({ inventoryPages: [sharedPayment] });
  await view.renderInventory();
  for (const [index, key] of ["a", "b", "c"].entries()) {
    assert.match(host.innerHTML, new RegExp(`data-inv-document="doc-${key}"[^>]*>Invoice <span class="bk-inv-link__no">SYN-00${index + 1}</span></button>`));
    click({ "[data-inv-document]": { dataset: { invDocument: `doc-${key}` } } });
  }
  assert.deepEqual(documents, ["doc-a", "doc-b", "doc-c"]);
  assert.deepEqual(opened, []);
  // Each row carries its own PDF only; there is no second link to the shared payment.
  assert.doesNotMatch(host.innerHTML, /data-inv-source|Payment/);
});

test("an allocated invoice without a number still reads just Invoice", async () => {
  const [first] = sharedPayment;
  const unnumbered = { ...first, source: { ...first.source, invoiceNumber: undefined } };
  const { view, host } = mount({ inventoryPages: [[unnumbered]] });
  await view.renderInventory();
  assert.match(host.innerHTML, /data-inv-document="doc-a"[^>]*>Invoice<\/button>/);
});

test("clicking the record opens the invoice it came from", async () => {
  const { view, click, opened } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  click({ "[data-inv]": { dataset: { inv: laptop.id } } });
  assert.deepEqual(opened, [laptop.source.transactionId]);
});

test("clicks inside the note or type controls never open the invoice", async () => {
  const { view, click, opened } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  click({ "input, select, button, a": { dataset: {} } });
  assert.deepEqual(opened, []);
});

test("a record without an invoice source is not clickable", async () => {
  const orphan = { ...laptop, id: "inv-orphan", source: undefined };
  const { view, host, click, opened } = mount({ inventoryPages: [[laptop, orphan]] });
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /is-openable[^>]*data-inv="inv-orphan"/);
  click({ "[data-inv]": { dataset: { inv: "inv-orphan" } } });
  assert.deepEqual(opened, []);
});

const pendingMac = {
  id: "inv-pending", transactionId: "tx-3", name: "Synthetic Notebook", type: "computer",
  vendor: "Synthetic Shop", acquisitionDate: "2026-11-20", amount: "2000.00",
  currency: "EUR", amountEur: "2000.00", status: "awaiting-delivery", usage: "active",
};

test("a paid pending item is marked Pending in its own row and counted in the one total", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, pendingMac]] });
  await view.renderInventory();
  const pendingRow = host.innerHTML.slice(host.innerHTML.indexOf('data-inv="inv-pending"')).split("</li>")[0];
  assert.match(pendingRow, /bk-inv-chip" data-inv-chip="awaiting-delivery">Pending<\/span>\s*<span class="bk-inv-date" title="Paid 2026-11-20">2026-11-20<\/span>/);
  assert.doesNotMatch(pendingRow, /actively used|In use/);
  // No banner, no separate counter, no pending grouping.
  assert.doesNotMatch(host.innerHTML, /data-inv-pending|awaiting delivery|Awaiting delivery|not on balance/);
  // 1813.58 + 2000.00 in one total, in date order (no pending-first grouping).
  assert.match(host.innerHTML, /2 items · €3,813\.58/);
  assert.ok(host.innerHTML.indexOf("inv-pending") < host.innerHTML.indexOf("inv-laptop"));
  assert.match(pendingRow, /data-inv-received/);
});

test("Mark received moves a pending item to in use", async () => {
  const { view, host, calls, status, click } = mount({
    inventoryPages: [[pendingMac]],
    putResponses: [{ ...pendingMac, status: "in-use", receivedDate: "2037-03-15" }],
  });
  await view.renderInventory();
  click({ "[data-inv-received]": { dataset: { invReceived: pendingMac.id } } });
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${pendingMac.id}`, "PUT", { delivery: "received", receivedDate: "2037-03-15" }]);
  assert.match(status.at(-1), /Marked received/);
  assert.doesNotMatch(host.innerHTML, /data-inv-received|Pending/);
});

test("a double tap on Mark received sends one request and the total stays", async () => {
  const { view, host, calls, click } = mount({
    inventoryPages: [[laptop, pendingMac]],
    putResponses: [{ ...pendingMac, status: "in-use", receivedDate: "2037-03-15" }],
  });
  await view.renderInventory();
  const total = host.innerHTML.match(/data-inv-total[^>]*>\s*([^<]*?)\s*<\/p>/)[1];
  const button = { dataset: { invReceived: pendingMac.id } };
  click({ "[data-inv-received]": button });
  click({ "[data-inv-received]": button });
  await flush();
  assert.equal(calls.filter(([, method]) => method === "PUT").length, 1);
  assert.equal(host.innerHTML.match(/data-inv-total[^>]*>\s*([^<]*?)\s*<\/p>/)[1], total);
});

test("a failed Mark received hands the button back", async () => {
  const { view, host, errors, click } = mount({ inventoryPages: [[pendingMac]], putFails: true });
  await view.renderInventory();
  const button = { dataset: { invReceived: pendingMac.id } };
  click({ "[data-inv-received]": button });
  await flush();
  assert.equal(errors.length, 1);
  // The control is back, enabled, and can be tried again.
  assert.match(host.innerHTML, /data-inv-received="inv-pending"\s+aria-label/);
});

const dollarBox = {
  id: "inv-usd", transactionId: "tx-4", name: "Synthetic Mini PC", type: "computer",
  vendor: "Synthetic Shop", acquisitionDate: "2026-11-20", amount: "3899.00", currency: "USD",
  status: "awaiting-delivery",
};

test("items paid in another currency are listed beside the total, never counted as zero", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, pendingMac, dollarBox]] });
  await view.renderInventory();
  assert.match(host.innerHTML, /3 items · €3,813\.58 \+ 3,899\.00 USD \(not converted to EUR\)/);
  const pendingRow = host.innerHTML.slice(host.innerHTML.indexOf('data-inv="inv-usd"'));
  assert.match(pendingRow, /<span class="bk-inv-amount">3,899\.00 USD<\/span>/);
});

test("the total lists unconverted items the same way", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, { ...dollarBox, status: "in-use", usage: "idle" }]] });
  await view.renderInventory();
  assert.match(host.innerHTML, /2 items · €1,813\.58 \+ 3,899\.00 USD \(not converted to EUR\)/);
});

test("an item with a recorded EUR value is added in EUR, and currencies are grouped", async () => {
  const { view, host } = mount({ inventoryPages: [[
    laptop,
    { ...dollarBox, status: "in-use", amountEur: "3600.00" },
    { ...dollarBox, id: "inv-usd-2", acquisitionDate: "2026-10-02", status: "in-use" },
    { ...dollarBox, id: "inv-gbp", acquisitionDate: "2026-10-01", currency: "GBP", status: "in-use" },
  ]] });
  await view.renderInventory();
  // 1813.58 + 3600.00 in EUR, then the unconverted USD and GBP sums in list order.
  assert.match(host.innerHTML, /4 items · €5,413\.58 \+ 3,899\.00 USD \+ 3,899\.00 GBP \(not converted to EUR\)/);
  const converted = host.innerHTML.slice(host.innerHTML.indexOf('data-inv="inv-usd"'));
  assert.match(converted, /<span class="bk-inv-amount">€3,600\.00<\/span>/);
});

test("a failed load is the list's own state, with a Retry, not a toast", async () => {
  const { view, host, calls, errors, click } = mount({ inventoryPages: [[laptop]], loadFailures: 1 });
  await view.renderInventory();
  assert.match(host.innerHTML, /class="dk-callout dk-callout--danger bk-inv-error" data-inv-error role="alert"/);
  assert.match(host.innerHTML, /Could not load inventory/);
  assert.match(host.innerHTML, /the server returned an error \(500\)/);
  assert.match(host.innerHTML, /<button type="button" class="dk-button dk-button--secondary" data-inv-retry>Retry<\/button>/);
  assert.doesNotMatch(host.innerHTML, /Loading inventory/);
  assert.deepEqual(errors, []);
  click({ "[data-inv-retry]": { dataset: {} } });
  // Only a retry shows the loading line, in place of the error.
  assert.match(host.innerHTML, /Loading inventory/);
  await flush();
  assert.deepEqual(calls.map(([path, method]) => `${method} ${path}`), ["GET /inventory", "GET /inventory"]);
  assert.match(host.innerHTML, /Laptop/);
  assert.doesNotMatch(host.innerHTML, /data-inv-error/);
});

const pendingSynthetic = [pendingMac, { ...pendingMac, id: "inv-pending-b", name: "Synthetic Monitor" }];

test("overlapping receipts: A completing never re-enables B, and an Add refresh does not either", async () => {
  const gates = new Map();
  const { view, host, calls, click } = mount({
    inventoryPages: [pendingSynthetic, pendingSynthetic],
    putGate: (id) => new Promise((resolve) => gates.set(id, resolve)),
  });
  await view.renderInventory();
  const tap = (id) => click({ "[data-inv-received]": { dataset: { invReceived: id } } });
  const puts = () => calls.filter(([, method]) => method === "PUT").map(([path]) => path);
  const disabled = (id) => new RegExp(`data-inv-received="${id}" disabled`).test(host.innerHTML);
  tap("inv-pending");
  tap("inv-pending-b");
  assert.deepEqual(puts(), ["/inventory/inv-pending", "/inventory/inv-pending-b"]);
  // A's response re-renders every row; B is still in flight and stays disabled.
  gates.get("inv-pending")();
  await flush();
  assert.equal(disabled("inv-pending-b"), true);
  tap("inv-pending-b");
  // So does a list refresh (Add) while B is unresolved.
  await view.renderInventory();
  assert.equal(disabled("inv-pending-b"), true);
  tap("inv-pending-b");
  assert.deepEqual(puts(), ["/inventory/inv-pending", "/inventory/inv-pending-b"]);
  gates.get("inv-pending-b")();
  await flush();
  assert.deepEqual(puts(), ["/inventory/inv-pending", "/inventory/inv-pending-b"]);
});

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

const row = (id) => ({ dataset: { inv: id }, closest: (probe) => (probe === "[data-inv]" ? { dataset: { inv: id } } : null) });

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

function mount({ inventoryPages, putResponses = [], loadFailures = 0 } = {}) {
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
  const probe = (selector, value) => ({ [selector]: { dataset: {}, value } });
  const change = (selector, dataset, value, rowId) => dispatch("change", {
    [selector]: { dataset, value, closest: (p) => (p === "[data-inv]" && rowId ? row(rowId) : null) },
  });
  const type = (selector, dataset, value) => dispatch("input", { [selector]: { dataset, value } });
  return { view, host, calls, status, errors, opened, documents, click, change, type, probe };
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
  const { view, host } = mount({ inventoryPages: [[laptop], [{ ...laptop, notes: "updated" }]] });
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

test("the list has no per-row removal affordance", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /data-inv-remove|bk-inv-remove/);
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
  // The shared payment with all its evidence stays one quiet link away.
  assert.equal(host.innerHTML.match(/data-inv-source="tx-shared"[^>]*>Payment<\/button>/g).length, 3);
  click({ "[data-inv-source]": { dataset: { invSource: "tx-shared" } } });
  assert.deepEqual(opened, ["tx-shared"]);
});

test("an allocated invoice without a number still reads just Invoice", async () => {
  const [first] = sharedPayment;
  const unnumbered = { ...first, source: { ...first.source, invoiceNumber: undefined } };
  const { view, host } = mount({ inventoryPages: [[unnumbered]] });
  await view.renderInventory();
  assert.match(host.innerHTML, /data-inv-document="doc-a"[^>]*>Invoice<\/button>/);
});

test("recording a sale sends a disposal with proceeds and derives the disposed status", async () => {
  const { view, host, calls, status, click, type } = mount({
    inventoryPages: [[laptop]],
    putResponses: [{ ...laptop, status: "disposed", disposedDate: "2037-03-15",
      disposals: [{ id: "d-9", kind: "sold", date: "2037-03-15", proceeds: "250", currency: "EUR" }] }],
  });
  await view.renderInventory();
  click({ "[data-inv-dispose]": { dataset: { invDispose: laptop.id, invKind: "sold" } } });
  assert.match(host.innerHTML, /bk-inv-dispose/);
  type("[data-inv-disposal]", { invDisposal: "proceeds" }, "250");
  click({ "[data-inv-disposal-save]": { dataset: {} } });
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${laptop.id}`, "PUT", {
    disposal: { kind: "sold", date: "2037-03-15", proceeds: "250" },
  }]);
  assert.match(status.at(-1), /Recorded the sale\./);
  // The saved item renders as disposed with its record listed.
  assert.match(host.innerHTML, /Disposed · 2037-03-15/);
  assert.match(host.innerHTML, /<strong>Sold<\/strong> 2037-03-15/);
  assert.match(host.innerHTML, /proceeds/);
});

test("recording a return needs no proceeds and sends the returned kind", async () => {
  const { view, host, calls, status, click } = mount({
    inventoryPages: [[laptop]],
    putResponses: [{ ...laptop, status: "returned", returnedDate: "2037-03-15",
      disposals: [{ id: "d-7", kind: "returned", date: "2037-03-15" }] }],
  });
  await view.renderInventory();
  click({ "[data-inv-dispose]": { dataset: { invDispose: laptop.id, invKind: "returned" } } });
  assert.match(host.innerHTML, /value="returned"/);
  assert.doesNotMatch(host.innerHTML, /Proceeds/);
  click({ "[data-inv-disposal-save]": { dataset: {} } });
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${laptop.id}`, "PUT", {
    disposal: { kind: "returned", date: "2037-03-15" },
  }]);
  assert.match(status.at(-1), /Recorded the return\./);
  assert.match(host.innerHTML, /Returned · 2037-03-15/);
});

test("a decommission form has no proceeds field and sends the decommissioned kind", async () => {
  const { view, host, calls, click, change } = mount({
    inventoryPages: [[laptop]],
    putResponses: [{ ...laptop, status: "disposed", disposedDate: "2037-03-15",
      disposals: [{ id: "d-8", kind: "decommissioned", date: "2037-03-15" }] }],
  });
  await view.renderInventory();
  click({ "[data-inv-dispose]": { dataset: { invDispose: laptop.id, invKind: "sold" } } });
  assert.match(host.innerHTML, /Proceeds/);
  change("[data-inv-disposal]", { invDisposal: "kind" }, "decommissioned");
  assert.doesNotMatch(host.innerHTML, /Proceeds/);
  click({ "[data-inv-disposal-save]": { dataset: {} } });
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${laptop.id}`, "PUT", {
    disposal: { kind: "decommissioned", date: "2037-03-15" },
  }]);
});

test("cancel closes the exit form without writing", async () => {
  const { view, calls, click } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  click({ "[data-inv-dispose]": { dataset: { invDispose: laptop.id, invKind: "sold" } } });
  click({ "[data-inv-disposal-cancel]": { dataset: {} } });
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), []);
});

test("an exit without a date is rejected before any request", async () => {
  const { view, status, calls, click, type } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  click({ "[data-inv-dispose]": { dataset: { invDispose: laptop.id, invKind: "sold" } } });
  type("[data-inv-disposal]", { invDisposal: "date" }, "");
  click({ "[data-inv-disposal-save]": { dataset: {} } });
  await flush();
  assert.match(status.at(-1), /Pick a date/);
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), []);
});

test("the usage select records whether an item is actively used", async () => {
  const { view, calls, change } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  change("[data-inv-field]", { invField: "usage" }, "idle", laptop.id);
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${laptop.id}`, "PUT", { usage: "idle" }]);
});

const edit = (id) => ({ "[data-inv-edit]": { dataset: { invEdit: id } } });
const done = (id) => ({ "[data-inv-done]": { dataset: {}, closest: (p) => (p === "[data-inv]" ? row(id) : null) } });
const detailsOf = (html, id) => {
  const rowHtml = html.slice(html.indexOf(`data-inv="${id}"`)).split("</li>")[0];
  return rowHtml.slice(rowHtml.indexOf("<details"));
};

// Removal is two taps on two controls: "Remove" only asks, inside Details.
const askRemove = (kind, index, id) => ({
  "[data-inv-remove]": { dataset: { invRemove: String(index), invRemoveKind: kind }, closest: (p) => (p === "[data-inv]" ? row(id) : null) },
});

test("removal controls only exist inside Details", async () => {
  const { view, host } = mount({ inventoryPages: [[
    { ...laptop, images: [{ url: "https://example.test/front.jpg", caption: "front" }] },
    headset,
  ]] });
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /data-inv-disposal-remove|data-inv-image-remove/);
  for (const row of host.innerHTML.split('<li class="bk-inv-row').slice(1)) {
    const details = row.indexOf("<details");
    for (const match of row.matchAll(/data-inv-remove="/g)) assert.ok(match.index > details, "Remove sits inside Details");
  }
});

test("removing the last exit record needs an explicit confirm and puts the item back on balance", async () => {
  const { view, host, calls, status, click } = mount({
    inventoryPages: [[headset]],
    putResponses: [{ ...headset, status: "in-use", disposedDate: undefined, disposals: [] }],
  });
  await view.renderInventory();
  assert.match(host.innerHTML, /<strong>Sold<\/strong> 2026-09-01/);
  assert.match(host.innerHTML, /proceeds/);
  // Reading Details never offers Remove; Edit does.
  assert.doesNotMatch(host.innerHTML, /data-inv-remove="/);
  click(edit(headset.id));
  click(askRemove("disposal", 0, headset.id));
  // The first tap only asks; nothing is written and Details stays open on the question.
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), []);
  assert.match(host.innerHTML, /Remove this sale record\?/);
  assert.match(host.innerHTML, /<details[^>]* open/);
  assert.doesNotMatch(host.innerHTML, /data-inv-remove="/);
  click({ "[data-inv-remove-keep]": { dataset: {} } });
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), []);
  assert.doesNotMatch(host.innerHTML, /Remove this sale record/);
  assert.match(host.innerHTML, /data-inv-remove="0" data-inv-remove-kind="disposal"/);
  click(askRemove("disposal", 0, headset.id));
  click({ "[data-inv-remove-yes]": { dataset: {} } });
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${headset.id}`, "PUT", { removeDisposalId: "d-1" }]);
  assert.match(status.at(-1), /Exit record removed\./);
});

test("a picture is attached by link, shown as a thumbnail, and removable", async () => {
  const { view, host, calls, status, click, type } = mount({
    inventoryPages: [
      [laptop],
      [{ ...laptop, images: [{ url: "https://m.media-amazon.com/images/front.jpg", caption: "front" }] }],
      [{ ...laptop, images: [{ url: "https://m.media-amazon.com/images/front.jpg", caption: "front" }, { url: "https://example.com/back.jpg" }] }],
      [{ ...laptop, images: [{ url: "https://example.com/back.jpg" }] }],
    ],
  });
  await view.renderInventory();
  click({ "[data-inv-image-add]": { dataset: { invImageAdd: laptop.id } } });
  assert.match(host.innerHTML, /bk-inv-image-form/);
  // A malformed link is rejected before any request.
  type("[data-inv-image]", { invImage: "url" }, "not-a-url");
  click({ "[data-inv-image-save]": { dataset: {} } });
  await flush();
  assert.match(status.at(-1), /picture link/);
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), []);

  type("[data-inv-image]", { invImage: "url" }, "https://m.media-amazon.com/images/front.jpg");
  type("[data-inv-image]", { invImage: "caption" }, "front");
  click({ "[data-inv-image-save]": { dataset: {} } });
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${laptop.id}`, "PUT", {
    addImage: { url: "https://m.media-amazon.com/images/front.jpg", caption: "front" },
  }]);
  assert.match(status.at(-1), /Picture attached\./);
  await view.renderInventory();
  // Pictures are read inside Details, never on the resting row.
  const row = host.innerHTML.slice(host.innerHTML.indexOf(`data-inv="${laptop.id}"`)).split("</li>")[0];
  assert.doesNotMatch(row.slice(0, row.indexOf("<details")), /<img|front/);
  assert.match(row.slice(row.indexOf("<details")), /bk-inv-manage__thumb[^>]*alt="front"[\s\S]*front/);

  await view.renderInventory();
  // One tap only asks; the second removes that picture.
  click(askRemove("image", 0, laptop.id));
  assert.match(host.innerHTML, /Remove this picture\?/);
  click({ "[data-inv-remove-yes]": { dataset: {} } });
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${laptop.id}`, "PUT", { removeImageUrl: "https://m.media-amazon.com/images/front.jpg" }]);
  assert.match(status.at(-1), /Picture removed\./);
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
  // Receiving lives inside Details, not as a button on the face.
  const details = pendingRow.slice(pendingRow.indexOf("<details"));
  assert.match(details, /data-inv-received/);
  assert.doesNotMatch(pendingRow.slice(0, pendingRow.indexOf("<details")), /data-inv-received/);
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

test("the Details disclosure stays open across a re-render", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /<details[^>]* open/);
  host.listeners.get("toggle")({ target: { closest: () => ({ dataset: { invDetails: laptop.id }, open: true }) } });
  await view.renderInventory();
  assert.match(host.innerHTML, /<details[^>]* open/);
});

const pendingWithNote = { ...pendingMac, notes: "Ships in about two weeks; confirm the delivery address with the courier." };

test("a pending item's Details reads: the full note, Mark received, one quiet Edit, nothing disabled", async () => {
  const { view, host } = mount({ inventoryPages: [[pendingWithNote]] });
  await view.renderInventory();
  const details = detailsOf(host.innerHTML, pendingWithNote.id);
  assert.match(details, /<p class="bk-inv-note-text">Ships in about two weeks; confirm the delivery address with the courier\.<\/p>/);
  assert.equal(details.match(/data-inv-received/g).length, 1);
  assert.equal(details.match(/data-inv-edit=/g).length, 1);
  assert.doesNotMatch(details, /<input|<select|<textarea|data-inv-field|data-inv-dispose|data-inv-image-add|disabled|Return|Dispose/);
});

test("Edit shows the fields and management actions, without Return or Dispose while pending, and Done leaves it", async () => {
  const { view, host, click } = mount({ inventoryPages: [[pendingWithNote]] });
  await view.renderInventory();
  click(edit(pendingWithNote.id));
  let details = detailsOf(host.innerHTML, pendingWithNote.id);
  assert.match(host.innerHTML, /<details[^>]* open/);
  assert.match(details, /data-inv-field="type"/);
  assert.match(details, /<textarea[^>]*data-inv-field="notes"[^>]*>Ships in about two weeks/);
  assert.match(details, /data-inv-image-add/);
  assert.match(details, /data-inv-done/);
  assert.doesNotMatch(details, /data-inv-dispose|data-inv-received|data-inv-edit=|usage/);
  click(done(pendingWithNote.id));
  details = detailsOf(host.innerHTML, pendingWithNote.id);
  assert.doesNotMatch(details, /data-inv-field|data-inv-done/);
  assert.match(details, /data-inv-edit=/);
});

test("an item in use offers Return and Dispose, and usage, only in Edit", async () => {
  const { view, host, click } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  assert.doesNotMatch(detailsOf(host.innerHTML, laptop.id), /data-inv-dispose|data-inv-field/);
  click(edit(laptop.id));
  const details = detailsOf(host.innerHTML, laptop.id);
  assert.equal(details.match(/data-inv-dispose=/g).length, 2);
  assert.match(details, /data-inv-field="usage"/);
});

test("Edit mode survives a saved change and ends when Details closes", async () => {
  const { view, host, click, change } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  click(edit(laptop.id));
  change("[data-inv-field]", { invField: "type" }, "audio", laptop.id);
  await flush();
  assert.match(detailsOf(host.innerHTML, laptop.id), /data-inv-field="type"/);
  collapse(host, laptop.id);
  await view.renderInventory();
  assert.doesNotMatch(detailsOf(host.innerHTML, laptop.id), /data-inv-field/);
});

// A closed Details element: the toggle handler swaps its body in place.
function collapse(host, id) {
  const removed = [];
  const details = {
    dataset: { invDetails: id }, open: false, body: "",
    children: [{ tagName: "SUMMARY", remove: () => removed.push("summary") }, { tagName: "DIV", remove: () => removed.push("div") }],
    insertAdjacentHTML(where, markup) { this.body += markup; },
  };
  host.listeners.get("toggle")({ target: { closest: () => details } });
  return { details, removed };
}
const reopen = (host, id) =>
  host.listeners.get("toggle")({ target: { closest: () => ({ dataset: { invDetails: id }, open: true }) } });

test("collapsing Details while editing swaps only that body to the read view, and reopening reads", async () => {
  const { view, host, click, calls } = mount({ inventoryPages: [[pendingWithNote, laptop]] });
  await view.renderInventory();
  click(edit(pendingWithNote.id));
  const before = host.innerHTML;
  const { details, removed } = collapse(host, pendingWithNote.id);
  // The summary stays (and keeps focus); the editor body becomes the read view.
  assert.deepEqual(removed, ["div"]);
  assert.match(details.body, /bk-inv-note-text">Ships in about two weeks/);
  assert.match(details.body, /data-inv-received/);
  assert.doesNotMatch(details.body, /data-inv-field|data-inv-done|<textarea/);
  // No full re-render, no write.
  assert.equal(host.innerHTML, before);
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), []);
  reopen(host, pendingWithNote.id);
  await view.renderInventory();
  const reopened = detailsOf(host.innerHTML, pendingWithNote.id);
  assert.match(host.innerHTML, /<details[^>]* open/);
  assert.match(reopened, /data-inv-edit=/);
  assert.doesNotMatch(reopened, /data-inv-field|data-inv-done/);
});

test("collapsing Details drops a pending exit form, picture form or removal question for that item only", async () => {
  const { view, host, click, calls } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  for (const open of [
    () => click({ "[data-inv-dispose]": { dataset: { invDispose: laptop.id, invKind: "returned" } } }),
    () => click({ "[data-inv-image-add]": { dataset: { invImageAdd: laptop.id } } }),
    () => click(askRemove("disposal", 0, laptop.id)),
  ]) {
    click(edit(laptop.id));
    open();
    const { details } = collapse(host, laptop.id);
    assert.doesNotMatch(details.body, /data-inv-disposal|bk-inv-image-form|bk-inv-confirm|data-inv-field/);
    reopen(host, laptop.id);
    await view.renderInventory();
    const reopened = detailsOf(host.innerHTML, laptop.id);
    assert.doesNotMatch(reopened, /data-inv-disposal|bk-inv-image-form|bk-inv-confirm|data-inv-field|data-inv-done/);
    assert.match(reopened, /data-inv-edit=/);
  }
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), []);
});

test("collapsing one row leaves another row's Edit open", async () => {
  const { view, host, click } = mount({ inventoryPages: [[pendingWithNote, laptop]] });
  await view.renderInventory();
  click(edit(laptop.id));
  collapse(host, pendingWithNote.id);
  await view.renderInventory();
  assert.match(detailsOf(host.innerHTML, laptop.id), /data-inv-field="type"/);
});

test("a note saved on the way out is kept, sent once, and shown when Details reopens", async () => {
  const saved = { ...pendingWithNote, notes: "Arrives Friday." };
  const { view, host, click, change, calls } = mount({ inventoryPages: [[pendingWithNote], [saved]], putResponses: [saved] });
  await view.renderInventory();
  click(edit(pendingWithNote.id));
  // The textarea blurs (change) as the summary is clicked; then Details closes.
  change("[data-inv-field]", { invField: "notes" }, "Arrives Friday.", pendingWithNote.id);
  collapse(host, pendingWithNote.id);
  await flush();
  reopen(host, pendingWithNote.id);
  const reopened = detailsOf(host.innerHTML, pendingWithNote.id);
  assert.match(reopened, /bk-inv-note-text">Arrives Friday\./);
  assert.doesNotMatch(reopened, /data-inv-field/);
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), [[`/inventory/${pendingWithNote.id}`, "PUT", { notes: "Arrives Friday." }]]);
});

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

// A stand-in for the editor <dialog>: it records opens and closes and fires
// "close" the way the element does.
function fakeDialog() {
  const listeners = new Map();
  const dialog = {
    listeners,
    innerHTML: "",
    open: false,
    opens: 0,
    addEventListener(name, handler) { listeners.set(name, handler); },
    showModal() { dialog.open = true; dialog.opens += 1; },
    close() { dialog.open = false; listeners.get("close")?.(); },
  };
  return dialog;
}

function mount({ inventoryPages, putResponses = [], putFails = 0, putGate = null, loadFailures = 0 } = {}) {
  const host = fakeHost();
  const editor = fakeDialog();
  const surface = {
    querySelector: (selector) => ({ "[data-inventory]": host, "[data-inventory-editor]": editor })[selector] ?? null,
  };
  const status = [];
  const calls = [];
  const opened = [];
  const documents = [];
  const addressed = [];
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
    if (path.startsWith("/inventory/") && options.method === "PUT" && putFails > 0) {
      putFails -= 1;
      throw new Error("boom");
    }
    if (path.startsWith("/inventory/") && options.method === "PUT" && putGate) {
      const id = decodeURIComponent(path.split("/").pop());
      await putGate(id);
      return { ...pendingSynthetic.find((item) => item.id === id), status: "in-use" };
    }
    if (path.startsWith("/inventory/") && options.method === "PUT") return putResponses.shift() ?? { ...laptop, ...JSON.parse(options.body) };
    throw new Error(`unexpected ${options.method || "GET"} ${path}`);
  };
  const view = createBookkeepingInventory({
    surface, api, escapeHtml,
    setStatus: (text) => status.push(text),
    todayIsoDate: () => "2037-03-15",
    openTransaction: (id) => opened.push(id),
    openDocument: (id) => documents.push(id),
    onItemChange: (id) => addressed.push(id),
  });
  // A target whose closest() answers every probed selector from one map.
  const dispatch = (name, probes, extra = {}) =>
    host.listeners.get(name)({ target: { closest: (probe) => probes[probe] ?? null, ...extra } });
  const click = (probes) => dispatch("click", probes);
  // Editor events: a tap on one of its buttons, or typing into the name.
  const pressOn = (probes) => editor.listeners.get("click")({ target: { closest: (probe) => probes[probe] ?? null } });
  const press = (action) => editor.listeners.get("click")({
    target: { closest: (probe) => (probe === "[data-inv-editor-action]"
      ? { dataset: { invEditorAction: action }, getAttribute: (name) => (name === "aria-disabled" && new RegExp(`data-inv-editor-action="${action}"[^>]*aria-disabled="true"`).test(editor.innerHTML) ? "true" : null) }
      : null) },
  });
  const openItem = (id) => click({ "[data-inv]": { dataset: { inv: id } } });
  return { view, host, editor, calls, status, opened, documents, addressed, click, press, pressOn, openItem };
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
  // What is not held is listed once, in the closed section under the list.
  const [held, out] = host.innerHTML.split("<details");
  assert.match(held, /data-inv="inv-laptop"/);
  assert.doesNotMatch(held, /data-inv="inv-headset"/);
  assert.match(out, /^ class="dk-disclosure bk-inv-out" data-inv-out><summary>/);
  assert.match(out, /dk-disclosure__title">Not in inventory<\/span><span class="dk-disclosure__meta">1 disposed<\/span>/);
  assert.match(out, /data-inv-list="out"><li class="bk-inv-row" data-inv="inv-headset">/);
  assert.doesNotMatch(host.innerHTML, /is-disposed|line-through/);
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
  assert.doesNotMatch(host.innerHTML, /Details|\bEdit\b|data-inv-(edit|details|field|dispose|remove|image|disposal|done)|<select|<textarea|<input|Payment</);
  // The one disclosure is the section of items that are not held.
  assert.equal(host.innerHTML.match(/<details/g).length, 1);
  // Stored notes, pictures and exit history stay in the data; the list is not their reader.
  assert.doesNotMatch(host.innerHTML, /Back to the vendor|a\.png|Exit records/);
});

test("no row has Mark received: the item itself and its invoice link are the only buttons", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, headset, pendingMac, { ...laptop, id: "inv-idle", usage: "idle" }]] });
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /Mark received|data-inv-received|dk-button/);
  const rowOf = (id) => host.innerHTML.slice(host.innerHTML.indexOf(`data-inv="${id}"`)).split("</li>")[0];
  // The name is the row's trigger, announced as opening a dialog.
  assert.match(rowOf(pendingMac.id), /<button type="button" class="bk-who__name bk-inv-open" data-inv-open="inv-pending" aria-haspopup="dialog">Synthetic Notebook<\/button>/);
  const buttons = host.innerHTML.match(/<button[^>]*>/g).filter((tag) => !/data-inv-open|data-inv-document|data-inv-source/.test(tag));
  assert.deepEqual(buttons, []);
});

test("only exceptions carry a state; both exits have a tinted chip", async () => {
  const { view, host } = mount({ inventoryPages: [[laptop, headset, pendingMac]] });
  await view.renderInventory();
  const row = (id) => host.innerHTML.slice(host.innerHTML.indexOf(`data-inv="${id}"`)).split("</li>")[0];
  // In use is the resting state and says nothing.
  assert.doesNotMatch(row("inv-laptop"), /In use|bk-inv-chip/);
  assert.match(row("inv-laptop"), /<span class="bk-inv-date">2026-03-19<\/span>/);
  assert.match(row(headset.id), /dk-badge dk-badge--danger bk-inv-chip" data-inv-chip="disposed">Disposed · 2026-09-01<\/span>/);
  assert.doesNotMatch(host.innerHTML, /bk-inv-chip">(returned|disposed|sold)/);
  const returned = { ...laptop, status: "returned", returnedDate: "2026-09-01" };
  const again = mount({ inventoryPages: [[returned]] });
  await again.view.renderInventory();
  assert.match(again.host.innerHTML, /dk-badge dk-badge--danger bk-inv-chip" data-inv-chip="returned">Returned · 2026-09-01<\/span>/);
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
    // Every row's link is the one word; the number is the PDF's, said in its title.
    assert.match(host.innerHTML, new RegExp(`data-inv-document="doc-${key}"\\s+title="Open the invoice PDF SYN-00${index + 1}"[^>]*>Invoice</button>`));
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

test("one tap on the item opens its sheet, never the payment", async () => {
  const { view, editor, opened, documents, openItem } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  openItem(laptop.id);
  assert.equal(editor.open, true);
  assert.deepEqual(opened, []);
  assert.deepEqual(documents, []);
  // The title is the item itself, with a close control.
  assert.match(editor.innerHTML, /<h2 id="inventory-editor-title">Laptop<\/h2>/);
  assert.match(editor.innerHTML, /class="dk-icon-button" data-inv-editor-action="close" aria-label="Close"><svg[^>]*aria-hidden="true"/);
  // The record starts at its context line: kind and where it was bought.
  assert.match(editor.innerHTML, /<article class="dk-record inv-record" data-inv-record="inv-laptop">/);
  assert.match(editor.innerHTML, /<p class="dk-record__context">Computer · Amazon<\/p>/);
  assert.doesNotMatch(editor.innerHTML, /dk-record__title/);
  // One state, then the amount once in mono and the purchase date.
  assert.match(editor.innerHTML, /<p class="dk-record__state"><span class="dk-badge">In use<\/span><span class="dk-record__fact dk-record__fact--data" data-inv-amount>€1,813\.58<\/span><span class="dk-record__fact">Bought 2026-03-19<\/span><\/p>/);
  assert.equal(editor.innerHTML.match(/class="dk-badge/g).length, 1);
  assert.equal(editor.innerHTML.match(/1,813\.58/g).length, 1);
  assert.equal(editor.innerHTML.match(/2026-03-19/g).length, 1);
  assert.equal(editor.innerHTML.match(/Amazon/g).length, 2, "the vendor in the context line and in the payment's name");
  assert.doesNotMatch(editor.innerHTML, /Received|dk-next/);
  // The invoice it came from, as a named link to the payment.
  assert.match(editor.innerHTML, /<dt>Bought with<\/dt><dd><button type="button" class="bk-text-link" data-inv-source="tx-1">Payment to Amazon<\/button><\/dd>/);
  // Read-only: nothing to type into, no receipt on an item in use, none of
  // the old management controls.
  assert.doesNotMatch(editor.innerHTML, /<select|<textarea|<form|Save|Mark received|Notes|Return|Dispose|Delete|Edit|dk-button--primary|dk-record__more/);
  // Its one control is the photo: a file picker, never a text field.
  assert.deepEqual(editor.innerHTML.match(/<input[^>]*>/g).map((tag) => /type="file" hidden/.test(tag)), [true]);
});

test("the item's invoice opens from the record: its own PDF beside it, or the payment in its place", async () => {
  const own = { ...laptop, id: "inv-own", source: { ...laptop.source, documentId: "doc-9", invoiceNumber: "SYN-0917" } };
  const { view, editor, opened, documents, addressed, openItem, pressOn } = mount({ inventoryPages: [[laptop, own]] });
  await view.renderInventory();
  openItem(own.id);
  assert.match(editor.innerHTML, /<button type="button" class="bk-text-link" data-inv-document="doc-9">Invoice <span class="dk-mono">SYN-0917<\/span><\/button>/);
  pressOn({ "[data-inv-document]": { dataset: { invDocument: "doc-9" } } });
  assert.deepEqual(documents, ["doc-9"]);
  assert.equal(editor.open, true, "the PDF opens in a tab; the record stays");
  editor.close();
  openItem(laptop.id);
  pressOn({ "[data-inv-source]": { dataset: { invSource: "tx-1" } } });
  assert.equal(editor.open, false, "the payment is a record of its own");
  assert.deepEqual(opened, ["tx-1"]);
  // The open item is reported for the address, and cleared when it closes.
  assert.deepEqual(addressed, ["inv-own", "", "inv-laptop", ""]);
});

test("a link to an item opens it; an unknown item says so in the dialog", async () => {
  const { view, editor, addressed } = mount({ inventoryPages: [[laptop]] });
  await view.renderInventory();
  view.openItem(laptop.id);
  assert.match(editor.innerHTML, /<h2 id="inventory-editor-title">Laptop<\/h2>/);
  editor.close();
  view.openItem("inv-gone");
  assert.equal(editor.open, true);
  assert.match(editor.innerHTML, /<h2 id="inventory-editor-title">Item not found<\/h2>/);
  assert.match(editor.innerHTML, /This item is not in the inventory/);
  assert.deepEqual(addressed, ["inv-laptop", "", "inv-gone"]);
});

test("a received item's sheet says when it arrived", async () => {
  const { view, editor, openItem } = mount({ inventoryPages: [[{ ...laptop, receivedDate: "2026-03-25" }]] });
  await view.renderInventory();
  openItem(laptop.id);
  assert.match(editor.innerHTML, /<dt>Received<\/dt><dd>2026-03-25<\/dd>/);
});

test("an item without an invoice source still opens its sheet and has no Invoice link", async () => {
  const orphan = { ...laptop, id: "inv-orphan", source: undefined };
  const { view, host, editor, openItem } = mount({ inventoryPages: [[laptop, orphan]] });
  await view.renderInventory();
  const row = host.innerHTML.slice(host.innerHTML.indexOf('data-inv="inv-orphan"')).split("</li>")[0];
  assert.doesNotMatch(row, /Invoice/);
  openItem("inv-orphan");
  assert.equal(editor.open, true);
});

test("the close control closes the sheet without a write", async () => {
  const { view, editor, calls, openItem, press } = mount({ inventoryPages: [[pendingMac]] });
  await view.renderInventory();
  openItem(pendingMac.id);
  press("close");
  assert.equal(editor.open, false);
  assert.equal(calls.filter(([, method]) => method === "PUT").length, 0);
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
  assert.doesNotMatch(pendingRow, /received/i);
});

test("a pending item's sheet has Mark received as its one action", async () => {
  const { view, editor, openItem } = mount({ inventoryPages: [[pendingMac]] });
  await view.renderInventory();
  openItem(pendingMac.id);
  assert.match(editor.innerHTML, /<h2 id="inventory-editor-title">Synthetic Notebook<\/h2>/);
  assert.match(editor.innerHTML, /<span class="dk-badge dk-badge--warning" data-inv-chip="awaiting-delivery">Pending<\/span>/);
  assert.match(editor.innerHTML, /<span class="dk-record__fact">Paid 2026-11-20<\/span>/);
  assert.equal(editor.innerHTML.match(/Pending/g).length, 1);
  assert.equal(editor.innerHTML.match(/dk-button--primary/g).length, 1);
  // The receipt is the record's next step, said once, with the one filled button.
  assert.match(editor.innerHTML, /<p class="dk-next__text">Mark it received when it arrives<\/p>/);
  assert.match(editor.innerHTML, /<div class="dk-next__actions"><button type="button" class="dk-button dk-button--primary" data-inv-editor-action="receive">Mark received<\/button>/);
  assert.doesNotMatch(editor.innerHTML, /dk-dialog__foot/);
  assert.doesNotMatch(editor.innerHTML, /Save/);
  // That the order was cancelled is the other thing that can happen to it: in More, not a second button.
  assert.match(editor.innerHTML, /<div class="dk-menu" role="menu" hidden><button type="button" class="dk-menu__item" role="menuitem" data-inv-editor-action="ask-cancel">Order cancelled<\/button><\/div>/);
});

test("Mark received in the sheet moves the item to in use, closes the sheet and keeps the total", async () => {
  const { view, host, editor, calls, status, openItem, press } = mount({
    inventoryPages: [[laptop, pendingMac]],
    putResponses: [{ ...pendingMac, status: "in-use", receivedDate: "2037-03-15" }],
  });
  await view.renderInventory();
  const total = () => host.innerHTML.match(/data-inv-total[^>]*>\s*([^<]*?)\s*<\/p>/)[1];
  const before = total();
  openItem(pendingMac.id);
  press("receive");
  await flush();
  assert.deepEqual(calls.at(-1), [`/inventory/${pendingMac.id}`, "PUT", { delivery: "received", receivedDate: "2037-03-15" }]);
  assert.equal(editor.open, false);
  assert.match(status.at(-1), /Marked received/);
  assert.doesNotMatch(host.innerHTML, /Pending/);
  assert.equal(total(), before);
});

test("a double tap on Mark received sends one request; the button shows busy", async () => {
  const gates = new Map();
  const { view, editor, calls, openItem, press } = mount({
    inventoryPages: [[pendingMac]],
    putGate: (id) => new Promise((resolve) => gates.set(id, resolve)),
  });
  await view.renderInventory();
  openItem(pendingMac.id);
  press("receive");
  press("receive");
  assert.equal(calls.filter(([, method]) => method === "PUT").length, 1);
  assert.match(editor.innerHTML, /data-inv-editor-action="receive" aria-busy="true" aria-disabled="true"/);
  // Close stays available while the write runs.
  assert.match(editor.innerHTML, /data-inv-editor-action="close" aria-label="Close">/);
  gates.get(pendingMac.id)();
  await flush();
  assert.equal(calls.filter(([, method]) => method === "PUT").length, 1);
  assert.equal(editor.open, false);
});

test("a failed Mark received keeps the sheet open with the reason, and Retry works", async () => {
  const { view, editor, calls, openItem, press } = mount({
    inventoryPages: [[pendingMac]],
    putFails: 1,
    putResponses: [{ ...pendingMac, status: "in-use" }],
  });
  await view.renderInventory();
  openItem(pendingMac.id);
  press("receive");
  await flush();
  assert.equal(editor.open, true);
  assert.match(editor.innerHTML, /role="alert">Could not mark the item received: boom<\/p>/);
  assert.doesNotMatch(editor.innerHTML, /aria-disabled|aria-busy/);
  press("receive");
  await flush();
  assert.equal(calls.filter(([, method]) => method === "PUT").length, 2);
  assert.equal(editor.open, false);
});

test("a receipt that fails after its sheet was closed reports through the status line", async () => {
  const { view, editor, status, openItem, press } = mount({ inventoryPages: [[pendingMac]], putFails: 1 });
  await view.renderInventory();
  openItem(pendingMac.id);
  press("receive");
  press("close");
  await flush();
  assert.equal(editor.open, false);
  assert.match(status.at(-1), /Could not mark the item received: boom/);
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
  const { view, host, calls, status, click } = mount({ inventoryPages: [[laptop]], loadFailures: 1 });
  await view.renderInventory();
  assert.match(host.innerHTML, /class="dk-callout dk-callout--danger bk-inv-error" data-inv-error role="alert"/);
  assert.match(host.innerHTML, /Could not load inventory/);
  assert.match(host.innerHTML, /the server returned an error \(500\)/);
  assert.match(host.innerHTML, /<button type="button" class="dk-button dk-button--secondary" data-inv-retry>Retry<\/button>/);
  assert.doesNotMatch(host.innerHTML, /Loading inventory/);
  assert.deepEqual(status, []);
  click({ "[data-inv-retry]": { dataset: {} } });
  // Only a retry shows the loading line, in place of the error.
  assert.match(host.innerHTML, /Loading inventory/);
  await flush();
  assert.deepEqual(calls.map(([path, method]) => `${method} ${path}`), ["GET /inventory", "GET /inventory"]);
  assert.match(host.innerHTML, /Laptop/);
  assert.doesNotMatch(host.innerHTML, /data-inv-error/);
});

const pendingSynthetic = [pendingMac, { ...pendingMac, id: "inv-pending-b", name: "Synthetic Monitor" }];

test("overlapping receipts: A completing or an Add refresh never re-arms B", async () => {
  const gates = new Map();
  const { view, editor, calls, status, openItem, press } = mount({
    inventoryPages: [pendingSynthetic, pendingSynthetic],
    putGate: (id) => new Promise((resolve) => gates.set(id, resolve)),
  });
  await view.renderInventory();
  const puts = () => calls.filter(([, method]) => method === "PUT").map(([path]) => path);
  const busy = () => /data-inv-editor-action="receive" aria-busy="true"/.test(editor.innerHTML);
  // A is sent, then its editor is closed while the write runs.
  openItem("inv-pending");
  press("receive");
  press("close");
  openItem("inv-pending-b");
  press("receive");
  assert.deepEqual(puts(), ["/inventory/inv-pending", "/inventory/inv-pending-b"]);
  // A's response re-renders the list; B's open editor stays busy.
  gates.get("inv-pending")();
  await flush();
  assert.equal(editor.open, true);
  assert.equal(busy(), true);
  press("receive");
  // So does a list refresh (Add) while B is unresolved.
  await view.renderInventory();
  assert.equal(busy(), true);
  press("receive");
  assert.deepEqual(puts(), ["/inventory/inv-pending", "/inventory/inv-pending-b"]);
  gates.get("inv-pending-b")();
  await flush();
  assert.deepEqual(puts(), ["/inventory/inv-pending", "/inventory/inv-pending-b"]);
  assert.equal(editor.open, false);
  assert.match(status.at(-1), /Marked received/);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeHtml } from "../src/core/html.js";
import { createBookkeepingInventory, isInInventory, outSummary } from "../src/surfaces/finance/bookkeeping-inventory.js";
import { createInventoryPhotos, photoSlotMarkup } from "../src/surfaces/finance/inventory-photo.js";

// The list host and the record dialog as the module uses them: markup in,
// listeners out. `server` answers the API from a mutable item list, the way
// the backend would after each write.
function mount(initial, { matches = [] } = {}) {
  const listeners = (target) => (name, handler) => target.set(name, handler);
  const hostListeners = new Map();
  const editorListeners = new Map();
  const host = { innerHTML: "", addEventListener: listeners(hostListeners) };
  const editor = {
    innerHTML: "", open: false,
    addEventListener: listeners(editorListeners),
    showModal() { editor.open = true; },
    close() { editor.open = false; editorListeners.get("close")?.(); },
  };
  const surface = { querySelector: (selector) => ({ "[data-inventory]": host, "[data-inventory-editor]": editor })[selector] ?? null };
  const server = { items: structuredClone(initial), matches: structuredClone(matches) };
  const calls = [];
  const status = [];
  const api = async (path, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : undefined;
    calls.push([path, method, body]);
    if (path === "/inventory") return { items: structuredClone(server.items) };
    if (path === "/inventory/credit-note-matches") return { matches: structuredClone(server.matches) };
    const id = decodeURIComponent(path.split("/")[2]);
    const item = server.items.find((candidate) => candidate.id === id);
    if (method === "PUT" && body.disposal) Object.assign(item, { status: body.disposal.kind, [`${body.disposal.kind}Date`]: body.disposal.date });
    if (method === "PUT" && body.creditNote) {
      item.credit = { ref: body.creditNote, state: "in-review", invoiceId: body.creditNote, invoiceNumber: "SYN-CN-1" };
      server.matches = [];
    }
    return structuredClone(item);
  };
  const view = createBookkeepingInventory({
    surface, api, escapeHtml,
    setStatus: (text) => status.push(text),
    todayIsoDate: () => "2037-03-15",
    openTransaction: (id) => calls.push(["open-transaction", id]),
    openDocument: () => {},
    onItemChange: () => {},
  });
  const target = (probes) => ({ closest: (probe) => probes[probe] ?? null });
  const openItem = (id) => hostListeners.get("click")({ target: target({ "[data-inv]": { dataset: { inv: id } } }) });
  const press = (action) => editorListeners.get("click")({
    target: target({ "[data-inv-editor-action]": { dataset: { invEditorAction: action }, getAttribute: () => null } }),
  });
  const toggle = (open) => hostListeners.get("toggle")({ target: { matches: (selector) => selector === "[data-inv-out]", open } });
  return { view, host, editor, server, calls, status, openItem, press, toggle, pressOn: (probes) => editorListeners.get("click")({ target: target(probes) }) };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const unit = (id, number, extra = {}) => ({
  id, transactionId: "tx-desks", name: "Synthetic Standing Desk", type: "furniture", vendor: "Synthetic Home",
  acquisitionDate: "2026-11-20", amount: "400.00", currency: "EUR", amountEur: "400.00",
  status: "awaiting-delivery", usage: "active", unit: number, units: 2,
  source: { transactionId: "tx-desks", counterparty: "Synthetic Home", date: "2026-11-20", amount: "800.00", currency: "EUR", amountEur: "800.00" },
  ...extra,
});
const lamp = {
  id: "inv-lamp", transactionId: "tx-lamp", name: "Synthetic Desk Lamp", type: "furniture", vendor: "Synthetic Home",
  acquisitionDate: "2026-10-02", amount: "35.00", currency: "EUR", amountEur: "35.00", status: "in-use", usage: "active",
};
const chair = { ...lamp, id: "inv-chair", name: "Synthetic Chair", amount: "120.00", amountEur: "120.00", status: "returned", returnedDate: "2026-10-20" };
const mainList = (host) => host.innerHTML.split("<details")[0];
const outList = (host) => host.innerHTML.split("<details")[1] || "";
const rowOf = (markup, id) => markup.slice(markup.indexOf(`data-inv="${id}"`)).split("</li>")[0];

test("a purchase of two units is two rows at the unit price, each numbered, with no count in the name", async () => {
  const { view, host } = mount([unit("desk-1", 1), unit("desk-2", 2), lamp]);
  await view.renderInventory();
  for (const [id, number] of [["desk-1", 1], ["desk-2", 2]]) {
    const row = rowOf(mainList(host), id);
    assert.match(row, /aria-haspopup="dialog">Synthetic Standing Desk<\/button>/);
    assert.match(row, /<span class="bk-inv-amount">€400\.00<\/span>/);
    assert.match(row, new RegExp(`<span class="bk-inv-unit">${number} of 2</span>`));
  }
  assert.doesNotMatch(host.innerHTML, /\d\s*x\s+Synthetic/);
  // A single item says nothing about units.
  assert.doesNotMatch(rowOf(mainList(host), "inv-lamp"), /bk-inv-unit/);
  // Both units count, and their prices sum to the purchase.
  assert.match(host.innerHTML, /3 items · €835\.00/);
});

test("the header counts what is held; everything else is in one closed section that says what is inside", async () => {
  const cancelled = unit("desk-2", 2, { status: "cancelled", cancelledDate: "2026-11-28" });
  const disposed = { ...lamp, id: "inv-old", name: "Synthetic Old Phone", status: "disposed", disposedDate: "2026-01-05" };
  const { view, host } = mount([unit("desk-1", 1), cancelled, lamp, chair, disposed]);
  await view.renderInventory();
  // Pending is expected inventory: it stays in the main list and in the total.
  assert.match(host.innerHTML, /2 items · €435\.00/);
  assert.deepEqual(mainList(host).match(/data-inv="[^"]+"/g), ['data-inv="desk-1"', 'data-inv="inv-lamp"']);
  // The rest keeps the page's order (newest purchase first) inside the section.
  assert.deepEqual(outList(host).match(/data-inv="[^"]+"/g), ['data-inv="desk-2"', 'data-inv="inv-chair"', 'data-inv="inv-old"']);
  assert.match(outList(host), /dk-disclosure__title">Not in inventory<\/span><span class="dk-disclosure__meta">3 · 1 cancelled, 1 returned, 1 disposed<\/span>/);
  assert.doesNotMatch(host.innerHTML, /<details[^>]* open/);
  // Each state is said once, in its badge; no row is struck through.
  assert.match(rowOf(outList(host), "desk-2"), /data-inv-chip="cancelled">Cancelled · 2026-11-28<\/span>/);
  assert.match(rowOf(outList(host), "inv-chair"), /data-inv-chip="returned">Returned · 2026-10-20<\/span>/);
  assert.doesNotMatch(host.innerHTML, /is-disposed/);
  assert.equal([unit("x", 1), cancelled, lamp, chair, disposed].filter(isInInventory).length, 2);
});

test("the section is omitted when everything is held, and names a single state without a count prefix", async () => {
  const held = mount([lamp, unit("desk-1", 1)]);
  await held.view.renderInventory();
  assert.doesNotMatch(held.host.innerHTML, /<details|Not in inventory/);
  assert.equal(outSummary([chair, { ...chair, id: "c2" }]), "2 returned");
  assert.equal(outSummary([chair, { status: "cancelled" }]), "2 · 1 cancelled, 1 returned");
  // Nothing held: the count is zero and the section still lists the rest.
  const none = mount([chair]);
  await none.view.renderInventory();
  assert.match(none.host.innerHTML, /0 items · €0\.00/);
  assert.doesNotMatch(none.host.innerHTML, /data-inv-list="in"/);
  assert.match(none.host.innerHTML, /data-inv-list="out"/);
});

test("the section stays open across renders once opened", async () => {
  const { view, host, toggle } = mount([lamp, chair]);
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /data-inv-out open|open data-inv-out/);
  toggle(true);
  await view.renderInventory();
  assert.match(host.innerHTML, /<details class="dk-disclosure bk-inv-out" open data-inv-out>/);
  toggle(false);
  await view.renderInventory();
  assert.doesNotMatch(host.innerHTML, /<details[^>]* open/);
});

test("cancelling a pending unit asks first, then moves that unit out of the inventory to wait for its credit note", async () => {
  const { view, host, editor, calls, openItem, press } = mount([unit("desk-1", 1), unit("desk-2", 2)]);
  await view.renderInventory();
  openItem("desk-2");
  assert.match(editor.innerHTML, /<p class="dk-record__context">Furniture · Synthetic Home · 2 of 2<\/p>/);
  press("ask-cancel");
  // The confirmation takes the next step's place: one filled button, and Keep.
  assert.match(editor.innerHTML, /<p class="dk-next__text">Cancel this order\?<\/p>/);
  assert.match(editor.innerHTML, /dk-button--primary" data-inv-editor-action="cancel">Order cancelled<\/button><button type="button" class="dk-button dk-button--secondary" data-inv-editor-action="keep">Keep<\/button>/);
  assert.doesNotMatch(editor.innerHTML, /Mark received|dk-record__more/);
  assert.equal(calls.some(([, method]) => method === "PUT"), false);
  press("keep");
  assert.match(editor.innerHTML, /Mark received/);
  press("ask-cancel");
  press("cancel");
  await settle();
  assert.deepEqual(calls.find(([, method]) => method === "PUT"), ["/inventory/desk-2", "PUT", { disposal: { kind: "cancelled", date: "2037-03-15" } }]);
  // The list moved it at once: one unit held, the other in the section.
  assert.match(host.innerHTML, /1 item · €400\.00/);
  assert.match(mainList(host), /data-inv="desk-1"/);
  assert.doesNotMatch(mainList(host), /data-inv="desk-2"/);
  assert.match(rowOf(outList(host), "desk-2"), /Cancelled · 2037-03-15/);
  // Its record now says what is awaited, with nothing to press.
  assert.equal(editor.open, true);
  assert.match(editor.innerHTML, /<span class="dk-badge dk-badge--danger" data-inv-chip="cancelled">Cancelled<\/span>/);
  assert.match(editor.innerHTML, /class="dk-next dk-next--idle"[^>]*data-inv-next="credit-awaited"/);
  assert.match(editor.innerHTML, /<p class="dk-next__text">Waiting for the credit note from Synthetic Home<\/p>/);
  assert.match(editor.innerHTML, /<dt>Cancelled<\/dt><dd>2037-03-15<\/dd>/);
  assert.doesNotMatch(editor.innerHTML, /dk-button--primary|dk-next__meta|Received/);
});

test("a matching credit note is offered on the waiting item and links every item it settles", async () => {
  const waiting = [1, 2].map((number) => unit(`desk-${number}`, number, { status: "cancelled", cancelledDate: "2026-11-28" }));
  const note = { ref: "draft-1", state: "in-review", invoiceId: "draft-1", invoiceNumber: "SYN-CN-1", amountEur: "800.00", counterparty: "Synthetic Home EU" };
  const { view, host, editor, calls, openItem, press } = mount(waiting, { matches: [{ creditNote: note, itemIds: ["desk-1", "desk-2"] }] });
  await view.renderInventory();
  // Offering is not applying: nothing is linked by loading the page.
  assert.equal(calls.some(([, method]) => method === "PUT"), false);
  openItem("desk-1");
  assert.match(editor.innerHTML, /data-inv-next="credit-match"/);
  assert.match(editor.innerHTML, /<p class="dk-next__text">Credit note SYN-CN-1 matches this and 1 more item<\/p>/);
  assert.match(editor.innerHTML, /dk-button--primary" data-inv-editor-action="link-credit">Link credit note<\/button>/);
  press("link-credit");
  await settle();
  assert.deepEqual(calls.filter(([, method]) => method === "PUT"), [
    ["/inventory/desk-1", "PUT", { creditNote: "draft-1" }],
    ["/inventory/desk-2", "PUT", { creditNote: "draft-1" }],
  ]);
  // In review: still cancelled, the note named as a link into the invoice review.
  assert.match(editor.innerHTML, /data-inv-chip="cancelled">Cancelled<\/span>/);
  assert.match(editor.innerHTML, /<p class="dk-next__text">Review the credit note<\/p>/);
  assert.match(editor.innerHTML, /<dt>Credited with<\/dt><dd><a class="bk-text-link" data-inv-credit-draft href="\/bookkeeping\?view=invoices&amp;invoice=draft-1">Credit note SYN-CN-1<\/a><\/dd>/);
  assert.match(rowOf(outList(host), "desk-2"), /data-inv-chip="cancelled"/);
});

test("a booked credit note shows the item as credited with a link to the note, and nothing left to do", async () => {
  const credit = { ref: "tx-credit", state: "booked", transactionId: "tx-credit", invoiceNumber: "SYN-CN-1", amountEur: "800.00", balanced: true };
  const credited = [1, 2].map((number) => unit(`desk-${number}`, number, { status: "cancelled", cancelledDate: "2026-11-28", credit }));
  const { view, host, editor, calls, openItem, pressOn } = mount([...credited, { ...chair, credit: { ...credit, ref: "tx-c2", transactionId: "tx-c2", invoiceNumber: "" } }]);
  await view.renderInventory();
  // No waiting item, so no match lookup.
  assert.equal(calls.some(([path]) => path === "/inventory/credit-note-matches"), false);
  assert.match(host.innerHTML, /0 items · €0\.00/);
  assert.match(rowOf(outList(host), "desk-1"), /<span class="dk-badge dk-badge--success bk-inv-chip" data-inv-chip="credited">Credited<\/span>/);
  assert.match(outList(host), /dk-disclosure__meta">3 · 2 cancelled, 1 returned<\/span>/);
  openItem("desk-1");
  assert.match(editor.innerHTML, /<span class="dk-badge dk-badge--success" data-inv-chip="credited">Credited<\/span>/);
  assert.doesNotMatch(editor.innerHTML, /dk-next|dk-button--primary|Waiting/);
  assert.match(editor.innerHTML, /<dt>Cancelled<\/dt><dd>2026-11-28<\/dd><dt>Credited with<\/dt><dd><button type="button" class="bk-text-link" data-inv-source="tx-credit">Credit note SYN-CN-1<\/button><\/dd>/);
  // The note opens as the ledger record it is.
  pressOn({ "[data-inv-source]": { dataset: { invSource: "tx-credit" } } });
  assert.deepEqual(calls.at(-1), ["open-transaction", "tx-credit"]);
});

test("every row has the same photo slot: the photo when the item has one, a quiet glyph when not", async () => {
  const pictured = { ...lamp, id: "inv-pictured", photo: { contentType: "image/jpeg", sizeBytes: 10, version: "v1" } };
  const { view, host, editor, openItem } = mount([lamp, pictured, { ...chair, photo: { contentType: "image/png", sizeBytes: 5, version: "v9" } }]);
  await view.renderInventory();
  const slots = host.innerHTML.match(/<span class="bk-inv-thumb[^>]*>/g);
  assert.equal(slots.length, 3);
  assert.match(rowOf(host.innerHTML, "inv-lamp"), /<span class="bk-inv-thumb"><svg[^>]*aria-hidden="true">/);
  // A photo is named by item and version, to be fetched with the session; never a public address.
  assert.match(rowOf(host.innerHTML, "inv-pictured"), /<span class="bk-inv-thumb" data-inv-photo="inv-pictured:v1"><svg/);
  assert.match(rowOf(outList(host), "inv-chair"), /data-inv-photo="inv-chair:v9"/);
  assert.doesNotMatch(host.innerHTML, /https?:\/\/|Add photo|broken/);
  // The record: the photo block with its actions, by state.
  openItem("inv-lamp");
  assert.match(editor.innerHTML, /<div class="inv-photo inv-photo--empty" data-inv-photo-zone>\s*<span class="inv-photo__frame"><svg/);
  assert.match(editor.innerHTML, /data-inv-photo-action="pick">Add photo<\/button>/);
  assert.doesNotMatch(editor.innerHTML, /Replace photo|Remove photo/);
  assert.match(editor.innerHTML, /<input type="file" hidden accept="image\/jpeg,image\/png,image\/webp" data-inv-photo-input aria-label="Photo of Synthetic Desk Lamp" \/>/);
  editor.close();
  openItem("inv-pictured");
  assert.match(editor.innerHTML, /<div class="inv-photo" data-inv-photo-zone>\s*<span class="inv-photo__frame" data-inv-photo="inv-pictured:v1">/);
  assert.match(editor.innerHTML, /data-inv-photo-action="pick">Replace photo<\/button>\s*<button[^>]*data-inv-photo-action="remove">Remove photo<\/button>/);
});

// A slot node as the photo loader sees it.
function slot(key) {
  const classes = new Set();
  return { dataset: { invPhoto: key }, innerHTML: "<svg/>", classList: { add: (name) => classes.add(name), contains: (name) => classes.has(name) } };
}

test("photos load through the inventory API once per version and fill every slot that names them", async () => {
  const nodes = [slot("inv-a:v1"), slot("inv-a:v1"), slot("inv-b:v2")];
  const surface = { querySelectorAll: (selector) => (selector.includes(":not(.has-photo)") ? nodes.filter((node) => !node.classList.contains("has-photo")) : nodes) };
  const calls = [];
  const created = [];
  const originalCreate = globalThis.URL.createObjectURL;
  globalThis.URL.createObjectURL = (blob) => { created.push(blob); return `blob:synthetic-${created.length}`; };
  try {
    const photos = createInventoryPhotos({
      surface,
      api: async (path, options) => { calls.push([path, options]); return new Blob(["x"], { type: "image/png" }); },
    });
    photos.fill();
    photos.fill();
    await settle();
    assert.deepEqual(calls, [["/inventory/inv-a/photo", { responseType: "blob" }], ["/inventory/inv-b/photo", { responseType: "blob" }]]);
    assert.deepEqual(nodes.map((node) => node.innerHTML), [
      '<img src="blob:synthetic-1" alt="" />', '<img src="blob:synthetic-1" alt="" />', '<img src="blob:synthetic-2" alt="" />',
    ]);
    // The next render shows a loaded photo at once, and asks for nothing.
    assert.equal(photoSlotMarkup({ id: "inv-a", type: "audio", photo: { version: "v1" } }, photos, "bk-inv-thumb"),
      '<span class="bk-inv-thumb has-photo" data-inv-photo="inv-a:v1"><img src="blob:synthetic-1" alt="" /></span>');
    // A replaced photo is a new version: its slot starts from the glyph again.
    assert.match(photoSlotMarkup({ id: "inv-a", type: "audio", photo: { version: "v2" } }, photos, "bk-inv-thumb"), /data-inv-photo="inv-a:v2"><svg/);
  } finally { globalThis.URL.createObjectURL = originalCreate; }
});

test("a photo is uploaded as its bytes, refused when it is not an image or too large, and removed", async () => {
  const calls = [];
  const photos = createInventoryPhotos({ surface: {}, api: async (path, options) => { calls.push([path, options.method, options.body && JSON.parse(options.body)]); return {}; } });
  await photos.upload("inv a", new Blob([new Uint8Array([0xff, 0xd8, 0xff, 1, 2])], { type: "image/jpeg" }));
  assert.deepEqual(calls[0], ["/inventory/inv%20a/photo", "PUT", { contentType: "image/jpeg", contentBase64: Buffer.from([0xff, 0xd8, 0xff, 1, 2]).toString("base64") }]);
  await assert.rejects(photos.upload("inv-a", new Blob(["%PDF"], { type: "application/pdf" })), /JPEG, PNG or WebP/);
  await assert.rejects(photos.upload("inv-a", new Blob([new Uint8Array(4 * 1024 * 1024 + 1)], { type: "image/png" })), /larger than 4 MB/);
  assert.equal(calls.length, 1);
  await photos.remove("inv-a");
  assert.deepEqual(calls[1], ["/inventory/inv-a/photo", "DELETE", undefined]);
});

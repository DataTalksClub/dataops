import assert from "node:assert/strict";
import { test } from "node:test";

import { createBookkeepingTransactionModal } from "../src/surfaces/finance/bookkeeping-transaction-modal.js";
import { escapeHtml } from "../src/core/html.js";

function dialogStub(attributes = {}) {
  const listeners = new Map();
  return {
    open: false,
    innerHTML: "",
    getAttribute: (name) => attributes[name] ?? null,
    addEventListener: (name, listener) => listeners.set(name, listener),
    click(target) { listeners.get("click")?.({ target }); },
    toggle(target) { listeners.get("toggle")?.({ target }); },
    showModal() { this.open = true; },
    close() { this.open = false; listeners.get("close")?.(); },
    querySelector() { return null; },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("transaction modal renders one dialog with summary, invoice state, and statement lookup", async () => {
  const dialog = dialogStub();
  const transaction = {
    id: "tx-1",
    transactionDate: "2026-09-12",
    entryType: "expense",
    counterparty: "Go Daddy",
    description: ".COM Domain Registration",
    amount: "178.49",
    currency: "EUR",
  };
  const monthCalls = [];
  const controller = createBookkeepingTransactionModal({
    dialog,
    request: async (url) => {
      monthCalls.push(url);
      return { period: url.split("/").at(-1), rows: [] };
    },
    workApiUrl: (url) => url,
    api: async () => ({ items: [] }),
    escapeHtml,
    formatAmount: (value, currency) => `${Number(value).toFixed(2)} ${currency}`,
    suggestions: { get: () => ({ documents: [], sponsor: { deals: [] } }), clear() {} },
    getAccountName: () => "Finom",
    getSelectedId: () => transaction.id,
    getEntry: () => transaction,
    getAttached: () => [],
    openDocument() {},
    refreshEvidence() {},
    safeAction: async (action) => action(),
    setStatus() {},
    onClose() {},
  });

  controller.render(transaction);
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(dialog.open, true);
  assert.doesNotMatch(dialog.innerHTML, /<dialog\b/);
  assert.match(dialog.innerHTML, /<div class="dk-dialog__head">\s*<h2 id="bookkeeping-transaction-dialog-title">Go Daddy<\/h2>/);
  assert.match(dialog.innerHTML, /<div class="dk-dialog__body"><article class="dk-record bk-tx-record" data-tx-record="tx-1">/);
  assert.match(dialog.innerHTML, /<span class="dk-record__fact">Finom<\/span>/);
  assert.match(dialog.innerHTML, /\.COM Domain Registration/);
  assert.match(dialog.innerHTML, /No invoice/);
  assert.match(dialog.innerHTML, /Not matched to a statement/);
  assert.equal(monthCalls.length, 1, "the selected date window stays in September");
});

test("the ledger is notified after a statement candidate is paired", async () => {
  const dialog = dialogStub();
  const transaction = { id: "tx-1", transactionDate: "2026-09-12", entryType: "expense", amount: "32.00", currency: "EUR" };
  const bank = { key: "bank-1", statementId: "statement-1", accountId: "finom", date: "2026-09-12", amount: "-32.00", currency: "EUR" };
  const operations = [];
  dialog.querySelector = (selector) => selector === "[data-statement-candidate]" ? { value: bank.key } : null;
  const controller = createBookkeepingTransactionModal({
    dialog,
    request: async (url, options) => {
      if (url.endsWith("/pair")) {
        assert.deepEqual(JSON.parse(options.body), { bankKey: bank.key, transactionId: transaction.id });
        operations.push("pair");
        return {};
      }
      return { period: "2026-09", rows: [{ bank, status: "no-invoice" }] };
    },
    workApiUrl: (url) => url,
    escapeHtml,
    formatAmount: String,
    suggestions: { get: () => ({ documents: [] }) },
    getSelectedId: () => transaction.id,
    getEntry: () => transaction,
    getAttached: () => [],
    onStatementLinked: () => operations.push("refresh"),
    safeAction: async (action) => action(),
    setStatus() {},
  });
  controller.render(transaction);
  await new Promise((resolve) => setImmediate(resolve));
  dialog.click({ closest: (selector) => selector === "[data-link-statement-row]" ? {} : null });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(operations, ["pair", "refresh"]);
});

function modal(dialog, overrides = {}) {
  const transaction = { id: "tx-1", transactionDate: "2026-09-12", entryType: "expense", counterparty: "Example Tools", amount: "27.00", currency: "EUR" };
  let selected = transaction.id;
  const controller = createBookkeepingTransactionModal({
    dialog,
    request: async () => ({ rows: [] }),
    workApiUrl: (url) => url,
    api: async () => ({}),
    escapeHtml,
    formatAmount: (value, currency) => `${Number(value).toFixed(2)} ${currency}`,
    suggestions: { get: () => ({ documents: [] }) },
    getSelectedId: () => selected,
    getEntry: () => transaction,
    getAttached: () => [],
    safeAction: async (action) => action(),
    setStatus() {},
    onClose: () => { selected = ""; },
    ...overrides,
  });
  return { controller, transaction };
}

test("suggestions and the statement are each read once and repaint the open record", async () => {
  const dialog = dialogStub({ "aria-labelledby": "inventory-transaction-dialog-title" });
  let release;
  const loaded = new Map();
  let reads = 0;
  let statementReads = 0;
  const suggestions = {
    get: (id) => loaded.get(id),
    ensure: (id) => {
      reads += 1;
      return new Promise((resolve) => { release = () => { loaded.set(id, { documents: [{ id: "doc-1", documentType: "invoice", reasons: ["same amount"] }] }); resolve(); }; });
    },
  };
  const { controller, transaction } = modal(dialog, {
    suggestions,
    request: async () => { statementReads += 1; return { rows: [] }; },
  });
  controller.render(transaction);
  // The dialog names its title by the id its own aria-labelledby points at.
  assert.match(dialog.innerHTML, /<h2 id="inventory-transaction-dialog-title">Example Tools<\/h2>/);
  assert.match(dialog.innerHTML, /Looking for matches…/);
  assert.match(dialog.innerHTML, /Checking the linked statement line…/);
  await tick();
  assert.match(dialog.innerHTML, /Not matched to a statement/);
  assert.match(dialog.innerHTML, /Looking for matches…/, "the statement answer repaints without asking for suggestions again");
  release();
  await tick();
  assert.match(dialog.innerHTML, /1 suggested match below/);
  assert.match(dialog.innerHTML, /dk-button--primary dk-button--sm" data-attach-suggestion="doc-1"/);
  assert.equal(reads, 1);
  assert.equal(statementReads, 1);
});

test("a repaint keeps what the person typed, and an opened row stays open", async () => {
  const dialog = dialogStub();
  const input = { value: "Team plan", defaultValue: "Team plan", focus() { this.focused = true; } };
  const fresh = { value: "Team plan", defaultValue: "Team plan" };
  let painted = 0;
  dialog.querySelector = (selector) => (selector.includes('[name="description"]') ? (painted > 1 ? fresh : input) : null);
  let release;
  const loaded = new Map();
  const bank = { key: "bank-1", statementId: "statement-1", accountId: "finom", date: "2026-09-12", amount: "-27.00", currency: "EUR" };
  const { controller, transaction } = modal(dialog, {
    saveField: async () => ({}),
    getAttached: () => [{ id: "doc-0", originalFilename: "a.pdf" }],
    suggestions: { get: (id) => loaded.get(id), ensure: (id) => new Promise((resolve) => { release = () => { loaded.set(id, { documents: [{ id: "doc-1" }] }); resolve(); }; }) },
    request: async (url) => (url.includes("/statements/")
      ? { statement: { id: "statement-1", period: "2026-09", rows: [] } }
      : { period: "2026-09", rows: [{ bank, ledger: { id: "tx-1" } }] }),
  });
  const html = Object.getOwnPropertyDescriptor(dialog, "innerHTML");
  let markup = html.value;
  Object.defineProperty(dialog, "innerHTML", { get: () => markup, set: (value) => { markup = value; painted += 1; } });
  controller.render(transaction);
  await tick();
  await tick();
  assert.match(dialog.innerHTML, /<details class="dk-disclosure" data-tx-disclosure="statement">/);
  input.value = "Team plan, 6 seats";
  dialog.toggle({ dataset: { txDisclosure: "statement" }, open: true });
  painted = 1;
  release();
  await tick();
  assert.equal(fresh.value, "Team plan, 6 seats", "the unsaved text moves to the repainted field");
  assert.match(dialog.innerHTML, /<details class="dk-disclosure" open data-tx-disclosure="statement">/);
  assert.match(dialog.innerHTML, /data-tx-disclosure="suggestions"/);
});

test("a transaction the ledger does not have opens the dialog saying so", () => {
  const dialog = dialogStub();
  let closed = 0;
  const { controller } = modal(dialog, { onClose: () => { closed += 1; } });
  controller.renderMissing();
  assert.equal(dialog.open, true);
  assert.match(dialog.innerHTML, /<h2 id="bookkeeping-transaction-dialog-title">Transaction not found<\/h2>/);
  assert.match(dialog.innerHTML, /This transaction is not in the ledger/);
  dialog.click({ closest: (selector) => (selector === "[data-close-transaction-dialog]" ? {} : null) });
  assert.equal(dialog.open, false);
  assert.equal(closed, 1);
});

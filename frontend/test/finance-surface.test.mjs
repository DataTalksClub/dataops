import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { formatAmount } from "../src/surfaces/finance/bookkeeping-format.js";

import { createFinanceSurface, forgetBookkeepingData } from "../src/surfaces/finance/index.js";
import { observeBookkeepingWrites } from "../src/surfaces/finance/bookkeeping-data.js";
import { ledgerRowMarkup } from "../src/surfaces/finance/bookkeeping-ledger.js";
import { escapeHtml } from "../src/core/html.js";
import { createSponsorFinance } from "../src/surfaces/finance/sponsor-finance.js";
import { createFinanceRecordForms, followUpSummary, replaceablePayment } from "../src/surfaces/finance/sponsor-finance-records.js";
import {
  copyToClipboard,
  formatFullCsv,
  isReportExempt,
  yearsOf,
} from "../src/surfaces/finance/bookkeeping-format.js";

const originalGlobals = {
  document: globalThis.document,
  fetch: globalThis.fetch,
  FormData: globalThis.FormData,
};

test("the payment form books verified receipts and corrects actual cash without changing the invoice total", () => {
  createHarness();
  const surface = new FakeElement("section"), calls = [];
  const forms = createFinanceRecordForms({ surface, financeMutation: async (...args) => calls.push(args), reopenBookingDetail: async () => {}, safe() {} });
  const dialog = surface.children.find((child) => "financeRecordPaymentDialog" in child.dataset);
  const form = dialog.querySelector("form");
  form.elements.replacesPaymentId.closest = () => new FakeElement("label");
  const projection = { finance: { version: 3, currency: "EUR", amountDue: "100" }, outstanding: "100", payments: [] };
  const values = { receivedOn: "2026-10-02", amount: "95", reference: "bank:account:unique-txn", counterparty: "Synthetic Sponsor", amountEur: "95", category: "Consulting", replacesPaymentId: "" };
  forms.openRecordPayment({ id: "deal" }, projection);
  form.formEntries = Object.entries(values);
  form.onsubmit({ preventDefault() {} });
  assert.equal(calls[0][1], "/receipts");
  assert.equal(calls[0][2], "POST");
  assert.equal(calls[0][3].amount, "95");
  assert.equal(calls[0][3].amountDue, undefined);
  forms.openRecordPayment({ id: "deal" }, projection, { id: "receipt-one", source: "ledger", amount: "95", reference: values.reference });
  form.formEntries = Object.entries({ ...values, amount: "94" });
  form.onsubmit({ preventDefault() {} });
  assert.equal(calls[1][1], "/receipts/receipt-one");
  assert.equal(calls[1][2], "PUT");
  assert.equal(calls[1][3].amount, "94");
});

test("noncash settlement requires explicit approval fields and evidence and never calls cash receipts", () => {
  createHarness();
  const surface = new FakeElement("section"), calls = [];
  const forms = createFinanceRecordForms({ surface, financeMutation: async (...args) => calls.push(args), reopenBookingDetail: async () => {}, safe() {} });
  const projection = { finance: { version: 4, currency: "EUR" }, paid: "95", outstanding: "5", payments: [{ source: "recorded", id: "reviewed-report", amount: "5", currency: "EUR" }] };
  forms.openSettlementAdjustment({ id: "deal" }, projection);
  const form = surface.children.find((child) => "financeAdjustmentDialog" in child.dataset).querySelector("form");
  form.formEntries = Object.entries({ amount: "5", reason: "Conversion fee accepted", approvedBy: "Owner", approvedOn: "2026-10-02", kind: "document", ref: "owner-approval", replacesPaymentId: "reviewed-report" });
  form.onsubmit({ preventDefault() {} });
  assert.equal(calls[0][1], "/settlement-adjustment"); assert.equal(calls[0][2], "POST");
  assert.deepEqual(calls[0][3], { expectedVersion: 4, amount: "5", currency: "EUR", reason: "Conversion fee accepted", approvedBy: "Owner", approvedOn: "2026-10-02", evidence: [{ kind: "document", ref: "owner-approval" }], replacesPaymentId: "reviewed-report" });
});

test("bookkeeping report exclusions identify owner withdrawals and mandatory payments", () => {
  assert.equal(isReportExempt({ category: "Owner pay", ownerPayType: "draw" }), true);
  assert.equal(isReportExempt({ category: "Taxes" }), true);
  assert.equal(isReportExempt({ category: "Health Insurance" }), true);
  assert.equal(isReportExempt({ category: "Consulting" }), false);
});

test("bookkeeping ledger shows persisted Company and What after an edit and reload", () => {
  const row = ledgerRowMarkup({
    id: "synthetic-edited-row",
    transactionDate: "2026-10-01",
    counterparty: "Edited Workshop Company",
    counterpartyCanonical: "Stale Alias",
    description: "Edited consulting service",
    amount: "100.00",
    currency: "EUR",
    entryType: "expense",
    category: "Consulting",
  }, {
    hasEvidence: () => true,
    vocab: {},
    selectedId: "",
    e: escapeHtml,
  });
  assert.match(row, /Edited Workshop Company/);
  assert.match(row, /Edited consulting service/);
  assert.doesNotMatch(row, /Stale Alias|Cloud hosting/);

  const ownerRow = ledgerRowMarkup({
    id: "synthetic-owner-row",
    transactionDate: "2026-10-02",
    counterparty: "Synthetic Owner",
    description: "Synthetic owner withdrawal",
    amount: "25.00",
    currency: "EUR",
    entryType: "expense",
    category: "Owner pay",
    ownerPayType: "draw",
  }, {
    hasEvidence: () => true,
    vocab: {},
    selectedId: "",
    e: escapeHtml,
  });
  assert.match(ownerRow, /Synthetic Owner/);
  assert.match(ownerRow, /Synthetic owner withdrawal/);
});

afterEach(() => {
  for (const [name, value] of Object.entries(originalGlobals)) {
    if (value === undefined) delete globalThis[name];
    else globalThis[name] = value;
  }
});

class FakeClassList {
  #values = new Set();

  add(...values) {
    values.forEach((value) => this.#values.add(value));
  }

  remove(...values) {
    values.forEach((value) => this.#values.delete(value));
  }

  toggle(value, force) {
    const enabled = force === undefined ? !this.#values.has(value) : force;
    if (enabled) this.#values.add(value);
    else this.#values.delete(value);
    return enabled;
  }

  contains(value) {
    return this.#values.has(value);
  }
}

class FakeElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.className = "";
    this.classList = new FakeClassList();
    this.dataset = {};
    this.style = {};
    this.children = [];
    this.innerHTML = "";
    this.textContent = "";
    this.value = "";
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.isConnected = true;
    this.files = [];
    this.selectedOptions = [];
    this.listeners = new Map();
    this.queries = new Map();
    this.queryLists = new Map();
    this.attributes = new Map();
    this.clicked = false;
    this.focused = false;
    if (this.tagName === "FORM") this.#initializeForm();
  }

  #initializeForm() {
    const items = [];
    const named = new Map();
    this.elements = new Proxy(items, {
      get: (target, property, receiver) => {
        if (typeof property !== "string" || property in target)
          return Reflect.get(target, property, receiver);
        if (!named.has(property)) {
          const input = new FakeElement("input");
          input.name = property;
          named.set(property, input);
          target.push(input);
        }
        return named.get(property);
      },
    });
    this.formEntries = [];
  }

  setQuery(selector, element) {
    this.queries.set(selector, element);
    return element;
  }

  setQueryAll(selector, elements) {
    this.queryLists.set(selector, elements);
    return elements;
  }

  querySelector(selector) {
    if (this.queries.has(selector)) return this.queries.get(selector);
    const tagName = selector === "form" ? "form" : "div";
    const element = new FakeElement(tagName);
    if (selector === "[data-crm-active]") element.value = "true";
    this.queries.set(selector, element);
    return element;
  }

  querySelectorAll(selector) {
    return this.queryLists.get(selector) || [];
  }

  append(...values) {
    for (const value of values) {
      if (typeof value === "string") this.textContent += value;
      else this.children.push(value);
    }
  }

  insertBefore(value, reference) {
    if (value.parentNode) {
      value.parentNode.children = value.parentNode.children.filter((child) => child !== value);
    }
    const index = this.children.indexOf(reference);
    this.children.splice(index < 0 ? this.children.length : index, 0, value);
    value.parentNode = this;
    return value;
  }

  appendChild(value) {
    this.children.push(value);
    return value;
  }

  replaceChildren(...values) {
    this.children = values;
    this.innerHTML = "";
    this.textContent = "";
  }

  insertAdjacentHTML(_position, markup) {
    this.innerHTML += markup;
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    this.listeners.set(
      type,
      listeners.filter((candidate) => candidate !== listener),
    );
  }

  async dispatch(type, event = {}) {
    const normalized = {
      preventDefault() {},
      target: this,
      currentTarget: this,
      ...event,
    };
    if (type === "click" && this.onclick) await this.onclick(normalized);
    for (const listener of this.listeners.get(type) || [])
      await listener(normalized);
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  remove() {}

  reportValidity() {
    return true;
  }

  reset() {    this.formEntries = [];
    if (!this.elements) return;
    for (const element of this.elements) element.value = "";
  }

  showModal() {
    this.open = true;
  }

  close() {
    this.open = false;
  }

  click() {
    this.clicked = true;
  }

  focus() {
    this.focused = true;
  }

  scrollIntoView() {
    this.scrolled = true;
  }

  contains() {
    return false;
  }

  closest() {
    return null;
  }
}

class FakeDocument {
  constructor(setupSurface = () => {}) {
    this.created = [];
    this.setupSurface = setupSurface;
    this.surface = null;
    this.body = new FakeElement("body");
  }

  createElement(tagName) {
    const element = new FakeElement(tagName);
    this.created.push(element);
    if (tagName === "section" && !this.surface) {
      this.surface = element;
      this.setupSurface(element);
    }
    return element;
  }
}

class FakeFormData {
  constructor(form) {
    this.entries = form.formEntries?.length
      ? form.formEntries
      : (form.elements || []).filter((el) => el.name).map((el) => [el.name, el.value]);
  }

  [Symbol.iterator]() {
    return this.entries[Symbol.iterator]();
  }

  get(name) {
    return this.entries.find(([key]) => key === name)?.[1] ?? null;
  }
}

function humanizeOptionLabel(value) {
  return String(value || "")
    .replaceAll("-", " ")
    .replaceAll("_", " ")
    .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

function createHarness({ request, route = null, setupSurface, pipelineRows = [], locationRef, historyRef } = {}) {
  const documentList = new FakeElement("main");
  const document = new FakeDocument(setupSurface);
  const requests = [];
  const navigations = [];
  const routeTitles = [];
  globalThis.document = document;
  globalThis.FormData = FakeFormData;
  const finance = createFinanceSurface({
    documentList,
    escapeHtml,
    getPendingLegacyRoute: () => route,
    historyRef,
    humanizeOptionLabel,
    isWorkspaceRouteFresh: () => true,
    locationRef,
    navigateCanonicalWorkspace: (path, params) => navigations.push({ path, params: { ...(params || {}) } }),
    request: async (url, options = {}) => {
      requests.push({ url, options });
      if (requestPath(url) === "/api/team-members") {
        return {
          teamMembers: [{ id: "operator-1", name: "Synthetic Operator", active: true }],
          defaultAssigneeId: "operator-1",
        };
      }
      const path = requestPath(url);
      if (path === "/api/sponsor-crm/pipeline" && pipelineRows !== null) {
        return { items: pipelineRows, counts: {}, total: pipelineRows.length, nextCursor: null };
      }
      const record = path.match(/^\/api\/sponsor-crm\/(deals|organizations)\/([^/]+)$/);
      if (request && record && (!options.method || options.method === "GET")) {
        const result = await request(`/api/sponsor-crm/${record[1]}`, options);
        return result.items.find((item) => item.id === record[2]);
      }
      if (request) return request(url, options);
      return {};
    },
    renderEntityLoadState() {},
    setRouteTitle: (title) => routeTitles.push(title),
    todayIsoDate: () => "2026-08-13",
    viewportWidth: () => 1280,
    workApiUrl: (path) => path,
  });
  return { document, documentList, finance, requests, navigations, routeTitles };
}

function requestPath(url) {
  return new URL(url, "http://dataops.test").pathname;
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
}

async function openSponsorTab(document, view) {
  await document.surface.querySelector("[data-crm-nav]").dispatch("click", {
    preventDefault() {},
    target: { closest: (selector) => selector === "[data-crm-nav-tab]" ? { dataset: { crmNavTab: view } } : null },
  });
  await settle();
}

describe("Finance surface boundary", () => {
  // Each test is a session of its own: nothing an earlier one read is in memory.
  beforeEach(forgetBookkeepingData);
  test("treats missing sponsor finance as an empty state and keeps actual failures visible", async () => {
    createHarness();
    const surface = new FakeElement("section");
    const panel = surface.querySelector('[data-booking-panel="finance"]');
    const sponsorFinance = createSponsorFinance({
      surface,
      escapeHtml,
      humanizeOptionLabel,
      message: new FakeElement("p"),
      request: async () => ({}),
      workApiUrl: (path) => path,
    });
    for (const status of [404, 503]) {
      globalThis.fetch = async () => ({
        ok: false,
        status,
        json: async () => ({ error: "Synthetic unavailable finance" }),
      });
      await sponsorFinance.loadFinance({ id: "missing-finance" });
      if (status === 404) {
        assert.match(panel.innerHTML, /No finance recorded yet/);
        assert.doesNotMatch(panel.innerHTML, /Finance is not enabled|Finance is unavailable/);
      } else {
        assert.match(panel.innerHTML, /Finance is unavailable/);
        assert.doesNotMatch(panel.innerHTML, /No finance recorded yet/);
      }
    }
  });

  test("directly imports the production factory and exposes the stable Finance facade", () => {
    const { finance } = createHarness();
    assert.deepEqual(Object.keys(finance).sort(), [
      "canLeaveFinanceSurface",
      "renderBookkeepingSurface",
      "renderFinanceOverviewSurface",
      "renderInventorySurface",
      "renderSponsorCrmSurface",
    ]);
  });

  test("focuses the first usable control when bookkeeping and sponsor dialogs open", async () => {
    const bookkeepingControl = new FakeElement("input");
    const { document, finance, requests } = createHarness({
      setupSurface: (surface) => {
        const dialog = new FakeElement("dialog");
        const form = new FakeElement("form");
        const heading = new FakeElement("h3");
        const originalQuery = dialog.querySelector.bind(dialog);
        dialog.querySelector = (selector) => {
          if (selector === "form") return form;
          if (selector === "h3") return heading;
          if (selector.includes("input:not")) return bookkeepingControl;
          return originalQuery(selector);
        };
        surface.setQuery(".bookkeeping-entry-dialog", dialog);
      },
      request: async (url) => {
        const path = requestPath(url);
        if (path.endsWith("/transactions")) return { items: [] };
        if (path.endsWith("/documents") || path.endsWith("/links"))
          return { items: [] };
        if (path.endsWith("/accounts")) return { items: [] };
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderBookkeepingSurface();
    await document.surface.querySelector("[data-bookkeeping-add]").dispatch("click");
    assert.equal(bookkeepingControl.focused, true);

    const sponsorControl = new FakeElement("select");
    const sponsorForm = new FakeElement("form");
    const sponsorDialog = new FakeElement("dialog");
    const originalSponsorQuery = sponsorDialog.querySelector.bind(sponsorDialog);
    sponsorDialog.querySelector = (selector) => {
      if (selector === "form") return sponsorForm;
      if (selector.includes("input:not") || selector.includes("select:not"))
        return sponsorControl;
      return originalSponsorQuery(selector);
    };

    const sponsorHarness = createHarness({
      setupSurface: (surface) =>
        surface.setQuery("[data-deal-dialog]", sponsorDialog),
      request: async (url) => {
        const path = requestPath(url);
        if (path.endsWith("/organizations"))
          return { items: [{ id: "org-1", displayName: "Sponsor" }] };
        if (path.endsWith("/contacts")) return { items: [] };
        if (path.endsWith("/deals"))
          return {
            items: [
              {
                id: "deal-1",
                organizationId: "org-1",
                status: "agreed",
              },
            ],
          };
        if (path.endsWith("/leads")) return { items: [] };
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    await sponsorHarness.finance.renderSponsorCrmSurface();
    const bookings = sponsorHarness.document.surface.querySelector(
      "[data-crm-bookings]",
    );
    await bookings.dispatch("click", {
      target: {
        closest(selector) {
          return selector === "[data-edit-deal]"
            ? { dataset: { editDeal: "deal-1" } }
            : null;
        },
      },
    });
    await settle();
    assert.equal(sponsorControl.focused, true);
  });

  test("loads classified bank-only owner rows into the internal bookkeeping table", async () => {
    const { document, finance, requests } = createHarness({
      request: async (url) => {
        const path = requestPath(url);
        if (["/api/bookkeeping/transactions", "/api/bookkeeping/documents", "/api/bookkeeping/links",
          "/api/bookkeeping/accounts", "/api/bookkeeping/reports", "/api/bookkeeping/invoices"].includes(path))
          return { items: [] };
        if (path === "/api/reconcile/months/2026-08") return { rows: [{
          id: "synthetic-owner-row",
          date: "2026-08-12",
          counterparty: "Synthetic Owner Transfer",
          description: "Synthetic private withdrawal",
          amount: "-44.25",
          currency: "EUR",
          bank: { key: "synthetic-bank-owner-row", accountId: "synthetic-account", date: "2026-08-12",
            amount: "-44.25", currency: "EUR", counterparty: "Synthetic Owner Transfer" },
          exception: { kind: "owner_withdrawal", satisfied: true },
        }] };
        if (path === "/api/finance/summary") return { entries: [], months: [], totals: {} };
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderBookkeepingSurface();
    await settle();
    const ledger = document.surface.querySelector(".bookkeeping-ledger");
    assert.match(ledger.innerHTML, /data-bank-only="synthetic-bank-owner-row"/);
    assert.match(ledger.innerHTML, /title="Synthetic Owner Transfer">Synthetic private withdrawal<\/td>/);
    assert.match(ledger.innerHTML, /data-withdrawal-destination="synthetic-bank-owner-row"/);
    assert.doesNotMatch(ledger.innerHTML, /Owner withdrawal · confirmed/);
    assert.doesNotMatch(ledger.innerHTML, /data-tx="synthetic-owner-row"|data-inline-field=/);
    assert.ok(requests.some(({ url }) => requestPath(url) === "/api/reconcile/months/2026-08"));
  });

  test("removes Needs category and No receipt chips while keeping Add transaction, Forwarded invoices, and automatic pending drafts", async () => {
    const { document, finance } = createHarness({
      request: async (url) => {
        const path = requestPath(url);
        if (path === "/api/bookkeeping/transactions") {
          return {
            items: [{
              id: "tx-nov-1",
              transactionDate: "2026-11-11",
              paidDate: "2026-11-11",
              counterparty: "Rasa Technologies Inc.",
              description: "Sponsor payment for deal deal-rasa",
              sponsorDealId: "deal-rasa",
              entryType: "income",
              amount: "1200",
              currency: "EUR",
              subtype: "Sponsorship",
              category: "Sponsorship",
            }],
          };
        }
        if (path === "/api/bookkeeping/invoices") {
          return {
            items: [{
              id: "draft-nov-1",
              status: "pending",
              fields: {
                transactionDate: "2026-11-23",
                counterparty: "Contabo GmbH",
                description: "Cloud VPS Plus 2 hosting",
                amount: "8.57",
                currency: "EUR",
              },
            }],
          };
        }
        if (["/api/bookkeeping/documents", "/api/bookkeeping/links",
          "/api/bookkeeping/accounts", "/api/bookkeeping/reports"].includes(path))
          return { items: [] };
        if (path === "/api/reconcile/months/2026-11") return { rows: [] };
        if (path === "/api/finance/summary") return { entries: [], months: [{ month: "2026-11", moneyIn: 1200, moneyOut: 0 }], totals: {} };
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderBookkeepingSurface();
    await settle();
    const surfaceHtml = document.surface.innerHTML;
    assert.doesNotMatch(surfaceHtml, /Needs category|No receipt|data-needs=/);
    assert.match(surfaceHtml, /data-bookkeeping-add/);
    assert.match(surfaceHtml, /data-view-link="invoices"[\s\S]*Forwarded invoices/);

    const ledgerHtml = document.surface.querySelector(".bookkeeping-ledger").innerHTML;
    assert.match(ledgerHtml, /href="\/sponsors\/deals\/deal-rasa" data-deal-link/);
    assert.match(ledgerHtml, />Sponsor payment<\/span>/);
    assert.match(ledgerHtml, /data-pending-invoice="draft-nov-1"/);
    assert.match(ledgerHtml, /data-review-state="draft"[^>]*>Draft</);
    assert.match(ledgerHtml, /Contabo GmbH/);
  });

  // A synthetic books server for the month page: answers can change between
  // visits, and `hold` keeps an address unanswered to show what does not wait for it.
  function monthServer() {
    const invoiceId = "c".repeat(64);
    const answers = {
      "/api/bookkeeping/transactions": { items: [
        { id: "tx-a", transactionDate: "2026-11-03", paidDate: "2026-11-03", counterparty: "Synthetic Hosting", description: "Servers", entryType: "expense", amount: "40.00", currency: "EUR", category: "Hosting" },
        { id: "tx-b", transactionDate: "2026-11-09", paidDate: "2026-11-09", counterparty: "Synthetic Tools", description: "Licences", entryType: "expense", amount: "25.00", currency: "EUR", category: "Software" },
      ] },
      "/api/bookkeeping/invoices": { items: [{ id: invoiceId, status: "pending", fields: { transactionDate: "2026-11-20", counterparty: "Synthetic Draft Vendor", description: "Draft invoice", amount: "9.00", currency: "EUR" } }] },
      "/api/bookkeeping/documents": { items: [] }, "/api/bookkeeping/links": { items: [] },
      "/api/bookkeeping/accounts": { items: [] }, "/api/bookkeeping/reports": { items: [] },
      "/api/bookkeeping/review?period=2026-11": { period: "2026-11", pending: 1, unclassified: 0, rows: [
        { id: "tx-a", kind: "transaction", review: "pending", classified: true },
        { id: "tx-b", kind: "transaction", review: "reviewed", classified: true },
      ] },
      "/api/finance/summary?year=2026": { entries: [], months: [{ month: "2026-11", moneyIn: 0, moneyOut: 65 }], totals: {} },
    };
    const held = new Map();
    const calls = [];
    const request = async (url, options = {}) => {
      const method = String(options.method || "GET").toUpperCase();
      const address = String(url);
      calls.push(`${method} ${address}`);
      if (held.has(address)) await held.get(address).promise;
      if (/^\/api\/reconcile\/months\/\d{4}-\d{2}$/.test(address)) return { period: address.slice(-7), rows: [], statements: [] };
      const answer = answers[`${method} ${address}`] ?? answers[address];
      if (answer === undefined) throw new Error(`Unexpected request: ${method} ${address}`);
      return structuredClone(answer);
    };
    const hold = (address) => { let release; const promise = new Promise((resolve) => { release = resolve; }); held.set(address, { promise, release }); };
    const release = (address) => { held.get(address)?.release(); held.delete(address); };
    const open = () => createHarness({
      request,
      locationRef: { pathname: "/bookkeeping", search: "?month=2026-11" },
      historyRef: { state: null, replaceState() {}, pushState() {} },
    });
    return { answers, calls, hold, release, open, invoiceId, reads: Object.keys(answers) };
  }
  const ledgerOf = (document) => document.surface.querySelector(".bookkeeping-ledger");
  const shown = (document) => ledgerOf(document).innerHTML || ledgerOf(document).textContent;
  // The data layer reads the wall clock: a later visit is one the memory is no longer "just read" for.
  async function later(run) {
    const real = Date.now;
    Date.now = () => real() + 60_000;
    try { return await run(); } finally { Date.now = real; }
  }

  test("a first visit draws the table when the transactions arrive, without waiting for the summary, review or statement lines", async () => {
    const books = monthServer();
    books.hold("/api/bookkeeping/transactions");
    books.hold("/api/bookkeeping/invoices");
    books.hold("/api/finance/summary?year=2026");
    books.hold("/api/bookkeeping/review?period=2026-11");
    books.hold("/api/reconcile/months/2026-11");
    const { document, finance } = books.open();
    const loading = finance.renderBookkeepingSurface();
    await settle();
    assert.equal(books.calls[0], "GET /api/bookkeeping/transactions");
    assert.doesNotMatch(books.calls.join("\n"), /\/api\/(finance\/summary|bookkeeping\/review|reconcile\/months)/);
    books.release("/api/bookkeeping/transactions");
    await loading;
    await settle();
    assert.match(shown(document), /Synthetic Hosting/);
    assert.match(shown(document), /Synthetic Tools/);
    assert.doesNotMatch(shown(document), /Loading transactions/);
    assert.doesNotMatch(shown(document), /Synthetic Draft Vendor/);
    assert.match(document.surface.querySelector("[data-bk-invoice-load]").innerHTML, /Loading forwarded invoices/);
    // The section the summary fills says so in its own place.
    assert.match(shown(document), /Loading tax and health-insurance entries/);
    assert.doesNotMatch(shown(document), /data-review-state="pending"/);

    books.release("/api/bookkeeping/review?period=2026-11");
    await settle();
    assert.match(shown(document), /data-review-state="pending"/, "the review marks fill in when their read answers");
    books.release("/api/finance/summary?year=2026");
    books.release("/api/reconcile/months/2026-11");
    books.release("/api/bookkeeping/invoices");
    await settle();
    assert.doesNotMatch(shown(document), /Loading tax and health-insurance entries/);
    assert.match(shown(document), /Synthetic Hosting/);
    assert.match(shown(document), /Synthetic Draft Vendor/);
  });

  test("invoice failures leave the ledger usable and block exports and report packages until invoices recover", async () => {
    const books = monthServer();
    const invoicePath = "/api/bookkeeping/invoices";
    const invoices = books.answers[invoicePath];
    delete books.answers[invoicePath];
    const { document, finance } = books.open();
    await finance.renderBookkeepingSurface();
    await settle();
    assert.match(shown(document), /Synthetic Hosting/);
    const feedback = document.surface.querySelector("[data-bk-invoice-load]");
    const notice = feedback.children[0];
    assert.equal(notice.attributes.get("role"), "alert");
    assert.match(notice.children[0].textContent, /Could not load forwarded invoices/);
    const control = (selector) => document.surface.querySelector(selector);
    control("[data-report-month]").value = "2026-11";
    for (const selector of ["[data-export-report-csv]", "[data-copy-report]", "[data-export-full-csv]", "[data-report]"]) {
      await control(selector).dispatch("click");
      assert.match(control("[data-bookkeeping-status]").textContent, /Transactions and forwarded invoices must be available/);
    }
    assert.doesNotMatch(books.calls.join("\n"), /reports\/(accountant|snapshot)/);

    books.answers[invoicePath] = invoices;
    await notice.children[1].dispatch("click");
    await settle();
    assert.match(shown(document), /Synthetic Draft Vendor/);
    assert.equal(feedback.children.length, 0);
    books.answers["POST /api/bookkeeping/reports/snapshot"] = { warnings: {} };
    await control("[data-report]").dispatch("click");
    await settle();
    assert.ok(books.calls.includes("POST /api/bookkeeping/reports/snapshot"));
  });

  test("returning to a month shows its table, review marks and sections at once from memory, before any request answers", async () => {
    const books = monthServer();
    const first = books.open();
    await first.finance.renderBookkeepingSurface();
    await settle();
    const complete = shown(first.document);
    assert.match(complete, /data-review-state="pending"/);

    await later(async () => {
      // Nothing answers on the way back: every read hangs.
      for (const address of [...books.reads, "/api/reconcile/months/2026-10", "/api/reconcile/months/2026-11", "/api/reconcile/months/2026-12"]) books.hold(address);
      const before = books.calls.length;
      const back = books.open();
      await back.finance.renderBookkeepingSurface();
      assert.equal(shown(back.document), complete, "the same month, complete, with no answer from the server");
      assert.doesNotMatch(shown(back.document), /Loading/);
      // Every read is taken again behind what is shown, each address once.
      const again = books.calls.slice(before);
      assert.deepEqual([...again].sort(), [...new Set(again)].sort());
      assert.ok(again.includes("GET /api/bookkeeping/transactions") && again.includes("GET /api/finance/summary?year=2026"));
      for (const address of [...books.reads, "/api/reconcile/months/2026-10", "/api/reconcile/months/2026-11", "/api/reconcile/months/2026-12"]) books.release(address);
      await settle();
      assert.equal(shown(back.document), complete, "unchanged answers leave the page as it is");
    });
  });

  test("an answer that changed while away is drawn in place after the month was shown from memory", async () => {
    const books = monthServer();
    const first = books.open();
    await first.finance.renderBookkeepingSurface();
    await settle();
    books.answers["/api/bookkeeping/transactions"].items.push(
      { id: "tx-c", transactionDate: "2026-11-15", paidDate: "2026-11-15", counterparty: "Synthetic Added Elsewhere", description: "Booked by another session", entryType: "expense", amount: "5.00", currency: "EUR", category: "Software" },
    );
    await later(async () => {
      books.hold("/api/bookkeeping/transactions");
      const back = books.open();
      await back.finance.renderBookkeepingSurface();
      assert.match(shown(back.document), /Synthetic Hosting/);
      assert.doesNotMatch(shown(back.document), /Synthetic Added Elsewhere/);
      books.release("/api/bookkeeping/transactions");
      await settle();
      await settle();
      assert.match(shown(back.document), /Synthetic Added Elsewhere/);
      assert.match(shown(back.document), /Synthetic Hosting/);
    });
  });

  test("an edited transaction, a row marked reviewed and a verified invoice are on the month at once on return", async () => {
    const books = monthServer();
    const first = books.open();
    await first.finance.renderBookkeepingSurface();
    await settle();
    assert.match(shown(first.document), /Synthetic Draft Vendor/);

    // The record pages are other finance surfaces: their writes pass through the same observer.
    const recordPage = observeBookkeepingWrites(async (url, options) => {
      const address = String(url);
      if (address === "/api/bookkeeping/transactions/tx-b") {
        return { ...books.answers["/api/bookkeeping/transactions"].items[1], counterparty: "Synthetic Tools Renamed" };
      }
      if (address === "/api/bookkeeping/review/mark") {
        return { period: "2026-11", changed: 1, state: { period: "2026-11", pending: 0, unclassified: 0, rows: [
          { id: "tx-a", kind: "transaction", review: "reviewed", classified: true },
          { id: "tx-b", kind: "transaction", review: "reviewed", classified: true },
        ] } };
      }
      if (address === `/api/bookkeeping/invoices/${books.invoiceId}/verify`) return { id: books.invoiceId, status: "confirmed", fields: {} };
      if (address === "/api/bookkeeping/transactions" && !options?.method) {
        // The verified invoice is a transaction now.
        return { items: [...books.answers["/api/bookkeeping/transactions"].items.map((item) => (item.id === "tx-b" ? { ...item, counterparty: "Synthetic Tools Renamed" } : item)),
          { id: "tx-from-invoice", transactionDate: "2026-11-20", paidDate: "2026-11-20", counterparty: "Synthetic Draft Vendor Posted", description: "Draft invoice", entryType: "expense", amount: "9.00", currency: "EUR", category: "Software" }] };
      }
      throw new Error(`Unexpected write: ${address}`);
    });
    await recordPage("/api/bookkeeping/transactions/tx-b", { method: "PUT", body: "{}" });
    await recordPage("/api/bookkeeping/review/mark", { method: "POST", body: "{}" });
    await recordPage(`/api/bookkeeping/invoices/${books.invoiceId}/verify`, { method: "POST", body: "{}" });
    await settle();

    await later(async () => {
      for (const address of books.reads) books.hold(address);
      const back = books.open();
      await back.finance.renderBookkeepingSurface();
      const html = shown(back.document);
      assert.match(html, /Synthetic Tools Renamed/, "the edit");
      assert.doesNotMatch(html, /data-review-state="pending"/, "the review mark");
      assert.doesNotMatch(html, new RegExp(`data-pending-invoice="${books.invoiceId}"`), "the verified draft is no longer a draft row");
      assert.match(html, /Synthetic Draft Vendor Posted/, "the transaction the invoice became");
      for (const address of books.reads) books.release(address);
    });
  });

  test("after sign-out nothing is shown from memory", async () => {
    const books = monthServer();
    const first = books.open();
    await first.finance.renderBookkeepingSurface();
    await settle();
    forgetBookkeepingData();
    books.hold("/api/bookkeeping/transactions");
    const next = books.open();
    const rendering = next.finance.renderBookkeepingSurface();
    await settle();
    assert.doesNotMatch(shown(next.document), /Synthetic Hosting/);
    books.release("/api/bookkeeping/transactions");
    await rendering;
    await settle();
    assert.match(shown(next.document), /Synthetic Hosting/);
  });

  test("the inventory surface mounts standalone and fetches its items", async () => {
    const { document: doc, finance, requests, routeTitles } = createHarness({
      request: async (url) => {
        const path = requestPath(url);
        if (path === "/api/bookkeeping/inventory") return { items: [{
          id: "inv-laptop", transactionId: "tx-1", name: "Laptop", type: "computer", vendor: "Amazon",
          acquisitionDate: "2026-03-19", amount: "1813.58", currency: "EUR", amountEur: "1813.58",
          status: "in-use",
          source: { transactionId: "tx-1", description: "MacBook Pro 14", counterparty: "Amazon",
            date: "2026-03-19", amount: "1813.58", currency: "EUR", amountEur: "1813.58" },
        }] };
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderInventorySurface();
    await settle();
    assert.equal(routeTitles.at(-1), "Inventory");
    assert.ok(requests.some(({ url }) => requestPath(url) === "/api/bookkeeping/inventory"));
    assert.match(doc.surface.querySelector("[data-inventory]").innerHTML, /Laptop/);
    assert.deepEqual(
      requests.filter(({ url }) => requestPath(url) === "/api/bookkeeping/transactions"),
      [],
      "the inventory surface never loads the ledger",
    );
  });

  test("an inventory item's Invoice link (no allocated PDF) opens the payment's record page, with the way back to Inventory", async () => {
    const { document: doc, finance, requests, navigations } = createHarness({
      locationRef: { pathname: "/inventory", search: "" },
      request: async (url) => {
        const path = requestPath(url);
        if (path === "/api/bookkeeping/inventory") return { items: [{
          id: "inv-laptop", transactionId: "tx-1", name: "Laptop", type: "computer", vendor: "Amazon",
          acquisitionDate: "2026-03-19", amount: "1813.58", currency: "EUR", amountEur: "1813.58",
          status: "in-use",
          source: { transactionId: "tx-1", description: "MacBook Pro 14", counterparty: "Amazon",
            date: "2026-03-19", amount: "1813.58", currency: "EUR", amountEur: "1813.58" },
        }] };
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderInventorySurface();
    await settle();
    const host = doc.surface.querySelector("[data-inventory]");
    // Tapping the item itself opens its sheet and fetches nothing.
    await host.dispatch("click", {
      target: {
        closest: (selector) =>
          selector === "[data-inv]" ? { dataset: { inv: "inv-laptop" } } : null,
      },
    });
    await settle();
    assert.ok(
      !requests.some(({ url }) => requestPath(url) === "/api/bookkeeping/transactions/tx-1"),
      "tapping the item never opens the payment",
    );
    assert.match(doc.surface.querySelector("[data-inventory-editor]").innerHTML, /Laptop/);
    // The Invoice link keeps its destination: the payment with its invoices,
    // now a page of Bookkeeping that reads its own record.
    await host.dispatch("click", {
      target: {
        closest: (selector) =>
          selector === "[data-inv-source]" ? { dataset: { invSource: "tx-1" } } : null,
      },
    });
    await settle();
    assert.deepEqual(navigations.at(-1), { path: "/bookkeeping/transactions/tx-1", params: {} });
    assert.ok(!requests.some(({ url }) => /\/api\/bookkeeping\/(transactions|documents|links)/.test(requestPath(url))),
      "the inventory reads nothing of the payment");
  });

  test("the open inventory item rides the address, and a link to it reopens it", async () => {
    const item = {
      id: "inv-laptop", transactionId: "tx-1", name: "Laptop", type: "computer", vendor: "Synthetic Shop",
      acquisitionDate: "2026-03-19", amount: "1813.58", currency: "EUR", amountEur: "1813.58", status: "in-use",
    };
    const locationRef = { pathname: "/inventory", search: "?item=inv-laptop" };
    const written = [];
    const historyRef = {
      state: null,
      replaceState(_state, _title, url) {
        written.push(url);
        locationRef.search = url.includes("?") ? url.slice(url.indexOf("?")) : "";
      },
    };
    const { document: doc, finance } = createHarness({
      locationRef, historyRef,
      request: async (url) => {
        if (requestPath(url) === "/api/bookkeeping/inventory") return { items: [item] };
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderInventorySurface();
    await settle();
    const editor = doc.surface.querySelector("[data-inventory-editor]");
    assert.equal(editor.open, true, "the linked item opens over the list");
    assert.match(editor.innerHTML, /<h2 id="inventory-editor-title">Laptop<\/h2>/);
    assert.deepEqual(written, [], "the address already names it");
    editor.close();
    await editor.dispatch("close");
    assert.deepEqual(written, ["/inventory"]);
    await doc.surface.querySelector("[data-inventory]").dispatch("click", {
      target: { closest: (selector) => (selector === "[data-inv]" ? { dataset: { inv: "inv-laptop" } } : null) },
    });
    assert.deepEqual(written, ["/inventory", "/inventory?item=inv-laptop"]);
  });

  test("lists potential leads independently and transitions status for review", async () => {
    let leadsOnline = false;
    const lead = {
      id: "lead-1",
      version: 1,
      status: "new",
      messageId: "newsletter-1",
      newsletter: { name: "Example Newsletter", subject: "Issue 42" },
      sponsor: {
        name: "Acme Gadgets",
        url: "https://acme.example.test/widgets",
        blurb: "A fictional widget vendor.",
        context: "Sponsored segment.",
      },
    };
    const { document, finance, requests } = createHarness({
      request: async (url, options = {}) => {
        const path = requestPath(url);
        const query = new URL(url, "http://dataops.test").searchParams;
        if (path.endsWith("/organizations"))
          return { items: [{ id: "org-1", displayName: "Sponsor" }] };
        if (path.endsWith("/contacts")) return { items: [] };
        if (path.endsWith("/deals")) return { items: [] };
        if (path === "/api/sponsor-crm/leads") {
          if (!leadsOnline) throw new Error("Leads offline");
          assert.equal(query.get("limit"), "50");
          if (query.get("cursor") === "page-2")
            return { items: [{ ...lead, id: "lead-2", sponsor: { name: "Older Sponsor" } }], nextCursor: null, newsletters: ["Example Newsletter"] };
          return { items: [lead], nextCursor: "page-2", newsletters: ["Example Newsletter"] };
        }
        if (path === "/api/sponsor-crm/leads/lead-1" && options.method === "PATCH") {
          const body = JSON.parse(options.body);
          assert.deepEqual(body, { version: 1, status: "triaged" });
          return { ...lead, ...body, version: 2 };
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderSponsorCrmSurface();
    await openSponsorTab(document, "leads");
    const leads = document.surface.querySelector("[data-crm-leads]");
    // The booking queue still renders while the review queue fails on its own.
    assert.match(leads.innerHTML, /Could not load potential leads\./);
    assert.match(leads.innerHTML, /Leads offline/);
    assert.match(leads.innerHTML, /<button type="button" data-retry-leads>/);

    leadsOnline = true;
    await leads.dispatch("click", {
      target: { closest: (candidate) => (candidate === "[data-retry-leads]" ? {} : null) },
    });
    await settle();
    assert.match(leads.innerHTML, /Acme Gadgets/);
    assert.match(leads.innerHTML, /https:\/\/acme\.example\.test\/widgets/);
    assert.match(leads.innerHTML, /Example Newsletter/);
    assert.match(leads.innerHTML, /data-lead-status="triaged"/);

    await leads.dispatch("click", {
      target: {
        closest: (candidate) =>
          candidate === "[data-lead-status]"
            ? { dataset: { leadId: "lead-1", leadStatus: "triaged" } }
            : null,
      },
    });
    await settle();
    const patch = requests.find(
      (entry) => requestPath(entry.url) === "/api/sponsor-crm/leads/lead-1",
    );
    assert.ok(patch);
    assert.equal(patch.options.method, "PATCH");

    // The default view is the review queue: new leads only.
    const first = requests.find((entry) => requestPath(entry.url) === "/api/sponsor-crm/leads");
    assert.equal(new URL(first.url, "http://dataops.test").searchParams.get("status"), "new");
    assert.match(
      document.surface.querySelector("[data-crm-lead-newsletter]").innerHTML,
      /<option value="Example Newsletter">Example Newsletter<\/option>/,
    );

    // The triaged lead stays in place with its new status, without a reload.
    assert.match(leads.innerHTML, /data-status="triaged"/);
    assert.equal(requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/leads").length, 2);
    const filter = document.surface.querySelector("[data-crm-lead-status]");
    await filter.dispatch("click", {
      target: {
        closest: (candidate) =>
          candidate === "[data-lead-filter-status]" ? { dataset: { leadFilterStatus: "triaged" } } : null,
      },
    });
    await settle();
    const filtered = requests.filter((entry) =>
      entry.url.includes("/api/sponsor-crm/leads?") &&
      entry.url.includes("status=triaged"),
    );
    assert.equal(filtered.length, 1);
    assert.match(leads.innerHTML, /data-leads-more/);

    await leads.dispatch("click", {
      target: {
        closest: (candidate) =>
          candidate === "[data-leads-more]" ? { getAttribute: () => null, setAttribute() {}, removeAttribute() {} } : null,
      },
    });
    await settle();
    const more = requests.find((entry) => entry.url.includes("cursor=page-2"));
    assert.ok(more);
    assert.equal(new URL(more.url, "http://dataops.test").searchParams.get("status"), "triaged");
    assert.match(leads.innerHTML, /Acme Gadgets[\s\S]*Older Sponsor/);
    assert.doesNotMatch(leads.innerHTML, /data-leads-more/);

    const newsletterFilter = document.surface.querySelector("[data-crm-lead-newsletter]");
    await newsletterFilter.dispatch("change", { target: { value: "Example Newsletter" } });
    await settle();
    assert.ok(requests.some((entry) => entry.url.includes("newsletter=Example+Newsletter") && entry.url.includes("status=triaged")));
  });

  test("renders only safe sponsor communication projections and preserves the operator action hierarchy", async () => {
    const booking = {
      id: "booking-1",
      organizationId: "org-1",
      primaryContactId: "contact-1",
      status: "agreed",
      productKind: "one-off",
      version: 3,
    };
    const syntheticActivity = (targetType) => ({
      targetType,
      targetId: targetType === "deal" ? booking.id : "org-1",
      items: [
        { ts: "2026-01-12T23:30:00Z", source: "mail", id: "m1", actor: null, text: "Synthetic <reply> from the sponsor", provenance: { direction: "inbound", link: "direct" } },
        { ts: "2026-01-12T23:45:00Z", source: "touch", id: "t1", actor: "operator-1", text: "Synthetic response logged", provenance: {} },
      ],
      total: 2,
      nextCursor: null,
      sources: { mail: 1, touch: 1 },
      relatedWork: [],
      tasksScope: "open",
      reads: {},
    });
    const seenPaths = [];
    const { document, finance } = createHarness({
      route: {
        view: "sponsors",
        sponsorsTab: "pipeline",
        path: `/sponsors/deals/${booking.id}`,
        token: 1,
        params: new URLSearchParams({ dealId: booking.id }),
      },
      request: async (url) => {
        const path = requestPath(url);
        seenPaths.push(path);
        if (path.endsWith("/organizations"))
          return { items: [{ id: "org-1", displayName: "Safe Sponsor", relationship: "talking" }] };
        if (path.endsWith("/contacts"))
          return {
            items: [
              {
                id: "contact-1",
                organizationId: "org-1",
                name: "Partner Contact",
                emails: ["partner@example.test"],
              },
            ],
          };
        if (path.endsWith("/deals")) return { items: [booking] };
        if (path.endsWith("/leads")) return { items: [] };
        if (path.endsWith("/history")) return { items: [] };
        if (path.endsWith("/directory/companies/org-1") || path.endsWith("/directory/deals/booking-1/company"))
          return { id: "org-1", displayName: "Safe Sponsor", relationship: "talking", notes: "", version: 3 };
        if (path.includes("/activity/deal/booking-1")) return syntheticActivity("deal");
        if (path.includes("/deals/booking-1/communications"))
          return {
            items: [
              {
                id: "suggestion-1",
                recordType: "communication-suggestion",
                communicationType: "materials-reminder",
                status: "open",
                safeReason: "Materials deadline needs operator review.",
                privatePrompt: "DO NOT RENDER THIS PRIVATE FIELD",
              },
              {
                communicationId: "message-1",
                recordType: "communication-draft-version",
                version: 4,
                reviewState: "awaiting_review",
                reviewable: false,
                subject: "DO NOT RENDER DRAFT SUBJECT",
              },
              {
                id: "attempt-1",
                recordType: "sponsor-send-attempt",
                status: "outcome_unknown",
                providerPayload: "DO NOT RENDER PROVIDER PAYLOAD",
              },
            ],
            nextCursor: null,
            config: { enabled: true },
            permissions: {
              role: "operator",
              canApprove: false,
            },
          };
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      async json() {
        return { error: "Finance not enabled" };
      },
    });

    await finance.renderSponsorCrmSurface();
    await settle();
    // Record opens progressively: identity header + tabs, no eager mail,
    // communications or finance loads.
    const record = document.surface.querySelector("[data-crm-record]").innerHTML;
    assert.doesNotMatch(record, /class="booking-kind"/);
    // An exact deal link is that deal's page: the deal leads and its company
    // is the context and the way up to the company record.
    assert.match(record, /data-record-title[^>]*>One-off</);
    assert.match(record, /Deal ·\s*<button[^>]*data-record-company[^>]*>Safe Sponsor</);
    assert.doesNotMatch(record, /data-status="talking"/, "company chips stay on the company record");
    assert.match(record, /role="tablist"/);
    assert.match(record, /data-record-tab="finance"/);
    assert.ok(!seenPaths.some((path) => path.includes("/messages")), "no eager filed-mail load");
    assert.ok(!seenPaths.some((path) => path.includes("/deals/booking-1/communications")), "no eager communications load");
    assert.ok(!seenPaths.some((path) => path.endsWith("/history")), "no eager history load");
    assert.ok(!seenPaths.some((path) => path.includes("organizationId=org-1")), "no eager deals load");
    assert.ok(!seenPaths.some((path) => path.includes("/activity/organization/")), "a deal page never reads the company timeline");
    // Overview shows the deal's bounded activity preview with escaped
    // snippets and no private payloads or full bodies.
    const overview = document.surface.querySelector("[data-crm-record]").querySelector('[data-record-panel="overview"]').innerHTML;
    assert.match(overview, /Synthetic &lt;reply&gt; from the sponsor/);
    assert.doesNotMatch(overview, /DO NOT RENDER/);
    // The Activity tab keeps the timeline filterable; the archive disclosure
    // loads the preserved drafts/attempts lazily and read-only.
    const wired = document.surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
    const tabTarget = (name) => ({ closest: (selector) => selector === "[data-record-tab]" ? { dataset: { recordTab: name } } : null });
    await wired.dispatch("click", { target: tabTarget("deals") });
    await settle();
    assert.match(
      document.surface.querySelector("[data-crm-record]").querySelector("[data-record-header]").innerHTML,
      /data-status="agreed">\s*Agreed/,
      "selecting the deep-linked deal chips its status in the header",
    );
    await wired.dispatch("click", { target: tabTarget("activity") });
    await settle();
    const panel = document.surface.querySelector("[data-crm-record]").querySelector('[data-record-panel="activity"]');
    assert.match(panel.innerHTML, /Show/);
    const archiveHost = panel.querySelector("[data-record-archive-host]");
    const disclosure = archiveHost.querySelector("[data-record-archive]");
    disclosure.open = true;
    await archiveHost.dispatch("toggle", { target: { open: true, closest: (selector) => selector === "[data-record-archive]" ? disclosure : null } });
    await settle();
    assert.match(archiveHost.innerHTML, /Archived draft v4/);
    assert.match(archiveHost.innerHTML, /Delivery outcome_unknown/);
    assert.doesNotMatch(archiveHost.innerHTML, /Review exact draft/, "operators keep the read-only archive without exact-preview entry");
    assert.doesNotMatch(archiveHost.innerHTML, /DO NOT RENDER/);
    assert.doesNotMatch(archiveHost.innerHTML, /data-approve-message|data-cancel-attempt|data-suppress-address|data-create-review|data-draft-suggestion/);
  });

  test("keeps exact sponsor review immutable and revokes it before navigation", async () => {
    const booking = {
      id: "booking-1",
      organizationId: "org-1",
      status: "agreed",
      version: 3,
    };
    const seen = [];
    const { document, finance } = createHarness({
      route: {
        view: "sponsors",
        sponsorsTab: "pipeline",
        path: `/sponsors/deals/${booking.id}`,
        token: 1,
        params: new URLSearchParams({ dealId: booking.id }),
      },
      request: async (url, options) => {
        const path = requestPath(url);
        seen.push({ path, options });
        if (path.endsWith("/organizations"))
          return { items: [{ id: "org-1", displayName: "Safe Sponsor" }] };
        if (path.endsWith("/contacts")) return { items: [] };
        if (path.endsWith("/deals")) return { items: [booking] };
        if (path.endsWith("/leads")) return { items: [] };
        if (path.endsWith("/history")) return { items: [] };
        if (path.includes("/messages")) return { items: [] };
        if (path.endsWith("/directory/companies/org-1"))
          return { id: "org-1", displayName: "Safe Sponsor", active: true, lastTouch: null, version: 3, updatedAt: "2026-08-20T00:00:00Z" };
        if (path.includes("/activity/organization/org-1"))
          return {
            targetType: "organization",
            targetId: "org-1",
            items: [],
            total: 0,
            nextCursor: null,
            sources: {},
            relatedWork: [],
            tasksScope: "open",
            reads: {},
          };
        if (path.includes("/deals/booking-1/communications"))
          return {
            items: [
              {
                communicationId: "message-1",
                recordType: "communication-draft-version",
                version: 7,
                reviewState: "awaiting_review",
                reviewable: true,
              },
            ],
            config: { enabled: true },
            permissions: {
              role: "admin",
              canApprove: true,
            },
          };
        if (path.endsWith("/communications/message-1/presentations"))
          return {
            presentationId: "presentation-1",
            token: "one-time-token",
            previewHash: "sha256:exact-preview",
            preview: {
              from: "ops@example.test",
              replyTo: "team@example.test",
              to: "partner@example.test",
              communicationType: "materials-reminder",
              subject: "Exact subject",
              body: "Exact private body",
              publicLinks: ["https://example.test/public"],
            },
          };
        if (path.endsWith("/presentations/presentation-1/reject")) return {};
        throw new Error(`Unexpected request: ${url}`);
      },
    });
    globalThis.fetch = async () => ({
      ok: false,
      status: 404,
      async json() {
        return { error: "Finance not enabled" };
      },
    });

    await finance.renderSponsorCrmSurface();
    await settle();
    // The archived draft is reachable through the record Activity tab; the
    // exact preview itself stays immutable and read-only.
    const wired = document.surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
    const tabTarget = (name) => ({ closest: (selector) => selector === "[data-record-tab]" ? { dataset: { recordTab: name } } : null });
    await wired.dispatch("click", { target: tabTarget("deals") });
    await settle();
    await wired.dispatch("click", { target: tabTarget("activity") });
    await settle();
    const panel = document.surface.querySelector("[data-crm-record]").querySelector('[data-record-panel="activity"]');
    const archiveHost = panel.querySelector("[data-record-archive-host]");
    const disclosure = archiveHost.querySelector("[data-record-archive]");
    disclosure.open = true;
    await archiveHost.dispatch("toggle", { target: { open: true, closest: (selector) => selector === "[data-record-archive]" ? disclosure : null } });
    await settle();
    assert.match(archiveHost.innerHTML, /Review exact draft/);

    const reviewButton = { dataset: { archiveReview: "message-1", archiveVersion: "7" } };
    const target = {
      closest(selector) {
        if (selector === "[data-archive-review]") return reviewButton;
        return null;
      },
    };
    await archiveHost.dispatch("click", { target });
    await settle();

    const dialog = document.surface.querySelector(
      "[data-communication-review-dialog]",
    );
    assert.equal(dialog.open, true);
    assert.equal(
      dialog.querySelector("[data-review-subject]").textContent,
      "Exact subject",
    );
    assert.equal(
      dialog.querySelector("[data-review-body]").textContent,
      "Exact private body",
    );
    assert.match(
      dialog.querySelector("[data-review-addresses]").innerHTML,
      /partner@example\.test/,
    );
    assert.match(
      dialog.querySelector("[data-review-status]").textContent,
      /sha256:exact-preview/,
    );
    assert.doesNotMatch(dialog.innerHTML, /data-approve-message/);
    assert.match(
      dialog.querySelector("[data-review-warning]").textContent,
      /no longer sends sponsor email/,
    );

    assert.equal(await finance.canLeaveFinanceSurface("navigation"), true);
    assert.equal(dialog.open, false);
    assert.equal(
      seen.filter(({ path }) =>
        path.endsWith("/presentations/presentation-1/reject"),
      ).length,
      1,
    );
    assert.equal(
      seen.some(({ path }) => path.endsWith("/approve")),
      false,
    );
  });

  test("renders Pipeline, Company, and Leads and Convert hits the leads API", async () => {
    let lead = {
      id: "lead-convert",
      version: 1,
      status: "new",
      sponsor: { name: "Queue Vendor", url: "https://queue.example.invalid" },
      newsletter: { name: "Digest" },
    };
    const { document, finance, requests } = createHarness({
      pipelineRows: [{ id: "deal-1", organizationId: "org-1", organizationName: "Talking Co", stage: "open" }],
      request: async (url, options = {}) => {
        const path = requestPath(url);
        if (path.endsWith("/organizations"))
          return {
            items: [
              {
                id: "org-1",
                displayName: "Talking Co",
                relationship: "talking",
              },
            ],
          };
        if (path.endsWith("/contacts")) return { items: [] };
        if (path.endsWith("/deals"))
          return {
            items: [
              {
                id: "deal-1",
                organizationId: "org-1",
                status: "open",
                money: "none",
              },
            ],
          };
        if (path === "/api/sponsor-crm/views") {
          const entity = new URL(url, "http://dataops.test").searchParams.get("entity");
          return {
            items: [
              { id: `builtin:${entity}:active`, entity, name: "Active", builtin: true,
                filters: { active: "true" }, resolvedFilters: { active: "true" }, sort: { field: "name", direction: "asc" } },
            ],
            total: 1,
          };
        }
        if (path === "/api/sponsor-crm/directory/companies")
          return {
            items: [
              {
                id: "org-1",
                displayName: "Talking Co",
                domain: "talking.example",
                relationship: "talking",
                active: true,
                primaryPerson: null,
                lastTouch: null,
                openDealCount: 1,
                version: 1,
                updatedAt: "2026-10-17T00:00:00Z",
              },
            ],
            total: 1,
            nextCursor: null,
          };
        if (path === "/api/sponsor-crm/directory/people") return { items: [], total: 0, nextCursor: null };
        if (path === "/api/sponsor-crm/leads") return { items: [lead] };
        if (path === "/api/sponsor-crm/leads/lead-convert" && options.method === "PATCH") {
          lead = { ...lead, status: "converted", version: 2 };
          return lead;
        }
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    await finance.renderSponsorCrmSurface();
    // Sponsor work lives in the Tasks queue; Sponsors has no Queue of its own.
    assert.doesNotMatch(document.surface.innerHTML, /data-crm-queue|data-crm-view="queue"/);
    assert.match(document.surface.innerHTML, /data-crm-bookings/);
    const pipeline = document.surface.querySelector("[data-crm-bookings]");
    const companiesRoot = document.surface.querySelector('[data-dir-root="companies"]');
    const companies = companiesRoot.querySelector("[data-dir-rows]");
    const peopleRoot = document.surface.querySelector('[data-dir-root="people"]');
    const people = peopleRoot.querySelector("[data-dir-rows]");
    const leads = document.surface.querySelector("[data-crm-leads]");
    assert.match(pipeline.innerHTML, /Talking Co/);
    assert.match(pipeline.innerHTML, /Opportunities & history/);
    assert.equal(companies.innerHTML, "", "directory stays unloaded until opened");
    assert.equal(leads.innerHTML, "", "leads stay unloaded until opened");
    await openSponsorTab(document, "companies");
    assert.match(companies.innerHTML, /Talking Co/);
    assert.match(companies.innerHTML, /talking\.example/);
    assert.match(companies.innerHTML, /1 open deal/);
    await openSponsorTab(document, "people");
    assert.match(people.innerHTML, /No people yet/);
    await openSponsorTab(document, "leads");
    assert.match(leads.innerHTML, /Queue Vendor/);

    await document.surface.querySelector("[data-crm-nav]").dispatch("click", {
      preventDefault() {},
      target: {
        closest: (selector) =>
          selector === "[data-crm-nav-tab]"
            ? { dataset: { crmNavTab: "pipeline" } }
            : null,
      },
    });
    assert.equal(
      document.surface.querySelector("[data-crm-list-heading]").textContent,
      "Pipeline",
    );

    await leads.dispatch("click", {
      target: {
        closest: (candidate) =>
          candidate === "[data-lead-status]"
            ? { dataset: { leadId: "lead-convert", leadStatus: "converted" } }
            : null,
      },
    });
    await settle();
    const patch = requests.find(
      (entry) => requestPath(entry.url) === "/api/sponsor-crm/leads/lead-convert",
    );
    assert.ok(patch);
    assert.equal(patch.options.method, "PATCH");
    assert.deepEqual(JSON.parse(patch.options.body), {
      version: 1,
      status: "converted",
    });
    assert.match(leads.innerHTML, /Converted/);
    assert.doesNotMatch(leads.innerHTML, /data-lead-status|data-lead-id|crm-lead-actions/);
    for (const status of ["converted", "triaged", "ignored"]) {
      await leads.dispatch("click", {
        target: {
          closest: (selector) => selector === "[data-lead-status]"
            ? { dataset: { leadId: "lead-convert", leadStatus: status } }
            : null,
        },
      });
    }
    await settle();
    assert.equal(requests.filter(({ url, options }) =>
      requestPath(url) === "/api/sponsor-crm/leads/lead-convert" && options.method === "PATCH",
    ).length, 1, "stale converted-lead controls cannot issue another transition");
  });
});


test("currency display uses separators and two decimals without throwing on unknown values", () => {
  assert.equal(formatAmount("4800.0000"), "€4,800.00");
  assert.equal(formatAmount(-4800), "-€4,800.00");
  assert.equal(formatAmount("1234.5678", "usd"), "$1,234.57");
  assert.equal(formatAmount(12, "GBP"), "£12.00");
  assert.equal(formatAmount("pending", "EUR"), "pending EUR");
  assert.equal(formatAmount("12.3456", "EURO"), "12.3456 EURO");
  assert.equal(formatAmount(Infinity), "Infinity EUR");
  assert.equal(formatAmount(null), "–");
  assert.equal(formatAmount(""), "–");
});

test("full ledger export preserves decimal precision and quotes cells", () => {
  const entries = [
    { transactionDate: "2024-12-01", counterparty: 'Vendor, "quoted"', description: "First\nsecond", amount: "12.3456", currency: "USD", entryType: "expense", vatAmount: "0" },
    { transactionDate: "2024-12-02", counterparty: "Converted", amount: "5.1234", currency: "GBP", amountEur: "0", entryType: "expense" },
    { transactionDate: "2024-12-03", counterparty: "Tax", amount: "4", currency: "EUR", category: "Taxes", entryType: "expense" },
  ];
  const csv = formatFullCsv(entries);
  assert.match(csv, /"Vendor, ""quoted""","First\nsecond","12\.3456","USD"/);
  assert.match(csv, /"Converted","","5\.1234","GBP","0"/);
  assert.match(csv, /"Tax"/);
});

test("clipboard fallback reports failure when no copy command is available", async () => {
  globalThis.document = new FakeDocument();
  assert.equal(await copyToClipboard("report"), false);
});


test("full ledger CSV escapes spreadsheet formulas while retaining raw values", () => {
  const entries = [{ transactionDate: "2024-12-01", counterparty: "=1+1", description: " @SUM(A1)", amount: "12.3400", currency: "EUR", entryType: "expense", vatAmount: "1.2500", vatCurrency: "USD", category: "+formula", statementRef: "-formula" }];
  const csv = formatFullCsv(entries);
  assert.match(csv, /"'=1\+1","' @SUM\(A1\)","12\.3400"/);
  assert.match(csv, /"1\.2500","USD","'\+formula"/);
  assert.match(csv, /"expense","'-formula"/);
});

test("sponsor finance panel leads with the derived next step, the blocker, payments and evidence", async () => {
  createHarness();
  const surface = new FakeElement("section");
  const panel = surface.querySelector('[data-booking-panel="finance"]');
  const sponsorFinance = createSponsorFinance({
    surface,
    escapeHtml,
    humanizeOptionLabel,
    message: new FakeElement("p"),
    request: async () => ({}),
    workApiUrl: (path) => path,
  });
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      enabled: true,
      classified: true,
      dealId: "deal-1",
      role: "admin",
      finance: {
        version: 4,
        invoiceRequirement: "required",
        amountDue: "2500.00",
        currency: "EUR",
        taxMode: "included",
        issuedOn: "2026-09-01",
        sentOn: "2026-09-02",
        dueOn: "2026-09-30",
        waitingOn: { party: "sponsor", reason: "purchase-order", since: "2026-09-05", note: "AP queue" },
        evidence: [
          { kind: "email", ref: "https://mail.example.invalid/thread/1", label: "Invoice thread" },
          { kind: "ledger", ref: "row-42" },
        ],
      },
      invoiceState: "issued",
      paymentState: "partially-paid",
      timingState: "overdue",
      outstanding: "1500.00",
      payments: [
        { id: "a".repeat(32), effectiveDate: "2026-09-20", amount: "1000.00", currency: "EUR", source: "recorded", method: "sponsor-confirmation" },
      ],
      followUp: { code: "payment-follow-up", party: "us", since: "2026-09-30", daysOverdue: 14 },
      reconciliationStatus: "coherent",
      paymentLinkCount: 0,
      paymentLinkLimit: 10,
    }),
  });
  await sponsorFinance.loadFinance({ id: "deal-1", version: 3 });
  const markup = panel.innerHTML;
  assert.ok(markup.indexOf("Follow up on the payment") < markup.indexOf("Waiting on the sponsor for a purchase order"));
  assert.match(markup, /data-finance-next-step="payment-follow-up"/);
  assert.match(markup, /Overdue 14 days, due/);
  assert.match(markup, /AP queue/);
  assert.match(markup, /data-finance-waiting-clear/);
  assert.match(markup, /Invoice without number/);
  assert.match(markup, /data-finance-issue[^>]*>\s*Correct invoice/);
  assert.match(markup, /data-finance-record-payment/);
  assert.match(markup, /Sponsor confirmation/);
  assert.match(markup, new RegExp(`data-finance-delete-payment="${"a".repeat(32)}"`));
  assert.match(markup, /href="https:\/\/mail\.example\.invalid\/thread\/1"[^>]*>Invoice thread/);
  assert.match(markup, /Bookkeeping row/);
  assert.match(markup, /data-finance-evidence-remove="1"/);
});

test("follow-up summaries name the fix and who acts", () => {
  assert.equal(followUpSummary({ code: "send-invoice", party: "us", since: "2026-10-01" }).title, "Verify or send the invoice");
  assert.equal(followUpSummary({ code: "unblock", party: "us", reason: "payment-link" }).title, "Send the sponsor a payment link");
  assert.equal(followUpSummary({ code: "await-sponsor", party: "sponsor", reason: "billing-details" }).tone, "info");
  assert.equal(followUpSummary({ code: "reconcile", party: "us" }).tone, "danger");
  assert.equal(followUpSummary({ code: "none", party: "none" }).title, "Nothing to follow up on");
});

test("Money lists what to follow up on first with each fix, then outstanding and expected cash without tiles", async () => {
  const { moneyMarkup, forecastBucketLabel } = await import("../src/surfaces/finance/sponsor-money.js");
  const markup = moneyMarkup(
    {
      asOf: "2026-10-14",
      rows: [],
      followUps: [
        {
          dealId: "deal-1",
          organizationName: "Sponsor A",
          dealTitle: "Q4 newsletter",
          currency: "EUR",
          amountDue: "2500.00",
          outstanding: "2500.00",
          followUp: { code: "payment-follow-up", party: "us", since: "2026-09-30", daysOverdue: 14 },
        },
        { dealId: "deal-2", organizationName: "Sponsor B", followUp: { code: "classify", party: "us" } },
      ],
      totals: [
        { currency: "EUR", outstanding: "2500.00", overdue: "2500.00", notInvoiced: "800.00", paidThisYear: "0.00" },
        { currency: "USD", outstanding: "0.00", overdue: "0.00", notInvoiced: "0.00", paidThisYear: "100.00" },
      ],
      forecast: [
        { bucket: "overdue", currency: "EUR", amount: "2500.00", dealIds: ["deal-1"] },
        { bucket: "2026-11", currency: "EUR", amount: "800.00", dealIds: ["deal-3", "deal-4"] },
      ],
    },
    escapeHtml,
  );
  assert.ok(markup.indexOf("What to follow up on") < markup.indexOf("Outstanding"));
  assert.ok(markup.indexOf("Outstanding") < markup.indexOf("Expected cash"));
  assert.match(markup, /Follow up on the payment/);
  assert.match(markup, /Sponsor A · Q4 newsletter/);
  assert.match(markup, /data-money-open-deal="deal-2"/);
  assert.match(markup, /1 agreed deal has no money recorded/);
  assert.match(markup, /Record what to invoice/);
  assert.match(markup, /data-money-currency="EUR"/);
  assert.doesNotMatch(markup, /data-money-currency="USD"/);
  assert.match(markup, /2 deals/);
  assert.doesNotMatch(markup, /dk-stat/);
  assert.equal(forecastBucketLabel("2026-11"), "November 2026");
  assert.equal(forecastBucketLabel("not-invoiced"), "Not invoiced yet");
});

test("a bookkeeping row replaces the payment recorded before it: same amount, within 14 days", () => {
  const payments = [
    { id: "ledger-1", source: "ledger", amount: "5950.00", effectiveDate: "2026-09-04" },
    { id: "recorded-1", source: "recorded", amount: "5950", effectiveDate: "2026-09-04" },
  ];
  assert.equal(replaceablePayment(payments, { amount: "5950.00", effectiveDate: "2026-09-07" })?.id, "recorded-1");
  assert.equal(replaceablePayment(payments, { amount: "5900.00", effectiveDate: "2026-09-04" }), undefined);
  assert.equal(replaceablePayment(payments, { amount: "5950.00", effectiveDate: "2026-10-04" }), undefined);
});

const paymentFollowUpProjection = (paymentFollowUp) => ({
  enabled: true,
  classified: true,
  dealId: "deal-1",
  role: "admin",
  finance: {
    version: 4,
    invoiceRequirement: "required",
    amountDue: "1000.00",
    currency: "EUR",
    taxMode: "included",
    issuedOn: "2026-09-01",
    dueOn: "2026-09-30",
  },
  invoiceState: "issued",
  paymentState: "unpaid",
  timingState: "overdue",
  outstanding: "1000.00",
  payments: [],
  followUp: { code: "payment-follow-up", party: "us", since: "2026-09-30", daysOverdue: 14 },
  reconciliationStatus: "coherent",
  paymentLinkCount: 0,
  paymentLinkLimit: 10,
  ...(paymentFollowUp ? { paymentFollowUp } : {}),
});

test("an overdue invoice without a payment follow-up offers creating the follow-up Task in the main pool", async () => {
  createHarness();
  const surface = new FakeElement("section");
  const panel = surface.querySelector('[data-booking-panel="finance"]');
  const sponsorFinance = createSponsorFinance({
    surface,
    escapeHtml,
    humanizeOptionLabel,
    message: new FakeElement("p"),
    request: async () => ({}),
    workApiUrl: (path) => path,
  });
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => paymentFollowUpProjection(null),
  });
  await sponsorFinance.loadFinance({ id: "deal-1", version: 3 });
  const markup = panel.innerHTML;
  assert.match(markup, /Payment follow-up/);
  assert.match(markup, /data-finance-payment-follow-up-create>Add next finance action to Tasks</);
  assert.match(markup, /regular task pool/);
  assert.doesNotMatch(markup, /chase/i);

  // Clicking creates the payment follow-up through the finance endpoint and repaints.
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push({ url: String(url), method: options?.method, body: options?.body && JSON.parse(options.body) });
    return { ok: true, status: 200, json: async () => paymentFollowUpProjection(null) };
  };
  const createButton = surface
    .querySelector("[data-finance-panel]")
    .querySelector("[data-finance-payment-follow-up-create]");
  await createButton.dispatch("click", {});
  const followUpCall = requests.find((request) => request.url.endsWith("/finance/follow-up"));
  assert.ok(followUpCall, "creates through the finance follow-up endpoint");
  assert.equal(followUpCall.method, "POST");
  assert.deepEqual(followUpCall.body, { dealVersion: 3, expectedVersion: 4 });
});

test("open payment follow-up work is listed with its next follow-up and opens its Task over the deal", async () => {
  createHarness();
  const surface = new FakeElement("section");
  const panel = surface.querySelector('[data-booking-panel="finance"]');
  const openedTasks = [];
  const sponsorFinance = createSponsorFinance({
    surface,
    escapeHtml,
    humanizeOptionLabel,
    message: new FakeElement("p"),
    openTaskPanel: (taskId) => openedTasks.push(taskId),
    request: async () => ({}),
    workApiUrl: (path) => path,
  });
  // The open buttons bind through querySelectorAll, so seed the one the
  // dispatch will use before the panel renders and binds.
  const openButton = new FakeElement("button");
  openButton.dataset.financePaymentFollowUpOpen = "task-follow-up-1";
  surface
    .querySelector("[data-finance-panel]")
    .setQueryAll("[data-finance-payment-follow-up-open]", [openButton]);
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () =>
      paymentFollowUpProjection({
        tasks: [
          {
            id: "task-follow-up-1",
            description: "Follow up on the payment from Synthetic Sponsor. 1000 EUR outstanding.",
            date: "2026-10-16",
            status: "waiting",
            followUpAt: "2026-10-23",
            assigneeId: "operator-1",
          },
        ],
      }),
  });
  await sponsorFinance.loadFinance({ id: "deal-1", version: 3 });
  const markup = panel.innerHTML;
  assert.match(markup, /Follow up on the payment from Synthetic Sponsor/);
  assert.match(markup, /Next follow-up/);
  assert.match(markup, /data-finance-payment-follow-up-open="task-follow-up-1"/);
  assert.doesNotMatch(markup, /data-finance-payment-follow-up-create/);

  await openButton.dispatch("click", {});
  assert.deepEqual(openedTasks, ["task-follow-up-1"]);
});


test("existing sponsor work must be reviewed before adding a separate payment follow-up", async () => {
  createHarness();
  const surface = new FakeElement("section");
  const message = new FakeElement("p");
  const finance = createSponsorFinance({ surface, escapeHtml, humanizeOptionLabel, message,
    request: async () => ({}), workApiUrl: (path) => path });
  const projection = paymentFollowUpProjection({ tasks: [], existingTasks: [
    { id: "existing-1", version: 3, description: "Existing payment follow-up", date: "2026-10-16", status: "todo" },
  ] });
  const posts = [];
  globalThis.fetch = async (url, options) => {
    if (options?.method === "POST") posts.push(JSON.parse(options.body));
    return { ok: true, status: 200, json: async () => projection };
  };
  await finance.loadFinance({ id: "deal-1", version: 3 });
  assert.match(surface.querySelector('[data-booking-panel="finance"]').innerHTML, /Existing payment follow-up/);
  const panel = surface.querySelector("[data-finance-panel]");
  await panel.querySelector("[data-finance-payment-follow-up-create]").dispatch("click", {});
  assert.equal(posts.length, 0, "unreviewed duplicate creation is refused before a write");
  panel.querySelector("[data-finance-payment-follow-up-reviewed]").checked = true;
  await panel.querySelector("[data-finance-payment-follow-up-create]").dispatch("click", {});
  assert.deepEqual(posts[0], { dealVersion: 3, expectedVersion: 4,
    reviewedOpenTasks: [{ id: "existing-1", version: 3 }] });
});

describe("CRM directory controllers", () => {
  const directoryOrgs = [
    { id: "org-acme", displayName: "Acme Cloud", domain: "acme.example", relationship: "talking",
      active: true, primaryPerson: null, lastTouch: "2026-10-12T10:00:00Z", openDealCount: 1, version: 1, updatedAt: "2026-10-12T00:00:00Z" },
    { id: "org-north", displayName: "Northwind Data", domain: "northwind.example", relationship: "prospect",
      active: true, primaryPerson: null, lastTouch: "2026-09-01T10:00:00Z", openDealCount: 0, version: 1, updatedAt: "2026-09-01T00:00:00Z" },
  ];
  const directoryViews = [
    { id: "builtin:companies:active", entity: "companies", name: "Active", builtin: true,
      filters: { active: "true" }, resolvedFilters: { active: "true" }, sort: { field: "name", direction: "asc" } },
    { id: "builtin:companies:stale", entity: "companies", name: "No recent contact", builtin: true,
      filters: { active: "true", lastTouchBefore: { daysAgo: 30 } },
      resolvedFilters: { active: "true", lastTouchBefore: "2026-09-17" }, sort: { field: "lastTouch", direction: "desc" } },
    { id: "view-acme", entity: "companies", name: "Acme only",
      filters: { search: "acme" }, resolvedFilters: { active: "true", search: "acme" }, sort: { field: "name", direction: "asc" } },
  ];
  function directoryRequest(url, options = {}) {
    const path = requestPath(url);
    const query = new URL(url, "http://dataops.test").searchParams;
    if (path === "/api/sponsor-crm/views") return { items: directoryViews, total: directoryViews.length };
    if (path === "/api/sponsor-crm/directory/companies") {
      let items = [...directoryOrgs];
      const search = query.get("search");
      if (search) items = items.filter((item) => item.displayName.toLowerCase().includes(search.toLowerCase()));
      const field = query.get("sort") || "name";
      const dir = query.get("direction") || (field === "lastTouch" ? "desc" : "asc");
      items.sort((left, right) => {
        const base = field === "lastTouch"
          ? String(left.lastTouch || "").localeCompare(String(right.lastTouch || ""))
          : left.displayName.localeCompare(right.displayName);
        return dir === "desc" ? -base : base;
      });
      return { items, total: items.length, nextCursor: null };
    }
    throw new Error(`Unexpected request: ${url}`);
  }
  const dirRoute = (tab, params) => ({
    view: "sponsors",
    sponsorsTab: tab,
    path: `/sponsors/${tab}`,
    token: 1,
    params: new URLSearchParams(params),
  });
  const dirRows = (document) =>
    document.surface.querySelector('[data-dir-root="companies"]').querySelector("[data-dir-rows]");

  test("reverse-direction URL executes with direction and survives reload", async () => {
    const { document, finance, requests, navigations } = createHarness({
      route: dirRoute("companies", { sort: "lastTouch", dir: "asc" }),
      request: directoryRequest,
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const calls = requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies");
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url, "http://dataops.test").searchParams.get("direction"), "asc");
    assert.match(dirRows(document).innerHTML, /Northwind Data.*Acme Cloud/s, "lastTouch asc orders oldest first");
    const canonical = navigations.find((entry) => entry.path === "/sponsors/companies");
    assert.ok(canonical, "list write canonically replaces the URL");
    assert.equal(canonical.params.sort, "lastTouch");
    assert.equal(canonical.params.dir, "asc");
    const reloaded = createHarness({
      route: dirRoute("companies", canonical.params),
      request: directoryRequest,
    });
    await reloaded.finance.renderSponsorCrmSurface();
    await settle();
    const reloadCalls = reloaded.requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies");
    assert.equal(reloadCalls.length, 1);
    assert.equal(new URL(reloadCalls[0].url, "http://dataops.test").searchParams.get("direction"), "asc");
    assert.match(dirRows(reloaded.document).innerHTML, /Northwind Data.*Acme Cloud/s, "reload replays the reverse direction");
  });

  test("invalid sort URL surfaces an honest error and issues no silent default load", async () => {
    const { document, finance, requests } = createHarness({
      route: dirRoute("companies", { sort: "bogus" }),
      request: directoryRequest,
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    assert.match(dirRows(document).innerHTML, /Could not load this directory/);
    assert.equal(
      requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies").length,
      0,
      "no default query fires behind an invalid URL",
    );
  });

  test("deferred search issues only the settled query", async () => {
    const { document, finance, requests } = createHarness({
      route: dirRoute("companies", {}),
      request: directoryRequest,
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const root = document.surface.querySelector('[data-dir-root="companies"]');
    const search = root.querySelector("[data-dir-search]");
    search.value = "acme";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 50));
    search.value = "globex";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    const searches = requests
      .filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies")
      .map((entry) => new URL(entry.url, "http://dataops.test").searchParams.get("search"));
    assert.ok(!searches.includes("acme"), `stale search fired: ${searches.join(",")}`);
    assert.equal(searches.at(-1), "globex");
  });

  test("pipeline invalid enums surface honestly and load defaults", async () => {
    const { document, finance, requests } = createHarness({
      route: dirRoute("pipeline", { view: "bogus", sort: "nope" }),
      request: directoryRequest,
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    assert.match(
      document.surface.querySelector("[data-crm-message]").textContent,
      /Ignored invalid pipeline URL/,
      "invented enums are reported, not silently replaced",
    );
    const pipelineCalls = requests
      .filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/pipeline")
      .map((entry) => new URL(entry.url, "http://dataops.test").search);
    assert.ok(pipelineCalls.length >= 1, "pipeline loads");
    assert.ok(!pipelineCalls.join("").includes("bogus"), "invented enum never reaches the API");
    assert.ok(!pipelineCalls.join("").includes("nope"), "invented sort never reaches the API");
  });

  test("selecting a saved view then clearing its search deletes the filter and unpins the view", async () => {
    const { document, finance, requests, navigations } = createHarness({
      route: dirRoute("companies", {}),
      request: directoryRequest,
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const root = document.surface.querySelector('[data-dir-root="companies"]');
    const viewsBar = root.querySelector("[data-dir-views]");
    await viewsBar.dispatch("change", {
      target: { closest: (selector) => selector === "[data-views-select]" ? { value: "view-acme" } : null },
    });
    await settle();
    let queries = requests
      .filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies")
      .map((entry) => new URL(entry.url, "http://dataops.test").search);
    assert.ok(queries.at(-1).includes("search=acme"), `saved view search applies: ${queries.at(-1)}`);
    assert.match(dirRows(document).innerHTML, /Acme Cloud/, "saved view filters rows");
    assert.doesNotMatch(dirRows(document).innerHTML, /Northwind Data/);
    const search = root.querySelector("[data-dir-search]");
    search.value = "";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    queries = requests
      .filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies")
      .map((entry) => new URL(entry.url, "http://dataops.test").search);
    assert.ok(!queries.at(-1).includes("search="), `cleared search disappears from query: ${queries.at(-1)}`);
    const canonical = navigations.filter((entry) => entry.path === "/sponsors/companies").at(-1);
    assert.ok(canonical && !("search" in canonical.params) && !("view" in canonical.params),
      `cleared filter unpins the view and stays out of the URL: ${JSON.stringify(canonical?.params)}`);
    assert.match(dirRows(document).innerHTML, /Acme Cloud/, "all rows return after clearing");
  });

  test("in-flight error after a newer success never paints over it", async () => {
    const gates = {};
    const { document, finance, requests } = createHarness({
      route: dirRoute("companies", {}),
      request: (url, options = {}) => {
        const path = requestPath(url);
        const query = new URL(url, "http://dataops.test").searchParams;
        if (path === "/api/sponsor-crm/directory/companies" && query.get("search") === "acme") {
          return new Promise((_, reject) => { gates.acme = () => reject(Object.assign(new Error("slow acme failed"), { status: 500 })); });
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const root = document.surface.querySelector('[data-dir-root="companies"]');
    const search = root.querySelector("[data-dir-search]");
    search.value = "acme";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    search.value = "";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.match(dirRows(document).innerHTML, /Acme Cloud/, "settled rows render");
    gates.acme();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match(
      dirRows(document).innerHTML,
      /Acme Cloud/,
      "late rejection never replaces newer rows with an error",
    );
    assert.doesNotMatch(dirRows(document).innerHTML, /Could not load this directory/);
  });

  test("URL page size executes in the API query and survives reload", async () => {
    const { document, finance, requests, navigations } = createHarness({
      route: dirRoute("companies", { limit: "2" }),
      request: directoryRequest,
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const calls = requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies");
    assert.equal(calls.length, 1);
    assert.equal(new URL(calls[0].url, "http://dataops.test").searchParams.get("limit"), "2");
    const canonical = navigations.find((entry) => entry.path === "/sponsors/companies");
    assert.ok(canonical, "list write canonically replaces the URL");
    assert.equal(canonical.params.limit, "2", "non-default page size stays in the URL");
    const reloaded = createHarness({
      route: dirRoute("companies", canonical.params),
      request: directoryRequest,
    });
    await reloaded.finance.renderSponsorCrmSurface();
    await settle();
    const reloadCalls = reloaded.requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies");
    assert.equal(reloadCalls.length, 1);
    assert.equal(new URL(reloadCalls[0].url, "http://dataops.test").searchParams.get("limit"), "2");
  });

  test("initial missing saved view stays honest and issues no silent default load", async () => {    const { document, finance, requests } = createHarness({
      route: dirRoute("companies", { view: "missing-view" }),
      request: directoryRequest,
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    assert.match(
      dirRows(document).innerHTML,
      /not available|Could not load this directory/,
      "missing view renders an honest resolver error",
    );
    assert.equal(
      requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies").length,
      0,
      "no default query fires behind an unresolved view",
    );
  });

  test("in-flight list response never paints over an opened record", async () => {
    const gates = {};
    const { document, finance, requests } = createHarness({
      route: dirRoute("companies", {}),
      request: (url, options = {}) => {
        const path = requestPath(url);
        const query = new URL(url, "http://dataops.test").searchParams;
        if (path === "/api/sponsor-crm/directory/companies" && query.get("search") === "north") {
          return new Promise((resolve) => { gates.north = () => resolve({ items: [directoryOrgs[1]], total: 1, nextCursor: null }); });
        }
        if (path === "/api/sponsor-crm/directory/companies/org-acme") {
          return { id: "org-acme", displayName: "Acme Cloud", domain: "acme.example", active: true, version: 1, updatedAt: "2026-10-12T00:00:00Z" };
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const root = document.surface.querySelector('[data-dir-root="companies"]');
    const search = root.querySelector("[data-dir-search]");
    search.value = "north";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 300));
    await document.surface.dispatch("click", {
      target: {
        closest: (selector) => {
          if (selector === "[data-open-company]") return { dataset: { openCompany: "org-acme" } };
          return null;
        },
      },
    });
    await settle();
    gates.north();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.match(
      dirRows(document).innerHTML,
      /Acme Cloud/,
      "pre-search rows survive the late list response after the record open",
    );
    assert.doesNotMatch(
      dirRows(document).innerHTML,
      /Could not load this directory/,
      "late response never paints rows or errors over the record",
    );
  });

  test("deal save settling after a newer record open never refreshes or reopens", async () => {
    const gates = {};
    const pipelineDeals = [
      { id: "deal-a", organizationId: "org-1", status: "open", productKind: "one-off" },
      { id: "deal-b", organizationId: "org-1", status: "agreed", productKind: "package" },
    ];
    const { document, finance, requests } = createHarness({
      route: dirRoute("pipeline", {}),
      pipelineRows: pipelineDeals,
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/directory/companies/org-1") {
          return { id: "org-1", displayName: "Acme Cloud", domain: "acme.example", active: true, version: 2, updatedAt: "2026-10-12T00:00:00Z" };
        }
        if (path === "/api/sponsor-crm/deals" && options.method === "POST") {
          return new Promise((resolve) => { gates.save = () => resolve({ id: "deal-a", organizationId: "org-1", status: "agreed", productKind: "one-off", version: 4 }); });
        }
        if (path === "/api/sponsor-crm/deals") return { items: pipelineDeals, total: pipelineDeals.length };
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    // The list loads only; opening a deal reads its own Pipeline row for the
    // page header (view=all, dealId, limit=1), which is not a refresh.
    const pipelineCalls = () => requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/pipeline"
      && !entry.url.includes("dealId=")).length;
    assert.equal(pipelineCalls(), 1, "pipeline loads once before the save");
    const form = document.surface.querySelector("[data-deal-dialog]").querySelector("form");
    form.formEntries = [
      ["organizationId", "org-1"], ["status", "agreed"], ["productKind", "one-off"], ["version", "3"],
    ];
    await document.surface.querySelector("[data-deal-save]").dispatch("click", {});
    await settle();
    assert.equal(
      requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/deals" && entry.options.method === "POST").length,
      1,
      "deal POST fires",
    );
    await document.surface.querySelector("[data-crm-bookings]").dispatch("click", {
      target: {
        closest: (selector) => selector === "[data-open-deal]" ? { dataset: { openDeal: "deal-b" } } : null,
      },
    });
    await settle();
    const dealDetailCalls = () => requests.filter((entry) => requestPath(entry.url).startsWith("/api/sponsor-crm/deals/")).length;
    const detailCallsBeforeSettle = dealDetailCalls();
    assert.ok(detailCallsBeforeSettle >= 1, "record B open fetches its deal");
    gates.save();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pipelineCalls(), 1, "late save never refreshes the pipeline over record B");
    assert.equal(
      dealDetailCalls(),
      detailCallsBeforeSettle,
      "late save never reopens a deal detail",
    );
  });

  test("deal save settling after navigation to Tasks never refreshes or reopens", async () => {
    const gates = {};
    const pipelineDeals = [
      { id: "deal-a", organizationId: "org-1", status: "open", productKind: "one-off" },
    ];
    const route = dirRoute("pipeline", {});
    const { document, finance, requests } = createHarness({
      route,
      pipelineRows: pipelineDeals,
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/deals" && options.method === "POST") {
          return new Promise((resolve) => { gates.save = () => resolve({ id: "deal-a", organizationId: "org-1", status: "agreed", productKind: "one-off", version: 4 }); });
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const pipelineCalls = () => requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/pipeline").length;
    assert.equal(pipelineCalls(), 1);
    const form = document.surface.querySelector("[data-deal-dialog]").querySelector("form");
    form.formEntries = [
      ["organizationId", "org-1"], ["status", "agreed"], ["productKind", "one-off"], ["version", "3"],
    ];
    await document.surface.querySelector("[data-deal-save]").dispatch("click", {});
    await settle();
    route.view = "tasks";
    route.path = "/tasks";
    gates.save();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pipelineCalls(), 1, "late save never refreshes after leaving for Tasks");
    assert.equal(
      requests.filter((entry) => requestPath(entry.url).startsWith("/api/sponsor-crm/deals/")).length,
      0,
      "late save never reopens a deal detail after leaving for Tasks",
    );
  });

    test("deal save settling after a tab click never refreshes or reopens", async () => {
    const gates = {};
    const pipelineDeals = [
      { id: "deal-a", organizationId: "org-1", status: "open", productKind: "one-off" },
    ];
    const { document, finance, requests } = createHarness({
      route: dirRoute("pipeline", {}),
      pipelineRows: pipelineDeals,
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/views") return { items: [], total: 0 };
        if (path === "/api/sponsor-crm/deals" && options.method === "POST") {
          return new Promise((resolve) => { gates.save = () => resolve({ id: "deal-a", organizationId: "org-1", status: "agreed", productKind: "one-off", version: 4 }); });
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const pipelineCalls = () => requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/pipeline").length;
    const directoryCalls = () => requests.filter((entry) => requestPath(entry.url).startsWith("/api/sponsor-crm/directory/")).length;
    assert.equal(pipelineCalls(), 1);
    const form = document.surface.querySelector("[data-deal-dialog]").querySelector("form");
    form.formEntries = [
      ["organizationId", "org-1"], ["status", "agreed"], ["productKind", "one-off"], ["version", "3"],
    ];
    await document.surface.querySelector("[data-deal-save]").dispatch("click", {});
    await settle();
    await openSponsorTab(document, "companies");
    await settle();
    const companiesAfterNav = dirRows(document).innerHTML;
    assert.match(companiesAfterNav, /Acme Cloud/, "tab click loads the companies list");
    gates.save();
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(pipelineCalls(), 1, "late save never refreshes the pipeline over the new tab");
    assert.equal(directoryCalls(), 1, "late save issues no list reload after the tab click");
    assert.equal(
      dirRows(document).innerHTML,
      companiesAfterNav,
      "late save never repaints rows over the new tab",
    );
  });

  test("person-record contact reassociation refreshes only that person, never the new company", async () => {
    const gates = {};
    const person = { id: "p1", organizationId: "org-1", name: "Ada", emails: ["ada@acme.example"], role: "CTO", version: 5 };
    const { document, finance, requests } = createHarness({
      route: dirRoute("people", {}),
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/views") {
          return { items: [{ id: "builtin:people:active", entity: "people", name: "Active", builtin: true,
            filters: { active: "true" }, resolvedFilters: { active: "true" }, sort: { field: "name", direction: "asc" } }], total: 1 };
        }
        if (path === "/api/sponsor-crm/directory/people") {
          return { items: [{ ...person, companyName: "Acme Cloud", lastTouch: null }], total: 1, nextCursor: null };
        }
        if (path === "/api/sponsor-crm/contacts/p1" && (!options.method || options.method === "GET")) return { ...person };
        if (path === "/api/sponsor-crm/directory/companies/org-1") {
          return { id: "org-1", displayName: "Acme Cloud", domain: "acme.example", active: true, version: 1, updatedAt: "2026-10-12T00:00:00Z" };
        }
        if (path === "/api/sponsor-crm/contacts/p1" && options.method === "PUT") {
          return new Promise((resolve) => { gates.save = () => resolve({ ...person, organizationId: "org-new", version: 6 }); });
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    await document.surface.dispatch("click", {
      target: {
        closest: (selector) => selector === "[data-open-person]" ? { dataset: { openPerson: "p1" } } : null,
      },
    });
    await settle();
    const personGets = () => requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/contacts/p1" && (!entry.options?.method || entry.options.method === "GET")).length;
    const peopleLists = () => requests.filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/people").length;
    assert.equal(personGets(), 1, "person record opens");
    const contactForm = document.surface.querySelector("[data-contact-dialog]").querySelector("form");
    contactForm.formEntries = [
      ["organizationId", "org-new"], ["contactId", "p1"], ["version", "5"],
      ["name", "Ada"], ["email", "ada@acme.example"], ["role", "CTO"],
    ];
    // The save handler awaits the deferred PUT: fire the click without
    // awaiting, settle until the gate is hit, release, then await submission.
    const submission = document.surface.querySelector("[data-contact-save]").dispatch("click", {});
    await settle();
    assert.equal(typeof gates.save, "function", "contact PUT fires");
    const peopleBefore = peopleLists();
    gates.save();
    await submission;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(personGets(), 2, "record save refreshes only the originating person");
    assert.equal(
      peopleLists(),
      peopleBefore,
      "record save never prefetches the hidden People directory",
    );
    assert.ok(
      !requests.some((entry) => requestPath(entry.url) === "/api/sponsor-crm/directory/companies/org-new"),
      "reassociation does not jump to the newly saved company",
    );
  });

  test("company-scoped pipeline view keeps organization scope in the URL and reloads it", async () => {
    const scopedRequest = (url, options = {}) => {
      if (requestPath(url) === "/api/sponsor-crm/views") return { items: [], total: 0 };
      return directoryRequest(url, options);
    };
    const first = createHarness({
      route: dirRoute("pipeline", { organizationId: "org-9" }),
      request: scopedRequest,
      setupSurface: (surface) => {
        surface.setQueryAll(
          "[data-pipeline-view],[data-pipeline-sort],[data-pipeline-owner],[data-pipeline-from],[data-pipeline-to]",
          [surface.querySelector("[data-pipeline-view]")],
        );
      },
    });
    await first.finance.renderSponsorCrmSurface();
    await settle();
    const firstQueries = first.requests
      .filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/pipeline")
      .map((entry) => new URL(entry.url, "http://dataops.test").searchParams);
    assert.equal(firstQueries.length, 1, "pipeline loads once from the URL");
    assert.equal(firstQueries[0].get("organizationId"), "org-9", "company scope reaches the API on first paint");
    const viewSelect = first.document.surface.querySelector("[data-pipeline-view]");
    viewSelect.value = "all";
    await viewSelect.dispatch("change", {});
    await settle();
    const canonical = first.navigations.filter((entry) => entry.path === "/sponsors/pipeline").at(-1);
    assert.ok(canonical, "manual edit writes the canonical URL");
    assert.equal(canonical.params.organizationId, "org-9", "manual edit keeps the company scope in the URL");
    assert.equal(canonical.params.view, "all", "manual edit keeps the effective view in the URL");
    const reloaded = createHarness({
      route: dirRoute("pipeline", canonical.params),
      request: scopedRequest,
    });
    await reloaded.finance.renderSponsorCrmSurface();
    await settle();
    const reloadQueries = reloaded.requests
      .filter((entry) => requestPath(entry.url) === "/api/sponsor-crm/pipeline")
      .map((entry) => new URL(entry.url, "http://dataops.test").searchParams);
    assert.equal(reloadQueries.length, 1);
    assert.equal(reloadQueries[0].get("organizationId"), "org-9", "copied URL replays the company scope");
    assert.equal(reloadQueries[0].get("view"), "all", "copied URL replays the effective view");
  });

  test("non-selected personal view rename preserves target filters/sort/columns and explicit update works after unpin", async () => {
    const storedViews = [
      ...directoryViews,
      {
        id: "view-rev-name",
        entity: "companies",
        name: "Reverse Z-A",
        builtin: false,
        filters: { active: "true", relationship: "talking" },
        resolvedFilters: { active: "true", relationship: "talking" },
        sort: { field: "name", direction: "desc" },
        columns: ["displayName", "relationship"],
        version: 4,
      },
      {
        id: "view-touch-asc",
        entity: "companies",
        name: "Oldest touch",
        builtin: false,
        filters: { active: "true" },
        resolvedFilters: { active: "true" },
        sort: { field: "lastTouch", direction: "asc" },
        version: 2,
      },
    ];
    const puts = [];
    const { document, finance } = createHarness({
      route: dirRoute("companies", {}),
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/views") {
          return { items: storedViews.map((v) => ({ ...v })), total: storedViews.length };
        }
        if (path.startsWith("/api/sponsor-crm/views/") && options.method === "PUT") {
          const id = path.split("/").pop();
          const body = JSON.parse(options.body);
          puts.push({ id, body });
          const idx = storedViews.findIndex((v) => v.id === id);
          storedViews[idx] = {
            ...storedViews[idx],
            name: body.name,
            filters: body.filters,
            resolvedFilters: { active: "true", ...body.filters },
            ...(body.sort ? { sort: body.sort } : {}),
            ...(body.columns ? { columns: body.columns } : {}),
            version: Number(body.version) + 1,
          };
          return storedViews[idx];
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const root = document.surface.querySelector('[data-dir-root="companies"]');
    const viewsBar = root.querySelector("[data-dir-views]");
    // Open Manage while Active builtin is selected, then rename non-selected view-rev-name.
    await viewsBar.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-views-manage]" ? {} : null) },
    });
    const dialog = document.surface.querySelector("[data-views-dialog]");
    const manageEl = document.surface.querySelector("[data-views-dialog] [data-views-manage]");
    await manageEl.dispatch("click", {
      target: {
        closest: (sel) => (sel === "[data-views-rename]" ? { dataset: { viewsRename: "view-rev-name" } } : null),
      },
    });
    dialog.querySelector("form").elements.viewName.value = "Renamed Reverse Z-A";
    await document.surface.querySelector("[data-views-confirm]").dispatch("click", {});
    await settle();
    assert.equal(puts.length, 1);
    assert.equal(puts[0].id, "view-rev-name");
    assert.deepEqual(puts[0].body, {
      name: "Renamed Reverse Z-A",
      filters: { active: "true", relationship: "talking" },
      sort: { field: "name", direction: "desc" },
      columns: ["displayName", "relationship"],
      version: 4,
    });
    // Select view-touch-asc, edit search to unpin selectedViewId -> null, then click Update.
    await viewsBar.dispatch("change", {
      target: { closest: (sel) => (sel === "[data-views-select]" ? { value: "view-touch-asc" } : null) },
    });
    await settle();
    const search = root.querySelector("[data-dir-search]");
    search.value = "acme";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.match(viewsBar.innerHTML, /<option value="" disabled selected>Current filters<\/option>/);
    assert.match(viewsBar.innerHTML, /data-views-update>Update “Oldest touch”<\/button>/);
    await viewsBar.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-views-update]" ? {} : null) },
    });
    await settle();
    assert.equal(puts.length, 2);
    assert.equal(puts[1].id, "view-touch-asc");
    assert.deepEqual(puts[1].body, {
      name: "Oldest touch",
      filters: { active: "true", search: "acme" },
      sort: { field: "lastTouch", direction: "asc" },
      version: 2,
    });
  });

  test("Back restores #main-content scroll owner on mobile/directory and [data-crm-list-scroll] on desktop pipeline with preventScroll focus", async () => {
    const prevComputed = globalThis.getComputedStyle;
    const mainScroller = { scrollTop: 340 };
    const focusCalls = [];
    let innerOverflowY = "visible";
    try {
      globalThis.getComputedStyle = () => ({ overflowY: innerOverflowY });
      const { document, finance } = createHarness({
        route: dirRoute("pipeline", {}),
        pipelineRows: [{ id: "deal-1", organizationId: "org-acme", status: "open", productKind: "one-off" }],
        request: (url, options = {}) => {
          const path = requestPath(url);
          if (path === "/api/sponsor-crm/views") return { items: [], total: 0 };
          if (path === "/api/sponsor-crm/deals") {
            return { items: [{ id: "deal-1", organizationId: "org-acme", status: "open", productKind: "one-off", version: 1 }] };
          }
          if (path === "/api/sponsor-crm/directory/companies/org-acme") {
            return { id: "org-acme", displayName: "Acme Cloud", active: true, version: 1, updatedAt: "2026-10-12T00:00:00Z" };
          }
          if (path.includes("/activity/organization/org-acme")) {
            return { targetType: "organization", targetId: "org-acme", items: [], total: 0, nextCursor: null, sources: {}, relatedWork: [], tasksScope: "open", reads: {} };
          }
          return directoryRequest(url, options);
        },
      });
      document.getElementById = (id) => (id === "main-content" ? mainScroller : null);
      await finance.renderSponsorCrmSurface();
      await settle();
      const innerScroller = document.surface.querySelector("[data-crm-list-scroll]");
      innerScroller.scrollTop = 0;
      const dealTrigger = document.surface.querySelector('[data-open-deal="deal-1"]');
      dealTrigger.focus = (opts) => focusCalls.push(opts);
      await document.surface.querySelector("[data-crm-bookings]").dispatch("click", {
        target: { closest: (sel) => (sel === "[data-open-deal]" ? { dataset: { openDeal: "deal-1" } } : null) },
      });
      await settle();
      mainScroller.scrollTop = 0;
      const wired = document.surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
      await wired.dispatch("click", {
        target: { closest: (sel) => (sel === "[data-record-back]" ? {} : null) },
      });
      await settle();
      assert.equal(mainScroller.scrollTop, 340, "mobile page-flow pipeline restores #main-content scrollTop");
      assert.deepEqual(focusCalls.at(-1), { preventScroll: true }, "focus uses preventScroll so browser does not reset scroll");

      // Desktop pipeline (>820px) where [data-crm-list-scroll] has overflowY: auto
      innerOverflowY = "auto";
      innerScroller.scrollTop = 515;
      mainScroller.scrollTop = 10;
      await document.surface.querySelector("[data-crm-bookings]").dispatch("click", {
        target: { closest: (sel) => (sel === "[data-open-deal]" ? { dataset: { openDeal: "deal-1" } } : null) },
      });
      await settle();
      innerScroller.scrollTop = 0;
      await document.surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]").dispatch("click", {
        target: { closest: (sel) => (sel === "[data-record-back]" ? {} : null) },
      });
      await settle();
      assert.equal(innerScroller.scrollTop, 515, "desktop split pipeline restores [data-crm-list-scroll] scrollTop");
    } finally {
      globalThis.getComputedStyle = prevComputed;
    }
  });

  test("delayed pipeline load/views/rejection across tab switch, record open, and away-and-back never overwrite newer state", async () => {
    const gates = { pipeline: [], views: [] };
    const { document, finance, navigations } = createHarness({
      route: dirRoute("pipeline", { search: "slow" }),
      pipelineRows: null,
      request: (url, options = {}) => {
        const path = requestPath(url);
        const query = new URL(url, "http://dataops.test").searchParams;
        if (path === "/api/sponsor-crm/views" && query.get("entity") === "pipeline") {
          return { items: [], total: 0 };
        }
        if (path === "/api/sponsor-crm/pipeline") {
          const search = query.get("search") || "";
          if (search === "slow") {
            return new Promise((resolve, reject) => {
              gates.pipeline.push({ resolve, reject });
            });
          }
          return {
            items: [{ id: "deal-fresh", organizationId: "org-acme", organizationName: "Fresh Co", status: "agreed", stageGroup: "commitments" }],
            funnel: { counts: { total: 1, agreed: 1 }, valuesEur: { total: 1000, agreed: 1000 }, nextActions: { total: 0 } },
            nextCursor: null,
          };
        }
        return directoryRequest(url, options);
      },
    });
    const initialRender = finance.renderSponsorCrmSurface();
    await settle();
    assert.equal(gates.pipeline.length, 1, "initial slow pipeline load is in flight");
    // Navigate away to Companies, then back to Pipeline with cleared search ("Fresh Co").
    await openSponsorTab(document, "companies");
    await settle();
    document.surface.querySelector("[data-crm-search]").value = "";
    await openSponsorTab(document, "pipeline");
    await settle();
    assert.match(document.surface.querySelector("[data-crm-bookings]").innerHTML, /Fresh Co/, "newer pipeline state renders");
    // Now resolve/reject the stale first pipeline load from before away-and-back:
    gates.pipeline[0].reject(new Error("stale pipeline network failure"));
    await initialRender.catch(() => {});
    await settle();
    assert.match(document.surface.querySelector("[data-crm-bookings]").innerHTML, /Fresh Co/, "stale pipeline rejection is ignored");
    assert.equal(document.surface.querySelector("[data-crm-message]").textContent, "", "stale rejection never writes an error banner");
    const lastPipelineNav = navigations.filter((entry) => entry.path === "/sponsors/pipeline").at(-1);
    assert.ok(!lastPipelineNav?.params?.search, "stale pipeline load never writes stale search back into URL");
  });

  test("delayed saved-view update settling after record open never reselects old filters or overwrites record URL", async () => {
    const gates = {};
    const { document, finance, navigations } = createHarness({
      route: dirRoute("companies", {}),
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/views/view-acme" && options.method === "PUT") {
          return new Promise((resolve) => {
            gates.put = () => resolve({
              id: "view-acme",
              entity: "companies",
              name: "Acme only",
              filters: { active: "true", search: "north" },
              resolvedFilters: { active: "true", search: "north" },
              sort: { field: "name", direction: "asc" },
              version: 2,
            });
          });
        }
        if (path === "/api/sponsor-crm/directory/companies/org-acme") {
          return { id: "org-acme", displayName: "Acme Cloud", domain: "acme.example", active: true, version: 1, updatedAt: "2026-10-12T00:00:00Z" };
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const root = document.surface.querySelector('[data-dir-root="companies"]');
    const viewsBar = root.querySelector("[data-dir-views]");
    await viewsBar.dispatch("change", {
      target: { closest: (sel) => (sel === "[data-views-select]" ? { value: "view-acme" } : null) },
    });
    await settle();
    const search = root.querySelector("[data-dir-search]");
    search.value = "north";
    await search.dispatch("input", {});
    await new Promise((resolve) => setTimeout(resolve, 250));
    const updateClick = viewsBar.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-views-update]" ? {} : null) },
    });
    await settle();
    assert.equal(typeof gates.put, "function", "view update PUT is in flight");
    // Open company record before the view update PUT settles:
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-open-company]" ? { dataset: { openCompany: "org-acme" } } : null) },
    });
    await settle();
    assert.equal(navigations.at(-1)?.path, "/sponsors/companies/org-acme", "record URL is active");
    gates.put();
    await updateClick;
    await settle();
    assert.equal(navigations.at(-1)?.path, "/sponsors/companies/org-acme", "late view update never overwrites record URL");
    assert.equal(document.surface.classList.contains("has-booking-detail"), true, "record detail remains open");
    // Switching from an open record to a list tab (Companies/People) clears has-booking-detail:
    await document.surface.querySelector("[data-crm-nav]").dispatch("click", {
      target: { closest: (sel) => (sel === "[data-crm-nav-tab]" ? { dataset: { crmNavTab: "companies" } } : null) },
    });
    await settle();
    assert.equal(document.surface.classList.contains("has-booking-detail"), false, "switching to Companies tab clears has-booking-detail");
  });

  test("same-tab manual filter edit supersedes deferred deep-link savedView init and in-flight view update", async () => {
    const gates = {};
    const { document, finance, navigations } = createHarness({
      route: dirRoute("pipeline", { savedView: "view-early" }),
      pipelineRows: null,
      setupSurface(surface) {
        surface.setQueryAll(
          "[data-pipeline-view],[data-pipeline-sort],[data-pipeline-owner],[data-pipeline-from],[data-pipeline-to]",
          [surface.querySelector("[data-pipeline-view]")],
        );
      },
      request: (url, options = {}) => {
        const path = requestPath(url);
        const query = new URL(url, "http://dataops.test").searchParams;
        if (path === "/api/sponsor-crm/views" && query.get("entity") === "pipeline") {
          return new Promise((resolve) => {
            gates.views = () => resolve({
              items: [{
                id: "view-early",
                entity: "pipeline",
                name: "Early pipeline",
                filters: { view: "early", stage: "prospect" },
                resolvedFilters: { view: "early", stage: "prospect" },
                sort: { field: "next-action", direction: "asc" },
                version: 1,
              }],
              total: 1,
            });
          });
        }
        if (path === "/api/sponsor-crm/pipeline") {
          const view = query.get("view") || "actionable";
          return {
            items: [{
              id: `deal-${view}`,
              organizationId: "org-acme",
              organizationName: view === "all" ? "All Deals Winner" : "Stale Early Deal",
              status: "agreed",
              stageGroup: "commitments",
            }],
            funnel: { counts: { total: 1, agreed: 1 }, valuesEur: { total: 1000, agreed: 1000 }, nextActions: { total: 0 } },
            nextCursor: null,
          };
        }
        return directoryRequest(url, options);
      },
    });
    const boot = finance.renderSponsorCrmSurface();
    await settle();
    assert.equal(typeof gates.views, "function", "initial pipeline GET /views is in flight");
    // Operator manually changes Show = All deals on the same tab before GET /views resolves:
    const viewSelect = document.surface.querySelector("[data-pipeline-view]");
    viewSelect.value = "all";
    await viewSelect.dispatch("change", {});
    await settle();
    assert.match(document.surface.querySelector("[data-crm-bookings]").innerHTML, /All Deals Winner/);
    // Now release the deferred initial GET /views from deep-link ?savedView=view-early:
    gates.views();
    await boot;
    await settle();
    assert.equal(viewSelect.value, "all", "manual Show=All deals control survives late savedView init");
    assert.equal(document.surface.querySelector("[data-crm-status]").value, "", "stale savedView stage is never applied");
    assert.match(document.surface.querySelector("[data-crm-bookings]").innerHTML, /All Deals Winner/, "rows stay on All deals");
    const lastPipelineNav = navigations.filter((entry) => entry.path === "/sponsors/pipeline").at(-1);
    assert.deepEqual(lastPipelineNav?.params, { view: "all" }, "URL keeps view=all without savedView=view-early");
  });

  test("stale saved-view rename does not close a newer dialog, same-tab filter edits supersede Back scroll/focus restore, and modified deal clicks do not open in-place", async () => {
    const gates = {};
    const { document, finance, navigations } = createHarness({
      route: dirRoute("companies", {}),
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/views/view-acme" && options.method === "PUT") {
          return new Promise((resolve) => {
            gates.renamePut = () => resolve({
              id: "view-acme",
              entity: "companies",
              name: "Acme renamed",
              filters: { search: "acme" },
              resolvedFilters: { active: "true", search: "acme" },
              sort: { field: "name", direction: "asc" },
              version: 2,
            });
          });
        }
        if (path === "/api/sponsor-crm/views" && options.method === "POST") {
          const body = JSON.parse(options.body);
          return {
            id: "view-saved-b",
            entity: body.entity,
            name: body.name,
            filters: body.filters,
            resolvedFilters: { active: "true", ...body.filters },
            sort: body.sort,
            version: 1,
          };
        }
        if (path === "/api/sponsor-crm/directory/companies/org-acme") {
          return { id: "org-acme", displayName: "Acme Cloud", domain: "acme.example", active: true, version: 1, updatedAt: "2026-10-12T00:00:00Z" };
        }
        if (path === "/api/sponsor-crm/directory/companies" && gates.armBackRestore) {
          gates.armBackRestore = false;
          return new Promise((resolve) => {
            gates.backRestore = () => resolve({ items: directoryOrgs, total: 2, nextCursor: null });
          });
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    const root = document.surface.querySelector('[data-dir-root="companies"]');
    const viewsBar = root.querySelector("[data-dir-views]");
    await viewsBar.dispatch("change", {
      target: { closest: (sel) => (sel === "[data-views-select]" ? { value: "view-acme" } : null) },
    });
    await settle();
    // 1. Open Manage then Rename dialog A and submit it (PUT in flight):
    await viewsBar.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-views-manage]" ? {} : null) },
    });
    const dialog = document.surface.querySelector("[data-views-dialog]");
    const manageEl = document.surface.querySelector("[data-views-dialog] [data-views-manage]");
    await manageEl.dispatch("click", {
      target: {
        closest: (sel) => (sel === "[data-views-rename]" ? { dataset: { viewsRename: "view-acme" } } : null),
      },
    });
    const form = dialog.querySelector("form");
    form.elements.viewName.value = "Acme renamed";
    const submitA = document.surface.querySelector("[data-views-confirm]").dispatch("click", {});
    await settle();
    assert.equal(typeof gates.renamePut, "function", "rename PUT A is in flight");
    // Dismiss dialog A (Escape) and open Save view dialog B on the SAME tab while rename PUT A is still in flight:
    dialog.close();
    await viewsBar.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-views-save]" ? {} : null) },
    });
    assert.equal(dialog.open, true, "Save view dialog B is open");
    assert.equal(dialog.querySelector("[data-views-dialog-title]").textContent, "Save view", "dialog B is in save mode");
    form.elements.viewName.value = "Saved from B";
    gates.renamePut();
    await submitA;
    await settle();
    assert.equal(dialog.open, true, "late rename PUT A never closes newer dialog B");
    assert.equal(form.elements.viewName.value, "Saved from B", "dialog B input stays intact");
    await document.surface.querySelector("[data-views-confirm]").dispatch("click", {});
    await settle();
    assert.equal(dialog.open, false, "dialog B Remains usable and closes on its own confirm");

    // 2. Modified click on genuine directory anchor [data-open-company] does not open in-place:
    const pathsBefore = navigations.length;
    await document.surface.dispatch("click", {
      ctrlKey: true,
      button: 0,
      target: { closest: (sel) => (sel === "[data-open-company]" ? { dataset: { openCompany: "org-acme" } } : null) },
    });
    await settle();
    assert.equal(navigations.length, pathsBefore, "modified click on company anchor leaves navigation untouched");

    // 3. Open company record from scrollTop=420, then click Back while reload is gated; edit search before Back finishes:
    const rowsHost = root.querySelector("[data-dir-rows]");
    rowsHost.scrollTop = 420;
    const rowButton = { dataset: { openCompany: "org-acme" }, focused: false, focus() { this.focused = true; } };
    rowsHost.setQuery('[data-open-company="org-acme"]', rowButton);
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-open-company]" ? rowButton : null) },
    });
    await settle();
    assert.equal(navigations.at(-1)?.path, "/sponsors/companies/org-acme");
    gates.armBackRestore = true;
    const wiredRecord = document.surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
    const backClick = wiredRecord.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-record-back]" ? {} : null) },
    });
    await settle();
    assert.equal(typeof gates.backRestore, "function", "Back restore reload is in flight");
    // Operator edits search on the same Companies tab while Back restore is pending:
    const search = root.querySelector("[data-dir-search]");
    rowsHost.scrollTop = 0;
    search.value = "north";
    await search.dispatch("input", {});
    gates.backRestore();
    await backClick;
    await settle();
    assert.equal(rowsHost.scrollTop, 0, "stale Back restore does not overwrite scrollTop after same-tab search edit");
    assert.equal(rowButton.focused, false, "stale Back restore does not steal focus after same-tab search edit");
  });

  test("Edit company pre-fills loaded company with version, saves via PUT, surfaces 409 conflicts, guards delayed saves across cancel/reopen and navigation, and resets for Add company", async () => {
    const gates = {};
    const orgPuts = [];
    const orgPosts = [];
    let acmeSummary = {
      id: "org-acme",
      displayName: "Acme Cloud",
      domain: "acme.example",
      notes: "Initial notes",
      active: true,
      version: 3,
      updatedAt: "2026-10-12T00:00:00Z",
    };
    const { document, finance, navigations } = createHarness({
      route: dirRoute("companies", {}),
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/directory/companies/org-acme") return { ...acmeSummary };
        if (path === "/api/sponsor-crm/directory/companies/org-north") {
          return { id: "org-north", displayName: "Northwind Data", domain: "northwind.example", active: true, version: 1, updatedAt: "2026-09-01T00:00:00Z" };
        }
        if (path.includes("/activity/organization/")) {
          return { targetType: "organization", targetId: "org-acme", items: [], total: 0, nextCursor: null, sources: {}, relatedWork: [], tasksScope: "open", reads: {} };
        }
        if (path === "/api/sponsor-crm/organizations/org-acme" && options.method === "PUT") {
          const body = JSON.parse(options.body);
          orgPuts.push(body);
          if (gates.conflictNext) {
            gates.conflictNext = false;
            const err = new Error("Record was changed; reload and retry");
            err.status = 409;
            throw err;
          }
          if (gates.delayRejectPut) {
            gates.delayRejectPut = false;
            return new Promise((_resolve, reject) => {
              gates.releaseRejectPut = () => {
                const err = new Error("Late stale Acme conflict");
                err.status = 409;
                reject(err);
              };
            });
          }
          if (gates.delayPut) {
            gates.delayPut = false;
            return new Promise((resolve) => {
              gates.releasePut = () => {
                acmeSummary = { ...acmeSummary, ...body, version: Number(body.version) + 1 };
                resolve({ ...acmeSummary });
              };
            });
          }
          acmeSummary = { ...acmeSummary, ...body, version: Number(body.version) + 1 };
          return { ...acmeSummary };
        }
        if (path === "/api/sponsor-crm/organizations" && options.method === "POST") {
          const body = JSON.parse(options.body);
          orgPosts.push(body);
          return { id: "org-created", ...body, version: 1 };
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();
    // Open Acme record:
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-open-company]" ? { dataset: { openCompany: "org-acme" } } : null) },
    });
    await settle();
    const wiredRecord = () => document.surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
    const renderedRecord = () => document.surface.querySelector("[data-crm-record]");
    assert.match(renderedRecord().innerHTML, /data-edit-company/);
    // Click Edit company:
    await wiredRecord().dispatch("click", {
      target: { closest: (sel) => (sel === "[data-edit-company]" ? {} : null) },
    });
    await settle();
    const orgDialog = document.surface.querySelector("[data-org-dialog]");
    const orgForm = orgDialog.querySelector("form");
    assert.equal(orgDialog.open, true);
    assert.equal(orgForm.elements.organizationId.value, "org-acme");
    assert.equal(orgForm.elements.version.value, "3");
    assert.equal(orgForm.elements.displayName.value, "Acme Cloud");
    assert.equal(orgForm.elements.domain.value, "acme.example");
    assert.equal(orgForm.elements.notes.value, "Initial notes");

    // 1. 409 Conflict keeps dialog open, surfaces alert, and preserves typed text:
    gates.conflictNext = true;
    orgForm.elements.displayName.value = "Acme Cloud Conflicted";
    await document.surface.querySelector("[data-org-save]").dispatch("click", {});
    await settle();
    assert.equal(orgDialog.open, true, "dialog stays open on 409 conflict");
    assert.match(orgDialog.querySelector('[role="alert"]').textContent, /Record was changed/);
    assert.equal(orgForm.elements.displayName.value, "Acme Cloud Conflicted", "typed text preserved on conflict");

    // 2. Successful PUT updates record in place and advances optimistic version to 4:
    orgForm.elements.displayName.value = "Acme Cloud Renamed";
    orgForm.elements.notes.value = "Updated notes";
    await document.surface.querySelector("[data-org-save]").dispatch("click", {});
    await settle();
    assert.equal(orgDialog.open, false);
    assert.equal(orgPuts.at(-1)?.version, 3);
    assert.equal(orgPuts.at(-1)?.displayName, "Acme Cloud Renamed");
    assert.match(renderedRecord().innerHTML, /Acme Cloud Renamed/);

    // 3. Deferred rejection after Escape/cancel + opening Add company dialog never writes stale alert or clobbers typed text:
    await wiredRecord().dispatch("click", {
      target: { closest: (sel) => (sel === "[data-edit-company]" ? {} : null) },
    });
    await settle();
    assert.equal(orgDialog.querySelector('[role="alert"]').textContent, "", "reopen clears previous alert");
    gates.delayRejectPut = true;
    orgForm.elements.displayName.value = "Canceled Failing Acme";
    const pendingRejectSave = document.surface.querySelector("[data-org-save]").dispatch("click", {});
    await settle();
    // User cancels dialog (Escape) and opens Add company dialog with fresh typed text:
    orgDialog.close();
    await orgDialog.dispatch("cancel", {});
    await document.surface.querySelector("[data-add-org]").dispatch("click", {});
    orgForm.elements.displayName.value = "Newer Dialog Typed Name";
    gates.releaseRejectPut();
    await pendingRejectSave;
    await settle();
    assert.equal(orgDialog.open, true, "newer dialog stays open after stale rejection");
    assert.equal(orgDialog.querySelector('[role="alert"]').textContent, "", "stale rejection never writes alert into newer dialog");
    assert.equal(orgForm.elements.displayName.value, "Newer Dialog Typed Name", "newer dialog typed text stays intact");

    // 4. Deferred success after Escape/cancel + opening newer dialog never closes newer dialog or clobbers typed text:
    orgDialog.close();
    await orgDialog.dispatch("close", {});
    await wiredRecord().dispatch("click", {
      target: { closest: (sel) => (sel === "[data-edit-company]" ? {} : null) },
    });
    await settle();
    gates.delayPut = true;
    orgForm.elements.displayName.value = "Canceled Succeeding Acme";
    const pendingCanceledSuccess = document.surface.querySelector("[data-org-save]").dispatch("click", {});
    await settle();
    orgDialog.close();
    await orgDialog.dispatch("close", {});
    // Switch to People tab on the same record AND open Add company dialog:
    await wiredRecord().dispatch("click", {
      target: { closest: (sel) => (sel === "[data-record-tab]" ? { dataset: { recordTab: "people" } } : null) },
    });
    await settle();
    assert.match(renderedRecord().innerHTML, /data-record-panel="people"/);
    await document.surface.querySelector("[data-add-org]").dispatch("click", {});
    orgForm.elements.displayName.value = "Second Newer Dialog Text";
    gates.releasePut();
    await pendingCanceledSuccess;
    await settle();
    assert.equal(orgDialog.open, true, "newer dialog stays open after stale success");
    assert.equal(orgForm.elements.displayName.value, "Second Newer Dialog Text", "newer dialog typed text preserved after stale success");
    assert.match(renderedRecord().innerHTML, /data-record-panel="people"/, "canceled save never resets current record tab back to overview");

    // 5. Delayed PUT settling after navigating to Northwind never clobbers Northwind:
    orgDialog.close();
    await orgDialog.dispatch("close", {});
    await wiredRecord().dispatch("click", {
      target: { closest: (sel) => (sel === "[data-edit-company]" ? {} : null) },
    });
    await settle();
    gates.delayPut = true;
    orgForm.elements.displayName.value = "Late Stale Acme";
    const pendingSave = document.surface.querySelector("[data-org-save]").dispatch("click", {});
    await settle();
    assert.equal(typeof gates.releasePut, "function", "delayed company PUT is in flight");
    // Navigate to Northwind before Acme PUT settles:
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-open-company]" ? { dataset: { openCompany: "org-north" } } : null) },
    });
    await settle();
    assert.equal(navigations.at(-1)?.path, "/sponsors/companies/org-north");
    gates.releasePut();
    await pendingSave;
    await settle();
    assert.equal(navigations.at(-1)?.path, "/sponsors/companies/org-north", "late company PUT never overwrites newer record URL");
    assert.match(renderedRecord().innerHTML, /Northwind Data/, "late company PUT never paints over newer company record");

    // 6. Clicking Add company resets edit fields and posts via POST /organizations:
    await document.surface.querySelector("[data-add-org]").dispatch("click", {});
    assert.equal(orgForm.elements.organizationId.value, "");
    assert.equal(orgForm.elements.version.value, "");
    orgForm.elements.displayName.value = "Brand New Sponsor";
    orgForm.elements.domain.value = "brandnew.example";
    await document.surface.querySelector("[data-org-save]").dispatch("click", {});
    await settle();
    assert.equal(orgPosts.length, 1);
    assert.equal(orgPosts[0].displayName, "Brand New Sponsor");
    assert.equal(orgPosts[0].version, undefined);
  });

  test("Deal and Contact editors guard deferred success (preserving canonical task POST) and rejection across Escape/cancel and newer dialog reopen", async () => {
    const gates = {};
    const taskPosts = [];
    const pipelineDeals = [
      { id: "deal-1", organizationId: "org-1", status: "open", productKind: "one-off", amountEur: 1200, version: 2 },
      { id: "deal-2", organizationId: "org-1", status: "agreed", productKind: "bundle", amountEur: 3400, version: 1 },
    ];
    const { document, finance } = createHarness({
      route: dirRoute("pipeline", {}),
      pipelineRows: pipelineDeals,
      request: (url, options = {}) => {
        const path = requestPath(url);
        if (path === "/api/sponsor-crm/organizations" && !options.method) return { items: [{ id: "org-1", displayName: "Acme Cloud" }] };
        if (path === "/api/sponsor-crm/contacts" && !options.method) return { items: [] };
        if (path === "/api/sponsor-crm/deals/deal-1" && options.method === "PUT") {
          if (gates.rejectDeal) {
            gates.rejectDeal = false;
            return new Promise((_resolve, reject) => {
              gates.releaseDealReject = () => {
                const err = new Error("Stale deal-1 conflict");
                err.status = 409;
                reject(err);
              };
            });
          }
          if (gates.delayDeal) {
            gates.delayDeal = false;
            return new Promise((resolve) => {
              gates.releaseDealSuccess = () => resolve({ ...pipelineDeals[0], ...JSON.parse(options.body), version: 3 });
            });
          }
        }
        if (path === "/api/tasks" && options.method === "POST") {
          taskPosts.push(JSON.parse(options.body));
          return { id: "task-created" };
        }
        if (path === "/api/sponsor-crm/contacts" && options.method === "POST") {
          if (gates.rejectContact) {
            gates.rejectContact = false;
            return new Promise((_resolve, reject) => {
              gates.releaseContactReject = () => reject(new Error("Stale contact validation error"));
            });
          }
          if (gates.delayContact) {
            gates.delayContact = false;
            return new Promise((resolve) => {
              gates.releaseContactSuccess = () => resolve({ id: "c-new", ...JSON.parse(options.body), version: 1 });
            });
          }
        }
        return directoryRequest(url, options);
      },
    });
    await finance.renderSponsorCrmSurface();
    await settle();

    // Part A: Deal editor deferred rejection + deferred success (with taskDescription) across cancel + newer deal editor open:
    const dealDialog = document.surface.querySelector("[data-deal-dialog]");
    const dealForm = dealDialog.querySelector("form");
    await document.surface.querySelector("[data-crm-bookings]").dispatch("click", {
      target: { closest: (sel) => (sel === "[data-edit-deal]" ? { dataset: { editDeal: "deal-1" } } : null) },
    });
    await settle();
    assert.equal(dealDialog.open, true);
    gates.rejectDeal = true;
    dealForm.formEntries = [
      ["dealId", "deal-1"], ["organizationId", "org-1"], ["status", "open"], ["productKind", "one-off"], ["version", "2"],
    ];
    const pendingDealReject = document.surface.querySelector("[data-deal-save]").dispatch("click", {});
    await settle();
    dealDialog.close();
    await dealDialog.dispatch("cancel", {});
    await document.surface.querySelector("[data-add-deal]").dispatch("click", {});
    await settle();
    dealForm.elements.historyNote.value = "Newer Deal Typed Note";
    gates.releaseDealReject();
    await pendingDealReject;
    await settle();
    assert.equal(dealDialog.open, true, "newer deal dialog stays open after stale deal rejection");
    assert.equal(dealDialog.querySelector('[role="alert"]').textContent, "", "stale deal rejection never writes alert into newer deal dialog");
    assert.equal(dealForm.elements.historyNote.value, "Newer Deal Typed Note", "newer deal dialog typed text stays intact");

    // Deal deferred success with taskDescription preserves canonical /api/tasks POST while keeping newer deal dialog open:
    dealDialog.close();
    await dealDialog.dispatch("close", {});
    await document.surface.querySelector("[data-crm-bookings]").dispatch("click", {
      target: { closest: (sel) => (sel === "[data-edit-deal]" ? { dataset: { editDeal: "deal-1" } } : null) },
    });
    await settle();
    gates.delayDeal = true;
    dealForm.formEntries = [
      ["dealId", "deal-1"], ["organizationId", "org-1"], ["status", "agreed"], ["productKind", "one-off"],
      ["version", "2"], ["taskDescription", "Follow up on contract"], ["taskDate", "2026-10-25"],
    ];
    const pendingDealSuccess = document.surface.querySelector("[data-deal-save]").dispatch("click", {});
    await settle();
    dealDialog.close();
    await dealDialog.dispatch("close", {});
    await document.surface.querySelector("[data-add-deal]").dispatch("click", {});
    await settle();
    dealForm.elements.historyNote.value = "Second Newer Deal Draft";
    gates.releaseDealSuccess();
    await pendingDealSuccess;
    await settle();
    assert.equal(taskPosts.length, 1, "submitted canonical task POST still executes on server");
    assert.equal(taskPosts[0].description, "Follow up on contract");
    assert.equal(dealDialog.open, true, "newer deal dialog stays open after stale deal success");
    assert.equal(dealForm.elements.historyNote.value, "Second Newer Deal Draft", "newer deal dialog typed text preserved");

    // Part B: Contact editor deferred rejection + deferred success across cancel + newer contact editor open:
    dealDialog.close();
    await dealDialog.dispatch("close", {});
    const contactDialog = document.surface.querySelector("[data-contact-dialog]");
    const contactForm = contactDialog.querySelector("form");
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-add-contact]" ? {} : null) },
    });
    await settle();
    assert.equal(contactDialog.open, true);
    gates.rejectContact = true;
    contactForm.formEntries = [
      ["organizationId", "org-1"], ["name", "Stale Contact"], ["email", "stale@acme.example"],
    ];
    const pendingContactReject = document.surface.querySelector("[data-contact-save]").dispatch("click", {});
    await settle();
    contactDialog.close();
    await contactDialog.dispatch("cancel", {});
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-add-contact]" ? {} : null) },
    });
    await settle();
    contactForm.elements.name.value = "Newer Contact Typed Name";
    gates.releaseContactReject();
    await pendingContactReject;
    await settle();
    assert.equal(contactDialog.open, true, "newer contact dialog stays open after stale contact rejection");
    assert.equal(contactDialog.querySelector('[role="alert"]').textContent, "", "stale contact rejection never writes alert into newer contact dialog");
    assert.equal(contactForm.elements.name.value, "Newer Contact Typed Name", "newer contact dialog typed text stays intact");

    contactDialog.close();
    await contactDialog.dispatch("close", {});
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-add-contact]" ? {} : null) },
    });
    await settle();
    gates.delayContact = true;
    contactForm.formEntries = [
      ["organizationId", "org-1"], ["name", "Stale Succeeding Contact"], ["email", "ok@acme.example"],
    ];
    const pendingContactSuccess = document.surface.querySelector("[data-contact-save]").dispatch("click", {});
    await settle();
    contactDialog.close();
    await contactDialog.dispatch("close", {});
    await document.surface.dispatch("click", {
      target: { closest: (sel) => (sel === "[data-add-contact]" ? {} : null) },
    });
    await settle();
    contactForm.elements.name.value = "Second Newer Contact Draft";
    gates.releaseContactSuccess();
    await pendingContactSuccess;
    await settle();
    assert.equal(contactDialog.open, true, "newer contact dialog stays open after stale contact success");
    assert.equal(contactForm.elements.name.value, "Second Newer Contact Draft", "newer contact dialog typed text preserved");
  });
});

test("resolved sponsor payment renders the send-with-template thank-you template with interactive placeholder chips and idempotent evidence recording", async () => {
  createHarness();
  const surface = new FakeElement("section");
  const panel = surface.querySelector('[data-booking-panel="finance"]');
  const financePanel = surface.querySelector("[data-finance-panel]");
  const templateContainer = new FakeElement("div");
  financePanel.setQuery("[data-finance-thank-you-template]", templateContainer);
  const recordButton = new FakeElement("button");
  financePanel.setQuery("[data-finance-thank-you-record]", recordButton);
  const sponsorFinance = createSponsorFinance({
    surface,
    escapeHtml,
    humanizeOptionLabel,
    message: new FakeElement("p"),
    request: async () => ({}),
    workApiUrl: (path) => path,
  });
  const paidProjection = (evidence = []) => ({
    enabled: true,
    classified: true,
    dealId: "deal-paid-1",
    role: "admin",
    finance: {
      version: 5,
      invoiceRequirement: "required",
      amountDue: "2500.00",
      currency: "EUR",
      taxMode: "included",
      invoiceNumber: "202610/37",
      issuedOn: "2026-09-01",
      sentOn: "2026-09-02",
      dueOn: "2026-09-30",
      evidence,
    },
    invoiceState: "issued",
    paymentState: "paid",
    timingState: "settled",
    outstanding: "0",
    paid: "2500.00",
    lastPaymentOn: "2026-10-05",
    payments: [
      { id: "ledger-tx-1", effectiveDate: "2026-10-05", amount: "2500.00", currency: "EUR", source: "ledger", reference: "bank:revolut:tx-37" },
    ],
    followUp: { code: "none", party: "none" },
    reconciliationStatus: "coherent",
    paymentLinkCount: 1,
    paymentLinkLimit: 10,
  });
  const requests = [];
  let currentEvidence = [];
  globalThis.fetch = async (url, options = {}) => {
    if (options.method && options.method !== "GET") {
      const body = JSON.parse(options.body);
      requests.push({ url: String(url), method: options.method, body });
      currentEvidence = body.evidence || currentEvidence;
    }
    return {
      ok: true,
      status: 200,
      json: async () => paidProjection(currentEvidence),
    };
  };
  await sponsorFinance.loadFinance({ id: "deal-paid-1", version: 3 });
  assert.match(panel.innerHTML, /data-finance-thank-you="required"/);
  // The template link is the template's own address, not the Work Queue with a parameter it ignores.
  assert.match(panel.innerHTML, /<a href="\/06-finance-and-compliance\/create-and-collect-invoices\/templates\/email-to-sponsor-when-payment-has-been-received\.md" data-finance-thank-you-doc=/);
  assert.doesNotMatch(panel.innerHTML, /href="\/\?doc=/);
  assert.match(panel.innerHTML, /Send from orin@: template exists, no Alexey approval/);
  assert.match(panel.innerHTML, /Send it directly/);
  assert.match(panel.innerHTML, /no draft step: the template exists, so no Alexey approval is needed/);
  assert.doesNotMatch(panel.innerHTML, /prepare a draft for Alexey/);
  assert.doesNotMatch(panel.innerHTML, /Do not send the email/);
  assert.match(panel.innerHTML, /template\.finance\.bookkeeping\.email-to-sponsor-when-payment-has-been-received/);
  assert.match(panel.innerHTML, /invoice 202610\/37/);
  assert.equal(templateContainer.classList.contains("template-view"), true);

  await recordButton.dispatch("click", {});
  const evidenceDialog = surface.children.find((child) => "financeEvidenceDialog" in child.dataset);
  const evidenceForm = evidenceDialog.querySelector("form");
  assert.equal(evidenceForm.elements.kind.value, "email");
  assert.equal(evidenceForm.elements.label.value, "Payment received thank-you email");
  evidenceForm.formEntries = [
    ["kind", "email"],
    ["ref", "thread:thank-you-202610-37"],
    ["label", "Payment received thank-you email"],
    ["on", "2026-10-05"],
  ];
  evidenceForm.onsubmit({ preventDefault() {} });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0].body.evidence, [
    { kind: "email", ref: "thread:thank-you-202610-37", label: "Payment received thank-you email", on: "2026-10-05" },
  ]);

  await sponsorFinance.loadFinance({ id: "deal-paid-1", version: 3 });
  assert.match(panel.innerHTML, /data-finance-thank-you="recorded"/);
  assert.match(panel.innerHTML, /thread:thank-you-202610-37/);
});



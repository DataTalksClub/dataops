import assert from "node:assert/strict";
import { test } from "node:test";

import { escapeHtml } from "../src/core/html.js";
import { bankOnlyEntryFromMonthRow } from "../src/surfaces/finance/bookkeeping-ledger.js";
import { ownerWithdrawalEntries, ownerWithdrawalsMarkup } from "../src/surfaces/finance/bookkeeping-vat.js";
import {
  destinationLabel,
  saveWithdrawalDestination,
  withdrawalLinks,
  withdrawalRow,
  withdrawalsTableMarkup,
} from "../src/surfaces/finance/bookkeeping-withdrawals.js";

const monthRow = (key, { amount = "-100.00", date = "2026-05-10", accountId = "finom", reference = "", counterparty = "Synthetic Owner", destination } = {}) => ({
  id: key, date, counterparty, amount, currency: "EUR",
  bank: { key, accountId, statementId: "synthetic-statement", date, amount, currency: "EUR", counterparty, ...(reference ? { reference } : {}) },
  classification: { kind: "owner_withdrawal", ruleId: "owner", category: "Owner withdrawal" },
  exception: { kind: "owner_withdrawal", proof: "category", satisfied: true },
  status: "matched",
  ...(destination ? { withdrawalDestination: destination } : {}),
});
const draw = { id: "synthetic-draw", transactionDate: "2026-05-20", paidDate: "2026-05-20", counterparty: "Synthetic Owner",
  description: "Synthetic salary top-up", amount: "40.00", currency: "EUR", entryType: "expense", category: "Owner pay", ownerPayType: "draw" };
const monthView = { period: "2026-05", rows: [
  monthRow("bank-labelled", { amount: "-1000.00", reference: "savings", counterparty: "Synthetic Owner (Revolut)",
    destination: { code: "revolut", source: "payee-name" } }),
  monthRow("bank-unknown", { amount: "-250.00", date: "2026-05-12", accountId: "revolut", reference: "hey" }),
  monthRow("bank-set", { amount: "-300.50", date: "2026-05-15", destination: { code: "sparkasse", source: "set" } }),
  { ...monthRow("bank-draw", { amount: "-40.00", date: "2026-05-20", destination: { code: "n26", source: "rule" } }), ledger: { id: "synthetic-draw" } },
] };
const entries = [...monthView.rows.slice(0, 3).map(bankOnlyEntryFromMonthRow), draw];
const text = (markup) => markup.replace(/<option[^>]*>[^<]*<\/option>/g, "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
const selected = (markup, key) => markup.match(new RegExp(`data-withdrawal-destination="${key}"[\\s\\S]*?</select>`))[0]
  .match(/<option value="([^"]*)" selected>/)[1];

test("a bank-only owner withdrawal keeps its source account and the destination the backend resolved", () => {
  const [labelled, unknown] = entries;
  assert.equal(labelled.sourceAccountId, "finom");
  assert.deepEqual(labelled.withdrawalDestination, { code: "revolut", source: "payee-name" });
  assert.equal(unknown.withdrawalDestination, undefined, "an unresolved destination stays absent");
  assert.deepEqual(ownerWithdrawalEntries(entries, "2026-05").length, 4);
});

test("each withdrawal row shows the note, the account it left and where it went", () => {
  const links = withdrawalLinks(monthView);
  assert.deepEqual(links.get("synthetic-draw"), { bankKey: "bank-draw", sourceAccountId: "finom", withdrawalDestination: { code: "n26", source: "rule" } });
  const rows = entries.map((entry) => withdrawalRow(entry, { links }));
  assert.deepEqual(rows.map(({ date, note, from, destination, destinationSource, eur, bankKey }) => [date, note, from, destination, destinationSource, eur, bankKey]), [
    ["2026-05-10", "savings", "Finom", "revolut", "payee-name", -1000, "bank-labelled"],
    ["2026-05-12", "hey", "Revolut", "", "", -250, "bank-unknown"],
    ["2026-05-15", "", "Finom", "sparkasse", "set", -300.5, "bank-set"],
    ["2026-05-20", "Synthetic salary top-up", "Finom", "n26", "rule", -40, "bank-draw"],
  ]);
  assert.equal(destinationLabel("n26"), "N26");
  assert.equal(destinationLabel("custom-bank"), "custom-bank");
});

test("the section is one plain table: date, note, from, to, amount and a total", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-05-21T12:00:00Z") });
  const markup = ownerWithdrawalsMarkup(entries, "2026-05", { monthView, statementLinks: new Map(), e: escapeHtml });
  assert.match(markup, /<h2 id="bk-owner-withdrawals-heading">Owner withdrawals<\/h2>\s*<div/, "no explanatory sub-line under the heading");
  assert.deepEqual([...markup.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((match) => match[1]).slice(0, 5), ["Date", "Note", "From", "To", "Amount"]);
  assert.doesNotMatch(markup, /Counterparty|VAT|Type|Category|Invoice|Money in|Money out|Grand total|Owner withdrawal · confirmed|>Synthetic Owner/);
  const body = [...markup.matchAll(/<tr data-[\s\S]*?<\/tr>/g)].map((match) => text(match[0]));
  assert.deepEqual(body, [
    "10 May savings Finom −€1,000.00",
    "12 May hey Revolut −€250.00",
    "15 May – Finom −€300.50",
    "20 May Synthetic salary top-up Finom −€40.00",
  ]);
  assert.equal(selected(markup, "bank-labelled"), "revolut");
  assert.equal(selected(markup, "bank-unknown"), "", "an unknown destination reads Unknown and can be set");
  assert.match(markup, /class="bk-inline-select bk-withdrawals__destination is-unknown"\s+data-withdrawal-destination="bank-unknown"/);
  assert.match(markup, /<option value="" selected>Unknown<\/option>/);
  assert.equal(selected(markup, "bank-set"), "sparkasse");
  assert.equal(selected(markup, "bank-draw"), "n26", "a ledger withdrawal takes the destination of its paired bank line");
  assert.match(markup, /title="From the payee name on the bank statement"/);
  assert.match(markup, /data-open-tx="synthetic-draw"/, "a ledger withdrawal still opens its transaction");
  assert.equal(text(markup.match(/<tfoot>[\s\S]*<\/tfoot>/)[0]), "Total −€1,590.50");
});

test("a withdrawal with no matched bank line says Unknown without offering a setter, and foreign rows stay out of the total", () => {
  const usd = { ...draw, id: "synthetic-usd-draw", amount: "70.00", currency: "USD" };
  const markup = withdrawalsTableMarkup([draw, usd], { monthView: { rows: [] }, statementLinks: new Map(), e: escapeHtml });
  assert.doesNotMatch(markup, /<select/);
  assert.equal((markup.match(/class="bk-withdrawals__unknown"/g) || []).length, 2);
  assert.match(markup, /−\$70\.00/);
  assert.equal(text(markup.match(/<tfoot>[\s\S]*<\/tfoot>/)[0]), "Total 1 without EUR value not included −€40.00");
  assert.match(ownerWithdrawalsMarkup([], "2026-05", { e: escapeHtml }), /No owner withdrawals recorded for this month\./);
  assert.equal(ownerWithdrawalsMarkup(entries, "2026", { e: escapeHtml }), "", "the section is specific to a selected month");
});

test("choosing a destination saves it for that bank line and reloads the month", async () => {
  const calls = [];
  const status = { textContent: "" };
  const select = { value: "n26", disabled: false, dataset: { withdrawalDestination: "bank-unknown" } };
  let reloaded = 0;
  await saveWithdrawalDestination(select, {
    request: async (url, options) => { calls.push([url, options.method, JSON.parse(options.body)]); assert.equal(select.disabled, true); },
    workApiUrl: (path) => `https://work.example${path}`, status, done: () => { reloaded += 1; },
  });
  assert.deepEqual(calls, [["https://work.example/api/reconcile/withdrawal-destination", "PUT", { bankKey: "bank-unknown", destination: "n26" }]]);
  assert.equal(status.textContent, "Withdrawal destination set to N26.");
  assert.equal(reloaded, 1);
  assert.equal(select.disabled, false);

  select.value = "";
  await assert.rejects(saveWithdrawalDestination(select, {
    request: async () => { throw new Error("month unavailable"); }, workApiUrl: (path) => path, status, done: () => { reloaded += 1; },
  }), /month unavailable/);
  assert.equal(select.disabled, false, "a failed save leaves the control usable");
  assert.equal(reloaded, 1);
});

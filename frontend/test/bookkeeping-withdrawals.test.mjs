import assert from "node:assert/strict";
import { test } from "node:test";
import { monthlyLedgerEntries } from "../src/surfaces/finance/bookkeeping-vat.js";
import { destinationLabel } from "../src/surfaces/finance/bookkeeping-withdrawals.js";

test("owner movements stay in reconciliation and out of every bookkeeping lens", () => {
  const entries = [{ id: "bank", line: "owner-pay" }, { id: "draw", category: "Owner pay", ownerPayType: "draw" }, { id: "sale" }];
  for (const lens of ["2043-02", "2043", "all"]) {
    assert.deepEqual(monthlyLedgerEntries(entries, lens, new Map()), [entries[2]]);
  }
  assert.equal(destinationLabel("revolut"), "Revolut");
  assert.equal(entries.length, 3);
});

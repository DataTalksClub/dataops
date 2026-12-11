import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { getClient } from "../src/db/client";
import { createUserWithId } from "../src/db/users";
import { getBookkeepingItem, putBookkeepingItem } from "../src/db/bookkeeping";
import { createInvoice } from "../src/invoices/store";
import type { Invoice } from "../src/invoices/model";
import { deriveEurComponents, validateEurComponents, withConsistentEurComponents } from "../src/invoices/eurComponents";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { TABLE_BOOKKEEPING } from "../src/db/tableNames";
import { reopenMonth } from "../src/reconcile/monthService";
import { correctLedgerEurComponents } from "../src/reconcile/eurComponentCorrection";
import { handleReconcileRoutes } from "../src/routes/reconcile";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";

// Synthetic stand-ins for the three affected rows: USD invoice, verified EUR cash, stale indicative components.
const CASES = [
  { name: "Synthetic AWS A", amount: "518.02", net: "435.31", vat: "82.71", cash: "461.86", staleGross: "480.10", staleNet: "403.45", staleVat: "76.65" },
  { name: "Synthetic AWS B", amount: "74.71", net: "62.78", vat: "11.93", cash: "66.61", staleGross: "69.10", staleNet: "58.07", staleVat: "11.03" },
  { name: "Synthetic Cloud C", amount: "51.89", net: "43.61", vat: "8.28", cash: "46.05", staleGross: "48.00", staleNet: "40.34", staleVat: "7.66" },
];
const PERIOD = "2026-11";
const ADMIN = "eur-component-admin";

describe("EUR component derivation", () => {
  for (const c of CASES) {
    it(`${c.name}: components follow the verified payment to the cent`, () => {
      const derived = deriveEurComponents({ amount: c.amount, amountEur: c.cash, netAmount: c.net, vatAmount: c.vat });
      assert.ok(derived.ok);
      if (!derived.ok) return;
      assert.equal(derived.components.grossAmountEur, c.cash);
      const sum = Math.round(Number(derived.components.netAmountEur) * 100) + Math.round(Number(derived.components.vatAmountEur) * 100);
      assert.equal(sum, Math.round(Number(c.cash) * 100));
      assert.deepEqual(deriveEurComponents({ amount: c.amount, amountEur: c.cash, netAmount: c.net, vatAmount: c.vat }), derived);
    });
    it(`${c.name}: standard payment-rate confirmation replaces stale indicative components`, () => {
      const fields = withConsistentEurComponents({ amount: c.amount, currency: "USD", netAmount: c.net, vatAmount: c.vat, amountEur: c.cash,
        grossAmountEur: c.staleGross, netAmountEur: c.staleNet, vatAmountEur: c.staleVat });
      assert.equal(fields.grossAmountEur, c.cash);
      assert.notEqual(fields.netAmountEur, c.staleNet);
      assert.notEqual(fields.vatAmountEur, c.staleVat);
    });
  }
  it("rejects invalid components, a wrong gross and unrelated tax treatment", () => {
    const f = { amount: "100.00", amountEur: "90.00", netAmount: "80.00", vatAmount: "20.00" };
    assert.deepEqual(validateEurComponents(f, { grossAmountEur: "90.00", vatAmountEur: "18.00", netAmountEur: "72.00" }), []);
    assert.ok(validateEurComponents(f, { grossAmountEur: "89.99" }).length);
    assert.ok(validateEurComponents(f, { vatAmountEur: "-1.00" }).length);
    assert.ok(validateEurComponents(f, { vatAmountEur: "18.005" }).length);
    assert.ok(validateEurComponents(f, { vatAmountEur: "30.00" }).length);
    assert.ok(validateEurComponents(f, { netAmountEur: "72.00", vatAmountEur: "18.01" }).length);
    assert.ok(validateEurComponents(f, { bogus: "1.00" }).length);
    assert.ok(validateEurComponents({ amount: "100.00", amountEur: "90.00" }, { vatAmountEur: "1.00" }).length);
  });
  it("leaves EUR rows without a conversion untouched", () => {
    const fields = { currency: "EUR", amount: "10.00" };
    assert.equal(withConsistentEurComponents(fields), fields);
  });
});

describe("ledger EUR component correction", () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    await createUserWithId(client, ADMIN, { name: "EUR admin", email: "eur-admin@datatalks.club", role: "admin" });
  });
  after(async () => { await stopLocal(); });

  const seed = async (c: typeof CASES[number], index: number) => {
    const id = `${String(index).padStart(2, "0")}`.repeat(32);
    const now = new Date().toISOString();
    const invoice: Invoice = {
      id, revision: 2, status: "confirmed", confirmedRevision: 2,
      fields: { amount: c.amount, currency: "USD", amountEur: c.cash, paidDate: "2026-11-10", transactionDate: "2026-11-02" },
      extraction: { method: "manual", evidence: [], issues: [] }, source: { intakeItemIds: [], artifactId: `a${id}`, checksum: "sha256:x" },
      destinations: { dropbox: { state: "verified", operationId: "d" }, sheets: { state: "verified", operationId: "s" } },
      audit: [], createdAt: now, updatedAt: now,
    };
    await createInvoice(client, invoice);
    const ledger = await putBookkeepingItem(client, "bookkeeping", {
      id, transactionDate: "2026-11-02", paidDate: "2026-11-10", counterparty: c.name, description: "Synthetic hosting", entryType: "expense",
      amount: c.amount, currency: "USD", amountEur: c.cash, netAmount: c.net, vatAmount: c.vat, vatCurrency: "USD",
      grossAmountEur: c.staleGross, netAmountEur: c.staleNet, vatAmountEur: c.staleVat, sourceType: "invoice", sourceKey: id, invoiceId: id,
    }, `invoice#${id}`);
    return ledger.item;
  };

  it("previews, applies with a lock and audit, preserves protected fields, reads back, and is idempotent", async () => {
    for (const [index, c] of CASES.entries()) {
      const row = await seed(c, index + 1);
      const id = String(row.id);
      const preview = await correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "stale indicative components", proof: "synthetic-bank-proof", confirm: false });
      assert.equal(preview.mode, "dry-run");
      assert.equal(preview.proposed.grossAmountEur, c.cash);
      assert.equal((await getBookkeepingItem(client, "bookkeeping", id))?.grossAmountEur, c.staleGross);

      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: true }), /expectedUpdatedAt/);
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: true, expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }), /changed since the preview/);
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "", confirm: false }), /proof is required/);
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: false, components: { grossAmountEur: "1.00" } }), /Invalid components/);

      const applied = await correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "stale indicative components", proof: "synthetic-bank-proof", confirm: true, expectedUpdatedAt: preview.expectedUpdatedAt });
      assert.equal(applied.mode, "corrected");
      assert.equal(applied.readback?.eur, Number(c.cash));
      const after = (await getBookkeepingItem(client, "bookkeeping", id))!;
      assert.equal(after.grossAmountEur, c.cash);
      assert.equal(after.amount, c.amount);
      assert.equal(after.amountEur, c.cash);
      assert.equal(after.invoiceId, id);
      assert.equal((after.audit as Array<Record<string, unknown>>).at(-1)?.action, "eur-components-corrected");
      assert.equal((await correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "again", proof: "p", confirm: true, expectedUpdatedAt: String(after.updatedAt) })).mode, "no-change");
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: true, expectedUpdatedAt: preview.expectedUpdatedAt }), /changed since the preview/);
    }
  });

  it("refuses a closed month, non-invoice rows and wrong periods; the route exposes the preview", async () => {
    const row = await seed({ ...CASES[0], name: "Synthetic Locked" }, 9);
    const id = String(row.id);
    const now = new Date().toISOString();
    const key = { PK: `RECONCILE-MONTH#${PERIOD}`, SK: `RECONCILE-MONTH#${PERIOD}` };
    await client.send(new PutCommand({ TableName: TABLE_BOOKKEEPING, Item: { ...key, id: PERIOD, recordType: "reconcile-month", period: PERIOD, state: "closed",
      closed: { by: ADMIN, at: now }, decisions: { pairs: [], rejected: [], exceptions: {}, proofs: {} }, log: [], version: 1, createdAt: now, updatedAt: now } }));
    const preview = await correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: false });
    assert.deepEqual(preview.holds, [`month ${PERIOD} is closed`]);
    await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: true, expectedUpdatedAt: preview.expectedUpdatedAt }), /is closed/);
    await reopenMonth(client, PERIOD, ADMIN, "synthetic test reopen");
    await assert.rejects(() => correctLedgerEurComponents(client, "2026-10", ADMIN, id, { reason: "r", proof: "p", confirm: false }), /not in 2026-10/);
    const plain = (await putBookkeepingItem(client, "bookkeeping", { transactionDate: "2026-11-03", counterparty: "Plain", description: "x", entryType: "expense", amount: "1.00", currency: "USD" })).item;
    await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, String(plain.id), { reason: "r", proof: "p", confirm: false }), /not a published invoice row/);
    const path = `/api/reconcile/months/${PERIOD}/correct-eur-components`;
    const response = await handleReconcileRoutes(path, "POST", { httpMethod: "POST", path, headers: { "x-user-id": ADMIN }, body: JSON.stringify({ transactionId: id, reason: "r", proof: "p" }), queryStringParameters: null }, client);
    assert.equal(response?.statusCode, 200, response?.body);
    assert.equal(JSON.parse(response!.body).mode, "dry-run");
  });
});

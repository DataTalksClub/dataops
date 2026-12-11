import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { PutCommand, TransactWriteCommand, type DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

import { getClient } from "../src/db/client";
import { createUserWithId } from "../src/db/users";
import { getBookkeepingItem, putBookkeepingItem, updateBookkeepingTransaction } from "../src/db/bookkeeping";
import { toEntry } from "../src/finance/summary";
import { createInvoice } from "../src/invoices/store";
import type { Invoice } from "../src/invoices/model";
import { deriveEurComponents, validateEurComponents, withConsistentEurComponents } from "../src/invoices/eurComponents";
import { TABLE_BOOKKEEPING } from "../src/db/tableNames";
import { getMonth, MonthClosedError, MonthConflictError, reopenMonth } from "../src/reconcile/monthService";
import { correctLedgerEurComponents } from "../src/reconcile/eurComponentCorrection";
import { handleBookkeepingTransactionRoutes } from "../src/routes/bookkeepingTransactions";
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

const interceptNextTransactWrite = <T>(
  client: DynamoDBDocumentClient,
  onTransact: (command: TransactWriteCommand, realSend: DynamoDBDocumentClient["send"]) => Promise<T>,
) => {
  const realSend = client.send.bind(client);
  let intercepted = false;
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop === "send") {
        return async (command: unknown) => {
          if (!intercepted && command instanceof TransactWriteCommand) {
            intercepted = true;
            return onTransact(command, realSend);
          }
          return realSend(command as Parameters<DynamoDBDocumentClient["send"]>[0]);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
};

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
    it(`${c.name}: helper replaces stale indicative components`, () => {
      const fields = withConsistentEurComponents({
        amount: c.amount, currency: "USD", netAmount: c.net, vatAmount: c.vat, amountEur: c.cash,
        grossAmountEur: c.staleGross, netAmountEur: c.staleNet, vatAmountEur: c.staleVat,
      });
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
  it("leaves EUR rows without a conversion or without EUR component fields untouched", () => {
    const fields = { currency: "EUR", amount: "10.00" };
    assert.equal(withConsistentEurComponents(fields), fields);
    const nativeEurWithBooked = { currency: "EUR", amount: "10.00", amountEur: "10.00" };
    assert.equal(withConsistentEurComponents(nativeEurWithBooked), nativeEurWithBooked);
  });
});

describe("ledger EUR component correction and standard rate confirmation", () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    client = await getClient(await startLocal());
    await createTables(client);
    await createUserWithId(client, ADMIN, { name: "EUR admin", email: "eur-admin@datatalks.club", role: "admin" });
  });
  after(async () => { await stopLocal(); });

  const seed = async (c: typeof CASES[number], index: number, overrides: Record<string, unknown> = {}) => {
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
      ...overrides,
    }, `invoice#${id}`);
    return ledger.item;
  };

  const writeMonthDirect = async (period: string, state: "open" | "closed", version: number, log: Array<Record<string, unknown>> = []) => {
    const now = new Date().toISOString();
    const key = { PK: `RECONCILE-MONTH#${period}`, SK: `RECONCILE-MONTH#${period}` };
    await client.send(new PutCommand({
      TableName: TABLE_BOOKKEEPING,
      Item: {
        ...key,
        id: period,
        recordType: "reconcile-month",
        period,
        state,
        ...(state === "closed" ? { closed: { by: ADMIN, at: now } } : {}),
        decisions: { pairs: [], rejected: [], exceptions: {}, proofs: {} },
        log,
        version,
        createdAt: now,
        updatedAt: now,
      },
    }));
  };

  it("previews, applies row + audit + open-month log in one atomic transaction, preserves protected fields, reads back, and is idempotent", async () => {
    for (const [index, c] of CASES.entries()) {
      const row = await seed(c, index + 1);
      const id = String(row.id);
      const preview = await correctLedgerEurComponents(client, PERIOD, ADMIN, id, {
        reason: "stale indicative components", proof: "synthetic-bank-proof", confirm: false,
      });
      assert.equal(preview.mode, "dry-run");
      assert.equal(preview.proposed.grossAmountEur, c.cash);
      assert.equal((await getBookkeepingItem(client, "bookkeeping", id))?.grossAmountEur, c.staleGross);

      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: true }), /expectedUpdatedAt/);
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: true, expectedUpdatedAt: "2020-01-01T00:00:00.000Z" }), /changed since the preview/);
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "", confirm: false }), /proof is required/);
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, { reason: "r", proof: "p", confirm: false, components: { grossAmountEur: "1.00" } }), /Invalid components/);

      const monthBefore = await getMonth(client, PERIOD);
      let capturedTransact: TransactWriteCommand | undefined;
      let directMonthPuts = 0;
      const realSend = client.send.bind(client);
      const spyClient = new Proxy(client, {
        get(target, prop, receiver) {
          if (prop === "send") {
            return async (command: unknown) => {
              if (command instanceof TransactWriteCommand) capturedTransact = command;
              if (command instanceof PutCommand && String(command.input.Item?.PK || "") === `RECONCILE-MONTH#${PERIOD}` && !capturedTransact) {
                directMonthPuts += 1;
              }
              return realSend(command as Parameters<DynamoDBDocumentClient["send"]>[0]);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      const applied = await correctLedgerEurComponents(spyClient, PERIOD, ADMIN, id, {
        reason: "stale indicative components",
        proof: "synthetic-bank-proof",
        confirm: true,
        expectedUpdatedAt: preview.expectedUpdatedAt,
      });
      assert.equal(applied.mode, "corrected");
      assert.equal(applied.readback?.eur, Number(c.cash));
      assert.equal(directMonthPuts, 0);
      assert.ok(capturedTransact, "expected TransactWriteCommand");
      const items = capturedTransact!.input.TransactItems || [];
      assert.ok(items.some((item) => item.Update?.Key?.PK === `BOOKKEEPING#${id}` && item.Update.ConditionExpression?.includes("updatedAt = :expected")));
      assert.ok(items.some((item) => String(item.Put?.Item?.PK || "") === `BOOKKEEPING_AUDIT#${id}`));
      const monthPut = items.find((item) => String(item.Put?.Item?.PK || "") === `RECONCILE-MONTH#${PERIOD}`);
      assert.ok(monthPut?.Put, "month audit log write must be in the same TransactWriteCommand");
      if (monthBefore.version === 0) {
        assert.equal(monthPut!.Put!.ConditionExpression, "attribute_not_exists(PK)");
      } else {
        assert.equal(monthPut!.Put!.ConditionExpression, "#version = :version AND #state = :open");
        assert.equal(monthPut!.Put!.ExpressionAttributeValues?.[":version"], monthBefore.version);
        assert.equal(monthPut!.Put!.ExpressionAttributeValues?.[":open"], "open");
      }

      const after = (await getBookkeepingItem(client, "bookkeeping", id))!;
      assert.equal(after.grossAmountEur, c.cash);
      assert.equal(after.amount, c.amount);
      assert.equal(after.amountEur, c.cash);
      assert.equal(after.invoiceId, id);
      assert.equal((after.audit as Array<Record<string, unknown>>).at(-1)?.action, "eur-components-corrected");
      const monthAfter = await getMonth(client, PERIOD);
      assert.equal(monthAfter.version, monthBefore.version + 1);
      assert.equal(monthAfter.log.at(-1)?.action, "correct-eur-components");
      assert.equal(monthAfter.log.at(-1)?.detail.transactionId, id);

      assert.equal((await correctLedgerEurComponents(client, PERIOD, ADMIN, id, {
        reason: "again", proof: "p", confirm: true, expectedUpdatedAt: String(after.updatedAt),
      })).mode, "no-change");
      await assert.rejects(() => correctLedgerEurComponents(client, PERIOD, ADMIN, id, {
        reason: "r", proof: "p", confirm: true, expectedUpdatedAt: preview.expectedUpdatedAt,
      }), /changed since the preview/);
    }
  });

  it("preserves consistent state across concurrent month close, concurrent row conflict, and transaction failure", async () => {
    const racePeriodUninit = "2026-08";
    const rowUninit = await seed({ ...CASES[0], name: "Synthetic Concurrent Close Uninit" }, 11, {
      transactionDate: "2026-08-02", paidDate: "2026-08-10",
    });
    const idUninit = String(rowUninit.id);
    const previewUninit = await correctLedgerEurComponents(client, racePeriodUninit, ADMIN, idUninit, {
      reason: "race check", proof: "synthetic-proof", confirm: false,
    });
    const racedCloseFromZero = interceptNextTransactWrite(client, async (command, realSend) => {
      await writeMonthDirect(racePeriodUninit, "closed", 1, [{ at: new Date().toISOString(), by: ADMIN, action: "close", detail: {} }]);
      return realSend(command);
    });
    await assert.rejects(
      () => correctLedgerEurComponents(racedCloseFromZero, racePeriodUninit, ADMIN, idUninit, {
        reason: "race check", proof: "synthetic-proof", confirm: true, expectedUpdatedAt: previewUninit.expectedUpdatedAt,
      }),
      (err: unknown) => err instanceof MonthClosedError && err.statusCode === 409,
    );
    const afterUninit = (await getBookkeepingItem(client, "bookkeeping", idUninit))!;
    assert.equal(afterUninit.grossAmountEur, CASES[0].staleGross);
    assert.equal(afterUninit.netAmountEur, CASES[0].staleNet);
    assert.equal(afterUninit.vatAmountEur, CASES[0].staleVat);
    assert.equal(afterUninit.updatedAt, rowUninit.updatedAt);
    assert.equal(afterUninit.audit, undefined);
    const closedUninitMonth = await getMonth(client, racePeriodUninit);
    assert.equal(closedUninitMonth.state, "closed");
    assert.equal(closedUninitMonth.version, 1);
    assert.equal(closedUninitMonth.log.some((entry) => entry.action === "correct-eur-components"), false);

    // 1b. Concurrent month close when month record already existed as open (version >= 1).
    const racePeriodExisting = "2026-09";
    await writeMonthDirect(racePeriodExisting, "open", 3, [{ at: "2026-09-15T00:00:00.000Z", by: ADMIN, action: "reopen", detail: { reason: "test" } }]);
    const rowClose = await seed({ ...CASES[1], name: "Synthetic Concurrent Close Open" }, 12, {
      transactionDate: "2026-09-02", paidDate: "2026-09-10",
    });
    const idClose = String(rowClose.id);
    const previewClose = await correctLedgerEurComponents(client, racePeriodExisting, ADMIN, idClose, {
      reason: "race check", proof: "synthetic-proof", confirm: false,
    });
    const racedCloseClient = interceptNextTransactWrite(client, async (command, realSend) => {
      await writeMonthDirect(racePeriodExisting, "closed", 4, [
        { at: "2026-09-15T00:00:00.000Z", by: ADMIN, action: "reopen", detail: { reason: "test" } },
        { at: "2026-09-30T23:59:59.000Z", by: ADMIN, action: "close", detail: {} },
      ]);
      return realSend(command);
    });
    await assert.rejects(
      () => correctLedgerEurComponents(racedCloseClient, racePeriodExisting, ADMIN, idClose, {
        reason: "race check", proof: "synthetic-proof", confirm: true, expectedUpdatedAt: previewClose.expectedUpdatedAt,
      }),
      (err: unknown) => err instanceof MonthClosedError && err.statusCode === 409,
    );
    const afterCloseRace = (await getBookkeepingItem(client, "bookkeeping", idClose))!;
    assert.equal(afterCloseRace.grossAmountEur, CASES[1].staleGross);
    assert.equal(afterCloseRace.netAmountEur, CASES[1].staleNet);
    assert.equal(afterCloseRace.vatAmountEur, CASES[1].staleVat);
    assert.equal(afterCloseRace.updatedAt, rowClose.updatedAt);
    assert.equal(afterCloseRace.audit, undefined);
    const closedExistingMonth = await getMonth(client, racePeriodExisting);
    assert.equal(closedExistingMonth.state, "closed");
    assert.equal(closedExistingMonth.version, 4);
    assert.equal(closedExistingMonth.log.some((entry) => entry.action === "correct-eur-components"), false);

    // 2. Concurrent ledger row conflict after initial preview/read: neither EUR components nor month log change.
    const conflictPeriod = "2026-07";
    await writeMonthDirect(conflictPeriod, "open", 2, []);
    const rowConflict = await seed({ ...CASES[2], name: "Synthetic Row Conflict" }, 13, {
      transactionDate: "2026-07-02", paidDate: "2026-07-10",
    });
    const idConflict = String(rowConflict.id);
    const previewConflict = await correctLedgerEurComponents(client, conflictPeriod, ADMIN, idConflict, {
      reason: "row conflict check", proof: "synthetic-proof", confirm: false,
    });
    const racedRowClient = interceptNextTransactWrite(client, async (command, realSend) => {
      await updateBookkeepingTransaction(client, idConflict, String(rowConflict.updatedAt), {
        comment: "concurrent operator note",
      });
      return realSend(command);
    });
    await assert.rejects(
      () => correctLedgerEurComponents(racedRowClient, conflictPeriod, ADMIN, idConflict, {
        reason: "row conflict check", proof: "synthetic-proof", confirm: true, expectedUpdatedAt: previewConflict.expectedUpdatedAt,
      }),
      (err: unknown) => (err as { statusCode?: number }).statusCode === 409 && /claimed or changed/.test((err as Error).message),
    );
    const afterRowConflict = (await getBookkeepingItem(client, "bookkeeping", idConflict))!;
    assert.equal(afterRowConflict.comment, "concurrent operator note");
    assert.equal(afterRowConflict.grossAmountEur, CASES[2].staleGross);
    assert.equal(afterRowConflict.netAmountEur, CASES[2].staleNet);
    assert.equal(afterRowConflict.vatAmountEur, CASES[2].staleVat);
    assert.equal(afterRowConflict.audit, undefined);
    const monthAfterRowConflict = await getMonth(client, conflictPeriod);
    assert.equal(monthAfterRowConflict.version, 2);
    assert.equal(monthAfterRowConflict.log.length, 0);

    // 3. Transaction failure: simulated DynamoDB TransactWriteCommand failure leaves both row and month untouched.
    const failClient = interceptNextTransactWrite(client, async () => {
      const failure = new Error("Simulated DynamoDB transaction failure");
      failure.name = "InternalServerError";
      throw failure;
    });
    const latestPreview = await correctLedgerEurComponents(client, conflictPeriod, ADMIN, idConflict, {
      reason: "tx failure check", proof: "synthetic-proof", confirm: false,
    });
    await assert.rejects(
      () => correctLedgerEurComponents(failClient, conflictPeriod, ADMIN, idConflict, {
        reason: "tx failure check", proof: "synthetic-proof", confirm: true, expectedUpdatedAt: latestPreview.expectedUpdatedAt,
      }),
      /Simulated DynamoDB transaction failure/,
    );
    const afterTxFail = (await getBookkeepingItem(client, "bookkeeping", idConflict))!;
    assert.equal(afterTxFail.updatedAt, latestPreview.expectedUpdatedAt);
    assert.equal(afterTxFail.comment, "concurrent operator note");
    assert.equal(afterTxFail.grossAmountEur, CASES[2].staleGross);
    assert.equal(afterTxFail.netAmountEur, CASES[2].staleNet);
    assert.equal(afterTxFail.vatAmountEur, CASES[2].staleVat);
    assert.equal(afterTxFail.audit, undefined);
    const monthAfterTxFail = await getMonth(client, conflictPeriod);
    assert.equal(monthAfterTxFail.version, 2);
    assert.equal(monthAfterTxFail.log.length, 0);

    // 4. Concurrent open-month version bump: aborts with MonthConflictError (409) without mutating ledger row.
    const racedMonthVersionClient = interceptNextTransactWrite(client, async (command, realSend) => {
      await writeMonthDirect(conflictPeriod, "open", 3, [
        { at: "2026-07-11T00:00:00.000Z", by: ADMIN, action: "summary", detail: {} },
      ]);
      return realSend(command);
    });
    await assert.rejects(
      () => correctLedgerEurComponents(racedMonthVersionClient, conflictPeriod, ADMIN, idConflict, {
        reason: "month cas check", proof: "synthetic-proof", confirm: true, expectedUpdatedAt: latestPreview.expectedUpdatedAt,
      }),
      (err: unknown) => err instanceof MonthConflictError && err.statusCode === 409,
    );
    const afterMonthConflict = (await getBookkeepingItem(client, "bookkeeping", idConflict))!;
    assert.equal(afterMonthConflict.updatedAt, latestPreview.expectedUpdatedAt);
    assert.equal(afterMonthConflict.grossAmountEur, CASES[2].staleGross);
    const monthAfterVersionConflict = await getMonth(client, conflictPeriod);
    assert.equal(monthAfterVersionConflict.version, 3);
    assert.equal(monthAfterVersionConflict.log.some((entry) => entry.action === "correct-eur-components"), false);
  });

  it("refuses a closed month, non-invoice rows and wrong periods; the route exposes the preview", async () => {
    const row = await seed({ ...CASES[0], name: "Synthetic Locked" }, 9);
    const id = String(row.id);
    await writeMonthDirect(PERIOD, "closed", 10);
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

  it("recomputes gross/net/VAT EUR components with identical rounding on normal bookkeeping amountEur/rateSource confirmation and preserves unrelated fields", async () => {
    for (const [index, c] of CASES.entries()) {
      const id = `confirm-${index + 1}-${"a".repeat(54)}`.slice(0, 64);
      await putBookkeepingItem(client, "bookkeeping", {
        id,
        transactionDate: "2026-11-02",
        paidDate: "2026-11-10",
        counterparty: c.name,
        description: "Synthetic cloud infrastructure",
        entryType: "expense",
        category: "Infrastructure",
        subtype: "Subscription",
        period: "Monthly",
        comment: "Keep this unrelated operator note",
        statementRef: `stmt-ref-${index + 1}`,
        amount: c.amount,
        currency: "USD",
        netAmount: c.net,
        vatAmount: c.vat,
        vatCurrency: "USD",
        vatRate: "19",
        reverseCharge: false,
        grossAmountEur: c.staleGross,
        netAmountEur: c.staleNet,
        vatAmountEur: c.staleVat,
        exchangeRate: "1.0789",
        exchangeRateDate: "2026-11-02",
        exchangeRateSource: "ecb",
        sourceType: "invoice",
        sourceKey: id,
        invoiceId: id,
        documentArtifactId: `artifact-${id}`,
        externalReferences: { dropbox: { state: "verified", operationId: "dbx" } },
      });

      const expected = deriveEurComponents({ amount: c.amount, amountEur: c.cash, netAmount: c.net, vatAmount: c.vat });
      assert.ok(expected.ok);
      if (!expected.ok) return;

      const routePath = `/api/bookkeeping/transactions/${id}`;
      const response = await handleBookkeepingTransactionRoutes(
        routePath,
        "PUT",
        {
          httpMethod: "PUT",
          path: routePath,
          headers: { "x-user-id": "synthetic-finance-operator" },
          body: JSON.stringify({ amountEur: c.cash, rateSource: "Revolut settled 2026-11-10" }),
          queryStringParameters: null,
        },
        client,
      );
      assert.equal(response?.statusCode, 200, response?.body);
      const body = JSON.parse(response!.body);
      assert.equal(body.amountEur, c.cash);
      assert.equal(body.rateSource, "Revolut settled 2026-11-10");
      assert.equal(body.grossAmountEur, expected.components.grossAmountEur);
      assert.equal(body.netAmountEur, expected.components.netAmountEur);
      assert.equal(body.vatAmountEur, expected.components.vatAmountEur);

      const stored = (await getBookkeepingItem(client, "bookkeeping", id))!;
      assert.equal(stored.grossAmountEur, expected.components.grossAmountEur);
      assert.equal(stored.netAmountEur, expected.components.netAmountEur);
      assert.equal(stored.vatAmountEur, expected.components.vatAmountEur);
      // Unrelated fields preserved byte-for-byte
      assert.equal(stored.amount, c.amount);
      assert.equal(stored.currency, "USD");
      assert.equal(stored.netAmount, c.net);
      assert.equal(stored.vatAmount, c.vat);
      assert.equal(stored.vatCurrency, "USD");
      assert.equal(stored.vatRate, "19");
      assert.equal(stored.reverseCharge, false);
      assert.equal(stored.category, "Infrastructure");
      assert.equal(stored.subtype, "Subscription");
      assert.equal(stored.period, "Monthly");
      assert.equal(stored.comment, "Keep this unrelated operator note");
      assert.equal(stored.statementRef, `stmt-ref-${index + 1}`);
      assert.equal(stored.invoiceId, id);
      assert.equal(stored.sourceType, "invoice");
      assert.equal(stored.sourceKey, id);
      assert.equal(stored.documentArtifactId, `artifact-${id}`);
      assert.deepEqual(stored.externalReferences, { dropbox: { state: "verified", operationId: "dbx" } });

      const lastAudit = (stored.audit as Array<Record<string, unknown>>).at(-1)!;
      assert.equal(lastAudit.action, "updated");
      assert.deepEqual(lastAudit.changes, {
        amountEur: { from: null, to: c.cash },
        rateSource: { from: null, to: "Revolut settled 2026-11-10" },
        grossAmountEur: { from: c.staleGross, to: expected.components.grossAmountEur },
        netAmountEur: { from: c.staleNet, to: expected.components.netAmountEur },
        vatAmountEur: { from: c.staleVat, to: expected.components.vatAmountEur },
      });

      const summaryEntry = toEntry({ ...stored, id: String(stored.id) }, () => null);
      assert.equal(summaryEntry?.eur, Number(c.cash));
      assert.equal(summaryEntry?.vatEur, Number(expected.components.vatAmountEur));
    }
  });

  it("handles legacy foreign-currency records on route confirmation without clobbering unrelated fields", async () => {
    // 1. Legacy record that already had amountEur set earlier while gross/net/VAT EUR stayed stale, re-confirmed via rateSource.
    const legacyStale = (await putBookkeepingItem(client, "bookkeeping", {
      transactionDate: "2026-10-04",
      paidDate: "2026-10-05",
      counterparty: "Synthetic Legacy Cloud",
      description: "Legacy USD bill with pre-existing amountEur",
      entryType: "expense",
      amount: "74.71",
      currency: "USD",
      amountEur: "66.61",
      netAmount: "62.78",
      vatAmount: "11.93",
      vatCurrency: "USD",
      grossAmountEur: "69.10",
      netAmountEur: "58.07",
      vatAmountEur: "11.03",
      comment: "Preserve legacy comment",
      category: "Cloud",
    })).item;

    // Editing an unrelated field alone leaves financial fields untouched.
    const noteRes = await handleBookkeepingTransactionRoutes(
      `/api/bookkeeping/transactions/${legacyStale.id}`,
      "PUT",
      {
        httpMethod: "PUT",
        path: `/api/bookkeeping/transactions/${legacyStale.id}`,
        headers: { "x-user-id": "synthetic-operator" },
        body: JSON.stringify({ comment: "Updated operator note only" }),
        queryStringParameters: null,
      },
      client,
    );
    assert.equal(noteRes?.statusCode, 200);
    assert.equal((await getBookkeepingItem(client, "bookkeeping", String(legacyStale.id)))?.grossAmountEur, "69.10");

    // Confirming rateSource/amountEur recomputes the stale components.
    const rateRes = await handleBookkeepingTransactionRoutes(
      `/api/bookkeeping/transactions/${legacyStale.id}`,
      "PUT",
      {
        httpMethod: "PUT",
        path: `/api/bookkeeping/transactions/${legacyStale.id}`,
        headers: { "x-user-id": "synthetic-operator" },
        body: JSON.stringify({ amountEur: "66.61", rateSource: "Verified bank statement 2026-10-05" }),
        queryStringParameters: null,
      },
      client,
    );
    assert.equal(rateRes?.statusCode, 200);
    const repairedLegacy = (await getBookkeepingItem(client, "bookkeeping", String(legacyStale.id)))!;
    const expectedB = deriveEurComponents({ amount: "74.71", amountEur: "66.61", netAmount: "62.78", vatAmount: "11.93" });
    assert.ok(expectedB.ok);
    if (!expectedB.ok) return;
    assert.equal(repairedLegacy.grossAmountEur, expectedB.components.grossAmountEur);
    assert.equal(repairedLegacy.netAmountEur, expectedB.components.netAmountEur);
    assert.equal(repairedLegacy.vatAmountEur, expectedB.components.vatAmountEur);
    assert.equal(repairedLegacy.comment, "Updated operator note only");
    assert.equal(repairedLegacy.category, "Cloud");

    // 2. Legacy partial record with vatAmount, null netAmount, and an orphan stale netAmountEur: removes orphan component and derives gross + VAT.
    const legacyPartial = (await putBookkeepingItem(client, "bookkeeping", {
      transactionDate: "2026-10-08",
      paidDate: "2026-10-09",
      counterparty: "Synthetic Partial Legacy",
      description: "Legacy row without netAmount",
      entryType: "expense",
      amount: "100.00",
      currency: "USD",
      netAmount: null,
      vatAmount: "20.00",
      vatCurrency: "USD",
      grossAmountEur: "95.00",
      netAmountEur: "76.00",
      vatAmountEur: "19.00",
      reverseCharge: true,
    })).item;
    const partialRes = await handleBookkeepingTransactionRoutes(
      `/api/bookkeeping/transactions/${legacyPartial.id}`,
      "PUT",
      {
        httpMethod: "PUT",
        path: `/api/bookkeeping/transactions/${legacyPartial.id}`,
        headers: { "x-user-id": "synthetic-operator" },
        body: JSON.stringify({ amountEur: "90.00", rateSource: "Bank FX 2026-10-09" }),
        queryStringParameters: null,
      },
      client,
    );
    assert.equal(partialRes?.statusCode, 200, partialRes?.body);
    const afterPartial = (await getBookkeepingItem(client, "bookkeeping", String(legacyPartial.id)))!;
    assert.equal(afterPartial.grossAmountEur, "90.00");
    assert.equal(afterPartial.vatAmountEur, "18.00");
    assert.equal(afterPartial.netAmountEur, undefined);
    assert.equal(afterPartial.reverseCharge, true);
  });
});

/**
 * Supported correction of the stored gross/net/VAT EUR components on a
 * published, invoice-linked ledger row. The bank-verified `amountEur`, the
 * original-currency amounts, dates, invoice link, source key, tax treatment and
 * payment proofs are never touched; only the three derived components move, with
 * a preview first, an optimistic lock, an audit entry and a month log entry.
 */
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { getBookkeepingItem, updateBookkeepingTransaction, BookkeepingItemLockedError } from "../db/bookkeeping";
import { toEntry } from "../finance/summary";
import { deriveEurComponents, EUR_COMPONENT_FIELDS, validateEurComponents, type EurComponentFields, type EurComponents } from "../invoices/eurComponents";
import { getInvoice } from "../invoices/store";
import { buildOpenMonthLogTransactItem, getMonth, MonthClosedError, MonthConflictError } from "./monthService";

const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const PROTECTED = ["amount", "currency", "amountEur", "netAmount", "vatAmount", "vatCurrency", "vatRate", "reverseCharge",
  "transactionDate", "paidDate", "invoiceId", "sourceKey", "sourceType", "counterparty", "statementRef", "rateSource"] as const;

export type CorrectEurComponentsResult = {
  mode: "dry-run" | "corrected" | "no-change";
  transactionId: string;
  period: string;
  expectedUpdatedAt: string;
  updatedAt: string;
  current: EurComponents;
  proposed: EurComponents;
  changes: Record<string, { from: string | null; to: string }>;
  holds: string[];
  readback?: { components: EurComponents; eur: number | null; vatEur: number | null; protectedFieldsUnchanged: true };
};

const stored = (row: Record<string, unknown>): EurComponents =>
  Object.fromEntries(EUR_COMPONENT_FIELDS.filter((name) => typeof row[name] === "string").map((name) => [name, String(row[name])]));

export async function correctLedgerEurComponents(
  client: DynamoDBDocumentClient,
  period: string,
  by: string,
  transactionId: string,
  input: { reason: string; proof: string; components?: Record<string, unknown>; expectedUpdatedAt?: string; confirm: boolean },
): Promise<CorrectEurComponentsResult> {
  const reason = input.reason.trim();
  const proof = input.proof.trim();
  if (!reason) throw fail(400, "reason is required");
  if (reason.length > 500) throw fail(400, "reason must be 500 characters or fewer");
  if (!proof) throw fail(400, "proof is required: name the bank payment evidence for the verified EUR amount");
  if (proof.length > 300) throw fail(400, "proof must be 300 characters or fewer");
  const month = await getMonth(client, period);
  const raw = await getBookkeepingItem(client, "bookkeeping", transactionId);
  if (!raw) throw fail(404, `Ledger row ${transactionId} not found`);
  const date = String(raw.paidDate || raw.transactionDate || "").slice(0, 10);
  if (!date.startsWith(`${period}-`)) throw fail(400, `Ledger row ${transactionId} is dated ${date}, not in ${period}`);
  if (raw.voidStatus === "voided") throw fail(409, `Ledger row ${transactionId} is voided`);
  if (raw.sourceType !== "invoice" || typeof raw.invoiceId !== "string" || !raw.invoiceId)
    throw fail(409, `Ledger row ${transactionId} is not a published invoice row`);
  const invoice = await getInvoice(client, raw.invoiceId);
  if (!invoice || invoice.status !== "confirmed") throw fail(409, `Linked invoice ${raw.invoiceId} is not confirmed`);
  if (!raw.paidDate) throw fail(409, "Ledger row has no payment date evidence");
  if (!raw.currency || raw.currency === "EUR") throw fail(409, "Only foreign-currency rows carry converted EUR components");
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== String(raw.updatedAt))
    throw fail(409, "Ledger row changed since the preview; read it again");
  if (input.confirm && !input.expectedUpdatedAt) throw fail(400, "expectedUpdatedAt from the preview is required to apply");

  const derived = deriveEurComponents(raw as EurComponentFields);
  if (!derived.ok) throw fail(400, derived.error);
  const supplied = input.components ?? {};
  const problems = validateEurComponents(raw as EurComponentFields, supplied);
  if (problems.length) throw fail(400, `Invalid components: ${problems.join("; ")}`);
  const proposed: EurComponents = { ...derived.components, ...Object.fromEntries(Object.entries(supplied)) as EurComponents };
  const current = stored(raw);
  const changes: CorrectEurComponentsResult["changes"] = {};
  for (const name of EUR_COMPONENT_FIELDS) {
    const to = proposed[name];
    if (to !== undefined && to !== current[name]) changes[name] = { from: current[name] ?? null, to };
  }
  const stale = EUR_COMPONENT_FIELDS.filter((name) => proposed[name] === undefined && current[name] !== undefined);
  if (stale.length) throw fail(409, `${stale.join(", ")} has no original-currency counterpart; tax treatment is not changed`);
  const holds = month.state === "closed" ? [`month ${period} is closed`] : [];
  const base = { transactionId, period, expectedUpdatedAt: String(raw.updatedAt), updatedAt: String(raw.updatedAt), current, proposed, changes, holds };
  if (!Object.keys(changes).length) return { mode: "no-change", ...base };
  if (!input.confirm) return { mode: "dry-run", ...base };
  if (month.state === "closed") throw new MonthClosedError(period);

  const at = new Date().toISOString();
  const audit = [...(Array.isArray(raw.audit) ? raw.audit : []), {
    action: "eur-components-corrected", actor: by, at, period, reason, proof, changes,
  }].slice(-100);
  const monthLogItem = buildOpenMonthLogTransactItem(
    month,
    by,
    "correct-eur-components",
    { transactionId, reason, proof, changes, correctedAt: at },
    at,
  );
  try {
    await updateBookkeepingTransaction(
      client,
      transactionId,
      String(raw.updatedAt),
      { ...Object.fromEntries(Object.entries(changes).map(([name, change]) => [name, change.to])), audit },
      "active",
      undefined,
      [monthLogItem],
    );
  } catch (error) {
    if (error instanceof BookkeepingItemLockedError) {
      const [latestMonth, latestRow] = await Promise.all([
        getMonth(client, period),
        getBookkeepingItem(client, "bookkeeping", transactionId),
      ]);
      if (latestMonth.state === "closed") throw new MonthClosedError(period);
      if (!latestRow || String(latestRow.updatedAt) !== String(raw.updatedAt) || latestRow.voidStatus === "voided") {
        throw fail(409, `Ledger row ${transactionId} is claimed or changed; read it again`);
      }
      if (latestMonth.version !== month.version) throw new MonthConflictError();
      throw fail(409, `Ledger row ${transactionId} is claimed or changed; read it again`);
    }
    throw error;
  }
  const [after, afterMonth] = await Promise.all([
    getBookkeepingItem(client, "bookkeeping", transactionId),
    getMonth(client, period),
  ]);
  if (!after) throw fail(500, "Read-back failed: ledger row missing after correction");
  for (const name of PROTECTED) if (JSON.stringify(after[name]) !== JSON.stringify(raw[name])) throw fail(500, `Read-back failed: ${name} changed`);
  const readbackComponents = stored(after);
  for (const name of EUR_COMPONENT_FIELDS) if (readbackComponents[name] !== proposed[name]) throw fail(500, `Read-back failed: ${name} was not stored`);
  if (!afterMonth.log.some((entry) => entry.action === "correct-eur-components" && entry.detail.transactionId === transactionId && entry.detail.correctedAt === at))
    throw fail(500, "Read-back failed: month audit log entry missing after correction");
  const entry = toEntry({ ...after, id: String(after.id) }, () => null);
  return {
    mode: "corrected", ...base, updatedAt: String(after.updatedAt),
    readback: { components: readbackComponents, eur: entry?.eur ?? null, vatEur: entry?.vatEur ?? null, protectedFieldsUnchanged: true },
  };
}

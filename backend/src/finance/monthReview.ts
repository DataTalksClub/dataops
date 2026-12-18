/**
 * The review state of a bookkeeping month.
 *
 * Every row the Bookkeeping page shows for a month is pending, reviewed or
 * exempt. A row is reviewed only because a person marked it: `reviewedAt` and
 * `reviewedBy` on a posted transaction (set by the review action, or copied
 * from the verification when a forwarded invoice is verified and published),
 * or an evidenced unpaid/deferred decision recorded for an invoice draft in
 * that month. Nothing becomes reviewed on its own.
 *
 * The month's accountant outputs (CSV, copied table, snapshot, archive,
 * package) are refused while any row is pending review or unclassified;
 * `MonthNotReadyError` carries that refusal.
 *
 * Classified means what those outputs and the bookkeeping procedure need: an
 * expense has a Category. Income is classified by its direction, as the
 * category list covers expenses only, and a statement fee recorded as such
 * needs none. Type (`subtype`) never blocks: no report reads it and whole
 * kinds of purchase have never had one.
 *
 * Exempt rows never reach those outputs: tax and health-insurance payments
 * and owner withdrawals are settled privately and reported separately.
 * Statement lines recorded as bank fees, own-account transfers or the like
 * are not ledger transactions; the month's exception sign-off covers them.
 */
import { readTransactionAllocations } from "../bookkeepingAllocations";
import { isReportExemptTransaction } from "../db/bookkeeping";
import { missingEvidence, type Invoice } from "../invoices/model";
import type { MonthRow } from "../reconcile/month";
import { validUnpaidDisposition, type InvoiceDisposition } from "./accountantReadiness";
import { accountantCashDate } from "./accountantReport";

export type ReviewRowKind = "transaction" | "invoice-draft" | "statement-line";

export type ReviewRow = {
  /** The id the Bookkeeping table uses: a transaction id, `invoice-draft:<id>` or `statement:<bank key>`. */
  id: string;
  kind: ReviewRowKind;
  date: string;
  counterparty: string;
  amount: string;
  currency: string;
  review: "pending" | "reviewed" | "exempt";
  /** False when an expense that reaches the accountant has no category. */
  classified: boolean;
  reviewedBy?: string;
  reviewedAt?: string;
  /** An invoice draft reviewed as not paid in this month. */
  disposition?: InvoiceDisposition["kind"];
  /** Why an exempt row needs no review. */
  exempt?: string;
  /** What has to happen before a pending row can be marked reviewed; absent when it can be marked now. */
  needs?: string;
};

export type MonthReviewState = {
  period: string;
  rows: ReviewRow[];
  pending: number;
  unclassified: number;
  ready: boolean;
};

export type MonthReviewInput = {
  period: string;
  transactions: ReadonlyArray<Record<string, unknown>>;
  invoices: ReadonlyArray<Invoice>;
  monthRows: ReadonlyArray<MonthRow>;
  dispositions: Record<string, InvoiceDisposition>;
  /** Ledger rows reconciliation keeps out of the accountant outputs (own-account transfers, owner withdrawals, tax rows). */
  excludedLedgerIds?: ReadonlySet<string>;
  /** Transactions the month's report includes although their own cash date is in another month. */
  alsoTransactionIds?: ReadonlySet<string>;
  /** Ledger rows of statement fees recorded as such: classified without a category. */
  feeLedgerIds?: ReadonlySet<string>;
};

const EXEMPT_PRIVATE = "Tax, health-insurance and owner-withdrawal rows stay out of the accountant outputs";
const EXEMPT_RECONCILIATION = "Reconciliation keeps this row out of the accountant outputs";

const MISSING_FIELD_LABELS: Record<string, string> = {
  counterparty: "provider",
  description: "description",
  paymentEvidence: "payment evidence",
  invoiceNumber: "invoice number",
  accountContext: "merchant account",
  transactionDate: "invoice date",
  paidDate: "paid date",
  amount: "amount",
  amountEur: "paid amount in EUR",
  currency: "currency",
  archiveExceptionReason: "archive exception reason",
};

const text = (value: unknown) => String(value ?? "").trim();

/**
 * Income is classified by its direction. An expense is classified when it has
 * a category; a split payment when every invoice row resolves to one.
 */
export function isClassified(transaction: Record<string, unknown>): boolean {
  const direction = text(transaction.entryType).toLowerCase();
  if (direction === "income") return true;
  if (direction !== "expense") return false;
  const own = text(transaction.category);
  const allocations = readTransactionAllocations(transaction);
  if (!allocations.length) return own !== "";
  return allocations.every((allocation) => text(allocation.category) !== "" || own !== "");
}

/** The month a pending draft is shown in: its paid date, else its invoice date, else the day it arrived. */
export function draftCashDate(invoice: Invoice): string {
  return accountantCashDate({
    paidDate: invoice.fields.paidDate,
    transactionDate: invoice.fields.transactionDate || invoice.createdAt,
  });
}

function transactionRow(transaction: Record<string, unknown>, excluded: boolean, fee: boolean): ReviewRow {
  const base = {
    id: String(transaction.id),
    kind: "transaction" as const,
    date: accountantCashDate(transaction),
    counterparty: text(transaction.counterparty),
    amount: text(transaction.amount),
    currency: text(transaction.currency) || "EUR",
  };
  if (isReportExemptTransaction(transaction)) return { ...base, review: "exempt", classified: true, exempt: EXEMPT_PRIVATE };
  if (excluded) return { ...base, review: "exempt", classified: true, exempt: EXEMPT_RECONCILIATION };
  const reviewedAt = text(transaction.reviewedAt);
  return {
    ...base,
    review: reviewedAt ? "reviewed" : "pending",
    classified: fee || isClassified(transaction),
    ...(reviewedAt ? { reviewedAt, reviewedBy: text(transaction.reviewedBy) } : {}),
  };
}

function draftRow(invoice: Invoice, monthRow: MonthRow | undefined, disposition: InvoiceDisposition | undefined, period: string): ReviewRow {
  const base = {
    id: `invoice-draft:${invoice.id}`,
    kind: "invoice-draft" as const,
    date: draftCashDate(invoice),
    counterparty: text(invoice.fields.counterparty),
    amount: text(invoice.fields.amount),
    currency: text(invoice.fields.currency) || "EUR",
    classified: true,
  };
  if (monthRow && disposition && validUnpaidDisposition(monthRow, disposition, period)) {
    return { ...base, review: "reviewed", reviewedBy: disposition.by, reviewedAt: disposition.at, disposition: disposition.kind };
  }
  const missing = missingEvidence(invoice.fields).map((field) => MISSING_FIELD_LABELS[field] || field);
  return {
    ...base,
    review: "pending",
    needs: missing.length
      ? `Verify and publish the invoice; it still lacks ${missing.join(", ")}`
      : "Verify and publish the invoice",
  };
}

function statementLineRow(row: MonthRow): ReviewRow {
  return {
    id: `statement:${row.bank!.key}`,
    kind: "statement-line",
    date: row.date,
    counterparty: row.counterparty,
    amount: row.amount,
    currency: row.currency,
    review: "pending",
    classified: true,
    needs: "Attach its receipt or invoice, or record what kind of payment it is",
  };
}

export function monthReviewState(input: MonthReviewInput): MonthReviewState {
  const { period, transactions, invoices, monthRows, dispositions } = input;
  const excluded = input.excludedLedgerIds || new Set<string>();
  const also = input.alsoTransactionIds || new Set<string>();
  const fees = input.feeLedgerIds || new Set<string>();
  const rows: ReviewRow[] = [];
  const postedInvoiceIds = new Set<string>();
  const statementKeys = new Set<string>();
  for (const transaction of transactions) {
    if (transaction.voidStatus === "voided") continue;
    if (text(transaction.invoiceId)) postedInvoiceIds.add(text(transaction.invoiceId));
    if (text(transaction.sourceKey).startsWith("statement:")) statementKeys.add(text(transaction.sourceKey).slice("statement:".length));
    const id = String(transaction.id);
    if (!accountantCashDate(transaction).startsWith(period) && !also.has(id)) continue;
    rows.push(transactionRow(transaction, excluded.has(id), fees.has(id)));
  }
  const monthRowsById = new Map(monthRows.map((row) => [row.id, row]));
  for (const invoice of invoices) {
    if (invoice.status !== "pending" || postedInvoiceIds.has(invoice.id)) continue;
    if (!draftCashDate(invoice).startsWith(period)) continue;
    const rowId = `ledger:${invoice.id}`;
    rows.push(draftRow(invoice, monthRowsById.get(rowId), dispositions[rowId], period));
  }
  for (const row of monthRows) {
    if (!row.bank || row.ledger || row.documents.length || row.tax || row.exception || row.status !== "no-invoice") continue;
    if (statementKeys.has(row.bank.key)) continue;
    rows.push(statementLineRow(row));
  }
  rows.sort((left, right) => left.date.localeCompare(right.date) || left.id.localeCompare(right.id));
  const pending = rows.filter((row) => row.review === "pending").length;
  const unclassified = rows.filter((row) => !row.classified).length;
  return { period, rows, pending, unclassified, ready: pending === 0 && unclassified === 0 };
}

export function monthName(period: string): string {
  const parsed = new Date(`${period}-01T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return period;
  return new Intl.DateTimeFormat("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }).format(parsed);
}

const rowCount = (count: number) => `${count} ${count === 1 ? "row" : "rows"}`;

/** The reasons a month is not ready, in words: "3 rows pending review, 5 rows without a category". */
export function notReadyReasons(state: Pick<MonthReviewState, "pending" | "unclassified">): string {
  return [
    state.pending ? `${rowCount(state.pending)} pending review` : "",
    state.unclassified ? `${rowCount(state.unclassified)} without a category` : "",
  ].filter(Boolean).join(", ");
}

export const MONTH_NOT_READY = "month_not_ready";

/** The accountant outputs of a month are refused while a row is pending review or has no category. */
export class MonthNotReadyError extends Error {
  statusCode = 409;
  code = MONTH_NOT_READY;
  constructor(readonly state: MonthReviewState) {
    super(`${monthName(state.period)} cannot be exported yet: ${notReadyReasons(state)}.`);
  }
  body() {
    const pending = this.state.rows.filter((row) => row.review === "pending");
    const unclassified = this.state.rows.filter((row) => !row.classified);
    return {
      error: this.message,
      code: this.code,
      reportPeriod: this.state.period,
      reasons: [
        ...(pending.length ? [{ code: "pending_review", count: pending.length, rowIds: pending.map((row) => row.id) }] : []),
        ...(unclassified.length ? [{ code: "unclassified", count: unclassified.length, rowIds: unclassified.map((row) => row.id) }] : []),
      ],
      rows: this.state.rows.filter((row) => row.review === "pending" || !row.classified),
    };
  }
}

export function assertMonthReady(state: MonthReviewState): void {
  if (!state.ready) throw new MonthNotReadyError(state);
}

/**
 * Month reconciliation: every bank transaction and every ledger row of a
 * month in one table, each with the other side it was paired with, its
 * invoice/receipt documents and a status. Pure: inputs in, table out.
 *
 * Pairing is deterministic and global (all months at once, so a payment
 * booked on the 30th and debited on the 2nd pairs the same way whichever
 * month is looked at). Candidates are scored on amount (exact, FX via the
 * bank's original amount or the ledger's EUR amount, fee tolerance), date
 * lag and counterparty/reference text; a row whose two best candidates
 * score alike is left for review rather than guessed.
 *
 * Rows a rule classifies as a known no-invoice kind (bank fee, internal
 * transfer, tax or health-insurance debit, platform payout, owner
 * withdrawal) need that kind's proof instead of a document.
 */
import { timedSync } from "../requestTiming";
import { createHash } from "crypto";
import { normalizedAutoMatchVendor } from "../bookkeepingAutoMatch";
import { isOwnerWithdrawalReportExempt } from "../finance/ownerPay";
import { isTaxOfficeFee } from "../finance/taxOfficeFees";
import { resolveWithdrawalDestination, type WithdrawalDestination } from "./withdrawalDestination";

const DAY = 86_400_000;

export type ExceptionKind =
  | "tax_debit"
  | "tax_refund"
  | "tk_debit"
  | "platform_payout"
  | "internal_transfer"
  | "bank_fee"
  | "owner_withdrawal";

/** What stands in for the invoice/receipt document for each no-invoice kind. */
export type ExceptionProof = "tax-schedule" | "ledger-row" | "counter-row" | "bank-row" | "category";

export type ExceptionPolicy = { kind: ExceptionKind; proof: ExceptionProof; label: string };

export const EXCEPTION_POLICIES: ExceptionPolicy[] = [
  { kind: "tax_debit", proof: "category", label: "Tax debit (ESt/Soli, GewSt, VAT)" },
  { kind: "tax_refund", proof: "category", label: "Tax refund" },
  { kind: "tk_debit", proof: "category", label: "TK health insurance debit" },
  { kind: "platform_payout", proof: "ledger-row", label: "Platform payout" },
  { kind: "internal_transfer", proof: "counter-row", label: "Transfer between own accounts" },
  { kind: "bank_fee", proof: "bank-row", label: "Bank fee" },
  { kind: "owner_withdrawal", proof: "category", label: "Owner withdrawal" },
];
export const EXCEPTION_KINDS = EXCEPTION_POLICIES.map((policy) => policy.kind);

/** A classification rule: every given condition must hold; patterns are case-insensitive regexes. */
export type ClassificationRule = {
  id: string;
  kind: ExceptionKind | "known_vendor";
  /** Category written to a ledger row created from a matching bank row. */
  category?: string;
  vendor?: string;
  direction?: "in" | "out";
  accounts?: string[];
  counterparty?: string;
  reference?: string;
  bankType?: string[];
  /** owner_withdrawal rules: the code of the owner's account a matching row goes to. */
  destination?: string;
};

export type ReconcileTolerances = {
  /** Days a bank booking may trail or lead the ledger date. */
  dateLagDays: number;
  /** Relative gap allowed between a bank EUR amount and the ledger's EUR amount of a foreign-currency row. */
  fxSpreadPct: number;
  /** Absolute gap (same currency) that still pairs, flagged as an amount mismatch. */
  feeTolerance: number;
  /** With the counterparty named on both sides: a wider FX gap, proposed for review. */
  namedFxSpreadPct: number;
  /** With the counterparty named on both sides and the dates close: a relative same-currency gap, flagged as an amount mismatch. */
  namedMismatchPct: number;
};

/**
 * Calibrated on the 2025-01..2026-09 backtest (359 true pairs): 99% of
 * bank bookings land within ±7 days of the ledger date and none beyond ±9;
 * the bank-vs-ledger EUR gap of foreign-currency rows never exceeded 2.5%,
 * one incoming USD payment converted by the sender at 4.05%.
 */
export const DEFAULT_TOLERANCES: ReconcileTolerances = { dateLagDays: 10, fxSpreadPct: 0.03, feeTolerance: 2, namedFxSpreadPct: 0.05, namedMismatchPct: 0.2 };

export type BankTx = {
  key: string;
  accountId: string;
  wallet?: string;
  statementId: string;
  date: string;
  /** Signed: credits positive. */
  amount: string;
  currency: string;
  counterparty: string;
  reference?: string;
  bankId?: string;
  bankType?: string;
  origAmount?: string;
  origCurrency?: string;
  fee?: string;
  relatedBankId?: string;
};

export type LedgerDocument = { id: string; label?: string; invoiceId?: string };

export type LedgerRow = {
  id: string;
  date: string;
  /** Signed like the bank: income positive, expense negative; supplier refunds (subtype Refund) are positive contra-expense. */
  amount: string;
  currency: string;
  amountEur?: string;
  counterparty: string;
  description?: string;
  category?: string;
  ownerPayType?: string;
  subtype?: string;
  rateSource?: string;
  statementRef?: string;
  invoiceNumber?: string;
  sourceType?: string;
  /** Projected invoice source, not a booked cash-ledger transaction. */
  invoiceCandidate?: true;
  needsReview?: boolean;
  documents: LedgerDocument[];
};

/** An imported email invoice that still needs a person to verify its fields. */
export type PendingEmailInvoice = {
  id: string;
  artifactId: string;
  receivedAt?: string;
  fields: {
    transactionDate?: string;
    paidDate?: string;
    amount?: string;
    currency?: string;
    counterparty?: string;
    invoiceNumber?: string;
  };
  direction?: "income" | "expense";
};

/** An issued invoice (e.g. sponsor deal invoice) that may not have a bookkeeping ledger row yet. */
export type IssuedInvoiceCandidate = {
  id: string;
  date: string;
  amount: string;
  currency: string;
  amountEur?: string;
  counterparty: string;
  description?: string;
  invoiceNumber?: string;
  ledgerTransactionId?: string;
  paid?: boolean;
  voided?: boolean;
  documents?: LedgerDocument[];
};

/** A received invoice or receipt document that may not have a bookkeeping ledger row yet. */
export type ReceivedInvoiceDocumentCandidate = {
  id: string;
  documentId?: string;
  invoiceId?: string;
  date: string;
  amount: string;
  currency: string;
  amountEur?: string;
  counterparty: string;
  description?: string;
  invoiceNumber?: string;
  direction?: "income" | "expense";
  /** Supplier refund (credit note) marker: subtype Refund, docType credit_note. Survives normalization. */
  subtype?: string;
  docType?: string;
  ledgerTransactionId?: string;
  sha256?: string;
  needsReview?: boolean;
  documents?: LedgerDocument[];
};

/** A supplier credit note is a positive contra-expense, never revenue and never a debit match. */
export function isSupplierRefundCandidate(item: { subtype?: unknown; docType?: unknown; direction?: unknown }): boolean {
  const subtype = String(item.subtype || "").trim().toLowerCase();
  if (subtype === "refund") return true;
  const docType = String(item.docType || "").trim().toLowerCase().replace(/-/g, "_");
  if (docType === "credit_note" && String(item.direction || "").toLowerCase() !== "income") return true;
  return false;
}

export type InvoiceCandidateSet = {
  issuedInvoices?: IssuedInvoiceCandidate[];
  receivedInvoiceDocuments?: ReceivedInvoiceDocumentCandidate[];
  tolerances?: ReconcileTolerances;
};

/** `auto` marks a pair the matcher found and persisted after an upload; a person can unmatch it like any other. */
export type ManualPair = { bankKey: string; transactionId: string; by: string; at: string; note?: string; auto?: { basis: Exclude<PairBasis, "manual" | "fee" | "proposed">; confidence: "exact" | "strong" } };
export type RowException = { kind: ExceptionKind; proof?: string; note?: string; by: string; at: string };

/**
 * A separate payment proof for one ledger row the bank statements do not
 * show (personal card, PayPal, another bank): a stored document, parsed
 * when its format is known. It stands in for the bank side of that row.
 */
export type ProcessorSettlement = { processedOn: string; fundingBankKey: string; reference: string };
export type PaymentProof = {
  documentId: string; filename?: string; by: string; at: string;
  parsed?: { date?: string; amount?: string; currency?: string };
  processorSettlement?: ProcessorSettlement;
};

export type ManualDecisions = {
  pairs: ManualPair[];
  /** "bankKey|transactionId" pairs a person ruled out; automatic pairing skips them. */
  rejected: string[];
  /** Keyed "bank:<key>" or "ledger:<id>". */
  exceptions: Record<string, RowException>;
  /** Keyed by ledger row id. */
  proofs: Record<string, PaymentProof>;
};

export type RowStatus = "matched" | "no-invoice" | "payment-proof-missing" | "amount-mismatch" | "needs-review";
export type PairBasis = "manual" | "exact" | "fx" | "fee" | "proposed";

export type MonthRow = {
  /** Stable row id: the bank key, else "ledger:<id>". */
  id: string;
  date: string;
  counterparty: string;
  description?: string;
  amount: string;
  currency: string;
  bank?: BankTx;
  ledger?: Omit<LedgerRow, "documents">;
  documents: LedgerDocument[];
  /** Pending email invoice drafts that plausibly belong to this bank row. */
  emailInvoiceCandidates?: Array<{
    invoiceId: string;
    artifactId: string;
    counterparty?: string;
    invoiceNumber?: string;
    directionConflict?: boolean;
  }>;
  /** Invalid source facts retained for attribution review, never treated as money ledger. */
  invoiceReview?: { sourceId: string };
  paymentProof?: PaymentProof;
  /** Card/bank funding of an expense already paid through a processor. */
  processorFunding?: true;
  pairBasis?: PairBasis;
  /** The pair was made by the matcher after an upload, not by a person. */
  autoMatched?: boolean;
  confidence?: "exact" | "strong" | "proposed";
  amountDifference?: string;
  classification?: { kind: ExceptionPolicy["kind"] | "known_vendor"; ruleId?: string; vendor?: string; category?: string; destination?: string };
  /** Owner withdrawals: the owner's account the money went to; absent while unknown. */
  withdrawalDestination?: WithdrawalDestination;
  exception?: { kind: ExceptionKind; proof: ExceptionProof; satisfied: boolean; evidence?: string; recorded?: RowException };
  /** Tax and health-insurance rows are shown separately and never block close. */
  tax?: boolean;
  candidates?: Array<{ transactionId?: string; bankKey?: string; score: number }>;
  status: RowStatus;
  /** What is missing, in words, for a row that is not matched. */
  missing?: string;
};

export type MonthCounters = {
  rows: number;
  matched: number;
  bankWithoutInvoice: number;
  ledgerWithoutBank: number;
  amountMismatch: number;
  needsReview: number;
  exceptions: number;
};

export type MonthTable = { period: string; rows: MonthRow[]; counters: MonthCounters };

const TAX_KINDS = new Set<ExceptionKind>(["tax_debit", "tax_refund", "tk_debit"]);
const TAX_CATEGORIES = /^(?:tax(?:es)?|steuer(?:n)?|vat|health\s+insurance|krankenkasse)$/i;
const isTaxRow = (row: MonthRow) => TAX_KINDS.has(row.exception?.kind || row.classification?.kind as ExceptionKind)
  || TAX_CATEGORIES.test(String(row.ledger?.category || row.classification?.category || "").trim());

const amountNumber = (value: string | undefined) => Number(value || 0);
const cents = (value: number) => Math.round(value * 100) / 100;
const dayOf = (value: string) => Date.parse(`${value.slice(0, 10)}T00:00:00Z`);

const STOP_WORDS = new Set(["the", "and", "gmbh", "inc", "ltd", "llc", "bv", "oü", "ou", "payment", "from", "to", "transfer", "card", "sepa", "ag", "co", "com", "www", "eur", "usd"]);
export function textTokens(...values: Array<string | undefined>): Set<string> {
  const tokens = new Set<string>();
  for (const value of values) {
    for (const token of String(value || "").toLowerCase().split(/[^a-z0-9äöüß]+/)) {
      if (token.length >= 3 && !STOP_WORDS.has(token) && !/^\d+$/.test(token)) tokens.add(token);
    }
  }
  return tokens;
}
const digitsOnly = (value: string | undefined) => String(value || "").replace(/[^0-9]/g, "");

export function bankKeyFor(accountId: string, rowKey: string): string {
  return createHash("sha256").update(`${accountId}|${rowKey}`).digest("hex").slice(0, 20);
}

/** Units of a currency per 1 EUR on a date (dated reference rate), or null when none is known. */
export type FxLookup = (currency: string, date: string) => number | null;

type AmountFit = { basis: Exclude<PairBasis, "manual" | "proposed"> | "unknown"; score: number; difference?: number };

function eurByRate(amount: number, currency: string, date: string, fx?: FxLookup): number | null {
  if (currency === "EUR") return amount;
  const rate = fx?.(currency, date.slice(0, 10));
  return rate ? amount / rate : null;
}

/** How well a ledger amount explains a bank amount; null when it cannot be the same payment. */
export function amountFit(bank: BankTx, ledger: LedgerRow, tolerances: ReconcileTolerances, named = false, fx?: FxLookup): AmountFit | null {
  const bankAmount = amountNumber(bank.amount), ledgerAmount = amountNumber(ledger.amount);
  if (Math.sign(bankAmount) !== Math.sign(ledgerAmount)) return null;
  if (bank.currency === ledger.currency) {
    const difference = cents(Math.abs(bankAmount) - Math.abs(ledgerAmount));
    if (Math.abs(difference) < 0.005) return { basis: "exact", score: 6 };
    const fee = Math.abs(amountNumber(bank.fee));
    if (fee && Math.abs(cents(Math.abs(bankAmount) - fee - Math.abs(ledgerAmount))) < 0.005) return { basis: "exact", score: 5 };
    if (fee && Math.abs(cents(Math.abs(bankAmount) + fee - Math.abs(ledgerAmount))) < 0.005) return { basis: "exact", score: 5 };
    if (Math.abs(difference) <= tolerances.feeTolerance) return { basis: "fee", score: 2, difference };
    if (named && Math.abs(difference) / Math.abs(ledgerAmount) <= tolerances.namedMismatchPct) return { basis: "fee", score: 1, difference };
    return null;
  }
  if (bank.origCurrency === ledger.currency && bank.origAmount !== undefined) {
    // The bank says what was charged in the ledger's currency: it agrees, or the pair is out unless
    // the EUR amounts are identical (then the ledger's foreign amount is the typo, shown as a mismatch).
    if (Math.abs(Math.abs(amountNumber(bank.origAmount)) - Math.abs(ledgerAmount)) < 0.005) return { basis: "fx", score: 5 };
    if (bank.currency === "EUR" && ledger.amountEur && Math.abs(Math.abs(bankAmount) - Math.abs(amountNumber(ledger.amountEur))) < 0.005) {
      return { basis: "fee", score: 3, difference: cents(Math.abs(amountNumber(bank.origAmount)) - Math.abs(ledgerAmount)) };
    }
    return null;
  }
  if (bank.currency === "EUR" && ledger.amountEur) {
    const eur = Math.abs(amountNumber(ledger.amountEur));
    const gap = Math.abs(Math.abs(bankAmount) - eur);
    if (eur && gap / eur <= tolerances.fxSpreadPct) return { basis: "fx", score: gap < 0.005 ? 5 : 4, difference: cents(Math.abs(bankAmount) - eur) };
    if (named && eur && gap / eur <= tolerances.namedFxSpreadPct) return { basis: "unknown", score: 1, difference: cents(Math.abs(bankAmount) - eur) };
    return null;
  }
  // Neither side states the other's currency: convert both to EUR by the dated reference rate.
  const bankEur = eurByRate(Math.abs(bankAmount), bank.currency, bank.date, fx);
  const ledgerEur = ledger.currency === "EUR" ? Math.abs(ledgerAmount) : ledger.amountEur ? Math.abs(amountNumber(ledger.amountEur)) : eurByRate(Math.abs(ledgerAmount), ledger.currency, ledger.date, fx);
  if (bankEur !== null && ledgerEur) {
    const gap = Math.abs(bankEur - ledgerEur) / ledgerEur;
    if (gap <= tolerances.fxSpreadPct / 2) return { basis: "fx", score: 4 };
    if (gap <= tolerances.fxSpreadPct) return { basis: "fx", score: 3 };
    return null;
  }
  // Foreign currency with nothing to convert by: only text and date can tell.
  return { basis: "unknown", score: 0 };
}

type Edge = { bank: BankTx; ledger: LedgerRow; score: number; fit: AmountFit; textHit: boolean; lag: number };
type PreparedLedger = {
  row: LedgerRow;
  sign: number;
  tokens: Set<string>;
  vendor: string;
  invoice: string;
};

function sharesToken(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  for (const token of left) if (right.has(token)) return true;
  return false;
}

function scoreEdge(
  bank: BankTx,
  bankText: { tokens: Set<string>; vendor: string; digits: string },
  { row: ledger, tokens, vendor, invoice }: PreparedLedger,
  lag: number,
  tolerances: ReconcileTolerances,
  fx?: FxLookup,
): Edge | null {
  const shared = (bankText.vendor !== "" && bankText.vendor === vendor) || sharesToken(bankText.tokens, tokens);
  const invoiceHit = invoice.length >= 4 && bankText.digits.includes(invoice);
  const textHit = shared || invoiceHit;
  const fit = amountFit(bank, ledger, tolerances, textHit && lag <= 3, fx);
  if (!fit) return null;
  if (fit.basis === "unknown" && !textHit) return null;
  const dateScore = lag <= 1 ? 2 : lag <= 3 ? 1 : 0;
  return { bank, ledger, fit, textHit, lag, score: fit.score + dateScore + (invoiceHit ? 3 : shared ? 2 : 0) };
}

function confidenceOf(edge: Edge): "exact" | "strong" | "proposed" {
  if (edge.fit.basis === "unknown") return "proposed";
  if (edge.fit.score >= 5 && edge.textHit && edge.lag <= 3) return "exact";
  if (edge.fit.score >= 4 && (edge.textHit || edge.lag <= 3)) return "strong";
  return "proposed";
}

export type PairingResult = {
  pairs: Map<string, { ledger: LedgerRow; basis: PairBasis; confidence: "exact" | "strong" | "proposed"; difference?: number; auto?: boolean }>;
  ambiguous: Map<string, Array<{ transactionId: string; score: number }>>;
  ambiguousLedger: Map<string, Array<{ bankKey: string; score: number }>>;
};

const BOGUS_COUNTERPARTY = /\bpage \d+ of \d+\b|\b(?:paid|due) (?:on )?[a-z]+ \d{1,2}, \d{4}\b/i;

/**
 * Append issued invoices and received invoice documents that have no
 * bookkeeping ledger row yet so they participate in bank pairing and in the
 * 'invoices without a bank row' list without duplicating existing ledger rows.
 */
export function withInvoiceCandidates(ledger: LedgerRow[], candidates: InvoiceCandidateSet = {}): LedgerRow[] {
  const issuedInvoices = candidates.issuedInvoices || [];
  const receivedInvoiceDocuments = candidates.receivedInvoiceDocuments || [];
  if (!issuedInvoices.length && !receivedInvoiceDocuments.length) return ledger;
  const tolerances = candidates.tolerances || DEFAULT_TOLERANCES;
  const out = [...ledger];
  const existingIds = new Set(out.map((row) => row.id));
  const existingDocIds = new Set(out.flatMap((row) => row.documents.flatMap((doc) => [doc.id, ...(doc.invoiceId ? [doc.invoiceId] : [])])));
  const existingInvoiceNumbers = new Set(out.map((row) => String(row.invoiceNumber || "").trim()).filter(Boolean));
  const prepare = (row: LedgerRow) => ({
    row, day: dayOf(row.date) / DAY, amount: amountNumber(row.amount), eur: amountNumber(row.amountEur),
  });
  const searchable = out.map(prepare);
  const append = (row: LedgerRow) => {
    out.push(row);
    searchable.push(prepare(row));
  };

  const matchesExistingLedger = (date: string, signedAmount: string, currency: string, counterparty: string, invoiceNumber?: string, amountEur?: string) => {
    const cleanInvoice = String(invoiceNumber || "").trim();
    if (cleanInvoice && existingInvoiceNumbers.has(cleanInvoice)) return true;
    const targetAmount = amountNumber(signedAmount);
    const targetEur = amountEur !== undefined ? amountNumber(amountEur) : undefined;
    const targetDay = dayOf(date) / DAY;
    const vendor = normalizedAutoMatchVendor(counterparty);
    const tokens = textTokens(counterparty);
    return searchable.some(({ row, day, amount, eur }) => {
      if (!Number.isFinite(day) || Math.abs(day - targetDay) > tolerances.dateLagDays) return false;
      if (Math.sign(amount) !== Math.sign(targetAmount)) return false;
      const amountsMatch = (row.currency === currency && Math.abs(amount - targetAmount) < 0.005)
        || (targetEur !== undefined && row.currency === "EUR" && Math.abs(amount - targetEur) < 0.005)
        || (row.amountEur !== undefined && currency === "EUR" && Math.abs(eur - targetAmount) < 0.005);
      return amountsMatch && ((vendor !== "" && vendor === normalizedAutoMatchVendor(row.counterparty))
        || sharesToken(tokens, textTokens(row.counterparty, row.description)));
    });
  };

  for (const item of issuedInvoices) {
    if (item.voided || item.paid) continue;
    if (!item.id || existingIds.has(item.id) || (item.ledgerTransactionId && existingIds.has(item.ledgerTransactionId))) continue;
    const date = String(item.date || "").slice(0, 10);
    const rawAmount = Math.abs(amountNumber(item.amount));
    const currency = String(item.currency || "EUR").trim().toUpperCase();
    const counterparty = String(item.counterparty || "").trim();
    if (!Number.isFinite(dayOf(date)) || !(rawAmount > 0) || !currency || !counterparty) continue;
    const signedAmount = rawAmount.toFixed(2);
    const rawEur = item.amountEur !== undefined ? Math.abs(amountNumber(item.amountEur)) : 0;
    const signedAmountEur = rawEur > 0 ? rawEur.toFixed(2) : undefined;
    if (matchesExistingLedger(date, signedAmount, currency, counterparty, item.invoiceNumber, signedAmountEur)) continue;
    const documents = item.documents?.length ? item.documents : [{ id: item.id }];
    append({
      id: item.id,
      date,
      amount: signedAmount,
      currency,
      ...(signedAmountEur ? { amountEur: signedAmountEur } : {}),
      counterparty,
      ...(item.description ? { description: item.description } : {}),
      ...(item.invoiceNumber ? { invoiceNumber: item.invoiceNumber.trim() } : {}),
      sourceType: "issued-invoice",
      invoiceCandidate: true,
      documents,
    });
    existingIds.add(item.id);
    if (item.invoiceNumber?.trim()) existingInvoiceNumbers.add(item.invoiceNumber.trim());
  }

  for (const item of receivedInvoiceDocuments) {
    if (!item.id || existingIds.has(item.id) || existingDocIds.has(item.id)) continue;
    if (item.documentId && (existingIds.has(item.documentId) || existingDocIds.has(item.documentId))) continue;
    if (item.invoiceId && (existingIds.has(item.invoiceId) || existingDocIds.has(item.invoiceId))) continue;
    if (item.ledgerTransactionId && existingIds.has(item.ledgerTransactionId)) continue;
    const date = String(item.date || "").slice(0, 10);
    const rawAmount = Math.abs(amountNumber(item.amount));
    const currency = String(item.currency || "").trim().toUpperCase();
    const counterparty = String(item.counterparty || "").trim();
    if (!Number.isFinite(dayOf(date)) || !(rawAmount > 0) || !currency || !counterparty || BOGUS_COUNTERPARTY.test(counterparty)) continue;
    const refund = isSupplierRefundCandidate(item);
    const sign = refund ? 1 : Number(item.amount) < 0 ? -1 : item.direction === "income" ? 1 : -1;
    const signedAmount = (sign * rawAmount).toFixed(2);
    const rawEur = item.amountEur !== undefined ? Math.abs(amountNumber(item.amountEur)) : 0;
    const signedAmountEur = rawEur > 0 ? (sign * rawEur).toFixed(2) : undefined;
    if (!item.needsReview && matchesExistingLedger(date, signedAmount, currency, counterparty, item.invoiceNumber, signedAmountEur)) continue;
    const documents = item.documents?.length
      ? item.documents
      : [{ id: item.documentId || item.id, ...(item.invoiceId ? { invoiceId: item.invoiceId } : {}) }];
    append({
      id: item.id,
      date,
      amount: signedAmount,
      currency,
      ...(signedAmountEur ? { amountEur: signedAmountEur } : {}),
      counterparty,
      ...(item.description ? { description: item.description } : {}),
      ...(item.invoiceNumber ? { invoiceNumber: item.invoiceNumber.trim() } : {}),
      ...(refund ? { subtype: "Refund" } : item.subtype ? { subtype: String(item.subtype) } : {}),
      sourceType: item.invoiceId ? "invoice-document" : "document",
      invoiceCandidate: true,
      ...(item.needsReview ? { needsReview: true } : {}),
      documents,
    });
    existingIds.add(item.id);
    for (const doc of documents) {
      existingDocIds.add(doc.id);
      if (doc.invoiceId) existingDocIds.add(doc.invoiceId);
    }
    if (item.invoiceNumber?.trim()) existingInvoiceNumbers.add(item.invoiceNumber.trim());
  }

  return out;
}

/**
 * Global one-to-one pairing. Manual pairs first; then edges strongest
 * first. A bank row (or ledger row) whose two best open candidates tie is
 * not paired automatically.
 */
export function pairAll(...args: Parameters<typeof pairRows>): PairingResult {
  return timedSync("pair", () => pairRows(...args));
}

function pairRows(
  bank: BankTx[],
  ledgerInput: LedgerRow[],
  decisions: ManualDecisions,
  tolerances: ReconcileTolerances,
  fx?: FxLookup,
  candidates?: InvoiceCandidateSet,
): PairingResult {
  const ledger = candidates ? withInvoiceCandidates(ledgerInput, { ...candidates, tolerances }) : ledgerInput;
  // Both legs of a move between own accounts have no ledger row; pairing them would steal one.
  const legs = internalTransferLegs(bank, tolerances);
  const pairs: PairingResult["pairs"] = new Map();
  const ambiguous: PairingResult["ambiguous"] = new Map();
  const ambiguousLedger: PairingResult["ambiguousLedger"] = new Map();
  const ledgerById = new Map(ledger.map((row) => [row.id, row]));
  const usedLedger = new Set<string>();
  for (const pair of decisions.pairs) {
    const row = ledgerById.get(pair.transactionId);
    if (!row || row.needsReview || pairs.has(pair.bankKey) || usedLedger.has(row.id)) continue;
    const bankRow = bank.find((item) => item.key === pair.bankKey);
    const difference = bankRow && bankRow.currency === row.currency ? cents(Math.abs(amountNumber(bankRow.amount)) - Math.abs(amountNumber(row.amount))) : undefined;
    pairs.set(pair.bankKey, { ledger: row, basis: pair.auto?.basis ?? "manual", confidence: pair.auto?.confidence ?? "exact", ...(pair.auto ? { auto: true } : {}), ...(difference ? { difference } : {}) });
    usedLedger.add(row.id);
  }
  const rejected = new Set(decisions.rejected);
  const edges: Edge[] = [];
  // Bucket ledger rows by day so each bank row only scores rows inside the lag window.
  const byDay = new Map<number, PreparedLedger[]>();
  for (const row of ledger) {
    const day = dayOf(row.date) / DAY;
    if (row.needsReview || usedLedger.has(row.id) || !Number.isFinite(day)) continue;
    let rows = byDay.get(day);
    if (!rows) byDay.set(day, rows = []);
    rows.push({
      row, sign: Math.sign(amountNumber(row.amount)), tokens: textTokens(row.counterparty, row.description),
      vendor: normalizedAutoMatchVendor(row.counterparty), invoice: digitsOnly(row.invoiceNumber),
    });
  }
  for (const bankRow of bank) {
    const day = dayOf(bankRow.date) / DAY;
    if (pairs.has(bankRow.key) || legs.has(bankRow.key) || !Number.isFinite(day)) continue;
    const sign = Math.sign(amountNumber(bankRow.amount));
    const bankText = {
      tokens: textTokens(bankRow.counterparty, bankRow.reference),
      vendor: normalizedAutoMatchVendor(bankRow.counterparty),
      digits: digitsOnly(`${bankRow.reference} ${bankRow.counterparty}`),
    };
    for (let offset = -tolerances.dateLagDays; offset <= tolerances.dateLagDays; offset++) {
      const ledgerDay = day + offset;
      const lag = Math.abs(day - ledgerDay);
      const rows = byDay.get(ledgerDay);
      if (!rows || lag > tolerances.dateLagDays) continue;
      for (const row of rows) {
        if (sign !== row.sign || (rejected.size && rejected.has(`${bankRow.key}|${row.row.id}`))) continue;
        const edge = scoreEdge(bankRow, bankText, row, lag, tolerances, fx);
        if (edge) edges.push(edge);
      }
    }
  }
  edges.sort((left, right) => right.score - left.score || left.bank.key.localeCompare(right.bank.key) || left.ledger.id.localeCompare(right.ledger.id));
  // Subsets of the stable global sort are already in the same order as independently sorted rivals.
  const byBank = new Map<string, Edge[]>(), byLedger = new Map<string, Edge[]>();
  for (const edge of edges) {
    let bankEdges = byBank.get(edge.bank.key);
    if (!bankEdges) byBank.set(edge.bank.key, bankEdges = []);
    bankEdges.push(edge);
    let ledgerEdges = byLedger.get(edge.ledger.id);
    if (!ledgerEdges) byLedger.set(edge.ledger.id, ledgerEdges = []);
    ledgerEdges.push(edge);
  }
  const open = (edge: Edge) => !pairs.has(edge.bank.key) && !usedLedger.has(edge.ledger.id);
  const bestOpen = (rivals: Edge[]): Edge[] => {
    const best: Edge[] = [];
    for (const rival of rivals) {
      if (best.length && rival.score < best[0].score) break;
      if (open(rival)) best.push(rival);
    }
    return best;
  };
  // Two candidates that are the same payment twice (same amount, date, text) are interchangeable, not ambiguous.
  const twins = (left: Edge, right: Edge, side: "bank" | "ledger") => side === "bank"
    ? left.ledger.amount === right.ledger.amount && left.ledger.date === right.ledger.date && left.ledger.counterparty === right.ledger.counterparty
    : left.bank.amount === right.bank.amount && left.bank.date === right.bank.date && left.bank.accountId === right.bank.accountId && left.bank.currency === right.bank.currency;
  for (const edge of edges) {
    if (!open(edge) || ambiguous.has(edge.bank.key) || ambiguousLedger.has(edge.ledger.id)) continue;
    const bankRivals = bestOpen(byBank.get(edge.bank.key)!);
    if (bankRivals.length > 1 && !twins(bankRivals[0], bankRivals[1], "bank")) {
      ambiguous.set(edge.bank.key, bankRivals.map((rival) => ({ transactionId: rival.ledger.id, score: rival.score })));
      continue;
    }
    const ledgerRivals = bestOpen(byLedger.get(edge.ledger.id)!);
    if (ledgerRivals.length > 1 && !twins(ledgerRivals[0], ledgerRivals[1], "ledger")) {
      ambiguousLedger.set(edge.ledger.id, ledgerRivals.map((rival) => ({ bankKey: rival.bank.key, score: rival.score })));
      continue;
    }
    const basis: PairBasis = edge.fit.basis === "unknown" ? "proposed" : edge.fit.basis;
    pairs.set(edge.bank.key, { ledger: edge.ledger, basis, confidence: confidenceOf(edge), ...(edge.fit.difference ? { difference: edge.fit.difference } : {}) });
    usedLedger.add(edge.ledger.id);
  }
  return { pairs, ambiguous, ambiguousLedger };
}

export function classify(bank: BankTx, rules: ClassificationRule[]): MonthRow["classification"] | undefined {
  const direction = amountNumber(bank.amount) > 0 ? "in" : "out";
  for (const rule of rules) {
    if (rule.direction && rule.direction !== direction) continue;
    if (rule.accounts && !rule.accounts.includes(bank.accountId)) continue;
    if (rule.bankType && !rule.bankType.map((type) => type.toUpperCase()).includes(String(bank.bankType || "").toUpperCase())) continue;
    if (rule.counterparty && !new RegExp(rule.counterparty, "i").test(bank.counterparty)) continue;
    if (rule.reference && !new RegExp(rule.reference, "i").test(bank.reference || "")) continue;
    // A certificate fee paid to a tax office is an ordinary expense, not a tax.
    if (rule.kind === "tax_debit" && isTaxOfficeFee(bank)) continue;
    return {
      kind: rule.kind, ruleId: rule.id, ...(rule.vendor ? { vendor: rule.vendor } : {}), ...(rule.category ? { category: rule.category } : {}),
      ...(rule.kind === "owner_withdrawal" && rule.destination ? { destination: rule.destination } : {}),
    };
  }
  if (direction === "in" && /finanzamt|bundeskasse|steuerverwaltung/i.test(bank.counterparty)) {
    return { kind: "tax_refund", ruleId: "tax-refund", category: "Taxes" };
  }
  return undefined;
}

/**
 * Bank keys of unmatched statement lines that month reconciliation classifies
 * as `owner_withdrawal` (after counter-leg internal-transfer precedence and
 * manual exception overrides).
 */
export function ownerWithdrawalBankKeys(
  bank: BankTx[],
  rules: ClassificationRule[],
  tolerances: ReconcileTolerances,
  decisions: ManualDecisions,
  pairedBankKeys: ReadonlySet<string>,
): Set<string> {
  const legs = internalTransferLegs(bank, tolerances);
  const out = new Set<string>();
  for (const bankRow of bank) {
    if (pairedBankKeys.has(bankRow.key)) continue;
    const classification = legs.has(bankRow.key) ? { kind: "internal_transfer" as const } : classify(bankRow, rules);
    const recorded = decisions.exceptions[`bank:${bankRow.key}`];
    const kind = recorded?.kind || (classification && classification.kind !== "known_vendor" ? classification.kind : undefined);
    if (kind === "owner_withdrawal") out.add(bankRow.key);
  }
  return out;
}

/**
 * Both legs of a move between own accounts: opposite amounts in two
 * different accounts or wallets inside the lag window, or Revolut rows that
 * name each other as related.
 */
export function internalTransferLegs(bank: BankTx[], tolerances: ReconcileTolerances): Map<string, string> {
  const legs = new Map<string, string>();
  const byBankId = new Map(bank.filter((row) => row.bankId).map((row) => [`${row.accountId}|${row.bankId}`, row]));
  for (const row of bank) {
    if (legs.has(row.key) || !row.relatedBankId) continue;
    const other = byBankId.get(`${row.accountId}|${row.relatedBankId}`);
    if (other && !legs.has(other.key) && other.key !== row.key) { legs.set(row.key, other.key); legs.set(other.key, row.key); }
  }
  const sorted = [...bank].sort((left, right) => left.date.localeCompare(right.date) || left.key.localeCompare(right.key));
  const credits = new Map<string, Array<{ row: BankTx; amount: number; day: number }>>();
  for (const row of sorted) {
    const amount = amountNumber(row.amount);
    if (!(amount > 0) || legs.has(row.key)) continue;
    let rows = credits.get(row.currency);
    if (!rows) credits.set(row.currency, rows = []);
    rows.push({ row, amount, day: dayOf(row.date) / DAY });
  }
  const lag = Math.min(tolerances.dateLagDays, 3);
  for (const row of sorted) {
    const amount = amountNumber(row.amount);
    const candidates = credits.get(row.currency);
    if (legs.has(row.key) || !(amount < 0) || !candidates) continue;
    // Amount and date alone also fit a sponsor payment next to a salary; both legs must name the same holder.
    const names = textTokens(row.counterparty, row.reference);
    const day = dayOf(row.date) / DAY;
    const match = candidates.find(({ row: other, amount: credit, day: creditDay }) => Math.abs(credit + amount) < 0.005
      && Math.abs(creditDay - day) <= lag
      && !legs.has(other.key) && other.key !== row.key
      && (other.accountId !== row.accountId || (other.wallet || "") !== (row.wallet || ""))
      && sharesToken(names, textTokens(other.counterparty, other.reference)));
    if (match) { legs.set(row.key, match.row.key); legs.set(match.row.key, row.key); }
  }
  return legs;
}

const policyOf = (kind: ExceptionKind) => EXCEPTION_POLICIES.find((policy) => policy.kind === kind)!;

export type MonthInput = {
  period: string;
  bank: BankTx[];
  ledger: LedgerRow[];
  issuedInvoices?: IssuedInvoiceCandidate[];
  receivedInvoiceDocuments?: ReceivedInvoiceDocumentCandidate[];
  pendingEmailInvoices?: PendingEmailInvoice[];
  decisions: ManualDecisions;
  rules: ClassificationRule[];
  tolerances?: ReconcileTolerances;
  fx?: FxLookup;
  /** Pairing computed once over all months, reused per month. */
  pairing?: PairingResult;
  /** Destinations a person set for owner withdrawals, keyed by bank row key. */
  withdrawalDestinations?: Record<string, string>;
};

export function buildMonthTable(input: MonthInput): MonthTable {
  const tolerances = input.tolerances || DEFAULT_TOLERANCES;
  const ledger = withInvoiceCandidates(input.ledger, {
    issuedInvoices: input.issuedInvoices,
    receivedInvoiceDocuments: input.receivedInvoiceDocuments,
    tolerances,
  });
  const pairing = input.pairing || pairAll(input.bank, ledger, input.decisions, tolerances, input.fx);
  const legs = internalTransferLegs(input.bank, tolerances);
  const inPeriod = (date: string) => date.startsWith(input.period);
  const pairedLedger = new Map<string, string>();
  for (const [bankKey, pair] of pairing.pairs) pairedLedger.set(pair.ledger.id, bankKey);
  const bankByKey = new Map(input.bank.map((row) => [row.key, row]));
  const rows: MonthRow[] = [];

  const stripDocs = ({ documents: _documents, ...rest }: LedgerRow) => rest;

  for (const bankRow of input.bank) {
    if (!inPeriod(bankRow.date)) continue;
    const pair = pairing.pairs.get(bankRow.key);
    const documents = pair?.ledger.documents || [];
    // A found counter-leg is the strongest evidence: it wins over name rules (a transfer to the owner's other account is no withdrawal).
    let classification = legs.has(bankRow.key) && !pair ? { kind: "internal_transfer" as const } : classify(bankRow, input.rules);
    const recorded = input.decisions.exceptions[`bank:${bankRow.key}`] || (pair ? input.decisions.exceptions[`ledger:${pair.ledger.id}`] : undefined);
    const kind = recorded?.kind || (classification && classification.kind !== "known_vendor" ? classification.kind : undefined);
    const row: MonthRow = {
      id: bankRow.key,
      date: bankRow.date,
      counterparty: bankRow.counterparty,
      ...(pair?.ledger.description ? { description: pair.ledger.description } : {}),
      amount: bankRow.amount,
      currency: bankRow.currency,
      bank: bankRow,
      ...(pair ? { ledger: stripDocs(pair.ledger), pairBasis: pair.basis, confidence: pair.confidence, ...(pair.auto ? { autoMatched: true } : {}) } : {}),
      ...(pair?.difference ? { amountDifference: pair.difference.toFixed(2) } : {}),
      documents,
      ...(classification ? { classification } : {}),
      status: "matched",
    };
    if (kind) {
      const policy = policyOf(kind);
      const counter = legs.get(bankRow.key);
      const satisfied =
        policy.proof === "bank-row" ? true
        : policy.proof === "counter-row" ? Boolean(counter)
        : policy.proof === "ledger-row" ? Boolean(pair)
        : policy.proof === "category" ? Boolean(classification?.category || pair?.ledger.category || recorded?.proof)
        : Boolean(recorded?.proof);
      row.exception = {
        kind,
        proof: policy.proof,
        satisfied,
        ...(counter ? { evidence: `counter-row ${counter} (${bankByKey.get(counter)?.accountId}${bankByKey.get(counter)?.wallet ? ` ${bankByKey.get(counter)?.wallet}` : ""})` } : {}),
        ...(recorded ? { recorded } : {}),
      };
    }
    if (kind === "owner_withdrawal" || (pair && isOwnerWithdrawalReportExempt(pair.ledger))) {
      const destination = resolveWithdrawalDestination({
        set: input.withdrawalDestinations?.[bankRow.key],
        rule: classification?.kind === "owner_withdrawal" ? classification.destination : undefined,
        counterparty: bankRow.counterparty,
      });
      if (destination) row.withdrawalDestination = destination;
    }
    const ambiguous = pairing.ambiguous.get(bankRow.key);
    if (ambiguous) {
      row.candidates = ambiguous.map((candidate) => ({ transactionId: candidate.transactionId, score: candidate.score }));
      row.status = "needs-review";
      row.missing = `${ambiguous.length} ledger rows fit equally; pick one`;
    } else if (row.exception) {
      if (!row.exception.satisfied) { row.status = "needs-review"; row.missing = `${row.exception.kind} needs proof: ${row.exception.proof}`; }
    } else if (!pair || !documents.length) {
      const emailInvoiceCandidates = (input.pendingEmailInvoices || [])
        .filter((invoice) => matchesPendingEmailInvoice(bankRow, invoice, tolerances.dateLagDays))
        .map((invoice) => ({
          invoiceId: invoice.id,
          artifactId: invoice.artifactId,
          ...(invoice.fields.counterparty ? { counterparty: invoice.fields.counterparty } : {}),
          ...(invoice.fields.invoiceNumber ? { invoiceNumber: invoice.fields.invoiceNumber } : {}),
          ...(invoice.direction && invoice.direction !== (Number(bankRow.amount) > 0 ? "income" : "expense")
            ? { directionConflict: true } : {}),
        }));
      if (emailInvoiceCandidates.length) {
        row.status = "needs-review";
        row.emailInvoiceCandidates = emailInvoiceCandidates;
        const ids = emailInvoiceCandidates.map((candidate) => candidate.invoiceId).join(", ");
        row.missing = `pending email invoice ${emailInvoiceCandidates.length === 1 ? "draft needs" : "drafts need"} review (${ids})`;
      } else if (!pair) {
        row.status = "no-invoice";
        row.missing = "no ledger row or invoice for this bank transaction";
      } else {
        row.status = "no-invoice";
        row.missing = "ledger row has no invoice/receipt document";
      }
    } else if (pair.basis === "fee") {
      row.status = "amount-mismatch";
      row.missing = `bank and ledger differ by ${pair.difference?.toFixed(2)} ${bankRow.currency}; confirm the pair or fix the ledger amount`;
    } else if (pair.confidence === "proposed") {
      row.status = "needs-review";
      row.missing = "weak pairing; confirm or unmatch";
    } else if (!documents.length) {
      row.status = "no-invoice";
      row.missing = "ledger row has no invoice/receipt document";
    }
    const proof = pair && input.decisions.proofs[pair.ledger.id];
    if (proof?.processorSettlement) {
      if (proof.processorSettlement.fundingBankKey === bankRow.key && isVerifiedBankMatch(row)
        && proof.processorSettlement.processedOn < bankRow.date) {
        row.processorFunding = true;
        row.paymentProof = proof;
      } else {
        row.status = "needs-review";
        row.missing = "Processor payment evidence no longer matches the recorded funding bank movement";
      }
    }
    row.tax = isTaxRow(row);
    rows.push(row);
  }

  for (const ledgerRow of ledger) {
    const proof = input.decisions.proofs[ledgerRow.id];
    const processor = proof?.processorSettlement;
    const cashDate = processor?.processedOn || ledgerRow.date;
    if (!inPeriod(cashDate)) continue;
    const pairedBankKey = pairedLedger.get(ledgerRow.id);
    const crossPeriodBank = pairedBankKey ? bankByKey.get(pairedBankKey) : undefined;
    if (!processor && pairedLedger.has(ledgerRow.id) && (ledgerRow.invoiceCandidate || !crossPeriodBank || inPeriod(crossPeriodBank.date))) continue;
    const recorded = input.decisions.exceptions[`ledger:${ledgerRow.id}`];
    const ambiguous = pairing.ambiguousLedger.get(ledgerRow.id);
    const row: MonthRow = {
      id: `ledger:${ledgerRow.id}`,
      date: cashDate,
      counterparty: ledgerRow.counterparty,
      ...(ledgerRow.description ? { description: ledgerRow.description } : {}),
      amount: ledgerRow.amount,
      currency: ledgerRow.currency,
      ledger: stripDocs(ledgerRow),
      documents: ledgerRow.documents,
      status: "payment-proof-missing",
      missing: "no bank transaction in the uploaded statements; upload a payment proof for this row (PayPal or other statement, card receipt)",
    };
    if (proof) {
      row.paymentProof = proof;
      if (ledgerRow.documents.length) { row.status = "matched"; delete row.missing; }
      else { row.status = "no-invoice"; row.missing = "payment proof attached; ledger row has no invoice/receipt document"; }
    }
    if (recorded) {
      const policy = policyOf(recorded.kind);
      const satisfied = policy.proof === "category" ? Boolean(ledgerRow.category || recorded.proof) : Boolean(recorded.proof);
      row.exception = { kind: recorded.kind, proof: policy.proof, satisfied, recorded };
      // A no-invoice kind waives the document, never the payment: a proof or bank row is still needed.
      if (proof) { row.status = row.exception.satisfied ? "matched" : "needs-review"; row.missing = row.exception.satisfied ? undefined : `${recorded.kind} needs proof: ${policy.proof}`; if (!row.missing) delete row.missing; }
    }
    if (ambiguous) {
      row.candidates = ambiguous.map((candidate) => ({ bankKey: candidate.bankKey, score: candidate.score }));
      row.status = "needs-review";
      row.missing = `${ambiguous.length} bank transactions fit equally; pick one`;
    }
    if (ledgerRow.needsReview) {
      row.status = "needs-review";
      row.missing = "Invoice fields and cash-month attribution require review; verify the source or record an evidenced unpaid/deferred disposition";
    }
    if (processor) {
      const fundingPair = pairing.pairs.get(processor.fundingBankKey);
      if (!crossPeriodBank || crossPeriodBank.key !== processor.fundingBankKey || fundingPair?.ledger.id !== ledgerRow.id
        || fundingPair.confidence === "proposed" || fundingPair.basis === "fee"
        || (crossPeriodBank.currency === ledgerRow.currency && Number(fundingPair.difference || 0) !== 0)
        || processor.processedOn >= crossPeriodBank.date) {
        row.status = "needs-review";
        row.missing = "Processor payment proof needs a verified match to its recorded funding bank movement";
      }
    } else if (crossPeriodBank) {
      row.bank = crossPeriodBank;
      row.status = "needs-review";
      row.missing = `Cash-month attribution conflict: ledger cash date ${ledgerRow.date} is in ${input.period}, but its paired bank payment is dated ${crossPeriodBank.date}; reconcile the attribution before export`;
    }
    row.tax = isTaxRow(row);
    rows.push(row);
  }

  // Invalid/missing source amounts must remain reviewable; never invent zero
  // money or discard a known-month source merely because normal projection fails.
  for (const candidate of input.receivedInvoiceDocuments || []) {
    if (!candidate.needsReview || !inPeriod(candidate.date)) continue;
    if (rows.some((row) => row.ledger?.id === candidate.id || row.documents.some((document) => document.id === (candidate.documentId || candidate.id)))) continue;
    rows.push({
      id: `invoice-review:${candidate.id}`, date: candidate.date, counterparty: candidate.counterparty,
      amount: candidate.amount, currency: candidate.currency,
      invoiceReview: { sourceId: candidate.id },
      documents: candidate.documents || [{ id: candidate.documentId || candidate.id, ...(candidate.invoiceId ? { invoiceId: candidate.invoiceId } : {}) }],
      status: "needs-review", missing: "Invoice source facts or cash-month attribution remain unverified; review the original amount/currency or record an evidenced unpaid/deferred disposition",
    });
  }

  rows.sort((left, right) => left.date.localeCompare(right.date) || left.id.localeCompare(right.id));
  const reviewedRows = rows.filter((row) => !row.tax);
  const count = (status: RowStatus) => reviewedRows.filter((row) => row.status === status).length;
  return {
    period: input.period,
    rows,
    counters: {
      rows: reviewedRows.length,
      matched: count("matched"),
      bankWithoutInvoice: reviewedRows.filter((row) => row.status === "no-invoice").length,
      ledgerWithoutBank: count("payment-proof-missing"),
      amountMismatch: count("amount-mismatch"),
      needsReview: count("needs-review"),
      exceptions: reviewedRows.filter((row) => row.exception).length,
    },
  };
}

export function isVerifiedBankMatch(row: MonthRow) {
  return row.status === "matched" && row.bank && row.ledger && row.confidence !== "proposed"
    && (row.bank.currency !== row.ledger.currency || Number(row.amountDifference || 0) === 0);
}

export function matchesPendingEmailInvoice(bank: BankTx, invoice: Pick<PendingEmailInvoice, "fields" | "receivedAt">, dateLagDays: number): boolean {
  const invoiceDate = invoice.fields.transactionDate || invoice.fields.paidDate || invoice.receivedAt || "";
  const bankDay = dayOf(bank.date);
  const invoiceDay = invoiceDate ? dayOf(invoiceDate) : Number.NaN;
  const dayGap = Math.abs(bankDay - invoiceDay) / DAY;
  if (!Number.isFinite(bankDay) || !Number.isFinite(invoiceDay)) return false;

  const amount = Number(invoice.fields.amount);
  const invoiceCurrency = String(invoice.fields.currency || "").trim().toUpperCase();
  const amountKnown = Number.isFinite(amount) && amount > 0 && Boolean(invoiceCurrency);
  const sameCurrencyAmount = amountKnown && invoiceCurrency === bank.currency.toUpperCase()
    && Math.round(amount * 100) === Math.round(Math.abs(Number(bank.amount)) * 100);
  const originalAmount = amountKnown && invoiceCurrency === String(bank.origCurrency || "").toUpperCase()
    && bank.origAmount !== undefined
    && Math.round(amount * 100) === Math.round(Math.abs(Number(bank.origAmount)) * 100);

  const normalizedDraftVendor = normalizedAutoMatchVendor(invoice.fields.counterparty);
  const normalizedBankVendor = normalizedAutoMatchVendor(bank.counterparty);
  const googlePlayCrossVendor = /google commerce/.test(normalizedDraftVendor || "")
    && /google play/.test(normalizedBankVendor || "");
  if (dayGap > dateLagDays && !(googlePlayCrossVendor && dayGap <= 31)) return false;
  const meaningfulTokens = (value: string) => new Set(value.toLowerCase().split(/[^a-z0-9]+/).filter((token) =>
    (token.length >= 5 || token === "xai") && !["google", "amazon", "company"].includes(token)));
  const draftTokens = meaningfulTokens(String(invoice.fields.counterparty || ""));
  const bankTokens = meaningfulTokens(bank.counterparty);
  const sharedVendorToken = [...draftTokens].some((token) => bankTokens.has(token));
  const vendorMatch = Boolean(normalizedDraftVendor && normalizedBankVendor
    && (normalizedDraftVendor === normalizedBankVendor || sharedVendorToken || googlePlayCrossVendor));
  // Exact amounts may identify bank abbreviations (for example, GOOGLE*G1AI).
  // Otherwise require a normalized vendor or a distinctive shared vendor token;
  // mismatches remain visible for human review instead of attaching the draft.
  return sameCurrencyAmount || originalAmount || vendorMatch;
}

/** Rows that keep a month from closing, and the exception rows the approver confirms. */
export function closeBlockers(table: MonthTable): MonthRow[] {
  return table.rows.filter((row) => !row.tax && row.status !== "matched");
}

/** Fingerprint of a month's exception list; a confirmation covers exactly this list. */
export function exceptionDigest(table: MonthTable): string {
  const items = table.rows
    .filter((row) => !row.tax && row.exception)
    .map((row) => `${row.id}|${row.exception!.kind}|${row.amount}|${row.currency}`)
    .sort();
  return createHash("sha256").update(items.join("\n")).digest("hex").slice(0, 24);
}

export function isAccountantReportRowExcluded(row: MonthRow) {
  return Boolean(row.tax)
    || Boolean(row.ledger && isOwnerWithdrawalReportExempt(row.ledger))
    || (row.exception?.kind === "owner_withdrawal" && row.exception.satisfied);
}

export function tableCsv(table: MonthTable): string {
  const header = ["date", "status", "counterparty", "description", "amount", "currency", "bank_account", "bank_date", "bank_amount", "bank_reference", "ledger_id", "ledger_date", "ledger_amount", "ledger_category", "documents", "pair_basis", "confidence", "exception", "missing"];
  const quote = (value: unknown) => {
    const text = value === undefined || value === null ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
  };
  const lines = table.rows.filter((row) => !isAccountantReportRowExcluded(row)).map((row) => [
    row.date, row.status, row.counterparty, row.description, row.amount, row.currency,
    row.bank ? `${row.bank.accountId}${row.bank.wallet ? ` ${row.bank.wallet}` : ""}` : "", row.bank?.date, row.bank ? `${row.bank.amount} ${row.bank.currency}` : "", row.bank?.reference,
    row.ledger?.id, row.ledger?.date, row.ledger ? `${row.ledger.amount} ${row.ledger.currency}` : "", row.ledger?.category,
    [...row.documents.map((document) => document.id), ...(row.paymentProof ? [`proof:${row.paymentProof.documentId}`] : [])].join(" "), row.pairBasis, row.confidence,
    row.exception ? `${row.exception.kind}${row.exception.satisfied ? "" : " (proof missing)"}` : "", row.missing,
  ].map(quote).join(","));
  return [header.join(","), ...lines].join("\n") + "\n";
}

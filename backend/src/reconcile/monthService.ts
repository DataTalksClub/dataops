/**
 * Month reconciliation state and actions. A month record (bookkeeping item
 * "reconcile-month", id = YYYY-MM) holds the person-made decisions: manual
 * pairs and unmatches, no-invoice exceptions, per-row payment proofs, the
 * approver's confirmation of the exception list, the open/closed state and
 * an append-only log of every action with who and when. Ledger rows, bank
 * rows and documents are retained; audited void and restore actions change
 * only whether a ledger row participates in ordinary totals and reconciliation.
 * A closed month refuses every change until it is reopened.
 */
import { createHash } from "crypto";
import { GetCommand, PutCommand } from "@aws-sdk/lib-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { TABLE_BOOKKEEPING } from "../db/tableNames";
import {
  BookkeepingItemLockedError,
  createDocumentLink,
  getBookkeepingItem,
  getRawDocument,
  listBookkeepingItems,
  listTransactions,
  putBookkeepingItem,
  transactionSponsorDeal,
  updateBookkeepingTransaction,
  type BookkeepingTransactItem,
} from "../db/bookkeeping";
import {
  bankKeyFor,
  buildMonthTable,
  closeBlockers,
  DEFAULT_TOLERANCES,
  EXCEPTION_KINDS,
  EXCEPTION_POLICIES,
  exceptionDigest,
  isVerifiedBankMatch,
  matchesPendingEmailInvoice,
  pairAll,
  withInvoiceCandidates,
  type BankTx,
  type ClassificationRule,
  type ExceptionKind,
  type IssuedInvoiceCandidate,
  type LedgerRow,
  type ManualDecisions,
  type MonthRow,
  type MonthTable,
  type PendingEmailInvoice,
  type ProcessorSettlement,
  type ReceivedInvoiceDocumentCandidate,
  type ReconcileTolerances,
} from "./month";
import { normalizeDestination } from "./withdrawalDestination";
import { listStatements, rowKeys, type StatementRecord } from "./service";
import { listCrmRecords, listCrmItems } from "../db/sponsorCrm";
import { getIntakeItem } from "../db/intake";
import { getInvoice, listInvoices } from "../invoices/store";
import type { Invoice } from "../invoices/model";
import { isInvoiceIntakeRoute } from "../invoices/intakeRoute";
import { getArtifact } from "../db/artifacts";
import { normalizedAutoMatchVendor } from "../bookkeepingAutoMatch";
import { readTransactionAllocations } from "../bookkeepingAllocations";
import {
  accountantArchiveClassificationGaps,
  accountantCashDate,
  accountantReportDescription,
  accountantReportRowsForPeriod,
  formatAccountantCsv,
  isAccountantReportRowIncluded,
  isBookedEurAmount,
  unconvertedAccountantReportRows,
} from "../finance/accountantReport";

import { accountantPaymentBlockers, paymentRowDigest, validUnpaidDisposition, type InvoiceDisposition } from "../finance/accountantReadiness";
import { assertMonthReady, monthReviewState, type MonthReviewState, type ReviewRow } from "../finance/monthReview";
import { timed, timedSync } from "../requestTiming";
import { preloadBookkeepingTable, withBookkeepingReadSnapshot } from "../db/bookkeepingTableRead";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const LOG_LIMIT = 2000;

export type MonthAction =
  | "pair" | "unpair" | "exception" | "clear-exception" | "void-ledger" | "restore-ledger" | "correct-eur-components" | "attach-proof" | "attach-document"
  | "invoice-disposition" | "import-statement" | "auto-match" | "create-ledger" | "confirm-exceptions" | "close" | "reopen" | "summary";

export type MonthLogEntry = { at: string; by: string; action: MonthAction; detail: Record<string, unknown> };

export type MonthRecord = {
  id: string;
  recordType: "reconcile-month";
  period: string;
  state: "open" | "closed";
  decisions: ManualDecisions;
  invoiceDispositions?: Record<string, InvoiceDisposition>;
  exceptionConfirmation?: { digest: string; by: string; at: string; count: number };
  closed?: { by: string; at: string };
  log: MonthLogEntry[];
  statementSelection?: import("./statementSelection").StatementSelection;
  version: number;
  createdAt: string;
  updatedAt: string;
};

export type ReconcileConfig = {
  rules: ClassificationRule[];
  tolerances: ReconcileTolerances;
  /** Owner-withdrawal destinations a person set, keyed by bank row key. Not month-locked: an annotation, no reconciliation decision. */
  withdrawalDestinations?: Record<string, string>;
};

/**
 * Rules shipped with the code name only public institutions and bank
 * mechanics. Rules naming people (owner withdrawals) or vendors live in the
 * stored config, edited through the API.
 */
export const DEFAULT_RULES: ClassificationRule[] = [
  { id: "revolut-fee", kind: "bank_fee", direction: "out", accounts: ["revolut"], bankType: ["FEE"], category: "Bank fees" },
  { id: "finom-fee", kind: "bank_fee", direction: "out", accounts: ["finom"], counterparty: "^finom\\b", category: "Bank fees" },
  { id: "tk", kind: "tk_debit", direction: "out", counterparty: "techniker krankenkasse|\\btk\\b", category: "Health Insurance" },
  { id: "finanzamt", kind: "tax_debit", direction: "out", counterparty: "finanzamt|bundeskasse|steuerverwaltung", category: "Taxes" },
  { id: "revolut-exchange", kind: "internal_transfer", accounts: ["revolut"], bankType: ["EXCHANGE"] },
];

export class MonthClosedError extends Error {
  statusCode = 409;
  constructor(period: string) { super(`Month ${period} is closed; reopen it first`); }
}
export class MonthConflictError extends Error {
  statusCode = 409;
  constructor() { super("Month record changed; retry"); }
}
export class MonthGateError extends Error {
  statusCode = 409;
  constructor(message: string, readonly blockers: unknown[], readonly reportPeriod?: string) { super(message); }
}
const BANK_ROW_KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const badRequest = (message: string) => Object.assign(new Error(message), { statusCode: 400 });
const notFound = (message: string) => Object.assign(new Error(message), { statusCode: 404 });

const withDefaults = (decisions?: Partial<ManualDecisions>): ManualDecisions => ({
  pairs: decisions?.pairs || [], rejected: decisions?.rejected || [], exceptions: decisions?.exceptions || {}, proofs: decisions?.proofs || {},
});

const monthKey = (period: string) => ({ PK: `RECONCILE-MONTH#${period}`, SK: `RECONCILE-MONTH#${period}` });

function emptyMonth(period: string): MonthRecord {
  const now = new Date().toISOString();
  return {
    id: period, recordType: "reconcile-month", period, state: "open",
    decisions: { pairs: [], rejected: [], exceptions: {}, proofs: {} },
    log: [], version: 0, createdAt: now, updatedAt: now,
  };
}

export async function getMonth(client: DynamoDBDocumentClient, period: string): Promise<MonthRecord> {
  if (!MONTH.test(period)) throw badRequest("period must be YYYY-MM");
  const result = await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: monthKey(period), ConsistentRead: true }));
  if (!result.Item) return emptyMonth(period);
  const { PK: _pk, SK: _sk, ...item } = result.Item;
  const record = item as MonthRecord;
  record.decisions = withDefaults(record.decisions);
  return record;
}

async function listMonths(client: DynamoDBDocumentClient): Promise<MonthRecord[]> {
  return (await listBookkeepingItems(client, "reconcile-month")) as unknown as MonthRecord[];
}

async function writeMonth(client: DynamoDBDocumentClient, record: MonthRecord, expectedVersion: number): Promise<MonthRecord> {
  const next = { ...record, version: expectedVersion + 1, updatedAt: new Date().toISOString(), log: record.log.slice(-LOG_LIMIT) };
  try {
    await client.send(new PutCommand({
      TableName: TABLE_BOOKKEEPING,
      Item: { ...monthKey(record.period), ...next },
      ConditionExpression: expectedVersion === 0 ? "attribute_not_exists(PK)" : "version = :version",
      ...(expectedVersion === 0 ? {} : { ExpressionAttributeValues: { ":version": expectedVersion } }),
    }));
  } catch (error) {
    if ((error as Error).name === "ConditionalCheckFailedException") throw new MonthConflictError();
    throw error;
  }
  return next;
}

/** Apply one logged change to an open month. */
export async function mutateMonth(
  client: DynamoDBDocumentClient,
  period: string,
  by: string,
  action: MonthAction,
  detail: Record<string, unknown>,
  change: (record: MonthRecord) => void,
  options: { allowClosed?: boolean } = {},
): Promise<MonthRecord> {
  const record = await getMonth(client, period);
  if (record.state === "closed" && !options.allowClosed) throw new MonthClosedError(period);
  const expected = record.version;
  change(record);
  record.log.push({ at: new Date().toISOString(), by, action, detail });
  return writeMonth(client, record, expected);
}

/**
 * Build a transactional month Put item that logs an action on an open month,
 * conditioned atomically on the month remaining open and at its read version.
 */
export function buildOpenMonthLogTransactItem(
  record: MonthRecord,
  by: string,
  action: MonthAction,
  detail: Record<string, unknown>,
  at = new Date().toISOString(),
): BookkeepingTransactItem {
  if (record.state === "closed") throw new MonthClosedError(record.period);
  const expectedVersion = record.version;
  const next: MonthRecord = {
    ...record,
    state: "open",
    version: expectedVersion + 1,
    updatedAt: at,
    log: [...record.log, { at, by, action, detail }].slice(-LOG_LIMIT),
  };
  return {
    Put: {
      TableName: TABLE_BOOKKEEPING,
      Item: { ...monthKey(record.period), ...next },
      ...(expectedVersion === 0
        ? { ConditionExpression: "attribute_not_exists(PK)" }
        : {
            ConditionExpression: "#version = :version AND #state = :open",
            ExpressionAttributeNames: { "#version": "version", "#state": "state" },
            ExpressionAttributeValues: { ":version": expectedVersion, ":open": "open" },
          }),
    },
  };
}

export async function getConfig(client: DynamoDBDocumentClient): Promise<ReconcileConfig> {
  const stored = await getBookkeepingItem(client, "reconcile-config", "default");
  return {
    rules: Array.isArray(stored?.rules) ? (stored!.rules as ClassificationRule[]) : DEFAULT_RULES,
    tolerances: { ...DEFAULT_TOLERANCES, ...((stored?.tolerances as Partial<ReconcileTolerances>) || {}) },
    ...(stored?.withdrawalDestinations && typeof stored.withdrawalDestinations === "object"
      ? { withdrawalDestinations: stored.withdrawalDestinations as Record<string, string> } : {}),
  };
}

export function validateConfig(input: unknown): string[] {
  const problems: string[] = [];
  const value = (input || {}) as Record<string, unknown>;
  if (value.rules !== undefined) {
    if (!Array.isArray(value.rules) || value.rules.length > 500) problems.push("rules must be an array of at most 500 rules");
    else value.rules.forEach((rule: Record<string, unknown>, index: number) => {
      if (!rule || typeof rule.id !== "string" || !rule.id) problems.push(`rule ${index} id`);
      if (![...EXCEPTION_KINDS, "known_vendor"].includes(String(rule?.kind))) problems.push(`rule ${index} kind`);
      for (const field of ["counterparty", "reference"]) {
        if (rule?.[field] === undefined) continue;
        try { new RegExp(String(rule[field]), "i"); } catch { problems.push(`rule ${index} ${field} is not a valid pattern`); }
      }
      if (rule?.direction !== undefined && !["in", "out"].includes(String(rule.direction))) problems.push(`rule ${index} direction`);
      if (rule?.destination !== undefined && !normalizeDestination(rule.destination)) problems.push(`rule ${index} destination must be a short account code such as n26`);
    });
  }
  if (value.withdrawalDestinations !== undefined) {
    const destinations = value.withdrawalDestinations;
    if (!destinations || typeof destinations !== "object" || Array.isArray(destinations)) problems.push("withdrawalDestinations must be an object of bank row key to account code");
    else for (const [key, code] of Object.entries(destinations as Record<string, unknown>)) {
      if (!BANK_ROW_KEY.test(key) || !normalizeDestination(code)) problems.push(`withdrawalDestinations.${key.slice(0, 40)}`);
    }
  }
  if (value.tolerances !== undefined) {
    const tolerances = value.tolerances as Record<string, unknown>;
    for (const [field, max] of [["dateLagDays", 31], ["fxSpreadPct", 0.2], ["feeTolerance", 100], ["namedFxSpreadPct", 0.3], ["namedMismatchPct", 0.5]] as const) {
      if (tolerances[field] !== undefined && !(typeof tolerances[field] === "number" && (tolerances[field] as number) >= 0 && (tolerances[field] as number) <= max)) problems.push(`tolerances.${field} must be a number 0..${max}`);
    }
  }
  return problems;
}

export async function saveConfig(client: DynamoDBDocumentClient, input: Partial<ReconcileConfig>, by: string): Promise<ReconcileConfig> {
  const problems = validateConfig(input);
  if (problems.length) throw badRequest(`invalid reconcile config: ${problems.join(", ")}`);
  const current = await getConfig(client);
  const withdrawalDestinations = input.withdrawalDestinations ?? current.withdrawalDestinations;
  const next = {
    rules: input.rules ?? current.rules, tolerances: { ...current.tolerances, ...(input.tolerances || {}) },
    ...(withdrawalDestinations ? { withdrawalDestinations } : {}),
  };
  await client.send(new PutCommand({
    TableName: TABLE_BOOKKEEPING,
    Item: { PK: "RECONCILE-CONFIG#default", SK: "RECONCILE-CONFIG#default", id: "default", ...next, updatedBy: by, updatedAt: new Date().toISOString() },
  }));
  return next;
}

/** Set, or with no code clear, the account one owner withdrawal went to. Allowed in a closed month: it changes no reconciliation result. */
export async function setWithdrawalDestination(client: DynamoDBDocumentClient, bankKey: string, destination: unknown, by: string): Promise<ReconcileConfig> {
  if (!BANK_ROW_KEY.test(bankKey)) throw badRequest("bankKey is required");
  const cleared = destination === null || destination === undefined || String(destination).trim() === "";
  const code = cleared ? null : normalizeDestination(destination);
  if (!cleared && !code) throw badRequest("destination must be a short account code such as n26, revolut or sparkasse");
  const current = await getConfig(client);
  const withdrawalDestinations = { ...(current.withdrawalDestinations || {}) };
  if (code) withdrawalDestinations[bankKey] = code;
  else delete withdrawalDestinations[bankKey];
  return saveConfig(client, { withdrawalDestinations }, by);
}

/** Every stored bank row, rows repeated by an overlapping statement of the same account kept once (earliest upload wins). */
export function bankRowsFrom(statements: StatementRecord[]): BankTx[] {
  const seen = new Set<string>();
  const rows: BankTx[] = [];
  const byUpload = [...statements].sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id));
  for (const record of byUpload) {
    const keys = rowKeys(record.rows);
    record.rows.forEach((row, index) => {
      const key = bankKeyFor(record.accountId, keys[index]);
      if (seen.has(key)) return;
      seen.add(key);
      rows.push({
        key, accountId: record.accountId, statementId: record.id,
        date: row.date, amount: row.amount, currency: row.currency, counterparty: row.counterparty,
        ...(row.wallet ? { wallet: row.wallet } : {}),
        ...(row.reference ? { reference: row.reference } : {}),
        ...(row.bankId ? { bankId: row.bankId } : {}),
        ...(row.bankType ? { bankType: row.bankType } : {}),
        ...(row.origAmount ? { origAmount: row.origAmount, origCurrency: row.origCurrency } : {}),
        ...(row.fee ? { fee: row.fee } : {}),
        ...(row.relatedBankId ? { relatedBankId: row.relatedBankId } : {}),
      });
    });
  }
  return rows;
}

const signed = (amount: unknown, entryType: unknown, item?: Record<string, unknown>) => {
  const value = Math.abs(Number(amount || 0));
  if (String(item?.subtype || "") === "Refund" || String(item?.sourceKey || "").startsWith("credit-note:")) {
    return value.toFixed(2);
  }
  return (entryType === "expense" ? -value : value).toFixed(2);
};

export function ledgerRowsFrom(transactions: Array<Record<string, unknown>>, links: Array<Record<string, unknown>>): LedgerRow[] {
  const documents = new Map<string, LedgerRow["documents"]>();
  for (const link of links) {
    if (link.coverageType !== "evidence") continue;
    const list = documents.get(String(link.transactionId)) || [];
    list.push({ id: String(link.documentId) });
    documents.set(String(link.transactionId), list);
  }
  return transactions
    .filter((item) => item.amount !== undefined && (item.paidDate || item.transactionDate))
    .map((item) => {
      const own = documents.get(String(item.id)) || [];
      const invoiceId = typeof item.invoiceId === "string" && item.invoiceId ? item.invoiceId : undefined;
      const invoiceDocumentId = typeof item.documentArtifactId === "string" && item.documentArtifactId
        ? item.documentArtifactId
        : invoiceId;
      const extra = invoiceDocumentId ? [{ id: invoiceDocumentId, ...(invoiceId ? { invoiceId } : {}) }] : [];
      const projectedDocuments: LedgerRow["documents"] = own.map((document) => ({ ...document }));
      for (const document of extra) {
        const existing = projectedDocuments.find((candidate) => candidate.id === document.id);
        if (existing) {
          if (document.invoiceId) existing.invoiceId = document.invoiceId;
        } else projectedDocuments.push(document);
      }
      return {
        id: String(item.id),
        date: String(item.paidDate || item.transactionDate).slice(0, 10),
        amount: signed(item.amount, item.entryType, item),
        currency: String(item.currency || "EUR").toUpperCase(),
        ...(item.amountEur ? { amountEur: signed(item.amountEur, item.entryType, item) } : {}),
        counterparty: String(item.counterparty || item.description || ""),
        ...(item.description ? { description: String(item.description) } : {}),
        ...(item.category ? { category: String(item.category) } : {}),
        ...(item.ownerPayType ? { ownerPayType: String(item.ownerPayType) } : {}),
        ...(item.subtype ? { subtype: String(item.subtype) } : {}),
        ...(item.rateSource ? { rateSource: String(item.rateSource) } : {}),
        ...(item.statementRef ? { statementRef: String(item.statementRef) } : {}),
        ...(item.invoiceNumber ? { invoiceNumber: String(item.invoiceNumber) } : {}),
        ...(item.sourceType ? { sourceType: String(item.sourceType) } : {}),
        documents: projectedDocuments,
      };
    });
}

export type MonthView = MonthTable & {
  state: MonthRecord["state"];
  reportPeriod: string;
  paymentReadiness: ReturnType<typeof accountantPaymentBlockers>;
  version: number;
  invoiceDispositions: Record<string, InvoiceDisposition>;
  closed?: MonthRecord["closed"];
  exceptionConfirmation?: MonthRecord["exceptionConfirmation"] & { current: boolean };
  exceptionDigest: string;
  blockers: number;
  statements: Array<{ id: string; accountId: string; filename?: string; from?: string; to?: string }>;
  exceptionPolicies: typeof EXCEPTION_POLICIES;
  log: MonthLogEntry[];
};

export type Snapshot = {
  bank: BankTx[];
  ledger: LedgerRow[];
  issuedInvoices: IssuedInvoiceCandidate[];
  receivedInvoiceDocuments: ReceivedInvoiceDocumentCandidate[];
  statements: StatementRecord[];
  months: Map<string, MonthRecord>;
  config: ReconcileConfig;
  pendingEmailInvoices: PendingEmailInvoice[];
  transactions: Awaited<ReturnType<typeof listTransactions>>;
  invoices: Invoice[];
};

const DATE_PREFIX = /^\d{4}-\d{2}-\d{2}$/;

function cleanDescriptionCounterparty(value: unknown): string {
  const cleaned = String(value || "")
    .trim()
    .replace(/^\d{4}-\d{2}-\d{2}[-_\s]+/, "")
    .replace(/\.(?:pdf|png|jpe?g)$/i, "")
    .trim();
  return /[a-z]/i.test(cleaned) ? cleaned : "";
}

export function issuedInvoicesFrom(
  financeRaw: Array<Record<string, unknown>>,
  deals: Array<Record<string, unknown>>,
  organizations: Array<Record<string, unknown>>,
  transactions: Array<Record<string, unknown>>,
): IssuedInvoiceCandidate[] {
  const orgName = new Map(organizations.map((org) => [String(org.id), String(org.name || "")]));
  const dealById = new Map(deals.map((deal) => [String(deal.id), deal]));
  return financeRaw
    .filter((item) => typeof item.dealId === "string" && !item.voidedAt)
    .flatMap((item): IssuedInvoiceCandidate[] => {
      const dealId = String(item.dealId);
      const invoiceNumber = typeof item.invoiceNumber === "string" ? item.invoiceNumber.trim() : "";
      const amountDue = Number(item.amountDue || 0);
      const date = String(item.issuedOn || item.dueOn || "").slice(0, 10);
      if (!invoiceNumber || !(amountDue > 0) || !DATE_PREFIX.test(date)) return [];
      const paymentLinkIds = Array.isArray(item.paymentLinkIds) ? item.paymentLinkIds : [];
      const paid = paymentLinkIds.length > 0
        || item.paymentState === "paid"
        || transactions.some((tx) => String(tx.sponsorDealId || "") === dealId || String(tx.id || "") === dealId || String(tx.id || "").startsWith(`receipt-${dealId}`));
      if (paid) return [];
      const deal = dealById.get(dealId);
      const organizationName = deal && typeof deal.organizationId === "string" ? orgName.get(deal.organizationId) : undefined;
      const counterparty = String(organizationName || deal?.name || item.counterparty || "").trim();
      if (!counterparty) return [];
      return [{
        id: dealId,
        date,
        amount: amountDue.toFixed(2),
        currency: String(item.currency || "EUR").trim().toUpperCase(),
        counterparty,
        ...(deal?.name ? { description: String(deal.name) } : {}),
        invoiceNumber,
        paid: false,
        voided: false,
        documents: [{ id: dealId }],
      }];
    });
}

export function receivedInvoiceDocumentsFrom(
  documents: Array<Record<string, unknown>>,
  invoices: Invoice[],
  transactions: Array<Record<string, unknown>>,
  links: Array<Record<string, unknown>>,
): ReceivedInvoiceDocumentCandidate[] {
  const linkedDocIds = new Set(
    links
      .filter((link) => link.coverageType === "evidence" && link.documentId)
      .map((link) => String(link.documentId)),
  );
  const txIds = new Set(transactions.map((tx) => String(tx.id)));
  const txInvoiceIds = new Set(transactions.map((tx) => String(tx.invoiceId || "")).filter(Boolean));
  const txArtifactIds = new Set(transactions.map((tx) => String(tx.documentArtifactId || "")).filter(Boolean));
  const txSourceKeys = new Set(transactions.map((tx) => String(tx.sourceKey || "")).filter(Boolean));
  const bookedChecksums = new Set<string>();

  for (const doc of documents) {
    if (linkedDocIds.has(String(doc.id)) || Number(doc.linkRefCount || 0) > 0) {
      const sum = sourceChecksum(doc.sha256);
      if (sum) bookedChecksums.add(sum);
    }
  }

  const isInvoiceBooked = (invoice: Invoice) =>
    txIds.has(invoice.id)
    || Boolean(invoice.ledgerTransactionId && txIds.has(invoice.ledgerTransactionId))
    || txInvoiceIds.has(invoice.id)
    || Boolean(invoice.source?.artifactId && txArtifactIds.has(invoice.source.artifactId))
    || Boolean(invoice.fields?.invoiceNumber && txSourceKeys.has(`credit-note:${invoice.fields.invoiceNumber}`));

  for (const invoice of invoices) {
    if (isInvoiceBooked(invoice)) {
      const sum = sourceChecksum(invoice.source?.checksum);
      if (sum) bookedChecksums.add(sum);
    }
  }

  const out: ReceivedInvoiceDocumentCandidate[] = [];
  const seenChecksums = new Set<string>();

  for (const invoice of invoices) {
    if (invoice.status === "rejected" || isInvoiceBooked(invoice)) continue;
    const date = String(invoice.fields?.paidDate || invoice.fields?.transactionDate || "").slice(0, 10);
    const amount = Number(invoice.fields?.amount || 0);
    const currency = String(invoice.fields?.currency || "").trim().toUpperCase();
    const counterparty = String(
      invoice.fields?.counterparty
      || (invoice.fields?.invoiceNumber ? cleanDescriptionCounterparty(invoice.fields?.description) : "")
      || "",
    ).trim();
    if (!DATE_PREFIX.test(date)) continue;
    const direction = invoice.extraction?.direction === "income" ? "income" : "expense";
    const amountEur = invoice.fields?.amountEur || invoice.fields?.grossAmountEur;
    const artifactId = invoice.source?.artifactId || invoice.id;
    const sum = sourceChecksum(invoice.source?.checksum);
    if (sum) seenChecksums.add(sum);
    const subtype = typeof invoice.fields?.subtype === "string" && invoice.fields.subtype ? String(invoice.fields.subtype) : undefined;
    const docType = typeof invoice.extraction?.documentType === "string" && invoice.extraction.documentType
      ? String(invoice.extraction.documentType)
      : undefined;
    out.push({
      id: invoice.id,
      documentId: artifactId,
      invoiceId: invoice.id,
      date,
      amount: Number.isFinite(amount) && amount > 0 ? amount.toFixed(2) : String(invoice.fields?.amount ?? ""),
      currency,
      ...(amountEur ? { amountEur: String(amountEur) } : {}),
      counterparty,
      ...(invoice.fields?.description ? { description: String(invoice.fields.description) } : {}),
      ...(invoice.fields?.invoiceNumber ? { invoiceNumber: String(invoice.fields.invoiceNumber) } : {}),
      direction,
      ...(subtype ? { subtype } : {}),
      ...(docType ? { docType } : {}),
      ...(invoice.ledgerTransactionId ? { ledgerTransactionId: invoice.ledgerTransactionId } : {}),
      ...(sum ? { sha256: sum } : {}),
      needsReview: Boolean(invoice.extraction?.needsReview) || !Number.isFinite(amount) || amount <= 0 || !/^[A-Z]{3}$/.test(currency) || !counterparty,
      documents: [{ id: artifactId, invoiceId: invoice.id }],
    });
  }

  for (const doc of documents) {
    const docId = String(doc.id || "");
    if (!docId || doc.status !== "active") continue;
    if (!["invoice", "receipt", "credit-note"].includes(String(doc.documentType || ""))) continue;
    if (linkedDocIds.has(docId) || Number(doc.linkRefCount || 0) > 0 || txIds.has(docId) || txArtifactIds.has(docId) || txInvoiceIds.has(docId)) continue;
    const sum = sourceChecksum(doc.sha256);
    if (sum && (bookedChecksums.has(sum) || seenChecksums.has(sum))) continue;
    const facts = doc.facts && typeof doc.facts === "object" && !Array.isArray(doc.facts)
      ? (doc.facts as Record<string, unknown>)
      : doc;
    const extraction = facts.extraction && typeof facts.extraction === "object" && !Array.isArray(facts.extraction)
      ? (facts.extraction as Record<string, unknown>)
      : undefined;
    const date = String(facts.paidDate || facts.transactionDate || facts.date || doc.paidDate || doc.transactionDate || doc.date || "").slice(0, 10);
    const amount = Number(facts.amount ?? facts.grossAmount ?? doc.amount ?? doc.grossAmount ?? 0);
    const currency = String(facts.currency ?? doc.currency ?? "").trim().toUpperCase();
    const counterparty = String(facts.counterparty ?? facts.vendor ?? doc.counterparty ?? doc.vendor ?? "").trim();
    if (!DATE_PREFIX.test(date)) continue;
    const rawDirection = String(extraction?.direction ?? facts.direction ?? facts.entryType ?? doc.direction ?? doc.entryType ?? "expense").toLowerCase();
    const direction = rawDirection === "income" ? "income" : "expense";
    const amountEur = facts.amountEur ?? facts.grossAmountEur ?? doc.amountEur ?? doc.grossAmountEur;
    const invoiceNumber = facts.invoiceNumber ?? doc.invoiceNumber;
    const description = facts.description ?? doc.description;
    if (sum) seenChecksums.add(sum);
    const subtype = typeof facts.subtype === "string" && facts.subtype
      ? String(facts.subtype)
      : typeof doc.subtype === "string" && doc.subtype ? String(doc.subtype) : undefined;
    const rawDocType = extraction?.documentType ?? facts.docType ?? (facts as Record<string, unknown>).documentType ?? doc.documentType ?? (doc as Record<string, unknown>).docType;
    const docType = typeof rawDocType === "string" && rawDocType ? String(rawDocType) : undefined;
    out.push({
      id: docId,
      documentId: docId,
      date,
      amount: Number.isFinite(amount) && amount > 0 ? amount.toFixed(2) : String(facts.amount ?? facts.grossAmount ?? doc.amount ?? doc.grossAmount ?? ""),
      currency,
      ...(amountEur !== undefined && Number(amountEur) > 0 ? { amountEur: String(amountEur) } : {}),
      counterparty,
      ...(description ? { description: String(description) } : {}),
      ...(invoiceNumber ? { invoiceNumber: String(invoiceNumber) } : {}),
      direction,
      ...(subtype ? { subtype } : {}),
      ...(docType ? { docType } : {}),
      ...(sum ? { sha256: sum } : {}),
      needsReview: extraction?.needsReview === true || facts.needsReview === true || doc.needsReview === true || !Number.isFinite(amount) || amount <= 0 || !/^[A-Z]{3}$/.test(currency) || !counterparty,
      documents: [{ id: docId }],
    });
  }

  return out;
}

async function listPendingEmailInvoices(
  client: DynamoDBDocumentClient,
  allInvoices: Invoice[],
  scope?: { bank: BankTx[]; dateLagDays: number },
): Promise<PendingEmailInvoice[]> {
  const pending = allInvoices.filter((invoice) => {
    if (invoice.status !== "pending" || !Array.isArray(invoice.source?.intakeItemIds) || !invoice.source.intakeItemIds.length) return false;
    if (!scope) return true;
    if (!scope.bank.length) return false;
    // Undated drafts may use the arrival date, which is on the intake item.
    if (!invoice.fields?.transactionDate && !invoice.fields?.paidDate) return true;
    return scope.bank.some((row) => matchesPendingEmailInvoice(row, { fields: invoice.fields }, scope.dateLagDays));
  });
  const candidates = await Promise.all(pending.map(async (invoice) => {
    const intake = await getIntakeItem(client, invoice.source.intakeItemIds[0]);
    if (!intake || !isInvoiceIntakeRoute(intake.metadata?.recipientRoute)) return null;
    return {
      id: invoice.id,
      artifactId: invoice.source.artifactId,
      ...(intake.sourceReceivedAt ? { receivedAt: intake.sourceReceivedAt } : {}),
      fields: invoice.fields,
      ...(invoice.extraction?.direction ? { direction: invoice.extraction.direction } : {}),
    } satisfies PendingEmailInvoice;
  }));
  return candidates.filter((candidate): candidate is PendingEmailInvoice => candidate !== null);
}

type SnapshotInputs = {
  statements?: Awaited<ReturnType<typeof listStatements>>;
  transactions?: Awaited<ReturnType<typeof listTransactions>>;
  links?: Awaited<ReturnType<typeof listBookkeepingItems>>;
  documents?: Awaited<ReturnType<typeof listBookkeepingItems>>;
  invoices?: Awaited<ReturnType<typeof listInvoices>>;
};
export type SnapshotPreload = { [K in keyof SnapshotInputs]: SnapshotInputs[K] | Promise<NonNullable<SnapshotInputs[K]>> };
type SnapshotOptions = {
  preloaded?: SnapshotPreload;
  includePendingEmailInvoices?: boolean;
  pendingEmailInvoicePeriods?: readonly string[];
};

export async function snapshot(
  client: DynamoDBDocumentClient,
  options: SnapshotOptions = {},
): Promise<Snapshot> {
  return withBookkeepingReadSnapshot(() => readSnapshot(client, options));
}

async function readSnapshot(
  client: DynamoDBDocumentClient,
  options: SnapshotOptions,
): Promise<Snapshot> {
  const preloaded = options.preloaded || {};
  // Statements, transactions, links, documents, invoices and months all live
  // in the bookkeeping table: one read of it serves every list below.
  preloadBookkeepingTable(client);
  const [statements, transactions, links, documents, invoices, deals, organizations, financeRaw, months, config] = await timed("read", () => Promise.all([
    preloaded.statements ?? listStatements(client),
    preloaded.transactions ?? listTransactions(client),
    preloaded.links ?? listBookkeepingItems(client, "link"),
    preloaded.documents ?? listBookkeepingItems(client, "document"),
    preloaded.invoices ?? listInvoices(client),
    listCrmRecords(client, "deal"),
    listCrmRecords(client, "organization"),
    listCrmItems(client, "SPONSOR_FINANCE#"),
    listMonths(client),
    getConfig(client),
  ]));
  const bank = bankRowsFrom(statements);
  const pendingPeriods = options.pendingEmailInvoicePeriods;
  const pendingScope = pendingPeriods && {
    bank: bank.filter((row) => pendingPeriods.includes(row.date.slice(0, 7))),
    dateLagDays: config.tolerances.dateLagDays,
  };
  const pendingEmailInvoices = options.includePendingEmailInvoices === false
    ? []
    : await timed("intake", () => listPendingEmailInvoices(client, invoices, pendingScope));
  return timedSync("derive", () => {
    const baseLedger = ledgerRowsFrom(transactions, links);
    const issuedInvoices = issuedInvoicesFrom(financeRaw, deals, organizations, transactions);
    const receivedInvoiceDocuments = receivedInvoiceDocumentsFrom(documents, invoices, transactions, links);
    return {
      bank,
      ledger: withInvoiceCandidates(baseLedger, { issuedInvoices, receivedInvoiceDocuments, tolerances: config.tolerances }),
      issuedInvoices,
      receivedInvoiceDocuments,
      statements,
      months: new Map(months.map((month) => [month.period, { ...month, decisions: withDefaults(month.decisions) }])),
      config,
      pendingEmailInvoices,
      transactions,
      invoices,
    };
  });
}

/** All months' decisions merged: pairs are global, so every month's manual pairs and unmatches apply everywhere. */
export function mergedDecisions(months: Map<string, MonthRecord>): ManualDecisions {
  const merged: ManualDecisions = { pairs: [], rejected: [], exceptions: {}, proofs: {} };
  for (const month of [...months.values()].sort((left, right) => left.period.localeCompare(right.period))) {
    merged.pairs.push(...month.decisions.pairs);
    merged.rejected.push(...month.decisions.rejected);
    Object.assign(merged.exceptions, month.decisions.exceptions);
    Object.assign(merged.proofs, month.decisions.proofs);
  }
  return merged;
}

function unresolvedCloseRows(table: MonthTable, dispositions: Record<string, InvoiceDisposition> = {}) {
  return closeBlockers(table).filter((row) => !validUnpaidDisposition(row, dispositions[row.id], table.period));
}

function monthTableFor(period: string, data: Snapshot, pairing: ReturnType<typeof pairAll>, decisions: ManualDecisions) {
  return buildMonthTable({
    period,
    bank: data.bank,
    ledger: data.ledger,
    issuedInvoices: data.issuedInvoices,
    receivedInvoiceDocuments: data.receivedInvoiceDocuments,
    pendingEmailInvoices: data.pendingEmailInvoices,
    decisions,
    rules: data.config.rules,
    tolerances: data.config.tolerances,
    pairing,
    withdrawalDestinations: data.config.withdrawalDestinations,
  });
}

function viewFor(period: string, data: Snapshot, pairing: ReturnType<typeof pairAll>, decisions: ManualDecisions): MonthView {
  const record = data.months.get(period) || emptyMonth(period);
  const table = monthTableFor(period, data, pairing, decisions);
  const digest = exceptionDigest(table);
  return {
    ...table,
    reportPeriod: period,
    paymentReadiness: accountantPaymentBlockers(period, table.rows, record.invoiceDispositions),
    state: record.state,
    version: record.version,
    invoiceDispositions: record.invoiceDispositions || {},
    ...(record.closed ? { closed: record.closed } : {}),
    ...(record.exceptionConfirmation ? { exceptionConfirmation: { ...record.exceptionConfirmation, current: record.exceptionConfirmation.digest === digest } } : {}),
    exceptionDigest: digest,
    blockers: unresolvedCloseRows(table, record.invoiceDispositions).length,
    statements: data.statements
      .filter((statement) => !(statement.to && statement.to < `${period}-01`) && !(statement.from && statement.from > `${period}-31`))
      .map((statement) => ({ id: statement.id, accountId: statement.accountId, ...(statement.filename ? { filename: statement.filename } : {}), ...(statement.from ? { from: statement.from } : {}), ...(statement.to ? { to: statement.to } : {}) })),
    exceptionPolicies: EXCEPTION_POLICIES,
    log: record.log,
  };
}

export async function buildMonths(client: DynamoDBDocumentClient, periods: string[]): Promise<MonthView[]> {
  for (const period of periods) if (!MONTH.test(period)) throw badRequest("period must be YYYY-MM");
  const data = await snapshot(client);
  const decisions = mergedDecisions(data.months);
  const pairing = pairAll(data.bank, data.ledger, decisions, data.config.tolerances, undefined, {
    issuedInvoices: data.issuedInvoices,
    receivedInvoiceDocuments: data.receivedInvoiceDocuments,
  });
  return timedSync("view", () => periods.map((period) => viewFor(period, data, pairing, decisions)));
}

export async function buildMonth(client: DynamoDBDocumentClient, period: string): Promise<MonthView> {
  return (await buildMonths(client, [period]))[0];
}

function accountantExcluded(row: MonthRow) {
  return row.tax || Boolean(row.exception?.satisfied && ["internal_transfer", "owner_withdrawal"].includes(row.exception.kind))
    || Boolean(row.ledger && !isAccountantReportRowIncluded({ ...row.ledger, entryType: Number(row.amount) < 0 ? "expense" : "income" }));
}

function reviewStateFor(view: Pick<MonthView, "period" | "rows" | "invoiceDispositions">, data: Snapshot, alsoTransactionIds?: ReadonlySet<string>): MonthReviewState {
  return monthReviewState({
    period: view.period,
    transactions: data.transactions,
    invoices: data.invoices,
    monthRows: view.rows,
    dispositions: view.invoiceDispositions,
    excludedLedgerIds: new Set(view.rows.flatMap((row) => accountantExcluded(row) && row.ledger ? [row.ledger.id] : [])),
    feeLedgerIds: new Set(view.rows.flatMap((row) => row.exception?.kind === "bank_fee" && row.exception.satisfied && row.ledger ? [row.ledger.id] : [])),
    alsoTransactionIds,
  });
}

/** Which rows of each month are pending review, reviewed or exempt, and which lack a category. */
export async function loadMonthReviews(client: DynamoDBDocumentClient, periods: string[]): Promise<MonthReviewState[]> {
  for (const period of periods) if (!MONTH.test(period)) throw badRequest("period must be YYYY-MM");
  const data = await snapshot(client);
  const decisions = mergedDecisions(data.months);
  const pairing = pairAll(data.bank, data.ledger, decisions, data.config.tolerances, undefined, {
    issuedInvoices: data.issuedInvoices,
    receivedInvoiceDocuments: data.receivedInvoiceDocuments,
  });
  return timedSync("view", () => periods.map((period) => reviewStateFor(viewFor(period, data, pairing, decisions), data)));
}

const DAY_MS = 86_400_000;
// A payment and its bank line may sit this many days apart (the window the record's statement match uses).
const STATEMENT_MATCH_DAYS = 10;

function matchPeriods(transaction: Readonly<Record<string, unknown>>) {
  const day = String(transaction.paidDate || transaction.transactionDate || "").slice(0, 10);
  const at = DATE_PREFIX.test(day) ? Date.parse(`${day}T00:00:00Z`) : NaN;
  if (!Number.isFinite(at)) return [];
  const month = (time: number) => new Date(time).toISOString().slice(0, 7);
  const periods = new Set([month(at - STATEMENT_MATCH_DAYS * DAY_MS), month(at), month(at + STATEMENT_MATCH_DAYS * DAY_MS)]);
  return [...periods].sort();
}

// Every distinct value in use, the most common spelling winning among case and space variants.
function valuesInUse(transactions: ReadonlyArray<Record<string, unknown>>, field: string) {
  const byKey = new Map<string, Map<string, number>>();
  for (const transaction of transactions) {
    const value = String(transaction[field] ?? "").trim();
    if (!value) continue;
    const spellings = byKey.get(value.toLowerCase()) || new Map<string, number>();
    spellings.set(value, (spellings.get(value) || 0) + 1);
    byKey.set(value.toLowerCase(), spellings);
  }
  return [...byKey.values()]
    .map((spellings) => [...spellings.entries()].sort((a, b) => b[1] - a[1])[0][0])
    .sort((a, b) => a.localeCompare(b));
}

/**
 * What one posted transaction's record shows beside its own fields, from one
 * read of the books: the rows of the months a bank line for it can sit in,
 * the statement it is paired with, its review row with the month that holds
 * it, its evidence links and documents, and the Type and Category values in use.
 */
export async function transactionRecordContext(client: DynamoDBDocumentClient, transaction: Readonly<Record<string, unknown>>) {
  return withBookkeepingReadSnapshot(async () => {
    // The links and documents the record lists come from the same one read of the table as the snapshot.
    preloadBookkeepingTable(client);
    const periods = matchPeriods(transaction);
    const books = { links: listBookkeepingItems(client, "link"), documents: listBookkeepingItems(client, "document") };
    const [links, documents, data] = await Promise.all([
      books.links, books.documents, readSnapshot(client, { preloaded: books, pendingEmailInvoicePeriods: periods }),
    ]);
    return timedSync("record", () => transactionRecordFrom(transaction, links, documents, data, periods));
  });
}

function transactionRecordFrom(
  transaction: Readonly<Record<string, unknown>>,
  links: Awaited<ReturnType<typeof listBookkeepingItems>>,
  documents: Awaited<ReturnType<typeof listBookkeepingItems>>,
  data: Snapshot,
  periods: readonly string[],
) {
  const id = String(transaction.id || "");
  const decisions = mergedDecisions(data.months);
  const pairing = pairAll(data.bank, data.ledger, decisions, data.config.tolerances, undefined, {
    issuedInvoices: data.issuedInvoices,
    receivedInvoiceDocuments: data.receivedInvoiceDocuments,
  });
  const views = periods.map((period) => ({
    ...monthTableFor(period, data, pairing, decisions),
    invoiceDispositions: data.months.get(period)?.invoiceDispositions || {},
  }));
  let review: (ReviewRow & { period: string }) | null = null;
  for (const view of views) {
    const row = reviewStateFor(view, data).rows.find((candidate) => candidate.id === id);
    if (row) { review = { ...row, period: view.period }; break; }
  }
  const statementIds = new Set(views.flatMap((view) => view.rows)
    .filter((row) => row.ledger?.id === id && row.bank?.statementId).map((row) => String(row.bank!.statementId)));
  const statement = statementIds.size === 1 ? data.statements.find((candidate) => statementIds.has(candidate.id)) || null : null;
  const evidence = links.filter((link) => String(link.transactionId) === id && link.coverageType === "evidence");
  const linked = new Set(evidence.map((link) => String(link.documentId)));
  return {
    months: views.map((view) => ({ period: view.period, rows: view.rows })),
    statement,
    review,
    links: evidence,
    documents: documents.filter((document) => linked.has(String(document.id))),
    vocabulary: { subtype: valuesInUse(data.transactions, "subtype"), category: valuesInUse(data.transactions, "category") },
  };
}

async function unavailableReportEvidence(client: DynamoDBDocumentClient, row: MonthRow, bookedIds: Set<string>) {
  const unavailable: string[] = [];
  if (row.paymentProof && (await getRawDocument(client, row.paymentProof.documentId))?.status !== "active") unavailable.push("required payment proof is missing or inactive");
  if (row.processorFunding) return unavailable;
  for (const document of row.documents) {
    const raw = await getRawDocument(client, document.id);
    if (raw?.status !== "active" && !(await confirmedInvoiceSource(client, document))) unavailable.push(`required invoice/receipt ${document.id} is missing or inactive`);
  }
  if (!row.ledger || !bookedIds.has(row.ledger.id)) unavailable.push("verified payment must be booked in the ledger before export");
  return unavailable;
}

/** Reconciliation and the report share the same source and verified cash-period assignment. */
export async function prepareAccountantReport(
  client: DynamoDBDocumentClient, period: string,
  transactions?: Awaited<ReturnType<typeof listTransactions>>,
) {
  if (!MONTH.test(period)) throw badRequest("Select a report month: reportPeriod must be YYYY-MM");
  const booked = transactions || await listTransactions(client);
  const data = await snapshot(client, { preloaded: { transactions: booked } });
  const decisions = mergedDecisions(data.months);
  const pairing = pairAll(data.bank, data.ledger, decisions, data.config.tolerances, undefined, {
    issuedInvoices: data.issuedInvoices, receivedInvoiceDocuments: data.receivedInvoiceDocuments,
  });
  const view = viewFor(period, data, pairing, decisions);
  const omitted = new Set<string>();
  const blockers: Array<Record<string, unknown>> = [];
  const bookedIds = new Set(booked.map((row) => String(row.id)));
  const reportDates = new Map<string, string>();
  const eurByLedger = new Map<string, string>();
  const bankViews = new Map<string, MonthView>();
  const movedRows = new Set<string>();
  const fundingIds = new Set<string>();
  const appendBlocker = (row: MonthRow, reason: string) => blockers.push({
    reportPeriod: period, period, rowId: row.id, date: row.date, counterparty: row.counterparty,
    amount: row.amount, currency: row.currency, status: row.status, reason, rowDigest: paymentRowDigest(row, period),
  });
  for (const row of view.rows) {
    if (validUnpaidDisposition(row, view.invoiceDispositions[row.id], period) && row.ledger) omitted.add(row.ledger.id);
    if (row.bank?.currency === "EUR" && row.ledger && isVerifiedBankMatch(row) && isBookedEurAmount(row.bank.amount)) {
      eurByLedger.set(row.ledger.id, row.bank.amount.replace(/^[+-]/, ""));
    }
    if (row.processorFunding && row.ledger) {
      fundingIds.add(row.ledger.id);
    } else if (row.ledger && row.paymentProof?.processorSettlement && row.status === "matched") {
      reportDates.set(row.ledger.id, row.paymentProof.processorSettlement.processedOn);
    } else if (row.bank && row.ledger && row.bank.date.startsWith(period) && isVerifiedBankMatch(row)) {
      if (!decisions.proofs[row.ledger.id]) reportDates.set(row.ledger.id, row.bank.date);
      else if (!row.ledger.date.startsWith(period)) appendBlocker(row, "Payment proof and bank booking are in different months; record the verified processor payment and funding movement before export");
    } else if (row.bank && row.ledger && !row.bank.date.startsWith(period) && !row.paymentProof) {
      const bankPeriod = row.bank.date.slice(0, 7);
      if (!bankViews.has(bankPeriod)) bankViews.set(bankPeriod, viewFor(bankPeriod, data, pairing, decisions));
      const bankMatch = bankViews.get(bankPeriod)?.rows.find((candidate) => candidate.id === row.bank?.key && candidate.ledger?.id === row.ledger?.id);
      if (bankMatch && isVerifiedBankMatch(bankMatch) && !(await unavailableReportEvidence(client, bankMatch, bookedIds)).length) {
        reportDates.set(row.ledger.id, row.bank.date);
        movedRows.add(row.id);
      }
    }
  }
  const selectedRows = view.rows.filter((row) => !movedRows.has(row.id));
  blockers.push(...accountantPaymentBlockers(period, selectedRows, view.invoiceDispositions));
  for (const row of selectedRows) {
    if (row.status !== "matched" || accountantExcluded(row)) continue;
    for (const reason of await unavailableReportEvidence(client, row, bookedIds)) appendBlocker(row, reason);
  }
  const projected = booked.map((entry) => {
    const date = reportDates.get(String(entry.id));
    const bankEur = eurByLedger.get(String(entry.id));
    const useBankEur = bankEur !== undefined && String(entry.currency || "EUR").trim().toUpperCase() !== "EUR"
      && !isBookedEurAmount(entry.amountEur) && !readTransactionAllocations(entry).length;
    return date || useBankEur ? { ...entry, ...(date ? { paidDate: date } : {}), ...(useBankEur ? { amountEur: bankEur } : {}) } : entry;
  });
  for (const id of fundingIds) if (!reportDates.has(id)) omitted.add(id);
  const excludedIds = new Set(selectedRows.flatMap((row) => accountantExcluded(row) && row.ledger ? [row.ledger.id] : []));
  const isIncluded = (row: Record<string, unknown>) => isAccountantReportRowIncluded(row) && !omitted.has(String(row.id)) && !excludedIds.has(String(row.id));
  const rows = accountantReportRowsForPeriod(projected, period);
  const included = rows.filter(isIncluded);
  const rowByLedger = new Map(selectedRows.flatMap((row) => row.ledger && !row.processorFunding ? [[row.ledger.id, row] as const] : []));
  for (const parent of included) {
    if (rowByLedger.has(String(parent.id))) continue;
    blockers.push({ reportPeriod: period, period, rowId: `ledger:${parent.id}`, date: accountantCashDate(parent),
      counterparty: String(parent.counterparty || ""), amount: String(parent.amount || ""), currency: String(parent.currency || "EUR"),
      status: "needs-attribution", reason: "Selected cash report parent has no reconciliation row; resolve its source/payment attribution before export" });
  }
  // Review and classification come first: a month whose rows nobody has
  // marked reviewed, or that still has rows without a category, yields no
  // accountant output whatever its payment evidence says.
  assertMonthReady(reviewStateFor(view, data, new Set(included.map((row) => String(row.id)))));
  if (blockers.length) throw new MonthGateError(`Accountant export blocked: ${blockers.length} unresolved payment/evidence item(s)`, blockers, period);
  const parents = projected.filter((entry) => accountantCashDate(entry).startsWith(period));
  return { view, rows, included, rowByLedger, parents, isIncluded, selectedRows, omitted };
}

export async function assertAccountantArchiveReady(client: DynamoDBDocumentClient, period: string, transactions?: Awaited<ReturnType<typeof listTransactions>>) {
  const prepared = await prepareAccountantReport(client, period, transactions);
  const { included, selectedRows, view } = prepared;
  const documentedFeeIds = new Set(selectedRows.flatMap((row) => row.exception?.kind === "bank_fee" && row.exception.satisfied && row.ledger ? [row.ledger.id] : []));
  const blockers: Array<Record<string, unknown>> = accountantArchiveClassificationGaps(included, documentedFeeIds);
  for (const row of selectedRows) {
    if (validUnpaidDisposition(row, view.invoiceDispositions[row.id], period)) continue;
    if (row.status === "matched" && row.bank && (row.exception?.satisfied || isVerifiedBankMatch(row))) continue;
    if (row.status === "matched" && row.paymentProof
      && (await getRawDocument(client, row.paymentProof.documentId))?.status === "active") continue;
    blockers.push({ rowId: row.id, date: row.date, counterparty: row.counterparty, amount: row.amount, currency: row.currency,
      reason: row.missing || (row.paymentProof ? "Payment proof is missing or inactive" : "No verified bank match, payment proof or recorded disposition") });
  }
  if (blockers.length) throw new MonthGateError(`Accountant ZIP blocked: ${blockers.length} unexplained or unclassified item(s)`, blockers, period);
  return prepared;
}

/** Explicit operator disposition; absence of a bank match alone never creates one. */
export async function setInvoiceDisposition(client: DynamoDBDocumentClient, period: string, by: string, input: {
  rowId: string; kind: string; reason: string; evidence: string; targetPeriod?: string; rowDigest: string; version: number;
}) {
  if (!["verified-unpaid", "deferred"].includes(input.kind)) throw badRequest("kind must be verified-unpaid or deferred");
  if (!input.reason?.trim() || !input.evidence?.trim()) throw badRequest("reason and evidence are required");
  if (input.kind === "deferred" && (!MONTH.test(input.targetPeriod || "") || input.targetPeriod! <= period)) throw badRequest("deferred requires a later targetPeriod (YYYY-MM)");
  if (!Number.isInteger(input.version) || input.version < 0) throw badRequest("version is required");
  const view = await buildMonth(client, period);
  if (view.version !== input.version) throw new MonthConflictError();
  const row = view.rows.find((row) => row.id === input.rowId);
  if (!row || !["payment-proof-missing", "needs-review"].includes(row.status) || row.bank || row.paymentProof) throw badRequest("Only an invoice/ledger item without payment evidence can be marked unpaid or deferred");
  if (paymentRowDigest(row, period) !== input.rowDigest) throw new MonthConflictError();
  const disposition: InvoiceDisposition = {
    reportPeriod: period, kind: input.kind as InvoiceDisposition["kind"], reason: input.reason.trim().slice(0, 1000), evidence: input.evidence.trim().slice(0, 2000),
    ...(input.kind === "deferred" ? { targetPeriod: input.targetPeriod } : {}), rowDigest: input.rowDigest, by, at: new Date().toISOString(),
  };
  return mutateMonth(client, period, by, "invoice-disposition", { rowId: row.id, ...disposition }, (record) => {
    if (record.version !== input.version) throw new MonthConflictError();
    record.invoiceDispositions = { ...record.invoiceDispositions, [row.id]: disposition };
  });
}

export function periodsBetween(from: string, to: string): string[] {
  if (!MONTH.test(from) || !MONTH.test(to) || from > to) throw badRequest("from/to must be YYYY-MM with from <= to");
  const periods: string[] = [];
  let [year, month] = from.split("-").map(Number);
  while (`${year}-${String(month).padStart(2, "0")}` <= to && periods.length < 240) {
    periods.push(`${year}-${String(month).padStart(2, "0")}`);
    if (++month > 12) { month = 1; year++; }
  }
  return periods;
}

async function requireBankRow(client: DynamoDBDocumentClient, bankKey: string): Promise<BankTx> {
  const row = bankRowsFrom(await listStatements(client)).find((item) => item.key === bankKey);
  if (!row) throw notFound(`Bank row ${bankKey} not found`);
  return row;
}

async function requireLedger(client: DynamoDBDocumentClient, transactionId: string) {
  const item = await getBookkeepingItem(client, "bookkeeping", transactionId);
  if (item) {
    if (item.voidStatus === "voided") throw Object.assign(new Error(`Ledger row ${transactionId} is voided; restore it first`), { statusCode: 409 });
    return item;
  }
  const candidate = (await snapshot(client)).ledger.find((row) => row.id === transactionId);
  if (candidate) return candidate;
  throw notFound(`Ledger row ${transactionId} not found`);
}

async function requireActiveDocument(client: DynamoDBDocumentClient, documentId: string) {
  const document = await getRawDocument(client, documentId);
  if (!document || document.status !== "active") throw notFound(`Document ${documentId} not found or not active`);
  return document;
}

export async function pairRows(client: DynamoDBDocumentClient, period: string, by: string, bankKey: string, transactionId: string, note?: string) {
  await requireBankRow(client, bankKey);
  await requireLedger(client, transactionId);
  return mutateMonth(client, period, by, "pair", { bankKey, transactionId, ...(note ? { note } : {}) }, (record) => {
    record.decisions.pairs = record.decisions.pairs.filter((pair) => pair.bankKey !== bankKey && pair.transactionId !== transactionId);
    record.decisions.pairs.push({ bankKey, transactionId, by, at: new Date().toISOString(), ...(note ? { note: note.slice(0, 500) } : {}) });
    record.decisions.rejected = record.decisions.rejected.filter((item) => item !== `${bankKey}|${transactionId}`);
  });
}

/** Undo a pair: a manual one is dropped, an automatic one is ruled out so it does not come back. */
export async function unpairRows(client: DynamoDBDocumentClient, period: string, by: string, bankKey: string, transactionId: string, note?: string) {
  return mutateMonth(client, period, by, "unpair", { bankKey, transactionId, ...(note ? { note } : {}) }, (record) => {
    record.decisions.pairs = record.decisions.pairs.filter((pair) => !(pair.bankKey === bankKey && pair.transactionId === transactionId));
    if (!record.decisions.rejected.includes(`${bankKey}|${transactionId}`)) record.decisions.rejected.push(`${bankKey}|${transactionId}`);
  });
}

export async function setException(client: DynamoDBDocumentClient, period: string, by: string, rowId: string, kind: string, proof?: string, note?: string) {
  if (!EXCEPTION_KINDS.includes(kind as ExceptionKind)) throw badRequest(`kind must be one of ${EXCEPTION_KINDS.join(", ")}`);
  const key = rowId.startsWith("ledger:") ? rowId : `bank:${rowId}`;
  return mutateMonth(client, period, by, "exception", { row: key, kind, ...(proof ? { proof } : {}), ...(note ? { note } : {}) }, (record) => {
    record.decisions.exceptions[key] = { kind: kind as ExceptionKind, by, at: new Date().toISOString(), ...(proof ? { proof: proof.slice(0, 500) } : {}), ...(note ? { note: note.slice(0, 500) } : {}) };
  });
}

export async function clearException(client: DynamoDBDocumentClient, period: string, by: string, rowId: string) {
  const key = rowId.startsWith("ledger:") ? rowId : `bank:${rowId}`;
  return mutateMonth(client, period, by, "clear-exception", { row: key }, (record) => { delete record.decisions.exceptions[key]; });
}

/** Counterparty spelling differences (case, punctuation, spacing, legal suffixes) do not make two rows different. */
const sameName = (name: string) =>
  (normalizedAutoMatchVendor(name) || name.toLowerCase()).replace(/[^\p{L}\p{N}]+/gu, "");

const ledgerDate = (item: Record<string, unknown>) => String(item.paidDate || item.transactionDate || "").slice(0, 10);
const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

function duplicateMismatch(row: LedgerRow, other: LedgerRow, period: string): string | undefined {
  if (other.id === row.id) return "a ledger row cannot be a duplicate of itself";
  if (!other.date.startsWith(`${period}-`)) return `duplicate-of row ${other.id} is not in ${period}`;
  if (Math.abs(Date.parse(`${other.date}T00:00:00Z`) - Date.parse(`${row.date}T00:00:00Z`)) > 3 * 86_400_000
    || other.amount !== row.amount || other.currency !== row.currency
    || sameName(other.counterparty) !== sameName(row.counterparty)) {
    return `${other.id} is not an exact duplicate (amount, currency and counterparty must match, dates within 3 days)`;
  }
  return undefined;
}

async function ensureLedgerMonthAudit(
  client: DynamoDBDocumentClient,
  period: string,
  by: string,
  action: "void-ledger" | "restore-ledger",
  eventId: string,
  detail: Record<string, unknown>,
) {
  const record = await getMonth(client, period);
  if (record.log.some((entry) => entry.action === action && entry.detail.eventId === eventId)) return;
  await mutateMonth(client, period, by, action, { ...detail, eventId }, () => {}, { allowClosed: true });
}

export type VoidLedgerRowResult = {
  mode: "dry-run" | "voided" | "already-voided";
  voided: boolean;
  row: LedgerRow;
  duplicateOf?: string;
  ownerDecision?: true;
  reason: string;
  holds: string[];
};

/** Void one verified duplicate or an owner-excluded zero invoice without deleting it or its evidence links. */
export async function voidLedgerRow(
  client: DynamoDBDocumentClient,
  period: string,
  by: string,
  transactionId: string,
  input: { reason: string; duplicateOf?: string; ownerDecision?: boolean; confirm: boolean },
): Promise<VoidLedgerRowResult> {
  const duplicateOf = String(input.duplicateOf || "").replace(/^ledger:/, "");
  const reason = input.reason.trim();
  if (!reason) throw badRequest("reason is required");
  if (reason.length > 500) throw badRequest("reason must be 500 characters or fewer");
  const ownerDecision = input.ownerDecision === true;
  if (ownerDecision && input.duplicateOf !== undefined) throw badRequest("Choose either ownerDecision or duplicateOf");
  if (!ownerDecision && !duplicateOf) throw badRequest("duplicateOf is required");
  const basis = ownerDecision ? { ownerDecision: true as const } : { duplicateOf };
  const month = await getMonth(client, period);
  const raw = await getBookkeepingItem(client, "bookkeeping", transactionId);
  if (!raw) throw notFound(`Ledger row ${transactionId} not found`);
  const date = ledgerDate(raw);
  if (!date.startsWith(`${period}-`)) throw badRequest(`Ledger row ${transactionId} is dated ${date}, not in ${period}`);
  if (duplicateOf === transactionId) throw badRequest("a ledger row cannot be a duplicate of itself");

  const data = await snapshot(client);
  const links = await listBookkeepingItems(client, "link");
  const row = data.ledger.find((candidate) => candidate.id === transactionId)
    || ledgerRowsFrom([raw], links).find((candidate) => candidate.id === transactionId);
  if (!row) throw notFound(`Ledger row ${transactionId} has no usable transaction date or amount`);
  let related: { id: string; updatedAt: string } | undefined;
  if (ownerDecision) {
    const zero = (value: unknown) => (typeof value === "number" || typeof value === "string") && /^0(?:\.0+)?$/.test(String(value));
    const components = [raw.amountEur, raw.grossAmountEur, raw.netAmount, raw.netAmountEur, raw.vatAmount, raw.vatAmountEur];
    if (raw.sourceType !== "invoice" || !raw.invoiceId || !zero(raw.amount)
        || components.some(value => value != null && !zero(value))) {
      throw badRequest("Owner decision requires a zero-value invoice ledger row");
    }
  } else {
    const otherRaw = await getBookkeepingItem(client, "bookkeeping", duplicateOf);
    if (!otherRaw || otherRaw.voidStatus === "voided") throw notFound(`Active duplicate-of ledger row ${duplicateOf} not found`);
    const other = data.ledger.find((candidate) => candidate.id === duplicateOf);
    if (!other) throw notFound(`Active duplicate-of ledger row ${duplicateOf} not found`);
    const mismatch = duplicateMismatch(row, other, period);
    if (mismatch) throw badRequest(mismatch);
    related = { id: duplicateOf, updatedAt: String(otherRaw.updatedAt) };
  }
  const sameBasis = (item: Record<string, unknown>) => ownerDecision
    ? item.voidOwnerDecision === true && !item.voidDuplicateOf
    : item.voidDuplicateOf === duplicateOf && !item.voidOwnerDecision;

  if (raw.voidStatus === "voided") {
    if (!sameBasis(raw))
      throw conflict(`Ledger row ${transactionId} is already voided on a different basis`);
    const eventId = String(raw.voidEventId || `${transactionId}:voided:${raw.voidedAt}`);
    if (input.confirm) await ensureLedgerMonthAudit(client, period, String(raw.voidedBy || by), "void-ledger", eventId, {
      transactionId, reason: String(raw.voidReason || reason), ...basis, voidedAt: raw.voidedAt, row,
    });
    return { mode: "already-voided", voided: true, row, ...basis, reason: String(raw.voidReason || reason), holds: [] };
  }
  if (raw.voidStatus !== undefined && raw.voidStatus !== "restored")
    throw conflict(`Ledger row ${transactionId} has an unknown void state`);
  if (month.state === "closed") throw new MonthClosedError(period);
  const sponsorDealId = raw.sponsorDealId || await transactionSponsorDeal(client, transactionId);
  if (sponsorDealId) throw conflict(`Ledger row ${transactionId} is linked to sponsor deal ${String(sponsorDealId)}`);

  const decisions = mergedDecisions(data.months);
  const holds: string[] = [];
  const pairing = pairAll(data.bank, data.ledger, decisions, data.config.tolerances);
  for (const [bankKey, pair] of pairing.pairs) if (pair.ledger.id === transactionId) holds.push(`bank pairing with ${bankKey}`);
  if (decisions.pairs.some((pair) => pair.transactionId === transactionId)) holds.push("a manual bank pairing");
  if (row.documents.length) holds.push(`${row.documents.length} linked document(s)`);
  if (decisions.proofs[transactionId]) holds.push("a payment proof");
  if (decisions.exceptions[`ledger:${transactionId}`]) holds.push("a recorded exception");
  if (row.invoiceNumber) holds.push(`invoice ${row.invoiceNumber}`);
  const preview: VoidLedgerRowResult = { mode: input.confirm ? "voided" : "dry-run", voided: false, row, ...basis, reason, holds };
  if (!input.confirm) return preview;

  const at = new Date().toISOString();
  const eventId = `${transactionId}:voided:${at}`;
  const audit = [...(Array.isArray(raw.audit) ? raw.audit : []), {
    action: "ledger-voided", actor: by, at, eventId, period, reason, ...basis,
  }].slice(-100);
  try {
    await updateBookkeepingTransaction(client, transactionId, String(raw.updatedAt), {
      voidStatus: "voided", voidedAt: at, voidedBy: by, voidReason: reason,
      voidDuplicateOf: basis.duplicateOf, voidOwnerDecision: basis.ownerDecision, voidEventId: eventId, audit,
    }, "active", related, [buildOpenMonthLogTransactItem(month, by, "void-ledger", {
      transactionId, reason, ...basis, voidedAt: at, row, holds, eventId,
    }, at)]);
  } catch (error) {
    const current = await getBookkeepingItem(client, "bookkeeping", transactionId);
    if (current?.voidStatus === "voided" && sameBasis(current)) {
      await ensureLedgerMonthAudit(client, period, String(current.voidedBy || by), "void-ledger", String(current.voidEventId), {
        transactionId, reason: String(current.voidReason || reason), ...basis, voidedAt: current.voidedAt, row,
      });
      return { mode: "already-voided", voided: true, row, ...basis, reason: String(current.voidReason || reason), holds: [] };
    }
    if (error instanceof BookkeepingItemLockedError) throw conflict(`Ledger row ${transactionId} is claimed or changed; read it again`);
    throw error;
  }
  return { ...preview, mode: "voided", voided: true };
}

export type RestoreLedgerRowResult = {
  mode: "dry-run" | "restored" | "already-restored";
  restored: boolean;
  row: LedgerRow;
  duplicateOf?: string;
  ownerDecision?: true;
  reason: string;
};

/** Restore a void, requiring the surviving twin for duplicate voids. */
export async function restoreLedgerRow(
  client: DynamoDBDocumentClient,
  period: string,
  by: string,
  transactionId: string,
  input: { reason: string; confirm: boolean },
): Promise<RestoreLedgerRowResult> {
  const reason = input.reason.trim();
  if (!reason) throw badRequest("reason is required");
  if (reason.length > 500) throw badRequest("reason must be 500 characters or fewer");
  const month = await getMonth(client, period);
  const raw = await getBookkeepingItem(client, "bookkeeping", transactionId);
  if (!raw) throw notFound(`Ledger row ${transactionId} not found`);
  const date = ledgerDate(raw);
  if (!date.startsWith(`${period}-`)) throw badRequest(`Ledger row ${transactionId} is dated ${date}, not in ${period}`);
  const links = await listBookkeepingItems(client, "link");
  const row = ledgerRowsFrom([raw], links).find((candidate) => candidate.id === transactionId);
  if (!row) throw notFound(`Ledger row ${transactionId} has no usable transaction date or amount`);
  const duplicateOf = String(raw.voidDuplicateOf || "");
  const basis = raw.voidOwnerDecision === true && !duplicateOf ? { ownerDecision: true as const } : { duplicateOf };
  if (raw.voidStatus === "restored") {
    const eventId = String(raw.restoreEventId || `${transactionId}:restored:${raw.restoredAt}`);
    if (input.confirm) await ensureLedgerMonthAudit(client, period, String(raw.restoredBy || by), "restore-ledger", eventId, {
      transactionId, reason: String(raw.restoreReason || reason), ...basis,
      restoredAt: raw.restoredAt, voidedAt: raw.voidedAt, row,
    });
    return { mode: "already-restored", restored: true, row, ...basis, reason: String(raw.restoreReason || reason) };
  }
  if (raw.voidStatus !== "voided") throw conflict(`Ledger row ${transactionId} is not voided`);
  let related: { id: string; updatedAt: string } | undefined;
  if (!basis.ownerDecision) {
    if (!duplicateOf) throw conflict("Missing duplicate reference");
    const data = await snapshot(client);
    const otherRaw = await getBookkeepingItem(client, "bookkeeping", duplicateOf);
    if (!otherRaw || otherRaw.voidStatus === "voided") throw conflict(`Cannot restore ${transactionId}: active duplicate-of row ${duplicateOf} is missing`);
    const other = data.ledger.find((candidate) => candidate.id === duplicateOf);
    if (!other) throw conflict(`Cannot restore ${transactionId}: active duplicate-of row ${duplicateOf} is missing`);
    const mismatch = duplicateMismatch(row, other, period);
    if (mismatch) throw conflict(`Cannot restore ${transactionId}: ${mismatch}`);
    related = { id: duplicateOf, updatedAt: String(otherRaw.updatedAt) };
  }
  if (month.state === "closed") throw new MonthClosedError(period);

  const preview: RestoreLedgerRowResult = { mode: input.confirm ? "restored" : "dry-run", restored: false, row, ...basis, reason };
  if (!input.confirm) return preview;
  const at = new Date().toISOString();
  const eventId = `${transactionId}:restored:${at}`;
  const audit = [...(Array.isArray(raw.audit) ? raw.audit : []), {
    action: "ledger-restored", actor: by, at, eventId, period, reason, ...basis,
  }].slice(-100);
  try {
    await updateBookkeepingTransaction(client, transactionId, String(raw.updatedAt), {
      voidStatus: "restored", restoredAt: at, restoredBy: by, restoreReason: reason,
      restoreEventId: eventId, audit,
    }, "voided", related, [buildOpenMonthLogTransactItem(month, by, "restore-ledger", {
      transactionId, reason, ...basis, restoredAt: at, voidedAt: raw.voidedAt, row, eventId,
    }, at)]);
  } catch (error) {
    const current = await getBookkeepingItem(client, "bookkeeping", transactionId);
    if (current?.voidStatus === "restored") {
      await ensureLedgerMonthAudit(client, period, String(current.restoredBy || by), "restore-ledger", String(current.restoreEventId), {
        transactionId, reason: String(current.restoreReason || reason), ...basis,
        restoredAt: current.restoredAt, voidedAt: current.voidedAt, row,
      });
      return { mode: "already-restored", restored: true, row, ...basis, reason: String(current.restoreReason || reason) };
    }
    if (error instanceof BookkeepingItemLockedError) throw conflict(`Ledger row ${transactionId} is claimed or changed; read it again`);
    throw error;
  }
  return { ...preview, mode: "restored", restored: true };
}

/** A separate payment proof for one ledger row: the document stands in for its bank side. */
export async function attachProof(client: DynamoDBDocumentClient, period: string, by: string, transactionId: string, documentId: string, processorSettlement?: ProcessorSettlement) {
  await requireLedger(client, transactionId);
  const document = await requireActiveDocument(client, documentId);
  if (processorSettlement) {
    const { processedOn, fundingBankKey, reference } = processorSettlement;
    const date = new Date(`${processedOn}T00:00:00Z`);
    if (!DATE_PREFIX.test(processedOn) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== processedOn
      || !processedOn.startsWith(`${period}-`) || !reference.trim() || reference.length > 200) {
      throw badRequest("Supply a valid processor payment date in the selected month and its payment reference");
    }
    const bank = await requireBankRow(client, fundingBankKey);
    if (processedOn >= bank.date) throw badRequest("Funding bank movement must be booked after the processor payment date");
    const fundingPeriod = bank.date.slice(0, 7);
    await assertMonthOpen(client, fundingPeriod);
    const view = await buildMonth(client, fundingPeriod);
    const funding = view.rows.find((row) => row.id === fundingBankKey && row.ledger?.id === transactionId);
    if (!funding || !isVerifiedBankMatch(funding)) throw badRequest("Funding bank movement must already be verified and paired to the same ledger transaction");
  }
  return mutateMonth(client, period, by, "attach-proof", { transactionId, documentId, ...(processorSettlement ? { processorSettlement } : {}) }, (record) => {
    if (record.decisions.proofs[transactionId]?.processorSettlement && !processorSettlement) {
      throw badRequest("Supply the processor payment and funding details when replacing a processor payment proof");
    }
    record.decisions.proofs[transactionId] = {
      documentId, by, at: new Date().toISOString(),
      ...(document.originalFilename ? { filename: String(document.originalFilename).slice(0, 200) } : {}),
      ...(processorSettlement ? { processorSettlement } : {}),
    };
  });
}

/** An invoice/receipt for one ledger row, as the ledger's own evidence link. */
export async function attachDocument(client: DynamoDBDocumentClient, period: string, by: string, transactionId: string, documentId: string) {
  const month = await getMonth(client, period);
  if (month.state === "closed") throw new MonthClosedError(period);
  await requireLedger(client, transactionId);
  await requireActiveDocument(client, documentId);
  const link = await createDocumentLink(client, { documentId, transactionId, coverageType: "evidence" });
  await mutateMonth(client, period, by, "attach-document", { transactionId, documentId, outcome: link.outcome }, () => {});
  return link;
}

/**
 * A ledger row for a bank transaction nobody booked: same date, signed
 * amount and counterparty, paired with that bank row; optionally with its
 * invoice/receipt attached. Created once per bank row (sourceKey).
 */
export async function createLedgerFromBank(
  client: DynamoDBDocumentClient,
  period: string,
  by: string,
  bankKey: string,
  input: { category?: string; description?: string; documentId?: string },
) {
  const month = await getMonth(client, period);
  if (month.state === "closed") throw new MonthClosedError(period);
  const bank = await requireBankRow(client, bankKey);
  if (input.documentId) await requireActiveDocument(client, input.documentId);
  const pairedLedger = (await buildMonth(client, period)).rows.find((row) => row.id === bankKey)?.ledger;
  if (pairedLedger) {
    const transaction = await requireLedger(client, pairedLedger.id);
    const link = input.documentId
      ? await attachDocument(client, period, by, pairedLedger.id, input.documentId)
      : undefined;
    return { transaction, duplicate: true, paired: true, ...(link ? { link } : {}) };
  }
  const amount = Number(bank.amount);
  const { item, duplicate } = await putBookkeepingItem(client, "bookkeeping", {
    transactionDate: bank.date,
    paidDate: bank.date,
    counterparty: bank.counterparty.slice(0, 300),
    description: (input.description || bank.reference || bank.counterparty).slice(0, 500),
    amount: Math.abs(amount).toFixed(2),
    currency: bank.currency,
    entryType: amount < 0 ? "expense" : "income",
    statementRef: `${bank.accountId}${bank.wallet ? ` ${bank.wallet}` : ""}`,
    ...(input.category ? { category: input.category.slice(0, 120) } : {}),
    sourceType: "statement",
    sourceKey: `statement:${bankKey}`,
  }, `statement:${bankKey}`);
  if (input.documentId) await createDocumentLink(client, { documentId: input.documentId, transactionId: item.id, coverageType: "evidence" });
  await mutateMonth(client, period, by, "create-ledger", { bankKey, transactionId: item.id, duplicate, ...(input.documentId ? { documentId: input.documentId } : {}) }, (record) => {
    if (!record.decisions.pairs.some((pair) => pair.bankKey === bankKey)) {
      record.decisions.pairs.push({ bankKey, transactionId: item.id, by, at: new Date().toISOString(), note: "ledger row created from bank row" });
    }
  });
  return { transaction: item, duplicate };
}

/** The approver signs off the month's exception list exactly as it stands now. */
export async function confirmExceptions(client: DynamoDBDocumentClient, period: string, by: string) {
  const view = await buildMonth(client, period);
  const exceptions = view.rows.filter((row) => !row.tax && row.exception);
  const unproven = exceptions.filter((row) => !row.exception!.satisfied);
  if (unproven.length) throw new MonthGateError(`${unproven.length} exception rows still lack their proof`, unproven.map((row) => ({ id: row.id, kind: row.exception!.kind, proof: row.exception!.proof })));
  return mutateMonth(client, period, by, "confirm-exceptions", { digest: view.exceptionDigest, count: exceptions.length }, (record) => {
    record.exceptionConfirmation = { digest: view.exceptionDigest, by, at: new Date().toISOString(), count: exceptions.length };
  });
}

export async function closeMonth(client: DynamoDBDocumentClient, period: string, by: string) {
  const view = await buildMonth(client, period);
  if (view.state === "closed") throw new MonthClosedError(period);
  const blockers = unresolvedCloseRows(view, view.invoiceDispositions);
  if (blockers.length) {
    throw new MonthGateError(
      `Month ${period} cannot close: ${blockers.length} rows lack a side`,
      blockers.map((row) => ({ id: row.id, date: row.date, counterparty: row.counterparty, amount: row.amount, currency: row.currency, status: row.status, missing: row.missing })),
    );
  }
  if (view.counters.exceptions && !view.exceptionConfirmation?.current) {
    throw new MonthGateError(`Month ${period} cannot close: the ${view.counters.exceptions} exception rows need the approver's confirmation (dataops reconcile confirm-exceptions ${period})`, []);
  }
  return mutateMonth(client, period, by, "close", { rows: view.counters.rows, exceptions: view.counters.exceptions }, (record) => {
    if (record.version !== view.version) throw new MonthConflictError();
    record.state = "closed";
    record.closed = { by, at: new Date().toISOString() };
  });
}

export async function reopenMonth(client: DynamoDBDocumentClient, period: string, by: string, reason: string) {
  if (!reason || !reason.trim()) throw badRequest("reason is required to reopen a month");
  const record = await getMonth(client, period);
  if (record.state !== "closed") throw badRequest(`Month ${period} is not closed`);
  return mutateMonth(client, period, by, "reopen", { reason: reason.slice(0, 500), closed: record.closed }, (next) => {
    next.state = "open";
    delete next.closed;
    // Anything may change once reopened, so the approver confirms again.
    delete next.exceptionConfirmation;
  }, { allowClosed: true });
}

export async function assertMonthOpen(client: DynamoDBDocumentClient, period: string) {
  const record = await getMonth(client, period);
  if (record.state === "closed") throw new MonthClosedError(period);
}

/** Short text summary of a month, for the month card. */
export function monthSummary(view: MonthView): string {
  const c = view.counters;
  return [
    `Reconciliation ${view.period} (${view.state}): ${c.rows} rows, ${c.matched} matched.`,
    `${c.bankWithoutInvoice} bank rows without invoice, ${c.ledgerWithoutBank} ledger rows without payment proof, ${c.amountMismatch} amount mismatches, ${c.needsReview} need review, ${c.exceptions} exceptions.`,
    view.blockers ? `${view.blockers} rows block closing.` : "Nothing blocks closing.",
  ].join(" ");
}

export const digestOf = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 16);

export type PackageEntry = {
  path: string;
  kind: "report" | "statement" | "invoice" | "proof";
  /** Bookkeeping document to download into this path (none for the generated report). */
  documentId?: string;
  /** Email attachment a statement came from, when it arrived by email. */
  artifactId?: string;
  /** Confirmed invoice whose private source PDF is downloaded through the invoice route. */
  invoiceId?: string;
  originalFilename?: string;
  rowId?: string;
};

export type PackageBlocker = { rowId: string; reference: string; reason: string };

function sourceChecksum(value: unknown): string | undefined {
  const checksum = String(value || "").replace(/^sha256:/i, "").toLowerCase();
  return /^[a-f0-9]{64}$/.test(checksum) ? checksum : undefined;
}

async function confirmedInvoiceSource(client: DynamoDBDocumentClient, document: LedgerRow["documents"][number]) {
  if (!document.invoiceId) return null;
  const invoice = await getInvoice(client, document.invoiceId);
  if (!invoice || invoice.status !== "confirmed") return null;
  const artifactId = invoice.source?.artifactId;
  if (!artifactId || (document.id !== document.invoiceId && document.id !== artifactId)) return null;
  const artifact = await getArtifact(client, artifactId);
  const bucket = process.env.EMAIL_DOCUMENTS_BUCKET || "";
  const prefix = (process.env.EMAIL_DOCUMENT_DESTINATION_PREFIX || "artifacts/").replace(/^\/+|\/+$/g, "");
  const location = /^s3:\/\/([^/]+)\/(.+)$/.exec(artifact?.storageUri || "");
  if (!artifact || artifact.metadata?.importState !== "complete" || artifact.contentType !== "application/pdf"
    || !location || location[1] !== bucket || !location[2].startsWith(`${prefix}/`)) return null;
  return { invoiceId: invoice.id, artifactId, checksum: sourceChecksum(invoice.source.checksum), filename: artifact.filename || artifact.title };
}

/**
 * The month package for the accountant as a manifest: deterministic
 * package paths (see naming.ts) for the report, every statement, each
 * reportable row's invoice/receipt and payment proof. Taxes, health insurance,
 * and confirmed owner withdrawals stay out. Building it never sends anything.
 */
export async function monthPackage(client: DynamoDBDocumentClient, period: string, options: { draft?: boolean } = {}): Promise<{ reportPeriod: string; period: string; state: MonthRecord["state"]; draft: boolean; entries: PackageEntry[]; blockers: PackageBlocker[]; statementWarnings: PackageBlocker[]; csv: string }> {
  const { view, parents, included: reportRows, rowByLedger: monthRowsByLedger } = await assertAccountantArchiveReady(client, period);
  if (view.state !== "closed" && !options.draft) throw new MonthGateError(`Month ${period} is open; close it first (or build a draft package)`, []);
  const naming = await import("./naming");
  const entries: PackageEntry[] = [{ path: naming.packagePath(period, null, naming.reportName(period, "csv")), kind: "report" }];
  const blockers: PackageBlocker[] = [];
  const unconverted = unconvertedAccountantReportRows(reportRows);
  if (unconverted.length) {
    throw new MonthGateError(`Accountant ZIP blocked: ${unconverted.length} transaction(s) have no valid booked EUR value`, unconverted.map((row) => ({
      rowId: String(row.id || "unknown"),
      date: accountantCashDate(row),
      counterparty: String(row.counterparty || ""),
      currency: String(row.currency || ""),
      reason: "Foreign-currency transaction has no valid booked EUR value; convert it before preparing the ZIP",
    })), period);
  }
  const transactionsById = new Map(parents.map((transaction) => [String(transaction.id), transaction]));
  const proofByDocument = new Map<string, { row: MonthRow; reportRow: Record<string, unknown>; proof: NonNullable<MonthRow["paymentProof"]> }>();
  for (const reportRow of reportRows) {
    const row = monthRowsByLedger.get(String(reportRow.id));
    if (row?.ledger && row.paymentProof) proofByDocument.set(row.paymentProof.documentId, { row, reportRow: transactionsById.get(String(reportRow.id)) || reportRow, proof: row.paymentProof });
  }
  const { statementPackageSources } = await import("./statementImport");
  const { statements, problems, warnings: statementWarnings } = await statementPackageSources(client, period);
  blockers.push(...problems);
  for (const record of statements) {
    const wallets = [...new Set(record.rows.map((row) => row.wallet || "main"))];
    entries.push({
      path: naming.packagePath(period, "statements", naming.statementName(period, record.accountId, wallets.length === 1 ? wallets[0] : "all", record.filename)),
      kind: "statement",
      ...(record.documentId ? { documentId: record.documentId } : {}),
      ...(record.artifactId ? { artifactId: record.artifactId } : {}),
      ...(record.filename ? { originalFilename: record.filename } : {}),
    });
  }
  const seenDocuments = new Set<string>();
  const seenSourceChecksums = new Set<string>();
  for (const reportRow of reportRows) {
    const row = monthRowsByLedger.get(String(reportRow.id));
    if (!row?.ledger) continue;
    const folder = String(reportRow.entryType || "").toLowerCase().includes("income") ? "income" : "expenses";
    const documents = reportRow.allocationDocumentId
      ? [{ id: String(reportRow.allocationDocumentId), ...(reportRow.invoiceId ? { invoiceId: String(reportRow.invoiceId) } : {}) }]
        : row.documents;
    const invoiceSources = new Map<string, Awaited<ReturnType<typeof confirmedInvoiceSource>>>();
    for (const document of documents) {
      if (document.invoiceId && !invoiceSources.has(document.invoiceId)) {
        invoiceSources.set(document.invoiceId, await confirmedInvoiceSource(client, document));
      }
    }
    for (const document of documents) {
      if (proofByDocument.has(document.id)) continue;
      if (seenDocuments.has(document.id)) continue;
      const raw = await getRawDocument(client, document.id);
      const checksum = sourceChecksum(raw?.sha256);
      if (!raw) {
        const invoice = document.invoiceId ? invoiceSources.get(document.invoiceId) : null;
        if (!invoice) {
          seenDocuments.add(document.id);
          blockers.push({ rowId: row.id, reference: document.invoiceId || document.id, reason: "expected invoice document is missing or cannot be safely resolved" });
          continue;
        }
        seenDocuments.add(document.id);
        if (invoice.checksum && seenSourceChecksums.has(invoice.checksum)) continue;
        entries.push({
          path: naming.packagePath(period, folder, naming.documentName({ date: accountantCashDate(reportRow), counterparty: reportRow.counterparty as string, description: accountantReportDescription(reportRow), amount: reportRow.amount as string, currency: String(reportRow.currency || row.ledger.currency), filename: String(invoice.filename || "invoice.pdf") })),
          kind: "invoice", invoiceId: invoice.invoiceId, rowId: row.id,
          ...(invoice.filename ? { originalFilename: String(invoice.filename) } : {}),
        });
        if (invoice.checksum) seenSourceChecksums.add(invoice.checksum);
        continue;
      }
      const matchesInvoiceSource = checksum && [...invoiceSources.values()].some((invoice) => invoice?.checksum === checksum);
      if (matchesInvoiceSource || (checksum && seenSourceChecksums.has(checksum))) {
        seenDocuments.add(document.id);
        continue;
      }
      seenDocuments.add(document.id);
      entries.push({
        path: naming.packagePath(period, folder, naming.documentName({ date: accountantCashDate(reportRow), counterparty: reportRow.counterparty as string, description: accountantReportDescription(reportRow), amount: reportRow.amount as string, currency: String(reportRow.currency || row.ledger.currency), filename: String(raw.originalFilename || "x.pdf") })),
        kind: "invoice", documentId: document.id, rowId: row.id,
        ...(raw.originalFilename ? { originalFilename: String(raw.originalFilename) } : {}),
      });
      if (checksum) seenSourceChecksums.add(checksum);
    }
  }
  for (const [documentId, { row, reportRow, proof }] of proofByDocument) {
    if (seenDocuments.has(documentId)) continue;
    const registeredProof = await getRawDocument(client, documentId);
    if (!registeredProof || registeredProof.status !== "active") continue;
    seenDocuments.add(documentId);
    entries.push({
      path: naming.packagePath(period, "statements", naming.proofName({ date: accountantCashDate(reportRow), counterparty: reportRow.counterparty as string, description: accountantReportDescription(reportRow), amount: reportRow.amount as string, currency: String(reportRow.currency || row.ledger!.currency), filename: proof.filename })),
      kind: "proof", documentId, rowId: row.id,
      ...(proof.filename ? { originalFilename: proof.filename } : {}),
    });
  }
  // Source identity breaks ties before suffixing, independent of database scan order.
  entries.sort((left, right) => left.path.localeCompare(right.path)
    || String(left.documentId || left.invoiceId || left.artifactId || "").localeCompare(String(right.documentId || right.invoiceId || right.artifactId || "")));
  const unique = naming.uniquePaths(entries.map((entry) => entry.path));
  entries.forEach((entry, index) => { entry.path = unique[index]; });
  return { reportPeriod: period, period, state: view.state, draft: view.state !== "closed", entries, blockers, statementWarnings, csv: formatAccountantCsv(reportRows) };
}

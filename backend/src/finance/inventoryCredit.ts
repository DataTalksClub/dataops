import { awaitsCreditNote, type InventoryCreditRecord } from "./inventory";
import { isRefundRow, type LedgerRow } from "./summary";
import type { Invoice } from "../invoices/model";

// A returned or cancelled item waits for the seller's credit note. The note
// is linked by reference: its ledger row (a contra-expense, subtype Refund,
// keyed credit-note:<number>) or, while it is still in review, its invoice
// draft. A published draft books under its own id, so one reference follows
// the note from review into the ledger.
type Row = Record<string, unknown>;

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");
const cents = (value: unknown) => {
  const number = Number(value);
  return typeof value === "string" && value && Number.isFinite(number) ? Math.round(Math.abs(number) * 100) : null;
};
const eurOf = (row: Row) =>
  text(row.amountEur) || text(row.grossAmountEur) || (text(row.currency).toUpperCase() === "EUR" ? text(row.amount) : "");
const unsigned = (amount: string) => amount.replace(/^-/, "");

const liveRefund = (row: Row | undefined): row is Row =>
  Boolean(row) && row!.voidStatus !== "voided" && isRefundRow(row as LedgerRow);

const isCreditDraft = (draft: Invoice) =>
  draft.status !== "rejected"
  && draft.extraction?.direction !== "income"
  && (draft.extraction?.documentType === "credit_note" || draft.fields?.subtype === "Refund");

function bookedRecord(ref: string, row: Row, invoiceId?: string): InventoryCreditRecord {
  const number = text(row.invoiceNumber) || text(row.sourceKey).replace(/^credit-note:/, "");
  const amount = eurOf(row);
  return {
    ref,
    state: "booked",
    transactionId: text(row.id),
    ...(invoiceId ? { invoiceId } : {}),
    ...(number && number !== text(row.sourceKey) ? { invoiceNumber: number } : {}),
    ...(text(row.transactionDate) || text(row.paidDate) ? { date: text(row.transactionDate) || text(row.paidDate) } : {}),
    ...(amount ? { amountEur: unsigned(amount) } : {}),
  };
}

/** Resolve a credit note reference against the ledger and the invoice drafts. */
export function resolveCreditNote(
  ref: string,
  transactions: ReadonlyMap<string, Row>,
  invoices: ReadonlyMap<string, Invoice>,
): InventoryCreditRecord | null {
  const direct = transactions.get(ref);
  const draft = invoices.get(ref);
  if (liveRefund(direct)) return bookedRecord(ref, direct, draft ? draft.id : undefined);
  if (!draft || !isCreditDraft(draft)) return null;
  const booked = draft.ledgerTransactionId ? transactions.get(draft.ledgerTransactionId) : undefined;
  if (liveRefund(booked)) return bookedRecord(ref, booked, draft.id);
  const amount = eurOf(draft.fields as Row);
  return {
    ref,
    state: "in-review",
    invoiceId: draft.id,
    ...(draft.fields.invoiceNumber ? { invoiceNumber: draft.fields.invoiceNumber } : {}),
    ...(draft.fields.transactionDate ? { date: draft.fields.transactionDate } : {}),
    ...(amount ? { amountEur: unsigned(amount) } : {}),
  };
}

/** Sellers match on their first word, so "Amazon" meets "Amazon EU S.à r.l.". */
const sellerKey = (value: unknown) => text(value).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] || "";

export type CreditNoteMatch = {
  creditNote: InventoryCreditRecord & { counterparty: string };
  itemIds: string[];
};

/**
 * Credit notes no item is linked to yet, each with the waiting items it
 * would settle: same seller, and the note's amount equals the waiting units
 * of one purchase together or one waiting item alone. A suggestion only;
 * linking is the operator's step.
 */
export function suggestCreditNoteMatches(
  items: readonly Row[],
  transactions: readonly Row[],
  invoices: readonly Invoice[],
): CreditNoteMatch[] {
  const byId = new Map(transactions.map((row) => [text(row.id), row]));
  const drafts = new Map(invoices.map((draft) => [draft.id, draft]));
  const linked = new Set<string>();
  for (const item of items) {
    const ref = text((item.creditNote as Row | undefined)?.ref);
    if (!ref) continue;
    linked.add(ref);
    const resolved = resolveCreditNote(ref, byId, drafts);
    if (resolved?.transactionId) linked.add(resolved.transactionId);
    if (resolved?.invoiceId) linked.add(resolved.invoiceId);
  }
  const notes: (InventoryCreditRecord & { counterparty: string })[] = [];
  for (const row of transactions) {
    if (!liveRefund(row) || linked.has(text(row.id))) continue;
    notes.push({ ...bookedRecord(text(row.id), row), counterparty: text(row.counterparty) });
  }
  const bookedIds = new Set(notes.map((note) => note.transactionId));
  for (const draft of invoices) {
    if (!isCreditDraft(draft) || linked.has(draft.id) || bookedIds.has(draft.id)) continue;
    if (draft.ledgerTransactionId && (linked.has(draft.ledgerTransactionId) || bookedIds.has(draft.ledgerTransactionId))) continue;
    const resolved = resolveCreditNote(draft.id, byId, drafts);
    if (resolved?.state === "in-review") notes.push({ ...resolved, counterparty: text(draft.fields.counterparty) });
  }
  const waiting = items.filter((item) => awaitsCreditNote(item));
  const purchases = new Map<string, Row[]>();
  for (const item of waiting) {
    const key = text(item.transactionId);
    purchases.set(key, [...(purchases.get(key) || []), item]);
  }
  const matches: CreditNoteMatch[] = [];
  for (const note of notes) {
    const amount = cents(note.amountEur);
    if (amount === null) continue;
    const sameSeller = (item: Row) => sellerKey(item.vendor) !== "" && sellerKey(item.vendor) === sellerKey(note.counterparty);
    const sum = (group: Row[]) => group.reduce((total, item) => total + (cents(eurOf(item)) ?? 0), 0);
    const whole = [...purchases.values()]
      .map((group) => group.filter(sameSeller))
      .find((group) => group.length > 0 && sum(group) === amount);
    const single = whole ? null : waiting.filter((item) => sameSeller(item) && cents(eurOf(item)) === amount);
    const itemIds = whole ? whole.map((item) => text(item.id)) : single!.length === 1 ? [text(single![0].id)] : [];
    if (itemIds.length) matches.push({ creditNote: note, itemIds });
  }
  return matches;
}

/**
 * Whether the items linked to a credit note add up to it: the purchase they
 * came from and the note then cancel out in the ledger.
 */
export function creditSettlement(credit: InventoryCreditRecord, linkedItems: readonly Row[]) {
  const linkedCents = linkedItems.reduce((total, item) => total + (cents(eurOf(item)) ?? 0), 0);
  const noteCents = cents(credit.amountEur);
  return {
    linkedItems: linkedItems.length,
    linkedAmountEur: (linkedCents / 100).toFixed(2),
    balanced: noteCents !== null && noteCents === linkedCents,
  };
}

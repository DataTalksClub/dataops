/**
 * One-off migration to the explicit review state: gives the rows that were
 * already reviewed before the state existed their mark, and leaves the rest
 * pending.
 *
 * - A row booked from a verified forwarded invoice takes the verification's
 *   actor and time.
 * - A row of a closed month that existed when the month was closed takes the
 *   close's actor and time. A row added to the month after the close stays
 *   pending: nobody has looked at it.
 *
 * Runs once through POST /api/bookkeeping/review/migrate and is then removed.
 */
import type { Invoice } from "../invoices/model";
import { accountantCashDate } from "./accountantReport";

export type ReviewBackfill = { id: string; reviewedBy: string; reviewedAt: string; basis: "invoice-verified" | "month-closed" };

export function planReviewBackfill(input: {
  transactions: ReadonlyArray<Record<string, unknown>>;
  invoices: ReadonlyArray<Invoice>;
  closedMonths: ReadonlyMap<string, { by: string; at: string }>;
}): ReviewBackfill[] {
  const verifications = new Map<string, { actor: string; at: string }>();
  for (const invoice of input.invoices) {
    if (invoice.status === "confirmed" && invoice.verification?.actor && invoice.verification.at) {
      verifications.set(invoice.id, invoice.verification);
    }
  }
  const plan: ReviewBackfill[] = [];
  for (const transaction of input.transactions) {
    if (transaction.voidStatus === "voided" || String(transaction.reviewedAt || "").trim()) continue;
    const id = String(transaction.id);
    const verification = verifications.get(String(transaction.invoiceId || ""));
    if (verification) {
      plan.push({ id, reviewedBy: verification.actor, reviewedAt: verification.at, basis: "invoice-verified" });
      continue;
    }
    const closed = input.closedMonths.get(accountantCashDate(transaction).slice(0, 7));
    if (closed && String(transaction.createdAt || "") <= closed.at) {
      plan.push({ id, reviewedBy: closed.by, reviewedAt: closed.at, basis: "month-closed" });
    }
  }
  return plan;
}

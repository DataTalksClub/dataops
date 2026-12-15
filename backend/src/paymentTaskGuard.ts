/**
 * Payment follow-up Tasks are chased weekly. Moving a due one forward without
 * having chased (an outgoing email) or escalated (a raised card) would hide an
 * unpaid invoice, so every re-wait or snooze of a due payment Task has to cite
 * one of the two, and the default next date is a week out.
 *
 * The one exception is a wait that is explicitly not a chase: a verification
 * prerequisite (check the receiving bank account before chasing; an invoice
 * under two weeks overdue is verified and re-checked, not chased) or another
 * stated reason no email goes out. It is named as such (`noSendKind` +
 * `noSendReason`), needs a real next-check date within
 * PAYMENT_NO_SEND_MAX_DAYS, cannot be combined with send evidence, is
 * written to Task history, and never counts as a chase.
 */
import type { Task } from './types';
import { addDays } from './relativeDates';
import { sponsorDealOf } from './sponsorCrm/adoptedDealTasks';

export const PAYMENT_FOLLOW_UP_DEFAULT_DAYS = 7;

const PAYMENT_WORDS = /\b(payment|invoice|invoices|billing|overdue payment)\b/i;

/** Finance-created follow-ups, plus sponsor-deal Tasks whose own text is about payment or billing. */
export function isPaymentFollowUpTask(task: Pick<Task, 'source' | 'tags' | 'subject' | 'description' | 'cardId' | 'adoptedSponsorDealId'>): boolean {
  if (task.source === 'sponsor-finance' || task.tags?.includes('payment-follow-up')) return true;
  return Boolean(sponsorDealOf(task)) && PAYMENT_WORDS.test(String(task.description || ''));
}

export function defaultPaymentNextFollowUp(today: string): string {
  return addDays(today, PAYMENT_FOLLOW_UP_DEFAULT_DAYS);
}

const dayOf = (value: unknown) => String(value || '').slice(0, 10);

/** A payment Task is due once its follow-up (or, without one, its date) is today or earlier. */
export function isPaymentFollowUpDue(task: Pick<Task, 'date' | 'followUpAt' | 'status' | 'waitingFor'>, today: string): boolean {
  const attention = task.status === 'waiting' || task.waitingFor || task.followUpAt ? dayOf(task.followUpAt) : dayOf(task.date);
  return attention !== '' && attention <= today;
}

export type PaymentEvidence = { emailRef?: string; raisedCardId?: string };

function evidenceString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : undefined;
}

/** The email ref or raised card named on a snooze/wait request, if any. */
export function paymentEvidence(body: Record<string, unknown>): PaymentEvidence {
  const emailRef = evidenceString(body.emailRef);
  const raisedCardId = evidenceString(body.raisedCardId);
  return { ...(emailRef ? { emailRef } : {}), ...(raisedCardId ? { raisedCardId } : {}) };
}

/** A no-send wait may push the next check at most this far out; a longer gap is a chase decision. */
export const PAYMENT_NO_SEND_MAX_DAYS = 14;

/** `verification`: a check (e.g. the receiving bank account) must happen before any chase. `not-a-chase`: nothing is owed to the counterparty now (e.g. waiting on an internal decision). */
export const PAYMENT_NO_SEND_KINDS = ['verification', 'not-a-chase'] as const;
export type PaymentNoSendKind = typeof PAYMENT_NO_SEND_KINDS[number];
export type PaymentNoSend = { kind: PaymentNoSendKind; reason: string };

const NO_SEND_REASON_MIN = 10;
const NO_SEND_REASON_MAX = 300;

const missingEvidenceError = 'This payment follow-up is due: record the outgoing email (emailRef) or the raised card (raisedCardId) before waiting or snoozing it again, or name why no email is sent now (noSendKind verification|not-a-chase with noSendReason) and the next check date';

/**
 * The no-send justification named on a wait/snooze request: null when none was
 * given, an error string when one was given but is malformed.
 */
export function paymentNoSend(body: Record<string, unknown>): PaymentNoSend | { error: string } | null {
  const hasKind = body.noSendKind !== undefined && body.noSendKind !== null && body.noSendKind !== '';
  const hasReason = body.noSendReason !== undefined && body.noSendReason !== null && body.noSendReason !== '';
  if (!hasKind && !hasReason) return null;
  const kind = String(body.noSendKind || '');
  if (!(PAYMENT_NO_SEND_KINDS as readonly string[]).includes(kind)) {
    return { error: `noSendKind must be one of: ${PAYMENT_NO_SEND_KINDS.join(', ')}` };
  }
  const reason = typeof body.noSendReason === 'string' ? body.noSendReason.trim() : '';
  if (reason.length < NO_SEND_REASON_MIN) return { error: `noSendReason must say what is verified or why no email is sent (at least ${NO_SEND_REASON_MIN} characters)` };
  if (reason.length > NO_SEND_REASON_MAX) return { error: `noSendReason must be ${NO_SEND_REASON_MAX} characters or fewer` };
  return { kind: kind as PaymentNoSendKind, reason };
}

export type PaymentDeferral =
  | { ok: true; noSend?: PaymentNoSend }
  | { ok: false; status: 400 | 422; error: string };

/**
 * Whether a wait/snooze of `task` to `nextCheck` (YYYY-MM-DD or timestamp) is
 * allowed. A due payment follow-up needs send evidence or a well-formed
 * no-send justification with a real next check (after today, within
 * PAYMENT_NO_SEND_MAX_DAYS). `allowNoSend` is false for actions that record an
 * actual send (follow-up-sent).
 */
export function paymentDeferral(
  task: Task,
  body: Record<string, unknown>,
  today: string,
  nextCheck: string,
  { allowNoSend = true }: { allowNoSend?: boolean } = {},
): PaymentDeferral {
  const noSend = paymentNoSend(body);
  if (noSend && 'error' in noSend) return { ok: false, status: 400, error: noSend.error };
  const evidence = paymentEvidence(body);
  if (noSend && (evidence.emailRef || evidence.raisedCardId)) {
    return { ok: false, status: 400, error: 'A no-send wait cannot also cite an outgoing email or raised card; use one or the other' };
  }
  if (noSend && !allowNoSend) {
    return { ok: false, status: 400, error: 'follow-up-sent records an email that went out; use mark-waiting or snooze with noSendKind when nothing was sent' };
  }
  if (!isPaymentFollowUpTask(task)) {
    return noSend ? { ok: false, status: 400, error: 'noSendKind applies only to payment follow-up Tasks' } : { ok: true };
  }
  if (noSend) {
    const day = dayOf(nextCheck);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day <= today) {
      return { ok: false, status: 400, error: 'A no-send wait needs a real next check date after today' };
    }
    const latest = addDays(today, PAYMENT_NO_SEND_MAX_DAYS);
    if (day > latest) {
      return { ok: false, status: 400, error: `A no-send wait must come back within ${PAYMENT_NO_SEND_MAX_DAYS} days (by ${latest}); a longer gap needs a chase email or a raised card` };
    }
    return { ok: true, noSend };
  }
  if (!isPaymentFollowUpDue(task, today)) return { ok: true };
  if (evidence.emailRef || evidence.raisedCardId) return { ok: true };
  return { ok: false, status: 422, error: missingEvidenceError };
}

/** An error message when a due payment follow-up is deferred without evidence; null when allowed. */
export function paymentDeferralError(task: Task, body: Record<string, unknown>, today: string, nextCheck = ''): string | null {
  const result = paymentDeferral(task, body, today, nextCheck);
  return result.ok ? null : result.error;
}

/** The note with the evidence reference appended, so history shows what justified the deferral. */
export function noteWithEvidence(note: string, evidence: PaymentEvidence, noSend?: PaymentNoSend): string {
  const refs = [
    evidence.emailRef ? `email ${evidence.emailRef}` : '',
    evidence.raisedCardId ? `card ${evidence.raisedCardId}` : '',
    noSend ? `no email sent - ${noSend.kind}: ${noSend.reason}` : '',
  ].filter(Boolean);
  return refs.length ? `${note} [${refs.join(', ')}]` : note;
}

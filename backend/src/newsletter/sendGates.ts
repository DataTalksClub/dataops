/**
 * Newsletter send gates (Weekly #305): the Friday check, the Sunday 18:00
 * Europe/Berlin hard gate and the Monday morning alarm, as pure evaluation.
 * Side effects (Tasks, direct email) live in ./sendGateAlerts.ts; this module
 * never writes.
 *
 * Gates:
 *
 *   - Friday: the next Monday's issue must be scheduled in Relay, or an
 *     urgent Task goes to Orin.
 *   - Sunday 18:00 Berlin: the Monday issue must be approved, its test
 *     received and its campaign scheduled, or Alexey gets ONE dedicated
 *     message with the preview and an approve action.
 *   - Monday morning: the today's issue must be scheduled, or the alarm
 *     goes out.
 *
 * Approval, test receipt and schedule state are read from the draft the same
 * way the API guards them (./draftApproval.ts, ./relayTransport.ts); the
 * stale-date lint uses the scheduled time or the issue's publication plan.
 */
import type { NewsletterIssue } from '../db/newsletterIssues';
import { approvalState, draftSendTime, renderDraft, testReceiptState } from './draftApproval';
import { staleDateProblems } from './draftReadiness';
import type { IssueBlockSet } from './blocks';

export type SendGateKind = 'friday' | 'sunday' | 'monday';

export interface BerlinMoment {
  /** Civil date in Europe/Berlin (YYYY-MM-DD). */
  date: string;
  /** ISO weekday: 1 is Monday, 7 is Sunday. */
  weekday: number;
  /** Hour of day in Europe/Berlin (0-23). */
  hour: number;
}

/** This instant as a Berlin civil date, weekday and hour. */
export function berlinMoment(now: Date): BerlinMoment {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Berlin',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
    weekday: 'short',
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value || '';
  const weekday = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 }[get('weekday')] || 0;
  return { date: `${get('year')}-${get('month')}-${get('day')}`, weekday, hour: Number(get('hour')) };
}

/** Which send gates fire at `now`: Friday any time, Sunday from 18:00 Berlin, Monday any time. */
export function dueSendGates(now: Date): SendGateKind[] {
  const moment = berlinMoment(now);
  const gates: SendGateKind[] = [];
  if (moment.weekday === 5) gates.push('friday');
  if (moment.weekday === 7 && moment.hour >= 18) gates.push('sunday');
  if (moment.weekday === 1) gates.push('monday');
  return gates;
}

/** The send day a gate guards: next Monday for Friday/Sunday, today for Monday. */
export function gateSendDay(todayBerlin: string, gate: SendGateKind): string {
  if (gate === 'monday') return todayBerlin;
  const weekday = (new Date(`${todayBerlin}T00:00:00Z`).getUTCDay() + 6) % 7 + 1;
  const delta = ((8 - weekday) % 7) || 7;
  return addDays(todayBerlin, delta);
}

const addDays = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/** Delivery states in which Relay holds (or has sent) the payload: the send is secured. */
export function deliverySecured(delivery: IssueBlockSet['delivery']): boolean {
  return Boolean(delivery && ['scheduled', 'sending', 'sent'].includes(delivery.state));
}

export interface IssueGateState {
  issueId: string;
  label: string;
  kind: NewsletterIssue['kind'];
  publicationDate: string;
  hasDraft: boolean;
  approved: boolean;
  testReceived: boolean;
  scheduled: boolean;
  sent: boolean;
  stale: { blockId: string | null; field: string; message: string }[];
  /** approved, test received and scheduled: nothing left to escalate. */
  ready: boolean;
  /** What is still missing, in gate-check order. */
  missing: string[];
}

/** The gate state of one issue: what approval, test receipt and Relay hold. */
export function evaluateIssueGate(issue: NewsletterIssue, set: IssueBlockSet | null): IssueGateState {
  const sent = issue.status === 'sent' || set?.delivery?.state === 'sent';
  const render = set ? renderDraft(set, { kind: issue.kind }) : null;
  const approved = Boolean(set && render && approvalState(set, render) === 'current');
  const testReceived = Boolean(set && render && testReceiptState(set, render) === 'current');
  const scheduled = deliverySecured(set?.delivery);
  const { sendDay, sendTime } = set ? draftSendTime(set, issue) : {};
  const stale = set ? staleDateProblems(set, sendDay, sendTime) : [];
  const missing: string[] = [];
  if (!set) missing.push('no draft');
  else {
    if (!approved) missing.push('owner approval');
    if (!testReceived) missing.push('test receipt');
    if (stale.length) missing.push(`${stale.length} stale date${stale.length === 1 ? '' : 's'}`);
    if (!scheduled) missing.push('Relay schedule');
  }
  return {
    issueId: issue.id,
    label: gateIssueLabel(issue),
    kind: issue.kind,
    publicationDate: issue.publicationDate,
    hasDraft: Boolean(set),
    approved,
    testReceived,
    scheduled,
    sent: Boolean(sent),
    stale,
    ready: approved && testReceived && scheduled,
    missing,
  };
}

/** Gate label: kind, number and send day, so an escalation names the exact send. */
export const gateIssueLabel = (issue: Pick<NewsletterIssue, 'kind' | 'issueNumber' | 'publicationDate'>): string => {
  const base = issue.kind === 'standalone' ? 'Stand-alone newsletter'
    : issue.issueNumber == null ? 'Weekly newsletter' : `Weekly #${issue.issueNumber}`;
  return `${base} (${issue.publicationDate})`;
};

/**
 * The issues a gate guards: active weekly issues in the week ending on the
 * send day (the Monday issue, normally), oldest first. Sent issues are
 * included so the gate can report them secured.
 */
export function gateCandidates(
  issues: NewsletterIssue[],
  sendDay: string,
): NewsletterIssue[] {
  const from = addDays(sendDay, -6);
  return issues
    .filter((issue) => issue.kind === 'weekly' && issue.status !== 'cancelled'
      && issue.publicationDate >= from && issue.publicationDate <= sendDay)
    .sort((a, b) => a.publicationDate.localeCompare(b.publicationDate) || a.id.localeCompare(b.id));
}

/**
 * Burning items (AC5): active issues dated today or earlier whose send is
 * not secured. The daily DataOps task check lists these first, before the
 * bulk queue. Oldest send day first.
 */
export function burningIssues(
  issues: NewsletterIssue[],
  sets: Map<string, IssueBlockSet | null>,
  todayBerlin: string,
): IssueGateState[] {
  return issues
    .filter((issue) => issue.status !== 'cancelled' && issue.status !== 'sent'
      && issue.publicationDate <= todayBerlin)
    .map((issue) => evaluateIssueGate(issue, sets.get(issue.id) ?? null))
    .filter((state) => !state.sent && !state.scheduled)
    .sort((a, b) => a.publicationDate.localeCompare(b.publicationDate) || a.issueId.localeCompare(b.issueId));
}

export interface SendGatesView {
  today: string;
  issues: IssueGateState[];
  burning: IssueGateState[];
}

/** Everything the send-gates API and CLI report: every near-term issue plus the burning list first. */
export function sendGatesView(
  issues: NewsletterIssue[],
  sets: Map<string, IssueBlockSet | null>,
  todayBerlin: string,
): SendGatesView {
  const from = addDays(todayBerlin, -30);
  const to = addDays(todayBerlin, 14);
  const near = issues
    .filter((issue) => issue.status !== 'cancelled' && issue.publicationDate >= from && issue.publicationDate <= to)
    .sort((a, b) => a.publicationDate.localeCompare(b.publicationDate) || a.id.localeCompare(b.id));
  return {
    today: todayBerlin,
    issues: near.map((issue) => evaluateIssueGate(issue, sets.get(issue.id) ?? null)),
    burning: burningIssues(issues, sets, todayBerlin),
  };
}

import { formatSlotLabel } from '../podcast/firstContact';
import { requireEventBytes } from './size';
import { createHash } from 'node:crypto';
import { cardEventInterval } from '../calendar/cardEventTime';
import { HOLD_INVITE_LEAD_MINUTES } from '../calendar/holds';
import { buildGuestInvite } from '../calendar/guestInvite';
import { EVENT_TRANSITIONS, parseEventPolicy, renderEventText, type EventPolicy, type EventRenderValues, type EventTransition } from './policy';

export const EVENT_OPERATION_TRANSITIONS = [...EVENT_TRANSITIONS, 'update'] as const;
export type EventOperationTransition = typeof EVENT_OPERATION_TRANSITIONS[number];
export type EventStatus = 'proposed' | 'approved' | 'released';
export interface EventHistoryEntry {
  transition: EventOperationTransition;
  generation: number;
  operationKey: string;
  at: string;
  actor: string;
  note?: string;
  attendeeEmail?: string;
}
export interface EventOperation {
  key: string;
  fingerprint: string;
  transition: EventOperationTransition;
  /** True when a reschedule operation only activates guest notifications on a proposed quiet hold at the exact same instant. */
  quietHoldActivation?: boolean;
  firstIntakeProposal?: boolean;
  /** `withdrawn`: never applied; an audited withdrawal restored the previous approved generation. */
  state: 'pending' | 'complete' | 'outcome-unknown' | 'withdrawn';
  result?: { googleEventIds: Record<string, string> };
  /** Fully resolved desired payload: a retry must never reread mutable Card values. */
  desired: {
    summary: string;
    description: string;
    location: string;
    attendees: string[];
    startIso: string;
    endIso: string;
    timeZone: string;
    sendUpdates: 'all' | 'none';
    emails: Array<{ to: string[]; subject: string; body: string }>;
  };
}
export interface EventRecord {
  id: string;
  cardId: string;
  templateId: string;
  templateVersion: number;
  version: number;
  generation: number;
  /** Changes after release; ordinary reschedules retain Google identity. */
  identityGeneration: number;
  /** Pre-adoption DataOps eventKey (`card:<cardId>`) preserved only for reconciled invitations in identityGeneration 1. */
  reconciledFromEventKey?: string;
  status: EventStatus;
  date: string;
  time: string;
  timeZone: string;
  startIso: string;
  endIso: string;
  durationMinutes: number;
  guestTimezone?: string;
  autoAcceptancePoll?: boolean;
  awaitingGuestAcceptance?: boolean;
  guestAcceptance?: { generation: number; actor: string };
  expiresAt: string;
  policy: EventPolicy;
  renderValues: EventRenderValues;
  guestEmails: string[];
  googleEventIds: Record<string, string>;
  previousGoogleEventIds: Array<Record<string, string>>;
  history: EventHistoryEntry[];
  operations: EventOperation[];
}
export interface EventCommand {
  transition: EventOperationTransition;
  operationKey: string;
  expectedVersion: number;
  actor: string;
  now: string;
  date?: string;
  time?: string;
  window?: string;
  /** Resolved from the reviewed Card snapshot on propose/reschedule only. */
  proposal?: {
    templateId: string;
    templateVersion: number;
    policy: EventPolicy;
    title: string;
    topic: string;
    guestNames: string;
    documentUrl: string;
    guestEmails: string[];
    guestTimezone?: string;
  };
  /** Silent metadata reconciliation on the existing event without changing time, generation, or attendees. */
  metadata?: {
    title: string;
    topic: string;
    guestNames: string;
    documentUrl: string;
  };
  /**
   * Podcast guest invites (resolved by the service from the Card's Template):
   * title, description, location and guest set come from the shared guest-invite
   * builder instead of the Template's free-text policy.
   */
  guestInvite?: { eventType: string; guestTitle?: string };
  /**
   * This event's own Zoom meeting link. The service resolves it on
   * propose/reschedule; later transitions keep the recorded one, except an
   * explicit approved same-slot --dedicated-zoom migration, which carries the
   * replacement link on an update so nothing else about the hold changes.
   */
  zoomUrl?: string;
  approval?:
    | { via: 'calendar-accept'; attendeeEmail: string; acceptedEmails: string[]; generation: number }
    | { via: 'guest-portal'; attendeeEmail: string; generation: number };
  trackGuestAcceptance?: boolean;
  activateGuestIntake?: boolean;
}
export class EventConflictError extends Error {}
const emails = (values: string[]) => [...new Set(values.map(v => v.trim().toLowerCase()))].sort();

function fingerprint(command: EventCommand): string {
  // Actor, clock and expectedVersion are retry metadata, not operation intent.
  const { actor, now, expectedVersion, ...intent } = command;
  function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [k, canonical(v)]));
    return value;
  }
  return createHash('sha256').update(JSON.stringify(canonical(intent))).digest('hex');
}

/** The approved event already occupies exactly this interval, zone and guest set. */
export function isSameApprovedSlot(
  current: EventRecord,
  interval: { startIso: string; endIso: string; durationMinutes: number; timeZone: string },
  policy: EventPolicy,
  guestEmails: string[],
): boolean {
  return current.status === 'approved'
    && current.startIso === interval.startIso && current.endIso === interval.endIso
    && current.durationMinutes === interval.durationMinutes
    && current.timeZone === interval.timeZone && current.timeZone === policy.timeZone
    && JSON.stringify(emails(current.guestEmails)) === JSON.stringify(emails(guestEmails));
}

/** A proposed quiet hold (guests suppressed) receiving its first guest invitation at the exact same instant. */
export function isQuietHoldActivation(
  current: EventRecord,
  interval: { startIso: string; endIso: string; durationMinutes: number; timeZone: string },
  policy: EventPolicy,
  guestEmails: string[],
): boolean {
  return current.status === 'proposed'
    && !current.policy.guests.proposal
    && policy.guests.proposal
    && guestEmails.length > 0
    && current.startIso === interval.startIso && current.endIso === interval.endIso
    && current.durationMinutes === interval.durationMinutes
    && current.timeZone === interval.timeZone && current.timeZone === policy.timeZone;
}

/**
 * True when an operation represents a real schedule change that needs a reschedule checklist Task.
 * Initial guest activation of a proposed quiet hold at the exact same instant is not a reschedule,
 * including historical operations recorded before `quietHoldActivation` existed.
 */
export function operationRequiresRescheduleChecklist(event: EventRecord, op: EventOperation): boolean {
  if (op.transition !== 'reschedule') return false;
  if (op.quietHoldActivation || op.firstIntakeProposal) return false;
  const index = event.operations.findIndex((o) => o.key === op.key);
  if (index <= 0) return true;
  const prior = event.operations.slice(0, index).filter((o) => o.transition !== 'update').at(-1);
  if (!prior) return true;
  const wasQuietProposal = (prior.transition === 'propose' || prior.transition === 'reschedule')
    && prior.desired.attendees.length === 0
    && prior.desired.sendUpdates === 'none';
  if (!wasQuietProposal) return true;
  const sameInstant = op.desired.endIso === prior.desired.endIso && op.desired.timeZone === prior.desired.timeZone;
  const activatesGuests = op.desired.attendees.length > 0;
  return !(sameInstant && activatesGuests);
}

/** Pure transition planner. The persistence layer commits its result with a CAS transaction. */
export function planEventTransition(id: string, cardId: string, current: EventRecord | null, command: EventCommand): EventRecord {
  if (!EVENT_OPERATION_TRANSITIONS.includes(command.transition)) throw new Error('Unknown event transition');
  if (current && (current.id !== id || current.cardId !== cardId)) throw new EventConflictError('Event ownership does not match the Card');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(command.operationKey)) throw new Error('A valid operation key is required');
  if (!Number.isFinite(Date.parse(command.now))) throw new Error('A valid operation timestamp is required');
  const hash = fingerprint(command);
  const previous = current?.operations.find(o => o.key === command.operationKey);
  if (previous) {
    if (previous.fingerprint !== hash) throw new EventConflictError('Operation key was already used with different input');
    return structuredClone(current!);
  }
  if ((current?.version ?? 0) !== command.expectedVersion) throw new EventConflictError('Event changed; reload before retrying');
  if (current?.operations.some(o => o.state !== 'complete')) throw new EventConflictError('Finish or reconcile the pending event operation first');
  const transition = command.transition;
  if (!current && transition !== 'propose') throw new EventConflictError('Propose an event before changing it');
  if (current && transition === 'propose' && current.status !== 'released') throw new EventConflictError('An active event already exists; use reschedule');
  if (current?.status === 'released' && transition !== 'propose' && transition !== 'release') throw new EventConflictError('Released events must be proposed again');
  if (transition === 'release' && current?.status === 'released') return structuredClone(current);
  const alreadyApproved = transition === 'approve' && current?.status === 'approved';
  if (alreadyApproved && (!command.approval || current.guestAcceptance?.generation === current.generation)) {
    return structuredClone(current);
  }
  if (command.approval && transition !== 'approve') throw new Error('Calendar acceptance can only approve');
  const isProposal = transition === 'propose' || transition === 'reschedule';
  if (!isProposal && (command.date !== undefined || command.time !== undefined || command.window !== undefined || command.proposal !== undefined)) throw new Error('Only propose or reschedule can change event time or policy');
  if (transition !== 'update' && command.metadata !== undefined) throw new Error('Only update can reconcile event metadata');
  let next = structuredClone(current) as EventRecord;
  let quietHoldActivation = false;
  let firstIntakeProposal = false;
  if (isProposal) {
    if (!command.proposal) throw new Error('The Card Template must supply event policy and render inputs');
    const proposal = command.proposal;
    const policy = parseEventPolicy(proposal.policy);
    if (command.time !== undefined && command.window !== undefined) throw new Error('Choose time or window, not both');
    const time = command.time ?? (command.window === undefined ? undefined : policy.windows[command.window]);
    if (!time) throw new Error('Choose a time or a Template-defined window');
    const interval = cardEventInterval(`${command.date} ${time}`, policy.durationMinutes, policy.timeZone);
    const guestEmails = emails(proposal.guestEmails);
    if (guestEmails.some(email => !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) throw new Error('Guest email addresses must be explicit and valid');
    if (policy.calendarAcceptance.enabled && !guestEmails.length) throw new Error('Calendar acceptance requires at least one guest');
    // Rescheduling an approved event onto its own slot, guests unchanged, moves nothing:
    // no new generation, no return to proposed, no invitation write and no checklist.
    const sameApprovedSlot = transition === 'reschedule' && isSameApprovedSlot(current!, interval, policy, guestEmails);
    firstIntakeProposal = sameApprovedSlot && command.activateGuestIntake === true;
    if (sameApprovedSlot && !firstIntakeProposal) return structuredClone(current!);
    quietHoldActivation = transition === 'reschedule' && isQuietHoldActivation(current!, interval, policy, guestEmails);
    const generation = (current?.generation ?? 0) + 1;
    const freshIdentity = !current || current.status === 'released';
    next = {
      id, cardId, templateId: proposal.templateId, templateVersion: proposal.templateVersion,
      version: (current?.version ?? 0) + 1, generation,
      identityGeneration: freshIdentity ? generation : current.identityGeneration,
      ...(!freshIdentity && current?.reconciledFromEventKey ? { reconciledFromEventKey: current.reconciledFromEventKey } : {}),
      status: 'proposed', date: command.date!, time, ...interval,
      expiresAt: new Date(Date.parse(command.now) + policy.expiresDays * 86400000).toISOString(),
      policy, guestEmails,
      autoAcceptancePoll: policy.calendarAcceptance.enabled,
      ...((proposal.guestTimezone || current?.guestTimezone) ? { guestTimezone: proposal.guestTimezone || current?.guestTimezone } : {}),
      renderValues: {
        title: proposal.title, topic: proposal.topic, guestNames: proposal.guestNames,
        date: command.date!, time, timeZone: policy.timeZone, documentUrl: proposal.documentUrl,
        zoomUrl: policy.zoom.enabled ? command.zoomUrl || '' : '',
      },
      googleEventIds: freshIdentity ? {} : structuredClone(current.googleEventIds),
      previousGoogleEventIds: [ ...structuredClone(current?.previousGoogleEventIds || []), ...(current?.status === 'released' ? [structuredClone(current.googleEventIds)] : []) ],
      history: structuredClone(current?.history || []), operations: structuredClone(current?.operations || []),
    };
  } else if (transition === 'update') {
    if (!command.metadata) throw new Error('Event update requires resolved metadata inputs');
    next.version++;
    next.renderValues = {
      ...next.renderValues,
      title: command.metadata.title,
      topic: command.metadata.topic,
      guestNames: command.metadata.guestNames,
      documentUrl: command.metadata.documentUrl,
      // A dedicated-Zoom migration carries its replacement link here; every
      // other update keeps the recorded link untouched.
      zoomUrl: next.policy.zoom.enabled ? command.zoomUrl || next.renderValues.zoomUrl : '',
    };
  } else {
    next.version++;
    next.status = transition === 'approve' ? 'approved' : 'released';
    next.renderValues = {
      ...next.renderValues,
      zoomUrl: next.policy.zoom.enabled ? next.renderValues.zoomUrl : '',
    };
  }
  if (command.approval) {
    const email = command.approval.attendeeEmail.toLowerCase();
    if (next.generation !== command.approval.generation || !next.guestEmails.includes(email)) {
      throw new EventConflictError('Guest acceptance does not match the current proposal');
    }
    if (command.approval.via === 'calendar-accept') {
      const accepted = emails(command.approval.acceptedEmails);
      const quorumMet = next.policy.calendarAcceptance.quorum === 'all'
        ? next.guestEmails.every(guest => accepted.includes(guest))
        : next.guestEmails.some(guest => accepted.includes(guest));
      if (!quorumMet || !accepted.includes(email) || !next.policy.calendarAcceptance.enabled) {
        throw new EventConflictError('Calendar acceptance does not match the current proposal');
      }
    }
    next.guestAcceptance = { generation: next.generation, actor: command.actor };
    delete next.awaitingGuestAcceptance;
  } else if (command.trackGuestAcceptance) {
    next.awaitingGuestAcceptance = true;
  }
  const { policy, renderValues } = next;
  const approved = next.status === 'approved';
  const inviteGuests = approved ? policy.guests.approved : policy.guests.proposal;
  const attendees = inviteGuests ? emails([...next.guestEmails, ...policy.guests.requiredEmails]) : [];
  const render = (text: string) => renderEventText(text, renderValues);
  const inviteText = !renderValues.zoomUrl && policy.inviteText.includes('{zoomUrl}') ? '' : render(policy.inviteText);
  let guestDetails = '';
  if (next.guestTimezone) guestDetails = `Guest local time: ${formatSlotLabel(next.startIso, next.guestTimezone)} (${next.guestTimezone})`;
  let formCode = '';
  try { formCode = new URL(renderValues.documentUrl).searchParams.get('code') || ''; } catch { /* no linked guest form */ }
  if (formCode) guestDetails += `${guestDetails ? '\n' : ''}Guest form: ${renderValues.documentUrl}\nAccess code: ${formCode}`;
  const leadMinutes = approved ? Math.max(policy.guests.leadMinutes, HOLD_INVITE_LEAD_MINUTES) : policy.guests.proposal ? policy.guests.leadMinutes : 0;
  // A guest-bearing podcast invite is the canonical invite, built by the shared builder.
  const canonical = command.guestInvite && attendees.length > 0
    ? buildGuestInvite({
      eventKey: id, eventType: command.guestInvite.eventType, title: renderValues.title, guestTitle: command.guestInvite.guestTitle,
      documentUrl: renderValues.documentUrl, guests: next.guestEmails, startIso: next.startIso, endIso: next.endIso,
      timeZone: next.timeZone, proposed: !approved, leadMinutes, zoomUrl: renderValues.zoomUrl,
    })
    : null;
  const notifications = transition === 'update' || alreadyApproved ? null : policy.notifications[transition];
  next.operations.push({
    key: command.operationKey, fingerprint: hash, transition, state: 'pending',
    ...(quietHoldActivation ? { quietHoldActivation: true } : {}),
    ...(firstIntakeProposal ? { firstIntakeProposal: true } : {}),
    desired: {
      ...(canonical ? {
        summary: canonical.summary, description: canonical.description, location: canonical.location, attendees: canonical.attendees,
        startIso: canonical.startIso, endIso: canonical.endIso, timeZone: canonical.timeZone,
      } : {
        summary: render(approved ? policy.titles.approved : policy.titles.proposed),
        description: [render(policy.description), inviteText, guestDetails].filter(Boolean).join('\n\n'),
        location: renderValues.zoomUrl, attendees,
        startIso: new Date(Date.parse(next.startIso) - leadMinutes * 60000).toISOString(),
        endIso: next.endIso, timeZone: next.timeZone,
      }),
      sendUpdates: notifications?.calendar ?? 'none',
      emails: (notifications?.emails ?? []).map(email => ({
        to: email.to === 'guests' ? [...next.guestEmails] : emails(policy.guests.requiredEmails),
        subject: render(email.subject), body: render(email.body),
      })),
    },
  });
  requireEventBytes(next.operations.at(-1)!.desired, 128 * 1024, 'Rendered event payload');
  for (const email of next.operations.at(-1)!.desired.emails) {
    if (/[\r\n]/.test(email.subject)) throw new Error('Rendered event email subject must be a single line');
  }
  next.history.push({
    transition, generation: next.generation, operationKey: command.operationKey, at: command.now, actor: command.actor,
    ...(command.approval ? { note: command.approval.via === 'calendar-accept' ? 'approved via calendar accept' : 'confirmed by guest through the guest form', attendeeEmail: command.approval.attendeeEmail.toLowerCase() } : {}),
  });
  return next;
}

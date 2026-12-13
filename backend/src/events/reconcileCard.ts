import { createHash } from 'node:crypto';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_CALENDAR, TABLE_CARDS } from '../db/tableNames';
import { transactWrite } from '../db/transactWrite';
import { getCardConsistent } from '../db/cards';
import { listCalendarHolds } from '../db/calendarHolds';
import {
  adoptEventDate,
  cardGuestDocument,
  closeCardInviteTasks,
  parseCardGuests,
  resolveGuestDocumentUrlWithCode,
} from '../calendar/cardInvite';
import { HOLD_ATTENDEE_DENY_LIST, HOLD_INVITE_LEAD_MINUTES, HOLD_ZOOM_LOCATION } from '../calendar/holds';
import { PUBLIC_DTC_EVENTS_CALENDAR } from '../calendar/dapierBroker';
import { fetchGoogleEvent, HOLD_ORGANIZER, type HoldGoogleDeps, type LiveGoogleEvent } from '../calendar/holdGoogleSync';
import { calendarInviteDeps } from '../db/calendarHolds';
import { isZoomUrl } from '../guestReminders/values';
import type { Card } from '../types';
import {
  EventConflictError,
  type EventHistoryEntry,
  type EventOperation,
  type EventRecord,
} from './lifecycle';
import { getEventRecord } from './store';
import {
  buildEpisodeTransactionWrite,
  EventInputError,
  EventNotFoundError,
  findEpisodeForCard,
  resolveCardEventPolicy,
  toCalendarHoldView,
} from './service';

const eventKey = (id: string) => ({ PK: `CALHOLD#${id}`, SK: `CALHOLD#${id}` });
const logKey = (id: string, key: string) => ({ PK: `CALEVENTLOG#${id}`, SK: `OP#${key}` });
const cardKey = (id: string) => ({ PK: `CARD#${id}`, SK: `CARD#${id}` });

const sortedEmails = (values: string[] = []) =>
  [...new Set(values.map((v) => v.trim().toLowerCase()).filter(Boolean))].sort();

const sameIds = (a: Record<string, string> = {}, b: Record<string, string> = {}) =>
  JSON.stringify(Object.entries(a).sort(([x], [y]) => x.localeCompare(y))) ===
  JSON.stringify(Object.entries(b).sort(([x], [y]) => x.localeCompare(y)));

export function reconcileCardOperationHash(cardEventKey: string, eventIds: Record<string, string>): string {
  return createHash('sha256')
    .update(
      `${cardEventKey}:${Object.entries(eventIds)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join(',')}`,
    )
    .digest('hex')
    .slice(0, 12);
}

export function reconcileCardOperationKey(cardId: string, opHash: string): string {
  return `reconcile-${cardId}-${opHash}`;
}

export type AdoptedIdentityResolution =
  | { ok: true; adopted: boolean; googleEventKey: string }
  | { ok: false; reason: string };

/**
 * Resolve the Google Calendar `eventKey` for an `EventRecord`, preserving a
 * pre-adoption `card:<cardId>` provider identity ONLY when backed by complete,
 * matching reconciliation evidence in `TABLE_CALENDAR`. Fails closed on any
 * foreign, partial, or unverified identity before external writes.
 */
export async function resolveValidatedGoogleEventKey(
  client: DynamoDBDocumentClient,
  current: EventRecord,
  targetCalendars: string[],
  partialGoogleEventIds?: Record<string, string>,
): Promise<AdoptedIdentityResolution> {
  if (current.reconciledFromEventKey === undefined) {
    return {
      ok: true,
      adopted: false,
      googleEventKey:
        current.identityGeneration === 1 ? current.id : `${current.id}:gen:${current.identityGeneration}`,
    };
  }

  const fail = (reason = 'Google event organizer or identity does not match the Orin invitation.'): AdoptedIdentityResolution => ({
    ok: false,
    reason,
  });

  const expectedCardEventKey = `card:${current.cardId}`;
  if (
    current.identityGeneration !== 1 ||
    current.id !== `hold_${current.cardId}` ||
    current.reconciledFromEventKey !== expectedCardEventKey
  ) {
    return fail();
  }

  const ids = current.googleEventIds || {};
  const expectedCalendars = [HOLD_ORGANIZER, ...targetCalendars];
  if (
    !ids[HOLD_ORGANIZER] ||
    Boolean(ids[PUBLIC_DTC_EVENTS_CALENDAR]) ||
    expectedCalendars.some((cal) => !ids[cal]) ||
    Object.keys(ids).some((cal) => !expectedCalendars.includes(cal))
  ) {
    return fail();
  }

  if (partialGoogleEventIds && Object.keys(partialGoogleEventIds).length > 0 && !sameIds(partialGoogleEventIds, ids)) {
    return fail();
  }

  const opHash = reconcileCardOperationHash(expectedCardEventKey, ids);
  const opKey = reconcileCardOperationKey(current.cardId, opHash);
  const journalRow = await client.send(
    new GetCommand({
      TableName: TABLE_CALENDAR,
      Key: logKey(current.id, opKey),
      ConsistentRead: true,
    }),
  );
  const journalOp = journalRow.Item?.operation as EventOperation | undefined;
  if (
    !journalOp ||
    journalOp.key !== opKey ||
    journalOp.fingerprint !== opHash ||
    journalOp.transition !== 'approve' ||
    journalOp.state !== 'complete' ||
    !journalOp.result?.googleEventIds ||
    !sameIds(journalOp.result.googleEventIds, ids)
  ) {
    return fail();
  }

  return {
    ok: true,
    adopted: true,
    googleEventKey: expectedCardEventKey,
  };
}

const sameInstant = (a: string | undefined, b: string | undefined) =>
  Boolean(a && b) && Date.parse(a!) === Date.parse(b!);

function formatLocalDateAndTime(iso: string, timeZone: string): { date: string; time: string } {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .formatToParts(new Date(iso))
      .map((p) => [p.type, p.value]),
  );
  return {
    date: `${parts.year}-${parts.month}-${parts.day}`,
    time: `${parts.hour}:${parts.minute}`,
  };
}

export interface ReconcileCardInput {
  apply?: boolean;
  expectedCardVersion?: number;
  expectedEpisodeVersion?: number;
  title?: string;
  topic?: string;
  guestNames?: string;
  documentUrl?: string;
  reason?: string;
  actor: string;
  now?: string;
  deps?: HoldGoogleDeps;
}

export interface ReconcileCardCheck {
  check: string;
  ok: boolean;
  detail: string;
}

export interface ReconcileCardGoogleCopy {
  calendar: string;
  eventId: string;
  summary?: string;
  startIso?: string;
  endIso?: string;
  location?: string;
  organizerEmail?: string;
  iCalUID?: string;
  attendees: Array<{ email: string; responseStatus: string }>;
}

export interface ReconcileCardHistoricalRecord {
  kind: 'hold' | 'guestIntake';
  id: string;
  status: string;
  detail: string;
}

export interface ReconcileCardReport {
  mode: 'dry-run' | 'apply';
  dryRun: boolean;
  written: boolean;
  alreadyReconciled: boolean;
  cardId: string;
  eventId: string;
  expectedCardVersion: number;
  episodeId?: string;
  expectedEpisodeVersion?: number;
  title: string;
  topic: string;
  documentUrl: string;
  guestEmails: string[];
  eventTime: Card['eventTime'] | null;
  googleEventIds: Record<string, string>;
  checks: ReconcileCardCheck[];
  historicalRecords: ReconcileCardHistoricalRecord[];
  google: ReconcileCardGoogleCopy[];
  externalWrites: { googleCalendar: 0; email: 0 };
  event?: EventRecord;
  hold?: ReturnType<typeof toCalendarHoldView>;
}

/**
 * Preview-first, DynamoDB-only recovery for a demonstrably DataOps-origin
 * `card:<cardId>` private invitation that has no owning `CALHOLD#` / `EVENT#` record.
 *
 * Reads the trusted organizer and all linked private Google Calendar copies
 * (read-only), verifies DataOps origin, Card/provider identities, intended speaker
 * and member identities, live acceptance, Zoom URL, and 5-minute join lead, checks
 * that no other hold or owner claims the Card or Google events, and fails closed
 * on any ambiguity or manual/unrelated event.
 */
export async function reconcileCardInvitation(
  client: DynamoDBDocumentClient,
  targetId: string,
  input: ReconcileCardInput,
): Promise<ReconcileCardReport> {
  const apply = input.apply === true;
  const trimmed = String(targetId || '').trim();
  if (!trimmed) throw new EventInputError('A Card ID is required.');

  if (input.expectedCardVersion !== undefined && (!Number.isSafeInteger(input.expectedCardVersion) || input.expectedCardVersion < 0)) {
    throw new EventInputError('expectedCardVersion must be a nonnegative integer.');
  }
  if (input.expectedEpisodeVersion !== undefined && (!Number.isSafeInteger(input.expectedEpisodeVersion) || input.expectedEpisodeVersion < 0)) {
    throw new EventInputError('expectedEpisodeVersion must be a nonnegative integer.');
  }
  if (apply && input.expectedCardVersion === undefined) {
    throw new EventInputError('Apply requires expectedCardVersion from a preview read.');
  }

  const card = await getCardConsistent(client, trimmed);
  if (!card) throw new EventNotFoundError(`Card '${trimmed}' not found.`);

  const [{ templateId, templateVersion, policy }, episode, holds] = await Promise.all([
    resolveCardEventPolicy(client, card),
    findEpisodeForCard(client, card.id),
    listCalendarHolds(client),
  ]);

  if (apply && episode && input.expectedEpisodeVersion === undefined) {
    throw new EventInputError('Apply requires expectedEpisodeVersion from a preview read.');
  }

  const now = input.now || new Date().toISOString();
  const holdId = `hold_${card.id}`;
  const cardEventKey = `card:${card.id}`;
  const eventIds = { ...(card.eventTime?.googleEventIds || {}) };
  const checks: ReconcileCardCheck[] = [];
  const check = (name: string, ok: boolean, detail: string) => {
    checks.push({ check: name, ok, detail });
    return ok;
  };

  // Flag any non-matching historical records without mutating them.
  const historicalRecords: ReconcileCardHistoricalRecord[] = [];
  for (const h of holds) {
    if (h.cardId === card.id && ['released', 'expired'].includes(h.status)) {
      historicalRecords.push({
        kind: 'hold',
        id: h.id,
        status: h.status,
        detail: `${h.status} hold for ${h.date || 'unknown date'} (${h.releaseReason || h.topic || 'historical'})`,
      });
    }
  }
  const rawGuestIntake = (card as Card & { guestIntake?: { status?: string; taskId?: string; jobId?: string; error?: string } }).guestIntake;
  if (rawGuestIntake && rawGuestIntake.status && rawGuestIntake.status !== 'sent') {
    historicalRecords.push({
      kind: 'guestIntake',
      id: rawGuestIntake.taskId || rawGuestIntake.jobId || 'guestIntake',
      status: rawGuestIntake.status,
      detail: rawGuestIntake.error || `guestIntake status=${rawGuestIntake.status}`,
    });
  }

  const title = (input.title?.trim() || card.title?.trim() || episode?.title || 'DataTalks.Club Event').trim();
  const topic = (input.topic?.trim() || title).trim();
  const guestNames = (
    input.guestNames?.trim() ||
    (card.people?.length ? card.people.join(', ') : episode?.guests?.map((g) => g.name).join(', ') || '')
  ).trim();
  const rawDocUrl = input.documentUrl !== undefined ? input.documentUrl.trim() : cardGuestDocument(card) || '';
  const documentUrl = (await resolveGuestDocumentUrlWithCode(client, rawDocUrl)) || '';

  let guests: string[] = [];
  let guestParseError: string | null = null;
  try {
    guests = parseCardGuests(card.guestEmails || []);
  } catch (err) {
    guestParseError = err instanceof Error ? err.message : 'Card has no valid guest emails';
  }

  const reportBase = {
    mode: (apply ? 'apply' : 'dry-run') as 'dry-run' | 'apply',
    dryRun: !apply,
    cardId: card.id,
    eventId: holdId,
    expectedCardVersion: card.version,
    ...(episode ? { episodeId: episode.id, expectedEpisodeVersion: episode.version } : {}),
    title,
    topic,
    documentUrl,
    guestEmails: guests,
    eventTime: card.eventTime || null,
    googleEventIds: eventIds,
    checks,
    historicalRecords,
    google: [] as ReconcileCardGoogleCopy[],
    externalWrites: { googleCalendar: 0 as const, email: 0 as const },
  };

  // Check if already reconciled cleanly (idempotent replay).
  let existingOwn: EventRecord | null = null;
  try {
    existingOwn = await getEventRecord(client, holdId);
  } catch (err) {
    if (!(err instanceof EventConflictError)) throw err;
  }

  const isAlreadyReconciled =
    Boolean(existingOwn) &&
    existingOwn!.cardId === card.id &&
    existingOwn!.status === 'approved' &&
    card.eventTime?.eventKey === holdId &&
    sameIds(existingOwn!.googleEventIds, eventIds) &&
    sameInstant(existingOwn!.startIso, card.eventTime?.startIso) &&
    sameInstant(existingOwn!.endIso, card.eventTime?.endIso);

  // 1. Card status and CAS versions.
  check('card-active', card.status !== 'archived', `card ${card.id} status=${card.status}`);
  if (input.expectedCardVersion !== undefined) {
    check(
      'card-version',
      card.version === input.expectedCardVersion,
      `card version ${card.version} vs expected ${input.expectedCardVersion}`,
    );
  }
  if (episode && input.expectedEpisodeVersion !== undefined) {
    check(
      'episode-version',
      episode.version === input.expectedEpisodeVersion,
      `episode ${episode.id} version ${episode.version} vs expected ${input.expectedEpisodeVersion}`,
    );
  }

  // 2. No other owning hold/event for this Card or for any of these Google event IDs.
  const otherCardHold = holds.find(
    (h) => h.id !== holdId && h.cardId === card.id && ['tentative', 'confirmed', 'proposed', 'approved'].includes(h.status),
  );
  const conflictingIdHold = holds.find(
    (h) =>
      h.id !== holdId &&
      ['tentative', 'confirmed', 'proposed', 'approved'].includes(h.status) &&
      Object.entries(eventIds).some(([cal, eid]) => h.googleEventIds?.[cal] === eid),
  );
  const rawOwnHoldItem = (await client.send(new GetCommand({ TableName: TABLE_CALENDAR, Key: eventKey(holdId), ConsistentRead: true }))).Item;
  const ownHoldConflict = Boolean(rawOwnHoldItem) && !isAlreadyReconciled;

  check(
    'no-other-owning-hold',
    !otherCardHold && !conflictingIdHold && !ownHoldConflict,
    otherCardHold
      ? `another active hold '${otherCardHold.id}' (${otherCardHold.status}) owns Card '${card.id}'`
      : conflictingIdHold
        ? `active hold '${conflictingIdHold.id}' (${conflictingIdHold.status}) already owns one of the Google event IDs`
        : ownHoldConflict
          ? `CALHOLD#${holdId} already exists in a conflicting state`
          : isAlreadyReconciled
            ? `already reconciled to ${holdId}`
            : `no active hold owns Card '${card.id}' or its provider event IDs`,
  );

  // 3. Card invitation shape and DataOps provenance.
  const time = card.eventTime;
  const hasValidTimes =
    Boolean(time) &&
    Number.isFinite(Date.parse(time!.startIso || '')) &&
    Number.isFinite(Date.parse(time!.endIso || '')) &&
    Number.isInteger(time!.durationMinutes) &&
    time!.durationMinutes > 0 &&
    Boolean(time!.timeZone);
  const hasOrganizerCopy = Boolean(eventIds[HOLD_ORGANIZER]);
  const hasPublicEntry = Boolean(eventIds[PUBLIC_DTC_EVENTS_CALENDAR]);
  const invites = card.calendarInvites || [];
  const allEventIdsProvenanced =
    Object.keys(eventIds).length > 0 &&
    Object.entries(eventIds).every(([cal, eid]) =>
      invites.some((inv) => inv.calendar === cal && inv.eventId === eid && Boolean(inv.createdBy)),
    );

  check(
    'card-invitation-provenance',
    Boolean(time) &&
      (time!.eventKey === cardEventKey || isAlreadyReconciled) &&
      time!.sync === 'synced' &&
      hasValidTimes &&
      hasOrganizerCopy &&
      !hasPublicEntry &&
      allEventIdsProvenanced,
    !time
      ? 'card has no eventTime'
      : time.eventKey !== cardEventKey && !isAlreadyReconciled
        ? `card eventTime.eventKey is '${time.eventKey}', expected '${cardEventKey}'`
        : hasPublicEntry
          ? 'card eventTime includes the public DTC events calendar; refusing'
          : !hasOrganizerCopy
            ? `card eventTime.googleEventIds must include organizer '${HOLD_ORGANIZER}'`
            : !allEventIdsProvenanced
              ? 'card.calendarInvites is missing provenance for one or more googleEventIds'
              : `eventKey=${time.eventKey}, calendars=${Object.keys(eventIds).join(',')}`,
  );

  // 4. Intended speaker and episode identity.
  const episodeConflict =
    episode &&
    (episode.guests.length !== 1 ||
      (episode.guests[0].email && guests[0] && episode.guests[0].email.trim().toLowerCase() !== guests[0]));
  check(
    'intended-guests',
    !guestParseError && guests.length > 0 && !episodeConflict,
    guestParseError
      ? guestParseError
      : episodeConflict
        ? 'episode guest email conflicts with card.guestEmails'
        : `guests=${guests.join(',')}`,
  );

  // 5. Read-only verification of organizer and every linked Google Calendar copy.
  const deps = input.deps || (await calendarInviteDeps({}, client));
  const expectedCardHash = createHash('sha256').update(cardEventKey).digest('hex');
  const expectedCardUid = `${expectedCardHash}@google.com`;
  const leadMinutes = policy.guests.leadMinutes ?? HOLD_INVITE_LEAD_MINUTES;
  const expectedGoogleStartMs = hasValidTimes ? Date.parse(time!.startIso) - leadMinutes * 60_000 : NaN;
  const expectedGoogleEndMs = hasValidTimes ? Date.parse(time!.endIso) : NaN;
  const expectedZoomUrl = isZoomUrl(time?.zoomUrl) ? time.zoomUrl : policy.zoom.enabled ? policy.zoom.url || HOLD_ZOOM_LOCATION : '';
  const requiredMembers = sortedEmails(policy.guests.requiredEmails || []);
  const allowedAttendees = new Set([...guests, ...requiredMembers, HOLD_ORGANIZER.toLowerCase()]);

  let organizerLive: LiveGoogleEvent | null = null;
  const googleProblems: string[] = [];

  for (const [calendar, eventId] of Object.entries(eventIds)) {
    const fetched = await fetchGoogleEvent(eventId, calendar, deps);
    if (fetched.state !== 'ok') {
      googleProblems.push(`${calendar}: ${fetched.state === 'gone' ? 'event missing or cancelled in Google' : fetched.reason}`);
      continue;
    }
    const ev = fetched.event;
    if (calendar === HOLD_ORGANIZER) organizerLive = ev;

    const attendees = (ev.attendees || [])
      .filter((a) => a.email)
      .map((a) => ({ email: a.email!.trim().toLowerCase(), responseStatus: a.responseStatus || 'needsAction' }));

    reportBase.google.push({
      calendar,
      eventId: ev.id,
      summary: ev.summary,
      startIso: ev.start?.dateTime,
      endIso: ev.end?.dateTime,
      location: ev.location,
      organizerEmail: ev.organizer?.email,
      iCalUID: ev.iCalUID,
      attendees,
    });

    if (ev.id !== eventId) googleProblems.push(`${calendar}: Google id '${ev.id}' != '${eventId}'`);
    if (ev.status === 'cancelled') googleProblems.push(`${calendar}: Google event is cancelled`);
    if (ev.iCalUID && ev.iCalUID !== expectedCardUid) {
      googleProblems.push(`${calendar}: iCalUID '${ev.iCalUID}' != DataOps '${expectedCardUid}'`);
    }
    if (!ev.iCalUID && eventId !== expectedCardHash) {
      googleProblems.push(`${calendar}: eventId '${eventId}' does not match deterministic DataOps hash`);
    }
    if (/^\(Proposal\)|^\[Proposed\]|^Proposed -/i.test(ev.summary || '')) {
      googleProblems.push(`${calendar}: summary '${ev.summary}' still has a proposal prefix`);
    }
    if (calendar === HOLD_ORGANIZER && ev.organizer?.email && ev.organizer.email.trim().toLowerCase() !== HOLD_ORGANIZER) {
      googleProblems.push(`${calendar}: organizer '${ev.organizer.email}' != '${HOLD_ORGANIZER}'`);
    }
    if (calendar !== HOLD_ORGANIZER && ev.organizer?.email && ev.organizer.email.trim().toLowerCase() !== HOLD_ORGANIZER) {
      googleProblems.push(`${calendar}: copy organizer '${ev.organizer.email}' != '${HOLD_ORGANIZER}'`);
    }
    if (Number.isFinite(expectedGoogleStartMs) && Date.parse(ev.start?.dateTime || '') !== expectedGoogleStartMs) {
      googleProblems.push(`${calendar}: start '${ev.start?.dateTime}' != expected ${leadMinutes}m-lead start`);
    }
    if (Number.isFinite(expectedGoogleEndMs) && Date.parse(ev.end?.dateTime || '') !== expectedGoogleEndMs) {
      googleProblems.push(`${calendar}: end '${ev.end?.dateTime}' != expected end '${time?.endIso}'`);
    }
    if (expectedZoomUrl && (ev.location || '') !== expectedZoomUrl) {
      googleProblems.push(`${calendar}: location '${ev.location || ''}' != expected Zoom URL`);
    }
    if (attendees.some((a) => HOLD_ATTENDEE_DENY_LIST.includes(a.email) || a.email === PUBLIC_DTC_EVENTS_CALENDAR)) {
      googleProblems.push(`${calendar}: contains deny-listed or public calendar attendee`);
    }

    // Verify intended speaker, required members, and no unrelated attendees.
    const attendeeSet = new Set(attendees.map((a) => a.email));
    for (const g of guests) {
      if (!attendeeSet.has(g)) googleProblems.push(`${calendar}: missing intended guest '${g}'`);
    }
    for (const m of requiredMembers) {
      if (!attendeeSet.has(m)) googleProblems.push(`${calendar}: missing required member '${m}'`);
    }
    for (const a of attendees) {
      if (!allowedAttendees.has(a.email)) {
        googleProblems.push(`${calendar}: unexpected attendee '${a.email}'`);
      }
    }
  }

  check(
    'google-readback',
    Boolean(organizerLive) && googleProblems.length === 0,
    googleProblems.length
      ? googleProblems.join('; ')
      : `verified ${Object.keys(eventIds).length} linked private Google Calendar copies (${leadMinutes}m lead, Zoom, DataOps identity)`,
  );

  // 6. Live acceptance check on the organizer copy.
  const orgAttendees = (organizerLive?.attendees || []).map((a) => ({
    email: (a.email || '').trim().toLowerCase(),
    responseStatus: a.responseStatus || 'needsAction',
  }));
  const declinedGuests = guests.filter((g) => orgAttendees.some((a) => a.email === g && a.responseStatus === 'declined'));
  const acceptedGuests = guests.filter((g) => orgAttendees.some((a) => a.email === g && a.responseStatus === 'accepted'));
  const quorumOk =
    !policy.calendarAcceptance.enabled
      ? declinedGuests.length === 0
      : policy.calendarAcceptance.quorum === 'all'
        ? guests.length > 0 && acceptedGuests.length === guests.length && declinedGuests.length === 0
        : acceptedGuests.length > 0 && declinedGuests.length === 0;

  check(
    'live-acceptance',
    Boolean(organizerLive) && quorumOk,
    !organizerLive
      ? 'organizer Google event unavailable'
      : `accepted=${acceptedGuests.join(',') || 'none'}; declined=${declinedGuests.join(',') || 'none'}`,
  );

  if (isAlreadyReconciled && checks.every((c) => c.ok)) {
    const detail = await buildReconciledViews(client, existingOwn!, card, episode);
    return {
      ...reportBase,
      written: false,
      alreadyReconciled: true,
      ...detail,
    };
  }

  const failed = checks.filter((c) => !c.ok);
  if (!apply) {
    return {
      ...reportBase,
      written: false,
      alreadyReconciled: false,
    };
  }

  if (failed.length > 0) {
    throw new EventConflictError(`Cannot reconcile Card '${card.id}': ${failed.map((f) => `${f.check}: ${f.detail}`).join(' | ')}`);
  }

  const { date, time: localTime } = formatLocalDateAndTime(time!.startIso, time!.timeZone);
  const opHash = reconcileCardOperationHash(cardEventKey, eventIds);
  const opKey = reconcileCardOperationKey(card.id, opHash);
  const operation: EventOperation = {
    key: opKey,
    fingerprint: opHash,
    transition: 'approve',
    state: 'complete',
    result: { googleEventIds: eventIds },
    desired: {
      summary: organizerLive!.summary || title,
      description: organizerLive!.description || '',
      location: organizerLive!.location || expectedZoomUrl,
      attendees: sortedEmails(orgAttendees.map((a) => a.email)),
      startIso: organizerLive!.start?.dateTime || new Date(expectedGoogleStartMs).toISOString(),
      endIso: organizerLive!.end?.dateTime || time!.endIso,
      timeZone: time!.timeZone,
      sendUpdates: 'none',
      emails: [],
    },
  };
  const historyEntry: EventHistoryEntry = {
    transition: 'approve',
    generation: 1,
    operationKey: opKey,
    at: now,
    actor: input.actor,
    note: input.reason?.trim() || `Reconciled existing DataOps invitation (${cardEventKey}) without Google writes`,
  };

  const nextRecord: EventRecord = {
    id: holdId,
    cardId: card.id,
    templateId,
    templateVersion,
    version: 1,
    generation: 1,
    identityGeneration: 1,
    reconciledFromEventKey: cardEventKey,
    status: 'approved',
    date,
    time: localTime,
    timeZone: time!.timeZone,
    startIso: time!.startIso,
    endIso: time!.endIso,
    durationMinutes: time!.durationMinutes,
    expiresAt: new Date(Date.parse(now) + policy.expiresDays * 86400000).toISOString(),
    policy,
    renderValues: {
      title,
      topic,
      guestNames,
      date,
      time: localTime,
      timeZone: time!.timeZone,
      documentUrl,
      zoomUrl: expectedZoomUrl,
    },
    guestEmails: guests,
    googleEventIds: eventIds,
    previousGoogleEventIds: [],
    history: [historyEntry],
    operations: [operation],
  };

  const { operations: _ops, history: _hist, previousGoogleEventIds: _prev, ...authority } = nextRecord;
  const projectedEventTime = {
    eventKey: holdId,
    generation: 1,
    status: 'approved' as const,
    startIso: time!.startIso,
    endIso: time!.endIso,
    timeZone: time!.timeZone,
    durationMinutes: time!.durationMinutes,
    googleEventIds: eventIds,
    sync: 'synced' as const,
    syncStartedAt: now,
    ...(expectedZoomUrl ? { zoomUrl: expectedZoomUrl } : {}),
    ...(time!.listing ? { listing: time!.listing } : {}),
  };

  const writes: Parameters<typeof transactWrite>[1] = [
    {
      Put: {
        TableName: TABLE_CALENDAR,
        Item: {
          ...eventKey(holdId),
          ...authority,
          title,
          topic,
          googleTitle: organizerLive!.summary || title,
          guestRef: guests[0],
          ...(documentUrl ? { documentUrl } : {}),
          googleSync: { state: 'synced' },
          reconciledFromEventKey: cardEventKey,
          latestOperationKey: opKey,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Put: {
        TableName: TABLE_CALENDAR,
        Item: {
          ...logKey(holdId, opKey),
          operation,
          generation: 1,
          previousGoogleEventIds: [],
          completedAt: now,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Put: {
        TableName: TABLE_CALENDAR,
        Item: {
          PK: `CALEVENTLOG#${holdId}`,
          SK: `HISTORY#${String(1).padStart(16, '0')}`,
          entry: historyEntry,
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      },
    },
    {
      Update: {
        TableName: TABLE_CARDS,
        Key: cardKey(card.id),
        UpdateExpression: 'SET anchorDate = :date, eventTime = :time, updatedAt = :at ADD #version :one',
        ConditionExpression: '#version = :expected AND eventTime.eventKey = :cardEventKey',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: {
          ':date': date,
          ':time': projectedEventTime,
          ':at': now,
          ':one': 1,
          ':expected': input.expectedCardVersion!,
          ':cardEventKey': cardEventKey,
        },
      },
    },
    ...buildEpisodeTransactionWrite(episode, nextRecord, now),
  ];

  try {
    await transactWrite(
      client,
      writes,
      createHash('sha256').update(`reconcile-card:${card.id}:${opHash}`).digest('hex').slice(0, 36),
    );
  } catch (err: any) {
    if (err.name === 'ConditionalCheckFailedException' || err.name === 'TransactionCanceledException') {
      throw new EventConflictError(`Card '${card.id}' or hold '${holdId}' changed while reconciling; rerun preview and retry.`);
    }
    throw err;
  }

  const linked = (await getCardConsistent(client, card.id))!;
  const dated = await adoptEventDate(client, linked, card.eventTime);
  await closeCardInviteTasks(client, dated.card, input.actor);

  const finalCard = (await getCardConsistent(client, card.id))!;
  const finalEvent = (await getEventRecord(client, holdId))!;
  const finalEpisode = await findEpisodeForCard(client, card.id);
  const detail = await buildReconciledViews(client, finalEvent, finalCard, finalEpisode);

  return {
    ...reportBase,
    written: true,
    alreadyReconciled: false,
    expectedCardVersion: finalCard.version,
    ...(finalEpisode ? { episodeId: finalEpisode.id, expectedEpisodeVersion: finalEpisode.version } : {}),
    eventTime: finalCard.eventTime || null,
    ...detail,
  };
}

async function buildReconciledViews(
  client: DynamoDBDocumentClient,
  event: EventRecord,
  card: Card,
  episode: Awaited<ReturnType<typeof findEpisodeForCard>>,
) {
  const lifecycleResult = {
    event,
    history: event.history,
    card,
    episode,
    sync: { state: 'synced' as const, eventIds: event.googleEventIds },
    emailReceipts: [],
  };
  return {
    event,
    hold: toCalendarHoldView(lifecycleResult),
  };
}

/**
 * Event preflight (Hub intake 343ae9e9): at T-24h and T-1h before every live
 * event, check that
 *
 * 1. the event has its own Zoom meeting (the Card records its join link),
 * 2. Alexey's host invite carries that link in location and description and
 *    invites both of his addresses, and the public DTC events entry has none
 *    of it,
 * 3. the stream's thumbnail is the event's own poster (T-1h, once the
 *    website has prepared the broadcast),
 * 4. the host's private calendar copy carries the Card's Q&A links as they
 *    are now (a room opened after the invitation was written).
 *
 * A Card-owned event with a missing meeting or a wrong invite is repaired by
 * re-running the same invite sync `cards time` uses; anything that cannot be
 * repaired, or that is still wrong after the repair, pages dev@dtcdev.click
 * through the operator alarm topic. Each (Card, stage) keeps one result row,
 * so a stage is checked until it passes or is alerted, never alerted twice.
 */
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { eventLinkForEventCard } from '../calendar/eventLinks';
import { syncCardInvite } from '../calendar/cardInvite';
import { PUBLIC_DTC_EVENTS_CALENDAR } from '../calendar/dapierBroker';
import { fetchGoogleEvents, type HoldGoogleDeps } from '../calendar/holdGoogleSync';
import { syncCardHostCopy } from '../calendar/hostCopySync';
import { HOLD_REQUIRED_ATTENDEES } from '../calendar/holds';
import { calendarInviteDeps } from '../db/calendarHolds';
import { getCardConsistent, listAllCards } from '../db/cards';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { getTemplate } from '../db/templates';
import { publishOperatorAlarm } from '../export/dynamoPitrCheck';
import { getEventByPublicId, SiteError } from '../sitePublish/siteClient';
import type { Card } from '../types';
import { getWebsiteLivestream, retryWebsiteLivestream, type WebsiteLivestream } from './client';
import { linkedSiteEventId, usesLinkedEvent } from './linkedEvent';

export const PREFLIGHT_STAGES = [
  { name: '24h', leadMinutes: 24 * 60 },
  { name: '1h', leadMinutes: 60 },
] as const;
export type PreflightStageName = typeof PREFLIGHT_STAGES[number]['name'];
const ZOOM_JOIN = /^https:\/\/([a-z0-9-]+\.)?zoom\.us\/j\/\d{9,12}(\?[^\s]*)?$/i;
/** From this far before the start a stream that is still not prepared is a problem, not "not yet". */
const PREPARED_BY_MINUTES = 15;

export interface PreflightRow {
  cardId: string;
  stage: PreflightStageName;
  status: 'ok' | 'repaired' | 'alerted';
  problems: string[];
  repaired: string[];
  checkedAt: string;
}

export interface PreflightDeps {
  now?: Date;
  calendar?: HoldGoogleDeps;
  pageOperator?: typeof publishOperatorAlarm;
  /** The website's livestream read and retry (tests). */
  website?: { get: (siteEventId: string) => Promise<WebsiteLivestream>; retry: (siteEventId: string) => Promise<WebsiteLivestream> };
  /** Re-runs the Card's invite sync (tests); defaults to the one `cards time` uses. */
  resync?: (client: DynamoDBDocumentClient, card: Card, deps: HoldGoogleDeps) => Promise<unknown>;
  /** Brings the host's private calendar copy up to date (tests); defaults to the Card's Q&A links. */
  hostCopy?: (card: Card, deps: HoldGoogleDeps) => Promise<{ changed: boolean } | null>;
}

const rowKey = (cardId: string, stage: string) => ({ PK: `PREFLIGHT#${cardId}`, SK: `PREFLIGHT#${stage}` });

async function getRow(client: DynamoDBDocumentClient, cardId: string, stage: PreflightStageName): Promise<PreflightRow | null> {
  const result = await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: rowKey(cardId, stage), ConsistentRead: true }));
  return (result.Item as unknown as PreflightRow | undefined) ?? null;
}

async function saveRow(client: DynamoDBDocumentClient, row: PreflightRow): Promise<void> {
  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { ...rowKey(row.cardId, row.stage), ...row } }));
}

/** The stage a Card is in now: the earliest one whose lead time has begun and that is not finished. */
export function dueStages(startIso: string, now: Date): PreflightStageName[] {
  const minutes = (Date.parse(startIso) - now.getTime()) / 60000;
  if (!Number.isFinite(minutes) || minutes < 0) return [];
  return PREFLIGHT_STAGES.filter(stage => minutes <= stage.leadMinutes).map(stage => stage.name);
}

/** What is wrong with the Zoom meeting and the invites, from the Card and the live Google events. */
export async function inviteProblems(card: Card, deps: HoldGoogleDeps): Promise<string[]> {
  const time = card.eventTime;
  if (!time) return ['the Card has no event time'];
  const zoomUrl = time.zoomUrl;
  if (!zoomUrl || !ZOOM_JOIN.test(zoomUrl)) return ['the event has no Zoom meeting of its own (no join link on the Card)'];
  if (time.sync !== 'synced') return [`the calendar sync is ${time.sync}${time.reason ? `: ${time.reason}` : ''}`];
  const targets = Object.entries(time.googleEventIds).map(([calendar, eventId]) => ({ calendar, eventId }));
  if (!targets.some(target => target.calendar !== PUBLIC_DTC_EVENTS_CALENDAR)) return ['Alexey has no host invite on the Card'];
  const problems: string[] = [];
  const reads = await fetchGoogleEvents(targets, deps);
  targets.forEach(({ calendar }, index) => {
    const read = reads[index];
    if (read.state === 'gone') { problems.push(`${calendar}: the Google event is missing or cancelled`); return; }
    if (read.state === 'deferred') { problems.push(`${calendar}: could not be read (${read.reason})`); return; }
    const { location = '', description = '', attendees = [] } = read.event;
    if (calendar === PUBLIC_DTC_EVENTS_CALENDAR) {
      if (/zoom\.us/i.test(`${location}\n${description}`) || attendees.length) problems.push('the public DTC events entry has Zoom details or attendees');
      return;
    }
    if (location.trim() !== zoomUrl) problems.push(`${calendar}: location is not the Zoom link`);
    if (!description.includes(`Zoom link: ${zoomUrl}`)) problems.push(`${calendar}: description has no Zoom link`);
    // Only the organizer copy lists attendees besides its own calendar.
    if (!attendees.length) return;
    const emails = new Set(attendees.map(attendee => String(attendee.email || '').toLowerCase()));
    if (calendar === targets.find(target => target.calendar !== PUBLIC_DTC_EVENTS_CALENDAR)?.calendar || attendees.length > 1) {
      for (const required of HOLD_REQUIRED_ATTENDEES) if (!emails.has(required.toLowerCase())) problems.push(`${calendar}: ${required} is not invited`);
    }
  });
  return problems;
}

function thumbnailProblem(view: WebsiteLivestream, minutesToStart: number): string | 'pending' | null {
  if (view.mode !== 'auto') return null;
  if (view.state === 'failed') return `the livestream failed${view.lastError ? ` (${view.lastError.code})` : ''}`;
  if (view.state === 'waiting' || view.state === 'unknown') {
    return minutesToStart > PREPARED_BY_MINUTES ? 'pending' : 'the YouTube broadcast has not been prepared';
  }
  if (view.thumbnail.set) return null;
  // The website retries the upload every few minutes on its own; only a thumbnail still missing this close to the start is a failure.
  if (minutesToStart > PREPARED_BY_MINUTES) return 'pending';
  return view.thumbnail.error ? `the thumbnail upload failed: ${view.thumbnail.error}` : 'the stream thumbnail is not the event image';
}

async function checkCard(client: DynamoDBDocumentClient, card: Card, stage: PreflightStageName, deps: PreflightDeps, calendar: HoldGoogleDeps): Promise<Omit<PreflightRow, 'cardId' | 'stage' | 'checkedAt'> | 'pending'> {
  const now = deps.now ?? new Date();
  const minutes = (Date.parse(card.eventTime!.startIso) - now.getTime()) / 60000;
  const repaired: string[] = [];
  let problems = await inviteProblems(card, calendar);
  if (problems.length && card.eventTime!.eventKey === `card:${card.id}`) {
    // A Card-owned event repairs through the sync `cards time` uses; a hold/event-owned invite is only reported.
    try {
      await (deps.resync ?? ((c, cd, d) => resyncCard(c, cd, d)))(client, card, calendar);
      const fresh = (await getCardConsistent(client, card.id)) ?? card;
      const after = await inviteProblems(fresh, calendar);
      if (!after.length) repaired.push(...problems);
      problems = after;
    } catch (error) {
      problems = [...problems, `repair failed: ${(error as Error)?.message || 'unknown error'}`.slice(0, 300)];
    }
  }
  if (stage === '1h' && card.livestream && card.livestream.mode === 'auto') {
    const website = deps.website ?? { get: getWebsiteLivestream, retry: retryWebsiteLivestream };
    try {
      // A sponsored Card reaches its event through its verified linked Event page instead of a bound listing.
      const siteEventId = card.publicSite?.siteEventId ?? (usesLinkedEvent(card) ? await linkedSiteEventId(client, card) : null);
      if (siteEventId) {
        let view = await website.get(siteEventId);
        let issue = thumbnailProblem(view, minutes);
        if (issue && issue !== 'pending' && view.state !== 'waiting') {
          // Ask the website to render and upload the poster again on its next tick, then look again.
          view = await website.retry(siteEventId).catch(() => view);
          issue = thumbnailProblem(view, minutes);
          if (issue) issue = `${issue} (a re-upload was requested)`;
        }
        if (issue === 'pending') { if (!problems.length) return 'pending'; }
        else if (issue) problems = [...problems, issue];
      }
    } catch (error) {
      if (!(error instanceof SiteError && error.code === 'site-not-ready')) problems = [...problems, `the website livestream could not be read (${(error as Error)?.name || 'error'})`];
    }
  }
  // The host's private copy takes the Card's Q&A links as they are now. A miss here is not a page: the copy
  // is written again on the next Card link change and by `dataops calendar host-copies`.
  const hostCopy = await (deps.hostCopy ?? ((card, calendar) => syncCardHostCopy(card, { calendar, siteEvent: getEventByPublicId })))(card, calendar)
    .catch((error) => { console.error('host copy sync failed', { cardId: card.id, error: (error as Error)?.name }); return null; });
  if (hostCopy && 'changed' in hostCopy && hostCopy.changed) repaired.push('host copy: Q&A links');
  return { status: problems.length ? 'alerted' : repaired.length ? 'repaired' : 'ok', problems, repaired };
}

async function resyncCard(client: DynamoDBDocumentClient, card: Card, deps: HoldGoogleDeps): Promise<void> {
  const time = card.eventTime!;
  await syncCardInvite(client, card, {
    startIso: time.startIso, endIso: time.endIso, timeZone: time.timeZone, durationMinutes: time.durationMinutes,
  }, card.guestEmails || [], deps, 'event-preflight');
}

export interface PreflightResult { checked: number; ok: number; repaired: number; alerted: number; pending: number }

export async function runEventPreflight(client: DynamoDBDocumentClient, deps: PreflightDeps = {}): Promise<PreflightResult> {
  const now = deps.now ?? new Date();
  const calendar = deps.calendar ?? await calendarInviteDeps({}, client);
  const page = deps.pageOperator ?? publishOperatorAlarm;
  const result: PreflightResult = { checked: 0, ok: 0, repaired: 0, alerted: 0, pending: 0 };
  const upcoming = (await listAllCards(client)).filter(card =>
    card.status === 'active' && card.eventTime && card.eventTime.status !== 'released'
    && dueStages(card.eventTime.startIso, now).length > 0);
  for (const card of upcoming) {
    const template = await getTemplate(client, card.templateId);
    // AISHL workshops send their own invite and Zoom; Cards with no registration page or invite are not live events.
    if (template?.type === 'aishl-workshop') continue;
    if (!card.eventTime!.zoomUrl && !(await eventLinkForEventCard(client, card)) && !Object.keys(card.eventTime!.googleEventIds).length) continue;
    for (const stage of dueStages(card.eventTime!.startIso, now)) {
      const existing = await getRow(client, card.id, stage);
      if (existing) continue;
      result.checked++;
      const outcome = await checkCard(client, card, stage, deps, calendar).catch((error): { status: 'alerted'; problems: string[]; repaired: string[] } =>
        ({ status: 'alerted', problems: [`preflight could not run: ${(error as Error)?.message || 'unknown error'}`.slice(0, 300)], repaired: [] }));
      if (outcome === 'pending') { result.pending++; continue; }
      await saveRow(client, { cardId: card.id, stage, ...outcome, checkedAt: now.toISOString() });
      result[outcome.status === 'alerted' ? 'alerted' : outcome.status === 'repaired' ? 'repaired' : 'ok']++;
      if (outcome.status === 'alerted') {
        await page({
          alarmName: 'dataops-v1-event-preflight',
          description: 'An upcoming live event failed its Zoom, calendar invite or stream thumbnail preflight.',
          reason: `${card.title} (${card.eventTime!.startIso}, T-${stage}): ${outcome.problems.join('; ')}`.slice(0, 1000),
          subject: `Event preflight failed (T-${stage}): ${card.title}`.slice(0, 100),
          details: { cardId: card.id, stage },
        }, { now }).catch((error) => console.error('event preflight alert failed', { cardId: card.id, error: (error as Error)?.name }));
      }
    }
  }
  return result;
}

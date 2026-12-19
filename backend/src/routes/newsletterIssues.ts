/**
 * /api/newsletter-issues: the newsletter planner.
 *
 * One row per email. An issue is planned (date, slots, sponsors, links)
 * without a Card; its Card is created when it is due (the daily run, see
 * `newsletter/cardSchedule.ts`) or on request (POST `/:id/card`), filled from
 * the issue in the same transaction as the issue's next version, so an issue
 * has at most one Card. The Card cannot be linked or relinked. Removing it
 * (DELETE `/:id/card`) keeps the issue and moves the Card's links onto it,
 * and is refused while the Card holds work unless confirmed. Cancelling or
 * deleting an issue deletes its Card in the same transaction; when the Card
 * has completed Tasks the caller must confirm with `confirmCardDeletion`.
 */
import { createHash, randomUUID } from 'crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import type { Card, LambdaEvent, LambdaResponse } from '../types';
import {
  buildNewsletterIssue,
  createNewsletterIssue,
  deleteCardlessNewsletterIssue,
  deleteIssueWrite,
  getNewsletterIssue,
  listNewsletterAlertRecords,
  listNewsletterIssues,
  listNewsletterIssuesByCardId,
  newsletterIssueId,
  nextNewsletterIssue,
  putNewsletterAlertRecord,
  replaceIssueWrite,
  resolveNewsletterIssue,
  updateNewsletterAlertRecord,
  updateNewsletterIssue,
  type NewsletterIssue,
  type NewsletterIssueKind,
  type NewsletterIssueLink,
  type NewsletterIssueStats,
  type NewsletterSlot,
  type NewsletterSlotPosition,
  type NewsletterSlotStats,
} from '../db/newsletterIssues';
import { getCard, getCardConsistent } from '../db/cards';
import { listTasksByCardConsistent, updateTask } from '../db/tasks';
import {
  CardDeletionBlockedError,
  CardDeletionConflictError,
  deleteCardCascade,
} from '../db/cardDeletion';
import { resolveInteractiveActor, type VerifiedActor } from '../identity/actor';
import { realDate } from '../sponsorCrm/model';
import { berlinDate } from '../sponsorFinance/core';
import { cardDueDate, createDueIssueCards, loadCardSchedule, needsCard, type CardSchedule } from '../newsletter/cardSchedule';
import { removeIssueCard } from '../newsletter/cardRemoval';
import { summarizeCard, type CardSummary } from '../cards/recordCardLink';
import {
  createSlotDeliverable,
  moveIssueDeliverables,
  resolveSponsorDeal,
  sponsorOptions,
  withdrawDeliverable,
  withdrawSlotDeliverables,
  type SponsorChoice,
} from '../newsletter/slotBooking';
import { rescheduleStatsTasksAfterPostUrls } from '../newsletter/statsDueDates';
import {
  completedTasksLeavingCard,
  createIssueCard,
  issueLabel,
  issueTaskGroups,
  pushIssueToCard,
  rescheduleOpenIssueTasks,
  SLOT_POSITIONS,
  syncIssueSlotTasks,
  reconcileIssueSlotTasks,
} from '../newsletter/issueCard';
import { syncStandaloneMarkdownTask } from '../newsletter/markdownTask';
import {
  buildIssueStatsReports,
  filterSponsorStatsReports,
} from '../newsletter/statsReport';
import {
  MailchimpMetricsError,
  pullIssueMailchimpMetrics,
} from '../newsletter/mailchimpMetrics';
import { GmailMessageRouteError, resolveGmailMessageRoute } from '../sponsorDocs/gmailMessageRoute';
import { applySponsorRoute, SponsorRouteError } from '../newsletter/sponsorRoute';
import { prepareIssueReport, ReportSendError, sendIssueReport } from '../newsletter/reportSend';
import { json, parseJsonObjectEvent } from '../http';
import { handleNewsletterDraftRoutes, handleNewsletterImageUpload, isNewsletterOwner } from './newsletterDraft';
import { sponsorDocPortalBaseUrl } from './sponsorDocs';
import { deleteBlockSet, getBlockSet } from '../newsletter/blocksStore';
import { sendGatesView } from '../newsletter/sendGates';
import { LOCKED_DELIVERY } from '../newsletter/draftApproval';
import { TEST_RECIPIENTS } from '../newsletter/relayTransport';
import { releaseRemovedSponsorBlocks } from '../newsletter/sponsorBlocks';

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

/** Refuse to delete or cancel an issue whose approved email Relay holds for sending. */
async function relayHoldsEmail(client: DynamoDBDocumentClient, issueId: string): Promise<LambdaResponse | null> {
  const delivery = (await getBlockSet(client, issueId))?.delivery;
  if (!delivery || !LOCKED_DELIVERY.has(delivery.state)) return null;
  return json(409, {
    error: `The issue's approved email is ${delivery.state} in Relay (campaign ${delivery.campaignKey}). Cancel the schedule on the issue's email page first.`,
    code: 'newsletter_scheduled_in_relay',
  });
}

/**
 * The issue as the API returns it: the retired Markdown preview's access-code
 * secrets stripped (archived fields such as `markdown` and `finalRender` stay
 * readable), plus the staff page that shows the rendered email.
 */
function publicNewsletterIssueFields<T extends NewsletterIssue>(issue: T, event?: LambdaEvent) {
  const { previewAccessCodeHash: _hash, previewAccessCodeCiphertext: _cipher, ...rest } = issue;
  const base = event ? sponsorDocPortalBaseUrl(event) : 'https://ops.dtcdev.click';
  return { ...rest, previewUrl: `${base}/newsletter-issues/${encodeURIComponent(issue.id)}/preview` };
}
const KINDS = new Set<NewsletterIssueKind>(['weekly', 'standalone']);
export const ISSUE_STATUSES = ['planned', 'drafting', 'review', 'scheduled', 'sent', 'cancelled'];
const STATUSES = new Set(ISSUE_STATUSES);
const UPDATABLE_FIELDS = [
  'publicationDate',
  'publicationTime',
  'utcOffset',
  'issueNumber',
  'status',
  'slots',
  'stats',
  'publicUrl',
  'planningNote',
  'links',
] as const;
const CREATE_FIELDS = new Set<string>([...UPDATABLE_FIELDS, 'kind', 'sourceType', 'sourceKey']);
const CONFIRMATIONS = ['confirmCardDeletion', 'confirmSlotRemoval'];
// `route` is recorded by the email-sponsor send (../newsletter/sponsorRoute.ts); an issue write keeps it as stored
// while the slot stays booked for the same sponsor and company, and drops it otherwise.
const SLOT_FIELDS = new Set(['sponsor', 'organizationId', 'bookedByUserId', 'sheetId', 'documentUrl', 'stats', 'route']);
const ISSUE_STATS_COUNTS = new Set(['sent', 'delivered', 'opens', 'clicks', 'uniqueClicks']);
const ISSUE_STATS_RATES = new Set(['openRate', 'clickRate']);
const ISSUE_STATS_FIELDS = new Set([...ISSUE_STATS_COUNTS, ...ISSUE_STATS_RATES, 'recordedAt']);
const SLOT_STATS_COUNTS = new Set([
  'clicks',
  'uniqueClicks',
  'linkedinImpressions',
  'linkedinClicks',
  'linkedinReactions',
  'xImpressions',
  'xClicks',
  'xReactions',
]);
const SLOT_STATS_RATES = new Set(['clickRate', 'linkedinCtr', 'xCtr']);
const SLOT_STATS_URLS = new Set(['linkedinPostUrl', 'xPostUrl']);
const SLOT_STATS_FIELDS = new Set([...SLOT_STATS_COUNTS, ...SLOT_STATS_RATES, ...SLOT_STATS_URLS, 'recordedAt']);

type Body = Record<string, any>;

const parse = parseJsonObjectEvent<Body>;

const httpsUrl = (value: unknown) => {
  try {
    return typeof value === 'string' && new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

const nonNegativeInt = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const percentageRate = (value: unknown) =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 100;

const isoTimestamp = (value: unknown) =>
  typeof value === 'string' && value.trim().length > 0 && value.length <= 64 && !Number.isNaN(Date.parse(value));

function issueStatsError(stats: unknown): string {
  if (stats === undefined) return '';
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return 'Invalid stats';
  const value = stats as Record<string, unknown>;
  const unknown = Object.keys(value).find((name) => !ISSUE_STATS_FIELDS.has(name));
  if (unknown) return `Unknown stats field: ${unknown}`;
  for (const name of ISSUE_STATS_COUNTS) {
    if (value[name] != null && !nonNegativeInt(value[name])) return `Invalid stats ${name}`;
  }
  for (const name of ISSUE_STATS_RATES) {
    if (value[name] != null && !percentageRate(value[name])) return `Invalid stats ${name}`;
  }
  if (value.recordedAt != null && !isoTimestamp(value.recordedAt)) return 'Invalid stats recordedAt';
  return '';
}

function slotStatsError(position: string, stats: unknown): string {
  if (stats === undefined) return '';
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return `Invalid ${position} slot stats`;
  const value = stats as Record<string, unknown>;
  const unknown = Object.keys(value).find((name) => !SLOT_STATS_FIELDS.has(name));
  if (unknown) return `Unknown ${position} slot stats field: ${unknown}`;
  for (const name of SLOT_STATS_COUNTS) {
    if (value[name] != null && !nonNegativeInt(value[name])) return `Invalid ${position} slot stats ${name}`;
  }
  for (const name of SLOT_STATS_RATES) {
    if (value[name] != null && !percentageRate(value[name])) return `Invalid ${position} slot stats ${name}`;
  }
  for (const name of SLOT_STATS_URLS) {
    if (value[name] != null && !httpsUrl(value[name])) return `Invalid ${position} slot stats ${name}`;
  }
  if (value.recordedAt != null && !isoTimestamp(value.recordedAt)) return `Invalid ${position} slot stats recordedAt`;
  return '';
}

function slotError(position: string, slot: unknown): string {
  if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return `Invalid ${position} slot`;
  const value = slot as Record<string, unknown>;
  const unknown = Object.keys(value).find((name) => !SLOT_FIELDS.has(name));
  if (unknown) return `Unknown ${position} slot field: ${unknown}`;
  if (value.sponsor != null && (typeof value.sponsor !== 'string' || !value.sponsor.trim() || value.sponsor.length > 200)) {
    return `Invalid ${position} slot sponsor`;
  }
  for (const name of ['bookedByUserId', 'organizationId']) {
    if (value[name] != null && !ID.test(String(value[name]))) return `Invalid ${position} slot ${name}`;
  }
  if (value.sheetId != null && (typeof value.sheetId !== 'string' || !value.sheetId || value.sheetId.length > 100)) {
    return `Invalid ${position} slot sheetId`;
  }
  if (value.documentUrl != null && !httpsUrl(value.documentUrl)) return `Invalid ${position} slot documentUrl`;
  if (!value.sponsor && (value.bookedByUserId || value.organizationId)) {
    return `Name the ${position} slot's sponsor before recording who booked it`;
  }
  const statsErr = slotStatsError(position, value.stats);
  if (statsErr) return statsErr;
  return '';
}

/** Validation of a complete issue (create, or existing merged with changes). */
function validate(issue: Body): string {
  if (!KINDS.has(issue.kind)) return 'Invalid kind';
  if (!realDate(issue.publicationDate)) return 'Invalid publicationDate';
  if (issue.publicationTime != null && !/^([01]\d|2[0-3]):[0-5]\d$/.test(issue.publicationTime)) {
    return 'Invalid publicationTime';
  }
  if (issue.publicationTime?.startsWith('02:')) {
    const year = Number(issue.publicationDate.slice(0, 4));
    const lastSunday = (month: number) => {
      const date = new Date(Date.UTC(year, month + 1, 0));
      date.setUTCDate(date.getUTCDate() - date.getUTCDay());
      return date.toISOString().slice(0, 10);
    };
    if (issue.publicationDate === lastSunday(2)) return 'Nonexistent Europe/Berlin local time';
    if (issue.publicationDate === lastSunday(9) && !['+01:00', '+02:00'].includes(issue.utcOffset)) {
      return 'Ambiguous Europe/Berlin local time requires utcOffset';
    }
  }
  if (!STATUSES.has(String(issue.status))) return 'Invalid status';
  if (issue.issueNumber != null) {
    if (issue.kind === 'standalone') return 'A stand-alone issue has no issueNumber';
    if (!Number.isSafeInteger(issue.issueNumber) || issue.issueNumber < 0) return 'Invalid issueNumber';
  }
  if (!issue.slots || typeof issue.slots !== 'object' || Array.isArray(issue.slots)) return 'Invalid slots';
  const positions: readonly string[] = SLOT_POSITIONS[issue.kind as NewsletterIssueKind];
  const extra = Object.keys(issue.slots).find((position) => !positions.includes(position));
  if (extra) return `A ${issue.kind} issue has no ${extra} slot`;
  for (const position of positions) {
    const error = slotError(position, issue.slots[position]);
    if (error) return error;
  }
  const statsErr = issueStatsError(issue.stats);
  if (statsErr) return statsErr;
  if (issue.publicUrl != null && !httpsUrl(issue.publicUrl)) return 'Invalid publicUrl';
  if (issue.links != null) {
    if (!Array.isArray(issue.links) || issue.links.length > 30) return 'Invalid links';
    for (const link of issue.links as NewsletterIssueLink[]) {
      if (!link || typeof link !== 'object' || Object.keys(link).some((name) => name !== 'name' && name !== 'url')) return 'Invalid links';
      if (typeof link.name !== 'string' || !link.name.trim() || link.name.length > 200 || !httpsUrl(link.url)) return 'Invalid links';
    }
  }
  if (issue.planningNote != null && (typeof issue.planningNote !== 'string' || issue.planningNote.length > 1000)) {
    return 'Invalid planningNote';
  }
  for (const name of ['sourceType', 'sourceKey']) {
    if (issue[name] != null && (typeof issue[name] !== 'string' || issue[name].length > 200)) return `Invalid ${name}`;
  }
  return '';
}

function statsWithoutTimestamp(stats: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!stats || typeof stats !== 'object') return {};
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stats)) {
    if (key === 'recordedAt' || value === null || value === undefined || value === '') continue;
    copy[key] = value;
  }
  return copy;
}

function normalizedStatsObject<T extends NewsletterIssueStats | NewsletterSlotStats>(
  stats: unknown,
  previous?: T,
): T | undefined {
  if (stats === null || stats === undefined) return undefined;
  if (typeof stats !== 'object' || Array.isArray(stats)) return stats as T;
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(stats as Record<string, unknown>)) {
    if (value === null || value === undefined || value === '') continue;
    cleaned[key] = typeof value === 'string' ? value.trim() : value;
  }
  const metricKeys = Object.keys(cleaned).filter((key) => key !== 'recordedAt');
  if (metricKeys.length === 0) return undefined;
  if (!cleaned.recordedAt) {
    const prevMetrics = statsWithoutTimestamp(previous as Record<string, unknown> | undefined);
    const nextMetrics = statsWithoutTimestamp(cleaned);
    const unchanged = previous?.recordedAt && JSON.stringify(prevMetrics) === JSON.stringify(nextMetrics);
    cleaned.recordedAt = unchanged ? previous.recordedAt : new Date().toISOString();
  }
  return cleaned as T;
}

/** Every slot of the kind is present (open when empty); strings are trimmed. */
function normalizedSlots(
  kind: NewsletterIssueKind,
  slots: Body | undefined,
  previousSlots?: NewsletterIssue['slots'],
): NewsletterIssue['slots'] {
  const out: NewsletterIssue['slots'] = {};
  for (const position of SLOT_POSITIONS[kind] as readonly NewsletterSlotPosition[]) {
    const rawSlot = slots?.[position];
    if (!rawSlot || typeof rawSlot !== 'object' || Array.isArray(rawSlot)) {
      out[position] = (rawSlot ?? {}) as NewsletterSlot;
      continue;
    }
    const slot = { ...rawSlot } as NewsletterSlot;
    if (typeof slot.sponsor === 'string') slot.sponsor = slot.sponsor.trim();
    // A client never sets a slot's route: a write keeps the recorded one, or leaves it unset.
    // The route belongs to the booking it was recorded for: another sponsor or company drops it.
    const previous = previousSlots?.[position];
    const sameBooking = String(previous?.sponsor || '').trim() === String(slot.sponsor || '')
      && String(previous?.organizationId || '') === String(slot.organizationId || '');
    if (previous?.route && sameBooking) slot.route = previous.route;
    else delete slot.route;
    if ('stats' in slot) {
      const normalized = normalizedStatsObject<NewsletterSlotStats>(slot.stats, previousSlots?.[position]?.stats);
      if (normalized === undefined) delete slot.stats;
      else slot.stats = normalized;
    }
    for (const name of Object.keys(slot) as (keyof NewsletterSlot)[]) {
      if (slot[name] === null || slot[name] === '') delete slot[name];
    }
    out[position] = slot;
  }
  return out;
}

/** The issue's main slot (primary, or a stand-alone's only one) has no sponsor yet. */
const needsSponsor = (issue: NewsletterIssue) => !issue.slots.primary?.sponsor;

const bookedSlots = (issue: NewsletterIssue) => Object.values(issue.slots).filter((slot) => slot?.sponsor);

function alerts(items: NewsletterIssue[], today: string) {
  const boundedDays = (name: string, fallback: number) => {
    const parsed = Number(process.env[name]);
    return Number.isInteger(parsed) && parsed >= 0 && parsed <= 365 ? parsed : fallback;
  };
  const openLeadDays = boundedDays('NEWSLETTER_OPEN_ALERT_LEAD_DAYS', 14);
  const active = items.filter((item) => item.status !== 'cancelled');
  const out: any[] = [];
  for (const item of active) {
    const days = Math.floor(
      (Date.parse(`${item.publicationDate}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86400000,
    );
    if (days >= 0 && days <= openLeadDays && item.status !== 'sent' && needsSponsor(item)) {
      out.push({
        reasonCode: 'near-term-open-slot',
        severity: 'warning',
        issueId: item.id,
        fingerprint: `${item.id}#near-term-open-slot#${item.publicationDate}`,
      });
    }
  }
  const groups = new Map<string, NewsletterIssue[]>();
  for (const item of active) {
    const key = `${item.publicationDate}#${item.kind}#${item.issueNumber ?? ''}`;
    groups.set(key, [...(groups.get(key) || []), item]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    for (const item of group) {
      out.push({
        reasonCode: 'duplicate-active-issue',
        severity: 'error',
        issueId: item.id,
        fingerprint: `${item.id}#duplicate-active-issue#${item.publicationDate}`,
      });
    }
  }
  return out;
}

/** Alerts about each issue's Card: missing, overdue, or drifted from the issue. */
function cardAlerts(items: NewsletterIssue[], cards: Map<string, Card | null>, schedule: CardSchedule, today: string) {
  const out: any[] = [];
  const add = (item: NewsletterIssue, reasonCode: string, severity: string) => out.push({
    reasonCode,
    severity,
    issueId: item.id,
    fingerprint: `${item.id}#${reasonCode}#${item.publicationDate}`,
  });
  for (const item of items.filter((value) => value.status !== 'cancelled')) {
    if (!item.cardId) {
      // The daily run had its chance: a Card due before today is missing.
      const due = cardDueDate(item, schedule);
      if (needsCard(item, today) && due !== null && due < today) add(item, 'card-not-created', 'warning');
      continue;
    }
    const card = cards.get(item.cardId);
    if (!card) {
      add(item, 'card-unavailable', 'error');
      continue;
    }
    if (
      card.anchorDate !== item.publicationDate
      || (item.issueNumber != null && card.issueNumber != null && String(card.issueNumber) !== String(item.issueNumber))
    ) add(item, 'card-date-mismatch', 'warning');
    const cardGroups = new Set(card.selectedOptionalGroups || []);
    if (item.kind === 'weekly' && issueTaskGroups(item).some((group) => !cardGroups.has(group))) {
      add(item, 'card-slot-tasks-mismatch', 'warning');
    }
  }
  return out;
}

async function linkedCards(client: DynamoDBDocumentClient, items: NewsletterIssue[]) {
  const cards = new Map<string, Card | null>();
  for (const id of new Set(items.map((item) => item.cardId).filter(Boolean) as string[])) {
    cards.set(id, await getCard(client, id));
  }
  return cards;
}

const today = () => berlinDate(new Date());

/** When the issue's Card is due, for an issue that still needs one. */
const dueDateOf = (issue: NewsletterIssue, schedule: CardSchedule) =>
  needsCard(issue, today()) ? cardDueDate(issue, schedule) : null;

async function withCardSummaries(
  client: DynamoDBDocumentClient,
  items: NewsletterIssue[],
  cards: Map<string, Card | null>,
  schedule: CardSchedule,
  event?: LambdaEvent,
) {
  const summaries = new Map<string, CardSummary>();
  for (const [id, card] of cards) if (card) summaries.set(id, await summarizeCard(client, card));
  return items.map((item) => ({
    ...publicNewsletterIssueFields(item, event),
    label: issueLabel(item),
    card: item.cardId ? summaries.get(item.cardId) || null : null,
    cardDueDate: dueDateOf(item, schedule),
  }));
}

async function recordAlerts(client: DynamoDBDocumentClient, current: any[]) {
  const existing = await listNewsletterAlertRecords(client);
  const active = new Set(current.map((value) => value.fingerprint));
  const visible: any[] = [];
  for (const alert of current) {
    let record = existing
      .filter((value) => value.fingerprint === alert.fingerprint)
      .sort((a, b) => b.occurrence - a.occurrence)[0];
    if (!record || record.active === false) {
      const occurrence = (record?.occurrence || 0) + 1;
      const id = createHash('sha256').update(`${alert.fingerprint}#${occurrence}`).digest('hex');
      record = await putNewsletterAlertRecord(client, {
        ...alert,
        id,
        occurrence,
        active: true,
        dismissed: false,
        createdAt: new Date().toISOString(),
      });
    }
    if (!record.dismissed) visible.push(record);
  }
  for (const record of existing) {
    if (record.active && !active.has(record.fingerprint)) {
      await updateNewsletterAlertRecord(client, record.id, { active: false, resolvedAt: new Date().toISOString() });
    }
  }
  return visible;
}

async function listRoute(event: LambdaEvent, client: DynamoDBDocumentClient) {
  const query = event.queryStringParameters || {};
  if (query.cardId !== undefined) {
    if (!ID.test(query.cardId)) return json(400, { error: 'Invalid cardId' });
    const linked = await listNewsletterIssuesByCardId(client, query.cardId);
    const schedule = await loadCardSchedule(client);
    return json(200, { items: await withCardSummaries(client, linked, await linkedCards(client, linked), schedule, event) });
  }
  const from = query.from || new Date().toISOString().slice(0, 10);
  const to = query.to || '9999-12-31';
  if (!realDate(from) || !realDate(to) || from > to) return json(400, { error: 'Invalid range' });
  if (query.booked && !['true', 'false'].includes(query.booked)) return json(400, { error: 'Invalid booked filter' });
  if (query.today && !realDate(query.today)) return json(400, { error: 'Invalid today' });
  if (query.status && !STATUSES.has(query.status)) return json(400, { error: 'Invalid status' });
  if (query.kind && !KINDS.has(query.kind as NewsletterIssueKind)) return json(400, { error: 'Invalid kind' });
  let items = await listNewsletterIssues(client, from, to);
  if (query.status) items = items.filter((item) => item.status === query.status);
  if (query.kind) items = items.filter((item) => item.kind === query.kind);
  // Booked: at least one sponsor booked. Unbooked: the main slot still needs one.
  if (query.booked === 'true') items = items.filter((item) => bookedSlots(item).length > 0);
  if (query.booked === 'false') items = items.filter(needsSponsor);
  const cards = await linkedCards(client, items);
  const schedule = await loadCardSchedule(client);
  const day = query.today || today();
  const current = [
    ...alerts(items, day),
    ...cardAlerts(items, cards, schedule, day),
  ];
  return json(200, {
    items: await withCardSummaries(client, items, cards, schedule, event),
    alerts: await recordAlerts(client, current),
  });
}

async function cardHasCompletedTasks(client: DynamoDBDocumentClient, cardId: string) {
  return (await listTasksByCardConsistent(client, cardId)).filter((task) => task.status === 'done').length;
}

/**
 * Delete the issue's Card together with the issue's own write. Refused when
 * the Card has completed Tasks and the caller did not confirm.
 */
async function deleteWithCard(
  client: DynamoDBDocumentClient,
  actor: VerifiedActor,
  existing: NewsletterIssue,
  write: ReturnType<typeof deleteIssueWrite>,
  confirmed: boolean,
): Promise<LambdaResponse | null> {
  const card = await getCardConsistent(client, String(existing.cardId));
  if (!card) return json(409, { error: 'The issue Card is unavailable; reload and retry' });
  const completed = await cardHasCompletedTasks(client, card.id);
  if (completed && !confirmed) {
    return json(409, {
      error: `The issue Card has ${completed} completed Task${completed === 1 ? '' : 's'}; confirm to delete it`,
      code: 'card-has-completed-tasks',
      completedTasks: completed,
    });
  }
  try {
    await deleteCardCascade(client, card.id, card.version, actor.id || 'system', {
      newsletterIssueId: existing.id,
      write,
    });
  } catch (error) {
    if (error instanceof CardDeletionBlockedError) return json(409, { error: error.message, references: error.references });
    if (error instanceof CardDeletionConflictError || (error as Error).name === 'CardVersionConflictError') {
      return json(409, { error: 'Issue or Card changed; reload and retry' });
    }
    throw error;
  }
  return null;
}

async function createRoute(body: Body, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const unknown = Object.keys(body).find((name) => !CREATE_FIELDS.has(name));
  if (unknown) return json(400, { error: `Unknown field: ${unknown}` });
  const kind = body.kind as NewsletterIssueKind;
  if (KINDS.has(kind) && body.slots && typeof body.slots === 'object') {
    const extra = Object.keys(body.slots).find((position) => !(SLOT_POSITIONS[kind] as readonly string[]).includes(position));
    if (extra) return json(400, { error: `A ${kind} issue has no ${extra} slot` });
  }
  const sourceKey = typeof body.sourceKey === 'string' && body.sourceKey ? body.sourceKey : '';
  const id = sourceKey ? newsletterIssueId(sourceKey) : randomUUID();
  const existing = sourceKey ? await getNewsletterIssue(client, id) : null;
  const candidate: Body = {
    ...body,
    slots: KINDS.has(kind) ? normalizedSlots(kind, body.slots, existing?.slots) : body.slots,
    status: body.status || 'planned',
  };
  if ('stats' in candidate) {
    const normalized = normalizedStatsObject<NewsletterIssueStats>(candidate.stats, existing?.stats);
    if (normalized === undefined) delete candidate.stats;
    else candidate.stats = normalized;
  }
  const error = validate(candidate);
  if (error) return json(400, { error });
  if (existing) {
    const same = Object.keys(candidate).every(
      (name) => JSON.stringify((existing as Body)[name]) === JSON.stringify(candidate[name]),
    );
    return same ? json(200, existing) : json(409, { error: 'Source key already used' });
  }
  const issue = buildNewsletterIssue({ ...candidate, sourceType: body.sourceType || 'portal' } as any, id);
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  try {
    await createNewsletterIssue(client, issue);
  } catch (failure) {
    if ((failure as Error).name === 'ConditionalCheckFailedException') return json(409, { error: 'Issue already exists' });
    throw failure;
  }
  return json(201, await issueView(client, await withDueCard(client, resolved.actor, issue)));
}

/**
 * Create the issue's Card when it is already due, e.g. an issue added or
 * moved within the lead time; the daily run would otherwise wait a day.
 */
async function withDueCard(client: DynamoDBDocumentClient, actor: VerifiedActor, issue: NewsletterIssue) {
  if (!needsCard(issue, today())) return issue;
  const due = cardDueDate(issue, await loadCardSchedule(client));
  if (due === null || due > today()) return issue;
  try {
    const created = await createIssueCard(client, actor, issue);
    return created.ok ? created.issue : issue;
  } catch (failure) {
    console.error('Newsletter issue card creation failed:', failure);
    return issue;
  }
}

/** Refs of the Template Tasks that collect newsletter performance in DataOps. */
const COLLECT_MAILCHIMP_REF = 'collect-mailchimp-stats';
const COLLECT_X_REF = 'collect-x-stats';
const COLLECT_LINKEDIN_REF = 'collect-linkedin-stats';

/** The primary slot's stats, where the sponsored social posts live. */
const primaryStats = (issue: NewsletterIssue) => issue.slots.primary?.stats;

/**
 * Whether the DataOps metrics for one collect task are present: Mailchimp
 * opens, the X post's impressions, or the LinkedIn post's impressions.
 */
function collectMetricsPresent(ref: string, issue: NewsletterIssue): boolean {
  if (ref === COLLECT_MAILCHIMP_REF) return issue.stats?.opens != null;
  if (ref === COLLECT_X_REF) return primaryStats(issue)?.xImpressions != null;
  if (ref === COLLECT_LINKEDIN_REF) return primaryStats(issue)?.linkedinImpressions != null;
  return false;
}

/** The external-status proof recorded when a collect task auto-closes. */
function collectSummary(ref: string, issue: NewsletterIssue): string {
  const stats = issue.stats;
  const slot = primaryStats(issue);
  if (ref === COLLECT_X_REF) {
    return `X stats recorded in DataOps: ${slot?.xImpressions} impressions`
      + `${slot?.xReactions != null ? `, ${slot.xReactions} reactions` : ''}`;
  }
  if (ref === COLLECT_LINKEDIN_REF) {
    return `LinkedIn stats recorded in DataOps: ${slot?.linkedinImpressions} impressions`
      + `${slot?.linkedinReactions != null ? `, ${slot.linkedinReactions} reactions` : ''}`;
  }
  return `Mailchimp stats recorded in DataOps: ${stats?.opens} opens`
    + `${stats?.openRate != null ? ` (${stats.openRate}% open rate)` : ''}`
    + `${slot?.clicks != null ? `, ${slot.clicks} link clicks${slot.uniqueClicks != null ? ` (${slot.uniqueClicks} unique)` : ''}` : ''}`;
}

/**
 * Close the issue Card's open metrics tasks whose DataOps metrics are now
 * present. The recorded stats are the proof: each task's external-status
 * proof is set to the recorded summary. Never fails the issue write.
 */
async function maybeCloseMetricsTask(
  client: DynamoDBDocumentClient,
  next: NewsletterIssue,
  actorId: string,
): Promise<'closed' | 'open' | 'none'> {
  if (!next.cardId) return 'none';
  try {
    const tasks = await listTasksByCardConsistent(client, next.cardId);
    const open = tasks.filter(
      (task) => (
        task.templateTaskRef === COLLECT_MAILCHIMP_REF
        || task.templateTaskRef === COLLECT_X_REF
        || task.templateTaskRef === COLLECT_LINKEDIN_REF
      ) && (task.status === 'todo' || task.status === 'waiting'),
    );
    if (!open.length) return 'none';
    const now = new Date().toISOString();
    let closed = 0;
    for (const task of open) {
      const ref = String(task.templateTaskRef);
      if (!collectMetricsPresent(ref, next)) continue;
      await updateTask(client, task.id, {
        expectedVersion: task.version,
        currentTask: task,
        actorId,
        triggerKind: 'newsletter-metrics',
        patch: {
          status: 'done',
          externalStatus: collectSummary(ref, next),
          completedBy: actorId,
          completedAt: now,
        },
      });
      closed += 1;
    }
    return closed > 0 ? 'closed' : 'open';
  } catch (failure) {
    console.error('Newsletter metrics auto-close failed:', failure);
    return 'open';
  }
}

async function updateRoute(id: string, body: Body, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const existing = await resolveNewsletterIssue(client, id);
  if (!existing) return json(404, { error: 'Not found' });
  if (body.version !== existing.version) return json(409, { error: 'Issue changed; reload and retry' });
  const allowed = new Set<string>([...UPDATABLE_FIELDS, 'version', ...CONFIRMATIONS]);
  if (body.kind !== undefined && body.kind !== existing.kind) {
    return json(400, { error: 'An issue cannot change kind; cancel it and add the other kind' });
  }
  const unknown = Object.keys(body).find((name) => !allowed.has(name) && name !== 'kind');
  if (unknown) return json(400, { error: `Unknown field: ${unknown}` });
  const changes: Body = {};
  for (const name of UPDATABLE_FIELDS) if (Object.hasOwn(body, name)) changes[name] = body[name];
  if (changes.slots !== undefined) {
    if (!changes.slots || typeof changes.slots !== 'object' || Array.isArray(changes.slots)) {
      return json(400, { error: 'Invalid slots' });
    }
    const extra = Object.keys(changes.slots).find((position) => !(SLOT_POSITIONS[existing.kind] as readonly string[]).includes(position));
    if (extra) return json(400, { error: `A ${existing.kind} issue has no ${extra} slot` });
    // A slot omitted from the change keeps its current state.
    changes.slots = normalizedSlots(existing.kind, { ...existing.slots, ...changes.slots }, existing.slots);
  }
  if ('stats' in changes) {
    changes.stats = normalizedStatsObject<NewsletterIssueStats>(changes.stats, existing.stats);
  }
  const merged = { ...existing, ...changes };
  const error = validate(merged);
  if (error) return json(400, { error });
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const actor = resolved.actor;

  const cancelling = existing.status !== 'cancelled' && merged.status === 'cancelled';
  const reinstating = existing.status === 'cancelled' && merged.status !== 'cancelled';
  if (cancelling) {
    const held = await relayHoldsEmail(client, existing.id);
    if (held) return held;
    const next = nextNewsletterIssue(existing, { ...changes, cardId: undefined });
    const failure = existing.cardId
      ? await deleteWithCard(client, actor, existing, replaceIssueWrite(existing, next), body.confirmCardDeletion === true)
      : null;
    if (failure) return failure;
    if (!existing.cardId) await updateNewsletterIssue(client, existing, changes);
    return json(200, await issueView(client, next));
  }

  const draft = nextNewsletterIssue(existing, changes);
  const leaving = await completedTasksLeavingCard(client, existing, draft);
  if (leaving.length && body.confirmSlotRemoval !== true) {
    return json(409, {
      error: `Releasing the slot keeps ${leaving.length} completed Task${leaving.length === 1 ? '' : 's'} and skips its open ones; confirm to continue`,
      code: 'slot-has-completed-tasks',
      completedTasks: leaving.map((task) => ({ id: task.id, description: task.description })),
    });
  }
  let next: NewsletterIssue;
  try {
    next = await updateNewsletterIssue(client, existing, changes);
  } catch {
    return json(409, { error: 'Conflicting update' });
  }
  await releaseRemovedSponsorBlocks(client, existing, next, { id: actor.id, name: actor.user?.name || actor.user?.email || null });
  let cardSync = 'unchanged';
  let metricsTask = 'none';
  let markdownTask = 'none';
  let statsReschedule: Awaited<ReturnType<typeof rescheduleStatsTasksAfterPostUrls>> = null;
  try {
    const slotTasks = await syncIssueSlotTasks(client, existing, next, actor.id || 'system');
    await pushIssueToCard(client, next);
    if (next.publicationDate !== existing.publicationDate) {
      await rescheduleOpenIssueTasks(client, next);
      await moveIssueDeliverables(client, next, actor.id || 'system');
    }
    cardSync = slotTasks === 'synced' ? 'synced' : 'pushed';
    metricsTask = await maybeCloseMetricsTask(client, next, actor.id || 'system');
    statsReschedule = await rescheduleStatsTasksAfterPostUrls(client, existing, next, actor.id || 'system');
    markdownTask = await syncStandaloneMarkdownTask(client, next, actor.id || 'system');
  } catch (failure) {
    console.error('Newsletter issue card sync failed:', failure);
    cardSync = 'failed';
  }
  return json(200, await issueView(client, await withDueCard(client, actor, next), { cardSync, metricsTask, markdownTask, statsReschedule }));
}

async function deleteRoute(id: string, body: Body, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const existing = await resolveNewsletterIssue(client, id);
  if (!existing) return json(404, { error: 'Not found' });
  if (body.version !== existing.version) return json(409, { error: 'Issue changed; reload and retry' });
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const held = await relayHoldsEmail(client, existing.id);
  if (held) return held;
  if (existing.cardId) {
    const failure = await deleteWithCard(
      client,
      resolved.actor,
      existing,
      deleteIssueWrite(existing),
      body.confirmCardDeletion === true,
    );
    if (failure) return failure;
    await deleteBlockSet(client, existing.id);
    return { statusCode: 204, headers: {}, body: '' };
  }
  try {
    await deleteCardlessNewsletterIssue(client, existing);
  } catch {
    return json(409, { error: 'Conflicting delete' });
  }
  await deleteBlockSet(client, existing.id);
  return { statusCode: 204, headers: {}, body: '' };
}

/** The issue as the routes return it: label, Card summary and Card due date attached. */
async function issueView(client: DynamoDBDocumentClient, issue: NewsletterIssue, extra: Body = {}, event?: LambdaEvent) {
  const card = issue.cardId ? await getCard(client, issue.cardId) : null;
  return {
    ...publicNewsletterIssueFields(issue, event),
    label: issueLabel(issue),
    card: card ? await summarizeCard(client, card) : null,
    cardDueDate: dueDateOf(issue, await loadCardSchedule(client)),
    ...extra,
  };
}

/**
 * POST creates the issue's Card now, whenever it is due; repeating it
 * returns the Card the issue already has. DELETE removes the Card and keeps
 * the issue (`dryRun` shows what would move and what keeps it).
 */
async function cardRoute(id: string, method: string, body: Body, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const existing = await resolveNewsletterIssue(client, id);
  if (!existing) return json(404, { error: 'Not found' });
  if (method === 'POST' && existing.cardId) return json(200, await issueView(client, existing, {}, event));
  if (body.version !== existing.version) return json(409, { error: 'Issue changed; reload and retry' });
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  if (method === 'POST') {
    if (['cancelled', 'sent'].includes(existing.status)) {
      return json(409, { error: `A ${existing.status} issue gets no Card` });
    }
    try {
      const created = await createIssueCard(client, resolved.actor, existing);
      if (!created.ok) return created.response;
      return json(201, await issueView(client, created.issue, {}, event));
    } catch (failure) {
      if ((failure as Error).name === 'TransactionCanceledException') return json(409, { error: 'Issue changed; reload and retry' });
      throw failure;
    }
  }
  const removed = await removeIssueCard(client, existing, resolved.actor.id || 'system', {
    confirm: body.confirmCardDeletion === true,
    dryRun: body.dryRun === true,
  });
  if (!removed.ok) {
    return json(removed.status, {
      error: removed.error,
      ...(removed.code ? { code: removed.code } : {}),
      ...(removed.plan ? { keep: removed.plan.keep, moves: removed.plan.moves } : {}),
    });
  }
  const { next, ...plan } = removed.plan;
  return json(200, {
    ...plan,
    removed: removed.removed,
    issue: removed.removed ? await issueView(client, next, {}, event) : await issueView(client, existing, {}, event),
  });
}

/**
 * POST re-applies the issue's bookings to its Card's Tasks without a booking
 * change: an own-course slot's invoice and sponsor-email Tasks are skipped
 * (and come back when the slot is booked for a sponsor). Idempotent.
 */
async function syncTasksRoute(id: string, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const existing = await resolveNewsletterIssue(client, id);
  if (!existing) return json(404, { error: 'Not found' });
  if (!existing.cardId) return json(409, { error: 'The issue has no Card yet', code: 'issue-has-no-card' });
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const cardSync = await reconcileIssueSlotTasks(client, existing, resolved.actor.id || 'system');
  const card = await getCardConsistent(client, existing.cardId);
  return json(200, {
    ...(await issueView(client, existing, { cardSync }, event)),
    excludedTemplateTasks: card?.excludedTemplateTasks || null,
  });
}

/**
 * Apply a slot change made by booking, changing or releasing a sponsor:
 * refuse when releasing would leave completed slot Tasks unless confirmed,
 * write the issue, then bring the Card's slot Tasks and title along.
 */
async function writeSlotChange(
  client: DynamoDBDocumentClient,
  existing: NewsletterIssue,
  slots: NewsletterIssue['slots'],
  actorId: string,
  confirmed: boolean,
): Promise<{ ok: true; issue: NewsletterIssue; cardSync: string } | { ok: false; response: LambdaResponse }> {
  const draft = nextNewsletterIssue(existing, { slots });
  const leaving = await completedTasksLeavingCard(client, existing, draft);
  if (leaving.length && !confirmed) {
    return {
      ok: false,
      response: json(409, {
        error: `Releasing the slot keeps ${leaving.length} completed Task${leaving.length === 1 ? '' : 's'} and skips its open ones; confirm to continue`,
        code: 'slot-has-completed-tasks',
        completedTasks: leaving.map((task) => ({ id: task.id, description: task.description })),
      }),
    };
  }
  let issue: NewsletterIssue;
  try {
    issue = await updateNewsletterIssue(client, existing, { slots });
  } catch {
    return { ok: false, response: json(409, { error: 'Issue changed; reload and retry' }) };
  }
  await releaseRemovedSponsorBlocks(client, existing, issue, { id: actorId, name: null });
  let cardSync = 'unchanged';
  try {
    const synced = await syncIssueSlotTasks(client, existing, issue, actorId);
    await pushIssueToCard(client, issue);
    cardSync = synced === 'synced' ? 'synced' : issue.cardId ? 'pushed' : 'unchanged';
  } catch (failure) {
    console.error('Newsletter issue card sync failed:', failure);
    cardSync = 'failed';
  }
  return { ok: true, issue, cardSync };
}

/**
 * PUT books the slot for a sponsor from the Sponsors tab (`dealId`, or
 * `organizationId` to open a new deal) and withdraws the slot's previous
 * booking, so changing the sponsor is one step. DELETE releases the slot.
 */
async function slotRoute(
  id: string,
  position: string,
  method: string,
  body: Body,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
) {
  const existing = await resolveNewsletterIssue(client, id);
  if (!existing) return json(404, { error: 'Not found' });
  if (!(SLOT_POSITIONS[existing.kind] as readonly string[]).includes(position)) {
    return json(400, { error: `A ${existing.kind} issue has no ${position} slot` });
  }
  if (body.version !== existing.version) return json(409, { error: 'Issue changed; reload and retry' });
  if (['sent', 'cancelled'].includes(existing.status)) {
    return json(409, { error: `A ${existing.status} issue's slots cannot change` });
  }
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const actorId = resolved.actor.id || 'system';
  const slotPosition = position as NewsletterSlotPosition;
  const current = existing.slots[slotPosition] || {};

  if (method === 'DELETE') {
    const slots = { ...existing.slots, [slotPosition]: current.sheetId ? { sheetId: current.sheetId } : {} };
    const written = await writeSlotChange(client, existing, slots, actorId, body.confirmSlotRemoval === true);
    if (!written.ok) return written.response;
    const withdrawn = await withdrawSlotDeliverables(client, written.issue, slotPosition, actorId);
    return json(200, await issueView(client, written.issue, { cardSync: written.cardSync, withdrawnDeliverables: withdrawn }, event));
  }

  const choice: SponsorChoice | null = typeof body.dealId === 'string' && ID.test(body.dealId)
    ? { dealId: body.dealId }
    : typeof body.organizationId === 'string' && ID.test(body.organizationId)
      ? { organizationId: body.organizationId }
      : null;
  if (!choice) return json(400, { error: 'Choose a sponsor: dealId or organizationId' });
  const sponsor = await resolveSponsorDeal(client, choice, actorId, `${issueLabel(existing)} ${position} slot`);
  if ('error' in sponsor) return json(422, { error: sponsor.error });
  const deliverable = await createSlotDeliverable(client, existing, slotPosition, sponsor.deal, actorId);
  const slot = {
    ...(current.sheetId ? { sheetId: current.sheetId } : {}),
    // The placement document and stats belong to the sponsor they were recorded for.
    ...(current.documentUrl && current.sponsor === sponsor.name ? { documentUrl: current.documentUrl } : {}),
    ...(current.stats && current.sponsor === sponsor.name ? { stats: current.stats } : {}),
    sponsor: sponsor.name,
    organizationId: String(sponsor.deal.organizationId),
    bookedByUserId: actorId,
  };
  const written = await writeSlotChange(client, existing, { ...existing.slots, [slotPosition]: slot }, actorId, true);
  if (!written.ok) {
    await withdrawDeliverable(client, deliverable, actorId);
    return written.response;
  }
  const withdrawn = await withdrawSlotDeliverables(client, written.issue, slotPosition, actorId, deliverable.id);
  return json(200, await issueView(client, written.issue, {
    cardSync: written.cardSync,
    deliverableId: deliverable.id,
    dealId: sponsor.deal.id,
    withdrawnDeliverables: withdrawn,
  }, event));
}

async function sponsorReportRoute(event: LambdaEvent, client: DynamoDBDocumentClient) {
  const query = event.queryStringParameters || {};
  const sponsor = typeof query.sponsor === 'string' ? query.sponsor.trim() : '';
  const organizationId = typeof query.organizationId === 'string' ? query.organizationId.trim() : '';
  if (!sponsor && !organizationId) return json(400, { error: 'Provide a sponsor or organizationId query parameter' });
  const from = query.from || '0000-01-01';
  const to = query.to || '9999-12-31';
  if ((query.from && !realDate(from)) || (query.to && !realDate(to)) || from > to) {
    return json(400, { error: 'Invalid range' });
  }
  const slot = typeof query.slot === 'string' && query.slot ? (query.slot as NewsletterSlotPosition) : undefined;
  if (slot && !['primary', 'secondary'].includes(slot)) return json(400, { error: 'Invalid slot' });
  const contactName = typeof query.contactName === 'string' ? query.contactName : undefined;
  const items = await listNewsletterIssues(client, from, to);
  const matches = filterSponsorStatsReports(items, { sponsor, organizationId, slot, contactName });
  const issuesById = new Map(items.map(item => [item.id, item]));
  const reports = [];
  for (const match of matches) {
    try {
      reports.push(match.sponsor
        ? (await prepareIssueReport(client, issuesById.get(match.issueId)!, match.slot, contactName)).report
        : match);
    } catch (error) {
      if (error instanceof ReportSendError) return json(error.statusCode, { error: error.message, code: error.code });
      throw error;
    }
  }
  return json(200, {
    sponsor: sponsor || null,
    organizationId: organizationId || null,
    items: reports,
  });
}

async function issueReportRoute(id: string, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const item = await resolveNewsletterIssue(client, id);
  if (!item) return json(404, { error: 'Not found' });
  const query = event.queryStringParameters || {};
  const validPositions = SLOT_POSITIONS[item.kind] as readonly NewsletterSlotPosition[];
  const slot = typeof query.slot === 'string' && query.slot ? (query.slot as NewsletterSlotPosition) : undefined;
  if (slot !== undefined && !validPositions.includes(slot)) {
    return json(400, { error: `A ${item.kind} issue has no ${slot} slot` });
  }
  const contactName = typeof query.contactName === 'string' ? query.contactName : undefined;
  let reports;
  try {
    reports = await Promise.all(buildIssueStatsReports(item, { slot, contactName }).map(async report =>
      report.sponsor ? (await prepareIssueReport(client, item, report.slot, contactName)).report : report));
  } catch (error) {
    if (error instanceof ReportSendError) return json(error.statusCode, { error: error.message, code: error.code });
    throw error;
  }
  return json(200, {
    issueId: item.id,
    label: issueLabel(item),
    publicationDate: item.publicationDate,
    issueStats: item.stats || null,
    report: reports[0] || null,
    reports,
  });
}

async function issueReportSendRoute(id: string, body: Body, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const item = await resolveNewsletterIssue(client, id);
  if (!item) return json(404, { error: 'Not found' });
  const slot = body.slot;
  if (slot !== 'primary' && slot !== 'secondary') return json(400, { error: 'slot is required: primary or secondary' });
  if (!(SLOT_POSITIONS[item.kind] as readonly string[]).includes(slot)) return json(400, { error: `A ${item.kind} issue has no ${slot} slot` });
  try {
    const sent = await sendIssueReport(client, item, {
      slot,
      contactName: typeof body.contactName === 'string' ? body.contactName : '',
      actorId: resolved.actor.id,
    });
    return json(200, sent);
  } catch (error) {
    if (error instanceof ReportSendError) return json(error.statusCode, { error: error.message, code: error.code, ...error.detail });
    throw error;
  }
}

/** Adopt an `email-sponsor` message Orin already sent as the booking's route. */
async function slotSponsorRouteRoute(id: string, position: string, body: Body, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const item = await resolveNewsletterIssue(client, id);
  if (!item) return json(404, { error: 'Not found' });
  if (position !== 'primary' && position !== 'secondary') return json(400, { error: 'The slot is primary or secondary' });
  if (!item.cardId) return json(422, { error: `${item.id} has no Card` });
  const messageId = typeof body.messageId === 'string' ? body.messageId.trim() : '';
  if (!/^[A-Za-z0-9]{6,64}$/.test(messageId)) return json(400, { error: 'messageId is required: the Gmail message id of the email-sponsor send' });
  try {
    const route = await resolveGmailMessageRoute(messageId);
    const taskIds = await applySponsorRoute(client, item.cardId, position, route);
    return json(200, { issueId: item.id, slot: position, route, taskIds });
  } catch (error) {
    if (error instanceof GmailMessageRouteError || error instanceof SponsorRouteError) return json(422, { error: error.message, code: 'sponsor_route_not_set' });
    throw error;
  }
}

async function mailchimpMetricsRoute(id: string, body: Body, event: LambdaEvent, client: DynamoDBDocumentClient) {
  const existing = await resolveNewsletterIssue(client, id);
  if (!existing) return json(404, { error: 'Not found' });
  const dryRun = body.dryRun === true;
  const resolved = await resolveInteractiveActor(client, event, dryRun ? 'work-read' : 'work-write');
  if (!resolved.ok) return resolved.response;

  const campaignId = typeof body.campaignId === 'string' && body.campaignId.trim()
    ? body.campaignId.trim()
    : undefined;
  const slotUrls: Partial<Record<NewsletterSlotPosition, string>> = {};
  if (body.slotUrls && typeof body.slotUrls === 'object' && !Array.isArray(body.slotUrls)) {
    for (const position of ['primary', 'secondary'] as const) {
      const raw = (body.slotUrls as Record<string, unknown>)[position];
      if (typeof raw === 'string' && raw.trim()) slotUrls[position] = raw.trim();
    }
  }

  let pulled: Awaited<ReturnType<typeof pullIssueMailchimpMetrics>>;
  try {
    pulled = await pullIssueMailchimpMetrics(client, existing, { campaignId, slotUrls });
  } catch (err) {
    if (err instanceof MailchimpMetricsError) {
      return json(err.statusCode, { error: err.message, code: err.code });
    }
    throw err;
  }

  if (dryRun) {
    const previewIssue: NewsletterIssue = {
      ...existing,
      stats: pulled.stats,
      slots: pulled.slots,
    };
    return json(
      200,
      await issueView(
        client,
        previewIssue,
        {
          mailchimp: {
            campaign: pulled.campaign,
            matchedSlotUrls: pulled.matchedSlotUrls,
            dryRun: true,
          },
        },
        event,
      ),
    );
  }

  let next: NewsletterIssue;
  try {
    next = await updateNewsletterIssue(client, existing, {
      stats: pulled.stats,
      slots: pulled.slots,
    });
  } catch {
    return json(409, { error: 'Conflicting update' });
  }

  let cardSync = 'unchanged';
  let metricsTask = 'none';
  try {
    await pushIssueToCard(client, next);
    cardSync = next.cardId ? 'pushed' : 'unchanged';
    metricsTask = await maybeCloseMetricsTask(client, next, resolved.actor.id || 'system');
  } catch (failure) {
    console.error('Newsletter issue card sync failed:', failure);
    cardSync = 'failed';
  }

  return json(
    200,
    await issueView(
      client,
      next,
      {
        cardSync,
        metricsTask,
        mailchimp: {
          campaign: pulled.campaign,
          matchedSlotUrls: pulled.matchedSlotUrls,
          dryRun: false,
        },
      },
      event,
    ),
  );
}

async function sendGatesRoute(event: LambdaEvent, client: DynamoDBDocumentClient) {
  const query = event.queryStringParameters || {};
  const day = typeof query.today === 'string' && query.today ? query.today : today();
  if (!realDate(day)) return json(400, { error: 'Invalid today' });
  const issues = await listNewsletterIssues(client, addDaysForGates(day, -30), addDaysForGates(day, 14));
  const sets = new Map();
  for (const item of issues) {
    try {
      sets.set(item.id, await getBlockSet(client, item.id));
    } catch {
      sets.set(item.id, null);
    }
  }
  const view = sendGatesView(issues, sets, day);
  return json(200, view);
}

const addDaysForGates = (day: string, days: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

export async function handleNewsletterIssueRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
) {
  // The send-gate status the daily DataOps task check reads: every near-term
  // issue plus the burning list (same-day or overdue sends) first.
  if (path === '/api/newsletter-issues/send-gates') {
    if (method !== 'GET') return json(405, { error: 'Method not allowed' });
    return sendGatesRoute(event, client);
  }
  // Read-only authorization preflight: no issue lookup, writes or Relay calls.
  if (path === '/api/newsletter-issues/permissions') {
    if (method !== 'GET') return json(405, { error: 'Method not allowed' });
    const resolved = await resolveInteractiveActor(client, event, 'work-read');
    if (!resolved.ok) return resolved.response;
    const allowed = isNewsletterOwner(resolved.actor, event);
    return json(200, {
      identity: resolved.actor.user?.email || null,
      permissions: { approve: allowed, testSend: allowed, testReceipt: allowed, schedule: allowed, cancel: allowed, refreshDelivery: allowed },
      testRecipients: [...TEST_RECIPIENTS],
    });
  }
  const dismiss = path.match(/^\/api\/newsletter-issues\/alerts\/([^/]+)\/dismiss$/);
  if (dismiss) {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    try {
      await updateNewsletterAlertRecord(client, dismiss[1], { dismissed: true, dismissedAt: new Date().toISOString() });
      return json(200, { dismissed: true });
    } catch {
      return json(404, { error: 'Alert not found' });
    }
  }
  if (path === '/api/newsletter-issues/create-due-cards') {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    const body = parse(event) || {};
    const resolved = await resolveInteractiveActor(client, event, 'work-write');
    if (!resolved.ok) return resolved.response;
    return json(200, await createDueIssueCards(client, today(), { dryRun: body.dryRun === true }));
  }
  if (path === '/api/newsletter-issues/report') {
    if (method !== 'GET') return json(405, { error: 'Method not allowed' });
    return sponsorReportRoute(event, client);
  }
  const issueReport = path.match(/^\/api\/newsletter-issues\/([^/]+)\/report$/);
  if (issueReport) {
    if (method !== 'GET') return json(405, { error: 'Method not allowed' });
    return issueReportRoute(decodeURIComponent(issueReport[1]), event, client);
  }
  const issueReportSend = path.match(/^\/api\/newsletter-issues\/([^/]+)\/report\/send$/);
  if (issueReportSend) {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    return issueReportSendRoute(decodeURIComponent(issueReportSend[1]), parse(event) || {}, event, client);
  }
  const mailchimpMetrics = path.match(/^\/api\/newsletter-issues\/([^/]+)\/mailchimp-metrics$/);
  if (mailchimpMetrics) {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    const body = parse(event) || {};
    return mailchimpMetricsRoute(decodeURIComponent(mailchimpMetrics[1]), body, event, client);
  }
  const draftRoute = path.match(/^\/api\/newsletter-issues\/([^/]+)\/draft(\/.*)?$/);
  if (draftRoute) {
    return handleNewsletterDraftRoutes(decodeURIComponent(draftRoute[1]), draftRoute[2] || '', method, event, client);
  }
  const imageRoute = path.match(/^\/api\/newsletter-issues\/([^/]+)\/images\/?$/);
  if (imageRoute) {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    return handleNewsletterImageUpload(decodeURIComponent(imageRoute[1]), event, client);
  }
  const syncTasks = path.match(/^\/api\/newsletter-issues\/([^/]+)\/sync-tasks$/);
  if (syncTasks) {
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    return syncTasksRoute(decodeURIComponent(syncTasks[1]), event, client);
  }
  const card = path.match(/^\/api\/newsletter-issues\/([^/]+)\/card$/);
  if (card) {
    if (method !== 'POST' && method !== 'DELETE') return json(405, { error: 'Method not allowed' });
    const body = parse(event);
    if (!body) return json(400, { error: 'Invalid JSON' });
    return cardRoute(decodeURIComponent(card[1]), method, body, event, client);
  }
  if (path === '/api/newsletter-issues/sponsor-options') {
    if (method !== 'GET') return json(405, { error: 'Method not allowed' });
    return json(200, { items: await sponsorOptions(client) });
  }
  const slotRoute_ = path.match(/^\/api\/newsletter-issues\/([^/]+)\/slots\/([^/]+)\/route$/);
  if (slotRoute_) {
    if (method !== 'PUT') return json(405, { error: 'Method not allowed' });
    return slotSponsorRouteRoute(decodeURIComponent(slotRoute_[1]), slotRoute_[2], parse(event) || {}, event, client);
  }
  const slot = path.match(/^\/api\/newsletter-issues\/([^/]+)\/slots\/([^/]+)$/);
  if (slot) {
    if (method !== 'PUT' && method !== 'DELETE') return json(405, { error: 'Method not allowed' });
    const body = parse(event);
    if (!body) return json(400, { error: 'Invalid JSON' });
    return slotRoute(decodeURIComponent(slot[1]), slot[2], method, body, event, client);
  }
  const match = path.match(/^\/api\/newsletter-issues(?:\/([^/]+))?$/);
  if (!match) return json(404, { error: 'Not found' });
  const id = match[1] ? decodeURIComponent(match[1]) : undefined;
  if (method === 'GET' && !id) return listRoute(event, client);
  if (method === 'GET' && id) {
    const item = await resolveNewsletterIssue(client, id);
    if (!item) return json(404, { error: 'Not found' });
    return json(200, await issueView(client, item, {}, event));
  }
  const body = parse(event);
  if (!body) return json(400, { error: 'Invalid JSON' });
  if (method === 'POST' && !id) return createRoute(body, event, client);
  if (method === 'PUT' && id) return updateRoute(id, body, event, client);
  if (method === 'DELETE' && id) return deleteRoute(id, body, event, client);
  return json(405, { error: 'Method not allowed' });
}

/**
 * The Promotion plan view: every info-occasion in a window with its promo
 * units and coverage gaps. Occasions are derived, not registered: event Cards
 * and podcast live streams come from the calendar projection, the promoted
 * Templates the projection does not show come from their Cards, and
 * standalone occasions come from their own records. See
 * docs/promotion-plan.md.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { projectCalendarEntities } from '../calendar/entities';
import { getCard, listAllCards } from '../db/cards';
import { getPodcastEpisode, listPodcastEpisodes } from '../db/podcastEpisodes';
import { listTemplates } from '../db/templates';
import { templateTypeFamily } from '../templates/typeFamily';
import type { Card } from '../types';
import {
  PROMO_CHANNELS,
  PROMOTABLE_EXTRA_CARD_TYPES,
  NON_OCCASION_KINDS,
  PLAN_LEAD_DAYS,
  UNASSIGNED_TYPEFULLY_OCCASION,
  UNIT_STATUSES,
  addDays,
  berlinToday,
  coverageGaps,
  dayDiff,
  occasionSubject,
  playbookCoverage,
  playbookIdFor,
  unitOccasions,
  type CoverageGap,
  type PlaybookCoverage,
  type PromoOccasion,
  type PromoUnit,
  type UnitStatus,
} from './model';
import { loadProvenanceCatalog, queueHold } from './autoDispatch';
import { getOccasion, loadPromotion, type PromotionRecords } from './store';

export const DEFAULT_PAST_DAYS = 14;
export const DEFAULT_FUTURE_DAYS = 90;

/**
 * A unit as the plan shows it: the stored record and, on an approved unit
 * the scheduling queue leaves out, `queueHold`, the reason. It is read each
 * time and never stored, so the plan cannot drift from the queue.
 */
export type PlanUnit = PromoUnit & { queueHold?: string };

export interface OccasionView {
  key: string;
  subject: { type: 'card' | 'podcast-episode' | 'standalone'; id: string };
  kind: string;
  kindLabel: string;
  title: string;
  date: string | null;
  daysToGo: number | null;
  startsAt?: string;
  timeStatus?: 'proposed' | 'confirmed';
  href: string | null;
  cardId: string | null;
  promotion: NonNullable<PromoOccasion['promotion']>;
  notNeededReason?: string;
  record: PromoOccasion | null;
  units: PlanUnit[];
  counts: Record<UnitStatus, number>;
  gaps: CoverageGap[];
  /** The playbook the occasion follows: explicit, or the default for its kind. */
  playbook: { id: string; name: string } | null;
  /** How far its posts cover the playbook; null without a playbook, a date, or promotion. */
  coverage: PlaybookCoverage | null;
}

export interface PlanView {
  window: { from: string; to: string; today: string; leadDays: number };
  channels: typeof PROMO_CHANNELS;
  occasions: OccasionView[];
  gaps: Array<CoverageGap & { occasionKey: string; title: string; date: string | null }>;
  totals: Record<UnitStatus, number> & { units: number; occasions: number; gaps: number };
}

interface Located {
  kind: string;
  kindLabel: string;
  title: string;
  date: string | null;
  startsAt?: string;
  timeStatus?: 'proposed' | 'confirmed';
  href: string | null;
  cardId: string | null;
  cancelled?: boolean;
}

const cardHref = (id: string) => `/cards?cardId=${encodeURIComponent(id)}`;

/** Every known dated occasion keyed by occasion key, plus a resolver for any Card. */
async function locateOccasions(client: DynamoDBDocumentClient, from: string, to: string) {
  const [entries, cards, templates, episodes] = await Promise.all([
    projectCalendarEntities(client, from, to),
    listAllCards(client),
    listTemplates(client),
    listPodcastEpisodes(client),
  ]);
  const templateById = new Map(templates.map((template) => [template.id, template]));
  const cardById = new Map(cards.map((card) => [card.id, card]));
  const episodeCard = new Map(episodes.filter((episode) => episode.cardId).map((episode) => [episode.id, episode.cardId!]));
  const located = new Map<string, Located>();

  for (const entry of entries) {
    if (NON_OCCASION_KINDS.has(entry.kind) || entry.displayDuplicateOf) continue;
    if (entry.status === 'parked') continue;
    // An occasion with a Card is always keyed by the Card, even when the
    // calendar shows it through its podcast episode.
    const cardId = entry.entity.type === 'card' ? entry.entity.id : episodeCard.get(entry.entity.id) || null;
    const key = cardId ? `card:${cardId}` : `podcast-episode:${entry.entity.id}`;
    if (located.has(key)) continue;
    located.set(key, {
      kind: entry.kind,
      kindLabel: entry.kindLabel,
      title: entry.title,
      date: entry.date,
      ...(entry.startsAt ? { startsAt: entry.startsAt } : {}),
      ...(entry.timeStatus ? { timeStatus: entry.timeStatus } : {}),
      href: cardId ? cardHref(cardId) : entry.href,
      cardId,
      cancelled: entry.status === 'archived' && entry.date >= berlinToday(),
    });
  }

  const extraTypes = new Set<string>(PROMOTABLE_EXTRA_CARD_TYPES);
  for (const card of cards) {
    const template = templateById.get(card.templateId);
    if (!template || !extraTypes.has(String(template.type)) || !card.anchorDate || card.status === 'parked') continue;
    const date = String(card.anchorDate).slice(0, 10);
    if (date < from || date > to || located.has(`card:${card.id}`)) continue;
    located.set(`card:${card.id}`, fromCard(card, String(template.type), template.name));
  }

  function resolveCard(id: string): Located | null {
    const card = cardById.get(id);
    if (!card) return null;
    const template = templateById.get(card.templateId);
    return fromCard(card, String(template?.type || 'card'), template?.name || 'Card');
  }
  return { located, resolveCard };
}

function fromCard(card: Card, type: string, typeName: string): Located {
  return {
    kind: templateTypeFamily(type),
    kindLabel: typeName,
    title: card.title || typeName,
    date: card.anchorDate ? String(card.anchorDate).slice(0, 10) : null,
    ...(card.eventTime?.startIso && card.eventTime.status !== 'released' ? { startsAt: card.eventTime.startIso } : {}),
    href: cardHref(card.id),
    cardId: card.id,
  };
}

const zeroCounts = () => Object.fromEntries(UNIT_STATUSES.map((status) => [status, 0])) as Record<UnitStatus, number>;

const byPlan = (a: PromoUnit, b: PromoUnit) =>
  a.plannedDate.localeCompare(b.plannedDate) || String(a.plannedTime || '').localeCompare(String(b.plannedTime || '')) ||
  a.channel.localeCompare(b.channel) || a.id.localeCompare(b.id);

export async function buildPlan(
  client: DynamoDBDocumentClient,
  options: { from?: string; to?: string; today?: string; records?: PromotionRecords } = {},
): Promise<PlanView> {
  const today = options.today || berlinToday();
  const from = options.from || addDays(today, -DEFAULT_PAST_DAYS);
  const to = options.to || addDays(today, DEFAULT_FUTURE_DAYS);
  const [records, { located, resolveCard }] = await Promise.all([
    options.records ? Promise.resolve(options.records) : loadPromotion(client),
    locateOccasions(client, from, to),
  ]);
  const recordByKey = new Map(records.occasions.map((record) => [record.key, record]));
  const playbookById = new Map(records.playbooks.map((playbook) => [playbook.id, playbook]));
  const catalog = await loadProvenanceCatalog(client, records);
  const now = new Date().toISOString();
  const unitsByKey = new Map<string, PlanUnit[]>();
  for (const stored of records.units) {
    const hold = stored.status === 'approved' && !stored.blockedBy ? queueHold(stored, now, catalog) : null;
    const unit: PlanUnit = hold ? { ...stored, queueHold: hold } : stored;
    for (const key of unitOccasions(unit)) {
      const list = unitsByKey.get(key) || [];
      list.push(unit);
      unitsByKey.set(key, list);
    }
  }

  const keys = new Set<string>(located.keys());
  for (const record of records.occasions) keys.add(record.key);
  for (const key of unitsByKey.keys()) keys.add(key);

  const inWindow = (date: string | null | undefined) => Boolean(date && date >= from && date <= to);
  const occasions: OccasionView[] = [];
  for (const key of keys) {
    const subject = occasionSubject(key);
    const record = recordByKey.get(key) || null;
    const units = (unitsByKey.get(key) || []).slice().sort(byPlan);
    let where: Located | null = located.get(key) || null;
    if (!where && subject.type === 'card') where = resolveCard(subject.id);
    if (!where && subject.type === 'standalone' && record) {
      where = {
        kind: record.kind || 'launch',
        kindLabel: (record.kind || 'launch').replace(/-/g, ' ').replace(/^./, (c) => c.toUpperCase()),
        title: record.title || key,
        date: record.date || null,
        href: record.cardId ? cardHref(record.cardId) : null,
        cardId: record.cardId || null,
      };
    }
    if (!where) {
      where = { kind: subject.type, kindLabel: 'Missing', title: `${key} (no longer exists)`, date: null, href: null, cardId: null };
    }
    const isUnassigned = key === UNASSIGNED_TYPEFULLY_OCCASION;
    const visible = located.has(key) || (isUnassigned && units.length > 0) || (!isUnassigned && (inWindow(where.date) || units.some((unit) => inWindow(unit.plannedDate))));
    if (!visible || (where.cancelled && units.length === 0)) continue;
    const defaultReason = where.cancelled
      ? 'The Card is archived before its date'
      : isUnassigned
        ? 'Imported Typefully posts awaiting occasion assignment'
        : (where.kind === 'podcast-recording' || where.kind === 'podcast') && units.every((unit) => unit.status === 'rejected')
          ? 'Podcast promotion is outside the default plan'
          : undefined;
    const promotion = where.cancelled || isUnassigned ? 'not-needed' : record?.promotion || (defaultReason ? 'not-needed' : 'required');
    const notNeededReason = where.cancelled || isUnassigned ? defaultReason : record?.notNeededReason || defaultReason;
    const counts = zeroCounts();
    for (const unit of units) counts[unit.status] += 1;
    const playbookId = where.kindLabel === 'Missing' || isUnassigned ? null : playbookIdFor(where.kind, record?.playbookId);
    const playbook = playbookId ? playbookById.get(playbookId) || null : null;
    occasions.push({
      key,
      subject,
      kind: where.kind,
      kindLabel: where.kindLabel,
      title: where.title,
      date: where.date,
      daysToGo: where.date ? dayDiff(today, where.date) : null,
      ...(where.startsAt ? { startsAt: where.startsAt } : {}),
      ...(where.timeStatus ? { timeStatus: where.timeStatus } : {}),
      href: where.href,
      cardId: where.cardId,
      promotion,
      ...(promotion === 'not-needed' && notNeededReason ? { notNeededReason } : {}),
      record,
      units,
      counts,
      gaps: isUnassigned ? [] : coverageGaps({ date: where.date, promotion, leadDays: where.kind === 'newsletter' ? 0 : PLAN_LEAD_DAYS }, units, today),
      playbook: playbook ? { id: playbook.id, name: playbook.name } : null,
      coverage: !isUnassigned && playbook && where.date && promotion === 'required' ? playbookCoverage(playbook, where.date, units, today) : null,
    });
  }
  occasions.sort((a, b) => String(a.date || '9999').localeCompare(String(b.date || '9999')) || a.title.localeCompare(b.title));

  const visibleUnits = new Map(occasions.flatMap((occasion) => occasion.units.map((unit) => [unit.id, unit] as const)));
  const totals = { ...zeroCounts(), units: visibleUnits.size, occasions: occasions.length, gaps: 0 };
  for (const unit of visibleUnits.values()) totals[unit.status] += 1;
  const gaps: PlanView['gaps'] = [];
  for (const occasion of occasions) {
    for (const gap of occasion.gaps) gaps.push({ ...gap, occasionKey: occasion.key, title: occasion.title, date: occasion.date });
  }
  gaps.sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'danger' ? -1 : 1) || String(a.date).localeCompare(String(b.date)));
  totals.gaps = gaps.length;
  return { window: { from, to, today, leadDays: PLAN_LEAD_DAYS }, channels: PROMO_CHANNELS, occasions, gaps, totals };
}

/**
 * The name of an occasion's campaign for the feedback log: the Card title,
 * the podcast episode title (or its guests), or a standalone record's title;
 * the key itself when the occasion is gone.
 */
export async function campaignName(client: DynamoDBDocumentClient, key: string): Promise<string> {
  const subject = occasionSubject(key);
  if (subject.type === 'card') return (await getCard(client, subject.id))?.title || key;
  if (subject.type === 'podcast-episode') {
    const episode = await getPodcastEpisode(client, subject.id);
    return episode?.title || episode?.guests?.map((guest) => guest.name).join(', ') || key;
  }
  return (await getOccasion(client, key))?.title || key;
}

/** The date an occasion is anchored to, or null when it does not exist; used by playbooks, copies and creates. */
export async function occasionDate(
  client: DynamoDBDocumentClient,
  key: string,
  records: PromotionRecords,
): Promise<{ exists: boolean; date: string | null }> {
  const subject = occasionSubject(key);
  if (subject.type === 'standalone') {
    const record = records.occasions.find((item) => item.key === key);
    return { exists: Boolean(record), date: record?.date || null };
  }
  if (subject.type === 'card') {
    const card = (await listAllCards(client)).find((item) => item.id === subject.id);
    return { exists: Boolean(card), date: card?.anchorDate ? String(card.anchorDate).slice(0, 10) : null };
  }
  const episode = (await listPodcastEpisodes(client)).find((item) => item.id === subject.id);
  return { exists: Boolean(episode), date: episode?.recordingDate ? String(episode.recordingDate).slice(0, 10) : null };
}

/** How far back the archive and ahead the current campaigns reach. */
export const CAMPAIGN_PAST_DAYS = 730;
export const CAMPAIGN_FUTURE_DAYS = 365;
export const CAMPAIGN_PAGE_SIZE = 20;
export const CAMPAIGN_MAX_PAGE_SIZE = 100;

export interface CampaignView extends OccasionView {
  /** Non-rejected posts, drafts waiting for an owner, and posts waiting on a blocker. */
  summary: { posts: number; toReview: number; blocked: number };
}

export interface CampaignPage {
  campaigns: CampaignView[];
  total: number;
  page: number;
  pageSize: number;
  counts: { current: number; archive: number };
}

function campaignOf(occasion: OccasionView): CampaignView {
  const live = occasion.units.filter((unit) => unit.status !== 'rejected');
  return {
    ...occasion,
    summary: {
      posts: live.length,
      toReview: live.filter((unit) => unit.status === 'draft' && !unit.blockedBy).length,
      blocked: live.filter((unit) => unit.blockedBy && unit.status !== 'published').length,
    },
  };
}

/** A dated occasion that is promoted or has posts: a campaign. */
const isCampaign = (occasion: OccasionView) =>
  Boolean(occasion.date) && (occasion.promotion === 'required' || occasion.units.length > 0);

/**
 * Campaigns, one page at a time. Current campaigns (dated today or later) are
 * ordered by how soon the next missing playbook post is due, then by date;
 * the archive (dated before today) newest first.
 */
export async function buildCampaigns(
  client: DynamoDBDocumentClient,
  options: { scope: 'current' | 'archive'; page: number; pageSize: number; today?: string },
): Promise<CampaignPage> {
  const today = options.today || berlinToday();
  const plan = await buildPlan(client, {
    from: addDays(today, -CAMPAIGN_PAST_DAYS),
    to: addDays(today, CAMPAIGN_FUTURE_DAYS),
    today,
  });
  const campaigns = plan.occasions.filter(isCampaign);
  const current = campaigns
    .filter((occasion) => occasion.date! >= today)
    .sort((a, b) =>
      (a.coverage?.dueInDays ?? Infinity) - (b.coverage?.dueInDays ?? Infinity) ||
      a.date!.localeCompare(b.date!) || a.title.localeCompare(b.title));
  const archive = campaigns
    .filter((occasion) => occasion.date! < today)
    .sort((a, b) => b.date!.localeCompare(a.date!) || a.title.localeCompare(b.title));
  const list = options.scope === 'current' ? current : archive;
  const start = (options.page - 1) * options.pageSize;
  return {
    campaigns: list.slice(start, start + options.pageSize).map(campaignOf),
    total: list.length,
    page: options.page,
    pageSize: options.pageSize,
    counts: { current: current.length, archive: archive.length },
  };
}

/** One campaign by occasion key, whatever its date; null when it does not exist. */
export async function buildCampaign(client: DynamoDBDocumentClient, key: string, today = berlinToday()): Promise<CampaignView | null> {
  const records = await loadPromotion(client);
  const { exists, date } = await occasionDate(client, key, records);
  if (!exists || !date) return null;
  const plan = await buildPlan(client, { from: date, to: date, today, records });
  const occasion = plan.occasions.find((item) => item.key === key);
  return occasion ? campaignOf(occasion) : null;
}

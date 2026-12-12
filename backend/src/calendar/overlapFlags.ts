import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { isSoftEvent } from './ownerAvailability';
import { formatBerlinDate } from './ownerCalendarOverlay';

/**
 * Suspicious calendar overlaps flagged when a date or hold is proposed or
 * confirmed (Hub intake dataops-calendar-overlap).
 *
 * Hard conflicts: No, Vacation, full-day blocks, conferences, flights/travel,
 * untitled events, real meetings and weekends. DTC buffer blocks are soft and
 * never flagged. The flags are advisory: Orin picks another slot from them,
 * and still checks Alexey's personal calendar in addition.
 */

export type OverlapFlagSource = 'owner-calendar' | 'dataops-hold' | 'dataops-card' | 'weekend';

export interface OverlapFlag {
  source: OverlapFlagSource;
  /** Stable machine-readable kind, e.g. `owner-no`, `dataops-hold`, `weekend`. */
  kind: string;
  /** Human-readable line for Orin, e.g. `Owner calendar: No (12:30–13:30 No)`. */
  label: string;
  /** Id of the overlapping DataOps hold/card when the source names one. */
  refId?: string;
}

export interface OwnerOverlapCandidate {
  summary?: string | null;
  isAllDay?: boolean;
  transparency?: string;
  startIso?: string;
  endIso?: string;
  startDate?: string;
  endDate?: string;
  startsAt?: string;
  endsAt?: string;
  label?: string;
}

const HARD_PATTERNS: Array<{ kind: string; test: RegExp }> = [
  { kind: 'owner-no', test: /^no$/i },
  { kind: 'owner-vacation', test: /vacation|holiday|ooo|out of office|day off/i },
  { kind: 'owner-conference', test: /conference|summit|conf\b/i },
  { kind: 'owner-travel', test: /flight|travel|trip|airport|train to|helsinki/i },
];

function stripLeadingTime(label: string): string {
  return label.replace(/^\d{1,2}:\d{2}\s*[–—-]\s*\d{1,2}:\d{2}\s+/, '').trim();
}

/**
 * Classify one owner-calendar event for a proposed interval. Returns null
 * when the event is soft (DTC buffer blocks, bare lunch) or transparent
 * non-blocking time — never a hard conflict. Otherwise returns the hard
 * conflict kind.
 */
export function classifyOwnerOverlap(event: OwnerOverlapCandidate): string | null {
  const summary = (event.summary ?? event.label ?? '').trim();
  const text = stripLeadingTime(summary);
  if (isSoftEvent({ summary: text })) return null;
  if (event.transparency === 'transparent' && !event.isAllDay && !/^no$/i.test(text)) return null;
  if (!text || /\(no title\)/i.test(text)) return 'owner-untitled';
  for (const { kind, test } of HARD_PATTERNS) if (test.test(text)) return kind;
  if (event.isAllDay) return 'owner-all-day';
  return 'owner-meeting';
}

export function isWeekendDate(date: string): boolean {
  const dow = new Date(`${date}T12:00:00Z`).getUTCDay();
  return dow === 0 || dow === 6;
}

function eventOverlapsInterval(
  candidate: { startIso?: string; endIso?: string; startDate?: string; endDate?: string; startsAt?: string; endsAt?: string },
  start: number,
  end: number,
  from: string,
  to: string,
): boolean {
  const startsAt = candidate.startsAt || candidate.startIso;
  const endsAt = candidate.endsAt || candidate.endIso;
  if (startsAt && endsAt) {
    const s = Date.parse(startsAt), e = Date.parse(endsAt);
    if (Number.isFinite(s) && Number.isFinite(e)) return s < end && e > start;
  }
  const startDate = candidate.startDate || (startsAt ? formatBerlinDate(startsAt) : undefined);
  const endDate = candidate.endDate || (endsAt ? formatBerlinDate(endsAt) : undefined);
  if (startDate && endDate) return startDate <= to && endDate >= from;
  return false;
}

export interface OverlapScanInput {
  startIso: string;
  endIso: string;
  ownerEvents?: OwnerOverlapCandidate[];
  holds?: Array<{ id: string; cardId?: string; status: string; startIso: string; endIso: string; title?: string }>;
  cards?: Array<{ id: string; status?: string; eventTime?: { startIso: string; endIso: string } | null; title?: string }>;
  excludeHoldId?: string;
  excludeCardId?: string;
}

/** Pure overlap scan over already-loaded owner events and DataOps records. */
export function findOverlapFlags(input: OverlapScanInput): OverlapFlag[] {
  const flags: OverlapFlag[] = [];
  const start = Date.parse(input.startIso);
  const end = Date.parse(input.endIso);
  if (!Number.isFinite(start) || !Number.isFinite(end) || !(start < end)) return flags;
  const from = formatBerlinDate(input.startIso);
  const to = formatBerlinDate(input.endIso);
  // A hold overlapping its own linked Card is the same event, not suspicious.
  const excludeCardId = input.excludeCardId
    || (input.excludeHoldId ? input.holds?.find((hold) => hold.id === input.excludeHoldId)?.cardId : undefined);

  if (isWeekendDate(from) || (to !== from && isWeekendDate(to))) {
    flags.push({ source: 'weekend', kind: 'weekend', label: `Weekend: ${from}${to !== from ? `–${to}` : ''} falls on a weekend; never schedule anything on weekends` });
  }

  for (const event of input.ownerEvents || []) {
    if (!eventOverlapsInterval(event, start, end, from, to)) continue;
    const kind = classifyOwnerOverlap(event);
    if (!kind) continue;
    const text = stripLeadingTime((event.summary ?? event.label ?? '').trim()) || '(No title)';
    flags.push({ source: 'owner-calendar', kind, label: `Owner calendar: ${text}` });
  }

  for (const hold of input.holds || []) {
    if (hold.id === input.excludeHoldId) continue;
    if (input.excludeCardId && hold.cardId === input.excludeCardId) continue;
    if (hold.status !== 'tentative' && hold.status !== 'confirmed') continue;
    const s = Date.parse(hold.startIso), e = Date.parse(hold.endIso);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    if (!(s < end && e > start)) continue;
    flags.push({
      source: 'dataops-hold', kind: 'dataops-hold',
      label: `DataOps hold overlaps: ${hold.title || hold.id} (${hold.status})`, refId: hold.id,
    });
  }

  for (const card of input.cards || []) {
    if (card.id === excludeCardId) continue;
    if (card.status === 'archived') continue;
    if (!card.eventTime) continue;
    const s = Date.parse(card.eventTime.startIso), e = Date.parse(card.eventTime.endIso);
    if (!Number.isFinite(s) || !Number.isFinite(e)) continue;
    if (!(s < end && e > start)) continue;
    flags.push({
      source: 'dataops-card', kind: 'dataops-card',
      label: `DataOps event overlaps: ${card.title || card.id}`, refId: card.id,
    });
  }

  return flags;
}

export interface CollectOverlapFlagsInput {
  startIso: string;
  endIso: string;
  excludeHoldId?: string;
  excludeCardId?: string;
}

export interface CollectedOverlapFlags {
  flags: OverlapFlag[];
  /** Present when the owner calendar could not be read; Orin checks it manually. */
  ownerUnavailable?: string;
}

/**
 * Load the owner overlay plus other DataOps holds/cards for an interval and
 * flag suspicious overlaps. Never throws: an unreadable source yields no
 * flags from that source (plus `ownerUnavailable` for the owner calendar),
 * so flagging never blocks a propose/confirm that already handles its own
 * hard Refusal via assertOwnerAvailable.
 */
export async function collectOverlapFlags(
  client: DynamoDBDocumentClient | undefined,
  input: CollectOverlapFlagsInput,
): Promise<CollectedOverlapFlags> {
  const from = formatBerlinDate(input.startIso);
  const to = formatBerlinDate(input.endIso);
  let ownerEvents: OwnerOverlapCandidate[] = [];
  let ownerUnavailable: string | undefined;
  try {
    const { ownerCalendarOverlay } = await import('./ownerCalendarOverlay');
    const projection = await ownerCalendarOverlay({ client, includeAll: true }).project(from, to);
    if (projection.connection.state !== 'connected') {
      ownerUnavailable = projection.connection.reason || 'Owner calendar unavailable';
    } else {
      ownerEvents = projection.items.map((item) => ({
        summary: item.label,
        isAllDay: item.slot === 'all-day',
        startsAt: item.startsAt,
        endsAt: item.endsAt,
        startDate: item.startDate,
        endDate: item.endDate,
        label: item.label,
      }));
    }
  } catch (error) {
    ownerUnavailable = error instanceof Error ? error.message : 'Owner calendar unavailable';
  }

  let holds: OverlapScanInput['holds'] = [];
  let cards: OverlapScanInput['cards'] = [];
  try {
    if (client) {
      const [{ listCalendarHolds }, { listAllCards }, { isHoldActive }] = await Promise.all([
        import('../db/calendarHolds'),
        import('../db/cards'),
        import('./holds'),
      ]);
      const [foundHolds, foundCards] = await Promise.all([
        listCalendarHolds(client, { from, to, activeOnly: true }),
        listAllCards(client),
      ]);
      holds = foundHolds.filter(isHoldActive).map((hold) => ({
        id: hold.id, cardId: hold.cardId, status: hold.status,
        startIso: hold.startIso, endIso: hold.endIso, title: hold.title,
      }));
      cards = foundCards.map((card) => ({
        id: card.id, status: card.status,
        eventTime: card.eventTime && card.eventTime.status !== 'released'
          ? { startIso: card.eventTime.startIso, endIso: card.eventTime.endIso }
          : null,
        title: card.title,
      }));
    }
  } catch {
    // DataOps-side records stay unchecked rather than failing the booking.
  }

  // The hold being confirmed/moved overlaps its own linked Card by design.
  let excludeCardId = input.excludeCardId;
  if (!excludeCardId && input.excludeHoldId) {
    const linked = (holds || []).find((hold) => hold.id === input.excludeHoldId);
    if (linked?.cardId) excludeCardId = linked.cardId;
  }

  const flags = findOverlapFlags({
    startIso: input.startIso, endIso: input.endIso,
    ownerEvents, holds, cards,
    excludeHoldId: input.excludeHoldId, excludeCardId,
  });
  return { flags, ...(ownerUnavailable ? { ownerUnavailable } : {}) };
}

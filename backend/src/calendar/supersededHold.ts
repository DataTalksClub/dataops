import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCardConsistent } from '../db/cards';
import type { Card } from '../types';
import { PUBLIC_DTC_EVENTS_CALENDAR } from './dapierBroker';
import type { CalendarHold } from './holds';

/**
 * Superseded-hold guard (Hub intake 87c4a0c6): a confirmed calendar hold that
 * its Card has moved past must never be re-synced to Google. Re-syncing it
 * re-sends the guest invitation for a stale slot (Harish, 17 Dec 2026: the
 * stale confirmed hold was moved and confirmed again, and Google re-sent the
 * invite for the wrong date).
 *
 * A hold is superseded when its Card already owns a different live
 * invitation: a Card `eventTime` whose eventKey is not this hold, or (when
 * the Card has no `eventTime`) live Card invite links that are not this
 * hold's Google copies. The hold that IS the Card's invitation (eventKey
 * match) is never superseded.
 */

export interface SupersededHoldVerdict {
  superseded: boolean;
  reason?: string;
}

type HoldRef = Pick<CalendarHold, 'id' | 'cardId' | 'googleEventIds'>;
type CardRef = Pick<Card, 'id' | 'eventTime' | 'calendarInvites'> | null | undefined;

export function checkHoldSuperseded(hold: HoldRef, card: CardRef): SupersededHoldVerdict {
  if (!hold.cardId) return { superseded: false };
  if (!card || card.id !== hold.cardId) return { superseded: false };
  const eventKey = card.eventTime?.eventKey;
  if (eventKey === hold.id) return { superseded: false };
  // A `card:<id>` eventTime is the Card's own listing entries, never a guest
  // invitation, so it does not supersede a hold on its own.
  if (eventKey && eventKey !== `card:${card.id}`) {
    return {
      superseded: true,
      reason: `Card '${card.id}' owns a different invitation ('${eventKey}'); hold '${hold.id}' is superseded and must not be re-synced to Google.`,
    };
  }
  const holdIds = hold.googleEventIds || {};
  const live = (card.calendarInvites || []).filter(
    (invite) => !invite.staleAt && invite.calendar !== PUBLIC_DTC_EVENTS_CALENDAR,
  );
  const foreign = live.filter((invite) => holdIds[invite.calendar] !== invite.eventId);
  if (foreign.length > 0) {
    const first = foreign[0];
    return {
      superseded: true,
      reason: `Card '${card.id}' links a live invite ${first.eventId} on ${first.calendar} that is not hold '${hold.id}'; the hold is superseded and must not be re-synced to Google.`,
    };
  }
  return { superseded: false };
}

export class SupersededHoldError extends Error {
  readonly code = 'hold_superseded';
  constructor(message: string) {
    super(message);
  }
}

/** Fail closed before any Google write when the Card has moved past this hold. */
export async function assertHoldNotSuperseded(
  client: DynamoDBDocumentClient,
  hold: HoldRef,
): Promise<void> {
  if (!hold.cardId) return;
  const card = await getCardConsistent(client, hold.cardId);
  const verdict = checkHoldSuperseded(hold, card);
  if (verdict.superseded) throw new SupersededHoldError(verdict.reason || `Hold '${hold.id}' is superseded.`);
}

export interface SupersededHoldReport {
  holdId: string;
  cardId: string;
  status: string;
  holdDate?: string;
  cardEventKey?: string;
  reason: string;
}

/** Read-only scan: every active hold whose Card already owns a different live invite. */
export function findSupersededHolds(
  holds: Array<HoldRef & { status: string; date?: string }>,
  cardsById: Map<string, CardRef>,
): SupersededHoldReport[] {
  const out: SupersededHoldReport[] = [];
  for (const hold of holds) {
    if (hold.status !== 'tentative' && hold.status !== 'confirmed') continue;
    if (!hold.cardId) continue;
    const verdict = checkHoldSuperseded(hold, cardsById.get(hold.cardId));
    if (verdict.superseded) {
      out.push({
        holdId: hold.id,
        cardId: hold.cardId,
        status: hold.status,
        ...(hold.date ? { holdDate: hold.date } : {}),
        ...(cardsById.get(hold.cardId)?.eventTime?.eventKey
          ? { cardEventKey: cardsById.get(hold.cardId)!.eventTime!.eventKey }
          : {}),
        reason: verdict.reason || 'superseded',
      });
    }
  }
  return out.sort((a, b) => a.holdId.localeCompare(b.holdId));
}

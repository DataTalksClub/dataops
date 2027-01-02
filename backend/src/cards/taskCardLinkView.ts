/**
 * Read-side view of Task to Card links (`db/taskCardLinks.ts`): the linked
 * Card's summary on each Task, and the Tasks that link a Card.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { resolveHoldGoogleCalendars } from '../calendar/dapierBroker';
import { getCardsById } from '../db/cards';
import { liveBackReferences } from '../db/taskCardLinks';
import type { Card, Task } from '../types';
import { getTemplateIdByType } from './createCard';
import { summarizeCardFields, type CardSummary } from './recordCardLink';

export interface LinkedCardInviteStatus {
  calendar: string;
  /** `live`: a linked invite Google still has; `stale`: Google reported it gone; `missing`: none linked. */
  state: 'live' | 'stale' | 'missing';
  eventId?: string;
}

export type LinkedCardSummary = Pick<CardSummary, 'id' | 'title' | 'stage' | 'status' | 'anchorDate'> & {
  url: string;
  /** No date set yet: the event Card is "date TBD" until `cards time`. */
  dateTbd: boolean;
  eventStartIso?: string;
  /** One row per required calendar (DTC events, Alexey personal). */
  invites: LinkedCardInviteStatus[];
};

/** Invite status of a Card on each calendar its invite tasks require. */
export function cardInviteStatus(card: Pick<Card, 'calendarInvites'>): LinkedCardInviteStatus[] {
  return resolveHoldGoogleCalendars().map((calendar) => {
    const linked = (card.calendarInvites || []).filter((invite) => invite.calendar === calendar);
    const live = linked.find((invite) => !invite.staleAt);
    if (live) return { calendar, state: 'live', eventId: live.eventId };
    return linked.length ? { calendar, state: 'stale', eventId: linked[0].eventId } : { calendar, state: 'missing' };
  });
}

export interface CardBackReferenceView {
  taskId: string;
  taskDescription: string;
  taskStatus: Task['status'];
  cardId: string;
  cardTitle: string;
  url: string;
}

/** The portal address of a Card. */
export function cardPath(cardId: string): string {
  return `/cards?cardId=${encodeURIComponent(cardId)}`;
}

function linkedCardSummary(card: Card, templateIdByType: Map<string, string>): LinkedCardSummary {
  const { id, title, stage, status, anchorDate } = summarizeCardFields(card, templateIdByType);
  return {
    id, title, stage, status, anchorDate, url: cardPath(id),
    dateTbd: !card.anchorDate,
    ...(card.eventTime?.sync === 'synced' ? { eventStartIso: card.eventTime.startIso } : {}),
    invites: cardInviteStatus(card),
  };
}

/** Each Task with the summary of the Card it links (`linkedCard`), when it links one that exists. */
export async function attachLinkedCards<T extends Task>(
  client: DynamoDBDocumentClient,
  tasks: T[],
): Promise<Array<T & { linkedCard?: LinkedCardSummary }>> {
  const ids = [...new Set(tasks.map(({ linkedCardId }) => linkedCardId).filter((id): id is string => Boolean(id)))];
  if (ids.length === 0) return tasks;
  const [cards, templateIdByType] = await Promise.all([
    getCardsById(client, ids),
    getTemplateIdByType(client),
  ]);
  const summaries = new Map<string, LinkedCardSummary>();
  for (const card of cards) summaries.set(card.id, linkedCardSummary(card, templateIdByType));
  return tasks.map((task) => {
    const linkedCard = task.linkedCardId ? summaries.get(task.linkedCardId) : null;
    return linkedCard ? { ...task, linkedCard } : task;
  });
}

/** The Tasks on other Cards that link this Card, confirmed against each Task. */
export async function cardBackReferences(
  client: DynamoDBDocumentClient,
  card: Card,
): Promise<CardBackReferenceView[]> {
  const live = await liveBackReferences(client, card.id, card.linkedFrom);
  if (live.length === 0) return [];
  const uniqueCardIds = [...new Set(live.map(({ cardId }) => cardId))];
  const [cards, templateIdByType] = await Promise.all([
    getCardsById(client, uniqueCardIds),
    getTemplateIdByType(client),
  ]);
  const byId = new Map(cards.map((card) => [card.id, card]));
  const views: CardBackReferenceView[] = [];
  for (const { task, cardId } of live) {
    const source = byId.get(cardId);
    if (!source) continue;
    views.push({
      taskId: task.id,
      taskDescription: task.description,
      taskStatus: task.status,
      cardId,
      cardTitle: summarizeCardFields(source, templateIdByType).title,
      url: `${cardPath(cardId)}&taskId=${encodeURIComponent(task.id)}`,
    });
  }
  return views;
}

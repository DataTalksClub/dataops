import { type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCardConsistent, cardKey } from '../db/cards';
import { getCardDocument, planCardDocument } from '../db/cardDocuments';
import { putAtVersion, putNew, type TransactionItem } from '../db/plannedWrite';
import { getCrmRecord, type CrmRecord } from '../db/sponsorCrm';
import { TABLE_CARDS, TABLE_TASKS } from '../db/tableNames';
import { createTemplate, getTemplate, planTemplateCardCreation } from '../db/templates';
import { getTaskConsistent } from '../db/tasks';
import { berlinToday, todayIn } from '../relativeDates';
import { digest } from '../sponsorFinance/core';
import { resolveDealOwnerId } from '../sponsorFinance/finomPaidTask';
import { NEWSLETTER_CHANNELS, realDate } from './model';

const ACTOR = 'system:sponsor-deliverable';
const TEMPLATE_ID = 'sponsor-post-draft';
const POST_TYPES = /^(x post|linkedin post|(?:x |linkedin )?quote[ -]post|(?:x |linkedin )?video)$/i;
const taskKey = (id: string) => ({ PK: `TASK#${id}`, SK: `TASK#${id}` });

export const deliverableTaskId = (id: string) => `sponsor-deliverable-${digest(id).slice(0, 32)}`;
export const deliverableCardId = (id: string) => `sponsor-post-${digest(id).slice(0, 32)}`;
export const draftDocumentId = (deliverableId: string, cardId: string) => `post-draft-${digest({ deliverableId, cardId }).slice(0, 32)}`;

export function isSocialDeliverable(deliverable: CrmRecord) {
  return !NEWSLETTER_CHANNELS.has(String(deliverable.channel))
    && (deliverable.channel === 'social' || POST_TYPES.test(String(deliverable.contentType || '').trim()));
}

async function postTemplate(client: DynamoDBDocumentClient) {
  const existing = await getTemplate(client, TEMPLATE_ID);
  if (existing) return existing;
  try {
    return await createTemplate(client, { name: 'Sponsor post draft', taskDefinitions: [] }, TEMPLATE_ID);
  } catch (error) {
    if ((error as Error).name !== 'ConditionalCheckFailedException') throw error;
    const winner = await getTemplate(client, TEMPLATE_ID);
    if (!winner) throw error;
    return winner;
  }
}

/** Plan the one publication Task and its optional draft Card with the deliverable write. */
export async function planDeliverableFollowUp(
  client: DynamoDBDocumentClient,
  deliverable: CrmRecord,
  options: { actorId: string; deal?: CrmRecord; fresh?: boolean; apply?: boolean },
): Promise<{ items: TransactionItem[]; cardId?: string; taskId: string }> {
  const id = deliverableTaskId(deliverable.id);
  const items: TransactionItem[] = [];
  const existing = options.fresh ? null : await getTaskConsistent(client, id);
  const result = { items, taskId: id };
  const inactive = deliverable.archivedAt || deliverable.withdrawnAt || deliverable.active === false;
  if (inactive && !existing) return result;
  const deal = options.deal || await getCrmRecord(client, 'deal', String(deliverable.dealId));
  if (!deal) throw Object.assign(new Error('Invalid deal reference'), { statusCode: 422 });
  const organization = deal.organizationId ? await getCrmRecord(client, 'organization', String(deal.organizationId)) : null;
  const label = String(deliverable.title || deliverable.contentType || deliverable.channel || 'sponsor deliverable');
  const sponsor = String(organization?.displayName || deal.title || 'Sponsor');
  const published = new Date(String(deliverable.publishedAt || ''));
  const publishedOn = Number.isFinite(published.getTime())
    ? (realDate(deliverable.publishedAt) ? deliverable.publishedAt : todayIn('Europe/Berlin', published))
    : undefined;
  const date = publishedOn || (realDate(deliverable.plannedPublicationDate) ? deliverable.plannedPublicationDate : undefined);
  const now = new Date().toISOString();
  const status = publishedOn ? 'done' : inactive ? 'skipped' : date ? 'todo' : 'waiting';
  const taskDate = date || existing?.date || berlinToday();
  const description = `Publish ${label} for ${sponsor}.`.slice(0, 700);
  const waitingFor = date ? undefined : 'Publish date';
  const owner = !existing && await resolveDealOwnerId(client, deal.id, options.actorId,
    String(deal.owner || organization?.owner || '') || undefined);
  const assigneeId = existing?.assigneeId || owner || undefined;
  const canUpdate = !existing || ['todo', 'waiting'].includes(existing.status)
    || (existing.skippedBy === ACTOR && !inactive);
  if (canUpdate && (!existing || existing.date !== taskDate || existing.description !== description || existing.status !== status)) {
    const task = {
      ...(existing || { id, source: ACTOR, createdAt: now, createdBy: options.actorId, taskHistory: [],
        ...(assigneeId && !assigneeId.startsWith('system:') ? { assigneeId } : {}),
      }),
      version: (existing?.version || 0) + 1,
      description, date: taskDate, subject: { type: 'sponsor-deal', id: deal.id },
      status, updatedAt: now,
    };
    for (const field of ['waitingFor', 'followUpAt', 'skippedAt', 'skippedBy', 'skipReason']) delete (task as Record<string, unknown>)[field];
    if (status === 'waiting') Object.assign(task, { waitingFor });
    if (status === 'done') Object.assign(task, { completedAt: published.toISOString(), completedBy: ACTOR, comment: 'Publication recorded in CRM' });
    if (status === 'skipped') Object.assign(task, { skippedAt: now, skippedBy: ACTOR, skipReason: 'Sponsor deliverable withdrawn' });
    items.push((existing ? putAtVersion(TABLE_TASKS, taskKey(id), task, existing.version)
      : putNew(TABLE_TASKS, taskKey(id), task)).item);
  }

  if (inactive || !isSocialDeliverable(deliverable)) return result;
  const automaticCardId = deliverableCardId(deliverable.id);
  const cardId = String(deliverable.cardId || automaticCardId);
  const card = await getCardConsistent(client, cardId);
  if (!card && cardId !== automaticCardId) throw Object.assign(new Error('Invalid Card reference'), { statusCode: 422 });
  if (!card && options.apply !== false) {
    const template = await postTemplate(client);
    const { items: cardItems } = await planTemplateCardCreation(client, {
      id: cardId, title: `${sponsor} — ${label}`.slice(0, 200),
      ...(assigneeId && !assigneeId.startsWith('system:') ? { ownerId: assigneeId } : {}),
      ...(date ? { anchorDate: date } : {}),
      ...(publishedOn ? { stage: 'after-event' } : {}),
    }, template, taskDate);
    items.push(...cardItems);
  } else if (card && cardId === automaticCardId && card.anchorDate !== date) {
    const next = { ...card, version: card.version + 1, updatedAt: now };
    if (date) next.anchorDate = date;
    else delete next.anchorDate;
    items.push(putAtVersion(TABLE_CARDS, cardKey(cardId), next, card.version).item);
  }
  const docId = draftDocumentId(deliverable.id, cardId);
  if (!card || !(await getCardDocument(client, docId))) {
    items.push(planCardDocument({
      cardId, kind: 'note', title: 'Post draft',
      content: 'Draft the post here. Add the final copy and any media or link before publication.',
    }, docId).write.item);
  }
  return { ...result, cardId };
}

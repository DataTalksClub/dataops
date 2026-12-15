import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { cardKey, getCardConsistent } from '../db/cards';
import { putAtVersion, putNew, type TransactionItem } from '../db/plannedWrite';
import { TABLE_AUDIT_EVENTS, TABLE_CARDS, TABLE_TASKS } from '../db/tableNames';
import { applyCardAggregateDelta, isOpenStatus } from '../db/taskCardLifecycle';
import { withTaskOpenQueueKeys } from '../db/taskOpenQueueIndex';
import { getTaskConsistent } from '../db/tasks';

const conflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

/**
 * CRM's atomic follow-up planners write complete Task rows. After adoption
 * these writes also own the Card counters and must retain Card membership.
 */
export async function planAdoptedTaskWrites(
  client: DynamoDBDocumentClient, items: TransactionItem[],
): Promise<TransactionItem[]> {
  if (!items.some(({ Put }) => Put?.TableName === TABLE_TASKS && Put.Item?.adoptedSponsorDealId)) return items;
  const deltas = new Map<string, { openTaskCount: number; triggerTaskId: string; updatedAt: string }>();
  const gateChecks = new Map<string, TransactionItem>();
  const planned = await Promise.all(items.map(async (item) => {
    const row = item.Put?.TableName === TABLE_TASKS ? item.Put.Item : undefined;
    if (!row?.adoptedSponsorDealId || !item.Put) return item;
    const taskId = String(row.id);
    const before = await getTaskConsistent(client, taskId);
    if (!before?.cardId || before.adoptedSponsorDealId !== row.adoptedSponsorDealId
        || before.cardId !== row.cardId || before.version + 1 !== row.version) {
      throw conflict('An adopted Task changed. Reload and retry.');
    }
    const { subject: _subject, ...retained } = row;
    if (before.adoptedPublicationGateTaskId && before.status !== 'done' && row.status === 'done') {
      const gate = await getTaskConsistent(client, before.adoptedPublicationGateTaskId);
      if (gate?.status !== 'done' || gate.cardId !== before.cardId) {
        throw conflict('Complete the adopted publication prerequisite before recording publication.');
      }
      const key = `TASK#${gate.id}`;
      gateChecks.set(gate.id, { ConditionCheck: {
        TableName: TABLE_TASKS, Key: { PK: key, SK: key }, ConditionExpression: '#version = :version',
        ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': gate.version },
      } });
    }
    const delta = Number(row.status === 'todo' || row.status === 'waiting') - Number(isOpenStatus(before.status));
    if (delta) {
      const group = deltas.get(before.cardId);
      if (group) group.openTaskCount += delta;
      else deltas.set(before.cardId, { openTaskCount: delta, triggerTaskId: taskId, updatedAt: String(row.updatedAt) });
    }
    return { Put: { ...item.Put, Item: withTaskOpenQueueKeys(retained) } };
  }));

  for (const [cardId, delta] of deltas) {
    const card = await getCardConsistent(client, cardId);
    if (!card?.sponsorPostAdoption) throw conflict('The adopted Task needs its sponsor-post Card.');
    const { card: updated, auditEvent } = applyCardAggregateDelta(card,
      { taskCount: 0, openTaskCount: delta.openTaskCount },
      { triggerTaskId: delta.triggerTaskId, triggerKind: 'sponsor-follow-ups-reconciled' }, delta.updatedAt);
    planned.push(putAtVersion(TABLE_CARDS, cardKey(cardId), { ...updated }, card.version).item);
    if (auditEvent) {
      const key = `AUDIT_EVENT#${auditEvent.id}`;
      planned.push(putNew(TABLE_AUDIT_EVENTS, { PK: key, SK: key }, { ...auditEvent }).item);
    }
  }
  planned.push(...gateChecks.values());
  if (planned.length > 100) throw conflict('Too many writes in the adopted workflow transaction.');
  return planned;
}

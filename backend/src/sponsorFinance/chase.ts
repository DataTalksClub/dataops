import { ScanCommand, type DynamoDBDocumentClient, type ScanCommandOutput } from '@aws-sdk/lib-dynamodb';
import { TABLE_TASKS } from '../db/tableNames';
import { listTasksAboutSubjects } from '../db/tasks';
import type { Task } from '../types';

const CHASE_ACTIONS = new Set(['follow-up-sent', 'waiting-started']);
const CHASE_SCAN_SEGMENTS = 8;

/** Record the earliest chase day in one Task's history against its deal. */
function noteChases(found: Map<string, string>, dealId: string, history: unknown) {
  for (const event of Array.isArray(history) ? history as Array<Record<string, unknown>> : []) {
    if (!CHASE_ACTIONS.has(String(event.action)) || typeof event.createdAt !== 'string' || event.noSendKind) continue;
    const day = event.createdAt.slice(0, 10);
    const known = found.get(dealId);
    if (!known || day < known) found.set(dealId, day);
  }
}

/**
 * The first day someone followed up with the sponsor about a deal: the earliest
 * recorded follow-up (or wait) on any Task whose subject is that deal. A sponsor
 * that has been chased was sent the invoice, even when `sentOn` was never
 * recorded, so the money is past "send the invoice". One scan serves every
 * deal. A wait recorded as deliberately sending nothing (`noSendKind`, e.g.
 * verify the receiving account first) is not a chase.
 */
export async function chaseDates(client: DynamoDBDocumentClient): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  // The segments of the one scan run at the same time.
  await Promise.all(Array.from({ length: CHASE_SCAN_SEGMENTS }, async (_, segment) => {
    let cursor: Record<string, unknown> | undefined;
    do {
      const page: ScanCommandOutput = await client.send(new ScanCommand({
        TableName: TABLE_TASKS,
        FilterExpression: 'subject.#type = :deal',
        ProjectionExpression: 'subject, taskHistory',
        ExpressionAttributeNames: { '#type': 'type' },
        ExpressionAttributeValues: { ':deal': 'sponsor-deal' },
        Segment: segment,
        TotalSegments: CHASE_SCAN_SEGMENTS,
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }));
      for (const item of page.Items || []) {
        noteChases(found, String((item.subject as { id?: unknown } | undefined)?.id || ''), item.taskHistory);
      }
      cursor = page.LastEvaluatedKey;
    } while (cursor);
  }));
  return found;
}

/**
 * The same days for the named deals only, from those deals' own Tasks. Pass
 * `tasks` when the caller has already read them.
 */
export async function dealChaseDates(client: DynamoDBDocumentClient, dealIds: string[], tasks?: Task[]): Promise<Map<string, string>> {
  const wanted = new Set(dealIds);
  const about = tasks ?? await listTasksAboutSubjects(client, dealIds.map((id) => ({ type: 'sponsor-deal' as const, id })));
  const found = new Map<string, string>();
  for (const task of about) {
    if (task.subject?.type === 'sponsor-deal' && wanted.has(task.subject.id)) noteChases(found, task.subject.id, task.taskHistory);
  }
  return found;
}

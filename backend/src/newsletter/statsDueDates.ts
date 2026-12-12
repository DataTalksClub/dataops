/**
 * Sponsor stats due dates follow the sponsored social posts, not just the send.
 *
 * The collect and send tasks are born due send+7 (the Template offset), but the
 * sponsored LinkedIn/X posts can go live later: stats cannot be collected the
 * morning already-live posts publish, and the report must not be due the same
 * day the posts first go live. When the operator records a slot's live post
 * link (`linkedinPostUrl`/`xPostUrl`, unset until then) before that channel's
 * impressions are recorded, the posts just went live: push the slot's still-open
 * collect task for that channel and the slot's `send-performance-to-sponsor`
 * task to post date + 7 days, but only later, never earlier.
 *
 * Recording a link together with its impressions is the collection write, not
 * a go-live signal, so it moves nothing; done and skipped tasks keep their
 * dates.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { listTasksByCardConsistent, updateTask } from '../db/tasks';
import type { NewsletterIssue, NewsletterSlotPosition } from '../db/newsletterIssues';
import { berlinDate } from '../sponsorFinance/core';
import { dateFromTemplateOffset } from '../templates/cardTemplateProjection';
import { SLOT_POSITIONS } from './issueCard';

/** Days after the posts go live that their stats (and then the report) are due. */
export const SPONSOR_POST_STATS_LEAD_DAYS = 7;

const COLLECT_REFS: Record<'linkedin' | 'x', string> = {
  linkedin: 'collect-linkedin-stats',
  x: 'collect-x-stats',
};

const SEND_REFS: Record<NewsletterSlotPosition, string> = {
  primary: 'send-performance-to-sponsor',
  secondary: 'secondary-send-performance-to-sponsor',
};

export interface StatsDueReschedule {
  /** Berlin date the posts went live (the link recording date). */
  postDate: string;
  /** Due date the moved tasks now carry. */
  dueDate: string;
  /** How many open tasks moved. */
  moved: number;
}

const isOpen = (status: unknown) => status === 'todo' || status === 'waiting';

/**
 * Move the slot's open stats tasks when its post links were just recorded.
 * Compares `previous` (before the write) with `next` (after it); never fails
 * the issue write.
 */
export async function rescheduleStatsTasksAfterPostUrls(
  client: DynamoDBDocumentClient,
  previous: NewsletterIssue,
  next: NewsletterIssue,
  actorId: string,
): Promise<StatsDueReschedule | null> {
  if (!next.cardId) return null;
  const postDate = berlinDate(new Date());
  const dueDate = dateFromTemplateOffset(postDate, SPONSOR_POST_STATS_LEAD_DAYS);
  const wanted = new Set<string>();
  for (const position of SLOT_POSITIONS[next.kind] as readonly NewsletterSlotPosition[]) {
    const before = previous.slots?.[position]?.stats;
    const after = next.slots?.[position]?.stats;
    if (!next.slots?.[position]?.sponsor || !after) continue;
    const linkedinLive = !before?.linkedinPostUrl && after.linkedinPostUrl && after.linkedinImpressions == null;
    const xLive = !before?.xPostUrl && after.xPostUrl && after.xImpressions == null;
    if (linkedinLive) wanted.add(COLLECT_REFS.linkedin);
    if (xLive) wanted.add(COLLECT_REFS.x);
    if (linkedinLive || xLive) wanted.add(SEND_REFS[position]);
  }
  if (!wanted.size) return null;
  let moved = 0;
  try {
    for (const task of await listTasksByCardConsistent(client, next.cardId)) {
      const ref = task.templateTaskRef ? String(task.templateTaskRef) : '';
      if (!wanted.has(ref) || !isOpen(task.status)) continue;
      if (typeof task.date === 'string' && task.date >= dueDate) continue;
      await updateTask(client, task.id, {
        expectedVersion: task.version,
        patch: {
          date: dueDate,
          ...(task.templateDefinitionSnapshot ? { templateDefinitionSnapshot: { ...task.templateDefinitionSnapshot, date: dueDate } } : {}),
        },
        actorId,
        triggerKind: 'sponsor-post-published',
      });
      moved += 1;
    }
  } catch (failure) {
    console.error('Newsletter sponsor stats reschedule failed:', failure);
    return moved ? { postDate, dueDate, moved } : null;
  }
  return moved ? { postDate, dueDate, moved } : null;
}

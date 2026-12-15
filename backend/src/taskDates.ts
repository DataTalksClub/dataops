import type { TaskSubject } from './types';

/**
 * The `date` of a planned step nobody has scheduled yet.
 *
 * `date` is an index key (the hash key of `GSI-Date`, the sort key of
 * `GSI-Status` and `GSI-Card`), so it can be neither null nor absent: DynamoDB
 * rejects a typed NULL as an index key, and a row without the attribute drops
 * out of every status listing, including the work of the plan it belongs to.
 * An undated Task stores this literal instead. It sorts after every civil
 * date, so it lies in no date range and is never due or overdue, and the
 * open-queue index files it under `9999-99-99`, outside every ready slice.
 */
export const UNDATED_TASK_DATE = 'undated';

const NOT_A_PLAN_TASK_ERROR =
  'Only a Task about a plan can be undated. Give a date, or link the Task to its plan (subject.type "plan") first.';
const UNDATED_TASK_MOVE_ERROR =
  'An undated Task belongs to its plan: schedule it with a date before giving it a Card or another subject.';

/**
 * Why a Task that becomes `after` may not be undated, or null when it may.
 * Only a standalone Task about a plan carries no date until someone schedules
 * it; every other Task keeps its date, which Card checklists and the queue
 * read. `wasUndated` tells an undated Task being moved from a dated one being
 * cleared, so the message names the way out.
 */
export function undatedTaskRefusal(
  after: { cardId?: string | null; subject?: TaskSubject | null },
  wasUndated = false,
): string | null {
  if (!after.cardId && after.subject?.type === 'plan') return null;
  return wasUndated ? UNDATED_TASK_MOVE_ERROR : NOT_A_PLAN_TASK_ERROR;
}

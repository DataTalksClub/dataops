import type { NewsletterIssue, NewsletterSlotPosition } from '../db/newsletterIssues';
import type { Task } from '../types';

export const REPORT_SEND_TASK_REFS = {
  primary: 'send-performance-to-sponsor',
  secondary: 'secondary-send-performance-to-sponsor',
} as const;

export function reportSlotForTask(ref: Task['templateTaskRef']): NewsletterSlotPosition | undefined {
  if (ref === REPORT_SEND_TASK_REFS.primary) return 'primary';
  if (ref === REPORT_SEND_TASK_REFS.secondary) return 'secondary';
  return undefined;
}

const COLLECT_CHANNELS = [
  ['newsletter', 'Newsletter', 'collect-mailchimp-stats'],
  ['x', 'X', 'collect-x-stats'],
  ['linkedin', 'LinkedIn', 'collect-linkedin-stats'],
] as const;

type ReportChannel = typeof COLLECT_CHANNELS[number][0];

/**
 * The sponsor template reports views/impressions and link clicks on all three
 * channels. The social values and sponsor link clicks belong to this booking,
 * even when a weekly issue shares collect Tasks between its two slots.
 */
export function assessSponsorReport(
  issue: NewsletterIssue,
  position: NewsletterSlotPosition,
  sendTask: Task | undefined,
  cardTasks: Task[],
) {
  const stats = issue.slots[position]?.stats;
  const hasMetrics: Record<ReportChannel, boolean> = {
    newsletter: issue.stats?.opens != null && stats?.clicks != null,
    x: stats?.xImpressions != null && stats?.xClicks != null,
    linkedin: stats?.linkedinImpressions != null && stats?.linkedinClicks != null,
  };
  const skippedWithoutMetrics: string[] = [];
  const collectTasks: Task[] = [];
  const blockers: string[] = [];
  const tasksById = new Map(cardTasks.map(task => [task.id, task]));
  const collectIds = new Set<string>();
  for (const [channel, label, ref] of COLLECT_CHANNELS) {
    // Prefer the actual dependency on Cards with a migrated or duplicate Task.
    const task = sendTask?.dependsOn?.map(id => tasksById.get(id)).find(task => task?.templateTaskRef === ref)
      || cardTasks.find(task => task.templateTaskRef === ref);
    if (task) {
      collectTasks.push(task);
      collectIds.add(task.id);
    }
    const skipped = task?.status === 'skipped' && Boolean(task.skipReason?.trim());
    if (skipped && !hasMetrics[channel]) skippedWithoutMetrics.push(label);
    const problems: string[] = [];
    if (!hasMetrics[channel] && !skipped) problems.push('missing metrics');
    if (!task) problems.push('collect Task missing');
    else if (task.status === 'skipped' && !skipped) problems.push(`collect Task ${task.id} missing skip reason`);
    else if (task.status !== 'done' && !skipped) problems.push(`collect Task ${task.id} is open`);
    if (problems.length) blockers.push(`${label} (${problems.join(', ')})`);
  }
  for (const id of sendTask?.dependsOn || []) {
    if (collectIds.has(id)) continue;
    const task = tasksById.get(id);
    if (task?.status === 'done' || task?.status === 'skipped') continue;
    blockers.push(task ? `${task.description} (Task ${id} is open)` : `prerequisite Task ${id} missing`);
  }
  if (!sendTask) blockers.push(`send Task ${REPORT_SEND_TASK_REFS[position]} missing`);
  const context = sendTask ? `Card ${issue.cardId}, send Task ${sendTask.id}` : `issue ${issue.id}, ${position} slot`;
  return {
    error: blockers.length ? `Sponsor report blocked for ${context}: ${blockers.join('; ')}.` : null,
    collectTasks,
    skippedWithoutMetrics,
  };
}

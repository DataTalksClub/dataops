/**
 * Sponsored social posts are scheduled as soon as the sponsor materials are
 * approved (t3009u, t3011u «как материалы согласовали»): the trigger is
 * materials approval (`confirm-sponsor-copy-ready`), not the newsletter send
 * and not the publication-live email.
 *
 * This module holds the shared vocabulary so the template validator, the
 * Task skip/done guards and the daily check automation all agree on which
 * Tasks are the sponsored-post schedules and which Task records the
 * materials approval for their slot.
 */

export type SponsorSlot = 'primary' | 'secondary';

/** The Typefully set the sponsored LinkedIn and X posts are scheduled on. */
export const SPONSOR_TYPEFULLY_SET = '182343';

const SCHEDULE_TASK_PATTERN = /^(secondary-)?schedule-sponsorship-(linkedin|twitter)$/;
const CONFIRM_TASK_PATTERN = /^(secondary-)?confirm-sponsor-copy-ready$/;

/** The slot a schedule Task belongs to, or null when it is not a sponsored-post schedule. */
export function scheduleTaskSlot(refId: unknown): SponsorSlot | null {
  if (typeof refId !== 'string') return null;
  const match = SCHEDULE_TASK_PATTERN.exec(refId.trim());
  if (!match) return null;
  return match[1] ? 'secondary' : 'primary';
}

/** True when the ref is a sponsored-post schedule Task (either slot, either channel). */
export function isSponsorPostScheduleTask(refId: unknown): boolean {
  return scheduleTaskSlot(refId) !== null;
}

/** The materials-approval Task of a slot (`confirm-sponsor-copy-ready`, secondary prefixed). */
export function confirmRefForSlot(slot: SponsorSlot): string {
  return slot === 'secondary' ? 'secondary-confirm-sponsor-copy-ready' : 'confirm-sponsor-copy-ready';
}

/** The LinkedIn and X schedule Tasks of a slot. */
export function scheduleRefsForSlot(slot: SponsorSlot): [string, string] {
  const prefix = slot === 'secondary' ? 'secondary-' : '';
  return [`${prefix}schedule-sponsorship-linkedin`, `${prefix}schedule-sponsorship-twitter`];
}

/** The publication-live email Task the old template waited on (never the trigger). */
export function liveEmailRefForSlot(slot: SponsorSlot): string {
  return slot === 'secondary' ? 'secondary-send-email-sponsor-publication-live' : 'send-email-sponsor-publication-live';
}

export interface SponsorPostSlotState {
  slot: SponsorSlot;
  /** The slot's `confirm-sponsor-copy-ready` Task is done: materials are approved. */
  materialsApproved: boolean;
  /** Schedule Tasks that are not done (open or skipped: neither is scheduled). */
  openScheduleRefs: string[];
}

export interface SponsorPostTaskState {
  templateTaskRef?: string | null;
  status: string;
}

/**
 * The per-slot state of a Card's sponsored posts. Slots with no confirm and
 * no schedule Tasks are absent. A slot fires the check automation only when
 * `materialsApproved` is true and `openScheduleRefs` is non-empty.
 */
export function sponsorPostSlotStates(tasks: readonly SponsorPostTaskState[]): SponsorPostSlotState[] {
  const byRef = new Map<string, string>();
  for (const task of tasks) {
    if (typeof task.templateTaskRef === 'string' && task.templateTaskRef) {
      byRef.set(task.templateTaskRef, task.status);
    }
  }
  const states: SponsorPostSlotState[] = [];
  for (const slot of ['primary', 'secondary'] as const) {
    const confirmRef = confirmRefForSlot(slot);
    const scheduleRefs = scheduleRefsForSlot(slot);
    if (!byRef.has(confirmRef) && !scheduleRefs.some((ref) => byRef.has(ref))) continue;
    states.push({
      slot,
      materialsApproved: byRef.get(confirmRef) === 'done',
      openScheduleRefs: scheduleRefs.filter((ref) => byRef.has(ref) && byRef.get(ref) !== 'done'),
    });
  }
  return states;
}

/**
 * Slots whose materials are approved but whose sponsored posts are not yet
 * scheduled: the check automation alerts Orin about these before the send.
 */
export function unscheduledSponsorPostSlots(tasks: readonly SponsorPostTaskState[]): SponsorPostSlotState[] {
  return sponsorPostSlotStates(tasks).filter((state) => state.materialsApproved && state.openScheduleRefs.length > 0);
}

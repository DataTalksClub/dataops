import type { Task, TaskSubject } from '../types';
import { digest } from '../sponsorFinance/core';

export const sponsorPostAdoptionCardId = (dealId: string) => `sponsor-post-adoption-${digest(dealId).slice(0, 32)}`;

/** The CRM relation for a Task, through its subject or a historical Card adoption. */
export function sponsorDealOf(task: Pick<Task, 'cardId' | 'subject' | 'adoptedSponsorDealId'>): string | undefined {
  return task.cardId ? task.adoptedSponsorDealId
    : task.subject?.type === 'sponsor-deal' ? task.subject.id : undefined;
}

export function crmTaskSubject(task: Task): TaskSubject | undefined {
  const dealId = sponsorDealOf(task);
  return dealId ? { type: 'sponsor-deal', id: dealId } : task.subject;
}

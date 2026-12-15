/**
 * The signed Statement of Work gate on the normal CRM path.
 *
 * A deal enrolled in the deal follow-ups (it has the finance workflow record)
 * gates every publication Task planned from its deliverables once it is
 * agreed, by the rule table of the live SoW SOP:
 *
 * - prepaid deal, or payment already confirmed: no SoW; publishing waits for
 *   the payment confirmation Task;
 * - trusted company: no SoW, publishing is not gated;
 * - a signed SoW already recorded on the deal: not gated;
 * - a pay-after-publish deal of any other company: one deal-bound "SoW signed"
 *   Task, and every publication Task depends on it;
 * - a deal with no recorded payment timing, unpaid, of a company that is not
 *   yet a customer: the same SoW gate, but only where the SOP's trigger names
 *   it, a social post deal or a first-time sponsor. Repeat sponsors on other
 *   deal types keep their process until the deal is marked pay-after-publish.
 *
 * The SoW Task id is derived from the deal id, so a deal has one at most.
 * Lifecycle updates and deliverable edits replan that same row, which keeps
 * Task and Card ids stable and never adds a second Task or Card. A deal that
 * already has an operator's own SoW Task keeps it: that Task is the gate while
 * it is open, and no other is created. A deal agreed before the follow-ups
 * existed has no workflow record and is left alone: enrolling those deals is
 * the one-off backfill, not this hook.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCrmRecord, listCrmRecords, type CrmRecord } from '../db/sponsorCrm';
import { putAtVersion, putNew, type TransactionItem } from '../db/plannedWrite';
import { TABLE_TASKS } from '../db/tableNames';
import { getTaskConsistent } from '../db/tasks';
import { berlinToday } from '../relativeDates';
import {
  financeFollowUpTaskId, readDealFinanceWorkflow, type DealFinanceSchedule, type DealFinanceWorkflow,
} from '../sponsorFinance/dealFollowUps';
import { resolveDealOwnerId } from '../sponsorFinance/finomPaidTask';
import { relatedDealTasks } from '../sponsorFinance/paymentFollowUp';
import type { Task } from '../types';
import { deliverableTaskId, isSocialDeliverable } from './dealFollowUps';
import { realDate } from './model';
import { SOW_REF } from './socialPostCard';

const ACTOR = 'system:sponsor-deal-follow-ups';
export const SOW_SOP_ID = 'sop.partnerships.sponsorship.require-signed-sow-before-unpaid-sponsored-delivery';
export const SOW_TASK_DESCRIPTION = 'Statement of Work signed via DataOps';
const SOW_PROOF_LABEL = 'Signed SoW https link or uploaded file (DataOps accepts either)';
/** An operator's own SoW Task for a deal, as its description names it. */
const OPERATOR_SOW_TASK = /statement of work|\bsow\b/i;

/** The one Task every publication Task of the deal waits for. */
export type PublicationGate = { kind: 'sow' | 'payment'; taskId: string } | { kind: 'none' };
type GatePlan = { items: TransactionItem[]; gate: PublicationGate };
type SowOptions = { actorId: string; today?: string };

export const sowTaskId = (dealId: string) => financeFollowUpTaskId(dealId, 'sow-signed');
const taskKey = (id: string) => ({ PK: `TASK#${id}`, SK: `TASK#${id}` });
const sameIds = (left: string[] | undefined, right: string[] | undefined) => {
  const a = left || [], b = right || [];
  return a.length === b.length && a.every((id, index) => id === b[index]);
};
const isAgreed = (deal: CrmRecord) => deal.status === 'agreed' && !deal.archivedAt && deal.active !== false;
const isOpen = (task: Task | null): task is Task => task?.status === 'todo' || task?.status === 'waiting';
const none = (): GatePlan => ({ items: [], gate: { kind: 'none' } });
/** The CRM's customer relationships: a company with a paid deal behind it. */
const CUSTOMER = new Set(['customer', 'dormant']);

type GateFacts = { organization: CrmRecord | null; enrolled: boolean; paymentConfirmed: boolean; social: boolean };

/** The deal's gate by the SoW SOP rule table. */
function decideGate(deal: CrmRecord, facts: GateFacts): PublicationGate {
  if (!isAgreed(deal) || !facts.enrolled) return { kind: 'none' };
  if (deal.paymentTiming === 'prepaid' || facts.paymentConfirmed) {
    return { kind: 'payment', taskId: financeFollowUpTaskId(deal.id, 'confirm-receipt') };
  }
  if (facts.organization?.trusted === true || deal.sowDocument) return { kind: 'none' };
  const repeatSponsor = CUSTOMER.has(String(facts.organization?.relationship));
  if (deal.paymentTiming !== 'pay-after-publish' && !facts.social && repeatSponsor) return { kind: 'none' };
  return { kind: 'sow', taskId: sowTaskId(deal.id) };
}

/** The deal's deliverables that can still be published. */
async function dealDeliverables(client: DynamoDBDocumentClient, dealId: string) {
  // The deliverable list is an index read: a deliverable written a moment ago can be missed here,
  // and its own write plans the same gate.
  return (await listCrmRecords(client, 'deliverable')).filter((item) => item.dealId === dealId
    && !item.archivedAt && !item.withdrawnAt && item.active !== false);
}

/**
 * The publication Task's prerequisites with `gate` in place of the deal-gate
 * edge it held before, so a deal that became prepaid, paid or trusted loses
 * the SoW edge on its next replan instead of staying blocked.
 */
export function gatedDependsOn(current: string[] | undefined, dealId: string, gate: PublicationGate): string[] | undefined {
  const gateIds = [sowTaskId(dealId), financeFollowUpTaskId(dealId, 'confirm-receipt')];
  const next = (current || []).filter((id) => !gateIds.includes(id));
  if (gate.kind !== 'none' && !next.includes(gate.taskId)) next.push(gate.taskId);
  return next.length ? next : undefined;
}

/**
 * The deal's SoW gate with its Task: the deal's own SoW Task, created when it
 * has none, or the operator's SoW Task the deal already has. A resolved
 * operator Task means the SoW was dealt with: nothing is gated or created.
 */
async function sowGate(client: DynamoDBDocumentClient, deal: CrmRecord, own: Task | null, organization: CrmRecord | null, options: SowOptions) {
  const plan = (gate: PublicationGate, items: TransactionItem[] = []) => ({ gate, items });
  if (own) return plan({ kind: 'sow', taskId: own.id }, await sowTaskItems(client, deal, own, organization, { status: 'open' }, options));
  const adopted = (await relatedDealTasks(client, deal.id, false))
    .find((task) => task.id !== sowTaskId(deal.id) && OPERATOR_SOW_TASK.test(String(task.description)));
  if (adopted) return plan(isOpen(adopted) ? { kind: 'sow', taskId: adopted.id } : { kind: 'none' });
  return plan({ kind: 'sow', taskId: sowTaskId(deal.id) }, await sowTaskItems(client, deal, null, organization, { status: 'open' }, options));
}

type SowTarget = { status: 'open' } | { status: 'skipped'; reason: string };

const sowDate = (deal: CrmRecord, today?: string) => realDate(deal.agreementDate) ? deal.agreementDate : today || berlinToday();

/** Plan the deal's SoW Task towards `target`. A user-resolved Task stays resolved; only automatic skips reactivate. */
async function sowTaskItems(
  client: DynamoDBDocumentClient, deal: CrmRecord, existing: Task | null, organization: CrmRecord | null,
  target: SowTarget, options: SowOptions,
): Promise<TransactionItem[]> {
  const now = new Date().toISOString();
  if (target.status === 'skipped') {
    if (!isOpen(existing)) return [];
    const row: Record<string, unknown> = { ...existing, version: existing.version + 1, status: 'skipped',
      skippedAt: now, skippedBy: ACTOR, skipReason: target.reason, updatedAt: now };
    for (const field of ['waitingFor', 'followUpAt']) delete row[field];
    return [putAtVersion(TABLE_TASKS, taskKey(existing.id), row, existing.version).item];
  }
  if (existing) {
    if (!(existing.status === 'skipped' && existing.skippedBy === ACTOR)) return [];
    const row: Record<string, unknown> = { ...existing, version: existing.version + 1, status: 'todo',
      date: sowDate(deal, options.today), updatedAt: now };
    for (const field of ['skippedAt', 'skippedBy', 'skipReason', 'waitingFor', 'followUpAt']) delete row[field];
    return [putAtVersion(TABLE_TASKS, taskKey(existing.id), row, existing.version).item];
  }
  const owner = await resolveDealOwnerId(client, deal.id, options.actorId, String(deal.owner || organization?.owner || '') || undefined);
  const id = sowTaskId(deal.id);
  const row: Record<string, unknown> = {
    id, source: ACTOR, createdAt: now, createdBy: options.actorId, taskHistory: [],
    ...(owner && !owner.startsWith('system:') ? { assigneeId: owner } : {}),
    version: 1, description: SOW_TASK_DESCRIPTION, date: sowDate(deal, options.today),
    subject: { type: 'sponsor-deal', id: deal.id }, status: 'todo', updatedAt: now,
    templateTaskRef: SOW_REF, instructionDocId: SOW_SOP_ID,
    proofRequirement: { type: 'url', required: true, label: SOW_PROOF_LABEL },
  };
  return [putNew(TABLE_TASKS, taskKey(id), row).item];
}

/** Add `gate` to each publication Task of `deliverables` that is still open. */
async function gatePlannedPublications(client: DynamoDBDocumentClient, deal: CrmRecord, deliverables: CrmRecord[], gate: PublicationGate): Promise<TransactionItem[]> {
  if (gate.kind === 'none') return [];
  const tasks = await Promise.all(deliverables.map((item) => getTaskConsistent(client, deliverableTaskId(item.id))));
  const now = new Date().toISOString();
  return tasks.flatMap((task) => {
    if (!isOpen(task)) return [];
    const dependsOn = gatedDependsOn(task.dependsOn, deal.id, gate);
    if (sameIds(task.dependsOn, dependsOn)) return [];
    const row: Record<string, unknown> = { ...task, version: task.version + 1, updatedAt: now };
    if (dependsOn) row.dependsOn = dependsOn; else delete row.dependsOn;
    return putAtVersion(TABLE_TASKS, taskKey(task.id), row, task.version).item;
  });
}

/**
 * Plan the deal's SoW Task with a deal write. A deal being created as agreed,
 * or entering agreement now (`enroll`), gets its SoW Task and the gate on the
 * publication Tasks it already has; the deliverable created with a new deal
 * is given as `deliverable`. Any later write reconciles the Task the deal
 * has: skipped while the deal is lost, archived or inactive, or once payment,
 * prepayment or trust makes the SoW unnecessary. A signature recorded on the
 * deal leaves an open Task alone: closing that Task records the signature
 * before the Task itself is written, and a rewrite here would stale that write.
 */
export async function planDealSowGate(
  client: DynamoDBDocumentClient,
  deal: CrmRecord,
  options: SowOptions & { enroll?: boolean; fresh?: boolean; deliverable?: Record<string, unknown>; financeSchedule?: DealFinanceSchedule },
): Promise<GatePlan> {
  const existing = await getTaskConsistent(client, sowTaskId(deal.id));
  if (!existing && !options.enroll) return none();
  const [organization, workflow, payment] = await Promise.all([
    deal.organizationId ? getCrmRecord(client, 'organization', String(deal.organizationId)) : null,
    readDealFinanceWorkflow(client, deal.id),
    options.financeSchedule ? Promise.resolve(null) : getTaskConsistent(client, financeFollowUpTaskId(deal.id, 'check-payment')),
  ]);
  // A workflow created in this write is not readable yet; enrolling means the deal has one after it.
  const facts: Omit<GateFacts, 'social'> = { organization, enrolled: Boolean(options.enroll) || Boolean(workflow?.followUpTaskIds),
    paymentConfirmed: options.financeSchedule
      ? options.financeSchedule['check-payment'].status === 'done' : payment?.status === 'done' };
  if (!options.enroll) {
    const gate = decideGate(deal, { ...facts, social: false });
    if (!isAgreed(deal)) {
      return { items: await sowTaskItems(client, deal, existing, organization,
        { status: 'skipped', reason: 'Sponsor follow-up no longer applies' }, options), gate };
    }
    if (gate.kind === 'sow') {
      return { items: await sowTaskItems(client, deal, existing, organization, { status: 'open' }, options), gate };
    }
    const reason = deal.paymentTiming === 'prepaid' ? 'Deal is prepaid: publishing waits for the payment confirmation'
      : facts.paymentConfirmed ? 'Payment is confirmed: no Statement of Work is required'
      : facts.organization?.trusted === true ? 'Trusted company: the Statement of Work is skipped' : null;
    return { items: reason === null ? [] : await sowTaskItems(client, deal, existing, organization, { status: 'skipped', reason }, options), gate };
  }
  // The deliverables of a deal created in this write are not listed yet: the one created with it is given.
  const deliverables = options.fresh ? [] : await dealDeliverables(client, deal.id);
  const decided = decideGate(deal, { ...facts,
    social: Boolean(options.deliverable && isSocialDeliverable(options.deliverable as CrmRecord)) || deliverables.some(isSocialDeliverable) });
  const { gate, items } = decided.kind === 'sow' ? await sowGate(client, deal, existing, organization, options) : { gate: decided, items: [] };
  return { items: [...items, ...await gatePlannedPublications(client, deal, deliverables, gate)], gate };
}

/**
 * The gate for a publication Task planned by a deliverable write, with the
 * SoW Task it needs. An eligible agreed deal gets its SoW Task here when it
 * has none, so a deliverable added after the agreement is gated the same way.
 */
export async function planPublicationGate(
  client: DynamoDBDocumentClient,
  deal: CrmRecord,
  deliverable: CrmRecord,
  options: SowOptions & { organization?: CrmRecord | null },
): Promise<GatePlan> {
  if (!isAgreed(deal)) return none();
  const [organization, workflow, payment, sowTask] = await Promise.all([
    options.organization !== undefined ? Promise.resolve(options.organization)
      : deal.organizationId ? getCrmRecord(client, 'organization', String(deal.organizationId)) : null,
    readDealFinanceWorkflow(client, deal.id),
    getTaskConsistent(client, financeFollowUpTaskId(deal.id, 'check-payment')),
    getTaskConsistent(client, sowTaskId(deal.id)),
  ]);
  const facts: GateFacts = { organization, enrolled: Boolean(workflow?.followUpTaskIds), paymentConfirmed: payment?.status === 'done', social: false };
  let gate = decideGate(deal, facts);
  // The SOP's trigger for a deal without a recorded payment timing: a social post deal, or a first-time sponsor.
  if (gate.kind === 'none' && CUSTOMER.has(String(organization?.relationship)) && deal.paymentTiming !== 'pay-after-publish'
      && (isSocialDeliverable(deliverable) || (await dealDeliverables(client, deal.id)).some(isSocialDeliverable))) {
    gate = decideGate(deal, { ...facts, social: true });
  }
  return gate.kind === 'sow' ? sowGate(client, deal, sowTask, organization, options) : { gate, items: [] };
}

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
 * - an unpaid social post deal or an unpaid first-time sponsor: one
 *   deal-bound "SoW signed" Task, and every publication Task depends on it.
 *
 * The SoW Task id is derived from the deal id, so a deal has one at most.
 * Lifecycle updates and deliverable edits replan that same row, which keeps
 * Task and Card ids stable and never adds a second Task or Card. A deal agreed
 * before the follow-ups existed has no workflow record and is left alone:
 * enrolling those deals is the one-off backfill, not this hook.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCardConsistent } from '../db/cards';
import { sponsorPostAdoptionCardId } from './adoptedDealTasks';
import { getCrmRecord, listCrmRecords, listOrganizationDeals, type CrmRecord } from '../db/sponsorCrm';
import { putAtVersion, putNew, type TransactionItem } from '../db/plannedWrite';
import { TABLE_TASKS } from '../db/tableNames';
import { getTaskConsistent } from '../db/tasks';
import { berlinToday } from '../relativeDates';
import {
  financeFollowUpTaskId, readDealFinanceWorkflow, type DealFinanceSchedule,
} from '../sponsorFinance/dealFollowUps';
import { resolveDealOwnerId } from '../sponsorFinance/finomPaidTask';
import { financeLedger } from '../sponsorFinance/ledger';
import { relatedDealTasks } from '../sponsorFinance/paymentFollowUp';
import type { Task } from '../types';
import { DELIVERABLE_TASK_PREFIX, deliverableTaskId, isSocialDeliverable } from './dealFollowUps';
import { realDate } from './model';
import { SOW_REF } from './socialPostCard';

const ACTOR = 'system:sponsor-deal-follow-ups';
export const SOW_SOP_ID = 'sop.partnerships.sponsorship.require-signed-sow-before-unpaid-sponsored-delivery';
export const SOW_TASK_DESCRIPTION = 'Statement of Work signed via DataOps';
const SOW_PROOF_LABEL = 'Signed SoW https link or uploaded file (DataOps accepts either)';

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
type GateFacts = { organization: CrmRecord | null; paymentConfirmed: boolean; social: boolean; signingOpen: boolean };

/** Determine repeat sponsorship from the finance data behind the CRM customer view. */
async function hasPaidBefore(client: DynamoDBDocumentClient, deal: CrmRecord, organization: CrmRecord | null) {
  if (!organization) return false;
  const deals = (await listOrganizationDeals(client, organization.id)).filter((other) => other.id !== deal.id);
  if (!deals.length) return false;
  const ledger = await financeLedger(client, berlinToday(), { organizations: [organization], deals, deliverables: [] });
  return ledger.rows.some((row) => row.paymentState === 'paid');
}

/** Apply the signed SoW SOP to unpaid delivery and preserve the payment gate for prepaid deals. */
async function decideGate(client: DynamoDBDocumentClient, deal: CrmRecord, facts: GateFacts): Promise<PublicationGate> {
  if (deal.paymentTiming === 'prepaid' || facts.paymentConfirmed) {
    return { kind: 'payment', taskId: financeFollowUpTaskId(deal.id, 'confirm-receipt') };
  }
  if (facts.organization?.trusted === true || deal.sowDocument) return { kind: 'none' };
  if (!facts.signingOpen && !facts.social && await hasPaidBefore(client, deal, facts.organization)) return { kind: 'none' };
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
  if (gate.kind !== 'none') next.push(gate.taskId);
  return next.length ? next : undefined;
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

/** Rewrite open publication Tasks, including new rows the CRM type index has yet to project. */
async function gatePlannedPublications(client: DynamoDBDocumentClient, dealId: string, gate: PublicationGate, excludedTaskId?: string): Promise<TransactionItem[]> {
  const changes = (await relatedDealTasks(client, dealId))
    .filter((task) => task.id.startsWith(DELIVERABLE_TASK_PREFIX) && task.id !== excludedTaskId && !task.adoptedSponsorDealId
      && !sameIds(task.dependsOn, gatedDependsOn(task.dependsOn, dealId, gate)));
  const tasks = await Promise.all(changes.map((task) => getTaskConsistent(client, task.id)));
  const now = new Date().toISOString();
  return tasks.flatMap((task) => {
    if (!isOpen(task) || task.adoptedSponsorDealId) return [];
    if (task.subject?.type !== 'sponsor-deal' || task.subject.id !== dealId) return [];
    const dependsOn = gatedDependsOn(task.dependsOn, dealId, gate);
    if (sameIds(task.dependsOn, dependsOn)) return [];
    const row: Record<string, unknown> = { ...task, version: task.version + 1, updatedAt: now };
    if (dependsOn) row.dependsOn = dependsOn; else delete row.dependsOn;
    return putAtVersion(TABLE_TASKS, taskKey(task.id), row, task.version).item;
  });
}

/**
 * Plan the deal's SoW Task with a deal write. A deal being created as agreed,
 * or entering agreement now (`enroll`), gets its SoW Task and the gate on the
 * publication Tasks it already has (`deliverable` is the one created with a
 * new deal); any later write reconciles the Task it
 * has: skipped while the deal is lost, archived or inactive, or once payment,
 * prepayment or trust makes the SoW unnecessary. A signature recorded on the
 * deal leaves an open Task alone: closing that Task records the signature
 * before the Task itself is written, and a rewrite here would stale that write.
 */
export async function planDealSowGate(
  client: DynamoDBDocumentClient,
  deal: CrmRecord,
  options: SowOptions & { enroll?: boolean; termsChanged?: boolean; fresh?: boolean; deliverable?: Record<string, unknown>; financeSchedule?: DealFinanceSchedule },
): Promise<GatePlan> {
  const existing = await getTaskConsistent(client, sowTaskId(deal.id));
  if (existing?.adoptedSponsorDealId) return none();
  if (!existing && !options.enroll && !options.termsChanged) return none();
  // Historical adoption pins the reviewed publication graph to its existing Tasks.
  if (!existing && !options.fresh) {
    const adopted = await getCardConsistent(client, sponsorPostAdoptionCardId(deal.id));
    if (adopted?.sponsorPostAdoption) return none();
  }
  if (!isAgreed(deal)) {
    return { items: await sowTaskItems(client, deal, existing, null,
      { status: 'skipped', reason: 'Sponsor follow-up no longer applies' }, options), gate: { kind: 'none' } };
  }
  const [organization, workflow, payment] = await Promise.all([
    deal.organizationId ? getCrmRecord(client, 'organization', String(deal.organizationId)) : null,
    readDealFinanceWorkflow(client, deal.id),
    options.financeSchedule ? Promise.resolve(null) : getTaskConsistent(client, financeFollowUpTaskId(deal.id, 'check-payment')),
  ]);
  // A workflow created in this write is not readable yet; enrolling means the deal has one after it.
  if (!options.enroll && !workflow?.followUpTaskIds) return none();
  const facts: Omit<GateFacts, 'social'> = { organization, signingOpen: isOpen(existing),
    paymentConfirmed: options.financeSchedule
      ? options.financeSchedule['check-payment'].status === 'done' : payment?.status === 'done' };
  // The deliverables of a deal created in this write are not listed yet: the one created with it is given.
  const deliverables = options.fresh ? [] : await dealDeliverables(client, deal.id);
  const gate = await decideGate(client, deal, { ...facts,
    social: Boolean(options.deliverable && isSocialDeliverable(options.deliverable as CrmRecord)) || deliverables.some(isSocialDeliverable) });
  const reason = deal.paymentTiming === 'prepaid' ? 'Deal is prepaid: publishing waits for the payment confirmation'
    : facts.paymentConfirmed ? 'Payment is confirmed: no Statement of Work is required'
    : organization?.trusted === true ? 'Trusted company: the Statement of Work is skipped' : null;
  const target: SowTarget | null = gate.kind === 'sow' ? { status: 'open' }
    : reason ? { status: 'skipped', reason } : null;
  const sowItems = target ? await sowTaskItems(client, deal, existing, organization, target, options) : [];
  const shouldRewrite = !options.fresh && (options.enroll || options.termsChanged || sowItems.length);
  return {
    items: [
      ...sowItems,
      ...(shouldRewrite ? await gatePlannedPublications(client, deal.id, gate) : []),
    ],
    gate,
  };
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
  if (!workflow?.followUpTaskIds) return none();
  const siblings = (await dealDeliverables(client, deal.id)).filter((item) => item.id !== deliverable.id);
  const gate = await decideGate(client, deal, { organization, paymentConfirmed: payment?.status === 'done', signingOpen: isOpen(sowTask),
    social: isSocialDeliverable(deliverable) || siblings.some(isSocialDeliverable) });
  if (gate.kind !== 'sow') return { gate, items: [] };
  const items = await sowTaskItems(client, deal, sowTask, organization, { status: 'open' }, options);
  if (!sowTask) {
    // The first social deliverable can make the whole deal eligible after agreement.
    // The caller plans the current Task, so only update its siblings here.
    items.push(...await gatePlannedPublications(client, deal.id, gate, deliverableTaskId(deliverable.id)));
  }
  return { gate, items };
}

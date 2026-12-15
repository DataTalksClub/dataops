import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCrmRecord, transact, type CrmRecord } from '../db/sponsorCrm';
import { putAtVersion, putNew, type TransactionItem } from '../db/plannedWrite';
import { TABLE_SPONSOR_CRM, TABLE_TASKS } from '../db/tableNames';
import { getTaskConsistent } from '../db/tasks';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import { addDays, todayIn } from '../relativeDates';
import type { Task } from '../types';
import { berlinDate, digest, financeKey, INVOICE_TASK_SOURCE, INVOICE_TASK_TAG, PAYMENT_CHECK_TAG, realDate } from './core';
import { invoiceTaskClaimKey, invoiceTaskId, INVOICE_TASK_INSTRUCTION_DOC_ID, billingPrerequisites, isInvoiceTask, isManualInvoiceTask } from './invoiceTask';
import { resolveDealOwnerId } from './finomPaidTask';
import { PAYMENT_FOLLOW_UP_SOURCE, PAYMENT_FOLLOW_UP_TAG, relatedDealTasks } from './paymentFollowUp';
import { getFinanceState, projectFinance } from './repository';
import { THANK_YOU_SOP_ID } from './thankYou';
import type { FinanceProjection, FinanceState } from './types';

const ACTOR = 'system:sponsor-deal-follow-ups';
const STEPS = ['issue-invoice', 'send-invoice', 'check-payment', 'confirm-receipt', 'book-fees'] as const;
type Step = typeof STEPS[number];
/** The deal's follow-up workflow record: the Task ids the deal's finance Tasks keep. */
export type DealFinanceWorkflow = { taskId: string; followUpTaskIds?: Record<Step, string>; dealId: string; preservedTaskIds?: string[] };
export type DealFinanceSchedule = Record<Step, { date: string; description: string; status: Task['status']; waitingFor?: string; evidence?: string }>;
type Workflow = DealFinanceWorkflow;
type Schedule = DealFinanceSchedule[Step];

const sameKey = (key: string) => ({ PK: key, SK: key });
const taskKey = (id: string) => sameKey(`TASK#${id}`);
const claimKey = (dealId: string) => sameKey(invoiceTaskClaimKey(dealId));
const day = (value: unknown) => realDate(value) ? value : undefined;
const open = (task: Task) => task.status === 'todo' || task.status === 'waiting';
/** The id a deal's `step` Task is created under, in the deal follow-up identity scheme. */
export const financeFollowUpTaskId = (dealId: string, step: string) => step === 'issue-invoice'
  ? invoiceTaskId(dealId) : `sponsor-deal-${digest({ dealId, step }).slice(0, 32)}`;

export async function readDealFinanceWorkflow(client: DynamoDBDocumentClient, dealId: string): Promise<Workflow | undefined> {
  const { Item } = await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: claimKey(dealId), ConsistentRead: true }));
  return Item as Workflow | undefined;
}

export function financeFollowUpSchedule(
  deal: CrmRecord, name: string, today: string, state: FinanceState | null, projection?: FinanceProjection,
): Record<Step, Schedule> {
  const created = new Date(deal.createdAt);
  const start = day(deal.agreementDate) || (Number.isFinite(created.getTime()) ? todayIn('Europe/Berlin', created) : today);
  const issueBy = day(state?.requestBy) || day(state?.expectedInvoiceBy) || start;
  const sendBy = day(state?.issuedOn) || day(state?.expectedInvoiceBy) || issueBy;
  // Until Finance records actual terms, the due date is a reminder, not invoice terms.
  const due = day(state?.dueOn) || addDays(day(state?.sentOn) || sendBy, 30);
  const paid = projection?.paymentState === 'paid' && Boolean(projection.thankYou);
  const paymentDay = (paid && (day(projection.lastPaymentOn) || day(projection.payments.at(-1)?.effectiveDate))) || due;
  const label = deal.title && deal.title !== name ? `${name} — ${deal.title}` : name;
  const invoice = state?.invoiceNumber ? `invoice ${state.invoiceNumber}` : 'the invoice';
  const disabled = deal.archivedAt || deal.active === false || deal.status === 'lost' || state?.voidedAt || state?.invoiceRequirement === 'not-required';
  const signed = ['agreed', 'won', 'agreed/won'].includes(String(deal.status));
  const schedule = (date: string, description: string, evidence?: string, waitingFor?: string): Schedule => ({
    date, description: description.slice(0, 700),
    status: evidence ? 'done' : disabled ? 'skipped' : waitingFor ? 'waiting' : 'todo',
    ...(evidence ? { evidence } : disabled ? {} : waitingFor ? { waitingFor } : {}),
  });
  const billing = projection ? billingPrerequisites(state, projection, deal)
    : [`Record invoice terms${typeof deal.amountEur === 'number' && deal.amountEur > 0 ? ` for ${deal.amountEur} EUR` : ''} in Finance`];
  return {
    'issue-invoice': schedule(issueBy, `Request billing details and issue ${invoice} for ${label}. Record issuance in Finance. Billing prerequisites: ${billing.join('; ')}.`,
      state?.issuedOn ? `Invoice issued on ${state.issuedOn}` : undefined, signed ? undefined : 'Deal agreement'),
    'send-invoice': schedule(sendBy, `Send ${invoice} to ${label} and record the sent date in Finance.`,
      state?.sentOn || paid ? 'Finance records the invoice as sent or paid' : undefined,
      state?.issuedOn ? undefined : 'Invoice issuance'),
    'check-payment': schedule(due, `Check Revolut for payment from ${label} by ${due}.${state?.dueOn ? '' : ' Confirm the due date in Finance.'}`,
      paid ? `Full payment recorded on ${paymentDay}` : undefined,
      signed || state?.issuedOn ? undefined : 'Deal agreement'),
    'confirm-receipt': schedule(paymentDay, `Confirm receipt of payment to ${label}.`,
      projection?.thankYou?.status === 'recorded' ? 'Payment confirmation is recorded in Finance' : undefined,
      paid ? undefined : 'Full payment'),
    'book-fees': schedule(paymentDay, `Book payment fees in Finom for ${label}.`, undefined, paid ? undefined : 'Full payment'),
  };
}

function lifecycle(next: Schedule, before: Task | null, now: string): Record<string, unknown> {
  if (next.status === 'done') {
    const history = before ? [...(before.taskHistory || []), makeTaskHistoryEvent('completed', before, { actorId: ACTOR, note: next.evidence })] : [];
    return { completedAt: now, completedBy: ACTOR, comment: next.evidence, taskHistory: history };
  }
  if (next.status === 'skipped') return { skippedAt: now, skippedBy: ACTOR, skipReason: 'Sponsor follow-up no longer applies' };
  return next.waitingFor ? { waitingFor: next.waitingFor } : {};
}

export async function planDealFinanceFollowUps(
  client: DynamoDBDocumentClient,
  deal: CrmRecord,
  options: { actorId?: string; fresh?: boolean; today?: string; managedOnly?: boolean; preserveExisting?: boolean; workflow?: Workflow } = {},
): Promise<{ items: TransactionItem[]; state: FinanceState | null; schedule?: DealFinanceSchedule }> {
  const items: TransactionItem[] = [];
  const { id } = deal;
  const workflow = options.fresh ? undefined : (options.workflow || await readDealFinanceWorkflow(client, id));
  if (options.managedOnly && !workflow?.followUpTaskIds) return { items, state: null, schedule: undefined };
  if (!workflow && (deal.archivedAt || deal.active === false || deal.status === 'lost')) return { items, state: null, schedule: undefined };
  const [state, organization] = await Promise.all([
    options.fresh ? null : getFinanceState(client, id),
    deal.organizationId ? getCrmRecord(client, 'organization', String(deal.organizationId)) : null,
  ]);
  let projection: FinanceProjection | undefined;
  if (state && !state.voidedAt) {
    projection = await projectFinance(client, id, 'operator', { dealStatus: String(deal.status), today: options.today || berlinDate() });
  }
  const schedule = financeFollowUpSchedule(deal, String(organization?.displayName || deal.title || 'Sponsor'),
    options.today || berlinDate(), state, projection);
  let ids = workflow?.followUpTaskIds;
  let preservedTaskIds = workflow?.preservedTaskIds || [];
  if (!ids) {
    // When enrolling an existing deal, reuse the canonical invoice claim and any active payment check.
    const existing = options.fresh ? [] : await relatedDealTasks(client, id);
    const invoice = existing.find(isInvoiceTask) || existing.find(isManualInvoiceTask);
    const payment = existing.find((task) => task.id !== invoice?.id
      && (task.source === PAYMENT_FOLLOW_UP_SOURCE || task.tags?.includes(PAYMENT_FOLLOW_UP_TAG) || task.tags?.includes(PAYMENT_CHECK_TAG))
      && /^(Follow up on the payment|Check Revolut)/i.test(task.description));
    ids = {
      'issue-invoice': workflow?.taskId || invoice?.id || financeFollowUpTaskId(id, 'issue-invoice'),
      'send-invoice': financeFollowUpTaskId(id, 'send-invoice'),
      'check-payment': payment?.id || financeFollowUpTaskId(id, 'check-payment'),
      'confirm-receipt': financeFollowUpTaskId(id, 'confirm-receipt'),
      'book-fees': financeFollowUpTaskId(id, 'book-fees'),
    };
    if (options.preserveExisting) {
      preservedTaskIds = [workflow?.taskId || invoice?.id, payment?.id].filter((taskId): taskId is string => Boolean(taskId));
    }
    const claim = {
      recordType: 'sponsor-invoice-task-claim', dealId: id, taskId: ids['issue-invoice'],
      followUpTaskIds: ids, preservedTaskIds, createdAt: deal.createdAt,
    };
    items.push(workflow ? { Update: {
      TableName: TABLE_SPONSOR_CRM, Key: claimKey(id),
      UpdateExpression: 'SET followUpTaskIds = :ids, preservedTaskIds = :preserved',
      ConditionExpression: 'taskId = :task AND attribute_not_exists(followUpTaskIds)',
      ExpressionAttributeValues: { ':ids': ids, ':task': workflow.taskId, ':preserved': preservedTaskIds },
    } } : putNew(TABLE_SPONSOR_CRM, claimKey(id), claim).item);
  }
  const actorId = options.actorId || ACTOR;
  const tasks = await Promise.all(STEPS.map((step) => options.fresh ? null : getTaskConsistent(client, ids[step])));
  const assigneeId = tasks.some((task) => !task)
    ? await resolveDealOwnerId(client, id, actorId, String(deal.owner || organization?.owner || '') || undefined)
    : ACTOR;
  const now = new Date().toISOString();
  for (const [index, step] of STEPS.entries()) {
    const task = tasks[index];
    if (task && preservedTaskIds.includes(task.id)) continue;
    const next = schedule[step];
    // A user-resolved Task stays resolved. Only automatic skips reactivate.
    if (task && !open(task) && !(task.status === 'skipped' && task.skippedBy === ACTOR && next.status !== 'skipped')) continue;
    if (task?.status === 'waiting' && ['todo', 'waiting'].includes(next.status)
        && (task.followUpAt || !['Deal agreement', 'Invoice issuance', 'Full payment'].includes(task.waitingFor || ''))) continue;
    const source = step === 'issue-invoice' ? INVOICE_TASK_SOURCE : ACTOR;
    const tags = [...new Set([...(task?.tags || []), ...(step === 'issue-invoice' ? [INVOICE_TASK_TAG] : step === 'check-payment' ? [PAYMENT_CHECK_TAG] : [])])];
    if (task && task.date === next.date && task.description === next.description && task.status === next.status
        && task.waitingFor === next.waitingFor && tags.length === (task.tags || []).length) continue;
    const row: Record<string, unknown> = {
      ...(task || { id: ids[step], source, createdAt: now, createdBy: actorId, taskHistory: [],
        ...(assigneeId.startsWith('system:') ? {} : { assigneeId }),
        ...(step === 'issue-invoice' ? { instructionDocId: INVOICE_TASK_INSTRUCTION_DOC_ID } : {}),
        ...(step === 'confirm-receipt' ? { instructionDocId: THANK_YOU_SOP_ID } : {}),
      }),
      version: (task?.version || 0) + 1, subject: { type: 'sponsor-deal', id },
      description: next.description, date: next.date, status: next.status, updatedAt: now, tags,
    };
    for (const field of ['waitingFor', 'followUpAt', 'skippedAt', 'skippedBy', 'skipReason']) delete row[field];
    if (task && !workflow?.followUpTaskIds && task.description !== next.description && next.status !== 'done') {
      row.taskHistory = [...(task.taskHistory || []), makeTaskHistoryEvent('noted', task, {
        actorId: ACTOR, note: `Linked to sponsor follow-ups. Previous description: ${task.description}`.slice(0, 1000),
      })];
    }
    Object.assign(row, lifecycle(next, task, now));
    items.push((task ? putAtVersion(TABLE_TASKS, taskKey(task.id), row, task.version)
      : putNew(TABLE_TASKS, taskKey(ids[step]), row)).item);
  }
  return { items, state, schedule };
}

/** Reconcile a committed Finance change or enroll a historical deal. */
export async function reconcileDealFinanceFollowUps(
  client: DynamoDBDocumentClient, deal: CrmRecord,
  options: Parameters<typeof planDealFinanceFollowUps>[2] & { apply?: boolean } = {},
): Promise<number> {
  const { items, state } = await planDealFinanceFollowUps(client, deal, options);
  if (!items.length || options.apply === false) return items.length;
  // Fence the snapshot against concurrent deal and finance changes.
  await transact(client, [
    { Update: { TableName: TABLE_SPONSOR_CRM, Key: sameKey(`DEAL#${deal.id}`),
      UpdateExpression: 'SET #version = :version', ConditionExpression: '#version = :version',
      ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': deal.version },
    } },
    ...(state ? [{ Update: { TableName: TABLE_SPONSOR_CRM, Key: sameKey(financeKey(deal.id)),
      UpdateExpression: 'SET #version = :version', ConditionExpression: '#version = :version',
      ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': state.version },
    } }] : []),
    ...items,
  ]);
  return items.length;
}

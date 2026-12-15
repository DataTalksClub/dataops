/**
 * Payment follow-ups: the one piece of sponsor finance that becomes actionable
 * work in the main task pool.
 *
 * A payment follow-up is an ordinary Task with a `sponsor-deal` subject — the canonical
 * cardless Task shape — so it appears in the regular queue with the regular
 * filters, assignee rules, waiting lifecycle, and proof semantics. This module
 * only decides *whether* the money needs a payment follow-up, *what* the Task says, and
 * keeps `FinanceState.paymentFollowUpTaskIds` as the finance-side record of the follow-ups
 * it created; every later update (waiting, follow-ups, resolution) goes
 * through the ordinary Task routes, which this module never bypasses.
 */
import { randomUUID } from 'crypto';
import {
  ScanCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';

import { readDealFinanceWorkflow } from './dealFollowUps';
import { dealProjectionContext } from './context';
import { getCrmRecord } from '../db/sponsorCrm';
import { validateTaskTags } from '../routes/taskValidation';
import { getTask } from '../db/tasks';
import { readAllPages } from '../db/readAllPages';
import { TABLE_SPONSOR_CRM, TABLE_TASKS } from '../db/tableNames';
import { deriveTaskOpenQueueKeys } from '../db/taskOpenQueueIndex';
import {
  berlinDate,
  financeKey,
  digest,
  realDate,
  INVOICE_TASK_SOURCE,
  INVOICE_TASK_TAG,
} from './core';
import {
  adminCheck,
  dealCheck,
  executeMutation,
  getFinanceState,
  projectFinance,
  replayMutation,
  safeConflict,
} from './repository';
import type {
  PaymentFollowUpTaskView,
  FinanceProjection,
  FinanceState,
  FollowUp,
  InvoiceState,
  PaymentState,
  TimingState,
} from './types';
import type { Task } from '../types';

const singleton = (key: string) => ({ PK: key, SK: key });
const nowIso = () => new Date().toISOString();
const OPEN_STATUSES = new Set(['todo', 'waiting']);

export const PAYMENT_FOLLOW_UP_SOURCE = 'sponsor-finance';
export const PAYMENT_FOLLOW_UP_TAG = 'payment-follow-up';
// The deal's invoice action (invoiceTask.ts) is finance work on the same money:
// it is listed with the follow-ups and stops a second Task for the invoice step.
const isFinanceTask = (task: Task) => task.source === PAYMENT_FOLLOW_UP_SOURCE || task.tags?.includes(PAYMENT_FOLLOW_UP_TAG)
  || task.source === INVOICE_TASK_SOURCE || task.tags?.includes(INVOICE_TASK_TAG);

/** The facts a payment follow-up decision is made from, derived with the canonical derivation code. */
export type PaymentFollowUpDecision = {
  invoiceState: InvoiceState;
  paymentState: PaymentState;
  timingState: TimingState;
  followUp: FollowUp;
  coherent: boolean;
  outstanding?: string;
  daysOverdue?: number;
};

/**
 * Why the money does not need a payment follow-up yet, or null when it is. Only an issued,
 * overdue, unsettled, coherent invoice whose next step is ours to take may be
 * followed up — the same conditions that derive the `payment-follow-up` next step.
 */
export function paymentFollowUpBlocker(decision: PaymentFollowUpDecision): string | null {
  if (['payment-follow-up', 'send-invoice', 'unblock', 'reconcile', 'classify'].includes(decision.followUp.code)) return null;
  if (decision.paymentState === 'paid') return 'Payment is already settled';
  if (!decision.coherent) return 'Payment evidence must be reconciled before following up';
  if (decision.followUp.code === 'unblock') return 'The sponsor is waiting on us; unblock first';
  if (decision.invoiceState !== 'issued') return 'The invoice has not been issued yet';
  if (decision.timingState !== 'overdue') return 'The invoice is not overdue yet';
  return 'The money is not in a state that needs a payment follow-up';
}

/** Use the same coherent transaction snapshot and claim checks as the finance view. */
export async function derivePaymentFollowUpDecision(
  client: DynamoDBDocumentClient,
  state: FinanceState,
  dealStatus: string,
  today: string,
): Promise<PaymentFollowUpDecision> {
  const projection = await projectFinance(client, state.dealId, 'admin', { ...(await dealProjectionContext(client, state.dealId)), dealStatus, today });
  if (projection.finance?.version !== state.version) throw safeConflict();
  return {
    invoiceState: projection.invoiceState,
    paymentState: projection.paymentState,
    timingState: projection.timingState,
    followUp: projection.followUp,
    coherent: projection.reconciliationStatus === 'coherent',
    ...(projection.outstanding !== undefined ? { outstanding: projection.outstanding } : {}),
    ...(projection.daysOverdue !== undefined ? { daysOverdue: projection.daysOverdue } : {}),
  };
}

/** The Task's due date: the day the payment follow-up should happen. */
function paymentFollowUpDate(value: unknown, today: string): string {
  if (value === undefined) return today;
  if (typeof value !== 'string' || !realDate(value)) {
    throw Object.assign(new Error('date must be a YYYY-MM-DD date'), { statusCode: 400 });
  }
  return value;
}

/** What the payment follow-up Task says: the sponsor, the deal, the invoice facts, and the verification rule. */
export function paymentFollowUpTaskDescription(input: {
  organizationName: string;
  action?: FollowUp['code'];
  dealTitle?: string;
  invoiceNumber?: string;
  amountDue?: string;
  outstanding?: string;
  currency?: string;
  dueOn?: string;
  daysOverdue?: number;
}): string {
  const subject = input.dealTitle ? `${input.organizationName} — ${input.dealTitle}` : input.organizationName;
  const facts: string[] = [];
  if (input.invoiceNumber) facts.push(`invoice ${input.invoiceNumber}`);
  if (input.outstanding && input.currency) {
    facts.push(`${input.outstanding} ${input.currency} outstanding`);
    if (input.amountDue && input.amountDue !== input.outstanding) facts.push(`${input.amountDue} ${input.currency} invoiced (partially paid)`);
  } else if (input.amountDue && input.currency) {
    facts.push(`${input.amountDue} ${input.currency} invoiced`);
  }
  if (input.dueOn) {
    facts.push(input.daysOverdue !== undefined && input.daysOverdue > 0
      ? `was due ${input.dueOn} (${input.daysOverdue} days ago)`
      : `due ${input.dueOn}`);
  }
  const detail = facts.length ? ` ${facts.join(', ')}.` : '';
  const action = input.action === 'classify' ? 'Record invoice amount, billing owner and invoice deadline for'
    : input.action === 'send-invoice' ? 'Verify or send the invoice for'
    : input.action === 'unblock' ? 'Resolve the invoice/payment blocker for'
      : input.action === 'reconcile' ? 'Reconcile the payment evidence for' : 'Follow up on the payment from';
  return `${action} ${subject}.${detail} Check the linked payment evidence and the ledger for anything already received before following up — record what you verified and the outcome before resolving this Task.`.slice(0, 500);
}

/** Open payment follow-up Tasks recorded on the finance state, earliest first. */
async function openPaymentFollowUpTasks(
  client: DynamoDBDocumentClient,
  state: FinanceState,
  related: Task[],
): Promise<Task[]> {
  const found = await Promise.all((state.paymentFollowUpTaskIds || []).map((id) => getTask(client, id)));
  const tagged = related.filter(isFinanceTask);
  return [...new Map([...found.filter((task): task is Task => Boolean(task)), ...tagged].map((task) => [task.id, task])).values()]
    .filter((task): task is Task => Boolean(task) && OPEN_STATUSES.has(String(task!.status)))
    .sort((left, right) => String(left.date).localeCompare(String(right.date)) || left.id.localeCompare(right.id));
}

/** The projection's public view of an open payment follow-up Task. */
export function paymentFollowUpTaskView(task: Task): PaymentFollowUpTaskView {
  return {
    id: task.id,
    version: task.version,
    description: task.description,
    date: task.date,
    status: task.status as PaymentFollowUpTaskView['status'],
    ...(task.followUpAt ? { followUpAt: task.followUpAt } : {}),
    ...(task.assigneeId ? { assigneeId: task.assigneeId } : {}),
  };
}

/** Attach the deal's open payment follow-up work to a finance projection. */
export async function withPaymentFollowUpTasks(
  client: DynamoDBDocumentClient,
  projection: FinanceProjection,
  state: FinanceState | null,
): Promise<FinanceProjection> {
  const workflow = await readDealFinanceWorkflow(client, projection.dealId);
  const automatic = new Set(Object.values(workflow?.followUpTaskIds || {}));
  const related = (await relatedDealTasks(client, projection.dealId)).filter((task) => !automatic.has(task.id));
  const open = state ? await openPaymentFollowUpTasks(client, state, related) : related.filter(isFinanceTask);
  const openIds = new Set(open.map((task) => task.id));
  const existing = related.filter((task) => !openIds.has(task.id));
  return { ...projection, paymentFollowUp: { tasks: open.map(paymentFollowUpTaskView), existingTasks: existing.map(paymentFollowUpTaskView) } };
}

/** Current related work, read consistently before creating another follow-up. */
export async function relatedDealTasks(client: DynamoDBDocumentClient, dealId: string, openOnly = true): Promise<Task[]> {
  const items = await readAllPages(client, (key) => new ScanCommand({
    TableName: TABLE_TASKS,
    ConsistentRead: true,
    ExclusiveStartKey: key,
    FilterExpression: '((subject.#type = :dealType AND subject.id = :dealId) OR adoptedSponsorDealId = :dealId)'
      + (openOnly ? ' AND (#status = :todo OR #status = :waiting)' : ''),
    ExpressionAttributeValues: {
      ':dealType': 'sponsor-deal',
      ':dealId': dealId,
      ...(openOnly ? { ':todo': 'todo', ':waiting': 'waiting' } : {}),
    },
    ProjectionExpression: 'id, #version, description, #date, #status, subject, cardId, adoptedSponsorDealId, assigneeId, followUpAt, #source, tags, dependsOn, instructionDocId',
    ExpressionAttributeNames: { '#type': 'type', '#version': 'version', '#date': 'date', '#status': 'status', '#source': 'source' },
  }));
  return (items as unknown as Task[]).sort((a, b) => a.id.localeCompare(b.id));
}

function reviewedTaskReferences(value: unknown): Array<{ id: string; version: number }> | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 80 || value.some((item) =>
    !item || typeof item.id !== 'string' || !item.id || !Number.isSafeInteger(item.version) || item.version < 1,
  ) || new Set(value.map((item) => item.id)).size !== value.length) {
    throw Object.assign(new Error('reviewedOpenTasks must contain distinct Task ids and positive versions'), { statusCode: 400 });
  }
  return value.map(({ id, version }) => ({ id, version })).sort((a, b) => a.id.localeCompare(b.id));
}

export async function createPaymentFollowUpTask(
  client: DynamoDBDocumentClient,
  input: {
    actorId: string; dealId: string; dealVersion: number; expectedVersion: number;
    idempotencyKey: string; date?: unknown; today?: string; existingTaskId?: unknown; reviewedOpenTasks?: unknown;
  },
): Promise<{ task: Task; replayed: boolean }> {
  const reviewed = reviewedTaskReferences(input.reviewedOpenTasks);
  const request = {
    dealVersion: input.dealVersion,
    expectedVersion: input.expectedVersion,
    ...(input.date !== undefined ? { date: String(input.date) } : {}),
    ...(input.existingTaskId !== undefined ? { existingTaskId: input.existingTaskId } : {}),
    ...(reviewed !== undefined ? { reviewedOpenTasks: reviewed } : {}),
  };
  const replay = await replayMutation(client, {
    actorId: input.actorId, operation: 'payment-follow-up-task', dealId: input.dealId, idempotencyKey: input.idempotencyKey, request,
  });
  if (replay) {
    const task = await getTask(client, replay.recordId);
    if (!task) throw safeConflict();
    return { task, replayed: true };
  }
  const state = await getFinanceState(client, input.dealId);
  if (state ? state.version !== input.expectedVersion || state.voidedAt : input.expectedVersion !== 0) throw safeConflict();
  const deal = await getCrmRecord(client, 'deal', input.dealId);
  if (!deal || deal.archivedAt) throw safeConflict();
  const projection = state ? undefined : await projectFinance(client, input.dealId, 'admin', { ...(await dealProjectionContext(client, input.dealId)), today: input.today || berlinDate() });
  const decision: PaymentFollowUpDecision = state
    ? await derivePaymentFollowUpDecision(client, state, String(deal.status || ''), input.today || berlinDate())
    : { invoiceState: projection!.invoiceState, paymentState: projection!.paymentState, timingState: projection!.timingState, followUp: projection!.followUp, coherent: true };
  const blocker = paymentFollowUpBlocker(decision);
  if (blocker) throw Object.assign(new Error(blocker), { statusCode: 422 });
  const workflow = await readDealFinanceWorkflow(client, input.dealId);
  const automatic = new Set(Object.values(workflow?.followUpTaskIds || {}));
  const allRelated = await relatedDealTasks(client, input.dealId);
  const existingActionId = decision.followUp.code === 'send-invoice' ? workflow?.followUpTaskIds?.['send-invoice']
    : ['classify', 'unblock'].includes(decision.followUp.code) ? workflow?.followUpTaskIds?.['issue-invoice'] : undefined;
  if (existingActionId && allRelated.some((task) => task.id === existingActionId)) {
    throw Object.assign(new Error('An open invoice Task already exists for this deal'), { statusCode: 409, taskId: existingActionId });
  }
  const related = allRelated.filter((task) => !automatic.has(task.id));
  const open = state ? await openPaymentFollowUpTasks(client, state, related) : related.filter(isFinanceTask);
  if (open.length > 0) {
    throw Object.assign(
      new Error('An open payment follow-up Task already exists for this deal'),
      { statusCode: 409, taskId: open[0].id },
    );
  }
  const existing = input.existingTaskId === undefined ? undefined
    : related.find((task) => task.id === input.existingTaskId);
  if (input.existingTaskId !== undefined && (!existing || input.date !== undefined)) {
    throw Object.assign(new Error('Select an open Task on this deal; its date is preserved'), { statusCode: 400 });
  }
  const adoptedTags = !state && existing ? [...new Set([...(existing.tags || []), PAYMENT_FOLLOW_UP_TAG])] : undefined;
  if (adoptedTags && validateTaskTags(adoptedTags)) throw Object.assign(new Error('Consolidate Task tags before linking finance work'), { statusCode: 422 });
  const references = related.map(({ id, version }) => ({ id, version }));
  if (!existing && related.length && JSON.stringify(reviewed) !== JSON.stringify(references)) {
    throw Object.assign(new Error('Review existing deal Tasks before creating a separate payment follow-up, or link one of them'), { statusCode: 409 });
  }
  if (references.length > 80) throw Object.assign(new Error('Too many open deal Tasks; consolidate before adding a follow-up'), { statusCode: 422 });
  const organization = await getCrmRecord(client, 'organization', String(deal.organizationId || ''));
  const today = input.today || berlinDate();
  const priorTaskIds = state ? [] : (await relatedDealTasks(client, input.dealId, false)).map((task) => task.id).sort();
  const taskId = existing?.id || (state ? randomUUID() : `finance-${digest({ dealId: input.dealId, priorTaskIds }).slice(0, 32)}`);
  const now = nowIso();
  const item: Record<string, unknown> = {
    PK: `TASK#${taskId}`,
    SK: `TASK#${taskId}`,
    id: taskId,
    version: 1,
    description: paymentFollowUpTaskDescription({
      organizationName: String(organization?.displayName || 'Unknown sponsor'),
      action: decision.followUp.code,
      ...(typeof deal.title === 'string' && deal.title ? { dealTitle: deal.title } : {}),
      ...(state?.invoiceNumber ? { invoiceNumber: state.invoiceNumber } : {}),
      ...(decision.outstanding ? { outstanding: decision.outstanding } : {}),
      ...(state?.amountDue ? { amountDue: state.amountDue } : {}),
      ...(state?.currency ? { currency: state.currency } : {}),
      ...(state?.dueOn ? { dueOn: state.dueOn } : {}),
      ...(decision.daysOverdue !== undefined ? { daysOverdue: decision.daysOverdue } : {}),
    }),
    date: paymentFollowUpDate(input.date, today),
    status: 'todo',
    source: PAYMENT_FOLLOW_UP_SOURCE,
    tags: [PAYMENT_FOLLOW_UP_TAG],
    subject: { type: 'sponsor-deal', id: input.dealId },
    proofRequirement: { type: 'comment', required: true, label: 'Payment verification and outcome' },
    assigneeId: input.actorId,
    createdBy: input.actorId,
    taskHistory: [],
    createdAt: now,
    updatedAt: now,
  };
  const nextVersion = state ? state.version + 1 : 0;
  const financeRow = singleton(financeKey(input.dealId));
  const transaction = [
    adminCheck(input.actorId),
    dealCheck(input.dealId, input.dealVersion),
    ...references.filter(({ id }) => !adoptedTags || id !== existing?.id).map(({ id, version }) => ({ ConditionCheck: {
      TableName: TABLE_TASKS, Key: { PK: `TASK#${id}`, SK: `TASK#${id}` },
      ConditionExpression: '#version = :version AND (#status = :todo OR #status = :waiting)',
      ExpressionAttributeNames: { '#version': 'version', '#status': 'status' },
      ExpressionAttributeValues: { ':version': version, ':todo': 'todo', ':waiting': 'waiting' },
    } })),
    ...(adoptedTags && existing ? (() => {
      const adoptedQueueKeys = deriveTaskOpenQueueKeys(existing as unknown as Record<string, unknown>);
      return [{ Update: {
        TableName: TABLE_TASKS, Key: { PK: `TASK#${existing.id}`, SK: `TASK#${existing.id}` },
        UpdateExpression: 'SET tags = :tags, #version = :next, updatedAt = :now'
          + (adoptedQueueKeys ? ', openQueuePK = :openQueuePK, openQueueSK = :openQueueSK' : ''),
        ConditionExpression: '#version = :prior AND (#status = :todo OR #status = :waiting)',
        ExpressionAttributeNames: { '#version': 'version', '#status': 'status' },
        ExpressionAttributeValues: {
          ':tags': adoptedTags, ':next': existing.version + 1, ':prior': existing.version, ':now': now, ':todo': 'todo', ':waiting': 'waiting',
          ...(adoptedQueueKeys ? { ':openQueuePK': adoptedQueueKeys.openQueuePK, ':openQueueSK': adoptedQueueKeys.openQueueSK } : {}),
        },
      } }];
    })() : []),
    ...(existing ? [] : [{ Put: {
      TableName: TABLE_TASKS, Item: item, ConditionExpression: 'attribute_not_exists(PK)',
    } }]),
    state ? {
      Update: {
        TableName: TABLE_SPONSOR_CRM,
        Key: financeRow,
        UpdateExpression: 'SET paymentFollowUpTaskIds = :ids, updatedAt = :now, actorId = :actor, #version = #version + :one',
        ConditionExpression: '#version = :version AND attribute_not_exists(voidedAt)',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: {
          ':ids': [...(state.paymentFollowUpTaskIds || []), taskId], ':now': now, ':actor': input.actorId, ':one': 1, ':version': state.version,
        },
      },
    } : { ConditionCheck: { TableName: TABLE_SPONSOR_CRM, Key: financeRow, ConditionExpression: 'attribute_not_exists(PK)' } },
  ];
  await executeMutation(client, {
    actorId: input.actorId, operation: 'payment-follow-up-task', dealId: input.dealId, idempotencyKey: input.idempotencyKey,
    request,
    financeVersion: nextVersion, recordId: taskId, eventCode: existing ? 'payment-follow-up-task-linked' : 'payment-follow-up-task-created',
    transactItems: transaction,
  });
  const created = await getTask(client, taskId);
  if (!created) throw safeConflict();
  return { task: created, replayed: false };
}

import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import type { Task, TaskSubject, TaskSubjectType } from '../types';
import { getPlan } from '../plans/store';
import { getTuitionAgreement } from './tuition';
import { getCrmRecord } from './sponsorCrm';
import { listOpenSponsorDealTasks, listTasksAboutSubjects } from './tasks';
import { readAllPages } from './readAllPages';
import { TABLE_TASKS } from './tableNames';
import { sponsorDealOf } from '../sponsorCrm/adoptedDealTasks';

/**
 * A Task's subject: the sponsor relationship, tuition agreement or plan, for
 * a Task that belongs to no Card. A Task has a Card or a subject, never both.
 */

const SUBJECT_KINDS: Record<TaskSubjectType, string> = {
  'sponsor-deal': 'deal',
  'sponsor-company': 'organization',
  'sponsor-person': 'contact',
  'tuition-agreement': 'tuition',
  plan: 'plan',
};
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export type ProjectedTaskSubject = TaskSubject & { label: string; href: string };

function isSubjectType(value: unknown): value is TaskSubjectType {
  return typeof value === 'string' && Object.hasOwn(SUBJECT_KINDS, value);
}

function subjectHref(subject: TaskSubject): string {
  if (subject.type === 'plan') return `/plans/${encodeURIComponent(subject.id)}`;
  if (subject.type === 'tuition-agreement') return `/bookkeeping/tuition/${encodeURIComponent(subject.id)}`;
  const family = subject.type === 'sponsor-deal' ? 'deals' : subject.type === 'sponsor-person' ? 'people' : 'companies';
  return `/sponsors/${family}/${encodeURIComponent(subject.id)}`;
}

/**
 * Normalize a subject to its stored shape. The referenced record must exist
 * and be active where the domain supports archiving.
 */
export async function parseTaskSubject(
  client: DynamoDBDocumentClient,
  value: unknown,
): Promise<{ subject: TaskSubject } | { error: string; statusCode: number }> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { error: 'subject must be an object with type and id', statusCode: 400 };
  }
  const { type, id } = value as Record<string, unknown>;
  if (!isSubjectType(type)) {
    return { error: `subject.type must be one of: ${Object.keys(SUBJECT_KINDS).join(', ')}`, statusCode: 400 };
  }
  if (typeof id !== 'string' || !ID.test(id)) return { error: 'subject.id must be a record id', statusCode: 400 };
  const record = type === 'plan' ? await getPlan(client, id) : type === 'tuition-agreement' ? await getTuitionAgreement(client, id) : await getCrmRecord(client, SUBJECT_KINDS[type], id);
  if (!record || ('archivedAt' in record && record.archivedAt)) return { error: `subject ${type} ${id} not found`, statusCode: 404 };
  return { subject: { type, id } };
}

/** Add each subject's display label and portal path to the Tasks that have one. */
export async function attachSubjects<T extends Task>(client: DynamoDBDocumentClient, tasks: T[]): Promise<T[]> {
  const records = new Map<string, Promise<Record<string, unknown> | null>>();
  const load = (kind: string, id: string) => {
    const key = `${kind}#${id}`;
    if (!records.has(key)) records.set(key, getCrmRecord(client, kind, id));
    return records.get(key)!;
  };
  const companyName = async (id: unknown) => {
    const company = typeof id === 'string' && id ? await load('organization', id) : null;
    return company ? String(company.displayName || '') : '';
  };
  return Promise.all(tasks.map(async (task) => {
    const subject = task.subject;
    if (!subject || !isSubjectType(subject.type)) return task;
    let label = '';
    if (subject.type === 'plan') {
      label = (await getPlan(client, subject.id))?.title || 'Plan';
    } else if (subject.type === 'tuition-agreement') {
      const agreement = await getTuitionAgreement(client, subject.id);
      label = agreement ? `${agreement.studentName} · ${agreement.title}` : 'Tuition agreement';
    } else if (subject.type === 'sponsor-company') {
      label = await companyName(subject.id);
    } else if (subject.type === 'sponsor-person') {
      const contact = await load('contact', subject.id);
      label = contact ? String(contact.name || '') : 'Person';
    } else {
      const deal = await load('deal', subject.id);
      label = deal ? await companyName(deal.organizationId) : '';
    }
    const projected: ProjectedTaskSubject = {
      type: subject.type,
      id: subject.id,
      label: label || (subject.type === 'sponsor-deal' ? 'Sponsor deal' : subject.type === 'sponsor-person' ? 'Person' : 'Sponsor'),
      href: subjectHref(subject),
    };
    return { ...task, subject: projected };
  }));
}

/** Open Tasks (todo or waiting) about sponsor deals, grouped by deal id, earliest date first. */
export async function listOpenDealTasks(client: DynamoDBDocumentClient): Promise<Map<string, Task[]>> {
  return groupDealTasks(await listOpenSponsorDealTasks(client));
}

function groupDealTasks<T extends PipelineTask>(open: T[]): Map<string, T[]> {
  const byDeal = new Map<string, T[]>();
  for (const task of open) {
    const dealId = sponsorDealOf(task);
    if (!dealId) continue;
    const list = byDeal.get(dealId) || [];
    list.push(task);
    byDeal.set(dealId, list);
  }
  for (const list of byDeal.values()) list.sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id.localeCompare(b.id));
  return byDeal;
}

export type PipelineTask = Pick<Task,
  'id' | 'cardId' | 'subject' | 'adoptedSponsorDealId' | 'date' | 'status' | 'description' |
  'assigneeId' | 'waitingFor' | 'followUpAt' | 'snoozedUntil' | 'notBeforeAt'
>;

/** A pipeline row needs only the task's next-action fields. */
export async function listPipelineDealTasks(client: DynamoDBDocumentClient): Promise<Map<string, PipelineTask[]>> {
  const reads = await Promise.all(['todo', 'waiting'].map((status) =>
    readAllPages(client, (ExclusiveStartKey) => new QueryCommand({
      TableName: TABLE_TASKS,
      IndexName: 'GSI-Status',
      KeyConditionExpression: '#s = :status',
      FilterExpression: 'subject.#type = :deal OR attribute_exists(adoptedSponsorDealId)',
      ProjectionExpression: '#id, cardId, subject, adoptedSponsorDealId, #date, #s, description, assigneeId, waitingFor, followUpAt, snoozedUntil, notBeforeAt',
      ExpressionAttributeNames: { '#id': 'id', '#s': 'status', '#date': 'date', '#type': 'type' },
      ExpressionAttributeValues: { ':status': status, ':deal': 'sponsor-deal' },
      ExclusiveStartKey,
    }))));
  return groupDealTasks(reads.flat() as PipelineTask[]);
}

const isOpen = (task: Task) => task.status === 'todo' || task.status === 'waiting';

/**
 * Every Task about one sponsor deal, any status: the deal's subject Tasks and
 * the Card Tasks it adopted. One scoped read serves the deal's open Tasks and
 * its follow-up history.
 */
export async function listDealTasks(client: DynamoDBDocumentClient, dealId: string): Promise<Task[]> {
  const tasks = await listTasksAboutSubjects(client, [{ type: 'sponsor-deal', id: dealId }]);
  return tasks.filter((task) => sponsorDealOf(task) === dealId)
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || a.id.localeCompare(b.id));
}

/** The open (todo or waiting) Tasks among a record's Tasks. */
export const openTasksOf = (tasks: Task[]): Task[] => tasks.filter(isOpen);

/** Open Tasks whose subject is the given record. */
export async function listOpenSubjectTasks(client: DynamoDBDocumentClient, subject: TaskSubject): Promise<Task[]> {
  const tasks = await listTasksAboutSubjects(client, [subject]);
  return tasks.filter((task) => isOpen(task) && task.subject?.type === subject.type && task.subject.id === subject.id);
}

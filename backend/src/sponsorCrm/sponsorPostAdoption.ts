import { GetCommand, ScanCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { buildCard, cardKey, getCardConsistent } from '../db/cards';
import { putAtVersion, putNew, type TransactionItem } from '../db/plannedWrite';
import { readAllPages } from '../db/readAllPages';
import { getCrmRecord, type CrmRecord } from '../db/sponsorCrm';
import { TABLE_AUDIT_EVENTS, TABLE_BOOKKEEPING, TABLE_CARDS, TABLE_SPONSOR_CRM, TABLE_TASKS, TABLE_TEMPLATES } from '../db/tableNames';
import { applyCardAggregateDelta } from '../db/taskCardLifecycle';
import { withTaskOpenQueueKeys } from '../db/taskOpenQueueIndex';
import { batchGetTasksConsistent } from '../db/tasks';
import { getTemplate, listTemplates } from '../db/templates';
import { transactWrite } from '../db/transactWrite';
import { todayIn } from '../relativeDates';
import { digest, financeKey } from '../sponsorFinance/core';
import { readDealFinanceWorkflow } from '../sponsorFinance/dealFollowUps';
import { invoiceTaskId, invoiceTaskClaimKey } from '../sponsorFinance/invoiceTask';
import { getFinanceState } from '../sponsorFinance/repository';
import { selectedTaskDefinitions, templateCardProjection, templateLinkage } from '../templates/cardTemplateProjection';
import { countValuesError } from '../templates/repeatedTasks';
import type { Card, Task } from '../types';
import { sponsorPostAdoptionCardId } from './adoptedDealTasks';
import { deliverableTaskId, isSocialDeliverable } from './dealFollowUps';
import { SOW_SOP_ID } from './dealSowGate';
import { realDate } from './model';
import { isPaymentTiming, SOCIAL_POST_TEMPLATE_TYPE, SOW_REF } from './socialPostCard';

const rowKey = (key: string) => ({ PK: key, SK: key });
const open = (task: Task) => task.status === 'todo' || task.status === 'waiting';
const sorted = <T extends { id: string }>(rows: T[]) => rows.sort((a, b) => a.id.localeCompare(b.id));
const completeDate = (delivery: CrmRecord): string | undefined => {
  const value = delivery.publishedAt;
  if (realDate(value)) return value;
  const instant = new Date(String(value || ''));
  return Number.isFinite(instant.getTime()) ? todayIn('Europe/Berlin', instant) : undefined;
};
const active = (record: CrmRecord) => record.active !== false && !record.archivedAt && !record.withdrawnAt;
const fail = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });

function versionCheck(table: string, key: ReturnType<typeof rowKey>, version?: number): TransactionItem {
  return { ConditionCheck: version === undefined
    ? { TableName: table, Key: key, ConditionExpression: 'attribute_not_exists(PK)' }
    : { TableName: table, Key: key, ConditionExpression: '#version = :version',
      ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': version } } };
}

async function dealDeliveries(client: DynamoDBDocumentClient, dealId: string) {
  const rows = await readAllPages(client, (ExclusiveStartKey) => new ScanCommand({
    TableName: TABLE_SPONSOR_CRM, ConsistentRead: true, ExclusiveStartKey,
    FilterExpression: 'begins_with(PK, :prefix) AND dealId = :deal',
    ExpressionAttributeValues: { ':prefix': 'DELIVERABLE#', ':deal': dealId },
  }));
  return sorted(rows as CrmRecord[]);
}

async function subjectTasks(client: DynamoDBDocumentClient, dealId: string) {
  const rows = await readAllPages(client, (ExclusiveStartKey) => new ScanCommand({
    TableName: TABLE_TASKS, ConsistentRead: true, ExclusiveStartKey,
    FilterExpression: 'begins_with(PK, :prefix) AND subject.#type = :type AND subject.id = :deal',
    ExpressionAttributeNames: { '#type': 'type' },
    ExpressionAttributeValues: { ':prefix': 'TASK#', ':type': 'sponsor-deal', ':deal': dealId },
    ProjectionExpression: 'id',
  }));
  return sorted(await batchGetTasksConsistent(client, rows.map((row) => String(row.id))));
}

async function otherSponsorPostCards(client: DynamoDBDocumentClient, dealId: string, templateId: string) {
  return readAllPages(client, (ExclusiveStartKey) => new ScanCommand({
    TableName: TABLE_CARDS, ConsistentRead: true, ExclusiveStartKey,
    FilterExpression: 'begins_with(PK, :prefix) AND dealId = :deal AND templateId = :template',
    ExpressionAttributeValues: { ':prefix': 'CARD#', ':deal': dealId, ':template': templateId },
    ProjectionExpression: 'id',
  }));
}

function graphCycle(tasks: Task[]): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  function visit(id: string): boolean {
    if (visiting.has(id)) return true;
    if (visited.has(id)) return false;
    visiting.add(id);
    if ((byId.get(id)?.dependsOn || []).some(visit)) return true;
    visiting.delete(id);
    visited.add(id);
    return false;
  }
  return tasks.some(({ id }) => visit(id));
}

function financeClaimCheck(dealId: string, workflow: Awaited<ReturnType<typeof readDealFinanceWorkflow>>): TransactionItem {
  const key = rowKey(invoiceTaskClaimKey(dealId));
  if (!workflow) return versionCheck(TABLE_SPONSOR_CRM, key);
  return { ConditionCheck: {
    TableName: TABLE_SPONSOR_CRM, Key: key,
    ConditionExpression: 'taskId = :task AND '
      + (workflow.followUpTaskIds ? 'followUpTaskIds = :steps' : 'attribute_not_exists(followUpTaskIds)'),
    ExpressionAttributeValues: { ':task': workflow.taskId, ...(workflow.followUpTaskIds ? { ':steps': workflow.followUpTaskIds } : {}) },
  } };
}

function adoptionReplay(card: Card, dealId: string, reviewToken?: string) {
  if (!card.sponsorPostAdoption || card.dealId !== dealId) throw fail(409, 'The adoption Card identity is occupied');
  if (reviewToken && reviewToken !== card.sponsorPostAdoption.reviewToken) throw fail(409, 'The deal was adopted from a different preview');
  return { outcome: 'already-adopted', dealId, cardId: card.id, deliverableIds: card.sponsorPostAdoption.deliverableIds };
}

export async function adoptSponsorPost(
  client: DynamoDBDocumentClient, dealId: string, actorId: string, reviewToken?: string,
) {
  const cardId = sponsorPostAdoptionCardId(dealId);
  const existing = await getCardConsistent(client, cardId);
  if (existing) return adoptionReplay(existing, dealId, reviewToken);

  const deal = await getCrmRecord(client, 'deal', dealId);
  if (!deal) throw fail(404, 'Deal not found');
  if (!active(deal) || deal.status !== 'agreed') throw fail(422, 'Only active agreed sponsor deals can be adopted');
  const templateSummary = (await listTemplates(client)).find((candidate) => candidate.type === SOCIAL_POST_TEMPLATE_TYPE);
  const template = templateSummary && await getTemplate(client, templateSummary.id);
  if (!template || template.type !== SOCIAL_POST_TEMPLATE_TYPE) throw fail(422, 'The sponsor-post Template is unavailable');
  // Standard Card creation increments this counter, so a Card created
  // concurrently after the deal's Card scan invalidates adoption.
  const { cardCreateSeq } = template as typeof template & { cardCreateSeq?: number };
  const [organization, finance, workflow, deliveries, originalTasks, otherCards] = await Promise.all([
    deal.organizationId ? getCrmRecord(client, 'organization', String(deal.organizationId)) : null,
    getFinanceState(client, dealId),
    readDealFinanceWorkflow(client, dealId),
    dealDeliveries(client, dealId),
    subjectTasks(client, dealId),
    otherSponsorPostCards(client, dealId, template.id),
  ]);
  if (otherCards.length || !originalTasks.length || originalTasks.some((task) => task.cardId)) {
    const winner = await getCardConsistent(client, cardId);
    if (winner) return adoptionReplay(winner, dealId, reviewToken);
    if (otherCards.length) throw fail(409, 'A sponsor-post Card is already linked to this deal');
    if (!originalTasks.length) throw fail(422, 'The deal has no existing Tasks to adopt');
  }
  if (!organization || !active(organization)) throw fail(422, 'The deal needs an active company');
  const liveDeliveries = deliveries.filter(active);
  if (!liveDeliveries.length || liveDeliveries.some((delivery) => !isSocialDeliverable(delivery))) {
    throw fail(422, 'Adoption requires an existing social-only delivery workflow');
  }

  const blockers: string[] = [];
  if (originalTasks.some((task) => task.cardId || task.subject?.type !== 'sponsor-deal' || task.subject.id !== dealId)) {
    throw fail(409, 'A Task changed membership during the preview. Reload and retry.');
  }
  const byId = new Map(originalTasks.map((task) => [task.id, task]));
  const dates = liveDeliveries.map((delivery) =>
    (realDate(delivery.plannedPublicationDate) ? delivery.plannedPublicationDate : undefined) || completeDate(delivery));
  const distinctDates = [...new Set(dates)];
  const anchorDate = distinctDates.length === 1 ? distinctDates[0] : undefined;
  if (!anchorDate) blockers.push('The CRM deliveries need one shared recorded publication date');

  const unpublished = liveDeliveries.filter((delivery) => !completeDate(delivery));
  const timing = isPaymentTiming(deal.paymentTiming) ? deal.paymentTiming : null;
  const deliveryTaskIds = new Set(deliveries.map(({ id }) => deliverableTaskId(id)));
  const sowCandidates = originalTasks.filter((task) => !deliveryTaskIds.has(task.id)
    && (task.templateTaskRef === SOW_REF || task.instructionDocId === SOW_SOP_ID));
  const sow = sowCandidates.length === 1 ? sowCandidates[0] : undefined;
  if (sowCandidates.length > 1) blockers.push('More than one existing SoW Task needs review');
  const ids = workflow?.followUpTaskIds;
  const confirmation = ids && byId.get(ids['confirm-receipt']);
  const gate = timing === 'prepaid' ? 'payment' : sow || (timing === 'pay-after-publish' && organization.trusted !== true)
    ? 'sow' : timing === 'pay-after-publish' ? 'trusted' : 'historical';
  const gateTask = gate === 'payment' ? confirmation : gate === 'sow' ? sow : undefined;
  if (unpublished.length && gate === 'historical') blockers.push('Unpublished deliveries need recorded payment timing or an existing SoW Task');
  if (unpublished.length && (gate === 'payment' || gate === 'sow') && (!gateTask || gateTask.status === 'skipped')) {
    blockers.push(`Unpublished deliveries need a live existing ${gate === 'payment' ? 'payment confirmation' : 'SoW'} Task`);
  }
  if (unpublished.length && gate === 'sow' && sow?.status === 'done' && !deal.sowDocument) {
    blockers.push('The completed SoW Task needs signed proof recorded on the deal before unpublished work can be adopted');
  }

  const counts = { posts: liveDeliveries.length };
  const countError = countValuesError(template, counts);
  if (countError) throw fail(422, countError);
  const definitions = selectedTaskDefinitions(template, [], counts);
  const definitionByRef = new Map(definitions.map((definition) => [definition.refId, definition]));
  const refs = new Map<string, string>();
  const assignRef = (id: string | undefined, ref: string) => {
    if (!id || !byId.has(id)) return;
    if (!definitionByRef.has(ref)) blockers.push(`The Template is missing ${ref}`);
    else if (refs.has(id)) blockers.push(`Task ${id} maps to more than one Template role`);
    else refs.set(id, ref);
  };
  assignRef(sow?.id, SOW_REF);
  assignRef(workflow?.taskId || invoiceTaskId(dealId), 'finom-invoice');
  assignRef(ids?.['send-invoice'], 'send-invoice');
  assignRef(ids?.['check-payment'], 'payment-check');
  assignRef(ids?.['confirm-receipt'], 'payment-confirmation');
  assignRef(ids?.['book-fees'], 'bank-fees');

  const openPublications = new Set<string>();
  const deliveryViews = liveDeliveries.map((delivery, index) => {
    const task = byId.get(deliverableTaskId(delivery.id));
    if (task) {
      if (gate !== 'historical') {
        assignRef(task.id, `publish-after-${gate === 'payment' ? 'payment' : 'sow'}#${index + 1}`);
      }
    }
    const publishedOn = completeDate(delivery);
    if (publishedOn && task && open(task)) blockers.push(`Published delivery ${delivery.id} still has an open publication Task`);
    if (!publishedOn) {
      if (!task || !open(task)) blockers.push(`Unpublished delivery ${delivery.id} has no open publication Task`);
      if (task && open(task)) openPublications.add(task.id);
    }
    return {
      id: delivery.id, version: delivery.version, publishedOn: publishedOn || null,
      plannedPublicationDate: delivery.plannedPublicationDate || null, draftCardId: delivery.cardId || null,
      taskId: task?.id || null,
    };
  });

  const taskIdByRef = new Map([...refs].map(([id, ref]) => [ref, id]));
  const moved = originalTasks.map((task) => {
    const { subject: _subject, ...retained } = task;
    const ref = refs.get(task.id);
    if (task.templateTaskRef && ref !== task.templateTaskRef) blockers.push(`Task ${task.id} already has another Template ref`);
    const definition = ref ? definitionByRef.get(ref) : undefined;
    const requiredGate = openPublications.has(task.id) ? gateTask?.id : undefined;
    const nativePrerequisites = open(task) ? (definition?.dependsOn || []).flatMap((dependency) => {
      const id = taskIdByRef.get(dependency);
      if (!id && unpublished.length && gate === 'payment' && task.id === gateTask?.id) {
        blockers.push(`The payment confirmation is missing its existing ${dependency} prerequisite`);
      }
      return id ? [id] : [];
    }) : [];
    const addPrerequisites = [...new Set([...nativePrerequisites, ...(requiredGate ? [requiredGate] : [])])]
      .filter((id) => !task.dependsOn?.includes(id));
    return {
      ...retained, cardId, adoptedSponsorDealId: dealId,
      ...(requiredGate ? { adoptedPublicationGateTaskId: requiredGate } : {}),
      ...(definition ? { templateId: template.id, templateTaskRef: ref, templateTaskOrder: definition.order } : {}),
      ...(!task.proofRequirement && open(task) && definition?.proofRequirement
        ? { proofRequirement: definition.proofRequirement } : {}),
      ...(addPrerequisites.length ? { dependsOn: [...(task.dependsOn || []), ...addPrerequisites] } : {}),
    };
  });
  const externalIds = [...new Set(moved.flatMap(({ dependsOn }) => dependsOn || []).filter((id) => !byId.has(id)))].sort();
  const receiptChecks: TransactionItem[] = [];
  await Promise.all(externalIds.map(async (id) => {
    const linkKey = rowKey(`SPONSOR_FINANCE_LINK#${dealId}#transaction#${id}`);
    const receiptKey = rowKey(`BOOKKEEPING#${id}`);
    const [external, link, receipt] = await Promise.all([
      batchGetTasksConsistent(client, [id]),
      client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: linkKey, ConsistentRead: true })),
      client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: receiptKey, ConsistentRead: true })),
    ]);
    if (external.length || !link.Item || !receipt.Item) {
      blockers.push(`Prerequisite ${id} is outside this deal's Tasks and confirmed receipts`);
      return;
    }
    receiptChecks.push(versionCheck(TABLE_TASKS, rowKey(`TASK#${id}`)));
    for (const [table, key] of [[TABLE_SPONSOR_CRM, linkKey], [TABLE_BOOKKEEPING, receiptKey]] as const) {
      receiptChecks.push({ ConditionCheck: { TableName: table, Key: key, ConditionExpression: 'attribute_exists(PK)' } });
    }
  }));
  if (graphCycle(moved)) blockers.push('The planned Task prerequisites contain a cycle');
  if (6 + deliveries.length + receiptChecks.length + moved.length + Number(!moved.some(open)) > 100) {
    blockers.push('The workflow exceeds the atomic adoption limit');
  }
  const baseRef = (ref: string) => ref.split('#')[0];
  const kept = new Set([...refs.values()].map(baseRef));
  const exclusion = {
    refs: (template.taskDefinitions || []).map(({ refId }) => refId).filter((ref) => !kept.has(ref)).sort(),
    reason: 'Historical workflow: use the existing Tasks and CRM delivery records.',
  };
  const preview = {
    outcome: 'preview', dealId, cardId, dealVersion: deal.version, companyVersion: organization.version,
    template: { id: template.id, version: template.version, type: template.type },
    anchorDate: anchorDate || null, paymentTiming: timing, gate, gateTaskId: gateTask?.id || null,
    signedProofRecorded: Boolean(deal.sowDocument),
    finance: { version: finance?.version ?? null, invoiceLinkId: finance?.invoiceLinkId ?? null },
    deliverables: deliveryViews,
    tasks: moved.map((task) => ({
      id: task.id, version: task.version, status: task.status, date: task.date,
      ref: refs.get(task.id) || null, dependsOn: task.dependsOn || [],
      addedPrerequisites: (task.dependsOn || []).filter((id) => !byId.get(task.id)?.dependsOn?.includes(id)),
    })),
    retainedReceiptIds: externalIds,
    excludedTemplateRefs: exclusion.refs, createdTaskCount: 0,
    blockers: blockers.sort(),
  };
  const token = digest({ preview, workflow, deliveries: deliveries.map(({ id, version }) => ({ id, version })) });
  if (!reviewToken) return { ...preview, reviewToken: blockers.length ? null : token };
  if (blockers.length || !anchorDate || reviewToken !== token) throw fail(409, 'The reviewed preview is stale or blocked. Run a fresh preview.');

  const now = new Date().toISOString();
  const openCount = moved.filter(open).length;
  const activeCard = buildCard({
    ...templateCardProjection(template), ...templateLinkage(template, [], counts, [...refs.values()]),
    id: cardId, dealId, title: `${organization.displayName || deal.title || 'Sponsor'} — sponsored post`.slice(0, 200),
    ...(actorId ? { ownerId: actorId } : {}),
    anchorDate, stage: unpublished.length ? 'preparation' : 'after-event',
    excludedTemplateTasks: exclusion,
    cardLinks: [{ name: 'CRM deal and deliveries', url: `/sponsors/deals/${dealId}` }],
    sponsorPostAdoption: { reviewToken, deliverableIds: liveDeliveries.map(({ id }) => id),
      ...(gateTask && unpublished.length ? { gateTaskId: gateTask.id } : {}) },
  }, { taskCount: moved.length, openTaskCount: openCount || 1 });
  const { card, auditEvent } = openCount ? { card: activeCard, auditEvent: null }
    : applyCardAggregateDelta(activeCard, { taskCount: 0, openTaskCount: -1 }, {
      triggerTaskId: moved[0].id, triggerKind: 'sponsor-post-adopted', actorId,
    }, now);
  const items: TransactionItem[] = [
    putNew(TABLE_CARDS, cardKey(cardId), card as unknown as Record<string, unknown>).item,
    ...(auditEvent ? [putNew(TABLE_AUDIT_EVENTS, rowKey(`AUDIT_EVENT#${auditEvent.id}`),
      auditEvent as unknown as Record<string, unknown>).item] : []),
    { Update: {
      TableName: TABLE_TEMPLATES, Key: rowKey(`TEMPLATE#${template.id}`),
      UpdateExpression: 'ADD cardCreateSeq :one',
      ConditionExpression: '#version = :version AND '
        + (cardCreateSeq === undefined ? 'attribute_not_exists(cardCreateSeq)' : 'cardCreateSeq = :seq'),
      ExpressionAttributeNames: { '#version': 'version' },
      ExpressionAttributeValues: { ':one': 1, ':version': template.version,
        ...(cardCreateSeq === undefined ? {} : { ':seq': cardCreateSeq }) },
    } },
    versionCheck(TABLE_SPONSOR_CRM, rowKey(`DEAL#${dealId}`), deal.version),
    versionCheck(TABLE_SPONSOR_CRM, rowKey(`ORGANIZATION#${organization.id}`), organization.version),
    versionCheck(TABLE_SPONSOR_CRM, rowKey(financeKey(dealId)), finance?.version),
    financeClaimCheck(dealId, workflow),
    ...deliveries.map(({ id, version }) => versionCheck(TABLE_SPONSOR_CRM, rowKey(`DELIVERABLE#${id}`), version)),
    ...receiptChecks,
    ...moved.map((task) => putAtVersion(TABLE_TASKS, rowKey(`TASK#${task.id}`),
      withTaskOpenQueueKeys({ ...task, updatedAt: now, version: task.version + 1 }), task.version).item),
  ];
  if (items.length > 100) throw fail(409, 'The workflow exceeds the atomic adoption limit');
  try {
    await transactWrite(client, items);
  } catch (error) {
    if (['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((error as Error).name)) {
      const winner = await getCardConsistent(client, cardId);
      if (winner) return adoptionReplay(winner, dealId, reviewToken);
      throw fail(409, 'A reviewed record changed during adoption. Run a fresh preview.');
    }
    throw error;
  }
  return {
    ...preview, outcome: 'adopted', reviewToken,
    cardVersion: card.version,
    tasks: preview.tasks.map((task) => ({ ...task, reviewedVersion: task.version, version: task.version + 1 })),
  };
}

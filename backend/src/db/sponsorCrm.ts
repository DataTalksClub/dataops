import { deliverableCardId, planDeliverableFollowUp } from '../sponsorCrm/dealFollowUps';
import { planDealSowGate, type PublicationGate } from '../sponsorCrm/dealSowGate';
import { canonicalDealStatus, NEWSLETTER_CHANNELS } from '../sponsorCrm/model';
import { berlinToday } from '../relativeDates';
import { planDealFinanceFollowUps } from '../sponsorFinance/dealFollowUps';
import type { TransactionItem } from './plannedWrite';
import { transactWrite } from './transactWrite';
import { planAdoptedTaskWrites } from '../sponsorCrm/adoptedTaskWrites';

import { advanceForMaterialChange } from '../sponsorCrm/readiness';
import { createHash, randomUUID } from 'crypto';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, ScanCommand, TransactWriteCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { cleanItem } from './cleanItem';
import { TABLE_SPONSOR_CRM } from './tableNames';
import { usesLocalTransactionEmulation } from './client';
import { collectBoundedPages } from './boundedPagination';
import { ENTITY_TYPE_ATTRIBUTE, ENTITY_TYPE_INDEX, entityTypeOfPrefix, memoizedCrmType } from './sponsorCrmTypeIndex';

export type CrmRecord = Record<string, unknown> & { id: string; version: number; createdAt: string; updatedAt: string };
const key = (kind: string, id: string) => `${kind.toUpperCase()}#${id}`;
const compact = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
const clean = cleanItem<CrmRecord>;
// DynamoDB does not preserve map key order, so a record read back can list a
// nested object's keys differently from the value that was written. Replay
// checks compare a canonical form with object keys sorted.
const canonical = (value: unknown) => JSON.stringify(value, (_name, item) =>
  item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(name => [name, item[name]]))
    : item);
const sameStored = (existing: Record<string, unknown>, value: Record<string, unknown>) =>
  Object.keys(value).every(name => canonical(existing[name]) === canonical(value[name]));
const replayConflict = () => Object.assign(new Error('Idempotency key already used with different data'), { statusCode: 409 });
export const deterministicCrmId = (kind: string, sourceKey: string) => createHash('sha256').update(`${kind}:${sourceKey}`).digest('hex');
const stored = (kind: string, record: Record<string, unknown>) => ({ PK: key(kind, String(record.id)), SK: key(kind, String(record.id)), ...compact(record) });
const historyPut = (bookingId: string, event: Record<string, unknown>) => { const createdAt=new Date().toISOString(),id=`${createdAt}#${randomUUID()}`;return { Put:{TableName:TABLE_SPONSOR_CRM,Item:compact({PK:key('history',bookingId),SK:id,...event,id,bookingId,createdAt}),ConditionExpression:'attribute_not_exists(PK) AND attribute_not_exists(SK)'} }; };
export async function transact(client:DynamoDBDocumentClient, requested: any[]) {
  const items: any[] = await planAdoptedTaskWrites(client, requested);
  if (process.env.NODE_ENV !== 'test' || !usesLocalTransactionEmulation()) return client.send(new TransactWriteCommand({ TransactItems: items, ClientRequestToken: randomUUID() }));
  if (!process.env.SPONSOR_CRM_TEST_FAIL_AFTER || items.some((item) => item.ConditionCheck)) {
    return transactWrite(client, items, randomUUID());
  }
  // Dynalite used by this repository lacks TransactWriteItems. Production always
  // uses the command above; tests preserve conditional-write semantics locally.
  const before=[] as Array<{table: string; key:any;item?:Record<string,unknown>}>;
  for(const operation of items){const input=operation.Put||operation.Delete||operation.Update,keyValue=input.Key||{PK:input.Item.PK,SK:input.Item.SK};before.push({table:input.TableName,key:keyValue,item:(await client.send(new GetCommand({TableName:input.TableName,Key:keyValue}))).Item as Record<string,unknown>|undefined});}
  let applied=0;
  try{for(const item of items){if(item.Put)await client.send(new PutCommand(item.Put));else if(item.Delete)await client.send(new DeleteCommand(item.Delete));else if(item.Update)await client.send(new UpdateCommand(item.Update));applied++;if(Number(process.env.SPONSOR_CRM_TEST_FAIL_AFTER||0)===applied)throw new Error('Injected sponsor CRM transaction failure');}}
  catch(error){for(const snapshot of before.slice(0,applied).reverse()){if(snapshot.item)await client.send(new PutCommand({TableName:snapshot.table,Item:snapshot.item}));else await client.send(new DeleteCommand({TableName:snapshot.table,Key:snapshot.key}));}throw error;}
}

type CrmDependency = { kind: string; id: string; expectedVersion?: number };
function dependencies(kind: string, value: Record<string, unknown>): CrmDependency[] {
  const refs: CrmDependency[] = [];
  if (['contact', 'deal', 'deliverable', 'message'].includes(kind) && value.organizationId) {
    refs.push({ kind: 'organization', id: String(value.organizationId) });
  }
  if (kind === 'deliverable' && value.dealId) refs.push({ kind: 'deal', id: String(value.dealId) });
  if (['deal', 'deliverable', 'message'].includes(kind)) {
    for (const id of [value.primaryContactId, value.contactId, ...(Array.isArray(value.contactIds) ? value.contactIds : [])]) {
      if (id) refs.push({ kind: 'contact', id: String(id) });
    }
  }
  return refs;
}
function addedDependencies(kind: string, before: Record<string, unknown>, after: Record<string, unknown>) {
  const previous = new Set(dependencies(kind, before).map(ref => key(ref.kind, ref.id)));
  return dependencies(kind, after).filter(ref => !previous.has(key(ref.kind, ref.id)));
}

/** A dependency and its parent's version change commit together. Deletion
 * captures that version before its guard scan, so either the dependency wins
 * and invalidates deletion, or deletion wins and this existence check fails. */
export async function transactCrmDependencies(client: DynamoDBDocumentClient, items: any[], refs: CrmDependency[]) {
  const unique = new Map(refs.map(ref => [key(ref.kind, ref.id), ref]));
  const bumps = [...unique].map(([pk, { expectedVersion }]) => ({ Update: {
    TableName: TABLE_SPONSOR_CRM, Key: { PK: pk, SK: pk },
    UpdateExpression: 'ADD #version :one',
    ConditionExpression: expectedVersion === undefined ? 'attribute_exists(PK)' : '#version = :expected',
    ExpressionAttributeNames: { '#version': 'version' },
    ExpressionAttributeValues: { ':one': 1, ...(expectedVersion === undefined ? {} : { ':expected': expectedVersion }) },
  } }));
  if (items.length + bumps.length > 100) throw Object.assign(new Error('Too many CRM dependencies for one transaction'), { statusCode: 409 });
  try {
    return await transact(client, [...items, ...bumps]);
  } catch (error) {
    if (['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((error as Error).name)) {
      Object.assign(error as Error, { statusCode: 409 });
    }
    throw error;
  }
}

// Single-record reads stay strongly consistent: they feed version-checked
// updates and replay checks right after a conditional write, and a GetItem is
// one item, not a table, so the 2x costs next to nothing.
export async function getCrmRecord(client: DynamoDBDocumentClient, kind: string, id: string) {
  const k = key(kind, id);
  return clean((await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: k, SK: k }, ConsistentRead: true }))).Item as Record<string, unknown>);
}

// Listing a type is a Query on GSI-EntityType (see sponsorCrmTypeIndex.ts),
// which reads that type's rows only, memoized per invocation scope.
export { withCrmReadSnapshot } from './sponsorCrmTypeIndex';

// List reads are eventually consistent: a strongly consistent read costs twice
// the read units, and a list view tolerates a write that landed a moment ago
// showing up on the next load. Writes never decide on a list read alone; they
// are guarded by conditional expressions (version checks, domain/primary/
// schedule locks, attribute_not_exists). Only reads that guard a destructive
// operation ask for `consistent` (see hardDeleteCrmRecord). A GSI query is
// always eventually consistent.
type ScanOptions = { consistent?: boolean };

function scanCrmTable(client: DynamoDBDocumentClient, prefixes: readonly string[], options: ScanOptions = {}) {
  const values = Object.fromEntries(prefixes.map((prefix, index) => [`:p${index}`, prefix]));
  return collectBoundedPages<Record<string, unknown>>({
    loadPage: async (ExclusiveStartKey, abortSignal) => client.send(
      new ScanCommand({
        TableName: TABLE_SPONSOR_CRM,
        ...(options.consistent ? { ConsistentRead: true } : {}),
        FilterExpression: Object.keys(values).map((name) => `begins_with(PK, ${name})`).join(' OR '),
        ExpressionAttributeValues: values,
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }),
      { abortSignal },
    ),
  });
}

type TypeQuery = { filter?: { expression: string; values: Record<string, unknown> } };

function queryCrmType(client: DynamoDBDocumentClient, type: string, query: TypeQuery = {}) {
  return collectBoundedPages<Record<string, unknown>>({
    loadPage: async (ExclusiveStartKey, abortSignal) => client.send(
      new QueryCommand({
        TableName: TABLE_SPONSOR_CRM,
        IndexName: ENTITY_TYPE_INDEX,
        KeyConditionExpression: '#type = :type',
        ExpressionAttributeNames: { '#type': ENTITY_TYPE_ATTRIBUTE },
        ExpressionAttributeValues: { ':type': type, ...(query.filter?.values || {}) },
        ...(query.filter ? { FilterExpression: query.filter.expression } : {}),
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }),
      { abortSignal },
    ),
  });
}

/** Raw items of one indexed type, named by its PK prefix (`DEAL#`). */
export async function listCrmItems(client: DynamoDBDocumentClient, prefix: string): Promise<Record<string, unknown>[]> {
  const type = entityTypeOfPrefix(prefix);
  return [...await memoizedCrmType(type, () => queryCrmType(client, type))];
}

export async function listCrmRecords(client: DynamoDBDocumentClient, kind: string) {
  const items = await listCrmItems(client, `${kind.toUpperCase()}#`);
  return items.map(item => clean(item)!).sort((a, b) =>
    String(b.updatedAt).localeCompare(String(a.updatedAt)) ||
    a.id.localeCompare(b.id));
}

/**
 * Raw items of one indexed type that name a parent record: the type's
 * partition of the type index, filtered in storage to that parent. Reads that
 * type only, never the rest of the table, and returns only the matching rows.
 */
export function listCrmItemsOf(client: DynamoDBDocumentClient, prefix: string, attribute: 'organizationId' | 'dealId', id: string) {
  return queryCrmType(client, entityTypeOfPrefix(prefix), {
    filter: { expression: `${attribute} = :${attribute}`, values: { [`:${attribute}`]: id } },
  });
}

/** Ordered like listCrmRecords, so a scoped read agrees with the full list it replaces. */
async function listCrmRecordsOf(client: DynamoDBDocumentClient, kind: string, attribute: 'organizationId' | 'dealId', id: string) {
  const rows = await listCrmItemsOf(client, `${kind.toUpperCase()}#`, attribute, id);
  return rows.map(item => clean(item)!).sort((a, b) =>
    String(b.updatedAt).localeCompare(String(a.updatedAt)) ||
    a.id.localeCompare(b.id));
}

/** Deals of one organization, by id. */
export async function listOrganizationDeals(client: DynamoDBDocumentClient, organizationId: string) {
  return (await listCrmRecordsOf(client, 'deal', 'organizationId', organizationId)).sort((a, b) => a.id.localeCompare(b.id));
}

/** Contacts of one organization. */
export function listOrganizationContacts(client: DynamoDBDocumentClient, organizationId: string) {
  return listCrmRecordsOf(client, 'contact', 'organizationId', organizationId);
}

/**
 * The issues that may belong to one newsletter: those that name it, and those
 * that name no newsletter and are matched by sender. Issues of every other
 * newsletter are dropped in storage.
 */
export async function listNewsletterIssueCandidates(client: DynamoDBDocumentClient, newsletterId: string) {
  const rows = await queryCrmType(client, 'NEWSLETTER-ISSUE', { filter: {
    expression: 'newsletterId = :newsletterId OR attribute_not_exists(newsletterId) OR newsletterId = :none',
    values: { ':newsletterId': newsletterId, ':none': '' },
  } });
  return rows.map(item => clean(item)!).sort((a, b) =>
    String(b.updatedAt).localeCompare(String(a.updatedAt)) ||
    a.id.localeCompare(b.id));
}

/** Deliverables of one deal. */
export function listDealDeliverables(client: DynamoDBDocumentClient, dealId: string) {
  return listCrmRecordsOf(client, 'deliverable', 'dealId', dealId);
}

function messageTargetWrites(message: Record<string, unknown>) {
  const messageId = String(message.id);
  const sentAt = String(message.sentAt || message.createdAt || new Date().toISOString());
  const sk = `${sentAt}#${messageId}`;
  const targets: Array<{ type: 'organization' | 'contact' | 'deal'; id: string }> = [];

  if (message.organizationId) {
    targets.push({ type: 'organization', id: String(message.organizationId) });
  }
  if (message.contactId) {
    targets.push({ type: 'contact', id: String(message.contactId) });
  }
  if (message.dealId) {
    targets.push({ type: 'deal', id: String(message.dealId) });
  }

  return targets.map(target => {
    const targetItem = compact({
      PK: `MESSAGE_TARGET#${target.type}:${target.id}`,
      SK: sk,
      GSI1PK: `MESSAGE#${target.type}:${target.id}`,
      GSI1SK: sk,
      ...(target.type === 'contact' ? { GSI4PK: `MESSAGE#contact:${target.id}`, GSI4SK: sk } : {}),
      ...(target.type === 'deal' ? { GSI2PK: `MESSAGE#deal:${target.id}`, GSI2SK: sk } : {}),
      id: messageId,
      messageId,
      targetType: target.type,
      targetId: target.id,
      organizationId: message.organizationId,
      contactId: message.contactId,
      dealId: message.dealId,
      personEmail: message.personEmail,
      threadId: message.threadId,
      direction: message.direction,
      channel: message.channel,
      snippet: message.snippet,
      sentAt,
      sourceType: message.sourceType,
      createdAt: message.createdAt,
      updatedAt: message.updatedAt,
      version: message.version,
    });
    return { Put: { TableName: TABLE_SPONSOR_CRM, Item: targetItem } };
  });
}

export async function createCrmRecord(client: DynamoDBDocumentClient, kind: string, value: Record<string, unknown>) {
  const sourceKey = typeof value.sourceKey === 'string' ? value.sourceKey : '';
  const id = sourceKey ? deterministicCrmId(kind, sourceKey) : randomUUID();
  const now = new Date().toISOString();
  const item = compact({ PK: key(kind, id), SK: key(kind, id), ...value, id, version: 1, createdAt: now, updatedAt: now });
  try {
    await transactCrmDependencies(client, [
      { Put: { TableName: TABLE_SPONSOR_CRM, Item: item, ConditionExpression: 'attribute_not_exists(PK)' } },
      ...(kind === 'message' ? messageTargetWrites(item) : []),
    ], dependencies(kind, item));
    return { item: clean(item)!, duplicate: false };
  } catch (error) {
    if (!['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((error as Error).name) || !sourceKey) throw error;
    const existing = await getCrmRecord(client, kind, id);
    if (!existing) throw error;
    if (!sameStored(existing, value)) throw replayConflict();
    // Message and target indexes were committed together; replay must never
    // recreate an index for a target that has since been hard-deleted.
    return { item: existing!, duplicate: true };
  }
}

export async function updateCrmRecord(client: DynamoDBDocumentClient, kind: string, existing: CrmRecord, value: Record<string, unknown>): Promise<CrmRecord> {
  const now = new Date().toISOString(), next = compact({ ...existing, ...value, id: existing.id, createdAt: existing.createdAt, updatedAt: now, version: existing.version + 1 }) as CrmRecord;
  await transactCrmDependencies(client, [{ Put: { TableName: TABLE_SPONSOR_CRM, Item: stored(kind, next), ConditionExpression: '#version = :version', ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': existing.version } } }], addedDependencies(kind, existing, next));
  return next;
}

const deleteConflict = (message: string) => Object.assign(new Error(message), { statusCode: 409 });

/**
 * Delete only an unreferenced directory record and its own history/index rows.
 * Every guard runs before anything is written, so a dry-run preview answers
 * with the same status codes an apply would produce. An applied deletion
 * retains a `<KIND>_DELETE_AUDIT#` snapshot row (same convention as deals):
 * the record plus its history are gone, and the audit row is the only trace.
 */
export async function hardDeleteCrmRecord(
  client: DynamoDBDocumentClient,
  kind: 'organization' | 'contact',
  id: string,
  expectedVersion?: number,
  options: { dryRun?: boolean; actorId?: string } = {},
) {
  const pk = key(kind, id);
  const existing = (await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: { PK: pk, SK: pk }, ConsistentRead: true }))).Item;
  if (!existing) throw Object.assign(new Error('Not found'), { statusCode: 404 });
  if (expectedVersion !== undefined && expectedVersion !== existing.version) {
    throw deleteConflict('Record was changed; reload and retry');
  }
  // Include archived rows: archiving never removes a relationship. Fully
  // paginate and fail closed if a storage bound is exceeded. This guard stays
  // strongly consistent: a reference written a moment ago (a new deal, a note,
  // a touch) must block the delete, and an eventually consistent read could
  // miss it and drop the record out from under it.
  const rows = await scanCrmTable(client, [
    'ORGANIZATION#', 'CONTACT#', 'DEAL#', 'DELIVERABLE#',
    'HISTORY#', 'NOTE#', 'MESSAGE#', 'MESSAGE_TARGET#', 'DOMAIN#', 'PRIMARY#',
    'SPONSOR_OUTREACH_FOLLOWUP#',
  ], { consistent: true });
  const isKind = (row: Record<string, unknown>, prefix: string) => String(row.PK).startsWith(`${prefix}#`);
  if (kind === 'organization') {
    if (rows.some(row => isKind(row, 'DEAL') && row.organizationId === id)) {
      throw deleteConflict('Organization has deals, including archived deals');
    }
    if (rows.some(row => isKind(row, 'CONTACT') && row.organizationId === id)) {
      throw deleteConflict('Organization has linked contacts; hard-delete them first (archived contacts still count)');
    }
  } else if (rows.some(row => (isKind(row, 'DEAL') || isKind(row, 'DELIVERABLE')) &&
    (row.primaryContactId === id || row.contactId === id || (Array.isArray(row.contactIds) && row.contactIds.includes(id))))) {
    throw deleteConflict('Contact is primary or linked on a deal or deliverable, including archived records');
  }
  const historyPk = key('history', `${kind}:${id}`);
  const notePk = key('note', `${kind}:${id}`);
  const history = rows.filter(row => row.PK === historyPk);
  // Inline/imported notes have no reliable author provenance. Protect all
  // nonempty notes rather than guessing whether they were human-authored.
  if (String(existing.notes || '').trim() || rows.some(row => row.PK === notePk) ||
    history.some(row => String(row.note || row.body || '').trim())) {
    throw deleteConflict('Record has notes; hard delete is refused');
  }
  const emails = Array.isArray(existing.emails) ? existing.emails : [];
  const messageTargetPk = `MESSAGE_TARGET#${kind}:${id}`;
  if (history.some(row => row.action === 'touch') || rows.some(row => (isKind(row, 'MESSAGE') || row.PK === messageTargetPk) && row.sourceType === 'touch' &&
    (kind === 'organization' ? row.organizationId === id : row.contactId === id ||
      (row.organizationId === existing.organizationId && emails.includes(row.personEmail))))) {
    throw deleteConflict('Record has human-authored touches; hard delete is refused');
  }
  const indexes = rows.filter(row => row.PK === messageTargetPk || (kind === 'organization'
    ? (isKind(row, 'DOMAIN') && row.organizationId === id)
      || row.PK === key('primary', id)
      || (isKind(row, 'SPONSOR_OUTREACH_FOLLOWUP') && row.organizationId === id)
    : isKind(row, 'PRIMARY') && row.contactId === id));
  const owned = [existing, ...history, ...indexes];
  // Keep cleanup atomic; never leave a half-deleted record when history is
  // too large for DynamoDB's transaction limit. The delete-audit snapshot
  // row commits in the same transaction, so it counts against the limit.
  if (owned.length + 1 > 100) throw deleteConflict('Record history exceeds the atomic hard-delete limit');
  const result = {
    id,
    mode: options.dryRun ? 'dry-run' : 'applied',
    deleted: !options.dryRun,
    historyRows: history.length,
    indexRows: indexes.length,
    auditSnapshotRetained: !options.dryRun,
  };
  if (options.dryRun) return result;
  const auditId = `${new Date().toISOString()}#${randomUUID()}`;
  const auditItem = compact({
    PK: `${kind.toUpperCase()}_DELETE_AUDIT#${id}`,
    SK: auditId,
    entityKind: `${kind}-delete-audit`,
    entityId: id,
    actorId: options.actorId || 'unknown',
    deletedAt: new Date().toISOString(),
    snapshot: {
      record: clean(existing),
      historyRowKeys: history.map(row => ({ PK: row.PK, SK: row.SK })),
      indexRowKeys: indexes.map(row => ({ PK: row.PK, SK: row.SK })),
    },
  });
  await transact(client, [
    ...owned.map(row => ({ Delete: {
      TableName: TABLE_SPONSOR_CRM,
      Key: { PK: row.PK, SK: row.SK },
      ...(row === existing ? {
        ConditionExpression: '#version = :version',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':version': existing.version },
      } : indexes.includes(row) ? {
        ConditionExpression: row.PK === messageTargetPk ? 'targetId = :owner' : isKind(row, 'DOMAIN') ? 'organizationId = :owner' : 'contactId = :owner',
        ExpressionAttributeValues: { ':owner': row.PK === messageTargetPk || isKind(row, 'DOMAIN') ? id : row.contactId },
      } : {}),
    } })),
    { Put: { TableName: TABLE_SPONSOR_CRM, Item: auditItem, ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)' } },
  ]);
  return result;
}

function domainLock(domain: string, organizationId: string) {
  return { Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: key('domain', domain), SK: key('domain', domain), organizationId }, ConditionExpression: 'attribute_not_exists(PK) OR organizationId = :organizationId', ExpressionAttributeValues: { ':organizationId': organizationId } } };
}

export async function createOrganizationAtomic(client:DynamoDBDocumentClient,value:Record<string,unknown>,actorId:string){
  const sourceKey=typeof value.sourceKey==='string'?value.sourceKey:'',id=sourceKey?deterministicCrmId('organization',sourceKey):randomUUID(),now=new Date().toISOString(),item={...value,id,version:1,createdAt:now,updatedAt:now} as CrmRecord;
  const items:any[]=[{Put:{TableName:TABLE_SPONSOR_CRM,Item:stored('organization',item),ConditionExpression:'attribute_not_exists(PK)'}},historyPut(`organization:${id}`,{actorId,entityKind:'organization',entityId:id,action:'created'})];
  if (item.domain) items.push(domainLock(String(item.domain), id));
  try{await transact(client,items);return{item,duplicate:false};}
  catch(error){if(sourceKey){const existing=await getCrmRecord(client,'organization',id);if(existing){if(sameStored(existing,value))return{item:existing,duplicate:true};throw replayConflict();}}throw error;}
}

export async function updateOrganizationAtomic(client:DynamoDBDocumentClient,existing:CrmRecord,value:Record<string,unknown>,actorId:string,action='updated'){
  const next={...existing,...value,id:existing.id,createdAt:existing.createdAt,updatedAt:new Date().toISOString(),version:existing.version+1} as CrmRecord;
  if(value.archivedAt === null || (value.archivedAt === undefined && 'archivedAt' in value)) delete next.archivedAt;
  const items:any[]=[{Put:{TableName:TABLE_SPONSOR_CRM,Item:stored('organization',next),ConditionExpression:'#version=:version',ExpressionAttributeNames:{'#version':'version'},ExpressionAttributeValues:{':version':existing.version}}},historyPut(`organization:${existing.id}`,{actorId,entityKind:'organization',entityId:existing.id,action})];
  const previous=String(existing.domain||''),target=String(next.domain||'');
  if(target&&target!==previous)items.push(domainLock(target, existing.id));
  if(previous&&previous!==target)items.push({Delete:{TableName:TABLE_SPONSOR_CRM,Key:{PK:key('domain',previous),SK:key('domain',previous)},ConditionExpression:'organizationId=:organizationId',ExpressionAttributeValues:{':organizationId':existing.id}}});
  await transact(client,items);return next;
}

export async function createDealAtomic(
  client: DynamoDBDocumentClient, value: Record<string, unknown>, actorId: string, inlineDeliverable?: Record<string, unknown>,
) {
  const { historyNote, ...recordValue } = value;
  recordValue.status = canonicalDealStatus(recordValue.status);
  const sourceKey = typeof recordValue.sourceKey === 'string' ? recordValue.sourceKey : '';
  const id = sourceKey ? deterministicCrmId('deal', sourceKey) : randomUUID();
  const now = new Date().toISOString();
  const item: CrmRecord = { ...recordValue, id, version: 1, createdAt: now, updatedAt: now, active: recordValue.active !== false };
  try {
    const followUps = await planDealFinanceFollowUps(client, item, { actorId, fresh: true });
    const sow = await planDealSowGate(client, item, {
      actorId, enroll: item.status === 'agreed' && item.active !== false, fresh: true, deliverable: inlineDeliverable, financeSchedule: followUps.schedule,
    });
    const inline = inlineDeliverable ? await planNewDeliverable(client, {
      ...inlineDeliverable, sourceKey: inlineDeliverable.sourceKey || `deal-inline:${id}`, dealId: id,
      organizationId: item.organizationId, sourceType: 'portal',
    }, actorId, item, sow.gate) : null;
    const refs = inline ? [...dependencies('deal', item), ...dependencies('deliverable', inline.item).filter((ref) => ref.kind !== 'deal')]
      : dependencies('deal', item);
    await transactCrmDependencies(client, [
      { Put: { TableName: TABLE_SPONSOR_CRM, Item: stored('deal', item), ConditionExpression: 'attribute_not_exists(PK)' } },
      historyPut(id, { actorId, oldStatus: null, newStatus: item.status, note: typeof historyNote === 'string' ? historyNote.slice(0, 500) : 'Deal created' }),
      ...followUps.items,
      ...sow.items,
      ...(inline?.items || []),
    ], refs);
    return { item, duplicate: false };
  } catch (error) {
    if (sourceKey) {
      const existing = await getCrmRecord(client, 'deal', id);
      if (existing) {
        if (sameStored(existing, recordValue)) return { item: existing, duplicate: true };
        throw replayConflict();
      }
    }
    throw error;
  }
}

export async function updateDealAtomic(client: DynamoDBDocumentClient, existing: CrmRecord, value: Record<string, unknown>, actorId: string) {
  const { historyNote, ...changes } = value;
  if (changes.status !== undefined) changes.status = canonicalDealStatus(changes.status);
  const next = { ...existing, ...changes, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date().toISOString(), version: existing.version + 1 } as CrmRecord;
  if (changes.archivedAt === null || (changes.archivedAt === undefined && 'archivedAt' in changes)) delete next.archivedAt;
  if (next.status === 'agreed' && existing.status !== 'agreed' && !next.agreementDate) next.agreementDate = berlinToday(new Date(next.updatedAt));
  const items: TransactionItem[] = [{ Put: {
    TableName: TABLE_SPONSOR_CRM, Item: stored('deal', next), ConditionExpression: '#version = :version',
    ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': existing.version },
  } }];
  if (next.status !== existing.status) {
    items.push(historyPut(existing.id, { actorId, oldStatus: existing.status, newStatus: next.status, note: typeof historyNote === 'string' ? historyNote.slice(0, 500) : undefined }));
  } else if (Boolean(next.archivedAt) !== Boolean(existing.archivedAt)) {
    items.push(historyPut(existing.id, { actorId, entityKind: 'deal', entityId: existing.id, action: next.archivedAt ? 'archived' : 'unarchived' }));
  }
  const enteredAgreement = next.status === 'agreed' && canonicalDealStatus(existing.status) !== 'agreed';
  let financeSchedule;
  if (['status', 'agreementDate', 'title', 'amountEur', 'organizationId', 'archivedAt', 'active'].some((field) => next[field] !== existing[field])) {
    const followUps = await planDealFinanceFollowUps(client, next, {
      actorId, managedOnly: !enteredAgreement, preserveExisting: true,
    });
    financeSchedule = followUps.schedule;
    items.push(...followUps.items);
  }
  const termsChanged = next.paymentTiming !== existing.paymentTiming || next.organizationId !== existing.organizationId;
  items.push(...(await planDealSowGate(client, next, { actorId, enroll: enteredAgreement, termsChanged, financeSchedule })).items);
  await transactCrmDependencies(client, items, addedDependencies('deal', existing, next));
  return next;
}

async function planNewDeliverable(
  client: DynamoDBDocumentClient, value: Record<string, unknown>, actorId: string, deal?: CrmRecord, gate?: PublicationGate,
) {
  const sourceKey = typeof value.sourceKey === 'string' ? value.sourceKey : '';
  const id = sourceKey ? deterministicCrmId('deliverable', sourceKey) : randomUUID();
  const now = new Date().toISOString();
  const item: CrmRecord = { ...value, id, version: 1, createdAt: now, updatedAt: now, active: value.active !== false };
  const followUp = await planDeliverableFollowUp(client, item, { actorId, fresh: true, deal, gate });
  if (followUp.cardId) item.cardId = followUp.cardId;
  const items: TransactionItem[] = [
    { Put: { TableName: TABLE_SPONSOR_CRM, Item: stored('deliverable', item), ConditionExpression: 'attribute_not_exists(PK)' } },
    historyPut(`deliverable:${id}`, { actorId, entityKind: 'deliverable', entityId: id, action: 'created' }),
    ...followUp.items,
  ];
  if (item.scheduleEntryId) {
    const scheduleKey = key('schedule', String(item.scheduleEntryId));
    items.push({ Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: scheduleKey, SK: scheduleKey, deliverableId: id }, ConditionExpression: 'attribute_not_exists(PK)' } });
  }
  return { item, items };
}

export async function createDeliverableAtomic(client: DynamoDBDocumentClient, value: Record<string, unknown>, actorId: string) {
  const sourceKey = typeof value.sourceKey === 'string' ? value.sourceKey : '';
  try {
    const deal = await getCrmRecord(client, 'deal', String(value.dealId));
    if (!deal) throw Object.assign(new Error('Invalid deal reference'), { statusCode: 422 });
    const { item, items } = await planNewDeliverable(client, value, actorId, deal);
    // The publication plan used this version of the deal's terms.
    await transactCrmDependencies(client, items, [...dependencies('deliverable', item),
      { kind: 'deal', id: deal.id, expectedVersion: deal.version }]);
    return { item, duplicate: false };
  } catch (error) {
    if (sourceKey) {
      const existing = await getCrmRecord(client, 'deliverable', deterministicCrmId('deliverable', sourceKey));
      if (existing) {
        if (sameStored(existing, value)) return { item: existing, duplicate: true };
        throw replayConflict();
      }
    }
    throw error;
  }
}

export async function updateDeliverableAtomic(client: DynamoDBDocumentClient, existing: CrmRecord, value: Record<string, unknown>, actorId: string) {
  const next: CrmRecord = { ...existing, ...value, id: existing.id, createdAt: existing.createdAt, updatedAt: new Date().toISOString(), version: existing.version + 1 };
  const advanced = advanceForMaterialChange(existing, value);
  if (advanced) next.readiness = advanced;
  for (const name of ['cardId', 'newsletterIssueId']) if (next[name] === null) delete next[name];
  if (NEWSLETTER_CHANNELS.has(String(next.channel)) && next.cardId === deliverableCardId(existing.id)) delete next.cardId;
  const deal = await getCrmRecord(client, 'deal', String(next.dealId));
  if (!deal) throw Object.assign(new Error('Invalid deal reference'), { statusCode: 422 });
  const followUp = await planDeliverableFollowUp(client, next, { actorId, deal });
  if (followUp.cardId) next.cardId = followUp.cardId;
  const items: TransactionItem[] = [
    { Put: { TableName: TABLE_SPONSOR_CRM, Item: stored('deliverable', next), ConditionExpression: '#version = :version',
      ExpressionAttributeNames: { '#version': 'version' }, ExpressionAttributeValues: { ':version': existing.version } } },
    historyPut(`deliverable:${existing.id}`, { actorId, entityKind: 'deliverable', entityId: existing.id, action: 'updated' }),
    ...followUp.items,
  ];
  const previous = String(existing.scheduleEntryId || '');
  const target = String(next.scheduleEntryId || '');
  if (target && target !== previous) {
    const scheduleKey = key('schedule', target);
    items.push({ Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: scheduleKey, SK: scheduleKey, deliverableId: existing.id }, ConditionExpression: 'attribute_not_exists(PK)' } });
  }
  if (previous && previous !== target) {
    const scheduleKey = key('schedule', previous);
    items.push({ Delete: { TableName: TABLE_SPONSOR_CRM, Key: { PK: scheduleKey, SK: scheduleKey },
      ConditionExpression: 'deliverableId = :deliverableId', ExpressionAttributeValues: { ':deliverableId': existing.id } } });
  }
  await transactCrmDependencies(client, items, [...addedDependencies('deliverable', existing, next),
    { kind: 'deal', id: deal.id, expectedVersion: deal.version }]);
  return next;
}

export async function createContactAtomic(client:DynamoDBDocumentClient,value:Record<string,unknown>,actorId:string){
  const sourceKey=typeof value.sourceKey==='string'?value.sourceKey:'',id=sourceKey?deterministicCrmId('contact',sourceKey):randomUUID(),now=new Date().toISOString(),item={...value,id,version:1,createdAt:now,updatedAt:now} as CrmRecord;
  const items:any[]=[];
  if(value.primary)items.push({Put:{TableName:TABLE_SPONSOR_CRM,Item:{PK:key('primary',String(value.organizationId)),SK:key('primary',String(value.organizationId)),contactId:id},ConditionExpression:'attribute_not_exists(PK)'}});
  items.push({Put:{TableName:TABLE_SPONSOR_CRM,Item:stored('contact',item),ConditionExpression:'attribute_not_exists(PK)'}},historyPut(`contact:${id}`,{actorId,entityKind:'contact',entityId:id,action:'created'}));
  try{await transactCrmDependencies(client,items,dependencies('contact', item));return{item,duplicate:false};}catch(error){if(sourceKey){const existing=await getCrmRecord(client,'contact',id);if(existing){if(sameStored(existing,value))return{item:existing,duplicate:true};throw replayConflict();}}throw error;}
}

export async function updateContactAtomic(client:DynamoDBDocumentClient,existing:CrmRecord,value:Record<string,unknown>,actorId:string,action='updated'){
  const next={...existing,...value,id:existing.id,createdAt:existing.createdAt,updatedAt:new Date().toISOString(),version:existing.version+1} as CrmRecord,oldPrimary=!!existing.primary,newPrimary=!!next.primary,oldOrg=String(existing.organizationId),newOrg=String(next.organizationId);
  if(value.archivedAt === null || (value.archivedAt === undefined && 'archivedAt' in value)) delete next.archivedAt;
  const items:any[]=[{Put:{TableName:TABLE_SPONSOR_CRM,Item:stored('contact',next),ConditionExpression:'#version=:version',ExpressionAttributeNames:{'#version':'version'},ExpressionAttributeValues:{':version':existing.version}}},historyPut(`contact:${existing.id}`,{actorId,entityKind:'contact',entityId:existing.id,action})];
  if(newPrimary&&(!oldPrimary||oldOrg!==newOrg))items.push({Put:{TableName:TABLE_SPONSOR_CRM,Item:{PK:key('primary',newOrg),SK:key('primary',newOrg),contactId:existing.id},ConditionExpression:'attribute_not_exists(PK)'}});
  if(oldPrimary&&(!newPrimary||oldOrg!==newOrg))items.push({Delete:{TableName:TABLE_SPONSOR_CRM,Key:{PK:key('primary',oldOrg),SK:key('primary',oldOrg)},ConditionExpression:'contactId=:contactId',ExpressionAttributeValues:{':contactId':existing.id}}});
  await transactCrmDependencies(client,items,addedDependencies('contact', existing, next));return next;
}

export async function appendBookingHistory(client: DynamoDBDocumentClient, bookingId: string, event: Record<string, unknown>) {
  const id = `${new Date().toISOString()}#${randomUUID()}`;
  const match = /^(organization|contact):(.+)$/.exec(bookingId);
  await transactCrmDependencies(client, [{ Put: { TableName: TABLE_SPONSOR_CRM, Item: { PK: key('history', bookingId), SK: id, ...event, id, bookingId, createdAt: new Date().toISOString() }, ConditionExpression: 'attribute_not_exists(PK) AND attribute_not_exists(SK)' } }], match ? [{ kind: match[1], id: match[2] }] : []);
}
export const appendCrmAudit = (client: DynamoDBDocumentClient, kind: string, id: string, actorId: string, action: string) => appendBookingHistory(client, `${kind}:${id}`, { actorId, entityKind: kind, entityId: id, action });
/**
 * Every row of one partition, e.g. one record's history (`HISTORY#<id>`).
 * A Query on the base table key reads only that partition; it replaced a
 * full-table Scan filtered to the PK, which also read just the first 1 MB
 * page of the table and could miss history entirely once the table grew.
 */
export function queryCrmPartition(client: DynamoDBDocumentClient, pk: string) {
  return collectBoundedPages<Record<string, unknown>>({
    loadPage: (ExclusiveStartKey, abortSignal) => client.send(
      new QueryCommand({
        TableName: TABLE_SPONSOR_CRM,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': pk },
        ...(ExclusiveStartKey ? { ExclusiveStartKey } : {}),
      }),
      { abortSignal },
    ),
  });
}

export async function listBookingHistory(client: DynamoDBDocumentClient, bookingId: string) {
  const rows = await queryCrmPartition(client, key('history', bookingId));
  return rows.map(({ PK, SK, ...item }) => item).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
}

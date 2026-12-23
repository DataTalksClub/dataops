import { randomUUID } from 'crypto';
import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
} from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { decodeFields, encodeFields } from '../secrets/cipher';
import type { SecretCipher } from '../secrets/cipher';
import { assertStorable } from '../secrets/fields';
import { TABLE_AUDIT_EVENTS, TABLE_SECRETS } from './tableNames';

/**
 * The team secrets store. One dedicated table; a single partition holds every
 * named secret, so listing is a Query rather than a Scan. The item keeps the
 * encrypted field payload (`data`) plus plain metadata: the field NAMES stay
 * readable so a list never has to decrypt anything, and values exist only
 * inside the ciphertext.
 */

const PARTITION = 'SECRETS';

/** How long an access-audit event is retained before TTL removal. */
const AUDIT_TTL_DAYS = 365;

export interface SecretMeta {
  name: string;
  /** Field names only — never values. */
  fields: string[];
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

export type SecretRecord = Omit<SecretMeta, 'fields'> & { fields: Record<string, string> };

export type SecretAccessAction = 'list' | 'read' | 'write' | 'delete' | 'usage';

/** Where a secret read came from. Only these labels are ever stored. */
export type SecretClient = 'cli' | 'portal' | 'runtime' | 'api';

/** The day runtime (backend Lambda) reads started being recorded. */
export const RUNTIME_TRACKING_SINCE = '2026-12-23';

/** Optional context a read passes along; metadata only, never values. */
export interface SecretReadContext {
  client?: SecretClient;
  /** Field names the caller asked for; narrowed to names the secret really has. */
  fields?: string[];
  actorName?: string;
}

function secretKey(name: string): { PK: string; SK: string } {
  return { PK: PARTITION, SK: `SECRET#${name}` };
}

function toMeta(item: Record<string, unknown>): SecretMeta {
  return {
    name: item.name as string,
    fields: (item.fieldNames as string[]) || [],
    createdAt: item.createdAt as string,
    createdBy: item.createdBy as string,
    updatedAt: item.updatedAt as string,
    updatedBy: item.updatedBy as string,
  };
}

/**
 * Create or replace a secret. Replacement is whole-secret: `set` writes the
 * complete field set, so removing a field is a set without it.
 */
export async function putSecret(
  client: DynamoDBDocumentClient,
  cipher: SecretCipher,
  input: { name: string; fields: Record<string, string>; actorId: string },
): Promise<SecretMeta> {
  const now = new Date().toISOString();
  const existing = await client.send(new GetCommand({
    TableName: TABLE_SECRETS,
    Key: secretKey(input.name),
    ProjectionExpression: 'createdAt, createdBy',
  }));
  const createdAt = (existing.Item?.createdAt as string) || now;
  const createdBy = (existing.Item?.createdBy as string) || input.actorId;
  const data = await cipher.encrypt(input.name, encodeFields(input.fields));
  const meta: SecretMeta = {
    name: input.name,
    fields: Object.keys(input.fields).sort(),
    createdAt,
    createdBy,
    updatedAt: now,
    updatedBy: input.actorId,
  };
  await client.send(new PutCommand({
    TableName: TABLE_SECRETS,
    Item: { ...secretKey(input.name), ...meta, fieldNames: meta.fields, data },
  }));
  await recordSecretAccess(client, { action: 'write', actorId: input.actorId, secretName: input.name, fields: meta.fields });
  return meta;
}

export type SecretWriteResult =
  | { ok: true; meta: SecretMeta }
  | { ok: false; reason: 'exists' | 'missing' | 'changed' };

/**
 * The web form's write: `create` refuses a name that is already taken, and
 * `update` merges the given fields into the stored ones, keeping any field
 * that is not named. Both land in the same item, cipher and audit trail as
 * `putSecret`, so `dataops secrets get` reads the result.
 */
export async function writeSecretFields(
  client: DynamoDBDocumentClient,
  cipher: SecretCipher,
  input: { name: string; fields: Record<string, string>; actorId: string; mode: 'create' | 'update' },
): Promise<SecretWriteResult> {
  const now = new Date().toISOString();
  const existing = await client.send(new GetCommand({ TableName: TABLE_SECRETS, Key: secretKey(input.name) }));
  if (input.mode === 'create' && existing.Item) return { ok: false, reason: 'exists' };
  if (input.mode === 'update' && !existing.Item) return { ok: false, reason: 'missing' };
  const fields = existing.Item
    ? { ...decodeFields(await cipher.decrypt(input.name, existing.Item.data as string)), ...input.fields }
    : input.fields;
  assertStorable(fields);
  const data = await cipher.encrypt(input.name, encodeFields(fields));
  const meta: SecretMeta = {
    name: input.name,
    fields: Object.keys(fields).sort(),
    createdAt: (existing.Item?.createdAt as string) || now,
    createdBy: (existing.Item?.createdBy as string) || input.actorId,
    updatedAt: now,
    updatedBy: input.actorId,
  };
  try {
    await client.send(new PutCommand({
      TableName: TABLE_SECRETS,
      Item: { ...secretKey(input.name), ...meta, fieldNames: meta.fields, data },
      // Nobody else created or rewrote the secret between the read and this put.
      ...(existing.Item
        ? { ConditionExpression: 'updatedAt = :seen', ExpressionAttributeValues: { ':seen': existing.Item.updatedAt } }
        : { ConditionExpression: 'attribute_not_exists(PK)' }),
    }));
  } catch (error) {
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException') {
      return { ok: false, reason: input.mode === 'create' ? 'exists' : 'changed' };
    }
    throw error;
  }
  await recordSecretAccess(client, { action: 'write', actorId: input.actorId, secretName: input.name, fields: Object.keys(input.fields).sort() });
  return { ok: true, meta };
}

/** Read and decrypt one secret, or null when the name is unknown. */
export async function getSecret(
  client: DynamoDBDocumentClient,
  cipher: SecretCipher,
  name: string,
  actorId: string,
  context: SecretReadContext = {},
): Promise<SecretRecord | null> {
  const result = await client.send(new GetCommand({
    TableName: TABLE_SECRETS,
    Key: secretKey(name),
  }));
  if (!result.Item) return null;
  const fields = decodeFields(await cipher.decrypt(name, result.Item.data as string));
  const stored = Object.keys(fields).sort();
  const asked = (context.fields || []).filter((field) => stored.includes(field));
  // An audit failure must never withhold a value the caller is entitled to,
  // but it must not vanish either: it is logged loudly instead.
  try {
    await recordSecretAccess(client, {
      action: 'read',
      actorId,
      secretName: name,
      fields: asked.length ? [...new Set(asked)].sort() : stored,
      client: context.client || 'api',
      ...(context.actorName ? { actorName: context.actorName } : {}),
    });
  } catch (error) {
    logDroppedAudit(name, actorId, context.client || 'api', error);
  }
  return { ...toMeta(result.Item), fields };
}

/** A read was served but its audit row could not be written. Metadata only. */
export function logDroppedAudit(secretName: string, actorId: string, client: string, error: unknown): void {
  console.error(JSON.stringify({
    event: 'secret_audit_dropped',
    secretName,
    actorId,
    client,
    at: new Date().toISOString(),
    error: error instanceof Error ? error.name : 'unknown',
  }));
}

/** Every stored secret's metadata, by name. Values are never involved. */
export async function listSecrets(client: DynamoDBDocumentClient): Promise<SecretMeta[]> {
  const metas: SecretMeta[] = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_SECRETS,
      KeyConditionExpression: '#pk = :pk',
      ExpressionAttributeNames: { '#pk': 'PK' },
      ExpressionAttributeValues: { ':pk': PARTITION },
      ExclusiveStartKey: startKey,
    }));
    for (const item of page.Items || []) metas.push(toMeta(item));
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  metas.sort((left, right) => left.name.localeCompare(right.name));
  return metas;
}

/** Remove a secret; true when it existed. */
export async function deleteSecret(
  client: DynamoDBDocumentClient,
  name: string,
  actorId: string,
): Promise<boolean> {
  const existing = await client.send(new GetCommand({
    TableName: TABLE_SECRETS,
    Key: secretKey(name),
    ProjectionExpression: 'PK',
  }));
  if (!existing.Item) return false;
  await client.send(new DeleteCommand({ TableName: TABLE_SECRETS, Key: secretKey(name) }));
  await recordSecretAccess(client, { action: 'delete', actorId, secretName: name });
  return true;
}

/**
 * One audit row per store access in the shared audit-events table: who, when,
 * which secret, which action, and — for writes — which field names. Values
 * are never passed here and never leave the ciphertext.
 */
export async function recordSecretAccess(
  client: DynamoDBDocumentClient,
  event: {
    action: SecretAccessAction;
    actorId: string;
    secretName?: string;
    fields?: string[];
    client?: SecretClient;
    actorName?: string;
  },
): Promise<void> {
  const at = new Date().toISOString();
  const partition = event.secretName ? `AUDIT#SECRET#${event.secretName}` : 'AUDIT#SECRETS';
  await client.send(new PutCommand({
    TableName: TABLE_AUDIT_EVENTS,
    Item: {
      PK: partition,
      SK: `${at}#${randomUUID()}`,
      action: event.action,
      actorId: event.actorId,
      ...(event.secretName ? { secretName: event.secretName } : {}),
      ...(event.fields ? { fields: event.fields } : {}),
      ...(event.client ? { client: event.client } : {}),
      ...(event.actorName ? { actorName: event.actorName } : {}),
      createdAt: at,
      expiresAt: Math.floor(Date.now() / 1000) + AUDIT_TTL_DAYS * 86400,
    },
  }));
}

/** Access history for one secret, newest first. */
export async function listSecretAccess(
  client: DynamoDBDocumentClient,
  name: string,
): Promise<Array<Record<string, unknown>>> {
  const events: Array<Record<string, unknown>> = [];
  let startKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new QueryCommand({
      TableName: TABLE_AUDIT_EVENTS,
      KeyConditionExpression: '#pk = :pk',
      ExpressionAttributeNames: { '#pk': 'PK' },
      ExpressionAttributeValues: { ':pk': `AUDIT#SECRET#${name}` },
      ScanIndexForward: false,
      ExclusiveStartKey: startKey,
    }));
    for (const item of page.Items || []) {
      events.push({
        action: item.action,
        actorId: item.actorId,
        secretName: item.secretName,
        ...(item.fields ? { fields: item.fields } : {}),
        ...(item.client ? { client: item.client } : {}),
        ...(item.actorName ? { actorName: item.actorName } : {}),
        at: item.createdAt,
      });
    }
    startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
  } while (startKey);
  return events;
}


export interface SecretUsage {
  name: string;
  fields: string[];
  updatedAt: string;
  lastAccessedAt: string | null;
  lastAccessedBy: string | null;
  lastClient: string | null;
  accessesInWindow: number;
  accessesTotal: number;
  /** No recorded read inside the window (never-read secrets included). */
  stale: boolean;
}

export interface SecretUsageReport {
  days: number;
  since: string;
  /** Reads by the backend itself are only recorded from this day on. */
  runtimeTrackingSince: string;
  windowCoversUntrackedRuntime: boolean;
  secrets: SecretUsage[];
}

/**
 * Per-secret read history rolled up for periodic review. Read-only: it never
 * touches a secret, and values never enter it. Counts cover the audit
 * retention (one year), so "total" is the total still on record.
 */
export async function secretUsageReport(
  client: DynamoDBDocumentClient,
  days: number,
  now: Date = new Date(),
): Promise<SecretUsageReport> {
  const since = new Date(now.getTime() - days * 86400_000).toISOString();
  const metas = await listSecrets(client);
  const usage: SecretUsage[] = [];
  for (let i = 0; i < metas.length; i += 10) {
    usage.push(...await Promise.all(metas.slice(i, i + 10).map(async (meta): Promise<SecretUsage> => {
      let total = 0;
      let inWindow = 0;
      let last: Record<string, unknown> | null = null;
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await client.send(new QueryCommand({
          TableName: TABLE_AUDIT_EVENTS,
          KeyConditionExpression: '#pk = :pk',
          ExpressionAttributeNames: { '#pk': 'PK' },
          ExpressionAttributeValues: { ':pk': `AUDIT#SECRET#${meta.name}` },
          ExclusiveStartKey: startKey,
        }));
        for (const item of page.Items || []) {
          if (item.action !== 'read') continue;
          total += 1;
          const at = item.createdAt as string;
          if (at >= since) inWindow += 1;
          if (!last || at > (last.createdAt as string)) last = item;
        }
        startKey = page.LastEvaluatedKey as Record<string, unknown> | undefined;
      } while (startKey);
      return {
        name: meta.name,
        fields: meta.fields,
        updatedAt: meta.updatedAt,
        lastAccessedAt: last ? last.createdAt as string : null,
        lastAccessedBy: last ? ((last.actorName || last.actorId) as string) : null,
        lastClient: last ? ((last.client as string) || null) : null,
        accessesInWindow: inWindow,
        accessesTotal: total,
        stale: inWindow === 0,
      };
    })));
  }
  // Stale first; within each group, least recently used first (never-read on top).
  usage.sort((a, b) => Number(b.stale) - Number(a.stale)
    || (a.lastAccessedAt || '').localeCompare(b.lastAccessedAt || '')
    || a.name.localeCompare(b.name));
  return {
    days,
    since,
    runtimeTrackingSince: RUNTIME_TRACKING_SINCE,
    windowCoversUntrackedRuntime: since < `${RUNTIME_TRACKING_SINCE}T00:00:00.000Z`,
    secrets: usage,
  };
}

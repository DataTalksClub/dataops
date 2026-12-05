/**
 * Persistence for the secret viewer: passkeys, single-use ceremony challenges,
 * enrollment codes, rate-limit counters, and the append-only reveal audit log.
 *
 * - Passkeys live beside the secrets they unlock, in the secrets table, under
 *   their own partition (`VIEWER#<userId>`); listing secrets queries only the
 *   `SECRETS` partition, so they never mix. Only public keys are stored.
 * - Challenges, enrollment codes and counters are short-lived items in the
 *   sessions table and expire through its `ttl` attribute. Challenges and codes
 *   are stored by hash and deleted when used, so each works exactly once. A
 *   setup code is used up only when its passkey is saved, so a cancelled or
 *   failed passkey prompt on the phone leaves the code usable for a retry.
 * - The audit log is written with conditional puts and has no update or
 *   delete path, and no TTL: entries are permanent. It never holds a value.
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DeleteCommand, GetCommand, PutCommand, QueryCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { TABLE_AUDIT_EVENTS, TABLE_SECRETS, TABLE_SESSIONS } from '../db/tableNames';
import type { StoredCredential } from './webauthn';

const AUDIT_PARTITION = 'AUDIT#SECRET_VIEWER';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('base64url');
}

export function randomChallenge(): string {
  return randomBytes(32).toString('base64url');
}

// ── Passkeys ────────────────────────────────────────────────────────────────

export interface Passkey extends StoredCredential {
  label: string;
  createdAt: string;
  lastUsedAt?: string;
}

export async function listPasskeys(client: DynamoDBDocumentClient, userId: string): Promise<Passkey[]> {
  const result = await client.send(new QueryCommand({
    TableName: TABLE_SECRETS,
    KeyConditionExpression: '#pk = :pk AND begins_with(#sk, :sk)',
    ExpressionAttributeNames: { '#pk': 'PK', '#sk': 'SK' },
    ExpressionAttributeValues: { ':pk': `VIEWER#${userId}`, ':sk': 'PASSKEY#' },
  }));
  return (result.Items || []).map((item) => ({
    credentialId: item.credentialId as string,
    alg: item.alg as number,
    jwk: item.jwk as Record<string, string>,
    signCount: Number(item.signCount) || 0,
    label: item.label as string,
    createdAt: item.createdAt as string,
    ...(item.lastUsedAt ? { lastUsedAt: item.lastUsedAt as string } : {}),
  }));
}

export async function addPasskey(client: DynamoDBDocumentClient, userId: string, passkey: Passkey): Promise<void> {
  await client.send(new PutCommand({
    TableName: TABLE_SECRETS,
    Item: { PK: `VIEWER#${userId}`, SK: `PASSKEY#${passkey.credentialId}`, ...passkey },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));
}

/** Persist the new counter; the condition rejects a concurrent replay. */
export async function recordPasskeyUse(
  client: DynamoDBDocumentClient,
  userId: string,
  credentialId: string,
  previousCount: number,
  signCount: number,
  at: string,
): Promise<void> {
  await client.send(new UpdateCommand({
    TableName: TABLE_SECRETS,
    Key: { PK: `VIEWER#${userId}`, SK: `PASSKEY#${credentialId}` },
    UpdateExpression: 'SET signCount = :next, lastUsedAt = :at',
    ConditionExpression: 'attribute_exists(PK) AND signCount = :previous',
    ExpressionAttributeValues: { ':next': signCount, ':previous': previousCount, ':at': at },
  }));
}

// ── Challenges ──────────────────────────────────────────────────────────────

export type ChallengePurpose = 'register' | 'reveal' | 'write';

export interface Challenge {
  purpose: ChallengePurpose;
  userId: string;
  sessionHash: string;
  secretName?: string;
  /** For `register`: the setup code this ceremony will use up once it succeeds. */
  enrollmentKey?: string;
  expiresAt: string;
}

export function sessionHash(sessionToken: string): string {
  return sha256(`session:${sessionToken}`);
}

export async function storeChallenge(
  client: DynamoDBDocumentClient,
  challenge: string,
  record: Challenge,
): Promise<void> {
  const key = `SVCHALLENGE#${sha256(challenge)}`;
  await client.send(new PutCommand({
    TableName: TABLE_SESSIONS,
    Item: { PK: key, SK: key, ...record, ttl: Math.ceil(Date.parse(record.expiresAt) / 1000) + 60 },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));
}

/** Delete and return a challenge: whatever happens next, it cannot be reused. */
export async function consumeChallenge(client: DynamoDBDocumentClient, challenge: string): Promise<Challenge | null> {
  const key = `SVCHALLENGE#${sha256(challenge)}`;
  const result = await client.send(new DeleteCommand({
    TableName: TABLE_SESSIONS,
    Key: { PK: key, SK: key },
    ReturnValues: 'ALL_OLD',
  }));
  if (!result.Attributes) return null;
  const item = result.Attributes;
  return {
    purpose: item.purpose as ChallengePurpose,
    userId: item.userId as string,
    sessionHash: item.sessionHash as string,
    ...(item.secretName ? { secretName: item.secretName as string } : {}),
    ...(item.enrollmentKey ? { enrollmentKey: item.enrollmentKey as string } : {}),
    expiresAt: item.expiresAt as string,
  };
}

// ── Enrollment codes ────────────────────────────────────────────────────────

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

/** Eight unambiguous characters shown as `XXXX-XXXX`. */
export function newEnrollmentCode(): string {
  const bytes = randomBytes(8);
  const chars = Array.from(bytes, (byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join('');
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function normalizeEnrollmentCode(code: string): string {
  return code.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function enrollmentCodeKey(code: string): string {
  return `SVENROLL#${sha256(normalizeEnrollmentCode(code))}`;
}

export interface EnrollmentCode {
  key: string;
  userId: string;
  createdBy: string;
  expiresAt: string;
}

export async function storeEnrollmentCode(
  client: DynamoDBDocumentClient,
  code: string,
  record: { userId: string; createdBy: string; expiresAt: string },
): Promise<void> {
  const key = enrollmentCodeKey(code);
  await client.send(new PutCommand({
    TableName: TABLE_SESSIONS,
    Item: { PK: key, SK: key, ...record, ttl: Math.ceil(Date.parse(record.expiresAt) / 1000) + 60 },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));
}

/** Look a code up without using it; expired codes are still returned until TTL removes them. */
export async function findEnrollmentCode(client: DynamoDBDocumentClient, code: string): Promise<EnrollmentCode | null> {
  const key = enrollmentCodeKey(code);
  const result = await client.send(new GetCommand({ TableName: TABLE_SESSIONS, Key: { PK: key, SK: key }, ConsistentRead: true }));
  if (!result.Item) return null;
  return {
    key,
    userId: result.Item.userId as string,
    createdBy: result.Item.createdBy as string,
    expiresAt: result.Item.expiresAt as string,
  };
}

/** Use a code up; false when another ceremony already did. */
export async function consumeEnrollmentCode(client: DynamoDBDocumentClient, key: string): Promise<boolean> {
  try {
    await client.send(new DeleteCommand({
      TableName: TABLE_SESSIONS,
      Key: { PK: key, SK: key },
      ConditionExpression: 'attribute_exists(PK)',
    }));
    return true;
  } catch (error) {
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

// ── Rate limits ─────────────────────────────────────────────────────────────

/**
 * Count one attempt in a fixed window; false once the budget is spent. The
 * counter is shared by every Lambda instance because it lives in DynamoDB.
 */
export async function takeRateLimit(
  client: DynamoDBDocumentClient,
  bucket: string,
  limit: number,
  windowSeconds: number,
  now: Date,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  const nowSeconds = Math.floor(now.getTime() / 1000);
  const windowStart = nowSeconds - (nowSeconds % windowSeconds);
  const key = `SVRATE#${bucket}#${windowStart}`;
  const result = await client.send(new UpdateCommand({
    TableName: TABLE_SESSIONS,
    Key: { PK: key, SK: key },
    UpdateExpression: 'ADD attempts :one SET #ttl = if_not_exists(#ttl, :ttl)',
    ExpressionAttributeNames: { '#ttl': 'ttl' },
    ExpressionAttributeValues: { ':one': 1, ':ttl': windowStart + windowSeconds + 60 },
    ReturnValues: 'UPDATED_NEW',
  }));
  const attempts = Number(result.Attributes?.attempts) || 0;
  return { allowed: attempts <= limit, retryAfterSeconds: windowStart + windowSeconds - nowSeconds };
}

// ── Audit log ───────────────────────────────────────────────────────────────

export type ViewerAuditAction =
  | 'reveal'
  | 'reveal_denied'
  | 'secret_created'
  | 'secret_updated'
  | 'write_denied'
  | 'passkey_added'
  | 'enrollment_code_created';

export interface ViewerAuditEntry {
  action: ViewerAuditAction;
  actorId: string;
  actorName: string;
  /** The secret's name for reveals; never a value. */
  secretName?: string;
  /** Why a reveal or write was refused, in plain words; never a value. */
  reason?: string;
  /** Field names a write set; never values. */
  fields?: string[];
  passkeyLabel?: string;
  ip: string;
  userAgent: string;
  at: string;
}

export async function appendAudit(client: DynamoDBDocumentClient, entry: ViewerAuditEntry): Promise<void> {
  await client.send(new PutCommand({
    TableName: TABLE_AUDIT_EVENTS,
    Item: { PK: AUDIT_PARTITION, SK: `${entry.at}#${randomUUID()}`, ...entry },
    ConditionExpression: 'attribute_not_exists(PK)',
  }));
}

export async function listAudit(client: DynamoDBDocumentClient, limit = 50): Promise<ViewerAuditEntry[]> {
  const result = await client.send(new QueryCommand({
    TableName: TABLE_AUDIT_EVENTS,
    KeyConditionExpression: '#pk = :pk',
    ExpressionAttributeNames: { '#pk': 'PK' },
    ExpressionAttributeValues: { ':pk': AUDIT_PARTITION },
    ScanIndexForward: false,
    Limit: limit,
  }));
  return (result.Items || []).map((item) => ({
    action: item.action as ViewerAuditAction,
    actorId: item.actorId as string,
    actorName: item.actorName as string,
    ...(item.secretName ? { secretName: item.secretName as string } : {}),
    ...(item.reason ? { reason: item.reason as string } : {}),
    ...(item.fields ? { fields: item.fields as string[] } : {}),
    ...(item.passkeyLabel ? { passkeyLabel: item.passkeyLabel as string } : {}),
    ip: item.ip as string,
    userAgent: item.userAgent as string,
    at: item.at as string,
  }));
}

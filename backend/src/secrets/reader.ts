import { randomUUID } from 'crypto';
import { DynamoDBClient, GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import { DecryptCommand, KMSClient } from '@aws-sdk/client-kms';
import { TABLE_AUDIT_EVENTS } from '../db/tableNames';
import { logDroppedAudit } from '../db/secrets';
import { decodeFields } from './cipher';

const AUDIT_TTL_DAYS = 365;
/** A warm backend reads the same key per request; record it once per window. */
const DEFAULT_AUDIT_THROTTLE_MS = 10 * 60_000;

/** The named secret has no stored row: it was never provisioned (or was deleted). */
export class SecretNotFoundError extends Error {
  constructor(readonly secretName: string) {
    super(`Secret '${secretName}' does not exist or has no ciphertext`);
    this.name = 'SecretNotFoundError';
  }
}

/** Read an imported SecretString verbatim using this Lambda's workload identity. */
export async function readRuntimeSecret(name: string): Promise<string> {
  const read = createSecretReader({
    tableName: process.env.DATAOPS_SECRETS_TABLE || '',
    keyId: process.env.DATAOPS_SECRETS_KMS_KEY || '',
    region: process.env.AWS_REGION || '',
  });
  const fields = await read(name);
  if (typeof fields.value !== 'string' || !fields.value) throw new Error(`Secret '${name}' has no value`);
  return fields.value;
}

/** IAM is the machine identity: GetItem on the table plus context-scoped Decrypt. */
export function createSecretReader(options: {
  tableName: string;
  keyId: string;
  region: string;
  dynamodb?: Pick<DynamoDBClient, 'send'>;
  kms?: Pick<KMSClient, 'send'>;
  /** Audit table for read records. Defaults to the real one unless a test injects `dynamodb`. */
  auditTableName?: string;
  auditThrottleMs?: number;
}) {
  if (!options.tableName || !options.keyId || !options.region) {
    throw new Error('Secret reader requires tableName, keyId and region');
  }
  const dynamodb = options.dynamodb ?? new DynamoDBClient({ region: options.region });
  const kms = options.kms ?? new KMSClient({ region: options.region });
  const auditTable = options.auditTableName ?? (options.dynamodb ? undefined : TABLE_AUDIT_EVENTS);
  const throttleMs = options.auditThrottleMs ?? DEFAULT_AUDIT_THROTTLE_MS;
  const lastAudited = new Map<string, number>();
  const actorId = `runtime:${process.env.AWS_LAMBDA_FUNCTION_NAME || 'backend'}`;

  /** Metadata-only read record; a failure is logged, never thrown. */
  async function audit(name: string, fieldNames: string[]): Promise<void> {
    if (!auditTable) return;
    const nowMs = Date.now();
    const previous = lastAudited.get(name);
    if (previous !== undefined && nowMs - previous < throttleMs) return;
    lastAudited.set(name, nowMs);
    const at = new Date(nowMs).toISOString();
    try {
      await dynamodb.send(new PutItemCommand({
        TableName: auditTable,
        Item: {
          PK: { S: `AUDIT#SECRET#${name}` },
          SK: { S: `${at}#${randomUUID()}` },
          action: { S: 'read' },
          actorId: { S: actorId },
          secretName: { S: name },
          fields: { L: fieldNames.sort().map((field) => ({ S: field })) },
          client: { S: 'runtime' },
          createdAt: { S: at },
          expiresAt: { N: String(Math.floor(nowMs / 1000) + AUDIT_TTL_DAYS * 86400) },
        },
      }));
    } catch (error) {
      lastAudited.delete(name);
      logDroppedAudit(name, actorId, 'runtime', error);
    }
  }

  return async (name: string): Promise<Record<string, string>> => {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(name)) throw new Error('Invalid secret name');
    const result = await dynamodb.send(new GetItemCommand({
      TableName: options.tableName,
      Key: { PK: { S: 'SECRETS' }, SK: { S: `SECRET#${name}` } },
      ConsistentRead: true,
      ProjectionExpression: '#data',
      ExpressionAttributeNames: { '#data': 'data' },
    }));
    const ciphertext = result.Item?.data?.S;
    if (!ciphertext) throw new SecretNotFoundError(name);
    const decrypted = await kms.send(new DecryptCommand({
      KeyId: options.keyId,
      CiphertextBlob: Buffer.from(ciphertext, 'base64'),
      EncryptionContext: { secret: name },
    }));
    if (!decrypted.Plaintext) throw new Error('KMS returned no secret plaintext');
    const fields = decodeFields(Buffer.from(decrypted.Plaintext).toString('utf8'));
    await audit(name, Object.keys(fields));
    return fields;
  };
}

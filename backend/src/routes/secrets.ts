import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getUser } from '../db/users';
import {
  deleteSecret,
  getSecret,
  listSecretAccess,
  listSecrets,
  putSecret,
  recordSecretAccess,
  secretUsageReport,
  type SecretClient,
} from '../db/secrets';
import { resolveSecretCipher } from '../secrets/cipher';
import { SECRET_NAME, SECRET_NAME_RULE, SecretInputError, validateFields } from '../secrets/fields';
import type { LambdaEvent, LambdaResponse } from '../types';
import { recordRequestError } from '../requestErrorLog';
import { json } from '../http';
import { headerValue } from '../httpHeaders';

/**
 * Handle all /api/secrets routes. Every route is admin-only and every
 * successful access is audited; values are returned only to GETs of a single
 * secret and never appear in list responses, audit records, or error bodies.
 */
export async function handleSecretRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (!path.startsWith('/api/secrets')) return null;

  const gate = await requireAdmin(client, event);
  if (!gate.ok) return gate.response;

  const suffix = path.slice('/api/secrets'.length);
  try {
    if (suffix === '' || suffix === '/') {
      if (method !== 'GET') return methodNotAllowed();
      const secrets = await listSecrets(client);
      await recordSecretAccess(client, { action: 'list', actorId: gate.actorId });
      return json(200, { secrets });
    }

    if (suffix === '/_usage') {
      if (method !== 'GET') return methodNotAllowed();
      const raw = event.queryStringParameters?.days;
      const days = raw === undefined || raw === '' ? 90 : Number(raw);
      if (!Number.isInteger(days) || days < 1 || days > 3650) {
        return json(400, { error: 'days must be a whole number from 1 to 3650' });
      }
      const report = await secretUsageReport(client, days);
      await recordSecretAccess(client, { action: 'usage', actorId: gate.actorId });
      return json(200, report);
    }

    const auditMatch = suffix.match(/^\/([^/]+)\/audit\/?$/);
    if (auditMatch) {
      if (method !== 'GET') return methodNotAllowed();
      const name = decodeURIComponent(auditMatch[1]);
      if (!SECRET_NAME.test(name)) return invalidName();
      return json(200, { events: await listSecretAccess(client, name) });
    }

    const nameMatch = suffix.match(/^\/([^/]+)\/?$/);
    if (!nameMatch) return json(404, { error: 'Not found' });
    const name = decodeURIComponent(nameMatch[1]);
    if (!SECRET_NAME.test(name)) return invalidName();

    if (method === 'GET') {
      const cipher = resolveSecretCipher();
      const secret = await getSecret(client, cipher, name, gate.actorId, {
        client: clientOf(event),
        fields: requestedFields(event),
        actorName: gate.actorName,
      });
      if (!secret) return json(404, { error: `Secret '${name}' does not exist` });
      return json(200, { secret });
    }

    if (method === 'PUT') {
      const fields = parseFields(event.body ?? null);
      const cipher = resolveSecretCipher();
      const meta = await putSecret(client, cipher, { name, fields, actorId: gate.actorId });
      return json(200, { secret: meta });
    }

    if (method === 'DELETE') {
      const existed = await deleteSecret(client, name, gate.actorId);
      if (!existed) return json(404, { error: `Secret '${name}' does not exist` });
      return json(200, { deleted: true, name });
    }

    return methodNotAllowed();
  } catch (error: unknown) {
    if (error instanceof SecretInputError) return json(400, { error: error.message });
    recordRequestError(error);
    return json(500, { error: 'Internal server error' });
  }
}

/**
 * Only `admin` users touch the secrets store. This is the single gate for
 * every route here, including reads: a service login is team administration.
 */
async function requireAdmin(
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
): Promise<{ ok: true; actorId: string; actorName: string } | { ok: false; response: LambdaResponse }> {
  const actorId = headerValue(event.headers, 'x-user-id');
  const user = actorId ? await getUser(client, actorId) : null;
  if (!user || user.role !== 'admin' || user.disabled) {
    return {
      ok: false,
      response: json(403, { error: 'Admin access required' }),
    };
  }
  return { ok: true, actorId: user.id, actorName: user.name };
}

const CLIENT_LABELS: readonly SecretClient[] = ['cli', 'portal'];

/** Which client made the call, from a fixed label set; anything else is `api`. */
function clientOf(event: LambdaEvent): SecretClient {
  const label = headerValue(event.headers, 'x-dataops-client')?.trim().toLowerCase();
  return CLIENT_LABELS.find((known) => known === label) || 'api';
}

/** The `field` hint the CLI sends for `get --field`; the response is unchanged. */
function requestedFields(event: LambdaEvent): string[] {
  const raw = event.queryStringParameters?.field;
  return raw && /^[A-Za-z0-9._-]{1,64}$/.test(raw) ? [raw] : [];
}

function parseFields(rawBody: string | null): Record<string, string> {
  if (!rawBody) throw new SecretInputError('A JSON body with a fields object is required');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    throw new SecretInputError('Body is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SecretInputError('Body must be a JSON object');
  }
  const body = parsed as Record<string, unknown>;
  const unknown = Object.keys(body).find((key) => key !== 'fields');
  if (unknown) throw new SecretInputError(`Unknown body field '${unknown}'; send { fields: { ... } }`);
  return validateFields(body.fields);
}

function invalidName(): LambdaResponse {
  return json(400, { error: SECRET_NAME_RULE });
}

function methodNotAllowed(): LambdaResponse {
  return json(405, { error: 'Method not allowed' });
}

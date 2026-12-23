import { describe, it, before, afterEach } from 'node:test';
import assert from 'node:assert';
import { PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, TABLE_SECRETS, TABLE_AUDIT_EVENTS } from '../scripts/local-dynamodb';
import { createTables } from '../scripts/local-dynamodb';
import { createUserWithId } from '../src/db/users';
import { truncateTestTables } from './helpers/db';
import { getSecret } from '../src/db/secrets';
import { resolveSecretCipher } from '../src/secrets/cipher';
import { createSecretReader } from '../src/secrets/reader';
import type { LambdaResponse } from '../src/types';

function invoke(method: string, path: string, body?: unknown, headers?: Record<string, string>, query?: Record<string, string>): Promise<LambdaResponse> {
  const event = {
    httpMethod: method,
    path,
    body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : null,
    headers: headers || {},
    queryStringParameters: query || null,
  };
  return handler(event, {});
}

const ADMIN_ID = 'secrets-admin-0001';
const OPERATOR_ID = 'secrets-operator-01';
const adminHeaders = { 'x-user-id': ADMIN_ID };
const operatorHeaders = { 'x-user-id': OPERATOR_ID };

/** A value distinctive enough that a substring leak check is meaningful. */
const MARKER_PASSWORD = 's3cr3t-MARKER-9f8e7d6c5b4a';
const AIRTABLE_FIELDS: Record<string, string> = {
  username: 'ops@datatalks.club',
  password: MARKER_PASSWORD,
  url: 'https://airtable.com',
};

describe('API — Secret usage tracking', () => {
  let client: DynamoDBDocumentClient;

  async function seed() {
    await createUserWithId(client, ADMIN_ID, { name: 'Admin', email: 'admin@datatalks.club', role: 'admin' });
    await createUserWithId(client, OPERATOR_ID, { name: 'Op', email: 'op@datatalks.club', role: 'operator' });
  }

  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await seed();
  });

  afterEach(async () => {
    await truncateTestTables(client);
    await seed();
  });

  async function readEvents(name: string): Promise<any[]> {
    const res = await invoke('GET', `/api/secrets/${name}/audit`, undefined, adminHeaders);
    return JSON.parse(res.body).events.filter((e: any) => e.action === 'read');
  }

  it('records client, accessor and fields for a whole get and a --field get', async () => {
    await invoke('PUT', '/api/secrets/airtable', { fields: AIRTABLE_FIELDS }, adminHeaders);
    await invoke('GET', '/api/secrets/airtable', undefined, { ...adminHeaders, 'x-dataops-client': 'cli' });
    await invoke('GET', '/api/secrets/airtable', undefined, { ...adminHeaders, 'x-dataops-client': 'cli' }, { field: 'password' });
    await invoke('GET', '/api/secrets/airtable', undefined, { ...adminHeaders, 'x-dataops-client': 'evil<script>' }, { field: 'nope' });
    const events = await readEvents('airtable');
    assert.strictEqual(events.length, 3);
    const byFields = events.map((e) => `${e.client}:${[...e.fields].join(',')}`).sort();
    assert.deepStrictEqual(byFields, ['api:password,url,username', 'cli:password', 'cli:password,url,username']);
    for (const e of events) {
      assert.strictEqual(e.actorId, ADMIN_ID);
      assert.strictEqual(e.actorName, 'Admin');
      assert.strictEqual(JSON.stringify(e).includes(MARKER_PASSWORD), false);
    }
  });

  it('a failing audit write is logged and does not break the read', async () => {
    await invoke('PUT', '/api/secrets/airtable', { fields: AIRTABLE_FIELDS }, adminHeaders);
    const flaky = {
      send: async (command: any) => {
        if (command.constructor.name === 'PutCommand' && String(command.input.TableName).includes('audit')) throw new Error('audit store down');
        return client.send(command);
      },
    } as unknown as DynamoDBDocumentClient;
    const logged: string[] = [];
    const realError = console.error;
    console.error = (line: unknown) => { logged.push(String(line)); };
    let secret;
    try {
      secret = await getSecret(flaky, resolveSecretCipher(), 'airtable', ADMIN_ID, { client: 'cli' });
    } finally {
      console.error = realError;
    }
    assert.strictEqual(secret?.fields.password, MARKER_PASSWORD);
    const dropped = logged.find((line) => line.includes('secret_audit_dropped'));
    assert.ok(dropped, 'dropped audit is logged');
    assert.ok(dropped.includes('airtable'));
    assert.strictEqual(dropped.includes(MARKER_PASSWORD), false);
  });

  it('usage report: never-read and out-of-window secrets are stale and first; window changes the result', async () => {
    await invoke('PUT', '/api/secrets/unused', { fields: { value: 'x1' } }, adminHeaders);
    await invoke('PUT', '/api/secrets/old', { fields: { value: 'x2' } }, adminHeaders);
    await invoke('PUT', '/api/secrets/fresh', { fields: { value: 'x3' } }, adminHeaders);
    const old = new Date(Date.now() - 40 * 86400_000).toISOString();
    await client.send(new PutCommand({ TableName: TABLE_AUDIT_EVENTS, Item: {
      PK: 'AUDIT#SECRET#old', SK: `${old}#a`, action: 'read', actorId: ADMIN_ID, secretName: 'old', client: 'cli', createdAt: old,
    } }));
    await invoke('GET', '/api/secrets/fresh', undefined, { ...adminHeaders, 'x-dataops-client': 'cli' });

    const at = async (days?: string) => JSON.parse((await invoke('GET', '/api/secrets/_usage', undefined, adminHeaders, days ? { days } : undefined)).body);
    const d90 = await at();
    assert.strictEqual(d90.days, 90);
    assert.deepStrictEqual(d90.secrets.map((s: any) => [s.name, s.stale]), [['unused', true], ['old', false], ['fresh', false]]);
    const d30 = await at('30');
    assert.deepStrictEqual(d30.secrets.map((s: any) => [s.name, s.stale]), [['unused', true], ['old', true], ['fresh', false]]);
    const oldRow = d30.secrets.find((s: any) => s.name === 'old');
    assert.strictEqual(oldRow.accessesInWindow, 0);
    assert.strictEqual(oldRow.accessesTotal, 1);
    assert.strictEqual(oldRow.lastAccessedAt, old);
    const unused = d30.secrets.find((s: any) => s.name === 'unused');
    assert.strictEqual(unused.lastAccessedAt, null);
    assert.strictEqual(unused.accessesTotal, 0);
    assert.ok(JSON.stringify(d30).includes('x1') === false);
    // Reviewing changes nothing.
    const list = JSON.parse((await invoke('GET', '/api/secrets', undefined, adminHeaders)).body).secrets;
    assert.strictEqual(list.length, 3);
  });

  it('usage report validates days and is admin-only', async () => {
    assert.strictEqual((await invoke('GET', '/api/secrets/_usage', undefined, adminHeaders, { days: '0' })).statusCode, 400);
    assert.strictEqual((await invoke('GET', '/api/secrets/_usage', undefined, adminHeaders, { days: 'abc' })).statusCode, 400);
    assert.strictEqual((await invoke('GET', '/api/secrets/_usage', undefined, operatorHeaders)).statusCode, 403);
  });

  it('the machine reader records a metadata-only runtime read, throttled, and survives audit failure', async () => {
    const puts: any[] = [];
    let failPut = false;
    const read = createSecretReader({
      tableName: 't', keyId: 'k', region: 'eu-west-1', auditTableName: 'audit', auditThrottleMs: 60_000,
      dynamodb: { send: async (command: any) => {
        if (command.constructor.name === 'PutItemCommand') { if (failPut) throw new Error('down'); puts.push(command.input); return {}; }
        return { Item: { data: { S: Buffer.from('c').toString('base64') } } };
      } } as any,
      kms: { send: async () => ({ Plaintext: Buffer.from('{"value":"runtime-MARKER-123"}') }) } as any,
    });
    assert.deepStrictEqual(await read('svc'), { value: 'runtime-MARKER-123' });
    await read('svc');
    assert.strictEqual(puts.length, 1, 'throttled to one record per window');
    assert.strictEqual(puts[0].Item.client.S, 'runtime');
    assert.strictEqual(puts[0].Item.PK.S, 'AUDIT#SECRET#svc');
    assert.strictEqual(JSON.stringify(puts[0]).includes('runtime-MARKER-123'), false);
    failPut = true;
    const realError = console.error; const logged: string[] = [];
    console.error = (line: unknown) => { logged.push(String(line)); };
    try { assert.deepStrictEqual(await read('other'), { value: 'runtime-MARKER-123' }); } finally { console.error = realError; }
    assert.ok(logged.some((line) => line.includes('secret_audit_dropped')));
  });
});

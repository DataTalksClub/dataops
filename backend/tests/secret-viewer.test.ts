import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { createBrowserSession } from '../src/db/sessions';
import { getSecret, listSecretAccess, putSecret } from '../src/db/secrets';
import { createUserWithId } from '../src/db/users';
import { createApiToken } from '../src/db/apiTokens';
import { resolveSecretCipher } from '../src/secrets/cipher';
import { handleSecretViewerEnrollmentCodes, handleSecretViewerRoutes } from '../src/routes/secretViewer';
import { listAudit } from '../src/secretViewer/store';
import { decodeCbor } from '../src/secretViewer/webauthn';
import { authErrorPage, isEmbeddedBrowser } from '../src/auth/browserAuth';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { truncateTestTables } from './helpers/db';
import type { LambdaEvent, LambdaResponse } from '../src/types';

const ORIGIN = 'https://ops.example.test';
const RP_ID = 'ops.example.test';
const OWNER_ID = 'secret-viewer-owner';
const OTHER_ADMIN_ID = 'secret-viewer-other-admin';
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const IP = '203.0.113.7';
/** A non-sensitive marker: if it shows up anywhere but a verified reveal, the test fails. */
const TEST_VALUE = 'test-only-placeholder-value-7c1e';
const TEST_SECRET = 'test.viewer-demo';

const ENV: Record<string, string> = {
  SKIP_AUTH: 'false',
  WORK_ENGINE_AUTH_MODE: 'portal',
  DATAOPS_DOCS_DOMAIN: '1',
  AUTH_BASE_URL: 'https://auth.example.test',
  AUTH_ISSUER: 'https://issuer.example.test/pool',
  AUTH_CLIENT_ID: 'dataops-client',
  AUTH_CALLBACK_URL: `${ORIGIN}/auth/callback`,
  AUTH_LOGOUT_URL: `${ORIGIN}/`,
};

// ── A software passkey authenticator (ES256) ─────────────────────────────────

function cbor(value: unknown): Buffer {
  const head = (major: number, length: number): Buffer => {
    if (length < 24) return Buffer.from([(major << 5) | length]);
    if (length < 256) return Buffer.from([(major << 5) | 24, length]);
    const out = Buffer.alloc(3); out[0] = (major << 5) | 25; out.writeUInt16BE(length, 1); return out;
  };
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') { const bytes = Buffer.from(value); return Buffer.concat([head(3, bytes.length), bytes]); }
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  if (value instanceof Map) {
    return Buffer.concat([head(5, value.size), ...[...value].flatMap(([key, entry]) => [cbor(key), cbor(entry)])]);
  }
  throw new Error('unsupported');
}

const b64u = (data: Buffer | string): string => Buffer.from(data).toString('base64url');
const sha256 = (data: Buffer | string): Buffer => createHash('sha256').update(data).digest();

class Authenticator {
  readonly privateKey: KeyObject;
  readonly credentialId = Buffer.from(`cred-${Math.random().toString(36).slice(2)}`);
  counter = 0;
  userVerified = true;

  constructor() {
    this.privateKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey;
  }

  private authData(attested: boolean): Buffer {
    const flags = 0x01 | (this.userVerified ? 0x04 : 0) | (attested ? 0x40 : 0);
    const counter = Buffer.alloc(4); counter.writeUInt32BE(this.counter);
    const parts = [sha256(RP_ID), Buffer.from([flags]), counter];
    if (attested) {
      const jwk = this.privateKey.export({ format: 'jwk' });
      const cose = new Map<number, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]);
      const idLength = Buffer.alloc(2); idLength.writeUInt16BE(this.credentialId.length);
      parts.push(Buffer.alloc(16), idLength, this.credentialId, cbor(cose));
    }
    return Buffer.concat(parts);
  }

  create(challenge: string, origin = ORIGIN): Record<string, string> {
    const clientData = JSON.stringify({ type: 'webauthn.create', challenge, origin });
    const attestation = cbor(new Map<string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', this.authData(true)]]));
    return { id: b64u(this.credentialId), clientDataJSON: b64u(clientData), attestationObject: b64u(attestation) };
  }

  get(challenge: string, origin = ORIGIN): Record<string, string> {
    this.counter += 1;
    const clientData = JSON.stringify({ type: 'webauthn.get', challenge, origin });
    const authData = this.authData(false);
    const signature = sign('sha256', Buffer.concat([authData, sha256(clientData)]), this.privateKey);
    return { id: b64u(this.credentialId), clientDataJSON: b64u(clientData), authenticatorData: b64u(authData), signature: b64u(signature) };
  }
}

// ── Request helpers ─────────────────────────────────────────────────────────

function event(method: string, path: string, options: { cookie?: string; body?: unknown; headers?: Record<string, string> } = {}): LambdaEvent {
  return {
    httpMethod: method,
    path,
    body: options.body === undefined ? null : typeof options.body === 'string' ? options.body : JSON.stringify(options.body),
    headers: {
      'user-agent': UA,
      'x-forwarded-for': IP,
      ...(method === 'GET' ? {} : { origin: ORIGIN, 'content-type': 'application/json' }),
      ...(options.cookie ? { cookie: `dataops_session=${options.cookie}` } : {}),
      ...(options.headers || {}),
    },
  } as LambdaEvent;
}

const invoke = (e: LambdaEvent): Promise<LambdaResponse> => handler(e, {});
const body = (response: LambdaResponse): Record<string, any> => JSON.parse(response.body);

describe('secret viewer', () => {
  let client: DynamoDBDocumentClient;
  const saved: Record<string, string | undefined> = {};
  let ownerSession: string;
  let otherSession: string;

  before(async () => {
    for (const [key, value] of Object.entries(ENV)) { saved[key] = process.env[key]; process.env[key] = value; }
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
  });

  after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await stopLocal();
  });

  beforeEach(async () => {
    await createUserWithId(client, OWNER_ID, { name: 'Owner', email: 'alexey@datatalks.club', role: 'admin' });
    await createUserWithId(client, OTHER_ADMIN_ID, { name: 'Other admin', email: 'other@example.test', role: 'admin' });
    await putSecret(client, resolveSecretCipher(), { name: TEST_SECRET, fields: { value: TEST_VALUE }, actorId: OWNER_ID });
    ownerSession = (await createBrowserSession(client, OWNER_ID, { lifetimeSeconds: 3600 })).token;
    otherSession = (await createBrowserSession(client, OTHER_ADMIN_ID, { lifetimeSeconds: 3600 })).token;
  });

  afterEach(async () => {
    await truncateTestTables(client);
  });

  /** Mint a setup code the way the CLI does: a bearer identity, no browser session. */
  async function setupCode(): Promise<string> {
    const response = await handleSecretViewerEnrollmentCodes('POST', event('POST', '/api/secret-viewer/enrollment-codes', {
      body: { email: 'alexey@datatalks.club' },
      headers: { 'x-user-id': OTHER_ADMIN_ID },
    }), client, undefined);
    assert.strictEqual(response.statusCode, 201);
    return body(response).code;
  }

  async function enroll(authenticator: Authenticator): Promise<void> {
    const options = await invoke(event('POST', '/api/secret-viewer/passkeys/options', { cookie: ownerSession, body: { code: await setupCode() } }));
    assert.strictEqual(options.statusCode, 200, options.body);
    const publicKey = body(options).publicKey;
    assert.strictEqual(publicKey.authenticatorSelection.userVerification, 'required');
    assert.strictEqual(publicKey.rp.id, RP_ID);
    const created = await invoke(event('POST', '/api/secret-viewer/passkeys', {
      cookie: ownerSession,
      body: { label: 'Test phone', credential: authenticator.create(publicKey.challenge) },
    }));
    assert.strictEqual(created.statusCode, 201, created.body);
  }

  /** What `dataops secrets get <name>` would print: the store's decrypted fields. */
  async function storedFields(name: string): Promise<Record<string, string> | null> {
    return (await getSecret(client, resolveSecretCipher(), name, OTHER_ADMIN_ID))?.fields ?? null;
  }

  async function writeChallenge(name: string, session = ownerSession): Promise<string> {
    const options = await invoke(event('POST', '/api/secret-viewer/write/options', { cookie: session, body: { name } }));
    assert.strictEqual(options.statusCode, 200, options.body);
    assert.strictEqual(body(options).publicKey.userVerification, 'required');
    return body(options).publicKey.challenge;
  }

  async function revealChallenge(name = TEST_SECRET, session = ownerSession): Promise<string> {
    const options = await invoke(event('POST', '/api/secret-viewer/reveal/options', { cookie: session, body: { name } }));
    assert.strictEqual(options.statusCode, 200, options.body);
    assert.strictEqual(body(options).publicKey.userVerification, 'required');
    return body(options).publicKey.challenge;
  }

  it('lists secret names only, with no-store headers', async () => {
    const response = await invoke(event('GET', '/api/secret-viewer', { cookie: ownerSession }));
    assert.strictEqual(response.statusCode, 200);
    assert.deepStrictEqual(body(response).secrets, [{ name: TEST_SECRET, fields: ['value'] }]);
    assert.strictEqual(body(response).setupCodeCommand, 'dataops secrets passkey-code alexey@datatalks.club');
    assert.ok(!response.body.includes(TEST_VALUE));
    assert.match(response.headers!['cache-control'], /no-store/);
  });

  it('reveals a value after SSO plus a user-verified passkey, and audits it without the value', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    const challenge = await revealChallenge();
    const response = await invoke(event('POST', '/api/secret-viewer/reveal', {
      cookie: ownerSession,
      body: { name: TEST_SECRET, credential: authenticator.get(challenge) },
    }));
    assert.strictEqual(response.statusCode, 200, response.body);
    assert.deepStrictEqual(body(response).fields, { value: TEST_VALUE });
    assert.strictEqual(body(response).hideAfterSeconds, 30);
    assert.match(response.headers!['cache-control'], /no-store/);
    assert.strictEqual(response.headers!.pragma, 'no-cache');

    const audit = await listAudit(client);
    const revealEntry = audit.find((entry) => entry.action === 'reveal');
    assert.ok(revealEntry);
    assert.strictEqual(revealEntry.secretName, TEST_SECRET);
    assert.strictEqual(revealEntry.actorId, OWNER_ID);
    assert.strictEqual(revealEntry.ip, IP);
    assert.strictEqual(revealEntry.userAgent, UA);
    assert.ok(!JSON.stringify(audit).includes(TEST_VALUE));
    const overview = await invoke(event('GET', '/api/secret-viewer', { cookie: ownerSession }));
    assert.ok(body(overview).audit.some((entry: { action: string; secretName?: string }) => entry.action === 'reveal' && entry.secretName === TEST_SECRET));
    assert.ok(!overview.body.includes(TEST_VALUE));
  });

  it('rejects SSO-only: a signed-in session without a passkey assertion reveals nothing', async () => {
    await enroll(new Authenticator());
    const response = await invoke(event('POST', '/api/secret-viewer/reveal', { cookie: ownerSession, body: { name: TEST_SECRET } }));
    assert.strictEqual(response.statusCode, 401);
    assert.strictEqual(body(response).code, 'passkey_required');
    assert.ok(!response.body.includes(TEST_VALUE));
    assert.ok((await listAudit(client)).some((entry) => entry.action === 'reveal_denied' && entry.secretName === TEST_SECRET));
  });

  it('rejects password-only: a password in place of a passkey reveals nothing', async () => {
    await enroll(new Authenticator());
    const response = await invoke(event('POST', '/api/secret-viewer/reveal', {
      cookie: ownerSession,
      body: { name: TEST_SECRET, password: 'placeholder-password' },
    }));
    assert.strictEqual(response.statusCode, 401);
    assert.strictEqual(body(response).code, 'passkey_required');
    assert.ok(!response.body.includes(TEST_VALUE));
  });

  it('rejects a passkey tap without user verification (no biometrics, PIN or security key)', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    authenticator.userVerified = false;
    const response = await invoke(event('POST', '/api/secret-viewer/reveal', {
      cookie: ownerSession,
      body: { name: TEST_SECRET, credential: authenticator.get(await revealChallenge()) },
    }));
    assert.strictEqual(response.statusCode, 403);
    assert.match(body(response).error, /biometrics/);
    assert.ok(!response.body.includes(TEST_VALUE));
  });

  it('refuses to enroll a passkey created without user verification', async () => {
    const authenticator = new Authenticator();
    authenticator.userVerified = false;
    const options = await invoke(event('POST', '/api/secret-viewer/passkeys/options', { cookie: ownerSession, body: { code: await setupCode() } }));
    const created = await invoke(event('POST', '/api/secret-viewer/passkeys', {
      cookie: ownerSession,
      body: { credential: authenticator.create(body(options).publicKey.challenge) },
    }));
    assert.strictEqual(created.statusCode, 403);
  });

  it('makes every challenge single-use, bound to its secret, and short-lived', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    const challenge = await revealChallenge();
    const assertion = authenticator.get(challenge);
    const first = await invoke(event('POST', '/api/secret-viewer/reveal', { cookie: ownerSession, body: { name: TEST_SECRET, credential: assertion } }));
    assert.strictEqual(first.statusCode, 200);
    const replay = await invoke(event('POST', '/api/secret-viewer/reveal', { cookie: ownerSession, body: { name: TEST_SECRET, credential: assertion } }));
    assert.strictEqual(replay.statusCode, 403);

    await putSecret(client, resolveSecretCipher(), { name: 'test.other', fields: { value: 'other-placeholder' }, actorId: OWNER_ID });
    const swapped = await invoke(event('POST', '/api/secret-viewer/reveal', {
      cookie: ownerSession,
      body: { name: 'test.other', credential: authenticator.get(await revealChallenge(TEST_SECRET)) },
    }));
    assert.strictEqual(swapped.statusCode, 403);

    const stale = authenticator.get(await revealChallenge());
    const later = new Date(Date.now() + 5 * 60 * 1000 + 1000);
    const expired = await handleSecretViewerRoutes('/api/secret-viewer/reveal', 'POST', event('POST', '/api/secret-viewer/reveal', {
      cookie: ownerSession,
      body: { name: TEST_SECRET, credential: stale },
    }), client, OWNER_ID, later);
    assert.strictEqual(expired.statusCode, 403);
    assert.match(body(expired).error, /expired/);
  });

  it('binds challenges to the browser session that asked for them', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    const challenge = await revealChallenge();
    const secondSession = (await createBrowserSession(client, OWNER_ID, { lifetimeSeconds: 3600 })).token;
    const response = await invoke(event('POST', '/api/secret-viewer/reveal', {
      cookie: secondSession,
      body: { name: TEST_SECRET, credential: authenticator.get(challenge) },
    }));
    assert.strictEqual(response.statusCode, 403);
  });

  it('rejects an assertion made for another origin', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    const response = await invoke(event('POST', '/api/secret-viewer/reveal', {
      cookie: ownerSession,
      body: { name: TEST_SECRET, credential: authenticator.get(await revealChallenge(), 'https://phish.example.test') },
    }));
    assert.strictEqual(response.statusCode, 403);
  });

  it('refuses an admin outside the shared owner identities', async () => {
    const response = await invoke(event('GET', '/api/secret-viewer', { cookie: otherSession }));
    assert.strictEqual(response.statusCode, 403);
    assert.strictEqual(body(response).code, 'not_owner');
  });

  it('admits Orin through SSO and enrollment but still requires a passkey for reveal', async () => {
    const orinId = 'secret-viewer-orin';
    await createUserWithId(client, orinId, { name: 'Orin Vale', email: 'orin@datatalks.club', role: 'admin' });
    const session = (await createBrowserSession(client, orinId, { lifetimeSeconds: 3600 })).token;
    const index = await invoke(event('GET', '/api/secret-viewer', { cookie: session }));
    assert.strictEqual(index.statusCode, 200);
    assert.ok(!index.body.includes(TEST_VALUE));
    const enrollment = await handleSecretViewerEnrollmentCodes('POST', event('POST', '/api/secret-viewer/enrollment-codes', {
      body: { email: 'orin@datatalks.club' }, headers: { 'x-user-id': orinId },
    }), client, undefined);
    assert.strictEqual(enrollment.statusCode, 201);
    const reveal = await invoke(event('POST', '/api/secret-viewer/reveal', { cookie: session, body: { name: TEST_SECRET } }));
    assert.strictEqual(reveal.statusCode, 401);
    assert.strictEqual(body(reveal).code, 'passkey_required');
    assert.ok(!reveal.body.includes(TEST_VALUE));
  });

  it('refuses bearer credentials, so API tokens and CLI logins never reach the viewer', async () => {
    const { token } = await createApiToken(client, { userId: OWNER_ID, issuedBy: OWNER_ID, label: 'test', scopes: ['cards:write'] });
    const response = await invoke(event('GET', '/api/secret-viewer', { headers: { authorization: `Bearer ${token}` } }));
    assert.strictEqual(response.statusCode, 401);
    const reveal = await invoke(event('POST', '/api/secret-viewer/reveal', { headers: { authorization: `Bearer ${token}` }, body: { name: TEST_SECRET } }));
    assert.strictEqual(reveal.statusCode, 401);
    assert.ok(!reveal.body.includes(TEST_VALUE));
  });

  it('refuses posts from another origin', async () => {
    const response = await invoke(event('POST', '/api/secret-viewer/reveal/options', {
      cookie: ownerSession,
      body: { name: TEST_SECRET },
      headers: { origin: 'https://evil.example.test' },
    }));
    assert.strictEqual(response.statusCode, 403);
  });

  it('does not let a browser session mint its own setup code', async () => {
    const response = await invoke(event('POST', '/api/secret-viewer/enrollment-codes', { cookie: ownerSession, body: { email: 'alexey@datatalks.club' } }));
    assert.strictEqual(response.statusCode, 403);
    assert.strictEqual(body(response).code, 'cli_required');
  });

  it('keeps a setup code usable after a cancelled passkey prompt, and uses it up once a passkey is saved', async () => {
    const code = await setupCode();
    // The phone asked for options, then the passkey sheet was dismissed.
    const cancelled = await invoke(event('POST', '/api/secret-viewer/passkeys/options', { cookie: ownerSession, body: { code } }));
    assert.strictEqual(cancelled.statusCode, 200);
    // Typed again, lower case and without the dash, as a phone keyboard might.
    const retyped = ` ${code.replace('-', '').toLowerCase()} `;
    const retry = await invoke(event('POST', '/api/secret-viewer/passkeys/options', { cookie: ownerSession, body: { code: retyped } }));
    assert.strictEqual(retry.statusCode, 200, retry.body);
    const created = await invoke(event('POST', '/api/secret-viewer/passkeys', {
      cookie: ownerSession,
      body: { label: 'Android phone', credential: new Authenticator().create(body(retry).publicKey.challenge) },
    }));
    assert.strictEqual(created.statusCode, 201, created.body);
    const reused = await invoke(event('POST', '/api/secret-viewer/passkeys/options', { cookie: ownerSession, body: { code } }));
    assert.strictEqual(reused.statusCode, 403);
    assert.strictEqual(body(reused).reason, 'unknown');
    assert.match(body(reused).error, /dataops secrets passkey-code alexey@datatalks\.club/);
    // The abandoned ceremony cannot add a second passkey with the used code.
    const late = await invoke(event('POST', '/api/secret-viewer/passkeys', {
      cookie: ownerSession,
      body: { credential: new Authenticator().create(body(cancelled).publicKey.challenge) },
    }));
    assert.strictEqual(late.statusCode, 403);
    assert.strictEqual(body(late).reason, 'used');
  });

  it('says why a setup code is refused: expired, or made for the other owner', async () => {
    const code = await setupCode();
    const later = new Date(Date.now() + 16 * 60 * 1000);
    const expired = await handleSecretViewerRoutes('/api/secret-viewer/passkeys/options', 'POST', event('POST', '/api/secret-viewer/passkeys/options', {
      cookie: ownerSession, body: { code },
    }), client, OWNER_ID, later);
    assert.strictEqual(expired.statusCode, 403);
    assert.strictEqual(body(expired).reason, 'expired');
    assert.match(body(expired).error, /expired/);

    await createUserWithId(client, 'secret-viewer-orin', { name: 'Orin Vale', email: 'orin@datatalks.club', role: 'admin' });
    const orinCode = await handleSecretViewerEnrollmentCodes('POST', event('POST', '/api/secret-viewer/enrollment-codes', {
      body: { email: 'orin@datatalks.club' }, headers: { 'x-user-id': OTHER_ADMIN_ID },
    }), client, undefined);
    const other = await invoke(event('POST', '/api/secret-viewer/passkeys/options', { cookie: ownerSession, body: { code: body(orinCode).code } }));
    assert.strictEqual(other.statusCode, 403);
    assert.strictEqual(body(other).reason, 'other_account');
  });

  it('mints setup codes only for an owner email', async () => {
    const refused = await handleSecretViewerEnrollmentCodes('POST', event('POST', '/api/secret-viewer/enrollment-codes', {
      body: { email: 'other@example.test' }, headers: { 'x-user-id': OTHER_ADMIN_ID },
    }), client, undefined);
    assert.strictEqual(refused.statusCode, 400);
    const owner = await handleSecretViewerEnrollmentCodes('POST', event('POST', '/api/secret-viewer/enrollment-codes', {
      body: { email: ' Alexey@DataTalks.Club ' }, headers: { 'x-user-id': OTHER_ADMIN_ID },
    }), client, undefined);
    assert.strictEqual(owner.statusCode, 201);
    assert.strictEqual(body(owner).email, 'alexey@datatalks.club');
    assert.match(body(owner).code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  });

  it('creates a secret after a passkey step-up, into the store the CLI reads, without echoing the value', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    const name = 'test.web-created';
    const value = 'test-only-web-created-placeholder-91';
    const response = await invoke(event('POST', '/api/secret-viewer/write', {
      cookie: ownerSession,
      body: { name, mode: 'create', fields: { api_key: value }, credential: authenticator.get(await writeChallenge(name)) },
    }));
    assert.strictEqual(response.statusCode, 201, response.body);
    assert.deepStrictEqual(body(response).secret.fields, ['api_key']);
    assert.ok(!response.body.includes(value));
    assert.match(response.headers!['cache-control'], /no-store/);
    assert.deepStrictEqual(await storedFields(name), { api_key: value });

    const audit = await listAudit(client);
    const created = audit.find((entry) => entry.action === 'secret_created');
    assert.ok(created);
    assert.strictEqual(created.secretName, name);
    assert.deepStrictEqual(created.fields, ['api_key']);
    assert.ok(!JSON.stringify(audit).includes(value));
    assert.ok(!JSON.stringify(await listSecretAccess(client, name)).includes(value));
    const overview = await invoke(event('GET', '/api/secret-viewer', { cookie: ownerSession }));
    assert.ok(!overview.body.includes(value));
    assert.ok(body(overview).secrets.some((secret: { name: string }) => secret.name === name));

    // Creating the same name again is refused rather than overwriting it.
    const again = await invoke(event('POST', '/api/secret-viewer/write', {
      cookie: ownerSession,
      body: { name, mode: 'create', fields: { api_key: 'test-only-other' }, credential: authenticator.get(await writeChallenge(name)) },
    }));
    assert.strictEqual(again.statusCode, 409);
    assert.deepStrictEqual(await storedFields(name), { api_key: value });
  });

  it('updates the named fields of an existing secret and keeps the others', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    await putSecret(client, resolveSecretCipher(), { name: 'test.multi', fields: { username: 'test-user', password: 'test-old' }, actorId: OWNER_ID });
    const response = await invoke(event('POST', '/api/secret-viewer/write', {
      cookie: ownerSession,
      body: {
        name: 'test.multi',
        mode: 'update',
        fields: { password: 'test-new-placeholder', url: 'https://example.test' },
        credential: authenticator.get(await writeChallenge('test.multi')),
      },
    }));
    assert.strictEqual(response.statusCode, 200, response.body);
    assert.deepStrictEqual(body(response).secret.fields, ['password', 'url', 'username']);
    assert.deepStrictEqual(body(response).secret.written, ['password', 'url']);
    assert.ok(!response.body.includes('test-new-placeholder'));
    assert.deepStrictEqual(await storedFields('test.multi'), { username: 'test-user', password: 'test-new-placeholder', url: 'https://example.test' });

    const missing = await invoke(event('POST', '/api/secret-viewer/write', {
      cookie: ownerSession,
      body: { name: 'test.none', mode: 'update', fields: { a: 'b' }, credential: authenticator.get(await writeChallenge('test.none')) },
    }));
    assert.strictEqual(missing.statusCode, 409);
  });

  it('refuses a write without a fresh passkey step-up made for that secret', async () => {
    const authenticator = new Authenticator();
    await enroll(authenticator);
    const fields = { value: 'test-only-overwrite-attempt' };
    const write = (payload: Record<string, unknown>) => invoke(event('POST', '/api/secret-viewer/write', {
      cookie: ownerSession,
      body: { name: TEST_SECRET, mode: 'update', fields, ...payload },
    }));

    const ssoOnly = await write({});
    assert.strictEqual(ssoOnly.statusCode, 401);
    assert.strictEqual(body(ssoOnly).code, 'passkey_required');
    // A reveal challenge cannot authorise a write.
    assert.strictEqual((await write({ credential: authenticator.get(await revealChallenge()) })).statusCode, 403);
    // A challenge for another secret cannot write this one.
    assert.strictEqual((await write({ credential: authenticator.get(await writeChallenge('test.other')) })).statusCode, 403);
    // A used challenge cannot be replayed.
    const assertion = authenticator.get(await writeChallenge(TEST_SECRET));
    assert.strictEqual((await write({ fields: { value: 'test-only-first' }, credential: assertion })).statusCode, 200);
    assert.strictEqual((await write({ credential: assertion })).statusCode, 403);
    // A passkey tap without user verification is refused.
    authenticator.userVerified = false;
    assert.strictEqual((await write({ credential: authenticator.get(await writeChallenge(TEST_SECRET)) })).statusCode, 403);

    assert.deepStrictEqual(await storedFields(TEST_SECRET), { value: 'test-only-first' });
    const audit = await listAudit(client);
    assert.ok(audit.some((entry) => entry.action === 'write_denied' && entry.secretName === TEST_SECRET));
    assert.ok(!JSON.stringify(audit).includes('test-only-overwrite-attempt'));
  });

  it('rejects invalid names and fields, naming only the field', async () => {
    await enroll(new Authenticator());
    const badName = await invoke(event('POST', '/api/secret-viewer/write/options', { cookie: ownerSession, body: { name: 'Bad Name' } }));
    assert.strictEqual(badName.statusCode, 400);
    const badField = await invoke(event('POST', '/api/secret-viewer/write', {
      cookie: ownerSession,
      body: { name: 'test.x', mode: 'create', fields: { api_key: '' } },
    }));
    assert.strictEqual(badField.statusCode, 400);
    assert.match(body(badField).error, /api_key/);
  });

  it('refuses writes from bearer credentials and other origins', async () => {
    const { token } = await createApiToken(client, { userId: OWNER_ID, issuedBy: OWNER_ID, label: 'test', scopes: ['cards:write'] });
    const bearer = await invoke(event('POST', '/api/secret-viewer/write', {
      headers: { authorization: 'Bearer ' + token },
      body: { name: 'test.x', mode: 'create', fields: { a: 'b' } },
    }));
    assert.strictEqual(bearer.statusCode, 401);
    const foreign = await invoke(event('POST', '/api/secret-viewer/write/options', {
      cookie: ownerSession,
      body: { name: 'test.x' },
      headers: { origin: 'https://evil.example.test' },
    }));
    assert.strictEqual(foreign.statusCode, 403);
  });

  it('rate-limits reveal attempts', async () => {
    await enroll(new Authenticator());
    const statuses: number[] = [];
    for (let attempt = 0; attempt < 11; attempt += 1) {
      statuses.push((await invoke(event('POST', '/api/secret-viewer/reveal', { cookie: ownerSession, body: { name: TEST_SECRET } }))).statusCode);
    }
    assert.deepStrictEqual(statuses.slice(0, 10), Array(10).fill(401));
    assert.strictEqual(statuses[10], 429);
  });

  it('serves the page without values, uncached and unframeable; signed-out visits return here after sign-in', async () => {
    const signedOut = await invoke(event('GET', '/secrets'));
    assert.strictEqual(signedOut.statusCode, 302);
    assert.strictEqual(signedOut.headers!.location, '/login?return_to=%2Fsecrets');
    const page = await invoke(event('GET', '/secrets', { cookie: ownerSession }));
    assert.strictEqual(page.statusCode, 200);
    assert.match(page.headers!['Cache-Control'], /no-store/);
    assert.match(page.headers!['Content-Security-Policy'], /frame-ancestors 'none'/);
    assert.strictEqual(page.headers!['Referrer-Policy'], 'no-referrer');
    assert.ok(!page.body.includes(TEST_VALUE));
    assert.ok(!page.body.includes(TEST_SECRET));
  });

  it('decodes CBOR the authenticator produced', () => {
    assert.deepStrictEqual(decodeCbor(cbor(new Map([['a', 1]]))).value, new Map([['a', 1]]));
  });

  it('preserves deep links through sign-in and serves the protected portal shell for any secret name', async () => {
    for (const path of [`/secrets/${TEST_SECRET}`, '/secrets/no-such.secret', '/secrets/no-such-secret']) {
      const signedOut = await invoke(event('GET', path));
      assert.strictEqual(signedOut.statusCode, 302);
      assert.strictEqual(signedOut.headers!.location, `/login?return_to=${encodeURIComponent(path)}`);

      const page = await invoke(event('GET', path, { cookie: ownerSession }));
      assert.strictEqual(page.statusCode, 200);
      assert.match(page.headers!['Content-Type'], /^text\/html/);
      assert.match(page.headers!['Cache-Control'], /no-store/);
      assert.match(page.headers!['Content-Security-Policy'], /frame-ancestors 'none'/);
      assert.match(page.body, /secrets-page\.js/);
      assert.ok(!page.body.includes(TEST_VALUE));
    }
  });
});

describe('phone sign-in', () => {
  it('detects in-app browsers that Google refuses, and leaves real browsers alone', () => {
    assert.strictEqual(isEmbeddedBrowser(UA), false);
    assert.strictEqual(isEmbeddedBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Mobile Safari/537.36'), false);
    assert.strictEqual(isEmbeddedBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/130.0 Mobile/15E148 Safari/604.1'), false);
    assert.strictEqual(isEmbeddedBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36'), true);
    assert.strictEqual(isEmbeddedBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'), true);
    assert.strictEqual(isEmbeddedBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 [FBAN/FBIOS]'), true);
  });

  it('offers a real account switch after a refused sign-in', () => {
    const page = authErrorPage('not_added');
    assert.match(page.body, /href="\/auth\/switch-account"/);
    assert.match(page.body, /DataTalks\.Club address/);
    assert.doesNotMatch(authErrorPage('disabled').body, /switch-account/);
  });

  describe('routes', () => {
    const saved: Record<string, string | undefined> = {};
    before(() => { for (const [key, value] of Object.entries(ENV)) { saved[key] = process.env[key]; process.env[key] = value; } });
    after(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });

    it('/auth/switch-account ends the shared sign-in session, not just the DataOps one', async () => {
      const response = await invoke(event('GET', '/auth/switch-account'));
      assert.strictEqual(response.statusCode, 302);
      const location = new URL(response.headers!.location);
      assert.strictEqual(`${location.origin}${location.pathname}`, 'https://auth.example.test/logout');
      assert.strictEqual(location.searchParams.get('logout_uri'), `${ORIGIN}/`);
      assert.match(response.headers!['set-cookie'], /dataops_session=;.*Max-Age=0/);
    });

    it('/login in an in-app browser explains how to open the real browser instead of failing at Google', async () => {
      const response = await invoke(event('GET', '/login', { headers: { 'user-agent': 'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/130.0 Mobile Safari/537.36' } }));
      assert.strictEqual(response.statusCode, 200);
      assert.match(response.body, /Open DataOps in your browser/);
      assert.match(response.body, /ops\.example\.test/);
    });
  });
});

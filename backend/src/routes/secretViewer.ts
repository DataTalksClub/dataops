/**
 * The secret viewer: a mobile web page where the owner sees secret NAMES,
 * reveals one value at a time, and adds or updates secrets.
 *
 * Every reveal and every write needs two things at once:
 *
 * 1. the owner's DataTalks.Club SSO browser session (the HttpOnly portal
 *    cookie; bearer tokens and API tokens are refused), and
 * 2. a fresh WebAuthn passkey assertion with user verification — Face ID, a
 *    fingerprint, or a security key PIN — signed over a single-use challenge
 *    that is bound to this session, this purpose and this secret name and
 *    expires in two minutes.
 *
 * A session alone (SSO-only), a password, or a passkey tap without user
 * verification is refused. Only the shared Alexey or Orin owner identities may
 * use the viewer at all. Values travel only in the POST response to a verified
 * reveal and in the POST body of a verified write: never in a URL, a log line,
 * the page HTML, the audit log, or a write's response. Writes go through the
 * same store as `dataops secrets set`.
 *
 * Passkeys are enrolled with a one-time code an admin mints through the CLI
 * (`dataops secrets passkey-code`, a bearer credential, never the browser
 * session), so a stolen browser session cannot add its own passkey.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { browserAuthConfigured, browserAuthOrigin, browserSessionToken } from '../auth/browserAuth';
import { getSecret, listSecrets, writeSecretFields } from '../db/secrets';
import { getUser, getUsersByNormalizedEmail } from '../db/users';
import { isOwnerEmail, OWNER_IDENTITIES_LABEL } from '../identity/operatingIdentities';
import { headerValue } from '../httpHeaders';
import { recordRequestError } from '../requestErrorLog';
import { resolveSecretCipher } from '../secrets/cipher';
import { SECRET_NAME, SECRET_NAME_RULE, SecretInputError, validateFields } from '../secrets/fields';
import {
  addPasskey,
  appendAudit,
  consumeChallenge,
  consumeEnrollmentCode,
  findEnrollmentCode,
  listAudit,
  listPasskeys,
  newEnrollmentCode,
  randomChallenge,
  recordPasskeyUse,
  sessionHash,
  storeChallenge,
  storeEnrollmentCode,
  takeRateLimit,
  type Passkey,
  type ViewerAuditAction,
  type ViewerAuditEntry,
} from '../secretViewer/store';
import { SUPPORTED_ALGORITHMS, WebAuthnError, verifyAssertion, verifyRegistration, type RelyingParty } from '../secretViewer/webauthn';
import type { LambdaEvent, LambdaResponse, User } from '../types';

export const SECRET_VIEWER_API = '/api/secret-viewer';
export const SECRET_VIEWER_ENROLLMENT_CODES = `${SECRET_VIEWER_API}/enrollment-codes`;

/** How long a step-up challenge stays usable: well inside the 5-minute window. */
const CHALLENGE_SECONDS = 120;
const ENROLLMENT_CODE_SECONDS = 15 * 60;
/** The page hides a revealed value after this many seconds. */
export const HIDE_AFTER_SECONDS = 30;

const RATE_WINDOW_SECONDS = 600;
const REVEAL_LIMIT = 10;
const WRITE_LIMIT = 10;
const CHALLENGE_LIMIT = 30;
/** A cancelled passkey prompt no longer uses the code up, so allow a few retries. */
const ENROLL_LIMIT = 10;

const MAX_BODY_BYTES = 16384;

const NO_STORE_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store, max-age=0',
  pragma: 'no-cache',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

function respond(statusCode: number, body: unknown, extra: Record<string, string> = {}): LambdaResponse {
  return { statusCode, headers: { ...NO_STORE_HEADERS, ...extra }, body: JSON.stringify(body) };
}


function relyingParty(): RelyingParty | null {
  const origin = browserAuthOrigin();
  if (!origin) return null;
  return { origin, rpId: new URL(origin).hostname };
}

function requestIp(event: LambdaEvent): string {
  const forwarded = headerValue(event.headers, 'x-forwarded-for').trim();
  const source = (event as { requestContext?: { http?: { sourceIp?: string } } }).requestContext?.http?.sourceIp || '';
  return (forwarded || source).slice(0, 120);
}

function userAgent(event: LambdaEvent): string {
  return headerValue(event.headers, 'user-agent').slice(0, 300);
}

function parseBody(event: LambdaEvent): Record<string, unknown> | null {
  const raw = event.body || '';
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Challenges travel inside clientDataJSON; read it back to find the record. */
function challengeOf(credential: Record<string, unknown>): string | null {
  if (typeof credential.clientDataJSON !== 'string' || credential.clientDataJSON.length > 4096) return null;
  try {
    const data = JSON.parse(Buffer.from(credential.clientDataJSON, 'base64url').toString('utf8')) as { challenge?: unknown };
    return typeof data.challenge === 'string' && /^[A-Za-z0-9_-]{32,128}$/.test(data.challenge) ? data.challenge : null;
  } catch {
    return null;
  }
}

interface ViewerContext {
  user: User;
  sessionHash: string;
  rp: RelyingParty;
  ip: string;
  userAgent: string;
  now: Date;
}

type Gate = { ok: true; context: ViewerContext } | { ok: false; response: LambdaResponse };

/**
 * Only a signed-in browser session of an allowed owner reaches the viewer.
 * Bearer credentials never do, and a POST must come from the portal origin.
 */
async function gate(
  event: LambdaEvent,
  method: string,
  client: DynamoDBDocumentClient,
  browserUserId: string | undefined,
  now: Date,
): Promise<Gate> {
  const rp = relyingParty();
  if (!browserAuthConfigured() || !rp) {
    return { ok: false, response: respond(503, { error: 'Secret viewer needs DataTalks.Club sign-in, which is not configured here' }) };
  }
  const token = browserSessionToken(event);
  if (!browserUserId || !token) {
    return { ok: false, response: respond(401, { error: 'Sign in with DataTalks.Club SSO in the browser to use the secret viewer', code: 'sso_required' }) };
  }
  const user = await getUser(client, browserUserId);
  if (!user || user.disabled) return { ok: false, response: respond(401, { error: 'Unauthorized', code: 'sso_required' }) };
  if (user.role !== 'admin' || !isOwnerEmail(user.email)) {
    return { ok: false, response: respond(403, { error: `Only Alexey or Orin (${OWNER_IDENTITIES_LABEL}) can use the secret viewer`, code: 'not_owner' }) };
  }
  if (method !== 'GET') {
    const origin = headerValue(event.headers, 'origin');
    if (origin !== rp.origin) return { ok: false, response: respond(403, { error: 'Request did not come from the DataOps page', code: 'bad_origin' }) };
    if (!headerValue(event.headers, 'content-type').toLowerCase().startsWith('application/json')) {
      return { ok: false, response: respond(415, { error: 'Send JSON' }) };
    }
  }
  return {
    ok: true,
    context: { user, sessionHash: sessionHash(token), rp, ip: requestIp(event), userAgent: userAgent(event), now },
  };
}

async function limited(
  client: DynamoDBDocumentClient,
  bucket: string,
  limit: number,
  now: Date,
): Promise<LambdaResponse | null> {
  const { allowed, retryAfterSeconds } = await takeRateLimit(client, bucket, limit, RATE_WINDOW_SECONDS, now);
  if (allowed) return null;
  return respond(429, { error: 'Too many attempts. Wait a few minutes and try again.', code: 'rate_limited', retryAfterSeconds }, { 'retry-after': String(retryAfterSeconds) });
}

function auditBase(context: ViewerContext): Pick<ViewerAuditEntry, 'actorId' | 'actorName' | 'ip' | 'userAgent' | 'at'> {
  return {
    actorId: context.user.id,
    actorName: context.user.name,
    ip: context.ip,
    userAgent: context.userAgent,
    at: context.now.toISOString(),
  };
}

async function deny(
  client: DynamoDBDocumentClient,
  context: ViewerContext,
  secretName: string | undefined,
  reason: string,
  status = 403,
  code = 'step_up_required',
  action: ViewerAuditAction = 'reveal_denied',
): Promise<LambdaResponse> {
  await appendAudit(client, { action, ...auditBase(context), ...(secretName ? { secretName } : {}), reason });
  return respond(status, { error: reason, code });
}

/** The command an owner runs (or asks an assistant to run) for a setup code. */
function setupCodeCommand(user: User): string {
  return `dataops secrets passkey-code ${user.email}`;
}

// ── Passkey step-up, shared by reveal and write ─────────────────────────────

type StepUpPurpose = 'reveal' | 'write';

/** Mint a single-use step-up challenge for one secret and one purpose. */
async function stepUpOptions(
  client: DynamoDBDocumentClient,
  context: ViewerContext,
  body: Record<string, unknown>,
  purpose: StepUpPurpose,
): Promise<LambdaResponse> {
  const tooMany = await limited(client, `challenge#${context.user.id}`, CHALLENGE_LIMIT, context.now);
  if (tooMany) return tooMany;
  const name = typeof body.name === 'string' ? body.name : '';
  if (!SECRET_NAME.test(name)) return respond(400, { error: purpose === 'reveal' ? 'Unknown secret name' : SECRET_NAME_RULE });
  const passkeys = await listPasskeys(client, context.user.id);
  if (passkeys.length === 0) {
    const doing = purpose === 'reveal' ? 'revealing' : 'saving';
    return respond(409, { error: `Set up a passkey first: ${doing} needs Face ID, a fingerprint or a security key.`, code: 'passkey_missing' });
  }
  const challenge = randomChallenge();
  await storeChallenge(client, challenge, {
    purpose,
    userId: context.user.id,
    sessionHash: context.sessionHash,
    secretName: name,
    expiresAt: new Date(context.now.getTime() + CHALLENGE_SECONDS * 1000).toISOString(),
  });
  return respond(200, {
    publicKey: {
      challenge,
      rpId: context.rp.rpId,
      allowCredentials: passkeys.map((passkey) => ({ type: 'public-key', id: passkey.credentialId })),
      userVerification: 'required',
      timeout: CHALLENGE_SECONDS * 1000,
    },
  });
}

/**
 * Check a passkey assertion against a challenge minted for this session, this
 * purpose and this secret, and record the passkey's new counter. A refusal
 * carries its reason in plain words.
 */
async function verifyStepUp(
  client: DynamoDBDocumentClient,
  context: ViewerContext,
  purpose: StepUpPurpose,
  name: string,
  credential: Record<string, unknown>,
): Promise<{ ok: true; passkey: Passkey } | { ok: false; reason: string }> {
  const challenge = challengeOf(credential);
  const record = challenge ? await consumeChallenge(client, challenge) : null;
  if (!challenge || !record || record.purpose !== purpose || record.userId !== context.user.id || record.sessionHash !== context.sessionHash) {
    return { ok: false, reason: 'Passkey check is not valid for this session. Try again.' };
  }
  if (record.secretName !== name) return { ok: false, reason: 'Passkey check was for a different secret. Try again.' };
  if (Date.parse(record.expiresAt) <= context.now.getTime()) return { ok: false, reason: 'Passkey check expired. Try again.' };
  const passkeys = await listPasskeys(client, context.user.id);
  const passkey = passkeys.find((candidate) => candidate.credentialId === credential.id);
  if (!passkey) return { ok: false, reason: 'That passkey is not set up for the secret viewer' };
  let signCount: number;
  try {
    ({ signCount } = verifyAssertion({
      id: credential.id,
      clientDataJSON: credential.clientDataJSON,
      authenticatorData: credential.authenticatorData,
      signature: credential.signature,
    }, passkey, challenge, context.rp));
  } catch (error) {
    if (error instanceof WebAuthnError) return { ok: false, reason: error.message };
    throw error;
  }
  await recordPasskeyUse(client, context.user.id, passkey.credentialId, passkey.signCount, signCount, context.now.toISOString());
  return { ok: true, passkey };
}

function credentialOf(body: Record<string, unknown>): Record<string, unknown> | null {
  return body.credential && typeof body.credential === 'object' ? body.credential as Record<string, unknown> : null;
}

// ── Handlers ────────────────────────────────────────────────────────────────

async function overview(client: DynamoDBDocumentClient, context: ViewerContext): Promise<LambdaResponse> {
  const [secrets, passkeys, audit] = await Promise.all([
    listSecrets(client),
    listPasskeys(client, context.user.id),
    listAudit(client),
  ]);
  return respond(200, {
    user: { name: context.user.name, email: context.user.email },
    // Names and field names only, as `dataops secrets list` shows them.
    secrets: secrets.map((secret) => ({ name: secret.name, fields: secret.fields })),
    passkeys: passkeys.map((passkey) => ({ label: passkey.label, createdAt: passkey.createdAt, ...(passkey.lastUsedAt ? { lastUsedAt: passkey.lastUsedAt } : {}) })),
    audit,
    hideAfterSeconds: HIDE_AFTER_SECONDS,
    setupCodeCommand: setupCodeCommand(context.user),
  });
}

async function registrationOptions(client: DynamoDBDocumentClient, context: ViewerContext, body: Record<string, unknown>): Promise<LambdaResponse> {
  const tooMany = await limited(client, `enroll#${context.user.id}`, ENROLL_LIMIT, context.now);
  if (tooMany) return tooMany;
  const code = typeof body.code === 'string' ? body.code.slice(0, 32) : '';
  const newCode = `Make a new one with: ${setupCodeCommand(context.user)}`;
  // Only looked up here: the code is used up when the passkey is saved, so a
  // cancelled or failed passkey prompt can be retried with the same code.
  const enrollment = code ? await findEnrollmentCode(client, code) : null;
  if (!enrollment) {
    return respond(403, { error: `That setup code was not found or was already used. Codes look like ABCD-2345. ${newCode}`, code: 'bad_enrollment_code', reason: 'unknown' });
  }
  if (Date.parse(enrollment.expiresAt) <= context.now.getTime()) {
    return respond(403, { error: `That setup code expired: codes work for 15 minutes. ${newCode}`, code: 'bad_enrollment_code', reason: 'expired' });
  }
  if (enrollment.userId !== context.user.id) {
    return respond(403, { error: `That setup code was made for another account. ${newCode}`, code: 'bad_enrollment_code', reason: 'other_account' });
  }
  const challenge = randomChallenge();
  await storeChallenge(client, challenge, {
    purpose: 'register',
    userId: context.user.id,
    sessionHash: context.sessionHash,
    enrollmentKey: enrollment.key,
    expiresAt: new Date(context.now.getTime() + CHALLENGE_SECONDS * 1000).toISOString(),
  });
  const existing = await listPasskeys(client, context.user.id);
  return respond(200, {
    publicKey: {
      challenge,
      rp: { id: context.rp.rpId, name: 'DataOps' },
      user: { id: Buffer.from(context.user.id).toString('base64url'), name: context.user.email, displayName: context.user.name },
      pubKeyCredParams: SUPPORTED_ALGORITHMS.map((alg) => ({ type: 'public-key', alg })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
      attestation: 'none',
      excludeCredentials: existing.map((passkey) => ({ type: 'public-key', id: passkey.credentialId })),
      timeout: CHALLENGE_SECONDS * 1000,
    },
  });
}

async function registerPasskey(client: DynamoDBDocumentClient, context: ViewerContext, body: Record<string, unknown>): Promise<LambdaResponse> {
  const credential = credentialOf(body);
  const challenge = credential ? challengeOf(credential) : null;
  const record = challenge ? await consumeChallenge(client, challenge) : null;
  if (!credential || !challenge || !record || record.purpose !== 'register' || record.userId !== context.user.id
    || record.sessionHash !== context.sessionHash || !record.enrollmentKey || Date.parse(record.expiresAt) <= context.now.getTime()) {
    return respond(403, { error: 'Passkey setup took too long. Tap Set up passkey again; your setup code still works.', code: 'bad_challenge' });
  }
  let verified;
  try {
    verified = verifyRegistration({ id: credential.id, clientDataJSON: credential.clientDataJSON, attestationObject: credential.attestationObject }, challenge, context.rp);
  } catch (error) {
    if (error instanceof WebAuthnError) return respond(403, { error: error.message, code: 'passkey_rejected' });
    throw error;
  }
  if (!await consumeEnrollmentCode(client, record.enrollmentKey)) {
    return respond(403, { error: `That setup code was already used. Make a new one with: ${setupCodeCommand(context.user)}`, code: 'bad_enrollment_code', reason: 'used' });
  }
  const label = (typeof body.label === 'string' ? body.label.trim() : '').slice(0, 60) || 'Passkey';
  await addPasskey(client, context.user.id, { ...verified, label, createdAt: context.now.toISOString() });
  await appendAudit(client, { action: 'passkey_added', ...auditBase(context), passkeyLabel: label });
  return respond(201, { passkey: { label, createdAt: context.now.toISOString() } });
}

async function reveal(client: DynamoDBDocumentClient, context: ViewerContext, body: Record<string, unknown>): Promise<LambdaResponse> {
  const name = typeof body.name === 'string' && SECRET_NAME.test(body.name) ? body.name : undefined;
  const tooMany = await limited(client, `reveal#${context.user.id}`, REVEAL_LIMIT, context.now);
  if (tooMany) {
    await appendAudit(client, { action: 'reveal_denied', ...auditBase(context), ...(name ? { secretName: name } : {}), reason: 'Rate limited' });
    return tooMany;
  }
  if (!name) return deny(client, context, undefined, 'Unknown secret name', 400, 'bad_request');
  const credential = credentialOf(body);
  if (!credential) {
    // A signed-in session alone, or anything else that is not a passkey
    // assertion (a password, a token), never reveals a value.
    return deny(client, context, name, 'Revealing needs your passkey (Face ID, fingerprint or security key); signing in alone is not enough', 401, 'passkey_required');
  }
  const stepUp = await verifyStepUp(client, context, 'reveal', name, credential);
  if (!stepUp.ok) return deny(client, context, name, stepUp.reason);
  const secret = await getSecret(client, resolveSecretCipher(), name, context.user.id, { client: 'portal', actorName: context.user.name });
  if (!secret) return deny(client, context, name, 'That secret no longer exists', 404, 'not_found');
  await appendAudit(client, { action: 'reveal', ...auditBase(context), secretName: name, passkeyLabel: stepUp.passkey.label });
  return respond(200, { name, fields: secret.fields, hideAfterSeconds: HIDE_AFTER_SECONDS });
}

/**
 * Create a secret, or set fields on an existing one while keeping the rest,
 * after a fresh passkey step-up made for this secret. The response names the
 * secret and its fields; a value never comes back.
 */
async function write(client: DynamoDBDocumentClient, context: ViewerContext, body: Record<string, unknown>): Promise<LambdaResponse> {
  const name = typeof body.name === 'string' && SECRET_NAME.test(body.name) ? body.name : undefined;
  const tooMany = await limited(client, `write#${context.user.id}`, WRITE_LIMIT, context.now);
  if (tooMany) {
    await appendAudit(client, { action: 'write_denied', ...auditBase(context), ...(name ? { secretName: name } : {}), reason: 'Rate limited' });
    return tooMany;
  }
  if (!name) return respond(400, { error: SECRET_NAME_RULE, code: 'bad_request' });
  const mode = body.mode === 'create' || body.mode === 'update' ? body.mode : null;
  if (!mode) return respond(400, { error: 'mode must be create or update', code: 'bad_request' });
  let fields: Record<string, string>;
  try {
    fields = validateFields(body.fields);
  } catch (error) {
    if (error instanceof SecretInputError) return respond(400, { error: error.message, code: 'bad_request' });
    throw error;
  }
  const credential = credentialOf(body);
  if (!credential) {
    return deny(client, context, name, 'Saving needs your passkey (Face ID, fingerprint or security key); signing in alone is not enough', 401, 'passkey_required', 'write_denied');
  }
  const stepUp = await verifyStepUp(client, context, 'write', name, credential);
  if (!stepUp.ok) return deny(client, context, name, stepUp.reason, 403, 'step_up_required', 'write_denied');
  let result;
  try {
    result = await writeSecretFields(client, resolveSecretCipher(), { name, fields, actorId: context.user.id, mode });
  } catch (error) {
    if (error instanceof SecretInputError) return respond(400, { error: error.message, code: 'bad_request' });
    throw error;
  }
  if (!result.ok) {
    const reason = result.reason === 'exists' ? `A secret named ${name} already exists. Use Update on it instead.`
      : result.reason === 'missing' ? `There is no secret named ${name} to update.`
        : `${name} changed while you were saving. Try again.`;
    return deny(client, context, name, reason, 409, result.reason, 'write_denied');
  }
  const written = Object.keys(fields).sort();
  await appendAudit(client, {
    action: mode === 'create' ? 'secret_created' : 'secret_updated',
    ...auditBase(context),
    secretName: name,
    fields: written,
    passkeyLabel: stepUp.passkey.label,
  });
  return respond(mode === 'create' ? 201 : 200, {
    secret: { name, fields: result.meta.fields, written, updatedAt: result.meta.updatedAt },
  });
}

/**
 * Browser routes under /api/secret-viewer, except enrollment codes. Called
 * before the bearer middleware so a bearer credential never reaches them.
 */
export async function handleSecretViewerRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
  browserUserId: string | undefined,
  now = new Date(),
): Promise<LambdaResponse | null> {
  if (path !== SECRET_VIEWER_API && !path.startsWith(`${SECRET_VIEWER_API}/`)) return null;
  if (path === SECRET_VIEWER_ENROLLMENT_CODES) return null;
  try {
    const access = await gate(event, method, client, browserUserId, now);
    if (!access.ok) return access.response;
    const { context } = access;
    if (path === SECRET_VIEWER_API) {
      return method === 'GET' ? await overview(client, context) : respond(405, { error: 'Method not allowed' });
    }
    if (method !== 'POST') return respond(405, { error: 'Method not allowed' });
    const body = parseBody(event);
    if (!body) return respond(400, { error: 'Send a JSON object' });
    switch (path) {
      case `${SECRET_VIEWER_API}/passkeys/options`: return await registrationOptions(client, context, body);
      case `${SECRET_VIEWER_API}/passkeys`: return await registerPasskey(client, context, body);
      case `${SECRET_VIEWER_API}/reveal/options`: return await stepUpOptions(client, context, body, 'reveal');
      case `${SECRET_VIEWER_API}/reveal`: return await reveal(client, context, body);
      case `${SECRET_VIEWER_API}/write/options`: return await stepUpOptions(client, context, body, 'write');
      case `${SECRET_VIEWER_API}/write`: return await write(client, context, body);
      default: return respond(404, { error: 'Not found' });
    }
  } catch (error) {
    recordRequestError(error);
    return respond(500, { error: 'Internal server error' });
  }
}

/**
 * POST /api/secret-viewer/enrollment-codes — an admin on the CLI (bearer
 * credential) mints a one-time passkey setup code for an owner, named by
 * email. A browser session cannot mint codes, so it cannot enroll a passkey
 * by itself.
 */
export async function handleSecretViewerEnrollmentCodes(
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
  browserUserId: string | undefined,
  now = new Date(),
): Promise<LambdaResponse> {
  if (method !== 'POST') return respond(405, { error: 'Method not allowed' });
  const actorId = headerValue(event.headers, 'x-user-id');
  if (browserUserId || !actorId) {
    return respond(403, { error: 'Setup codes are created with the dataops CLI, not from a browser session', code: 'cli_required' });
  }
  const actor = await getUser(client, actorId);
  if (!actor || actor.disabled || actor.role !== 'admin') return respond(403, { error: 'Admin access required' });
  const body = parseBody(event) || {};
  const email = typeof body.email === 'string' ? body.email : '';
  const matches = isOwnerEmail(email) ? (await getUsersByNormalizedEmail(client, email)).filter((user) => !user.disabled) : [];
  const target = matches.length === 1 && matches[0].role === 'admin' ? matches[0] : null;
  if (!target) return respond(400, { error: `email must be Alexey's or Orin's (${OWNER_IDENTITIES_LABEL})` });
  const code = newEnrollmentCode();
  const expiresAt = new Date(now.getTime() + ENROLLMENT_CODE_SECONDS * 1000).toISOString();
  await storeEnrollmentCode(client, code, { userId: target.id, createdBy: actor.id, expiresAt });
  await appendAudit(client, {
    action: 'enrollment_code_created',
    actorId: actor.id,
    actorName: actor.name,
    ip: requestIp(event),
    userAgent: userAgent(event),
    at: now.toISOString(),
  });
  return respond(201, { code, email: target.email, expiresAt });
}

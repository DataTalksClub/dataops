/**
 * The secret viewer: a mobile web page where the owner sees secret NAMES and
 * reveals one value at a time.
 *
 * Every reveal needs two things at once:
 *
 * 1. the owner's DataTalks.Club SSO browser session (the HttpOnly portal
 *    cookie; bearer tokens and API tokens are refused), and
 * 2. a fresh WebAuthn passkey assertion with user verification — Face ID, a
 *    fingerprint, or a security key PIN — signed over a single-use challenge
 *    that is bound to this session and this secret name and expires in two
 *    minutes.
 *
 * A session alone (SSO-only), a password, or a passkey tap without user
 * verification is refused. Only the user ids in SECRET_VIEWER_USER_IDS may
 * use the viewer at all. Values travel only in the POST response to a verified
 * reveal: never in a URL, a log line, the page HTML, or the audit log.
 *
 * Passkeys are enrolled with a one-time code an admin mints through the CLI
 * (a bearer credential, never the browser session), so a stolen browser session
 * cannot add its own passkey.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { browserAuthConfigured, browserAuthOrigin, browserSessionToken } from '../auth/browserAuth';
import { getSecret, listSecrets } from '../db/secrets';
import { getUser } from '../db/users';
import { headerValue } from '../httpHeaders';
import { recordRequestError } from '../requestErrorLog';
import { resolveSecretCipher } from '../secrets/cipher';
import {
  addPasskey,
  appendAudit,
  consumeChallenge,
  consumeEnrollmentCode,
  listAudit,
  listPasskeys,
  newEnrollmentCode,
  randomChallenge,
  recordPasskeyUse,
  sessionHash,
  storeChallenge,
  storeEnrollmentCode,
  takeRateLimit,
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
const CHALLENGE_LIMIT = 30;
const ENROLL_LIMIT = 5;

const SECRET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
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

/** The user ids allowed to use the viewer. Empty means nobody: fail closed. */
export function secretViewerOwners(): Set<string> {
  return new Set((process.env.SECRET_VIEWER_USER_IDS || '').split(',').map((id) => id.trim()).filter(Boolean));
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
  if (!secretViewerOwners().has(browserUserId)) {
    return { ok: false, response: respond(403, { error: 'Your account is not allowed to view secrets here', code: 'not_owner' }) };
  }
  const user = await getUser(client, browserUserId);
  if (!user || user.disabled) return { ok: false, response: respond(401, { error: 'Unauthorized', code: 'sso_required' }) };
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
): Promise<LambdaResponse> {
  await appendAudit(client, { action: 'reveal_denied', ...auditBase(context), ...(secretName ? { secretName } : {}), reason });
  return respond(status, { error: reason, code });
}

// ── Handlers ────────────────────────────────────────────────────────────────

async function overview(client: DynamoDBDocumentClient, context: ViewerContext): Promise<LambdaResponse> {
  const [secrets, passkeys, audit] = await Promise.all([
    listSecrets(client),
    listPasskeys(client, context.user.id),
    listAudit(client),
  ]);
  return respond(200, {
    user: { name: context.user.name },
    secrets: secrets.map((secret) => secret.name),
    passkeys: passkeys.map((passkey) => ({ label: passkey.label, createdAt: passkey.createdAt, ...(passkey.lastUsedAt ? { lastUsedAt: passkey.lastUsedAt } : {}) })),
    audit,
    hideAfterSeconds: HIDE_AFTER_SECONDS,
  });
}

async function registrationOptions(client: DynamoDBDocumentClient, context: ViewerContext, body: Record<string, unknown>): Promise<LambdaResponse> {
  const tooMany = await limited(client, `enroll#${context.user.id}`, ENROLL_LIMIT, context.now);
  if (tooMany) return tooMany;
  const code = typeof body.code === 'string' ? body.code.slice(0, 32) : '';
  const enrollment = code ? await consumeEnrollmentCode(client, code) : null;
  if (!enrollment || enrollment.userId !== context.user.id || Date.parse(enrollment.expiresAt) <= context.now.getTime()) {
    return respond(403, { error: 'That setup code is not valid. Ask for a new one; each code works once for 15 minutes.', code: 'bad_enrollment_code' });
  }
  const challenge = randomChallenge();
  await storeChallenge(client, challenge, {
    purpose: 'register',
    userId: context.user.id,
    sessionHash: context.sessionHash,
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
  const credential = body.credential && typeof body.credential === 'object' ? body.credential as Record<string, unknown> : null;
  const challenge = credential ? challengeOf(credential) : null;
  const record = challenge ? await consumeChallenge(client, challenge) : null;
  if (!credential || !challenge || !record || record.purpose !== 'register' || record.userId !== context.user.id
    || record.sessionHash !== context.sessionHash || Date.parse(record.expiresAt) <= context.now.getTime()) {
    return respond(403, { error: 'Passkey setup expired. Start again with a new setup code.', code: 'bad_challenge' });
  }
  let verified;
  try {
    verified = verifyRegistration({ id: credential.id, clientDataJSON: credential.clientDataJSON, attestationObject: credential.attestationObject }, challenge, context.rp);
  } catch (error) {
    if (error instanceof WebAuthnError) return respond(403, { error: error.message, code: 'passkey_rejected' });
    throw error;
  }
  const label = (typeof body.label === 'string' ? body.label.trim() : '').slice(0, 60) || 'Passkey';
  await addPasskey(client, context.user.id, { ...verified, label, createdAt: context.now.toISOString() });
  await appendAudit(client, { action: 'passkey_added', ...auditBase(context), passkeyLabel: label });
  return respond(201, { passkey: { label, createdAt: context.now.toISOString() } });
}

async function revealOptions(client: DynamoDBDocumentClient, context: ViewerContext, body: Record<string, unknown>): Promise<LambdaResponse> {
  const tooMany = await limited(client, `challenge#${context.user.id}`, CHALLENGE_LIMIT, context.now);
  if (tooMany) return tooMany;
  const name = typeof body.name === 'string' ? body.name : '';
  if (!SECRET_NAME.test(name)) return respond(400, { error: 'Unknown secret name' });
  const passkeys = await listPasskeys(client, context.user.id);
  if (passkeys.length === 0) {
    return respond(409, { error: 'Set up a passkey first: revealing needs Face ID, a fingerprint or a security key.', code: 'passkey_missing' });
  }
  const challenge = randomChallenge();
  await storeChallenge(client, challenge, {
    purpose: 'reveal',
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

async function reveal(client: DynamoDBDocumentClient, context: ViewerContext, body: Record<string, unknown>): Promise<LambdaResponse> {
  const name = typeof body.name === 'string' && SECRET_NAME.test(body.name) ? body.name : undefined;
  const tooMany = await limited(client, `reveal#${context.user.id}`, REVEAL_LIMIT, context.now);
  if (tooMany) {
    await appendAudit(client, { action: 'reveal_denied', ...auditBase(context), ...(name ? { secretName: name } : {}), reason: 'Rate limited' });
    return tooMany;
  }
  if (!name) return deny(client, context, undefined, 'Unknown secret name', 400, 'bad_request');
  const credential = body.credential && typeof body.credential === 'object' ? body.credential as Record<string, unknown> : null;
  if (!credential) {
    // A signed-in session alone, or anything else that is not a passkey
    // assertion (a password, a token), never reveals a value.
    return deny(client, context, name, 'Revealing needs your passkey (Face ID, fingerprint or security key); signing in alone is not enough', 401, 'passkey_required');
  }
  const challenge = challengeOf(credential);
  const record = challenge ? await consumeChallenge(client, challenge) : null;
  if (!challenge || !record || record.purpose !== 'reveal' || record.userId !== context.user.id || record.sessionHash !== context.sessionHash) {
    return deny(client, context, name, 'Passkey check is not valid for this session. Try again.');
  }
  if (record.secretName !== name) return deny(client, context, name, 'Passkey check was for a different secret. Try again.');
  if (Date.parse(record.expiresAt) <= context.now.getTime()) return deny(client, context, name, 'Passkey check expired. Try again.');
  const passkeys = await listPasskeys(client, context.user.id);
  const passkey = passkeys.find((candidate) => candidate.credentialId === credential.id);
  if (!passkey) return deny(client, context, name, 'That passkey is not set up for the secret viewer');
  let signCount: number;
  try {
    ({ signCount } = verifyAssertion({
      id: credential.id,
      clientDataJSON: credential.clientDataJSON,
      authenticatorData: credential.authenticatorData,
      signature: credential.signature,
    }, passkey, challenge, context.rp));
  } catch (error) {
    if (error instanceof WebAuthnError) return deny(client, context, name, error.message);
    throw error;
  }
  await recordPasskeyUse(client, context.user.id, passkey.credentialId, passkey.signCount, signCount, context.now.toISOString());
  const secret = await getSecret(client, resolveSecretCipher(), name, context.user.id);
  if (!secret) return deny(client, context, name, 'That secret no longer exists', 404, 'not_found');
  await appendAudit(client, { action: 'reveal', ...auditBase(context), secretName: name, passkeyLabel: passkey.label });
  return respond(200, { name, fields: secret.fields, hideAfterSeconds: HIDE_AFTER_SECONDS });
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
      case `${SECRET_VIEWER_API}/reveal/options`: return await revealOptions(client, context, body);
      case `${SECRET_VIEWER_API}/reveal`: return await reveal(client, context, body);
      default: return respond(404, { error: 'Not found' });
    }
  } catch (error) {
    recordRequestError(error);
    return respond(500, { error: 'Internal server error' });
  }
}

/**
 * POST /api/secret-viewer/enrollment-codes — an admin on the CLI (bearer
 * credential) mints a one-time passkey setup code for an allowed owner. A
 * browser session cannot mint codes, so it cannot enroll a passkey by itself.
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
  const userId = typeof body.userId === 'string' ? body.userId : '';
  if (!secretViewerOwners().has(userId)) return respond(400, { error: 'userId must be an account allowed to use the secret viewer' });
  const code = newEnrollmentCode();
  const expiresAt = new Date(now.getTime() + ENROLLMENT_CODE_SECONDS * 1000).toISOString();
  await storeEnrollmentCode(client, code, { userId, createdBy: actor.id, expiresAt });
  await appendAudit(client, {
    action: 'enrollment_code_created',
    actorId: actor.id,
    actorName: actor.name,
    ip: requestIp(event),
    userAgent: userAgent(event),
    at: now.toISOString(),
  });
  return respond(201, { code, userId, expiresAt });
}

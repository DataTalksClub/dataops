/**
 * WebAuthn (passkey) verification for the secret viewer, with no third-party
 * dependency: a minimal CBOR reader for attestation objects, COSE key import,
 * and the registration and assertion checks the viewer relies on.
 *
 * Every check fails closed. Both ceremonies require the authenticator's
 * user-verified (UV) flag: a passkey unlocked with Face ID, a fingerprint, or a
 * security key PIN. User presence alone (a tap) is not enough.
 */

import { createHash, createPublicKey, timingSafeEqual, verify, type KeyObject } from 'node:crypto';

export class WebAuthnError extends Error {}

const FLAG_USER_PRESENT = 0x01;
const FLAG_USER_VERIFIED = 0x04;
const FLAG_ATTESTED_CREDENTIAL = 0x40;

/** COSE algorithm ids the viewer accepts: ES256, EdDSA, RS256. */
export const SUPPORTED_ALGORITHMS = [-7, -8, -257] as const;

// ── CBOR (RFC 8949), the subset attestation objects use ─────────────────────

type CborValue = number | bigint | string | boolean | null | undefined | Buffer | CborValue[] | Map<CborValue, CborValue>;

function readCbor(buffer: Buffer, start: number): { value: CborValue; next: number } {
  if (start >= buffer.length) throw new WebAuthnError('Truncated CBOR');
  const initial = buffer[start];
  const major = initial >> 5;
  const info = initial & 0x1f;
  let offset = start + 1;
  let length: number;
  if (info < 24) {
    length = info;
  } else if (info === 24) {
    length = buffer.readUInt8(offset); offset += 1;
  } else if (info === 25) {
    length = buffer.readUInt16BE(offset); offset += 2;
  } else if (info === 26) {
    length = buffer.readUInt32BE(offset); offset += 4;
  } else if (info === 27) {
    const big = buffer.readBigUInt64BE(offset); offset += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new WebAuthnError('CBOR length too large');
    length = Number(big);
  } else {
    throw new WebAuthnError('Unsupported CBOR encoding');
  }
  switch (major) {
    case 0: return { value: length, next: offset };
    case 1: return { value: -1 - length, next: offset };
    case 2:
    case 3: {
      if (offset + length > buffer.length) throw new WebAuthnError('Truncated CBOR');
      const bytes = buffer.subarray(offset, offset + length);
      return { value: major === 2 ? Buffer.from(bytes) : bytes.toString('utf8'), next: offset + length };
    }
    case 4: {
      const items: CborValue[] = [];
      for (let index = 0; index < length; index += 1) {
        const item = readCbor(buffer, offset);
        items.push(item.value);
        offset = item.next;
      }
      return { value: items, next: offset };
    }
    case 5: {
      const map = new Map<CborValue, CborValue>();
      for (let index = 0; index < length; index += 1) {
        const key = readCbor(buffer, offset);
        const entry = readCbor(buffer, key.next);
        map.set(key.value, entry.value);
        offset = entry.next;
      }
      return { value: map, next: offset };
    }
    case 7:
      if (info === 20) return { value: false, next: offset };
      if (info === 21) return { value: true, next: offset };
      if (info === 22) return { value: null, next: offset };
      throw new WebAuthnError('Unsupported CBOR simple value');
    default:
      throw new WebAuthnError('Unsupported CBOR type');
  }
}

/** Decode one CBOR item; `next` is where the following data starts. */
export function decodeCbor(buffer: Buffer, start = 0): { value: CborValue; next: number } {
  return readCbor(buffer, start);
}

// ── Helpers ─────────────────────────────────────────────────────────────────

function sha256(data: Buffer | string): Buffer {
  return createHash('sha256').update(data).digest();
}

function fromBase64url(value: unknown, what: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+={0,2}$/.test(value) || value.length > 16384) {
    throw new WebAuthnError(`${what} is missing or malformed`);
  }
  return Buffer.from(value, 'base64url');
}

function equalBytes(left: Buffer, right: Buffer): boolean {
  return left.length === right.length && timingSafeEqual(left, right);
}

interface ClientData { type: string; challenge: string; origin: string; crossOrigin?: boolean }

function parseClientData(raw: Buffer): ClientData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new WebAuthnError('clientDataJSON is not JSON');
  }
  const data = parsed as Partial<ClientData>;
  if (!data || typeof data.type !== 'string' || typeof data.challenge !== 'string' || typeof data.origin !== 'string') {
    throw new WebAuthnError('clientDataJSON is incomplete');
  }
  return data as ClientData;
}

function checkClientData(data: ClientData, type: string, challenge: string, origin: string): void {
  if (data.type !== type) throw new WebAuthnError('Wrong WebAuthn ceremony type');
  if (!equalBytes(Buffer.from(data.challenge), Buffer.from(challenge))) throw new WebAuthnError('Challenge does not match');
  if (data.origin !== origin) throw new WebAuthnError('Origin does not match');
  if (data.crossOrigin === true) throw new WebAuthnError('Cross-origin ceremonies are not accepted');
}

interface AuthenticatorData {
  rpIdHash: Buffer;
  flags: number;
  signCount: number;
  credentialId?: Buffer;
  publicKey?: Map<CborValue, CborValue>;
}

function parseAuthenticatorData(data: Buffer): AuthenticatorData {
  if (data.length < 37) throw new WebAuthnError('Authenticator data is too short');
  const result: AuthenticatorData = {
    rpIdHash: data.subarray(0, 32),
    flags: data[32],
    signCount: data.readUInt32BE(33),
  };
  if (result.flags & FLAG_ATTESTED_CREDENTIAL) {
    if (data.length < 55) throw new WebAuthnError('Attested credential data is truncated');
    const idLength = data.readUInt16BE(53);
    const idEnd = 55 + idLength;
    if (idLength === 0 || idLength > 1023 || data.length < idEnd) throw new WebAuthnError('Credential id is malformed');
    result.credentialId = Buffer.from(data.subarray(55, idEnd));
    const key = decodeCbor(data, idEnd);
    if (!(key.value instanceof Map)) throw new WebAuthnError('Credential public key is malformed');
    result.publicKey = key.value;
  }
  return result;
}

function checkFlags(auth: AuthenticatorData, rpId: string): void {
  if (!equalBytes(auth.rpIdHash, sha256(rpId))) throw new WebAuthnError('Relying party does not match');
  if (!(auth.flags & FLAG_USER_PRESENT)) throw new WebAuthnError('User presence was not confirmed');
  if (!(auth.flags & FLAG_USER_VERIFIED)) {
    throw new WebAuthnError('The passkey did not verify you with biometrics, a PIN or a security key');
  }
}

/** Import a COSE_Key as a Node public key, returned as a JWK for storage. */
export function coseToJwk(cose: Map<CborValue, CborValue>): { alg: number; jwk: Record<string, string> } {
  const kty = cose.get(1);
  const alg = cose.get(3);
  const bytes = (label: number): string => {
    const value = cose.get(label);
    if (!Buffer.isBuffer(value)) throw new WebAuthnError('Credential public key is incomplete');
    return value.toString('base64url');
  };
  if (kty === 2 && alg === -7 && cose.get(-1) === 1) {
    return { alg, jwk: { kty: 'EC', crv: 'P-256', x: bytes(-2), y: bytes(-3) } };
  }
  if (kty === 1 && alg === -8 && cose.get(-1) === 6) {
    return { alg, jwk: { kty: 'OKP', crv: 'Ed25519', x: bytes(-2) } };
  }
  if (kty === 3 && alg === -257) {
    return { alg, jwk: { kty: 'RSA', n: bytes(-1), e: bytes(-2) } };
  }
  throw new WebAuthnError('Unsupported passkey algorithm');
}

function publicKeyOf(jwk: Record<string, string>): KeyObject {
  return createPublicKey({ key: jwk, format: 'jwk' });
}

function verifySignature(alg: number, jwk: Record<string, string>, data: Buffer, signature: Buffer): boolean {
  const key = publicKeyOf(jwk);
  if (alg === -7) return verify('sha256', data, { key, dsaEncoding: 'der' }, signature);
  if (alg === -257) return verify('sha256', data, key, signature);
  if (alg === -8) return verify(null, data, key, signature);
  return false;
}

// ── Ceremonies ──────────────────────────────────────────────────────────────

export interface RelyingParty { rpId: string; origin: string }

export interface RegistrationInput {
  id: unknown;
  clientDataJSON: unknown;
  attestationObject: unknown;
}

export interface VerifiedRegistration {
  credentialId: string;
  alg: number;
  jwk: Record<string, string>;
  signCount: number;
}

/**
 * Verify a `navigator.credentials.create()` response. Attestation statements
 * are not evaluated (the viewer requests `attestation: 'none'`); what matters is
 * that the new credential is bound to this origin and was user-verified.
 */
export function verifyRegistration(input: RegistrationInput, expectedChallenge: string, rp: RelyingParty): VerifiedRegistration {
  const clientDataRaw = fromBase64url(input.clientDataJSON, 'clientDataJSON');
  checkClientData(parseClientData(clientDataRaw), 'webauthn.create', expectedChallenge, rp.origin);
  const attestation = decodeCbor(fromBase64url(input.attestationObject, 'attestationObject')).value;
  if (!(attestation instanceof Map)) throw new WebAuthnError('attestationObject is malformed');
  const authData = attestation.get('authData');
  if (!Buffer.isBuffer(authData)) throw new WebAuthnError('attestationObject has no authenticator data');
  const auth = parseAuthenticatorData(authData);
  checkFlags(auth, rp.rpId);
  if (!auth.credentialId || !auth.publicKey) throw new WebAuthnError('No credential was created');
  const credentialId = auth.credentialId.toString('base64url');
  if (typeof input.id !== 'string' || input.id !== credentialId) throw new WebAuthnError('Credential id does not match');
  const { alg, jwk } = coseToJwk(auth.publicKey);
  publicKeyOf(jwk);
  return { credentialId, alg, jwk, signCount: auth.signCount };
}

export interface AssertionInput {
  id: unknown;
  clientDataJSON: unknown;
  authenticatorData: unknown;
  signature: unknown;
}

export interface StoredCredential { credentialId: string; alg: number; jwk: Record<string, string>; signCount: number }

/**
 * Verify a `navigator.credentials.get()` response against a stored passkey.
 * Returns the new signature counter to persist.
 */
export function verifyAssertion(
  input: AssertionInput,
  credential: StoredCredential,
  expectedChallenge: string,
  rp: RelyingParty,
): { signCount: number } {
  if (typeof input.id !== 'string' || input.id !== credential.credentialId) throw new WebAuthnError('Unknown passkey');
  const clientDataRaw = fromBase64url(input.clientDataJSON, 'clientDataJSON');
  checkClientData(parseClientData(clientDataRaw), 'webauthn.get', expectedChallenge, rp.origin);
  const authData = fromBase64url(input.authenticatorData, 'authenticatorData');
  const auth = parseAuthenticatorData(authData);
  checkFlags(auth, rp.rpId);
  const signature = fromBase64url(input.signature, 'signature');
  const signed = Buffer.concat([authData, sha256(clientDataRaw)]);
  let valid = false;
  try {
    valid = verifySignature(credential.alg, credential.jwk, signed, signature);
  } catch {
    valid = false;
  }
  if (!valid) throw new WebAuthnError('Passkey signature is invalid');
  // Counters are optional (synced passkeys report 0); when an authenticator
  // does count, a value that fails to increase signals a cloned key.
  if ((auth.signCount !== 0 || credential.signCount !== 0) && auth.signCount <= credential.signCount) {
    throw new WebAuthnError('Passkey counter did not increase');
  }
  return { signCount: auth.signCount };
}

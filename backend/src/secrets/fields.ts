import { MAX_PAYLOAD_BYTES } from './cipher';

/**
 * The shape rules for a secret, shared by the CLI route (`dataops secrets
 * set`) and the web form on /secrets, so both write the same thing. Error
 * messages name fields, never values.
 */

/** Names are stable, pipe-safe identifiers: lowercase, no spaces. */
export const SECRET_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const FIELD_KEY = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export const MAX_FIELDS = 32;
export const MAX_FIELD_VALUE_CHARS = 4096;
/** Leave headroom under the KMS 4 KiB plaintext cap for the JSON envelope. */
const MAX_PAYLOAD_JSON_BYTES = MAX_PAYLOAD_BYTES - 512;

export const SECRET_NAME_RULE = 'Secret names are 1-64 characters of lowercase letters, digits, ".", "_", "-"';

export class SecretInputError extends Error {}

/** Validate a `{ field: value }` object; throws SecretInputError. */
export function validateFields(fields: unknown): Record<string, string> {
  if (!fields || typeof fields !== 'object' || Array.isArray(fields)) {
    throw new SecretInputError('fields must be an object of string values');
  }
  const entries = Object.entries(fields as Record<string, unknown>);
  if (entries.length === 0) throw new SecretInputError('fields must contain at least one entry');
  if (entries.length > MAX_FIELDS) throw new SecretInputError(`A secret holds at most ${MAX_FIELDS} fields`);
  const result: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!FIELD_KEY.test(key)) {
      throw new SecretInputError(`Field name '${key.slice(0, 16)}' is invalid: use letters, digits, '_', '.', '-' starting with a letter`);
    }
    if (typeof value !== 'string' || value.length === 0) {
      throw new SecretInputError(`Field '${key}' must be a non-empty string`);
    }
    if (value.length > MAX_FIELD_VALUE_CHARS) {
      throw new SecretInputError(`Field '${key}' exceeds ${MAX_FIELD_VALUE_CHARS} characters`);
    }
    result[key] = value;
  }
  assertStorable(result);
  return result;
}

/** The whole field set must fit in one encrypted payload. */
export function assertStorable(fields: Record<string, string>): void {
  if (Object.keys(fields).length > MAX_FIELDS) throw new SecretInputError(`A secret holds at most ${MAX_FIELDS} fields`);
  if (Buffer.byteLength(JSON.stringify(fields), 'utf8') > MAX_PAYLOAD_JSON_BYTES) {
    throw new SecretInputError('Secret payload is too large for encrypted storage');
  }
}

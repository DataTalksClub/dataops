/**
 * Test fixture: a copy of DataTalksClub/auth dtc_device_login/login.mjs with
 * one change, a zero-delay default `sleep`, so CLI tests do not wait out real
 * poll intervals. Refresh it from the auth repo when the loop changes.
 *
 * One device-login flow for apps on the DTC shared auth layer.
 *
 * Mirrors dtc_device_login/__init__.py. Apps mint their own credential after
 * the operator approves the code; this module owns the start, prompt, and poll.
 */

export const GRANT_TYPE = "urn:ietf:params:oauth:grant-type:device_code";
export const START_PATH = "/api/auth/device";
export const TOKEN_PATH = "/api/auth/device/token";
export const SLOW_DOWN_SECONDS = 5;
export const START_ATTEMPTS = 3;
export const MAX_TRANSIENT_FAILURES = 20;
const RFC_ERRORS = new Set(["authorization_pending", "slow_down", "access_denied", "expired_token"]);

export class DeviceLoginError extends Error {
  constructor(message, code = "error", { description = "", cause } = {}) {
    super(message, cause === undefined ? undefined : { cause });
    this.name = "DeviceLoginError";
    this.code = code;
    this.description = description;
  }
}

/** A 5xx answer without an RFC 8628 error code. */
export class TransientServerError extends Error {
  constructor(url, status) {
    super(`HTTP ${status} from ${url}`);
    this.name = "TransientServerError";
    this.status = status;
  }
}

const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH",
  "ENETUNREACH", "ENETDOWN", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL",
]);

/**
 * True for the failures Node's fetch reports while the network flaps:
 * `TypeError: fetch failed` with an undici or socket cause, a socket error
 * code anywhere in the cause chain, or a timeout/abort.
 */
export function isNetworkError(error) {
  let current = error;
  for (let depth = 0; current && depth < 5; depth += 1) {
    const code = String(current.code || "");
    if (NETWORK_CODES.has(code) || code.startsWith("UND_ERR_")) return true;
    if (current.name === "TimeoutError" || current.name === "AbortError") return true;
    if (current instanceof TypeError && current.message === "fetch failed") return true;
    current = current.cause;
  }
  return false;
}

/** One line for a failure and its cause chain: `fetch failed <- ECONNRESET: read ECONNRESET`. */
export function describeError(error) {
  const parts = [];
  const texts = [];
  let current = error;
  for (let depth = 0; current != null && depth < 4; depth += 1) {
    const message = String(current.message ?? current).trim() || "no detail";
    const code = current.code ? String(current.code) : "";
    const text = code && !message.includes(code) ? `${code}: ${message}` : message;
    if (!texts.includes(text)) {
      texts.push(text);
      parts.push(text);
    }
    current = current.cause;
  }
  return parts.join(" <- ") || "unknown error";
}

function descriptionOf(result) {
  const raw = result && result.error_description;
  return typeof raw === "string" ? raw.split(/\s+/).join(" ").trim().slice(0, 300) : "";
}

function withDescription(message, description) {
  const trimmed = description.replace(/\.+$/, "");
  if (!trimmed || message.includes(trimmed)) return message;
  return `${message} ${trimmed}.`;
}

export function absoluteVerificationUri(baseUrl, start) {
  const raw = String(
    start.verification_uri_complete || start.verification_uri || "/device",
  );
  if (raw.startsWith("http://") || raw.startsWith("https://")) return raw;
  return `${String(baseUrl).replace(/\/+$/, "")}/${raw.replace(/^\/+/, "")}`;
}

export function waitSeconds(timeout, expiresIn) {
  const lifetime = Number(expiresIn) || 0;
  if (timeout == null) return lifetime > 0 ? lifetime : 600;
  if (lifetime > 0) return Math.max(Number(timeout), lifetime + 15);
  return Number(timeout);
}

function intervalSeconds(start) {
  const interval = Number(start.interval);
  if (!Number.isFinite(interval) || interval < 1) return interval > 0 && interval < 1 ? 1 : 5;
  return interval;
}

/**
 * @param {object} options
 * @param {(url: string, body: object) => Promise<{status: number, body: object}>} options.post
 * @param {string} options.baseUrl
 * @param {Function[]} [options.transient] error classes that mean "retry"
 * @param {(error: unknown) => boolean} [options.isTransient] predicate for the same,
 *   e.g. `isNetworkError` for Node fetch failures
 */
export async function deviceLogin({
  post,
  baseUrl,
  startBody = {},
  startPath = START_PATH,
  tokenPath = TOKEN_PATH,
  prompt = null,
  presentUri = null,
  sleep = () => new Promise((resolve) => setTimeout(resolve, 0)),
  now = () => Date.now(),
  timeout = null,
  transient = [],
  isTransient = null,
  maxTransientFailures = MAX_TRANSIENT_FAILURES,
}) {
  const base = String(baseUrl || "").replace(/\/+$/, "");
  if (!base) throw new DeviceLoginError("A server URL is required.", "invalid_request");
  const retryable = (error) =>
    transient.some((type) => error instanceof type) || Boolean(isTransient && isTransient(error));
  const startUrl = `${base}${startPath}`;
  let started = { status: 0, body: null };
  for (let attempt = 1; attempt <= START_ATTEMPTS; attempt += 1) {
    try {
      started = await post(startUrl, { ...startBody });
    } catch (error) {
      if (!retryable(error)) throw error;
      if (attempt === START_ATTEMPTS) {
        throw new DeviceLoginError(
          `Could not reach ${startUrl} after ${attempt} attempts: ${describeError(error)}`,
          "network_error",
          { cause: error },
        );
      }
      await sleep(attempt);
      continue;
    }
    if (started.status >= 500 && attempt < START_ATTEMPTS) {
      await sleep(attempt);
      continue;
    }
    break;
  }
  const start = started.body || {};
  if (started.status !== 200 || !start.device_code || !start.user_code) {
    let detail = descriptionOf(start);
    if (!detail && typeof start.error === "string") detail = start.error.slice(0, 100);
    throw new DeviceLoginError(
      withDescription(`The server did not offer device login (HTTP ${started.status}).`, detail),
      "invalid_response",
      { description: detail },
    );
  }

  let interval = intervalSeconds(start);
  const lifetime = Number(start.expires_in) || 0;
  const deadline = now() + waitSeconds(timeout, lifetime) * 1000;
  let uri = absoluteVerificationUri(base, start);
  if (presentUri) uri = presentUri(uri);
  const minutes = Math.max(Math.floor((lifetime || (deadline - now()) / 1000) / 60), 1);
  const unit = minutes === 1 ? "minute" : "minutes";
  const text =
    `\n  Confirm this code:  ${start.user_code}\n` +
    `  Open in a browser:  ${uri}\n` +
    `\n` +
    `  Open that link on a machine you trust and sign in as usual.\n` +
    `  Waiting for confirmation (the code is valid for ${minutes} ${unit})...\n`;
  if (prompt) prompt(text);
  else console.log(text);

  const tokenUrl = `${base}${tokenPath}`;
  let failures = 0;
  let lastFailure = null;
  const networkError = (prefix) =>
    new DeviceLoginError(`${prefix} ${tokenUrl}: ${describeError(lastFailure)}`, "network_error", {
      cause: lastFailure,
    });

  while (now() < deadline) {
    await sleep(interval);
    if (now() >= deadline) break;
    let status;
    let result;
    try {
      const polled = await post(tokenUrl, {
        grant_type: GRANT_TYPE,
        device_code: start.device_code,
      });
      status = polled.status;
      result = polled.body || {};
    } catch (error) {
      if (!retryable(error)) throw error;
      failures += 1;
      lastFailure = error;
      if (failures >= maxTransientFailures) throw networkError(`Gave up after ${failures} failed polls of`);
      continue;
    }
    const code = String(result.error || "");
    if (status >= 500 && !RFC_ERRORS.has(code)) {
      failures += 1;
      lastFailure = new TransientServerError(tokenUrl, status);
      if (failures >= maxTransientFailures) throw networkError(`Gave up after ${failures} failed polls of`);
      continue;
    }
    failures = 0;
    if (status === 200 && !code) return result;
    const description = descriptionOf(result);
    if (code === "slow_down") {
      interval += SLOW_DOWN_SECONDS;
      continue;
    }
    if (code === "authorization_pending") continue;
    if (code === "access_denied") {
      throw new DeviceLoginError(withDescription("The login was denied in the browser.", description), code, {
        description,
      });
    }
    if (code === "expired_token") {
      throw new DeviceLoginError(withDescription("The code expired. Run login again.", description), code, {
        description,
      });
    }
    throw new DeviceLoginError(withDescription(code || `Device login failed (${status}).`, description), code || "error", {
      description,
    });
  }
  if (failures) throw networkError("Timed out; the last polls could not reach");
  throw new DeviceLoginError("Timed out waiting for approval. Run login again.", "timeout");
}

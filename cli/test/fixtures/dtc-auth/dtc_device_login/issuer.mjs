// Copy of DataTalksClub/auth dtc_device_login/issuer.mjs (the shared client under test),
// driving the stand-in loop beside it.
/**
 * CLI human sign-in against the shared DTC issuer (oauth.dtcdev.click).
 *
 * Mirrors dtc_device_login/issuer.py. Every DTC CLI signs a person in with
 * the issuer's RFC 8628 device grant (approval page on
 * https://oauth.dtcdev.click/device, verified @datatalks.club Google
 * accounts only) and receives an access token bound to the app's API
 * resource plus a single-use rotating refresh token. The resource
 * indicator is the only per-app input.
 */

import { deviceLogin, DeviceLoginError, isNetworkError } from "./login.mjs";

export const ISSUER = "https://oauth.dtcdev.click";
export const CLI_CLIENT_ID = "dtc-cli";
export const HUMAN_SCOPE = "openid email profile offline_access mcp admin";

export class IssuerError extends Error {
  constructor(message, code = "error") {
    super(message);
    this.name = "IssuerError";
    this.code = code;
  }
}

/** The issuer origin; DTC_OAUTH_ISSUER points tests elsewhere. */
export function issuerBase(issuer = null) {
  return String(issuer || process.env.DTC_OAUTH_ISSUER || ISSUER).replace(/\/+$/, "");
}

async function readJson(response) {
  const text = await response.text();
  try {
    const parsed = text ? JSON.parse(text) : null;
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

/** Token and revocation endpoints speak x-www-form-urlencoded (RFC 6749). */
export async function postForm(url, fields, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: response.status, body: await readJson(response) };
}

export async function postJson(url, body, fetchImpl = fetch) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await readJson(response) };
}

/** One line naming the target, status and the issuer's reason for a failed start. */
export function startFailure(url, status, body) {
  const detail = String(body?.error_description || body?.error || "missing device_code/user_code")
    .trim()
    .slice(0, 200);
  return new IssuerError(`Device login start failed at ${url} (HTTP ${status}): ${detail}`, "start_failed");
}

/** The device loop's transport: the token endpoint is form-encoded. */
export function issuerPoster(fetchImpl = fetch) {
  return (url, body) =>
    url.endsWith("/oauth/token") ? postForm(url, body, fetchImpl) : postJson(url, body, fetchImpl);
}

/** Claims of an issuer JWT, unverified (display and expiry only). */
export function claimsOf(token) {
  const part = String(token || "").split(".")[1];
  if (!part) return {};
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/**
 * Sign a person in for `resource`; resolves to the issuer's token payload
 * (access_token, refresh_token, expires_in, scope, id_token).
 * Rejects with DeviceLoginError using the shared loop's codes and messages,
 * or IssuerError (code start_failed) naming the URL, HTTP status and the
 * issuer's reason when the start is refused.
 */
export async function deviceGrant({
  resource,
  issuer = null,
  clientId = CLI_CLIENT_ID,
  scope = HUMAN_SCOPE,
  post = null,
  fetchImpl = fetch,
  prompt = null,
  presentUri = null,
  sleep,
  now,
  timeout = null,
}) {
  const send = post || issuerPoster(fetchImpl);
  // A refused start fails with the concrete reason, not a generic one.
  const checked = async (url, body) => {
    const answer = await send(url, body);
    const data = answer?.body || {};
    if (url.endsWith("/oauth/device") && (answer?.status !== 200 || !data.device_code || !data.user_code)) {
      throw startFailure(url, answer?.status, data);
    }
    return answer;
  };
  const options = {
    post: checked,
    baseUrl: issuerBase(issuer),
    startPath: "/oauth/device",
    tokenPath: "/oauth/token",
    startBody: { client_id: clientId, resource, scope },
    prompt,
    presentUri,
    timeout,
    isTransient: isNetworkError,
  };
  if (sleep) options.sleep = sleep;
  if (now) options.now = now;
  const result = await deviceLogin(options);
  if (!result?.access_token) {
    throw new DeviceLoginError("The issuer returned no access token.", "invalid_response");
  }
  return result;
}

/** Rotate a single-use refresh token; resolves to the new token payload. */
export async function refreshGrant({
  refreshToken,
  resource,
  issuer = null,
  clientId = CLI_CLIENT_ID,
  fetchImpl = fetch,
}) {
  if (!refreshToken) throw new IssuerError("No refreshable session; sign in again.", "invalid_grant");
  const { status, body } = await postForm(
    `${issuerBase(issuer)}/oauth/token`,
    { grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, resource },
    fetchImpl,
  );
  if (status !== 200 || !body.access_token) {
    const code = String(body.error || `http_${status}`);
    const detail = String(body.error_description || "").trim();
    throw new IssuerError(
      `The issuer refused the session refresh (${code}).${detail ? ` ${detail}` : ""}`,
      code,
    );
  }
  return body;
}

/** Revoke a refresh-token family at the issuer; best effort. */
export async function revokeGrant({ refreshToken, issuer = null, clientId = CLI_CLIENT_ID, fetchImpl = fetch }) {
  if (!refreshToken) return false;
  try {
    const { status } = await postForm(
      `${issuerBase(issuer)}/oauth/revoke`,
      { token: refreshToken, client_id: clientId },
      fetchImpl,
    );
    return status === 200;
  } catch {
    return false;
  }
}

/** Client-credentials mint for a service principal bound to `resource`. */
export async function serviceGrant({ clientId, clientSecret, resource, issuer = null, fetchImpl = fetch }) {
  const { status, body } = await postForm(
    `${issuerBase(issuer)}/oauth/token`,
    { grant_type: "client_credentials", client_id: clientId, client_secret: clientSecret, resource },
    fetchImpl,
  );
  if (status !== 200 || !body.access_token) {
    throw new IssuerError(
      body.error === "invalid_client"
        ? "The issuer refused the client id or secret."
        : `Token mint failed: ${body.error || `HTTP ${status}`}`,
      String(body.error || `http_${status}`),
    );
  }
  return body;
}

import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { hostname, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { ApiError, createClient } from "../api.mjs";
import { AuthError, UsageError } from "../errors.mjs";
import { isHumanLogin } from "../adminAreas.mjs";
import {
  deleteProfile,
  resolveProfile,
  resolveProfileFromDir,
  saveProfile,
  saveProfileToDir,
  saveProfileUser,
  credentialsPath,
  hubSharedConfigDir,
  hostOperatorConfigDir,
} from "../config.mjs";

export const ISSUER = "https://oauth.dtcdev.click";
const CLI_CLIENT_ID = "dtc-cli";
const API_RESOURCE = "https://ops.dtcdev.click";

/** Tests and air-gapped deployments can point the CLI at another issuer. */
function issuerBase() {
  return (process.env.DTC_OAUTH_ISSUER || ISSUER).replace(/\/$/, "");
}
const GRANT_DEVICE = "urn:ietf:params:oauth:grant-type:device_code";

/**
 * When the issuer (or a portal Lambda URL) hands back a verification page on
 * a raw host, keep the human-facing origin of the target portal instead,
 * preserving path, query and hash.
 */
export function rewriteVerificationUri(rawUri, targetBaseUrl) {
  if (!rawUri || !targetBaseUrl) return rawUri;
  try {
    const parsedUri = new URL(rawUri);
    const targetOrigin = new URL(targetBaseUrl).origin;
    if (parsedUri.origin !== targetOrigin) {
      return `${targetOrigin}${parsedUri.pathname}${parsedUri.search}${parsedUri.hash}`;
    }
    return rawUri;
  } catch {
    return rawUri;
  }
}

function defaultLabel() {
  try {
    return `${userInfo().username}@${hostname()}`;
  } catch {
    return hostname();
  }
}

function defaultAgentLabel() {
  return `hub-sessions@${hostname()}`;
}

/** The shared sign-in client lives in DataTalksClub/auth. Find that checkout. */
function sharedAuthModule(file) {
  const home = process.env.DTC_AUTH_HOME;
  const candidates = [];
  if (home) candidates.push(path.join(home, "dtc_device_login", file));
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    candidates.push(path.join(dir, "auth", "dtc_device_login", file));
    candidates.push(path.join(path.dirname(dir), "auth", "dtc_device_login", file));
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(
      `Shared sign-in (${file}) was not found. Clone or update DataTalksClub/auth next to this repo, or set DTC_AUTH_HOME.`,
    );
  }
  return import(pathToFileURL(found).href);
}

async function sharedDeviceLogin() {
  return sharedAuthModule("login.mjs");
}

/** Claims of a shared-issuer access token, without verifying the signature. */
function claimsOf(jwt) {
  const part = String(jwt || "").split(".")[1];
  if (!part) return {};
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return {};
  }
}

/**
 * Token endpoint calls speak x-www-form-urlencoded (RFC 6749). Refresh and
 * service mints stay in this file on purpose: Hetzner crons and agents run
 * them unattended, and they must not depend on the DataTalksClub/auth
 * checkout being present or current. Human sign-in (issuerDeviceLogin) is the
 * shared client.
 */
async function issuerTokenForm(body) {
  const response = await fetch(`${issuerBase()}/oauth/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(body).toString(),
  });
  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: response.status, body: parsed };
}

function assertHttpsOrLoopback(url) {
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname))
  ) {
    throw new Error("Credentials require HTTPS outside local development.");
  }
}

/**
 * The issuer device grant for the DataOps API resource, run by the shared
 * client in DataTalksClub/auth (dtc_device_login/issuer.mjs), the same code
 * `dapier auth login` runs. A refused start names its URL, status and reason.
 */
async function issuerDeviceLogin({ prompt, presentUri }) {
  const { DeviceLoginError } = await sharedDeviceLogin();
  const { deviceGrant } = await sharedAuthModule("issuer.mjs");
  try {
    return await deviceGrant({ resource: API_RESOURCE, issuer: issuerBase(), clientId: CLI_CLIENT_ID, prompt, presentUri });
  } catch (error) {
    if (error instanceof DeviceLoginError) throw new Error(deviceLoginMessage(error), { cause: error });
    if (isTransientNetworkError(error)) {
      // An older shared loop retries nothing: still name the cause.
      throw new Error(
        `Could not reach ${issuerBase()}: ${describeCauseChain(error)}. Check your network/VPN and run \`dataops login\` again.`,
        { cause: error },
      );
    }
    throw error;
  }
}

const NETWORK_CODES = new Set([
  "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE", "EHOSTUNREACH",
  "ENETUNREACH", "ENETDOWN", "ENOTFOUND", "EAI_AGAIN", "EADDRNOTAVAIL",
]);

/**
 * A network blip, not a verdict: Node fetch's `TypeError: fetch failed`, an
 * undici `UND_ERR_*` or socket error code anywhere in the cause chain, or a
 * timeout/abort. (The shared loop retries these itself; this names them when
 * an older auth checkout does not.)
 */
export function isTransientNetworkError(error) {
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

/** `fetch failed <- read ECONNRESET` — the message plus its cause chain. */
export function describeCauseChain(error) {
  const parts = [];
  let current = error;
  for (let depth = 0; current != null && depth < 4; depth += 1) {
    const message = String(current.message ?? current).trim() || "no detail";
    const code = current.code ? String(current.code) : "";
    const text = code && !message.includes(code) ? `${code}: ${message}` : message;
    if (!parts.includes(text)) parts.push(text);
    current = current.cause;
  }
  return parts.join(" <- ") || "unknown error";
}

/** One sentence for a terminal device-login failure from the shared loop. */
export function deviceLoginMessage(error) {
  const message = String(error?.message || "").trim();
  switch (error?.code) {
    case "access_denied":
      return `${message} Nothing was authorized; run \`dataops login\` again if you meant to sign in.`;
    case "expired_token":
      return "The device code expired or was already used (codes last 10 minutes and work once). Run `dataops login` again.";
    case "timeout":
      return (
        "Timed out waiting for approval: nobody approved the code in the browser. If the page said " +
        "the Google account is not allowed, sign in there with your verified @datatalks.club account. " +
        "Run `dataops login` again."
      );
    case "network_error":
      // The shared loop's message already ends with the cause chain.
      return `${message.replace(/\.$/, "")}. Check your network/VPN and run \`dataops login\` again.`;
    default:
      return message || `Device login failed (${error?.code || "unknown error"}).`;
  }
}

/**
 * Human login: the shared issuer's device grant. The browser half runs on
 * oauth.dtcdev.click (Google SSO restricted to verified @datatalks.club
 * accounts), which is why this still works over SSH with no local browser.
 */
export async function login(args, io) {
  const url = args.url || process.env.DATAOPS_URL || resolveProfile().url;
  if (args.serviceTokenStdin !== undefined) {
    if (args.serviceTokenStdin !== true) throw new Error("Pass the service credential through stdin, never as an argument.");
    return serviceLogin(args, io, url);
  }
  const label = args.label || defaultLabel();
  const payload = await issuerDeviceLogin({
    prompt: (text) => io.print(text),
    presentUri: (uri) => uri,
  });
  const profile = {
    accessToken: payload.access_token,
    refreshToken: payload.refresh_token,
    expiresAt: new Date(Date.now() + (Number(payload.expires_in) || 3600) * 1000).toISOString(),
    user: userFromToken(payload.access_token),
    label,
  };
  const client = createClient({ url, token: profile.accessToken });
  const identity = await client.get("/api/me");
  if (identity.user) profile.user = identity.user;
  saveProfile(url, profile);
  if (args.json) return { ...payload, user: profile.user, url };
  io.print("");
  io.print(`  Signed in as ${profile.user?.name || profile.user?.email || "unknown user"}.`);
  io.print(`  Session stored in ${credentialsPath()} (refreshable until the issuer revokes it).`);
  return { user: profile.user, url };
}

function userFromToken(jwt) {
  const claims = claimsOf(jwt);
  return claims.email ? { id: claims.sub, email: claims.email, name: claims.email } : null;
}

/**
 * Service login: mint once with client_credentials to verify the credential
 * and learn its scopes; the secret stays local and tokens are minted per run.
 */
async function serviceLogin(args, io, url) {
  const parsedBase = new URL(url);
  if (parsedBase.protocol !== "https:" && !(parsedBase.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(parsedBase.hostname))) {
    throw new Error("Service credentials require HTTPS outside local development.");
  }
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    throw new Error('Pass a JSON document {"clientId","clientSecret"} through stdin.');
  }
  const { clientId, clientSecret } = input || {};
  if (!clientId || !clientSecret) throw new Error('Both "clientId" and "clientSecret" are required.');
  const minted = await mintServiceToken({ clientId, clientSecret });
  const client = createClient({ url, token: minted.accessToken });
  const identity = await client.get("/api/me");
  if (!identity.service?.id) throw new Error("The credential was not accepted as a service principal.");
  saveProfile(url, {
    kind: "service",
    clientId,
    clientSecret,
    user: null,
    label: identity.service.id,
    scopes: identity.service.scopes,
  });
  io.print(`Service credential configured for ${url} (${(identity.service.scopes || []).join(", ")}).`);
  return identity;
}

async function mintServiceToken({ clientId, clientSecret }) {
  const { status, body } = await issuerTokenForm({
    grant_type: "client_credentials",
    client_id: clientId,
    client_secret: clientSecret,
    resource: API_RESOURCE,
  });
  if (status !== 200 || !body?.access_token) {
    throw new AuthError(body?.error === "invalid_client"
      ? "The issuer refused the client id or secret."
      : `Token mint failed: ${body?.error || `HTTP ${status}`}`);
  }
  return {
    accessToken: body.access_token,
    expiresAt: Date.now() + (Number(body.expires_in) || 900) * 1000,
  };
}

/** Rotate a single-use refresh token for a fresh access token. */
export async function refreshTokens(profile) {
  if (!profile.refreshToken) throw new AuthError("No refreshable session. Run `dataops login`.");
  const filePath = profile.configDir
    ? path.join(path.resolve(profile.configDir), "credentials.json")
    : credentialsPath();
  return withCredentialsLock(filePath, async () => {
    const current = resolveProfileFromDir(path.dirname(filePath), { url: profile.url });
    if (hasNewerSession(current, profile)) return current;

    const { status, body } = await issuerTokenForm({
      grant_type: "refresh_token",
      refresh_token: profile.refreshToken,
      client_id: CLI_CLIENT_ID,
    });
    if (status !== 200 || !body?.access_token) {
      const reason = body?.error_description || body?.error || `HTTP ${status}`;
      throw new AuthError(`Token refresh failed: ${reason}`);
    }
    const updated = {
      ...profile,
      accessToken: body.access_token,
      refreshToken: body.refresh_token || profile.refreshToken,
      expiresAt: new Date(Date.now() + (Number(body.expires_in) || 3600) * 1000).toISOString(),
    };
    if (profile.configDir) {
      const { configDir, ...stored } = updated;
      saveProfileToDir(profile.configDir, profile.url, stored);
    } else saveProfile(profile.url, updated);
    return updated;
  });
}

function hasNewerSession(current, requested) {
  if (!current.refreshToken || !current.accessToken) return false;
  if (current.refreshToken !== requested.refreshToken) return true;
  return current.accessToken !== requested.accessToken &&
    Date.parse(current.expiresAt || "") > Date.parse(requested.expiresAt || "");
}

/** Serialize refresh-token rotation across processes sharing one credential file. */
async function withCredentialsLock(credentialsFile, action) {
  const lockPath = `${credentialsFile}.refresh-lock`;
  mkdirSync(path.dirname(credentialsFile), { recursive: true, mode: 0o700 });
  if (process.platform === "linux") {
    const fd = openSync(lockPath, "a", 0o600);
    try {
      await acquireLinuxRefreshLock(fd);
      return await action();
    } finally {
      closeSync(fd);
    }
  }

  // An exclusive marker on platforms without flock. A crash can leave it
  // behind, but a waiter cannot safely infer that the holder has stopped.
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      closeSync(openSync(lockPath, "wx", 0o600));
      break;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw refreshLockTimeout();
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  try {
    return await action();
  } finally {
    unlinkSync(lockPath);
  }
}

function refreshLockTimeout() {
  return new AuthError("Timed out waiting for another DataOps session refresh.");
}

function acquireLinuxRefreshLock(fd) {
  // flock locks the inherited open file description. The parent keeps it open
  // through rotation and the credential write. Never unlink the lock inode.
  return new Promise((resolve, reject) => {
    const child = spawn("flock", ["-x", "-w", "30", "-E", "75", "3"], {
      stdio: ["ignore", "ignore", "ignore", fd],
    });
    child.once("error", (error) => reject(new AuthError(
      error.code === "ENOENT"
        ? "Session refresh on Linux requires flock from util-linux."
        : `Could not start the session refresh lock: ${error.message}`,
    )));
    child.once("close", (code, signal) => {
      if (code === 0) resolve();
      else if (code === 75) reject(refreshLockTimeout());
      else reject(new AuthError(`Could not acquire the session refresh lock (flock: ${signal || code}).`));
    });
  });
}

export async function logout(args, io) {
  const profile = resolveProfile(args);
  if (profile.source === "environment") {
    throw new Error("DATAOPS_TOKEN is set; unset it to drop the environment credential.");
  }
  if (!profile.token && !profile.accessToken && !profile.clientId) {
    io.print("Not signed in.");
    return { status: "signed-out" };
  }
  if (profile.kind === "agent" && profile.tokenId) {
    const client = createClient({ url: profile.url, credential: sessionCredential(profile) });
    try {
      await client.delete("/api/tokens/self");
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 401) throw error;
      // An administrator may already have revoked the credential.
    }
    deleteProfile(profile.url);
    io.print("Signed out and revoked this agent token.");
    return { status: "signed-out" };
  }
  // Revoke at the issuer first: deleting only the local copy leaves a live
  // refresh family behind. Service credentials carry no refresh token; the
  // secret itself is the only state, so removing it ends the login.
  if (profile.refreshToken) {
    try {
      await fetch(`${issuerBase()}/oauth/revoke`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ token: profile.refreshToken, client_id: CLI_CLIENT_ID }).toString(),
      });
    } catch {
      // The issuer may be unreachable; the local removal still happens.
    }
  }
  deleteProfile(profile.url);
  io.print(profile.clientId
    ? "Removed the local service credential. Rotate or disable its issuer client to revoke server access."
    : "Signed out and revoked this machine's session at the issuer.");
  return { status: "signed-out" };
}

/**
 * Keep the role cached on a person's stored login current with what
 * `/api/me` just answered. Help and dispatch read that cache to hide the
 * admin-only areas (src/adminAreas.mjs) without a network call. Only a device
 * login is cached: tokens, service and environment credentials are left alone.
 * Best effort: a failed write never fails the command that asked.
 */
export async function rememberIdentity(profile, identity) {
  const user = identity?.user;
  if (!isHumanLogin(profile) || profile.configDir || !user?.role) return;
  const cached = profile.user || {};
  if (["id", "email", "name", "role"].every((key) => cached[key] === user[key])) return;
  try {
    // Under the refresh lock, so a token rotation in another process is not overwritten.
    await withCredentialsLock(credentialsPath(), async () => saveProfileUser(profile.url, user));
  } catch {
    // The cache stays as it was; the server still decides.
  }
}

export async function whoami(args, io) {
  const profile = resolveProfile(args);
  if (!profile.token && !profile.accessToken && !profile.clientId) {
    throw new AuthError("Not signed in. Run `dataops login`, or set DATAOPS_TOKEN.");
  }
  const client = createClient({ url: profile.url, credential: sessionCredential(profile) });
  const result = await client.get("/api/me");
  await rememberIdentity(profile, result);
  if (args.json) return { ...result, portal: profile.url, credential: profile.source === "environment" ? "DATAOPS_TOKEN" : credentialsPath() };
  const user = result.user || {};
  io.print(result.service ? `${result.service.id} (${(result.service.scopes || []).join(", ")})` : `${user.name || "unknown"} <${user.email || "unknown"}>`);
  if (result.apiToken) {
    io.print(`token: ${result.apiToken.label} (${String(result.apiToken.id || "").slice(0, 8)})`);
    io.print(`scopes: ${(result.apiToken.scopes || []).join(", ")}`);
  }
  if (user.role) io.print(`role: ${user.role}`);
  io.print(`portal: ${profile.url}`);
  io.print(`credential: ${profile.source === "environment" ? "DATAOPS_TOKEN" : credentialsPath()}`);
  return result;
}

/**
 * A credential provider for createClient: expires the stored access token
 * proactively, rotates the refresh token on 401, and mints fresh service
 * tokens per exchange. Returns a static token for environment credentials.
 */
export function sessionCredential(profile) {
  if (profile.kind === "service" && profile.clientId) {
    let minted = null;
    return async () => {
      if (!minted || minted.expiresAt <= Date.now() + 30_000) {
        minted = await mintServiceToken({ clientId: profile.clientId, clientSecret: profile.clientSecret });
      }
      return minted.accessToken;
    };
  }
  if (profile.accessToken) {
    let current = { token: profile.accessToken, expiresAt: Date.parse(profile.expiresAt || 0) };
    const credential = async () => {
      if (current.expiresAt <= Date.now() + 60_000) {
        const refreshed = await refreshTokens(profile);
        current = { token: refreshed.accessToken, expiresAt: Date.parse(refreshed.expiresAt) };
      }
      return current.token;
    };
    credential.refresh = async () => {
      const refreshed = await refreshTokens(profile);
      current = { token: refreshed.accessToken, expiresAt: Date.parse(refreshed.expiresAt) };
      return current.token;
    };
    return credential;
  }
    // Anything else is a static token (environment override or a stored
  // deployment secret): present it as-is.
  return async () => profile.token || null;
}

const GITHUB_OIDC_ISSUER = "https://token.actions.githubusercontent.com";
const ACTIONS_TOKEN_MARGIN_MS = 60_000;

/** The runner's token endpoint for `audience`, or null when nothing can mint a successor. */
function runnerTokenRequest(endpoint, audience, env) {
  const requestToken = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!endpoint || !requestToken || !audience) return null;
  try {
    const url = new URL(endpoint);
    if (url.protocol !== "https:") return null;
    url.searchParams.set("audience", audience);
    return { url: url.toString(), requestToken, audience };
  } catch {
    return null;
  }
}

/** A successor from the runner, refused unless it is for `audience` and still unexpired. */
async function requestRunnerToken({ url, requestToken, audience, now }) {
  let response;
  try {
    response = await fetch(url, {
      headers: { Authorization: `bearer ${requestToken}`, Accept: "application/json" },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    throw new Error(`could not reach the runner's token endpoint: ${describeCauseChain(error)}`);
  }
  if (!response.ok) throw new Error(`the runner's token endpoint answered HTTP ${response.status}`);
  const body = await response.json();
  const claims = claimsOf(body?.value);
  const mintedFor = [claims.aud].flat();
  if (claims.iss !== GITHUB_OIDC_ISSUER || !Number.isFinite(claims.exp)
    || !mintedFor.includes(audience) || claims.exp * 1000 <= now()) {
    throw new Error(`the runner's token endpoint returned no unexpired OIDC token for ${audience}`);
  }
  return { token: body.value, expiresAt: claims.exp * 1000 };
}

/**
 * A credential provider for the GitHub Actions OIDC token a workflow exports
 * as DATAOPS_TOKEN (the knowledge publisher). GitHub signs it for about five
 * minutes, less than a full `kb mirror`, and the portal refuses it once it
 * expires. Inside the runner that minted it, the workflow's own token endpoint
 * issues successors for the same audience, so every call presents a token that
 * is not about to expire. Anywhere else this returns null and the token stays
 * static.
 */
export function actionsOidcCredential(token, { env = process.env, now = () => Date.now() } = {}) {
  const claims = claimsOf(token);
  const audience = [claims.aud].flat().find((value) => typeof value === "string" && value) || "";
  const request = runnerTokenRequest(env.ACTIONS_ID_TOKEN_REQUEST_URL, audience, env);
  if (claims.iss !== GITHUB_OIDC_ISSUER || typeof claims.exp !== "number" || !request) return null;
  let current = { token, expiresAt: claims.exp * 1000 };
  let refreshing = null;
  const refresh = () => {
    refreshing ||= requestRunnerToken({ ...request, now })
      .then((minted) => { current = minted; })
      .finally(() => { refreshing = null; });
    return refreshing;
  };
  return async () => {
    if (current.expiresAt > now() + ACTIONS_TOKEN_MARGIN_MS) return current.token;
    try {
      await refresh();
    } catch (error) {
      // The token in hand has not expired yet: a runner hiccup inside the
      // last minute must not fail a call that can still pass on it.
      if (current.expiresAt > now()) return current.token;
      throw new AuthError(`The GitHub Actions OIDC token expired and the runner issued no replacement: ${error.message}`);
    }
    return current.token;
  };
}


import { ApiError, NetworkError } from "./api.mjs";

/**
 * Exit codes are part of the CLI contract: scripts and agents branch on them.
 * Keep this table and the README in step.
 */
export const EXIT = Object.freeze({
  ok: 0,
  error: 1, // anything not classified below
  usage: 2, // bad command, flag, or missing argument; nothing was sent
  auth: 3, // not signed in, token rejected (401), or role forbids it (403)
  notFound: 4, // 404
  conflict: 5, // 409: the operation conflicts with current state
  invalid: 6, // 400/422: the API rejected the input
  unavailable: 7, // 5xx or network failure; safe to retry later
});

export class UsageError extends Error {
  constructor(message) {
    super(message);
    this.name = "UsageError";
  }
}

/** The operation conflicts with the current state; nothing was written. */
export class ConflictError extends Error {
  constructor(message, details) {
    super(message);
    this.name = "ConflictError";
    this.details = details;
  }
}

export class AuthError extends Error {
  constructor(message) {
    super(message);
    this.name = "AuthError";
  }
}

/** The command belongs to an area only admin accounts use (src/adminAreas.mjs). */
export class AdminOnlyError extends Error {
  constructor(message, { area = "", status } = {}) {
    super(message);
    this.name = "AdminOnlyError";
    this.code = "admin_only_area";
    this.area = area;
    this.status = status; // 403 when the server refused; unset when nothing was sent
  }
}

export function exitCodeFor(error) {
  if (error instanceof UsageError) return EXIT.usage;
  if (error instanceof AuthError || error instanceof AdminOnlyError) return EXIT.auth;
  if (error instanceof ConflictError) return EXIT.conflict;
  if (error instanceof NetworkError) return EXIT.unavailable;
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return EXIT.auth;
    if (error.status === 404) return EXIT.notFound;
    if (error.status === 409) return EXIT.conflict;
    if (error.status === 400 || error.status === 422) return EXIT.invalid;
    if (error.status >= 500) return EXIT.unavailable;
  }
  return EXIT.error;
}

// Documented accountant readiness/package fields only: never serialize an API
// response wholesale into CLI errors, including nested blocker metadata.
const FINANCE_BLOCKER_FIELDS = [
  "reportPeriod", "period", "rowId", "date", "counterparty", "amount", "currency",
  "status", "reason", "rowDigest", "reference",
];
function financeGateDetails(error) {
  const body = error.body;
  if (error.status !== 409 || !body || typeof body !== "object" || typeof body.reportPeriod !== "string"
    || !/^\d{4}-(0[1-9]|1[0-2])$/.test(body.reportPeriod)
    || !Array.isArray(body.blockers)) return undefined;
  const blockers = body.blockers.filter((row) => row && !Array.isArray(row)
    && typeof row === "object" && typeof row.rowId === "string" && typeof row.reason === "string")
    .map((row) => Object.fromEntries(FINANCE_BLOCKER_FIELDS
      .filter((field) => typeof row[field] === "string").map((field) => [field, row[field]])));
  return { reportPeriod: body.reportPeriod, blockers };
}

// A month's accountant outputs are refused while a row is pending review or
// has no category: the reasons with their counts and the rows to act on.
const MONTH_REVIEW_ROW_FIELDS = ["id", "kind", "date", "counterparty", "amount", "currency", "review", "needs"];
function monthNotReadyDetails(error) {
  const body = error.body;
  if (error.status !== 409 || error.code !== "month_not_ready" || !body || typeof body !== "object"
    || typeof body.reportPeriod !== "string" || !Array.isArray(body.reasons) || !Array.isArray(body.rows)) return undefined;
  return {
    reportPeriod: body.reportPeriod,
    reasons: body.reasons.filter((reason) => reason && typeof reason.code === "string" && Number.isInteger(reason.count))
      .map((reason) => ({ code: reason.code, count: reason.count })),
    rows: body.rows.filter((row) => row && typeof row === "object" && typeof row.id === "string")
      .map((row) => ({
        ...Object.fromEntries(MONTH_REVIEW_ROW_FIELDS.filter((field) => typeof row[field] === "string").map((field) => [field, row[field]])),
        classified: row.classified !== false,
      })),
  };
}

// Only the refused domain and the company behind it: never the rest of an API
// error body wholesale.
function domainClaimDetails(error) {
  const body = error.body;
  if (error.status !== 409 || error.code !== "domain_claimed" || !body || typeof body !== "object"
    || typeof body.domain !== "string") return undefined;
  const claim = body.claim && typeof body.claim === "object" ? body.claim : null;
  const organization = claim?.organization && typeof claim.organization === "object" ? claim.organization : null;
  return {
    domain: body.domain,
    claimedBy: claim && typeof claim.organizationId === "string" ? {
      id: claim.organizationId,
      ...(typeof organization?.displayName === "string" ? { displayName: organization.displayName } : {}),
      stale: claim.stale === true,
    } : null,
  };
}

/** The machine-readable error printed under `--json`. */
export function errorPayload(error) {
  const payload = { message: error.message, exitCode: exitCodeFor(error) };
  if (error instanceof ApiError) {
    payload.status = error.status;
    if (error.code) payload.code = error.code;
    const details = monthNotReadyDetails(error) || financeGateDetails(error) || domainClaimDetails(error);
    if (details) payload.details = details;
  }
  if (error instanceof ConflictError && error.details) payload.details = error.details;
  if (error instanceof AdminOnlyError) {
    if (error.status) payload.status = error.status;
    payload.code = error.code;
    if (error.area) payload.area = error.area;
  }
  return { error: payload };
}

export function hintFor(error) {
  if (error instanceof ApiError && error.status === 409 && /^Record was changed; reload and retry\.?$/i.test(error.message)) {
    return "Re-read it and retry.";
  }
  if (error instanceof ApiError && error.code === "domain_claimed") {
    const { domain, claimedBy } = domainClaimDetails(error);
    if (claimedBy?.stale) return `Domain ${domain} is claimed by organization ${claimedBy.id}, which no longer exists. Repair that claim instead of adding a second company.`;
    if (claimedBy) return `Domain ${domain} belongs to ${claimedBy.displayName || claimedBy.id}. Open it: dataops crm company show ${claimedBy.id}`;
    return `Domain ${domain} is already claimed. Ask for its holder: dataops crm lookup --domain ${domain}`;
  }
  if (error instanceof ApiError && error.code === "month_not_ready") {
    const period = monthNotReadyDetails(error)?.reportPeriod;
    return period ? `Show the rows: dataops bookkeeping review ${period}` : "";
  }
  if (error instanceof ApiError && error.status === 403) {
    return "Your role does not allow this. `dataops whoami` shows who you are signed in as.";
  }
  return "";
}

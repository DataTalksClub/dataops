import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { readFileSync, unlinkSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Source adapters for `dataops erasure`.
 *
 * Every adapter answers the same questions for one exact verified subject:
 * discover (counts only), export (the subject's own allowlisted fields),
 * recovery (what to seal before the first mutation), erase (idempotent),
 * verify (an independent fresh read) and, for synthetic sources, restore.
 * A source that cannot answer one of them says so with a stable code. The
 * flow then tracks the source as uncovered or blocked instead of guessing.
 */

export class SourceError extends Error {
  constructor(code, requestId) {
    super(code);
    this.code = code;
    this.requestId = requestId;
  }
}

export const sha = (value) => createHash("sha256").update(value).digest("hex");

const total = (counts) => Object.values(counts).reduce((sum, count) => sum + count, 0);

/** Sources the flow tracks but cannot reach. Each one needs its custodian before it can resolve. */
export const untrackedSources = Object.freeze([
  { id: "dataops", label: "DataOps portal data", status: "uncovered", reason: "No authoritative DataOps subject adapter exists yet (work, CRM, documents, intake, audit, projections)." },
  { id: "legacy-cmp-archive", label: "Final CMP shutdown dump", status: "uncovered", reason: "The retained shutdown dump keeps the person until the custodian records its disposition; replay the erasure on any restore." },
  { id: "slack-moderation-archive", label: "Slack moderation central archive", status: "uncovered", reason: "The central archive and attachments in slack-mod-app have no subject adapter." },
  { id: "external-slack", label: "Slack workspace and provider", status: "uncovered", reason: "Slack workspace or provider requests need separate verified handling." },
  { id: "mailchimp", label: "Mailchimp", status: "excluded", reason: "Mailchimp is excluded by the owner's request." },
]);

/* ------------------------------------------------------------------ */
/* Synthetic sources: a disposable fixture, never real data.           */
/* ------------------------------------------------------------------ */

export function seedFixture(email) {
  const hash = sha(email);
  return {
    website: {
      accounts: [
        { id: "acct-subject", email, displayName: "Synthetic Person", passwordHash: "fixture-credential", apiToken: "fixture-secret" },
        { id: "acct-other", email: "another-person@example.invalid", displayName: "Another Person" },
      ],
      registrations: [
        { id: "reg-subject", accountId: "acct-subject", event: "Synthetic Workshop", otherPerson: "another-person@example.invalid" },
        { id: "reg-other", accountId: "acct-other", event: "Other Workshop" },
      ],
    },
    relay: {
      contacts: [
        { id: "contact-subject", email, displayName: "Synthetic Person", deliveryDisabled: false, tokenHash: "fixture-hash" },
        { id: "contact-other", email: "another-person@example.invalid", displayName: "Another Person", deliveryDisabled: false },
      ],
      subscriptions: [
        { id: "sub-subject", contactId: "contact-subject", audience: "newsletter", subscribed: true },
        { id: "sub-other", contactId: "contact-other", audience: "newsletter", subscribed: true },
      ],
      // The do-not-readd list is keyed by a hash and outlives erasure.
      suppressions: [{ emailHash: hash, reason: "unsubscribed" }],
    },
    slackModeration: {
      messages: [
        { id: "msg-subject", userEmail: email, channel: "general", text: "Synthetic moderated message" },
        { id: "msg-other", userEmail: "another-person@example.invalid", channel: "general", text: "Other message" },
      ],
    },
  };
}

function syntheticSource(store, email, { id, label, group, collections, project, recover, strip, restore, safeguard }) {
  const load = () => store.read("operator", "fixture.json");
  const select = (db) => Object.fromEntries(Object.entries(collections).map(([name, pick]) => [name, pick(db[group], email)]));
  const counts = (rows) => Object.fromEntries(Object.entries(rows).map(([name, list]) => [name, list.length]));
  return {
    id, label, mode: "synthetic", canRestore: true,
    discover() {
      return { counts: counts(select(load())) };
    },
    export() {
      const rows = select(load());
      return { records: Object.fromEntries(Object.entries(rows).map(([name, list]) => [name, list.map(project[name])])) };
    },
    recovery() {
      return recover(select(load()));
    },
    erase() {
      const db = load();
      strip(db[group], email);
      store.write("operator", "fixture.json", db);
      return { safeguardsPreserved: safeguard(db[group], email) };
    },
    verify() {
      const db = load();
      const found = counts(select(db));
      return {
        absent: total(found) === 0, counts: found, safeguardsPreserved: safeguard(db[group], email),
        controlUnchanged: db[group] && JSON.stringify(db[group]).includes("another-person@example.invalid"),
      };
    },
    restore(recovery) {
      const db = load();
      if (total(counts(select(db))) !== 0) throw new SourceError("presence_before_restore");
      restore(db[group], recovery);
      store.write("operator", "fixture.json", db);
      return { safeguardsPreserved: safeguard(db[group], email) };
    },
  };
}

export function syntheticAdapters(store, email) {
  const hash = sha(email);
  return [
    syntheticSource(store, email, {
      id: "website", label: "Website accounts and registrations", group: "website",
      collections: {
        accounts: (w, who) => w.accounts.filter((row) => row.email === who),
        registrations: (w, who) => {
          const ids = new Set(w.accounts.filter((row) => row.email === who).map((row) => row.id));
          return w.registrations.filter((row) => ids.has(row.accountId));
        },
      },
      // Deliberate projection: credentials and other people's identifiers never leave.
      project: {
        accounts: ({ email: address, displayName }) => ({ email: address, displayName }),
        registrations: ({ event }) => ({ event }),
      },
      recover: (rows) => ({ accounts: rows.accounts, registrations: rows.registrations }),
      strip: (w, who) => {
        const ids = new Set(w.accounts.filter((row) => row.email === who).map((row) => row.id));
        w.registrations = w.registrations.filter((row) => !ids.has(row.accountId));
        w.accounts = w.accounts.filter((row) => row.email !== who);
      },
      restore: (w, recovery) => {
        w.accounts.push(...recovery.accounts);
        w.registrations.push(...recovery.registrations);
      },
      safeguard: () => true,
    }),
    syntheticSource(store, email, {
      id: "relay", label: "Relay contacts and subscriptions", group: "relay",
      collections: {
        contacts: (r, who) => r.contacts.filter((row) => row.email === who),
        subscriptions: (r, who) => {
          const ids = new Set(r.contacts.filter((row) => row.email === who).map((row) => row.id));
          return r.subscriptions.filter((row) => ids.has(row.contactId));
        },
      },
      project: {
        contacts: ({ email: address, displayName }) => ({ email: address, displayName }),
        subscriptions: ({ audience, subscribed }) => ({ audience, subscribed }),
      },
      // Recovery keeps the contact only. Subscriptions are never restored, so
      // replay cannot reactivate an opt-in.
      recover: (rows) => ({ contacts: rows.contacts, subscriptions: [] }),
      strip: (r, who) => {
        const ids = new Set(r.contacts.filter((row) => row.email === who).map((row) => row.id));
        r.subscriptions = r.subscriptions.filter((row) => !ids.has(row.contactId));
        r.contacts = r.contacts.filter((row) => row.email !== who);
      },
      restore: (r, recovery) => {
        r.contacts.push(...recovery.contacts.map((row) => ({ ...row, deliveryDisabled: true })));
      },
      // The hashed suppression entry must remain present, whatever else happens.
      safeguard: (r) => r.suppressions.some((row) => row.emailHash === hash),
    }),
    syntheticSource(store, email, {
      id: "slack-moderation", label: "Slack moderation poller records", group: "slackModeration",
      collections: { messages: (s, who) => s.messages.filter((row) => row.userEmail === who) },
      project: { messages: ({ channel, text }) => ({ channel, text }) },
      recover: (rows) => ({ messages: rows.messages }),
      strip: (s, who) => { s.messages = s.messages.filter((row) => row.userEmail !== who); },
      restore: (s, recovery) => { s.messages.push(...recovery.messages); },
      safeguard: () => true,
    }),
  ];
}

/* ------------------------------------------------------------------ */
/* Live sources. Real data only ever flows through these.              */
/* ------------------------------------------------------------------ */

const opaque = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;
const errorCode = /^[a-z][a-z0-9_-]{0,95}$/;
const isCounts = (value) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.values(value).every((count) => Number.isSafeInteger(count) && count >= 0);
const canonicalCounts = (counts) => JSON.stringify(Object.entries(counts).filter(([, count]) => count > 0).sort());

function runSource(bin, args, input, failure, { hiddenPrompts = false, env = process.env } = {}) {
  // Click hidden prompts prefer /dev/tty. Detach the child so they read the pipe.
  const child = spawnSync(hiddenPrompts ? "setsid" : bin, hiddenPrompts ? ["--wait", bin, ...args] : args, {
    input, encoding: "utf8", timeout: 120_000, maxBuffer: 8 * 1024 * 1024, env,
  });
  const stdout = child.stdout?.trim() ?? "";
  const start = stdout.indexOf("{");
  let body;
  try { body = JSON.parse(stdout.slice(start)); } catch { /* A subprocess may fail without JSON. */ }
  if (body && (child.status === 0 || (hiddenPrompts && child.status === 1 && body.verified === false))) return body;
  const stderr = child.stderr ?? "";
  let structured = body;
  try { structured ??= JSON.parse(stderr); } catch { /* Click reports API errors as text. */ }
  const code = structured?.error?.code ?? structured?.error ?? stderr.match(/^Error: ([a-z0-9_-]+):/m)?.[1];
  const requestId = structured?.error?.request_id ?? structured?.request_id ?? stderr.match(/\[request_id=([a-zA-Z0-9_.:-]+)\]/)?.[1];
  // Keep the provider's machine-readable error and tracing ID. Free-form
  // subprocess output can contain the address, tokens, or the recipient copy.
  const fallback = child.error?.code ? `${failure}_${child.error.code.toLowerCase()}` : failure;
  throw new SourceError(typeof code === "string" && errorCode.test(code) ? code : fallback,
    typeof requestId === "string" && opaque.test(requestId) ? requestId : undefined);
}

/** Website's scoped service route. The provider enforces the export and backup gates again on apply. */
export function dtcAdapter({ id = "website", label = "Website database", email,
  bin = process.env.DATAOPS_DTC_BIN || "dtc", binPrefix = [], backupManifest, certificatesHandled,
  root, dtcEnv = process.env, dtcAuthError, hiddenPrompts = true }) {
  const call = (verb, flags = [], input = email) => {
    if (dtcAuthError) throw new SourceError(dtcAuthError);
    return runSource(bin, [...binPrefix, "privacy", "erasure", verb, ...flags], `${input}\n`, `dtc_${verb}_failed`, { hiddenPrompts, env: dtcEnv });
  };
  const preview = () => {
    const body = call("preview");
    if (!isCounts(body.counts)) throw new SourceError("dtc_invalid_preview");
    return body;
  };
  const exportRecords = () => {
    const file = join(root, "operator", "website-export.tmp.json");
    try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
    try {
      const metadata = call("export", ["--output", file]);
      const bytes = readFileSync(file);
      if (sha(bytes) !== metadata.sha256 || typeof metadata.export_token !== "string") throw new SourceError("dtc_invalid_export");
      const document = JSON.parse(bytes);
      if (!document.records || typeof document.records !== "object" || Array.isArray(document.records)) throw new SourceError("dtc_invalid_export");
      return { records: document.records, exportToken: metadata.export_token };
    } finally {
      try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
    }
  };
  return {
    id, label, mode: "live", canRestore: false,
    discover() { return { counts: preview().counts }; },
    export: exportRecords,
    recovery() { return null; },
    erase({ records, counts, beforeDispatch, resumeDispatch }) {
      if (!backupManifest) throw new SourceError("backup_manifest_required");
      let dispatch = resumeDispatch;
      if (!dispatch) {
        const { records: current, exportToken } = exportRecords();
        const fresh = preview();
        if (sha(JSON.stringify(current)) !== sha(JSON.stringify(records)) || canonicalCounts(fresh.counts) !== canonicalCounts(counts)) {
          throw new SourceError("source_changed");
        }
        if (typeof fresh.preview_token !== "string" || /[\r\n]/.test(fresh.preview_token + exportToken)) throw new SourceError("dtc_invalid_tokens");
        dispatch = { previewToken: fresh.preview_token, exportToken, certificatesHandled: certificatesHandled === true };
        beforeDispatch(dispatch);
      }
      call("apply", ["--confirm", "--backup-manifest", backupManifest,
        ...(dispatch.certificatesHandled ? ["--certificates-handled"] : [])], `${email}\n${dispatch.previewToken}\n${dispatch.exportToken}`);
    },
    verify() {
      const body = call("verify");
      if (typeof body.verified !== "boolean" || !isCounts(body.counts)) throw new SourceError("dtc_invalid_verify");
      return { absent: body.verified && total(body.counts) === 0, counts: body.counts, safeguardsPreserved: true, controlUnchanged: true };
    },
  };
}

const liveSources = [
  ["relay", "Relay contacts, deliveries and mail"],
  ["mailchimp", "Mailchimp"],
  ["external-slack", "Slack workspace and provider"],
  ["slack-moderation", "Slack moderation poller"],
  ["slack-moderation-archive", "Slack moderation central archive"],
  ["luma", "Luma"],
  ["dataops", "DataOps portal data"],
  ["backups", "Retained snapshots and backups"],
  ["legacy-cmp", "Legacy CMP and shutdown archive"],
];

/** Contract for owner-provided exact-subject source tooling. No shell is involved. */
function operatorSource(id, label, email, bin, mailchimpToken) {
  const mailchimp = id === "mailchimp" && !bin;
  const invoke = (phase, payload) => {
    if (mailchimp) return runSource(process.execPath, [fileURLToPath(new URL("./erasure-mailchimp.mjs", import.meta.url)), phase],
      JSON.stringify({ email, ...payload }), `mailchimp_${phase}_failed`, {
        env: mailchimpToken === undefined ? process.env : { ...process.env, DATAOPS_ERASURE_MAILCHIMP_TOKEN: mailchimpToken },
      });
    if (!bin) throw new SourceError(id === "legacy-cmp" ? "cmp_disposition_required" : "live_adapter_unavailable");
    if (!isAbsolute(bin)) throw new SourceError("adapter_executable_must_be_absolute");
    return runSource(bin, [phase], JSON.stringify({ email, ...payload }), `${id}_${phase}_failed`);
  };
  return {
    id, label, mode: "live", canRestore: false, supportsPartialRetry: mailchimp,
    discover() {
      const result = invoke("preview");
      if (!isCounts(result.counts)) throw new SourceError("invalid_adapter_counts");
      return result;
    },
    export() {
      const result = invoke("export");
      if (!result.records || typeof result.records !== "object") throw new SourceError("invalid_adapter_export");
      return result;
    },
    // These are provider operations. Recovery must be handled under the provider's policy.
    recovery() { return null; },
    erase({ idempotencyKey, records, counts, beforeDispatch }) {
      beforeDispatch();
      return invoke("erase", { idempotencyKey, records, counts });
    },
    verify() {
      const result = invoke("verify");
      if (typeof result.absent !== "boolean" || !isCounts(result.counts) || result.safeguardsPreserved !== true ||
          result.controlUnchanged !== true || result.absent !== (total(result.counts) === 0)) throw new SourceError("invalid_adapter_verification");
      return result;
    },
  };
}

export function liveAdapters(email, options = {}) {
  return [
    dtcAdapter({ email, ...options }),
    ...liveSources.map(([id, label]) => {
      const bin = id === "legacy-cmp" ? undefined :
        options.sourceBins?.[id] ?? process.env[`DATAOPS_ERASURE_${id.replaceAll("-", "_").toUpperCase()}_BIN`];
      return operatorSource(id, label, email, bin, options.mailchimpToken);
    }),
  ];
}

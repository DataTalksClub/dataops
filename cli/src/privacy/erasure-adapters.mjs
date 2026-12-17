import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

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
  constructor(code) {
    super(code);
    this.code = code;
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

function runDtc(bin, args, input, timeout = 120_000) {
  // The address goes to stdin, never to argv or the environment.
  const child = spawnSync(bin, args, { input, encoding: "utf8", timeout, maxBuffer: 4 * 1024 * 1024, env: process.env });
  if (child.error) throw new SourceError(child.error.code === "ENOENT" ? "dtc_cli_missing" : "dtc_cli_unavailable");
  let body = null;
  try {
    body = JSON.parse(child.stdout);
  } catch {
    // The CLI prints JSON on success; anything else is not trusted or echoed.
  }
  return { status: child.status, body };
}

const isCounts = (value) => value && typeof value === "object" && !Array.isArray(value) &&
  Object.values(value).every((count) => Number.isSafeInteger(count) && count >= 0);

/**
 * The website's own exact-email erasure commands (`dtc privacy erasure|cmp`).
 * They count, delete and verify but have no recipient export, so the flow
 * reports the source as blocked rather than deleting what it cannot hand over.
 */
export function dtcAdapter({ id, label, group, email, bin = process.env.DATAOPS_DTC_BIN || "dtc", binPrefix = [], backupManifest, certificatesHandled }) {
  const base = [...binPrefix, "privacy", group];
  return {
    id, label, mode: "live", canRestore: false,
    discover() {
      const { status, body } = runDtc(bin, [...base, "preview"], `${email}\n`);
      if (status !== 0 || !isCounts(body?.counts)) throw new SourceError("dtc_preview_failed");
      return { counts: body.counts };
    },
    export() {
      throw new SourceError("export_unavailable");
    },
    recovery() {
      // Recovery is the verified pre-apply backup that dtc requires, not a DataOps snapshot.
      return null;
    },
    erase() {
      if (!backupManifest) throw new SourceError("backup_manifest_required");
      const { status, body } = runDtc(bin, [...base, "preview"], `${email}\n`);
      if (status !== 0 || typeof body?.preview_token !== "string" || !isCounts(body?.counts)) throw new SourceError("dtc_preview_failed");
      const args = [...base, "apply", "--confirm", "--backup-manifest", backupManifest, ...(certificatesHandled ? ["--certificates-handled"] : [])];
      const applied = runDtc(bin, args, `${email}\n${body.preview_token}\n`);
      if (applied.status !== 0) throw new SourceError("dtc_apply_failed");
      return { safeguardsPreserved: true };
    },
    verify() {
      const { status, body } = runDtc(bin, [...base, "verify"], `${email}\n`);
      if (!body || typeof body.verified !== "boolean") throw new SourceError("dtc_verify_failed");
      return { absent: status === 0 && body.verified === true, counts: body.counts ?? {}, safeguardsPreserved: true, controlUnchanged: true };
    },
  };
}

/** Sources whose owners have not shipped a real-mode adapter. The flow records why. */
export function unavailableLiveSource(id, label, reason) {
  const fail = () => { throw new SourceError(reason); };
  return { id, label, mode: "live", canRestore: false, discover: fail, export: fail, recovery: fail, erase: fail, verify: fail };
}

export function liveAdapters(email, options = {}) {
  return [
    dtcAdapter({ id: "website", label: "Website database", group: "erasure", email, ...options }),
    unavailableLiveSource("relay", "Relay contacts, deliveries and mail", "real_mode_not_enabled_by_owner"),
    unavailableLiveSource("slack-moderation", "Slack moderation poller", "real_mode_not_enabled_by_owner"),
    dtcAdapter({ id: "legacy-cmp", label: "Retained legacy CMP database", group: "cmp", email, ...options }),
  ];
}

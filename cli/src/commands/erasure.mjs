import { randomBytes } from "node:crypto";
import { createReadStream, lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AuthError, ConflictError, UsageError } from "../errors.mjs";
import { apiFor } from "../session.mjs";
import { optionalString } from "../format.mjs";
import { openStore } from "../privacy/case-store.mjs";
import { downloadLinkFromMail, draftMail, mailStatus, readSyntheticDraft, syncDelivery } from "../privacy/erasure-delivery.mjs";
import { websiteDelivery } from "../privacy/erasure-website.mjs";
import {
  FlowError, approvalFor, openCase, openFlow, syntheticSubject,
} from "../privacy/erasure-flow.mjs";
import { agreedTemplateDigest, templateDigest, templatePreview } from "../privacy/erasure-mail.mjs";
import { relayAdapterCheck } from "../privacy/relay.mjs";
import { slackModeration } from "../privacy/slack-moderation.mjs";
import { get as getSecret } from "./secrets.mjs";
import { resolveTaskId } from "../shortIds.mjs";
import { executeErasureRun } from "../privacy/erasure-run.mjs";

export const summary = "Verified personal-data erasure for one person: discover, export, erase, verify, reply";
export const help = `dataops erasure <command> [--json]

Run the verified case through export, approval, erasure and verification
  run --case-dir DIR --task TASK-ID --key-file FILE [--verification-ref REF --subject-stdin]
      [--approval DIGEST | --prepare-only] [--backup-manifest FILE] [--certificates-handled] [--prior-evidence FILE]

Case phases (each prints identifier-free output)
  open --case-dir DIR --request-ref REF --verification-ref REF (--synthetic --retention-seconds N | --live --subject-stdin)
  discover --case-dir DIR
  export --case-dir DIR                       writes recipient/data.json and prints the approval digest
  erase --case-dir DIR --approval DIGEST --key-file FILE [--backup-manifest FILE] [--certificates-handled]
  status --case-dir DIR                       per-source state; says whether blanket confirmation is allowed
  retain --case-dir DIR --source ID --reason TEXT --evidence-ref REF
  receipt --case-dir DIR [--confirm-complete] refused while any source is unresolved
  expire --case-dir DIR                       removes an expired case copy

Reply in the original thread (owner approves the exact revision in the email queue)
  template                                    the fixed wording and its digest, for agreement
  draft --case-dir DIR --task TASK-ID --thread GMAIL-MESSAGE-ID --subject ORIGINAL-SUBJECT
  delivery-status --case-dir DIR              reads download times, restore request, and expiry evidence
  mail-status --case-dir DIR                  compares the queued item to the case; records the send once

Controlled replay (synthetic sources only)
  authorize-replay --case-dir DIR --confirm
  replay --case-dir DIR --approval DIGEST --key-file FILE

  synthetic-check --synthetic --retention-seconds N [--delivery-origin http://127.0.0.1:PORT] [--relay-adapter EXECUTABLE] [--slack-moderation]

Use a new private case directory outside every checkout and a separately stored
32-byte raw key file. Live subjects are read from stdin, never from arguments.
Live case copies expire after seven days. The operator host needs a running atd.
Exit 7 means the case is partial: some source is uncovered, blocked or failed.
`;

const messages = {
  erasure_task_binding_mismatch: "The private case is bound to another Task, verified subject or verification reference.",
  invalid_source_evidence: "Prior evidence must reference an existing note on the owning Task and a valid source disposition.",
  case_dir_inside_checkout: "Use a private case directory outside every git checkout.",
  explicit_retention_required: "Pass an explicit positive --retention-seconds.",
  live_retention_fixed: "Live erasure case retention is fixed at seven days.",
  case_expiry_scheduler_unavailable: "The case expiry job could not be queued. Check that the operator host is running atd and accepts at jobs.",
  case_copy_expiry_unavailable: "The live case copy is expired or has no scheduled expiry. Prepare a new case and verify the current source state.",
  opaque_case_references_required: "Pass opaque --request-ref and --verification-ref values that contain no personal identifier.",
  verified_email_required: "Live cases read one verified exact email from stdin with --subject-stdin.",
  synthetic_subject_only: "Synthetic cases use the fixed synthetic subject.",
  discover_first: "Run discover first.",
  discover_after_export: "Discovery is closed once the export is prepared.",
  export_already_prepared: "The export is already prepared. Use its approval.",
  erase_not_authorized: "The approval does not match the prepared export.",
  prepared_export_missing_or_changed: "The prepared recipient export is missing or changed.",
  replay_approval_unavailable: "Replay needs a verified synthetic erasure, an unexpired recovery copy and no sent email.",
  replay_not_authorized: "Replay needs the separate replay approval.",
  snapshot_expired_or_missing: "The recovery copy has expired or is missing.",
  restore_unsupported_for_source: "A source in scope cannot be restored by DataOps.",
  do_not_readd_safeguard_lost: "A do-not-readd safeguard was not preserved. Stop and investigate.",
  unknown_source: "Unknown source id. Run status for the list.",
  disposition_reason_and_opaque_evidence_ref_required: "Pass --reason and an opaque --evidence-ref with no identifiers.",
  source_already_resolved: "That source is already resolved.",
  scope_unresolved_or_unconfirmed: "Run receipt --confirm-complete after every source is resolved.",
  nothing_deleted_to_report: "No verified deletions are available to report.",
  already_sent: "The email for this case was already sent.",
  template_not_agreed: "The email template has not been agreed. Show the template and obtain Alexey's agreement first.",
  receipt_or_export_missing: "The receipt or recipient export is missing.",
  original_thread_and_subject_required: "Pass the original --thread and --subject.",
  legacy_attachment_requires_review: "Resolve the previous attachment draft and private file under the case SOP before preparing a download link.",
  delivery_credential_required: "Load the scoped website credential into DTC_TOKEN.",
  delivery_check_requires_loopback: "Use a synthetic website at http://127.0.0.1:PORT.",
  delivery_website_unavailable: "The website delivery service refused the request or did not answer.",
  delivery_queue_unavailable: "The queue did not acknowledge the draft. Check Sent and retry the same draft.",
  delivery_link_failed: "The website link did not verify.",
  download_placeholder_missing: "The confirmation template must contain its download-link placeholder.",
  export_too_large: "The recipient export exceeds the 20 MiB delivery limit.",
  delivery_expired: "The case copy has expired.",
  mail_case_conflict: "The pending reply or private case file does not match the case.",
  no_draft: "No draft has been queued for this case.",
  uploaded_export_does_not_match: "The stored export does not match the case export.",
  ENOENT: "A required case artifact or key file is missing.",
  EEXIST: "The case already exists or is locked by another operation.",
  EACCES: "Permission denied for a required case artifact or key file.",
};

function guard(args, flags, { needsMode = false } = {}) {
  const allowed = new Set(["_", "json", ...flags, ...(needsMode ? ["synthetic", "live"] : [])]);
  if (args._.length || Object.keys(args).some((name) => !allowed.has(name))) throw new UsageError("Unexpected erasure command argument.");
}

function need(args, name, message) {
  if (typeof args[name] !== "string" || !args[name]) throw new UsageError(message);
  return args[name];
}

const caseDir = (args) => need(args, "caseDir", "Pass a private --case-dir.");

function readKey(path) {
  const info = lstatSync(path);
  if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077))) throw new UsageError("The key file must be a regular private file.");
  const key = readFileSync(path);
  if (key.length !== 32) throw new UsageError("The key file must contain 32 raw bytes.");
  return key;
}

async function safely(work) {
  try {
    return await work();
  } catch (error) {
    if (error instanceof FlowError && error.code === "scope_unresolved") {
      throw new ConflictError(`Blanket confirmation refused: ${error.details.length} source(s) unresolved (${error.details.map(({ source, status }) => `${source}=${status}`).join(", ")}).`, error.details);
    }
    if (error instanceof UsageError || error instanceof ConflictError || error?.status !== undefined) throw error;
    throw new Error(messages[error.code] ?? "The erasure operation failed. Review the private case artifacts.");
  }
}

function show(args, io, result) {
  if (!args.json) {
    io.print(`Erasure case ${result.mode}: ${result.status}. Blanket confirmation ${result.blanketConfirmation}.`);
    for (const source of result.sources ?? []) {
      io.print(`  ${source.id}: ${source.status}${source.reason ? ` (${source.reason})` : ""}${source.requestId ? ` [${source.requestIdKind} ID ${source.requestId}]` : ""}${source.evidenceRef ? ` [evidence ${source.evidenceRef}]` : ""}${source.verifiedAt ? ` [${source.verifiedAt}]` : ""}${source.priorExportRequired ? " [reviewed prior export unavailable]" : ""}`);
    }
    if (result.blocked) io.print(`  Run stopped at ${result.blocked}.`);
    if (result.taskNoteIds?.length) io.print(`  Task notes ${result.taskNoteIds.join(", ")} recorded and read back (${result.wallMs} ms total).`);
    if (result.evidenceStatus) io.print(`  Task note: ${result.evidenceStatus}. Resume the same case to retry recording it.`);
  }
  return result;
}

/** Early phases succeed while a case is in progress; only a failed or blocked source is partial. */
const inProgress = (result) => ({
  ...result, status: result.sources.some(({ status }) => status === "failed" || status === "export_blocked") ? "partial" : "ok",
});

const phase = (flags, run, { early = false } = {}) => async (args, io) => {
  guard(args, ["caseDir", ...flags]);
  const root = caseDir(args);
  const result = await safely(() => run(openFlow(root, {
    backupManifest: optionalString(args, "backupManifest"),
    certificatesHandled: args.certificatesHandled === true,
  }), args, root));
  return show(args, io, early ? inProgress(result) : result);
};

async function open(args, io) {
  guard(args, ["caseDir", "retentionSeconds", "requestRef", "verificationRef", "subjectStdin"], { needsMode: true });
  if ((args.synthetic === true) === (args.live === true)) throw new UsageError("Pass exactly one of --synthetic or --live.");
  const live = args.live === true;
  if (live && args.subjectStdin !== true) throw new UsageError("Live cases need --subject-stdin.");
  if (!live && args.subjectStdin !== undefined) throw new UsageError("Synthetic cases take no subject.");
  const email = live ? readFileSync(0, "utf8").trim() : syntheticSubject;
  const seconds = live && args.retentionSeconds === undefined
    ? undefined : Number(need(args, "retentionSeconds", "Pass an explicit --retention-seconds."));
  const result = await safely(() => openCase(caseDir(args), {
    mode: live ? "live" : "synthetic", email, retentionSeconds: seconds,
    requestRef: need(args, "requestRef", "Pass --request-ref."), verificationRef: need(args, "verificationRef", "Pass --verification-ref."),
  }));
  return show(args, io, inProgress(result));
}

function withLoopbackHosts(value = "") {
  const hosts = value.split(",").map((host) => host.trim().toLowerCase());
  const missing = ["localhost", "127.0.0.1"].filter((host) => !hosts.includes(host));
  return [value, ...missing].filter(Boolean).join(",");
}

export function dtcRunEnv(env, token) {
  return {
    ...env,
    DTC_URL: "https://datatalks.club",
    DTC_USE_ENV_PROXY: env.DTC_USE_ENV_PROXY ?? "1",
    no_proxy: withLoopbackHosts(env.no_proxy ?? env.NO_PROXY),
    NO_PROXY: withLoopbackHosts(env.NO_PROXY ?? env.no_proxy),
    ...(token ? { DTC_TOKEN: token } : {}),
  };
}

export async function resolveMailchimpToken(env, readSecret, io) {
  const configured = env.DATAOPS_ERASURE_MAILCHIMP_TOKEN;
  if (configured !== undefined) return configured;
  try {
    const credential = await readSecret({ _: ["course-management.mailchimp-token"], field: "value", json: true }, io);
    return typeof credential?.value === "string" ? credential.value : undefined;
  } catch {
    // Let the Mailchimp adapter report its usual credential-unavailable outcome.
    return undefined;
  }
}

async function run(args, io) {
  guard(args, ["caseDir", "task", "keyFile", "verificationRef", "subjectStdin", "approval", "prepareOnly", "backupManifest", "certificatesHandled", "priorEvidence"]);
  if (args.prepareOnly && args.approval !== undefined) throw new UsageError("Choose --prepare-only or --approval.");
  const root = caseDir(args);
  const key = readKey(need(args, "keyFile", "Pass a separately stored --key-file."));
  const api = apiFor(args);
  const taskId = await resolveTaskId(api, need(args, "task", "Pass the owning --task id."));
  const verificationRef = optionalString(args, "verificationRef");
  if ((args.subjectStdin === true) !== Boolean(verificationRef)) throw new UsageError("Supply --verification-ref and --subject-stdin together when opening a verified case.");
  const email = args.subjectStdin === true ? readFileSync(0, "utf8").trim() : undefined;
  const evidenceFile = optionalString(args, "priorEvidence");
  let prior = [];
  if (evidenceFile) {
    const info = lstatSync(evidenceFile);
    if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077))) throw new UsageError("Prior evidence must be a regular private file.");
    try { prior = JSON.parse(readFileSync(evidenceFile, "utf8")); } catch { throw new UsageError("Prior evidence must contain valid JSON."); }
    if (!Array.isArray(prior) || prior.some((entry) => !entry || typeof entry.source !== "string" || typeof entry.evidenceRef !== "string")) {
      throw new UsageError("Prior evidence must contain an array of source dispositions and Task note IDs.");
    }
  }
  let dtcAuthError;
  let token = process.env.DTC_TOKEN;
  if (!token) {
    try {
      const credential = await getSecret({ _: ["website-production.orin-dtc-privacy-token"], field: "token", json: true }, io);
      token = credential.value;
    } catch (error) {
      dtcAuthError = `website_credential_${Number.isSafeInteger(error.status) ? error.status : "unavailable"}`;
    }
  }
  const mailchimpToken = await resolveMailchimpToken(process.env, getSecret, io);
  const result = await safely(() => executeErasureRun(root, {
    api, taskId, verificationRef, email, prior, key, prepareOnly: args.prepareOnly === true,
    flowOptions: {
      backupManifest: optionalString(args, "backupManifest"), certificatesHandled: args.certificatesHandled === true,
      dtcEnv: dtcRunEnv(process.env, token), dtcAuthError, mailchimpToken,
    },
    async approve(prepared) {
      if (args.approval !== undefined) return need(args, "approval", "Pass the exact --approval digest.");
      const input = createReadStream("/dev/tty");
      const prompt = createInterface({ input, output: process.stderr, terminal: false });
      try {
        return (await prompt.question(`Review ${join(root, "recipient", "data.json")} and the scope in operator/preview.json.\nType the approved digest ${prepared.approval} to erase: `)).trim();
      } catch {
        throw new FlowError("approval_terminal_unavailable");
      } finally {
        prompt.close();
        input.destroy();
      }
    },
  }));
  return show(args, io, result);
}

async function receipt(args, io) {
  guard(args, ["caseDir", "confirmComplete"]);
  const result = await safely(() => openFlow(caseDir(args)).receipt({ confirmComplete: args.confirmComplete === true }));
  return show(args, io, result);
}

async function authorizeReplay(args, io) {
  guard(args, ["caseDir", "confirm"]);
  if (args.confirm !== true) throw new UsageError("Explicitly confirm replay authorization with --confirm.");
  return show(args, io, await safely(() => openFlow(caseDir(args)).authorizeReplay()));
}

async function replay(args, io) {
  guard(args, ["caseDir", "approval", "keyFile"]);
  const approval = need(args, "approval", "Pass the replay --approval.");
  const key = readKey(need(args, "keyFile", "Pass --key-file."));
  return show(args, io, await safely(() => openFlow(caseDir(args)).replay({ approval, key })));
}

async function template(args, io) {
  guard(args, []);
  const preview = templatePreview();
  const result = {
    digest: templateDigest(), agreed: agreedTemplateDigest === templateDigest(), subject: preview.subject, text: preview.text, html: preview.html,
  };
  if (!args.json) {
    io.print(`Template digest ${result.digest}. Agreed: ${result.agreed}.\n\nSubject: ${result.subject}\n\n${result.text}`);
  }
  return result;
}

async function draft(args, io) {
  guard(args, ["caseDir", "task", "thread", "subject"]);
  const root = caseDir(args);
  if (openStore(root).read("operator", "case.json").mode !== "live") throw new UsageError("Use the synthetic check with a local website to prepare a fixture draft.");
  const taskRef = need(args, "task", "Pass the owning --task id.");
  const thread = need(args, "thread", "Pass the original --thread.");
  const originalSubject = need(args, "subject", "Pass the original --subject.");
  const result = await safely(async () => {
    const api = apiFor(args);
    const taskId = await resolveTaskId(api, taskRef);
    return draftMail(root, { api, website: websiteDelivery(), taskId, thread, originalSubject });
  });
  if (!args.json) io.print(`Draft ${result.deduplicated ? "already queued" : "queued"} as ${result.itemId} (${result.status}). Review the exact revision in the email queue.`);
  return result;
}

async function deliveryStatus(args, io) {
  guard(args, ["caseDir"]);
  const record = await safely(() => syncDelivery(caseDir(args), { website: websiteDelivery() }));
  if (!record) throw new UsageError("The case has no download link.");
  const { expiresAt, downloads, restoreRequestedAt, deletedAt } = record;
  if (!args.json) io.print(`Downloads: ${downloads.length}. Restore request: ${restoreRequestedAt ?? "none"}. Copy deleted: ${deletedAt ?? "pending"}.`);
  return { expiresAt, downloads, restoreRequestedAt, deletedAt };
}

async function expire(args, io) {
  guard(args, ["caseDir"]);
  const root = caseDir(args);
  const local = await safely(() => openFlow(root).expire());
  const state = openStore(root).read("operator", "case.json");
  if (!state.delivery) return show(args, io, inProgress(local));
  const result = await safely(() => syncDelivery(root, { website: websiteDelivery(), expire: true }));
  return show(args, io, { ...inProgress(local), deliveryDeletedAt: result.deletedAt });
}

async function mail(args, io) {
  guard(args, ["caseDir"]);
  const result = await safely(() => mailStatus(caseDir(args), { api: apiFor(args), website: websiteDelivery() }));
  if (!args.json) io.print(`Queued email: ${result.status}${result.sendAllowed ? "" : ". This draft cannot be approved for sending."}`);
  if (result.status === "content_drift" || (!result.sendAllowed && result.status !== "sent")) return { ...result, status: "partial" };
  return result;
}

export async function syntheticCheck(args, io) {
  guard(args, ["retentionSeconds", "relayAdapter", "slackModeration", "deliveryOrigin"], { needsMode: true });
  if (args.synthetic !== true) throw new AuthError("Erasure checks require --synthetic.");
  const seconds = Number(need(args, "retentionSeconds", "Pass an explicit --retention-seconds."));
  if (!Number.isSafeInteger(seconds) || seconds <= 0) throw new UsageError("Retention must be a positive number of seconds.");
  const website = args.deliveryOrigin === undefined ? null : await safely(() => websiteDelivery({
    syntheticOrigin: need(args, "deliveryOrigin", "Pass a loopback website URL."),
  }));
  if (website && seconds > 60) throw new UsageError("Use at most 60 seconds for the website fixture.");
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-"));
  const key = randomBytes(32);
  let time = Date.now();
  try {
    const result = await safely(async () => {
      const root = join(parent, "case");
      openCase(root, { mode: "synthetic", email: syntheticSubject, retentionSeconds: seconds, requestRef: "synthetic-request", verificationRef: "synthetic-verification", now: time });
      let interrupted = false;
      const flow = openFlow(root, { clock: () => time, afterErase: (id) => { if (id === "website" && !interrupted) { interrupted = true; throw new Error("synthetic acknowledgement lost"); } } });
      flow.discover();
      flow.export();
      const approval = approvalFor(root, "erase");
      const first = flow.erase({ approval, key });
      const retry = flow.erase({ approval, key });
      const unresolved = retry.unresolved.map(({ source }) => source);
      let refused = false;
      try {
        flow.receipt({ confirmComplete: true });
      } catch (error) {
        refused = error instanceof FlowError && error.code === "scope_unresolved";
      }
      for (const source of unresolved) flow.retain({ source, reason: "Synthetic drill disposition", evidenceRef: "synthetic-evidence" });
      const done = flow.receipt({ confirmComplete: true });
      const data = JSON.stringify(openStore(root).read("recipient", "data.json"));
      const clean = !/another-person|fixture-credential|fixture-secret|fixture-hash/.test(data);
      let deliveryPassed = true;
      let link;
      if (website) {
        const draft = await draftMail(root, { api: null, website, thread: "synthetic-thread", originalSubject: "Delete my data" });
        const mail = readSyntheticDraft(root);
        link = downloadLinkFromMail(mail);
        const firstDownload = await website.recipient("file", link);
        const expected = readFileSync(join(root, "recipient", "data.json"));
        const again = await website.recipient("file", link);
        const restore = await website.recipient("restore", link);
        const record = await syncDelivery(root, { website });
        deliveryPassed = draft.queued === false && !("attachments" in mail) && !mail.text.includes(syntheticSubject) &&
          firstDownload.ok && Buffer.from(await firstDownload.arrayBuffer()).equals(expected) &&
          again.ok && Buffer.from(await again.arrayBuffer()).equals(expected) &&
          restore.ok && record.restoreRequestedAt !== null && record.downloads.length === 2;
      }
      flow.authorizeReplay();
      const replayed = flow.replay({ approval: approvalFor(root, "replay"), key });
      const db = openStore(root).read("operator", "fixture.json");
      const contact = db.relay.contacts.find((row) => row.email === syntheticSubject);
      const replayRefusesComplete = replayed.blanketConfirmation === "refused";
      const noOptIn = db.relay.subscriptions.every((row) => row.contactId !== "contact-subject") && contact?.deliveryDisabled === true &&
        db.relay.suppressions.length === 1;
      time += seconds * 1000;
      const expired = flow.expire();
      if (website) {
        await delay(Math.max(0, time - Date.now()) + 100);
        const deleted = await syncDelivery(root, { website, expire: true });
        const check = await website.recipient("file", link);
        const page = await check.text();
        deliveryPassed &&= Boolean(deleted.deletedAt) && check.status === 410 &&
          page.includes("Download link expired") && !page.includes("your-data.json") &&
          !openStore(root).exists("recipient", "data.json");
      }
      const relayAdapter = args.relayAdapter === undefined ? undefined : relayAdapterCheck(
        need(args, "relayAdapter", "Pass the Relay adapter launcher path."), join(parent, "relay"), seconds, randomBytes(32), openStore(root));
      const slackAdapter = args.slackModeration ? slackModeration({ _: [], json: true, synthetic: true, operation: "synthetic-check", retentionSeconds: String(seconds) }, io) : undefined;
      const passed = first.status === "partial" && retry.sources.filter((entry) => entry.status === "erased_verified").length === 3 && refused &&
        done.blanketConfirmation === "allowed" && clean && deliveryPassed && replayRefusesComplete && noOptIn && expired.restrictedCopy === false;
      return {
        mode: "synthetic", status: passed && slackAdapter?.status !== "partial" ? "ok" : "partial",
        blanketConfirmation: passed ? "allowed" : "refused", fixtureRoundTrip: passed ? "passed" : "failed",
        sources: done.sources.map(({ id, status }) => ({ id, status })), externalDispatches: 0,
        ...(website ? { downloadDelivery: deliveryPassed ? "passed" : "failed" } : {}),
        ...(relayAdapter ? { relayAdapter } : {}), ...(slackAdapter ? { slackModerationAdapter: slackAdapter } : {}),
      };
    });
    if (!args.json) io.print(`Synthetic erasure round trip ${result.fixtureRoundTrip}.`);
    return result;
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

export const commands = {
  run,
  open,
  discover: phase([], (flow) => flow.discover(), { early: true }),
  export: phase([], (flow) => flow.export(), { early: true }),
  erase: phase(["approval", "keyFile", "backupManifest", "certificatesHandled"], (flow, args) => flow.erase({
    approval: need(args, "approval", "Pass the exact --approval digest."), key: readKey(need(args, "keyFile", "Pass a separately stored --key-file.")),
  })),
  status: phase([], (flow) => flow.status()),
  retain: phase(["source", "reason", "evidenceRef"], (flow, args) => flow.retain({
    source: need(args, "source", "Pass --source."), reason: need(args, "reason", "Pass --reason."), evidenceRef: need(args, "evidenceRef", "Pass --evidence-ref."),
  }), { early: true }),
  receipt,
  template,
  draft,
  "mail-status": mail,
  "delivery-status": deliveryStatus,
  "authorize-replay": authorizeReplay,
  replay,
  expire,
  "synthetic-check": syntheticCheck,
};

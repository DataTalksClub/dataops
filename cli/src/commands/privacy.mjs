import { randomBytes } from "node:crypto";
import { mkdtempSync, lstatSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { syntheticCheck as erasureSyntheticCheck } from "./erasure.mjs";
import { join } from "node:path";
import { AuthError, UsageError } from "../errors.mjs";
import { openStore } from "../privacy/case-store.mjs";
import { relayAdapterCheck } from "../privacy/relay.mjs";
import { slackModeration } from "../privacy/slack-moderation.mjs";
import { initialize, openWorkflow, syntheticApproval } from "../privacy/workflow.mjs";
import { sources, subject } from "../privacy/synthetic.mjs";

export const summary = "Preview and exercise the verified erasure workflow on synthetic data";
export const help = `dataops privacy <command> --synthetic [--json]

  init --case-dir DIR --retention-seconds SECONDS
  preview --case-dir DIR
  erase --case-dir DIR --approval DIGEST --key-file FILE
  authorize-replay --case-dir DIR --confirm
  replay --case-dir DIR --approval DIGEST --key-file FILE
  expire --case-dir DIR
  restore-drill --case-dir DIR
  synthetic-check --retention-seconds SECONDS [--url HTTPS_PORTAL] [--relay-adapter EXECUTABLE] [--slack-moderation] [--delivery-origin http://127.0.0.1:PORT]
  slack-moderation --operation synthetic-check --retention-seconds SECONDS
  slack-moderation --operation init --case-dir DIR --retention-seconds SECONDS
  slack-moderation --operation preview|verify|expire --case-dir DIR
  slack-moderation --operation export --case-dir DIR --approval DIGEST
  slack-moderation --operation erase|restore --case-dir DIR --approval DIGEST --key-file FILE
  slack-moderation --operation authorize-restore --case-dir DIR --confirm

Use a new private case directory outside your checkout and a separately stored
32-byte raw encryption key. Read the operator preview and replay approval locally.
Only synthetic data are enabled. Pass an absolute path to the Relay
operator adapter launcher to also verify Relay's isolated database workflow.
The Slack moderation commands use the installed slack-moderation executable.
No data are sent to any recipient.
`;

function synthetic(args, flags) {
  if (args.synthetic !== true) throw new AuthError("Privacy commands require --synthetic. Real data is disabled pending authoritative source integrations and policy authorization.");
  if (args._.length || Object.keys(args).some((name) => !["_", "json", "synthetic", ...flags].includes(name))) {
    throw new UsageError("Unexpected privacy command argument.");
  }
}

function required(args, field, message) {
  if (typeof args[field] !== "string" || !args[field]) throw new UsageError(message);
  return args[field];
}

function directory(args) {
  return required(args, "caseDir", "Pass a private --case-dir.");
}

function retention(args) {
  const value = required(args, "retentionSeconds", "Pass an explicit --retention-seconds for the fixture.");
  const seconds = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(seconds) || seconds <= 0 ||
      !Number.isFinite(new Date(Date.now() + seconds * 1000).getTime())) {
    throw new UsageError("Synthetic retention must be an explicit positive number of seconds.");
  }
  return seconds;
}

function readKey(path) {
  const info = lstatSync(path);
  if (!info.isFile() || (process.platform !== "win32" && (info.mode & 0o077))) {
    throw new UsageError("The key file must be a regular private file.");
  }
  const key = readFileSync(path);
  if (key.length !== 32) throw new UsageError("The key file must contain 32 raw bytes.");
  return key;
}

const safeErrors = {
  EEXIST: "Case already exists or is locked by another operation.",
  ENOENT: "A required case artifact or key file is missing.",
  EACCES: "Permission denied for a required case artifact or key file.",
  erase_already_prepared: "Erasure has already been prepared. Reuse its original approval for retries.",
  erase_not_authorized: "The case has no matching erasure approval or has been replayed.",
  replay_not_authorized: "Replay requires verified erasure and a separate matching authorization.",
  snapshot_expired_or_missing: "The recovery snapshot has expired or is missing.",
  replay_approval_unavailable: "Replay authorization requires verified erasure across the synthetic sources.",
  preview_stale: "The source selection changed. Generate and review a new preview.",
  prepared_export_missing_or_changed: "The prepared recipient export is missing or changed.",
  no_verified_erasures: "No verified erasure is available to reapply.",
  presence_after_erase: "Replay conflicts with a record already present.",
  identity_collision: "The verified identity conflicts with a record already present.",
  relationship_collision: "Replay conflicts with an existing related record identifier.",
  orphaned_relationship: "A related record refers to a missing owner.",
  invalid_relationship: "The snapshot contains an invalid relationship.",
};

function safely(work) {
  try {
    return work();
  } catch (error) {
    if (error instanceof UsageError) throw error;
    const message = safeErrors[error.code] ?? safeErrors[error.message];
    throw new Error(message || "The synthetic privacy operation failed. Review the private case artifacts.");
  }
}

function display(args, io, result) {
  if (!args.json) {
    io.print(`Synthetic privacy workflow ${result.status}. Coverage is partial.`);
    if (result.errors) {
      for (const [source, code] of Object.entries(result.errors)) io.print(`${source} ${code}`);
    }
  }
  return result;
}

function init(args, io) {
  synthetic(args, ["caseDir", "retentionSeconds"]);
  const root = directory(args);
  const seconds = retention(args);
  safely(() => initialize(root, seconds));
  return display(args, io, { mode: "synthetic", status: "ok", coverageStatus: "partial" });
}

function action(name, needsApproval = false) {
  return (args, io) => {
    synthetic(args, needsApproval ? ["caseDir", "approval", "keyFile"] : ["caseDir"]);
    const root = directory(args);
    const approval = needsApproval ? required(args, "approval", "Pass the exact approved --approval digest.") : undefined;
    const keyPath = needsApproval ? required(args, "keyFile", "Pass a separately stored --key-file.") : undefined;
    const result = safely(() => openWorkflow(root).run(name, { approval, key: keyPath && readKey(keyPath) }));
    return display(args, io, result);
  };
}

function authorizeReplay(args, io) {
  synthetic(args, ["caseDir", "confirm"]);
  if (args.confirm !== true) throw new UsageError("Explicitly confirm authorization for a synthetic replay with --confirm.");
  const root = directory(args);
  safely(() => openWorkflow(root).run("authorize-replay"));
  return display(args, io, { mode: "synthetic", status: "ok", coverageStatus: "partial" });
}

async function liveHealth(rawUrl) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error();
    const response = await fetch(new URL("/api/health", url), {
      redirect: "error", signal: AbortSignal.timeout(10000), headers: { Accept: "application/json" },
    });
    if (!response.ok || (await response.json()).status !== "ok") throw new Error();
  } catch {
    return false;
  }
  return true;
}

async function syntheticCheck(args, io) {
  synthetic(args, ["retentionSeconds", "url", "relayAdapter", "slackModeration", "deliveryOrigin"]);
  if (args.slackModeration !== undefined && args.slackModeration !== true) {
    throw new UsageError("Pass --slack-moderation as a flag.");
  }
  const seconds = retention(args);
  const live = args.url === undefined ? null : await liveHealth(required(args, "url", "Pass a DataOps HTTPS portal URL."));
  const delivery = args.deliveryOrigin === undefined ? null : await erasureSyntheticCheck({
    _: [], json: true, synthetic: true, retentionSeconds: args.retentionSeconds, deliveryOrigin: args.deliveryOrigin,
  }, io);
  const parent = mkdtempSync(join(tmpdir(), "dataops-privacy-"));
  const root = join(parent, "case");
  const now = Date.now();
  let time = now;
  const key = randomBytes(32);
  try {
    const result = safely(() => {
      initialize(root, seconds, now);
      let interrupted = false;
      const workflow = openWorkflow(root, {
        clock: () => time,
        afterErase: (source) => {
          if (source !== "website" || interrupted) return;
          interrupted = true;
          throw new Error("synthetic acknowledgement lost");
        },
      });
      const preview = workflow.run("preview");
      const approval = syntheticApproval(root, "erase");
      const firstErase = workflow.run("erase", { approval, key });
      const retry = workflow.run("erase", { approval, key });
      const restored = workflow.run("restore-drill");
      workflow.run("authorize-replay");
      const replay = { approval: syntheticApproval(root, "replay"), key };
      const replayed = workflow.run("replay", replay);
      const replayRetry = workflow.run("replay", replay);
      const db = openStore(root).read("operator", "fixture.json").data;
      const contact = db.relay.contacts.find(({ id }) => id === subject.id);
      time += seconds * 1000;
      const expired = workflow.run("expire");
      const relayAdapter = args.relayAdapter === undefined ? undefined : relayAdapterCheck(
        required(args, "relayAdapter", "Pass the Relay adapter launcher path."),
        join(parent, "relay"), seconds, randomBytes(32), openStore(root),
      );
      const slackAdapter = args.slackModeration ? slackModeration({
        _: [], json: true, synthetic: true, operation: "synthetic-check", retentionSeconds: String(seconds),
      }, io) : undefined;
      const passed = preview.status === "ok" && firstErase.status === "partial" &&
        retry.status === "ok" && retry.verifiedSources.length === sources.length &&
        restored.verifiedSources.length === sources.length && replayed.replayed && replayRetry.replayed &&
        contact?.deliveryDisabled === true && db.relay.subscriptionHistory.length === 0 &&
        expired.restrictedCopy === false;
      return {
        mode: "synthetic", status: passed && live !== false && delivery?.status !== "partial" && slackAdapter?.status !== "partial" ? "ok" : "partial",
        coverageStatus: "partial", fixtureRoundTrip: passed ? "passed" : "failed",
        deployedPortalHealth: live === null ? "unchecked" : live ? "passed" : "failed",
        externalDispatches: 0,
        ...(delivery ? { downloadDelivery: delivery.downloadDelivery } : {}),
        ...(relayAdapter ? { relayAdapter } : {}),
        ...(slackAdapter ? { slackModerationAdapter: slackAdapter } : {}),
      };
    });
    if (!args.json) {
      io.print(`Synthetic round trip ${result.fixtureRoundTrip}. Deployed portal health ${result.deployedPortalHealth}.`);
      if (result.downloadDelivery) io.print(`Download delivery ${result.downloadDelivery}.`);
      if (result.relayAdapter) io.print(`Relay adapter round trip ${result.relayAdapter.status}.`);
      if (result.slackModerationAdapter) io.print(`Slack moderation adapter round trip ${result.slackModerationAdapter.status}.`);
    }
    return result;
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
}

export const commands = {
  init,
  preview: action("preview"),
  erase: action("erase", true),
  "authorize-replay": authorizeReplay,
  replay: action("replay", true),
  expire: action("expire"),
  "restore-drill": action("restore-drill"),
  "synthetic-check": syntheticCheck,
  "slack-moderation": slackModeration,
};

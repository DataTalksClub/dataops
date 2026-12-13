import { spawnSync } from "node:child_process";
import { AuthError, UsageError } from "../errors.mjs";

const required = new Map([
  ["init", ["caseDir", "retentionSeconds"]],
  ["preview", ["caseDir"]],
  ["export", ["caseDir", "approval"]],
  ["erase", ["caseDir", "approval", "keyFile"]],
  ["verify", ["caseDir"]],
  ["authorize-restore", ["caseDir", "confirm"]],
  ["restore", ["caseDir", "approval", "keyFile"]],
  ["expire", ["caseDir"]],
  ["synthetic-check", ["retentionSeconds"]],
]);
const flags = {
  caseDir: "--case-dir",
  retentionSeconds: "--retention-seconds",
  approval: "--approval",
  keyFile: "--key-file",
  confirm: "--confirm",
};
const collections = [
  "audit", "author_warnings", "ban_incident_identity", "delete_receipts", "jev_decisions",
  "missed", "notices", "observation_outbox", "outbox", "promo_posts", "report_delivery",
  "report_details", "seen", "thread_cleanup", "threads",
];
const requiredEvidence = {
  erase: ["verified"], verify: ["verified"], restore: ["restored", "verified"],
  "synthetic-check": ["eraseVerified", "retryVerified", "restoreVerified", "expired"],
};
const safeErrors = new Set([
  "invalid_privacy_arguments", "real_data_disabled", "private_paths_required", "separate_key_required",
  "invalid_key", "explicit_retention_required", "snapshot_missing", "snapshot_expired",
  "snapshot_expired_or_missing", "case_already_processed", "preview_changed_or_unapproved",
  "restore_not_authorized", "source_changed", "restore_unverified", "erase_not_authorized",
  "erasure_unverified", "synthetic_check_failed", "privacy_operation_failed",
]);

export function slackModeration(args, io) {
  if (args.synthetic !== true) throw new AuthError("Slack moderation privacy requires --synthetic.");
  const params = required.get(args.operation);
  if (!params || args._.length || Object.keys(args).some((key) => !["_", "json", "synthetic", "operation", ...params].includes(key))) {
    throw new UsageError("Pass a supported Slack moderation privacy --operation and its required flags.");
  }
  const argv = ["privacy", args.operation, "--synthetic"];
  for (const param of params) {
    const value = args[param];
    if (param === "confirm" ? value !== true : typeof value !== "string" || !value) {
      throw new UsageError(`Pass ${flags[param]} for this operation.`);
    }
    argv.push(value === true ? flags[param] : `${flags[param]}=${value}`);
  }
  const child = spawnSync("slack-moderation", argv, {
    encoding: "utf8", timeout: 30_000, maxBuffer: 64 * 1024,
    env: { PATH: process.env.PATH },
  });
  const result = {
    source: "slack-moderation-poller", mode: "synthetic", coverageStatus: "partial",
    coverage: {
      slackModerationPoller: "synthetic SQLite fixture only",
      slackModerationArchive: "unverified central archive, attachments and backups",
      externalSlack: "external Slack messages, profiles and delivered moderation DMs",
      retainedCopies: "unverified reports, journals, model artifacts and historical copies",
    },
  };
  if (child.error) {
    Object.assign(result, { status: "partial", error: child.error.code === "ENOENT"
      ? "slack_moderation_adapter_missing" : "slack_moderation_adapter_unavailable" });
  } else {
    let report;
    try {
      report = JSON.parse(child.stdout);
    } catch {
      report = null;
    }
    if (child.status === 0 && report?.status === "ok" && report.source === result.source &&
        report.protocol === 1 && report.mode === "synthetic") {
      result.status = "ok";
      for (const field of ["verified", "restored", "restrictedCopy", "expired", "eraseVerified", "retryVerified", "restoreVerified"]) {
        if (typeof report[field] === "boolean") result[field] = report[field];
      }
      for (const field of ["counts", "exported"]) {
        if (!report[field] || typeof report[field] !== "object") continue;
        result[field] = Object.fromEntries(collections
          .filter((name) => Number.isSafeInteger(report[field][name]) && report[field][name] >= 0)
          .map((name) => [name, report[field][name]]));
      }
      if (report.externalDispatches === 0) result.externalDispatches = 0;
      if (requiredEvidence[args.operation]?.some((field) => result[field] !== true) ||
          (args.operation === "synthetic-check" && (result.externalDispatches !== 0 || !result.exported?.seen))) {
        Object.assign(result, { status: "partial", error: "slack_moderation_verification_incomplete" });
      }
    } else {
      Object.assign(result, { status: "partial", error: safeErrors.has(report?.error)
        ? report.error : "slack_moderation_adapter_failed" });
    }
  }
  if (!args.json) io.print(`Synthetic Slack moderation privacy ${result.status}. Coverage is partial.`);
  return result;
}

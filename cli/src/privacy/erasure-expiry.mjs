import { spawnSync } from "node:child_process";
import { openSync, closeSync, fsyncSync, readFileSync, realpathSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const liveRetentionSeconds = 7 * 24 * 60 * 60;

const shellArg = (value) => "'" + value.replaceAll("'", "'\\''") + "'";

/** Queue cleanup before writing an export. The atd spool survives a host restart. */
export function scheduleCaseExpiry(root, caseId, expiresAt, run = spawnSync) {
  const env = { PATH: "/usr/bin:/bin", LANG: "C", TZ: "UTC" };
  const options = { cwd: "/", env, encoding: "utf8", timeout: 5000 };
  // Keep the job in the persistent spool until the first minute at or after expiry.
  const scheduledAt = new Date(Math.ceil(Date.parse(expiresAt) / 60_000) * 60_000);
  const digits = scheduledAt.toISOString().replace(/\D/g, "").slice(0, 12);
  const command = [process.execPath, fileURLToPath(import.meta.url), realpathSync(root), caseId, expiresAt]
    .map(shellArg).join(" ");
  if (run("systemctl", ["is-active", "--quiet", "atd"], options).status !== 0 ||
      run("at", ["-t", digits], { ...options, input: `exec ${command}\n` }).status !== 0) {
    const error = new Error("case_expiry_scheduler_unavailable");
    error.code = "case_expiry_scheduler_unavailable";
    throw error;
  }
}

/** The queued worker only removes export and recovery payloads, and is safe to retry. */
export function removeLiveCaseCopy(root, caseId, expiresAt, now = Date.now()) {
  const deadline = Date.parse(expiresAt);
  if (!Number.isFinite(deadline) || now < deadline) return false;
  const state = JSON.parse(readFileSync(join(root, "operator", "case.json"), "utf8"));
  if (state.mode !== "live" || state.caseId !== caseId ||
      (state.plan?.copyExpiresAt && state.plan.copyExpiresAt !== expiresAt)) return false;
  const files = [
    ["recipient", "data.json"],
    ["recipient", "staged.json"],
    ["operator", "website-export.tmp.json"],
    ["operator", "pending-download-mail.json"],
    ["restricted", "snapshot.json"],
    ["restricted", "website-dispatch.json"],
  ];
  for (const [folder, filename] of files) {
    const directory = join(root, folder);
    try {
      unlinkSync(join(directory, filename));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (process.platform !== "win32") {
      const handle = openSync(directory, "r");
      try {
        fsyncSync(handle);
      } finally {
        closeSync(handle);
      }
    }
  }
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [, , root, caseId, expiresAt] = process.argv;
  const deadline = Date.parse(expiresAt);
  if (!root || !caseId || !Number.isFinite(deadline)) throw new Error("Invalid erasure case expiry job");
  try {
    removeLiveCaseCopy(root, caseId, expiresAt);
  } catch (error) {
    if (error.code !== "ENOENT") throw new Error("Could not remove the expired erasure case copy", { cause: error.code });
  }
}

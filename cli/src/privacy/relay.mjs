import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

function invoke(executable, caseDir, action, options) {
  const request = { version: 1, mode: "synthetic", action, ...options };
  const child = spawnSync(executable, ["--case-dir", caseDir], {
    input: JSON.stringify(request), encoding: "utf8", timeout: 20_000, maxBuffer: 8 * 1024 * 1024,
  });
  let response;
  try {
    if (child.error || child.status !== 0) throw new Error();
    response = JSON.parse(child.stdout);
    if (response.version !== 1 || response.mode !== "synthetic" ||
        response.status !== "ok" || response.action !== action) throw new Error();
  } catch {
    // Successful stdout may contain recipient data. Child failures can echo the
    // input or private artifacts, so never surface either child stream.
    throw new Error(`The synthetic Relay adapter failed during ${action}.`);
  }
  return response;
}

function exportIsComplete(plan) {
  if (!/^[a-f0-9]{64}$/.test(plan.approval ?? "") || plan.coverage?.status !== "partial") return false;
  const counts = Object.entries(plan.counts ?? {});
  return counts.length > 0 && Object.keys(plan.recipient ?? {}).length === counts.length &&
    counts.every(([name, count]) => Number.isSafeInteger(count) && count > 0 &&
      Array.isArray(plan.recipient[name]) && plan.recipient[name].length === count);
}

function sameCounts(a, b) {
  return Object.keys(a).length === Object.keys(b ?? {}).length &&
    Object.entries(a).every(([name, value]) => b[name] === value);
}

export function relayAdapterCheck(executable, caseDir, retentionSeconds, key, store) {
  if (!isAbsolute(executable)) throw new Error("Use an absolute path for --relay-adapter.");
  const run = (action, options) => invoke(executable, caseDir, action, options);
  const encodedKey = key.toString("base64");
  run("init", { retentionSeconds });
  const plan = run("export");
  if (!exportIsComplete(plan)) throw new Error("The Relay synthetic recipient export failed verification.");
  store.write("recipient", "relay-data.json", { version: 1, mode: "synthetic", records: plan.recipient });
  const approvedErase = { approval: plan.approval, key: encodedKey };
  const erase = run("erase", approvedErase);
  const retry = run("erase", approvedErase);
  const verify = run("verify");
  if (!sameCounts(plan.counts, erase.counts) || erase.restrictedCopy !== true ||
      retry.verifiedAbsent !== true || verify.verifiedAbsent !== true ||
      verify.controlUnchanged !== true || !sameCounts(
        Object.fromEntries(Object.keys(plan.counts).map((name) => [name, 0])), verify.counts,
      )) throw new Error("Relay synthetic erasure failed verification.");
  const authorization = run("authorize-restore");
  if (!/^[a-f0-9]{64}$/.test(authorization.approval ?? "") || authorization.approval === plan.approval) {
    throw new Error("The Relay adapter did not issue a separate restore approval.");
  }
  const restore = run("restore", { approval: authorization.approval, key: encodedKey });
  if (!sameCounts(plan.counts, restore.counts) || restore.restoredExactly !== true || restore.isolatedDatabase !== true) {
    throw new Error("Relay synthetic restore failed verification.");
  }
  return {
    status: "passed",
    coverageStatus: "partial",
    recordTypes: Object.keys(plan.counts).length,
    recordCount: Object.values(plan.counts).reduce((sum, count) => sum + count, 0),
    verifiedAbsent: true,
    restoredExactly: true,
    controlUnchanged: true,
  };
}

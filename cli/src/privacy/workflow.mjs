import { randomUUID } from "node:crypto";
import { createStore, openStore, seal, unseal } from "./case-store.mjs";
import {
  digest, fixture, inspect, otherCoverage, recipientProjection, recoveryProjection,
  removeSubject, reapplyOnRestoredCopy, restoreRestricted, sources, subject, verifyAbsent,
} from "./synthetic.mjs";

const stateFile = "workflow.json";
const databaseFile = "fixture.json";
const snapshotFile = "snapshot.json";

export function initialize(root, retentionSeconds, now = Date.now()) {
  if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds <= 0 ||
      !Number.isFinite(new Date(now + retentionSeconds * 1000).getTime())) {
    throw new Error("invalid_retention");
  }
  const store = createStore(root);
  store.write("operator", databaseFile, { data: fixture(), replayed: false });
  store.write("operator", stateFile, {
    version: 1,
    caseId: randomUUID(),
    retentionSeconds,
    verified: [],
    errors: {},
    audit: [{ at: new Date(now).toISOString(), event: "synthetic_identity_verified" }],
  });
}

function collect(db) {
  const rows = {};
  const errors = {};
  for (const source of sources) {
    try {
      rows[source] = inspect(db, source);
    } catch {
      errors[source] = "source_read_or_identity_error";
    }
  }
  return { rows, errors };
}

function projection(rows, project) {
  return Object.fromEntries(sources.filter((source) => rows[source]).map((source) => [source, project(source, rows[source])]));
}

function readSnapshot(store) {
  return store.exists("restricted", snapshotFile) ? store.read("restricted", snapshotFile) : null;
}

function binding(state, snapshot) {
  return JSON.stringify([state.caseId, state.plan.approval, snapshot.expiresAt]);
}

function coverageLines() {
  return Object.entries(otherCoverage).map(([name, { status, detail }]) => `- ${name} (${status}). ${detail}`);
}

export function openWorkflow(root, { clock = Date.now, afterErase = () => {} } = {}) {
  const store = openStore(root);
  return {
    run(action, { approval, key } = {}) {
      return store.locked(() => {
        const state = store.read("operator", stateFile);
        const db = store.read("operator", databaseFile);
        const now = clock();
        function save(event, source) {
          state.audit.push({ at: new Date(now).toISOString(), event, ...(source ? { source } : {}) });
          store.write("operator", stateFile, state);
        }

        function outcome(status, details = {}) {
          return { mode: "synthetic", status, coverageStatus: "partial", coverage: otherCoverage, ...details };
        }

        function receipt() {
          const snapshot = readSnapshot(store);
          const copy = snapshot
            ? `An encrypted restricted recovery copy still exists. Authorized replay expires at ${snapshot.expiresAt}. Physical removal requires expiration processing.`
            : state.expiredAt
              ? "The restricted recovery copy was removed from the synthetic case store."
              : "There is no restricted recovery copy in the synthetic case store.";
          const outcomes = sources.map((source) => {
            if (state.errors[source]) return `- ${source}. Verification incomplete (${state.errors[source]}).`;
            if (!state.verified.includes(source)) return `- ${source}. Removal has not been verified.`;
            if (db.replayed) return `- ${source}. Verified erasure was recorded before an authorized synthetic replay.`;
            return `- ${source}. Removal verified by an independent read of the synthetic store.`;
          });
          store.write("recipient", "receipt.md", [
            "# Synthetic erasure receipt", "", "Coverage is partial.", "", ...outcomes, "", copy, "",
            ...coverageLines(), "",
          ].join("\n"));
        }

        if (action === "preview") {
          if (state.plan) throw new Error("erase_already_prepared");
          const { rows, errors } = collect(db.data);
          const recipient = projection(rows, recipientProjection);
          const planned = Object.fromEntries(Object.entries(recipient).map(([source, collections]) =>
            [source, Object.fromEntries(Object.entries(collections).map(([name, records]) => [name, records.length]))]));
          const approval = Object.keys(errors).length ? null : digest([state.caseId, subject, rows, recipient]);
          store.write("operator", "preview.json", { verifiedIdentity: subject, planned, recipient, errors, approval, coverage: otherCoverage });
          save(approval ? "preview_ready" : "preview_partial");
          return outcome(approval ? "ok" : "partial", { planned, errors });
        }

        if (action === "expire") {
          const snapshot = readSnapshot(store);
          if (snapshot && Date.parse(snapshot.expiresAt) <= now) {
            // Persist the disposition before deletion, so interruption can be
            // retried and the receipt can still account for the file.
            state.expiredAt = new Date(now).toISOString();
            if (!state.audit.some(({ event }) => event === "expiration_started")) save("expiration_started");
            store.remove("restricted", snapshotFile);
          }
          if (state.expiredAt && !state.audit.some(({ event }) => event === "snapshot_expired")) save("snapshot_expired");
          receipt();
          return outcome("ok", { restrictedCopy: Boolean(readSnapshot(store)) });
        }

        if (action === "restore-drill") {
          if (!state.verified.length) throw new Error("no_verified_erasures");
          // Build and verify the restored copy offline before exposing it.
          reapplyOnRestoredCopy(fixture(), state.verified);
          save("restore_erasure_verified");
          return outcome("ok", { verifiedSources: state.verified });
        }

        if (action === "authorize-replay") {
          const snapshot = readSnapshot(store);
          if (!state.plan || state.verified.length !== sources.length || Object.keys(state.errors).length ||
              !snapshot || Date.parse(snapshot.expiresAt) <= now || db.replayed) {
            throw new Error("replay_approval_unavailable");
          }
          state.replayApproval = digest([state.caseId, state.plan.approval, "authorize-replay"]);
          save("replay_approval_recorded");
          store.write("operator", "replay-authorization.json", { approval: state.replayApproval });
          return outcome("ok");
        }

        if (action === "replay") {
          const replayApproval = state.replayApproval;
          if (!approval || approval !== replayApproval || state.verified.length !== sources.length ||
              Object.keys(state.errors).length) throw new Error("replay_not_authorized");
          if (db.replayed) {
            if (!state.audit.some(({ event }) => event === "replay_completed")) save("replay_completed");
            receipt();
            return outcome("ok", { replayed: true });
          }
          const snapshot = readSnapshot(store);
          if (!snapshot || Date.parse(snapshot.expiresAt) <= now) throw new Error("snapshot_expired_or_missing");
          const recovery = unseal(key, snapshot, binding(state, snapshot));
          save("replay_authorized");
          restoreRestricted(db.data, recovery);
          db.replayed = true;
          store.write("operator", databaseFile, db);
          save("replay_completed");
          receipt();
          return outcome("ok", { replayed: true });
        }

        if (action !== "erase") throw new Error("unknown_action");
        const preview = store.read("operator", "preview.json");
        if (!approval || approval !== preview.approval || db.replayed) throw new Error("erase_not_authorized");

        const { rows, errors } = collect(db.data);
        if (!state.plan) {
          if (Object.keys(errors).length) {
            state.errors = errors;
            save("prepare_partial");
            receipt();
            return outcome("partial", { errors });
          }
          const recipient = projection(rows, recipientProjection);
          if (digest([state.caseId, subject, rows, recipient]) !== approval) throw new Error("preview_stale");
          const data = { format: 1, mode: "synthetic", verifiedIdentity: subject, sources: recipient, coverage: otherCoverage };
          store.write("recipient", "data.json", data);
          store.write("recipient", "inventory.md", [
            "# Synthetic personal data inventory", "",
            "Open data.json for the machine-readable records.", "",
            ...Object.entries(preview.planned).flatMap(([source, counts]) =>
              Object.entries(counts).map(([name, count]) => `- ${source} / ${name}. ${count} record(s).`)),
            "", ...coverageLines(), "",
          ].join("\n"));
          state.plan = {
            approval, recipientHash: digest(data),
            original: Object.fromEntries(sources.map((source) => [source, digest(rows[source])])),
            expiresAt: new Date(now + state.retentionSeconds * 1000).toISOString(),
          };
          const snapshot = { expiresAt: state.plan.expiresAt };
          Object.assign(snapshot, seal(key, projection(rows, recoveryProjection), binding(state, snapshot)));
          store.write("restricted", snapshotFile, snapshot);
          save("export_and_restricted_snapshot_prepared");
        } else {
          if (state.plan.approval !== approval) throw new Error("erase_not_authorized");
          const data = store.read("recipient", "data.json");
          if (digest(data) !== state.plan.recipientHash || !store.exists("recipient", "inventory.md")) {
            throw new Error("prepared_export_missing_or_changed");
          }
        }

        const snapshot = readSnapshot(store);
        if (snapshot) unseal(key, snapshot, binding(state, snapshot));
        for (const source of sources) {
          // A retry can see the exact original selection or verified absence.
          // Any other selection requires investigation and a new preview.
          const selection = rows[source];
          try {
            if (errors[source]) throw new Error(errors[source]);
            if (selection.people.length || selection.related.length) {
              if (state.verified.includes(source) || digest(selection) !== state.plan.original[source]) {
                throw new Error("source_changed");
              }
              if (!snapshot || Date.parse(snapshot.expiresAt) <= clock()) throw new Error("snapshot_expired_or_missing");
              removeSubject(db.data, source);
              store.write("operator", databaseFile, db);
              afterErase(source);
            }
            verifyAbsent(store.read("operator", databaseFile).data, source);
            delete state.errors[source];
            if (!state.verified.includes(source)) {
              state.verified.push(source);
              save("erase_verified", source);
            } else {
              store.write("operator", stateFile, state);
            }
          } catch (error) {
            const known = ["source_read_or_identity_error", "source_changed", "snapshot_expired_or_missing"];
            state.errors[source] = known.includes(error.message) ? error.message : "erase_or_verification_failed";
            save("erase_partial", source);
          }
        }
        receipt();
        return outcome(Object.keys(state.errors).length ? "partial" : "ok", {
          verifiedSources: sources.filter((source) => state.verified.includes(source) && !state.errors[source]),
          errors: state.errors,
        });
      });
    },
  };
}

export function syntheticApproval(root, purpose) {
  const store = openStore(root);
  if (purpose === "erase") return store.read("operator", "preview.json").approval;
  if (purpose === "replay") return store.read("operator", "replay-authorization.json").approval;
  throw new Error("approval_unavailable");
}

import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { createStore, openStore, seal, unseal } from "./case-store.mjs";
import { liveRetentionSeconds, removeLiveCaseCopy, scheduleCaseExpiry } from "./erasure-expiry.mjs";
import {
  SourceError, liveAdapters, seedFixture, sha, syntheticAdapters, untrackedSources,
} from "./erasure-adapters.mjs";

/**
 * Operator flow for one verified subject:
 *   open -> discover -> export -> erase (+ independent verify) -> receipt.
 * Every source ends in a tracked state. A case may be marked complete only
 * when none is uncovered, blocked, failed or replayed.
 */

export const syntheticSubject = "privacy-drill@example.invalid";

const resolved = new Set(["none_found", "erased_verified", "retained_disposition", "excluded", "decommissioned"]);
const forbiddenKey = /(secret|token|password|credential|api[_-]?key|hash|salt|session)/i;
const emailPattern = /[^\s@"'<>]+@[^\s@"'<>]+\.[^\s@"'<>]+/g;

export class FlowError extends Error {
  constructor(code, details) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

const digest = (value) => sha(JSON.stringify(value));

function assertPrivateLocation(root) {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git"))) throw new FlowError("case_dir_inside_checkout");
    if (dirname(dir) === dir) return;
  }
}

/** Reject anything that is not the subject's own allowlisted data. */
export function assertSubjectOnly(records, email) {
  const visit = (value, path) => {
    if (Array.isArray(value)) return value.forEach((entry) => visit(entry, path));
    if (value && typeof value === "object") {
      for (const [key, entry] of Object.entries(value)) {
        if (forbiddenKey.test(key)) throw new FlowError("export_contains_credential_field");
        visit(entry, `${path}.${key}`);
      }
      return;
    }
    if (typeof value === "string") {
      for (const found of value.match(emailPattern) ?? []) {
        if (found.toLowerCase() !== email.toLowerCase()) throw new FlowError("export_contains_unrelated_identifier");
      }
    }
  };
  visit(records, "");
}

function adaptersFor(state, store, options) {
  const email = state.subject.email;
  return state.mode === "synthetic"
    ? syntheticAdapters(store, email)
    : liveAdapters(email, options);
}

export function openCase(root, { mode, email, requestRef, verificationRef, retentionSeconds, now = Date.now() }) {
  if (mode !== "synthetic" && mode !== "live") throw new FlowError("invalid_mode");
  if (mode === "live") {
    if (retentionSeconds !== undefined && retentionSeconds !== liveRetentionSeconds) throw new FlowError("live_retention_fixed");
    retentionSeconds = liveRetentionSeconds;
  }
  if (!Number.isSafeInteger(retentionSeconds) || retentionSeconds <= 0) throw new FlowError("explicit_retention_required");
  if (!requestRef || !verificationRef || /@/.test(requestRef) || /@/.test(verificationRef)) {
    throw new FlowError("opaque_case_references_required");
  }
  if (mode === "live" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email ?? "")) throw new FlowError("verified_email_required");
  if (mode === "synthetic" && email !== syntheticSubject) throw new FlowError("synthetic_subject_only");
  assertPrivateLocation(root);
  const store = createStore(root);
  const state = {
    version: 2, caseId: randomUUID(), mode, subject: { email: email.trim().toLowerCase() },
    requestRef, verificationRef, retentionSeconds, createdAt: new Date(now).toISOString(),
    sources: {}, plan: null, replay: null, mail: null, completedAt: null,
    audit: [{ at: new Date(now).toISOString(), event: "subject_verified_by_operator" }],
  };
  if (mode === "synthetic") store.write("operator", "fixture.json", seedFixture(state.subject.email));
  for (const adapter of adaptersFor(state, store, {})) state.sources[adapter.id] = { label: adapter.label, status: "pending" };
  for (const source of mode === "synthetic" ? untrackedSources : []) {
    state.sources[source.id] = { label: source.label, status: source.status, reason: source.reason };
  }
  store.write("operator", "case.json", state);
  return summary(state);
}

export function openFlow(root, { clock = Date.now, afterErase = () => {}, scheduleExpiry = scheduleCaseExpiry, alreadyLocked = false, ...options } = {}) {
  const store = openStore(root);

  function run(work) {
    const operation = () => {
      const state = store.read("operator", "case.json");
      const adapters = adaptersFor(state, store, { ...options, root });
      if (state.mode === "live") {
        for (const { id, label } of adapters) {
          if (!state.sources[id] || state.sources[id].status === "excluded") state.sources[id] = { label, status: "pending" };
        }
        if (state.sources["legacy-cmp"].status === "none_found" && !state.sources["legacy-cmp"].evidenceRef) {
          state.sources["legacy-cmp"].status = "pending";
        }
      }
      const now = clock();
      const audit = (event, source) => state.audit.push({ at: new Date(now).toISOString(), event, ...(source ? { source } : {}) });
      const persist = () => store.write("operator", "case.json", state);
      return work({ state, adapters, now, audit, persist });
    };
    return alreadyLocked ? operation() : store.locked(operation);
  }

  const find = (adapters, id) => adapters.find((adapter) => adapter.id === id);

  function readExport(plan) {
    // A crash between committing a plan and publishing its recipient copy can
    // be recovered only from the staged file bound to that exact plan.
    if (store.exists("recipient", "staged.json")) {
      const staged = store.read("recipient", "staged.json");
      if (digest(staged) === plan.exportHash) store.write("recipient", "data.json", staged);
      store.remove("recipient", "staged.json");
    }
    if (!store.exists("recipient", "data.json")) throw new FlowError("prepared_export_missing_or_changed");
    const data = store.read("recipient", "data.json");
    if (digest(data) !== plan.exportHash) throw new FlowError("prepared_export_missing_or_changed");
    return data;
  }

  function failed(entry, error, fallback, status = "failed") {
    entry.status = status;
    entry.reason = error instanceof SourceError || error instanceof FlowError ? error.code : fallback;
    entry.requestId = (error instanceof SourceError ? error.requestId : undefined) ?? randomUUID();
    entry.requestIdKind = error instanceof SourceError && error.requestId ? "provider" : "attempt";
  }

  function verified(entry, status, check, now, id) {
    if (!check.absent) throw new SourceError("presence_after_erase");
    if (check.safeguardsPreserved === false) throw new SourceError("do_not_readd_safeguard_lost");
    if (check.controlUnchanged === false) throw new SourceError("unrelated_records_changed");
    entry.status = status;
    entry.verifiedAt = new Date(now).toISOString();
    entry.verificationCounts = check.counts;
    delete entry.reason;
    delete entry.requestId;
    delete entry.requestIdKind;
    if (id === "relay" && status === "erased_verified") entry.retained = [{ name: "do-not-readd suppression", note: "Suppression was verified after erasure." }];
  }

  return {
    discover({ resume = false, skip = new Set() } = {}) {
      return run(({ state, adapters, now, audit, persist }) => {
        if (state.plan && !resume) throw new FlowError("discover_after_export");
        const counts = {};
        for (const adapter of adapters) {
          const entry = state.sources[adapter.id];
          if (skip.has(adapter.id) || resolved.has(entry.status) || (state.plan?.scope.includes(adapter.id) && !(["source_changed", "stale_export", "stale_preview"].includes(entry.reason) && !entry.dispatchKey))) continue;
          try {
            const found = adapter.discover();
            entry.counts = found.counts;
            if (Object.values(found.counts).some((count) => count > 0)) {
              entry.status = "found";
              delete entry.reason;
              delete entry.requestId;
              delete entry.requestIdKind;
            } else {
              verified(entry, "none_found", adapter.verify(), now, adapter.id);
            }
          } catch (error) {
            failed(entry, error, "discovery_failed", ["live_adapter_unavailable", "cmp_disposition_required"].includes(error.code) ? "uncovered" : "failed");
          }
          counts[adapter.id] = entry.counts;
          audit("discovered", adapter.id);
        }
        persist();
        store.write("operator", "discovery.json", { caseId: state.caseId, counts });
        return summary(state);
      });
    },

    export({ resume = false, carried = {}, skip = new Set() } = {}) {
      return run(({ state, adapters, now, audit, persist }) => {
        const previous = state.plan;
        if (previous && !resume) throw new FlowError("export_already_prepared");
        if (previous?.copyExpiresAt && Date.parse(previous.copyExpiresAt) <= now) throw new FlowError("case_copy_expiry_unavailable");
        if (Object.entries(state.sources).some(([id, entry]) => entry.status === "pending" && !skip.has(id))) throw new FlowError("discover_first");
        const copyExpiresAt = state.mode === "live" ? previous?.copyExpiresAt ?? new Date(now + liveRetentionSeconds * 1000).toISOString() : undefined;
        // Schedule cleanup before any provider export can put a temporary copy on disk.
        if (copyExpiresAt && !previous) scheduleExpiry(root, state.caseId, copyExpiresAt);
        const exported = previous ? readExport(previous).sources : {};
        const planCounts = { ...previous?.counts };
        for (const [id, records] of Object.entries(carried)) {
          assertSubjectOnly(records, state.subject.email);
          exported[id] = records;
        }
        for (const adapter of adapters) {
          const entry = state.sources[adapter.id];
          if (skip.has(adapter.id) || entry.status !== "found") continue;
          try {
            const { records } = adapter.export();
            assertSubjectOnly(records, state.subject.email);
            exported[adapter.id] = records;
            planCounts[adapter.id] = entry.counts;
            entry.status = "exported";
          } catch (error) {
            failed(entry, error, "export_failed", "export_blocked");
          }
          audit("export_attempted", adapter.id);
        }
        const data = { format: 2, mode: state.mode, verifiedIdentity: { email: state.subject.email }, sources: exported };
        const scope = adapters.filter(({ id }) => Object.hasOwn(planCounts, id)).map(({ id }) => id);
        const plan = { ...previous, scope, exportHash: digest(data), counts: planCounts, ...(copyExpiresAt ? { copyExpiresAt } : {}) };
        plan.approval = digest([state.caseId, plan.scope, plan.counts, plan.exportHash]);
        if (previous?.approval !== plan.approval) delete plan.approvedAt;
        store.write("recipient", "staged.json", data);
        state.plan = plan;
        audit("export_prepared");
        persist();
        readExport(plan);
        store.write("recipient", "inventory.md", [
          "# Personal data inventory", "", "Open data.json for the machine-readable records.", "",
          ...scope.flatMap((id) => Object.entries(plan.counts[id]).map(([name, count]) => `- ${state.sources[id].label} / ${name}. ${count} record(s).`)), "",
        ].join("\n"));
        const blanket = blanketStatus(state);
        store.write("operator", "preview.json", { approval: plan.approval, scope, counts: plan.counts, unresolved: blanket.unresolved });
        return { ...summary(state), approval: plan.approval };
      });
    },

    erase({ approval, key }) {
      return run(({ state, adapters, now, audit, persist }) => {
        const { plan } = state;
        if (!plan || approval !== plan.approval) throw new FlowError("erase_not_authorized");
        if (state.mode === "live" && (!plan.copyExpiresAt || Date.parse(plan.copyExpiresAt) <= now)) {
          throw new FlowError("case_copy_expiry_unavailable");
        }
        const data = readExport(plan);
        plan.approvedAt = new Date(now).toISOString();
        const binding = () => JSON.stringify([state.caseId, plan.snapshotApproval ?? plan.approval, plan.expiresAt]);
        if (!plan.expiresAt) {
          plan.expiresAt = plan.copyExpiresAt ?? new Date(now + state.retentionSeconds * 1000).toISOString();
          plan.snapshotApproval = plan.approval;
          const recovery = {};
          for (const id of plan.scope) {
            const payload = find(adapters, id).recovery();
            if (payload) recovery[id] = payload;
          }
          // Sealed and durable before the first mutation.
          store.write("restricted", "snapshot.json", { expiresAt: plan.expiresAt, ...seal(key, recovery, binding()) });
          audit("restricted_snapshot_sealed");
          persist();
        } else {
          if (!store.exists("restricted", "snapshot.json")) throw new FlowError("snapshot_expired_or_missing");
          unseal(key, store.read("restricted", "snapshot.json"), binding());
        }
        persist();
        for (const adapter of adapters) {
          const { id } = adapter;
          const entry = state.sources[id];
          if (!plan.scope.includes(id) || resolved.has(entry.status) || entry.status === "export_blocked") continue;
          try {
            const idempotencyKey = entry.dispatchKey ?? digest([state.caseId, id, plan.approval]);
            const { counts } = adapter.discover();
            const present = Object.values(counts).some((count) => count > 0);
            if (present) {
              const dispatchBinding = JSON.stringify([state.caseId, idempotencyKey, "website-apply"]);
              const websiteRetry = entry.dispatchKey && id === "website";
              if (!(entry.dispatchKey && adapter.supportsPartialRetry) && !websiteRetry && digest(counts) !== digest(plan.counts[id])) {
                throw new SourceError("source_changed");
              }
              const resumeDispatch = websiteRetry ? unseal(key, store.read("restricted", "website-dispatch.json"), dispatchBinding) : undefined;
              adapter.erase({ idempotencyKey, records: data.sources[id], counts, resumeDispatch, beforeDispatch(payload) {
                if (payload) store.write("restricted", "website-dispatch.json", seal(key, payload, dispatchBinding));
                entry.dispatchKey = idempotencyKey;
                audit("erase_dispatched", id);
                persist();
              } });
              afterErase(id);
            }
            verified(entry, "erased_verified", adapter.verify(), now, id);
            audit("erase_verified", id);
          } catch (error) {
            if (id === "website" && ["stale_export", "stale_preview"].includes(error.code)) delete entry.dispatchKey;
            failed(entry, error, "erase_or_verification_failed");
            audit("erase_failed", id);
          }
          persist();
          if (id === "website" && (resolved.has(entry.status) || !entry.dispatchKey) && store.exists("restricted", "website-dispatch.json")) {
            store.remove("restricted", "website-dispatch.json");
          }
        }
        return summary(state);
      });
    },

    recordEvidence({ source, status, evidenceRef }) {
      return run(({ state, now, audit, persist }) => {
        const entry = state.sources[source];
        if (!Object.hasOwn(state.sources, source) || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(evidenceRef) ||
            !(source === "legacy-cmp" ? status === "decommissioned" : ["none_found", "erased_verified", "retained_disposition"].includes(status))) {
          throw new FlowError("invalid_source_evidence");
        }
        const sameProof = entry.evidenceRef === evidenceRef && entry.status === status;
        if (!sameProof && resolved.has(entry.status) && entry.verifiedAt) throw new FlowError("source_already_resolved");
        if (status === "erased_verified" && !Object.hasOwn(readExport(state.plan).sources, source)) entry.priorExportRequired = true;
        else delete entry.priorExportRequired;
        if (!sameProof) Object.assign(entry, { status, evidenceRef, verifiedAt: new Date(now).toISOString() });
        delete entry.reason;
        delete entry.requestId;
        delete entry.requestIdKind;
        if (source === "legacy-cmp") delete state.sources["legacy-cmp-archive"];
        audit("prior_source_evidence_recorded", source);
        persist();
      });
    },

    retain({ source, reason, evidenceRef }) {
      return run(({ state, audit, persist }) => {
        const entry = state.sources[source];
        if (!entry) throw new FlowError("unknown_source");
        if (!reason || !evidenceRef || /@/.test(evidenceRef)) throw new FlowError("disposition_reason_and_opaque_evidence_ref_required");
        if (entry.status === "erased_verified" || entry.status === "excluded") throw new FlowError("source_already_resolved");
        entry.status = "retained_disposition";
        entry.reason = reason;
        entry.evidenceRef = evidenceRef;
        state.completedAt = null;
        audit("retention_recorded", source);
        persist();
        return summary(state);
      });
    },

    status() {
      return run(({ state }) => summary(state));
    },

    receipt({ confirmComplete = false } = {}) {
      return run(({ state, now, audit, persist }) => {
        const blanket = blanketStatus(state);
        if (confirmComplete && !blanket.allowed) throw new FlowError("scope_unresolved", blanket.unresolved);
        const snapshot = store.exists("restricted", "snapshot.json") ? store.read("restricted", "snapshot.json") : null;
        const lines = Object.values(state.sources).map((entry) => `- ${entry.label}: ${describe(entry)}`);
        store.write("recipient", "receipt.md", [
          `# Erasure receipt${blanket.allowed ? "" : " (INCOMPLETE)"}`, "",
          blanket.allowed ? "Every source below is resolved." : "Scope is unresolved. This is not a confirmation that all data was deleted.", "",
          ...lines, "",
          snapshot ? `An encrypted restricted recovery copy exists until ${snapshot.expiresAt}.`
            : state.plan?.expiresAt ? "The restricted recovery copy has been removed." : "No recovery copy was made.", "",
        ].join("\n"));
        if (confirmComplete) {
          state.completedAt = new Date(now).toISOString();
          audit("case_confirmed_complete");
          persist();
        }
        return summary(state);
      });
    },

    authorizeReplay() {
      return run(({ state, now, audit, persist }) => {
        const snapshot = store.exists("restricted", "snapshot.json") ? store.read("restricted", "snapshot.json") : null;
        const scope = state.plan?.scope ?? [];
        if (state.mode !== "synthetic" || !snapshot || Date.parse(snapshot.expiresAt) <= now || state.mail?.sentAt ||
            (state.delivery && !state.delivery.restoreRequestedAt) ||
            state.replay?.done || !scope.length || !scope.every((id) => state.sources[id].status === "erased_verified")) {
          throw new FlowError("replay_approval_unavailable");
        }
        state.replay = { approval: digest([state.caseId, state.plan.approval, "authorize-replay"]), done: false };
        audit("replay_approval_recorded");
        persist();
        store.write("operator", "replay-authorization.json", { approval: state.replay.approval });
        return summary(state);
      });
    },

    replay({ approval, key }) {
      return run(({ state, adapters, now, audit, persist }) => {
        if (!state.replay || approval !== state.replay.approval) throw new FlowError("replay_not_authorized");
        if (state.replay.done) return summary(state);
        if (!store.exists("restricted", "snapshot.json")) throw new FlowError("snapshot_expired_or_missing");
        const snapshot = store.read("restricted", "snapshot.json");
        if (Date.parse(snapshot.expiresAt) <= now) throw new FlowError("snapshot_expired_or_missing");
        const recovery = unseal(key, snapshot, JSON.stringify([state.caseId, state.plan.approval, state.plan.expiresAt]));
        audit("replay_authorized");
        for (const id of state.plan.scope) {
          const adapter = find(adapters, id);
          if (!recovery[id] || !adapter.canRestore) throw new FlowError("restore_unsupported_for_source");
        }
        for (const id of state.plan.scope) {
          const adapter = find(adapters, id);
          const result = adapter.restore(recovery[id]);
          // Replay restores records only. The do-not-readd entry must still stand.
          if (result.safeguardsPreserved === false) throw new FlowError("do_not_readd_safeguard_lost");
          state.sources[id].status = "replayed";
          state.sources[id].reason = "Restored from the restricted recovery copy; erase again before any completion.";
          audit("replayed", id);
        }
        state.replay.done = true;
        state.completedAt = null;
        persist();
        return summary(state);
      });
    },

    expire() {
      return run(({ state, now, audit, persist }) => {
        const snapshot = store.exists("restricted", "snapshot.json") ? store.read("restricted", "snapshot.json") : null;
        const copyExpiresAt = state.plan?.copyExpiresAt;
        if (copyExpiresAt) {
          if ((snapshot || store.exists("recipient", "data.json")) && removeLiveCaseCopy(root, state.caseId, copyExpiresAt, now)) {
            audit("case_copy_expired");
            persist();
          }
        } else if (snapshot && Date.parse(snapshot.expiresAt) <= now) {
          store.remove("restricted", "snapshot.json");
          if (state.delivery && store.exists("recipient", "data.json")) store.remove("recipient", "data.json");
          audit("snapshot_expired");
          persist();
        }
        return { ...summary(state), restrictedCopy: store.exists("restricted", "snapshot.json") };
      });
    },

    caseState() {
      return openStore(root).read("operator", "case.json");
    },
  };
}

function describe(entry) {
  if (entry.priorExportRequired) return "deletion verified; the original recipient copy is still required.";
  const counts = entry.counts ? ` (${Object.values(entry.counts).reduce((sum, count) => sum + count, 0)} record(s))` : "";
  const retained = entry.retained?.length ? ` Retained: ${entry.retained.map(({ name, note }) => `${name} - ${note}`).join("; ")}` : "";
  switch (entry.status) {
    case "erased_verified": return `deleted and verified absent by an independent read${counts}.${retained}`;
    case "none_found": return "checked; no records for this person.";
    case "decommissioned": return `decommissioned. Recorded evidence ${entry.evidenceRef}.`;
    case "excluded": return `excluded. ${entry.reason}`;
    case "retained_disposition": return `retained. ${entry.reason}`;
    default: return `UNRESOLVED (${entry.status}${entry.reason ? `: ${entry.reason}` : ""}).`;
  }
}

export function blanketStatus(state) {
  const unresolved = Object.entries(state.sources)
    .filter(([, entry]) => !resolved.has(entry.status) || entry.priorExportRequired)
    .map(([source, entry]) => ({ source, status: entry.priorExportRequired ? "export_blocked" : entry.status,
      reason: entry.priorExportRequired ? "prior_export_required" : entry.reason ?? null }));
  return { allowed: unresolved.length === 0 && (state.mode === "live" ? Boolean(state.plan?.approvedAt || state.completedAt) : state.plan?.approval !== undefined), unresolved };
}

/** Identifier-free view of the case, safe to print. */
export function summary(state) {
  const blanket = blanketStatus(state);
  return {
    mode: state.mode, caseId: state.caseId,
    status: blanket.allowed ? "ok" : "partial",
    blanketConfirmation: blanket.allowed ? "allowed" : "refused",
    sources: Object.entries(state.sources).map(([id, entry]) => ({
      id, status: entry.status, ...(entry.reason ? { reason: entry.reason } : {}),
      ...(entry.counts ? { records: Object.values(entry.counts).reduce((sum, count) => sum + count, 0) } : {}),
      ...(entry.verifiedAt ? { verifiedAt: entry.verifiedAt } : {}),
      ...(entry.verificationCounts ? { verificationCounts: entry.verificationCounts } : {}),
      ...(entry.requestId ? { requestId: entry.requestId, requestIdKind: entry.requestIdKind } : {}),
      ...(entry.evidenceRef ? { evidenceRef: entry.evidenceRef } : {}),
      ...(entry.priorExportRequired ? { priorExportRequired: true } : {}),
      ...(entry.retained ? { retained: entry.retained.map(({ name }) => name) } : {}),
    })),
    unresolved: blanket.unresolved,
    completedAt: state.completedAt,
  };
}

export function approvalFor(root, purpose) {
  const store = openStore(root);
  if (purpose === "erase") return store.read("operator", "preview.json").approval;
  if (purpose === "replay") return store.read("operator", "replay-authorization.json").approval;
  throw new FlowError("approval_unavailable");
}

import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "./case-store.mjs";
import { assertSubjectOnly, FlowError, openCase, openFlow } from "./erasure-flow.mjs";

const noteMatches = (task, text) => (task.notesLog ?? []).find((note) => note.text === text);

async function recordNote(api, route, text) {
  // Re-read after an ambiguous acknowledgement and retry optimistic conflicts.
  for (let attempt = 0; attempt < 3; attempt++) {
    const task = await api.get(route);
    const existing = noteMatches(task, text);
    if (existing) return existing.id;
    try {
      await api.post(`${route}/actions/add-note`, { note: text, expectedVersion: task.version });
    } catch (error) {
      if (error.status !== undefined && error.status !== 409 && error.status < 500) throw error;
    }
  }
  const note = noteMatches(await api.get(route), text);
  if (!note) throw new FlowError("task_evidence_write_unverified");
  return note.id;
}

function noteBreak(text, limit) {
  // Pack whole lines first. Split a long line at its last whitespace within budget.
  const window = text.slice(0, limit + 1);
  let lineBreak;
  let wordBreak;
  for (const match of window.matchAll(/\S(\s+)/g)) {
    wordBreak = match.index + 1;
    if (match[1].includes("\n")) lineBreak = wordBreak;
  }
  // A word can exceed a whole note. Keep surrogate pairs together in that case.
  return lineBreak ?? wordBreak ?? (/[\uD800-\uDBFF]/.test(window[limit - 1]) ? limit - 1 : limit);
}

async function recordRun(api, route, text) {
  const limit = 500;
  if (text.length <= limit) return [await recordNote(api, route, text)];

  // Identify each continuation so recordNote can find it again after a retry.
  const reference = createHash("sha256").update(text).digest("hex").slice(0, 12);
  const ids = [];
  let remaining = text;
  while (remaining.length) {
    const prefix = ids.length ? `Erasure note ${reference}, part ${ids.length + 1}\n` : "";
    const budget = limit - prefix.length;
    const end = remaining.length <= budget ? remaining.length : noteBreak(remaining, budget);
    // Leave the separator on the next chunk, where the prefix protects it from API trimming.
    ids.push(await recordNote(api, route, prefix + remaining.slice(0, end)));
    remaining = remaining.slice(end);
  }
  return ids;
}

function formatNote(runId, outcome, blocked, elapsedMs) {
  return [
    `Erasure run ${runId} (${elapsedMs} ms). ${outcome.blanketConfirmation === "allowed" ? "All sources resolved. Confirmation pending." : "Case remains open."}`,
    ...(blocked ? [`Run stopped at ${blocked}.`] : []),
    ...outcome.sources.map((entry) => {
      const proof = entry.evidenceRef ? `. Prior Task evidence ${entry.evidenceRef}` :
        entry.verifiedAt ? `. Verified ${entry.verifiedAt}. Readback found zero matches` : "";
      const failure = entry.requestId ? `. Error ${entry.reason}. ${entry.requestIdKind} ID ${entry.requestId}` : "";
      const exportGap = entry.priorExportRequired ? ". Reviewed prior export unavailable" : "";
      return `${entry.id} ${entry.status}${proof}${failure}${exportGap}.`;
    }),
  ].join("\n");
}

export async function executeErasureRun(root, { api, taskId, verificationRef, email, prior = [], key, approve, prepareOnly = false, flowOptions }) {
  const route = `/api/tasks/${encodeURIComponent(taskId)}`;
  const start = Date.now();
  const runId = randomUUID();
  const task = await api.get(route);
  if (task.id !== taskId) throw new FlowError("erasure_task_binding_mismatch");
  const store = openStore(root);
  if (!existsSync(join(root, "operator", "case.json"))) {
    openCase(root, { mode: "live", email, requestRef: taskId, verificationRef });
  }
  return store.locked(async () => {
    const flow = openFlow(root, { ...flowOptions, alreadyLocked: true });
    const state = flow.caseState();
    if (state.mode !== "live" || state.requestRef !== taskId ||
        (verificationRef !== undefined && state.verificationRef !== verificationRef) ||
        (email !== undefined && email.trim().toLowerCase() !== state.subject.email)) throw new FlowError("erasure_task_binding_mismatch");
    if (state.pendingTaskNote) {
      await recordRun(api, route, state.pendingTaskNote);
      delete state.pendingTaskNote;
      store.write("operator", "case.json", state);
    }
    const evidence = new Map((task.notesLog ?? []).map((note) => [note.id, note]));
    const carried = {};
    const priorIds = new Set();
    for (const { source, status, evidenceRef, records } of prior) {
      if (!evidence.has(evidenceRef) || priorIds.has(source) || !Object.hasOwn(state.sources, source) ||
          !(source === "legacy-cmp" ? status === "decommissioned" : ["none_found", "erased_verified", "retained_disposition"].includes(status))) {
        throw new FlowError("invalid_source_evidence");
      }
      if (records !== undefined) {
        if (!records || typeof records !== "object") throw new FlowError("invalid_source_evidence");
        assertSubjectOnly(records, state.subject.email);
        carried[source] = records;
      }
      priorIds.add(source);
    }
    let blocked;
    try {
      if (!state.completedAt) {
        flow.discover({ resume: true, skip: priorIds });
        const prepared = flow.export({ resume: true, carried, skip: priorIds });
        for (const entry of prior) flow.recordEvidence(entry);
        if (prepareOnly) throw new FlowError("awaiting_export_approval");
        const approval = await approve(prepared);
        flow.erase({ approval, key });
        flow.receipt({ confirmComplete: flow.status().blanketConfirmation === "allowed" });
      }
    } catch (error) {
      blocked = typeof error.code === "string" && /^[a-z][a-z0-9_]{0,95}$/.test(error.code) ? error.code : "run_failed";
    }
    let outcome = flow.status();
    if (blocked) outcome = { ...outcome, status: "partial", blanketConfirmation: "refused", blocked };
    const elapsedMs = Date.now() - start;
    const note = formatNote(runId, outcome, blocked, elapsedMs);
    const latest = flow.caseState();
    latest.pendingTaskNote = note;
    store.write("operator", "case.json", latest);
    try {
      const taskNoteIds = await recordRun(api, route, note);
      delete latest.pendingTaskNote;
      store.write("operator", "case.json", latest);
      return { ...outcome, runId, taskNoteIds, elapsedMs, wallMs: Date.now() - start };
    } catch {
      return { ...outcome, status: "partial", blanketConfirmation: "refused", runId, elapsedMs, wallMs: Date.now() - start, evidenceStatus: "task_evidence_write_unverified" };
    }
  });
}

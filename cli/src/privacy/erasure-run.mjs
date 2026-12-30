import { randomUUID } from "node:crypto";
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

async function recordRun(api, route, text) {
  // The Task API accepts a maximum of 500 characters in one note.
  const [header, ...lines] = text.split("\n");
  const notes = [header];
  for (const line of lines) {
    const last = notes.length - 1;
    if (notes[last].length + 1 + line.length <= 500) notes[last] += `\n${line}`;
    else notes.push(`${header}\n${line}`);
  }
  const ids = [];
  for (const note of notes) ids.push(await recordNote(api, route, note));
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

/**
 * Task evidence of the website's livestream progress: one note on the Card's
 * stream-link Task per observed (state, broadcast) pair. The note carries a
 * marker, so repeated read-backs, concurrent readers and retries never add a
 * second note for the same observation. Only public facts are written: the
 * state, the public watch URL and the time.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getTaskConsistent, listTasksByCardConsistent, TaskVersionConflictError, updateTask } from '../db/tasks';
import { makeTaskHistoryEvent, validateActionNote } from '../routes/taskValidation';
import type { Card, Task } from '../types';
import type { WebsiteLivestream } from './client';

/** The Task created from this SOP is where the stream link, and so its evidence, belongs. */
export const STREAM_LINK_SOP = 'sop.website.add-the-link-of-the-stream-to-the-website';
export const EVIDENCE_STATES = ['prepared', 'live', 'sent', 'manual', 'failed', 'cancelled'] as const;
export const EVIDENCE_AUTHOR = 'livestream-automation';

export const STATE_WORDS: Record<string, string> = {
  prepared: 'prepared', live: 'live', sent: 'live, announcement email sent', manual: 'switched to manual', failed: 'failed', cancelled: 'cancelled',
};

/** The YouTube video id of a watch link (`watch?v=`, `/live/`, `youtu.be/`), or null. */
export function broadcastIdFromWatchUrl(url: string | null): string | null {
  if (!url) return null;
  return /[?&]v=([A-Za-z0-9_-]{6,20})(?:&|$)/.exec(url)?.[1] ?? /(?:youtu\.be\/|\/live\/)([A-Za-z0-9_-]{6,20})(?:[?/#]|$)/.exec(url)?.[1] ?? null;
}

/** One note per (state, broadcast); a failure is noted once per website attempt, so a failed retry is evidence too. */
export const evidenceMarker = (state: string, broadcastId: string | null, attempts = 0) =>
  `[livestream:${state}:${broadcastId || 'none'}${state === 'failed' ? `:${attempts}` : ''}]`;

export function streamLinkTask(tasks: Task[]): Task | undefined {
  return tasks.find((task) => task.instructionDocId === STREAM_LINK_SOP && !task.templateRetiredAt);
}

export type EvidenceResult = 'recorded' | 'exists' | 'no-task' | 'not-evidence';

export async function recordLivestreamEvidence(db: DynamoDBDocumentClient, card: Pick<Card, 'id'>, view: WebsiteLivestream, now = new Date()): Promise<EvidenceResult> {
  if (!(EVIDENCE_STATES as readonly string[]).includes(view.state)) return 'not-evidence';
  const target = streamLinkTask(await listTasksByCardConsistent(db, card.id));
  if (!target) return 'no-task';
  const marker = evidenceMarker(view.state, broadcastIdFromWatchUrl(view.watchUrl), view.attempts);
  const error = view.state === 'failed' && view.lastError ? ` (${view.lastError.code})` : '';
  const note = `Livestream ${STATE_WORDS[view.state]}${error}: ${view.watchUrl || 'no watch URL yet'}. Observed ${now.toISOString()} ${marker}`;
  return appendEvidenceNote(db, target, note, marker, now);
}

/** An operator's Retry is business evidence as well: who asked, when, after which failure. */
export async function recordLivestreamRetry(db: DynamoDBDocumentClient, card: Pick<Card, 'id'>, actorId: string, view: WebsiteLivestream | null, now = new Date()): Promise<EvidenceResult> {
  const target = streamLinkTask(await listTasksByCardConsistent(db, card.id));
  if (!target) return 'no-task';
  const marker = `[livestream:retry:${now.toISOString()}]`;
  const state = view ? ` Website state after retry: ${view.state}.` : '';
  return appendEvidenceNote(db, target, `Livestream retry requested by ${actorId}.${state} ${marker}`, marker, now);
}

async function appendEvidenceNote(db: DynamoDBDocumentClient, target: Task, note: string, marker: string, now: Date): Promise<EvidenceResult> {
  if (validateActionNote(note)) return 'not-evidence';
  let task: Task | null = target;
  for (let attempt = 0; attempt < 3 && task; attempt++) {
    if ((task.notesLog || []).some((entry) => entry.text.includes(marker))) return 'exists';
    const createdAt = now.toISOString();
    try {
      await updateTask(db, task.id, {
        currentTask: task,
        expectedVersion: task.version,
        patch: { notesLog: [...(task.notesLog || []), { id: crypto.randomUUID(), text: note, authorId: EVIDENCE_AUTHOR, createdAt }] },
        historyEvents: [makeTaskHistoryEvent('noted', task, { actorId: EVIDENCE_AUTHOR, note, createdAt })],
        actorId: EVIDENCE_AUTHOR,
        triggerKind: 'task-noted',
      });
      return 'recorded';
    } catch (caught) {
      if (!(caught instanceof TaskVersionConflictError)) throw caught;
      task = await getTaskConsistent(db, task.id);
    }
  }
  return 'exists';
}

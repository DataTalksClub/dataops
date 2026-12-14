/**
 * The signed Statement of Work as proof.
 *
 * The "SoW signed" Task of a sponsored post Card closes only with the signed
 * document attached: an uploaded file or an https link. Closing records that
 * document on the Card's deal (`deal.sowDocument`), so the deal page and
 * `dataops sponsors show deals <id>` show it without opening the Card.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCard } from '../db/cards';
import { listFilesByTask } from '../db/files';
import { getCrmRecord, updateDealAtomic } from '../db/sponsorCrm';
import type { Task } from '../types';
import { SOW_REF } from './socialPostCard';

export interface SowDocument {
  kind: 'file' | 'link';
  /** https URL of a link proof. */
  url?: string;
  /** Uploaded file proof: the Task file id and its name. */
  fileId?: string;
  filename?: string;
  taskId: string;
  recordedBy: string;
  recordedAt: string;
}

const MISSING = 'Cannot mark task as done: attach the signed Statement of Work (an uploaded file or an https link) as proof';

function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === 'https:' ? url.toString() : null;
  } catch {
    return null;
  }
}

/** The Card's deal id when this Task is the SoW Task of a sponsored post Card. */
async function sowDealId(client: DynamoDBDocumentClient, task: Partial<Task>): Promise<string | null> {
  if (task.templateTaskRef !== SOW_REF || !task.cardId) return null;
  return (await getCard(client, task.cardId))?.dealId || null;
}

async function sowProof(client: DynamoDBDocumentClient, task: Partial<Task>, updates: Record<string, unknown>):
  Promise<Pick<SowDocument, 'kind' | 'url' | 'fileId' | 'filename'> | string> {
  const link = updates.link !== undefined ? updates.link : task.link;
  if (typeof link === 'string' && link.trim()) {
    const url = httpsUrl(link);
    return url ? { kind: 'link', url } : 'Cannot mark task as done: the Statement of Work link must be an https URL';
  }
  const files = await listFilesByTask(client, String(task.id));
  const latest = [...files].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  if (latest) return { kind: 'file', fileId: latest.id, filename: latest.filename };
  return MISSING;
}

/** Why the SoW Task cannot be closed yet, or null (also null for every other Task). */
export async function sowDoneError(
  client: DynamoDBDocumentClient, task: Partial<Task>, updates: Record<string, unknown>,
): Promise<string | null> {
  if (!(await sowDealId(client, task))) return null;
  const proof = await sowProof(client, task, updates);
  return typeof proof === 'string' ? proof : null;
}

/** Record the closing proof on the deal. Call after `sowDoneError` passed and before the Task is written. */
export async function recordSowOnDeal(
  client: DynamoDBDocumentClient, task: Partial<Task>, updates: Record<string, unknown>, actorId: string,
): Promise<void> {
  const dealId = await sowDealId(client, task);
  if (!dealId) return;
  const proof = await sowProof(client, task, updates);
  if (typeof proof === 'string') throw Object.assign(new Error(proof), { statusCode: 400 });
  const deal = await getCrmRecord(client, 'deal', dealId);
  if (!deal) return;
  const sowDocument: SowDocument = {
    ...proof, taskId: String(task.id), recordedBy: actorId || 'unknown', recordedAt: new Date().toISOString(),
  };
  await updateDealAtomic(client, deal, { sowDocument }, actorId || 'system');
}

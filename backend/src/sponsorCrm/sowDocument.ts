/**
 * The signed Statement of Work as proof.
 *
 * The "SoW signed" Task of a sponsored post Card, and the deal-bound SoW Task
 * the CRM creates when a deal is agreed, close only with the signed document
 * attached: an uploaded file or an https link. Closing records that document
 * on the deal (`deal.sowDocument`), so the deal page and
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
  /** Signed through DataOps esign: the deal attachment holding the signed PDF and the signing request. */
  attachmentId?: string;
  contractId?: string;
  taskId?: string;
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

/** The deal a SoW Task is about: the Card's deal, or the deal a deal-bound SoW Task has as its subject. */
async function sowDealId(client: DynamoDBDocumentClient, task: Partial<Task>): Promise<string | null> {
  if (task.templateTaskRef !== SOW_REF) return null;
  if (!task.cardId) return task.subject?.type === 'sponsor-deal' ? task.subject.id : null;
  return (await getCard(client, task.cardId))?.dealId || null;
}

async function sowProof(client: DynamoDBDocumentClient, task: Partial<Task>, updates: Record<string, unknown>):
  Promise<Pick<SowDocument, 'kind' | 'url' | 'fileId' | 'filename'> | 'on-deal' | string> {
  const link = updates.link !== undefined ? updates.link : task.link;
  if (typeof link === 'string' && link.trim()) {
    const url = httpsUrl(link);
    return url ? { kind: 'link', url } : 'Cannot mark task as done: the Statement of Work link must be an https URL';
  }
  const files = await listFilesByTask(client, String(task.id));
  const latest = [...files].sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))[0];
  if (latest) return { kind: 'file', fileId: latest.id, filename: latest.filename };
  // A SoW signed through DataOps esign is already stored on the deal. The deal's own SoW Task is
  // satisfied by any signed SoW recorded on the deal, whichever Task recorded it.
  const dealId = await sowDealId(client, task);
  const deal = dealId ? await getCrmRecord(client, 'deal', dealId) : null;
  const recorded = deal?.sowDocument as SowDocument | undefined;
  if (recorded?.attachmentId || (recorded && !task.cardId)) return 'on-deal';
  return MISSING;
}

/**
 * The SoW Task's own proof check. `applies` is false for every other Task.
 * For the SoW Task this check replaces the Template's generic proof
 * requirement, which could only ask for a link or a file, not either.
 */
export async function sowDoneCheck(
  client: DynamoDBDocumentClient, task: Partial<Task>, updates: Record<string, unknown>,
): Promise<{ applies: boolean; error: string | null }> {
  if (!(await sowDealId(client, task))) return { applies: false, error: null };
  const proof = await sowProof(client, task, updates);
  return { applies: true, error: typeof proof === 'string' && proof !== 'on-deal' ? proof : null };
}

/** Record the closing proof on the deal. Call after `sowDoneError` passed and before the Task is written. */
export async function recordSowOnDeal(
  client: DynamoDBDocumentClient, task: Partial<Task>, updates: Record<string, unknown>, actorId: string,
): Promise<void> {
  const dealId = await sowDealId(client, task);
  if (!dealId) return;
  const proof = await sowProof(client, task, updates);
  if (proof === 'on-deal') return;
  if (typeof proof === 'string') throw Object.assign(new Error(proof), { statusCode: 400 });
  const deal = await getCrmRecord(client, 'deal', dealId);
  if (!deal) return;
  const sowDocument: SowDocument = {
    ...proof, taskId: String(task.id), recordedBy: actorId || 'unknown', recordedAt: new Date().toISOString(),
  };
  await updateDealAtomic(client, deal, { sowDocument }, actorId || 'system');
}

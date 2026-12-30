/** Full repository gates run on an immutable, private candidate before activation.
 * The ordinary save fails visibly while validation is pending; retrying the same
 * save consumes the receipt. Only the verified main-branch publisher can write
 * receipts or bypass validation (its own publication already passed the gates).
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import { readRuntimeSecret } from '../secrets/reader';
import { emptySectionIssues } from './authoredContent';
import { KnowledgeError, type KnowledgeStore, type Mutation, type Publication } from './knowledgeStore';

const publisher = new AsyncLocalStorage<boolean>();
export const withValidatedKnowledgePublisher = <T>(action: () => Promise<T>): Promise<T> => publisher.run(true, action);
const hash = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');
const prefix = (id: string) => {
  if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid knowledge validation id');
  return `jobs/knowledge-validation/${id}`;
};
export interface Candidate {
  id: string; baseRevision: string; actor: string;
  entries: Publication['entries'];
  mutations: { path: string; base64?: string }[];
}
export interface ValidationReceipt { status: 'passed' | 'failed'; runUrl: string; }
export class KnowledgeValidationError extends Error {
  constructor(readonly id: string, readonly status: 'pending' | 'failed' | 'unavailable', readonly runUrl: string) {
    super(status === 'unavailable' ? `Could not start full knowledge validation. The active document is unchanged and your draft is preserved. Retry later; validation service: ${runUrl}.` : status === 'pending'
      ? `Knowledge edit is pending the full authored-content gates and has not been saved. Validation: ${runUrl}. Retry the same save after validation finishes.`
      : `Knowledge edit rejected: the full authored-content gates failed. The active document is unchanged. Fix the findings at ${runUrl} and save again.`);
  }
}
async function optionalJson<T>(store: KnowledgeStore, key: string): Promise<T | undefined> {
  try { return (await store.json<T>(key)).value; }
  catch (error) { if (['NoSuchKey', 'NotFound'].includes((error as Error).name)) return undefined; throw error; }
}
export async function validationCandidate(store: KnowledgeStore, id: string): Promise<Candidate> {
  return (await store.json<Candidate>(`${prefix(id)}/request.json`)).value;
}
/** Operators can inspect their own staged edits without the validator credential. */
export async function inspectValidation(store: KnowledgeStore, id: string, actor: string, path: string | null) {
  const key = prefix(id);
  const candidate = await optionalJson<Candidate>(store, `${key}/request.json`);
  if (!actor || !candidate || candidate.actor !== actor) return undefined;
  const mutation = path === null ? undefined : candidate.mutations.find(item => item.path === path);
  if (path !== null && !mutation) return undefined;

  const [receipt, dispatch, active] = await Promise.all([
    optionalJson<ValidationReceipt>(store, `${key}/result.json`),
    optionalJson<{ dispatched: boolean }>(store, `${key}/dispatch.json`),
    store.pin(),
  ]);
  const matchesActive = (item: Candidate['mutations'][number]) =>
    active.entries[item.path]?.sha === (item.base64 === undefined ? undefined : hash(Buffer.from(item.base64, 'base64')));
  return {
    id,
    status: receipt?.status ?? (dispatch?.dispatched ? 'pending' : 'unavailable'),
    runUrl: receipt?.runUrl ?? validationRunUrl(id),
    baseRevision: candidate.baseRevision,
    activeRevision: active.revision,
    mutations: candidate.mutations.map(item => ({
      path: item.path,
      matchesActive: matchesActive(item),
    })),
    ...(mutation?.base64 !== undefined ? { base64: mutation.base64 } : {}),
  };
}

function validationRunUrl(id: string): string {
  return `https://github.com/DataTalksClub/dataops-knowledge/actions?query=${encodeURIComponent(id)}`;
}

/** Called only by the verified GitHub OIDC publisher, never from docs dispatch. */
export async function recordValidation(store: KnowledgeStore, id: string, receipt: ValidationReceipt): Promise<void> {
  await validationCandidate(store, id);
  const repository = process.env.KNOWLEDGE_PUBLISHER_REPOSITORY || 'DataTalksClub/dataops-knowledge';
  if (!['passed', 'failed'].includes(receipt.status) || !receipt.runUrl.startsWith(`https://github.com/${repository}/actions/runs/`) || !/\/runs\/[0-9]+$/.test(receipt.runUrl)) {
    throw new Error('Invalid validation receipt');
  }
  await store.client.send(new PutObjectCommand({ Bucket: store.bucket, Key: `${prefix(id)}/result.json`, Body: JSON.stringify(receipt), ContentType: 'application/json' }));
  if (receipt.status === 'failed') await store.releaseValidationHold(id);
}
export async function dispatchValidation(id: string, readSecret = readRuntimeSecret, fetcher: typeof fetch = fetch): Promise<void> {
  const token = await readSecret('dataops-v1.knowledge.github-token');
  const response = await fetcher('https://api.github.com/repos/DataTalksClub/dataops-knowledge/dispatches', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'content-type': 'application/json' },
    body: JSON.stringify({ event_type: 'knowledge_candidate', client_payload: { candidate: id } }), signal: AbortSignal.timeout(10_000),
  });
  // Never echo provider bodies: they can contain request data or credentials.
  if (!response.ok) throw new Error(`Knowledge validation workflow dispatch failed (HTTP ${response.status}); the active knowledge is unchanged`);
}
export async function requireKnowledgeValidation(
  store: KnowledgeStore, previous: Publication, mutations: Mutation[], actor: string,
  dispatch: (id: string) => Promise<void> = dispatchValidation,
): Promise<void> {
  if (publisher.getStore()) {
    await store.holdForValidation();
    return;
  }
  // Resolve operations in their actual publication order, then canonicalize
  // the final writes. A rename can copy a source edited earlier in the batch.
  const effective = new Map<string, string | undefined>();
  const read = async (path: string): Promise<Buffer> => {
    if (effective.has(path)) {
      const base64 = effective.get(path);
      if (base64 === undefined) throw new Error('Knowledge rename source was deleted earlier in the batch');
      return Buffer.from(base64, 'base64');
    }
    return store.blobBytes(previous.entries[path]?.sha || '');
  };
  for (const mutation of mutations) {
    let bytes: string | Uint8Array | undefined = mutation.bytes;
    if (bytes === undefined && mutation.sourcePath) bytes = await read(mutation.sourcePath);
    if (bytes === undefined && mutation.restoreRevision) bytes = await store.versionBytes(mutation.path, mutation.restoreRevision);
    effective.set(mutation.path, bytes === undefined ? undefined : Buffer.from(bytes).toString('base64'));
    if (mutation.sourcePath) effective.set(mutation.sourcePath, undefined);
  }
  const resolved = [...effective].sort(([a], [b]) => a.localeCompare(b))
    .map(([path, base64]) => ({ path, ...(base64 !== undefined ? { base64 } : {}) }));
  // A draft missing required governance sections can never pass the
  // content-debt gate. Reject it synchronously with the exact findings
  // instead of dispatching a candidate that burns a validation run and pages
  // on-call for an expected rejection.
  for (const [path, base64] of effective) {
    if (base64 === undefined || !path.endsWith('.md')) continue;
    const sections = emptySectionIssues(path, Buffer.from(base64, 'base64').toString('utf8'));
    if (sections.length) throw new KnowledgeError(`${path}: Authored-content validation failed: ${sections.join('; ')}. Add the required sections and save again.`);
  }
  const payload = { baseRevision: previous.revision, actor, entries: previous.entries, mutations: resolved };
  const id = hash(JSON.stringify(payload));
  const receipt = await optionalJson<ValidationReceipt>(store, `${prefix(id)}/result.json`);
  if (receipt?.status === 'failed') throw new KnowledgeValidationError(id, 'failed', receipt.runUrl);
  const queued = receipt ? undefined : await optionalJson<{ dispatched: boolean }>(store, `${prefix(id)}/dispatch.json`);
  // A new document must keep its validated base available until the save retry.
  // Reserve the same conditional pointer every publisher must advance, so
  // an already-validated concurrent edit cannot invalidate the candidate.
  const source = mutations[0];
  const createsDocument = source?.absent === true && !source.sourcePath && source.path.endsWith('.md');
  await store.holdForValidation(id, createsDocument && !receipt && !queued?.dispatched);
  if (receipt?.status === 'passed') return;
  const runUrl = validationRunUrl(id);
  if (!queued?.dispatched) {
    await store.client.send(new PutObjectCommand({ Bucket: store.bucket, Key: `${prefix(id)}/request.json`, Body: JSON.stringify({ id, ...payload }), ContentType: 'application/json' }));
    try { await dispatch(id); }
    catch (error) {
      console.error('Knowledge validation dispatch failed', error instanceof Error ? error.message : 'Unknown provider failure');
      await store.releaseValidationHold(id);
      throw new KnowledgeValidationError(id, 'unavailable', runUrl);
    }
    await store.client.send(new PutObjectCommand({ Bucket: store.bucket, Key: `${prefix(id)}/dispatch.json`, Body: JSON.stringify({ dispatched: true }), ContentType: 'application/json' }));
  }
  throw new KnowledgeValidationError(id, 'pending', runUrl);
}

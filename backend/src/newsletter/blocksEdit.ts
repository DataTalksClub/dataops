/**
 * Create and edit a newsletter issue draft in DataOps.
 *
 * Every change is one optimistic write of the draft plus one revision per
 * affected block. A change to the content (blocks, subject, preview text)
 * always withdraws the owner's approval and test receipt, recorded as its own
 * revision, so an approval only ever covers the exact revision that was
 * reviewed.
 *
 * A draft is created empty, built here, and never imported or pulled from
 * anywhere. The one Relay call an edit can make: editing a draft whose email
 * Relay holds scheduled first cancels that campaign and verifies the cancel
 * with Relay (./relayTransport.ts `unscheduleForEdit`); only then is the edit
 * written, and the draft is back to an unapproved, unscheduled draft. If the
 * cancel cannot be confirmed, the edit fails and nothing changes.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { NewsletterIssueKind } from '../db/newsletterIssues';
import {
  BLOCK_TYPES,
  blockHash,
  newBlockId,
  newWebViewToken,
  validateBlockData,
  type IssueBlock,
  type IssueBlockSet,
} from './blocks';
import { BlocksError } from './blocksErrors';
import {
  assertDeletable,
  assertEditable,
  assertSponsorAddable,
  byPosition,
  insertionIndex,
  moveWithin,
  renumber,
  type SponsorDocUrls,
} from './blocksLayout';
import {
  appendBlockRevisions,
  BlockSetVersionConflict,
  getBlockSet,
  putBlockSet,
  requireBlockSet,
  type BlockRevision,
} from './blocksStore';
import { LOCKED_DELIVERY } from './draftApproval';
import { recordUnscheduled, unscheduleForEdit } from './relayTransport';
import { ensureWeeklySubject, SUBJECT_SUFFIX } from './sponsorBlocks';

export { BlocksError } from './blocksErrors';

export interface BlockActor {
  id: string;
  name: string | null;
}

export type NewRevision = Omit<BlockRevision, 'issueId' | 'revision'>;

export const MAX_SUBJECT_LENGTH = 255;
export const MAX_PREVIEW_TEXT_LENGTH = 255;

/**
 * Write a content change of `set`: bumps the version, withdraws any approval
 * and test receipt (and records that), and keeps every other stored attribute.
 * A scheduled draft is unscheduled in Relay first (verified), in the same
 * action; if that fails nothing is written.
 */
export async function commitContent(
  client: DynamoDBDocumentClient,
  set: IssueBlockSet,
  changes: Partial<IssueBlockSet>,
  revisions: NewRevision[],
  actor: BlockActor,
  now: string,
): Promise<IssueBlockSet> {
  const event = (origin: NewRevision['origin'], detail: string): NewRevision => ({
    blockId: '', blockType: 'draft', origin, createdAt: now, actorUserId: actor.id, actorName: actor.name, detail, before: null, after: null,
  });
  let delivery = set.delivery;
  const unscheduled: NewRevision[] = [];
  if (delivery && LOCKED_DELIVERY.has(delivery.state)) {
    const cancelled = await unscheduleForEdit(client, set);
    delivery = cancelled.delivery;
    unscheduled.push(event('cancel', cancelled.detail));
  }
  const next: IssueBlockSet = {
    ...set,
    ...changes,
    webViewToken: set.webViewToken || newWebViewToken(),
    approval: null,
    testReceipt: null,
    delivery,
    version: set.version + 1,
    updatedAt: now,
  };
  try {
    await putBlockSet(client, next, set.version);
  } catch (error) {
    if (!unscheduled.length || !(error instanceof BlockSetVersionConflict)) throw error;
    await recordUnscheduled(client, set.issueId, delivery as NonNullable<typeof delivery>);
    await appendBlockRevisions(client, set.issueId, unscheduled);
    throw new BlocksError(
      'The schedule was cancelled in Relay, but the draft changed at the same moment, so your edit was not saved. Reload and make it again.',
      409,
      'draft_version_conflict',
    );
  }
  const withdrawn: NewRevision[] = set.approval
    ? [event(
      'approval-withdrawn',
      `approval of version ${set.approval.draftVersion} (by ${set.approval.approvedByName || set.approval.approvedBy})${set.testReceipt ? ' and its test receipt' : ''} withdrawn: the draft changed`,
    )]
    : [];
  await appendBlockRevisions(client, set.issueId, [...unscheduled, ...revisions, ...withdrawn]);
  return next;
}

/** "#305 · November 30, 2026", the intro's issue label, like the sent issues. */
export function defaultIssueLabel(issue: { issueNumber?: number; publicationDate: string }): string {
  const date = new Date(`${issue.publicationDate}T12:00:00Z`);
  const when = Number.isNaN(date.getTime())
    ? issue.publicationDate
    : date.toLocaleDateString('en-US', { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  return issue.issueNumber ? `#${issue.issueNumber} · ${when}` : when;
}

/**
 * Start an empty draft for `issue`: one intro block with the issue label and
 * nothing else. A stand-alone issue is one sponsor's email: its draft starts
 * with no block, and the sponsor doc fills it.
 */
export async function createDraft(
  client: DynamoDBDocumentClient,
  issue: { id: string; issueNumber?: number; publicationDate: string; kind?: string },
  actor: BlockActor,
): Promise<IssueBlockSet> {
  if (await getBlockSet(client, issue.id)) {
    throw new BlocksError(`Issue ${issue.id} already has a draft.`, 409, 'draft_exists');
  }
  const now = new Date().toISOString();
  const intro: IssueBlock | null = issue.kind === 'standalone' ? null : {
    id: newBlockId(),
    position: 0,
    type: 'intro',
    data: { issue_label: defaultIssueLabel(issue) },
    version: 1,
    updatedAt: now,
    updatedBy: actor.id,
    updatedByName: actor.name,
  };
  const set: IssueBlockSet = {
    issueId: issue.id,
    subject: '',
    previewText: '',
    blocks: intro ? [intro] : [],
    webViewToken: newWebViewToken(),
    approval: null,
    delivery: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };
  await putBlockSet(client, set, 0);
  const created = { createdAt: now, actorUserId: actor.id, actorName: actor.name, detail: 'draft created in DataOps', before: null };
  await appendBlockRevisions(client, issue.id, [intro
    ? { ...created, blockId: intro.id, blockType: 'intro', origin: 'create', after: intro.data }
    : { ...created, blockId: '', blockType: 'draft', origin: 'create', after: null }]);
  return set;
}

function cleanLine(value: unknown, field: string, max: number): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new BlocksError(`${field} must be text.`, 400, 'details_invalid');
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length > max) throw new BlocksError(`${field} is ${text.length} characters; the limit is ${max}.`, 400, 'details_invalid');
  return text;
}

/** Edit the subject and inbox preview text. `expectedVersion` is the draft version the editor loaded. */
export async function updateDetails(
  client: DynamoDBDocumentClient,
  issueId: string,
  input: { subject?: unknown; previewText?: unknown; expectedVersion: unknown },
  actor: BlockActor,
  kind?: NewsletterIssueKind,
): Promise<{ set: IssueBlockSet; changed: boolean }> {
  const set = await requireBlockSet(client, issueId);
  if (input.expectedVersion !== set.version) {
    throw new BlocksError(
      `The draft is at version ${set.version}, not ${String(input.expectedVersion)}: it changed since you opened it. Reload, then edit again.`,
      409,
      'draft_version_conflict',
      { currentVersion: set.version },
    );
  }
  let subject = input.subject === undefined ? set.subject : cleanLine(input.subject, 'Subject', MAX_SUBJECT_LENGTH);
  // A weekly subject always ends with the suffix, exactly once: a save without
  // it appends it, so a later draft edit can never drop it again.
  if (kind === 'weekly' && input.subject !== undefined) subject = ensureWeeklySubject(subject, kind);
  if (subject.length > MAX_SUBJECT_LENGTH) {
    throw new BlocksError(
      `Subject is ${subject.length} characters with the required "${SUBJECT_SUFFIX.trim()}" ending; the limit is ${MAX_SUBJECT_LENGTH}. Shorten it.`,
      400,
      'details_invalid',
    );
  }
  const previewText = input.previewText === undefined ? set.previewText : cleanLine(input.previewText, 'Preview text', MAX_PREVIEW_TEXT_LENGTH);
  if (subject === set.subject && previewText === set.previewText) return { set, changed: false };
  const now = new Date().toISOString();
  const next = await commitContent(client, set, { subject, previewText }, [{
    blockId: '',
    blockType: 'details',
    origin: 'details',
    createdAt: now,
    actorUserId: actor.id,
    actorName: actor.name,
    before: { subject: set.subject, previewText: set.previewText },
    after: { subject, previewText },
  }], actor, now);
  return { set: next, changed: true };
}

/**
 * Save one block's content. Saving an incomplete block is allowed (the draft
 * is built step by step); unknown fields, bad URLs and over-long values are
 * refused, and approval requires every block to be complete.
 */
export async function editBlock(
  client: DynamoDBDocumentClient,
  issueId: string,
  blockId: string,
  input: { data: unknown; expectedVersion: unknown },
  actor: BlockActor,
  urls: SponsorDocUrls = {},
): Promise<{ set: IssueBlockSet; block: IssueBlock; changed: boolean }> {
  const set = await requireBlockSet(client, issueId);
  const block = set.blocks.find((item) => item.id === blockId);
  if (!block) throw new BlocksError(`Issue ${issueId} has no block ${blockId}.`, 404, 'block_not_found');
  assertEditable(block, urls);
  if (input.expectedVersion !== block.version) {
    throw new BlocksError(
      `Block ${blockId} is at version ${block.version}, not ${String(input.expectedVersion)}: it changed since you opened it. Reload, then edit again.`,
      409,
      'block_version_conflict',
      { currentVersion: block.version },
    );
  }
  const data = validateBlockData(block.type, input.data, { draft: true });
  if (blockHash(block.type, data) === blockHash(block.type, block.data)) return { set, block, changed: false };
  const now = new Date().toISOString();
  const updated: IssueBlock = { ...block, data, version: block.version + 1, updatedAt: now, updatedBy: actor.id, updatedByName: actor.name };
  const next = await commitContent(client, set, { blocks: set.blocks.map((item) => (item.id === blockId ? updated : item)) }, [{
    blockId,
    blockType: block.type,
    origin: 'edit',
    createdAt: now,
    actorUserId: actor.id,
    actorName: actor.name,
    before: block.data,
    after: data,
  }], actor, now);
  return { set: next, block: updated, changed: true };
}

function find(set: IssueBlockSet, blockId: string): IssueBlock {
  const block = set.blocks.find((item) => item.id === blockId);
  if (!block) throw new BlocksError(`Issue ${set.issueId} has no block ${blockId}.`, 404, 'block_not_found');
  return block;
}

export async function addBlock(
  client: DynamoDBDocumentClient,
  issueId: string,
  input: { type: unknown; data?: unknown; position?: unknown },
  urls: SponsorDocUrls,
  actor: BlockActor,
): Promise<{ set: IssueBlockSet; block: IssueBlock }> {
  const type = String(input.type || '');
  const spec = BLOCK_TYPES[type];
  if (!spec) throw new BlocksError(`Unknown block type "${type}". Types: ${Object.keys(BLOCK_TYPES).join(', ')}.`, 400, 'block_type_unknown');
  const set = await requireBlockSet(client, issueId);
  const ordered = byPosition(set.blocks);
  assertSponsorAddable(type, ordered, urls);
  const index = insertionIndex(ordered, input.position, urls, type);
  const given = input.data && typeof input.data === 'object' && !Array.isArray(input.data) ? (input.data as Record<string, unknown>) : {};
  const data = validateBlockData(type, { ...spec.defaults, ...given }, { draft: true });
  const now = new Date().toISOString();
  const block: IssueBlock = { id: newBlockId(), position: index, type, data, version: 1, updatedAt: now, updatedBy: actor.id, updatedByName: actor.name };
  ordered.splice(index, 0, block);
  const next = await commitContent(client, set, { blocks: renumber(ordered) }, [{
    blockId: block.id,
    blockType: type,
    origin: 'add',
    createdAt: now,
    actorUserId: actor.id,
    actorName: actor.name,
    detail: `added at position ${index}`,
    before: null,
    after: data,
  }], actor, now);
  return { set: next, block: next.blocks.find((item) => item.id === block.id) as IssueBlock };
}

export async function moveBlock(
  client: DynamoDBDocumentClient,
  issueId: string,
  blockId: string,
  input: { to?: unknown; direction?: unknown },
  urls: SponsorDocUrls,
  actor: BlockActor,
): Promise<{ set: IssueBlockSet; block: IssueBlock }> {
  const set = await requireBlockSet(client, issueId);
  const block = find(set, blockId);
  const ordered = byPosition(set.blocks);
  const from = ordered.findIndex((item) => item.id === block.id);
  let to: number;
  if (input.direction === 'up' || input.direction === 'down') to = from + (input.direction === 'up' ? -1 : 1);
  else if (typeof input.to === 'number') to = input.to;
  else throw new BlocksError('Give a direction ("up" or "down") or a target position "to".', 400, 'move_target_missing');
  const moved = renumber(moveWithin(ordered, block.id, to, urls));
  if (to === from) return { set, block };
  const now = new Date().toISOString();
  const next = await commitContent(client, set, { blocks: moved }, [{
    blockId: block.id,
    blockType: block.type,
    origin: 'move',
    createdAt: now,
    actorUserId: actor.id,
    actorName: actor.name,
    detail: `moved from position ${from} to ${to}`,
    before: block.data,
    after: block.data,
  }], actor, now);
  return { set: next, block: next.blocks.find((item) => item.id === block.id) as IssueBlock };
}

export async function deleteBlock(
  client: DynamoDBDocumentClient,
  issueId: string,
  blockId: string,
  urls: SponsorDocUrls,
  actor: BlockActor,
): Promise<{ set: IssueBlockSet; block: IssueBlock }> {
  const set = await requireBlockSet(client, issueId);
  const block = find(set, blockId);
  assertDeletable(block, urls);
  const now = new Date().toISOString();
  const next = await commitContent(client, set, { blocks: renumber(byPosition(set.blocks).filter((item) => item.id !== block.id)) }, [{
    blockId: block.id,
    blockType: block.type,
    origin: 'delete',
    createdAt: now,
    actorUserId: actor.id,
    actorName: actor.name,
    detail: 'deleted',
    before: block.data,
    after: null,
  }], actor, now);
  return { set: next, block };
}

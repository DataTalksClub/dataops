/**
 * One-off: the feedback log entries the units stored before the log already
 * imply (comments, change requests, rejection and approval notes, withdrawn
 * requests, and owner edits, rewrites and restores in the copy history).
 * Ids are deterministic, so a second run writes nothing new. Delete this
 * file and its route once the backfill has run in production.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getUser } from '../db/users';
import { isOwnerEmail } from '../identity/operatingIdentities';
import { approvedAs, feedbackEntry, type FeedbackCopy, type PromoFeedback } from './feedback';
import { unitVersions, type PromoUnit } from './model';
import { campaignName } from './plan';

export async function backfillFeedback(client: DynamoDBDocumentClient, units: PromoUnit[]): Promise<PromoFeedback[]> {
  const campaigns = new Map<string, string>();
  const owners = new Map<string, boolean>();
  const isOwner = async (id: string) => {
    if (!owners.has(id)) owners.set(id, isOwnerEmail(String((await getUser(client, id))?.email || '')));
    return owners.get(id)!;
  };
  const entries: PromoFeedback[] = [];
  for (const unit of units) {
    if (!campaigns.has(unit.occasionKey)) campaigns.set(unit.occasionKey, await campaignName(client, unit.occasionKey));
    const campaign = campaigns.get(unit.occasionKey)!;
    const versions = unitVersions(unit);
    const copyOf = (n: number): FeedbackCopy => ({ n, title: unit.title, body: versions.find((item) => item.n === n)!.body });
    const copyAt = (at: string) => copyOf([...versions].reverse().find((item) => item.at <= at)?.n ?? versions[0].n);
    const base = (id: string, at: string, by: string) => ({ id: `backfill-${unit.id}-${id}`, at, by, campaign, source: 'backfill' as const });

    for (const comment of unit.comments || []) {
      const kind = comment.kind === 'change-request' ? 'change-request' : comment.kind === 'rejection' ? 'rejection' : 'comment';
      entries.push(feedbackEntry(unit, {
        ...base(comment.id, comment.at, comment.by),
        kind,
        note: comment.body,
        commentId: comment.id,
        copy: copyAt(comment.at),
        statusAfter: kind === 'change-request' ? 'changes-requested' : kind === 'rejection' ? 'rejected' : null,
      }));
    }
    const rejection = unit.rejection;
    const rejectionOnThread = (unit.comments || []).some((item) => item.kind === 'rejection' && item.at === rejection?.at);
    if (rejection && rejection.note !== 'Imported as rejected' && !rejectionOnThread) {
      entries.push(feedbackEntry(unit, {
        ...base('rejection', rejection.at, rejection.by || 'system'),
        kind: 'rejection', note: rejection.note, copy: copyAt(rejection.at), statusAfter: 'rejected',
      }));
    }
    const approval = unit.approval;
    if (approval?.mode === 'manual') {
      const upTo = versions.filter((item) => item.at <= approval.at);
      entries.push(feedbackEntry(unit, {
        ...base('approval', approval.at, approval.by || 'system'),
        kind: 'approval',
        note: approval.note,
        copy: copyAt(approval.at),
        approvedAs: approvedAs({ ...unit, versions: upTo.length ? upTo : versions.slice(0, 1) }, approval.by || 'system'),
        statusAfter: 'approved',
      }));
    }
    const request = unit.changeRequest;
    if (request?.withdrawnAt) {
      entries.push(feedbackEntry(unit, {
        ...base('reopen', request.withdrawnAt, request.withdrawnBy || 'system'),
        kind: 'reopen', copy: copyAt(request.withdrawnAt), statusBefore: 'changes-requested', statusAfter: 'draft',
      }));
    }
    for (const version of versions.slice(1)) {
      if (version.kind === 'draft' || (version.kind === 'edit' && !(await isOwner(version.by)))) continue;
      entries.push(feedbackEntry(unit, {
        ...base(`v${version.n}`, version.at, version.by),
        kind: version.kind,
        copy: copyOf(version.n),
        before: copyOf(version.n - 1),
        ...(version.kind === 'rewrite' ? { note: version.note } : {}),
        ...(version.kind === 'restore' ? { restoredFrom: version.from } : {}),
      }));
    }
  }
  return entries.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

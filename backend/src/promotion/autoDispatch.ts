/**
 * Safe DataOps automatic dispatch for promo units with `scheduleMode === 'dataops-auto'`.
 *
 * Only `email` (`DATAOPS_AUTO_CHANNELS`) is supported, delegating delivery to
 * the existing `emailQueue` outbox with a deterministic idempotency key
 * (`promo-unit:<unit.id>`) so a promo email can never be duplicated or replayed.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getTextTemplatesRecord } from '../db/textTemplates';
import {
  emailContentHash,
  validateEmailContent,
  type EmailContent,
  type EmailQueueItem,
} from '../emailQueue/model';
import { htmlFromText } from '../emailQueue/rendering';
import {
  emailQueueItemId,
  getEmailQueueItem,
  putEmailQueueItem,
} from '../emailQueue/repository';
import { isBlockedRecipient, OPERATIONS_SENDER } from '../identity/operatingIdentities';
import { civilToUtc } from '../relativeDates';
import {
  DATAOPS_AUTO_CHANNELS,
  MAX_AUTO_APPROVAL_SLOP_SCORE,
  PromotionError,
  approvalMarkOf,
  copyTextHash,
  effectiveScheduleMode,
  hasMaintainedProvenance,
  standingBlocker,
  strip,
  withApprovalFields,
  withScheduleMode,
  type PromoAutoDispatch,
  type MaintainedProvenanceCatalog,
  type PromoUnit,
} from './model';
import { loadPromotion, putUnit } from './store';

export interface AutoDispatchResult {
  queued: string[];
  sent: string[];
  failed: string[];
  skipped: string[];
}

export const MAX_AUTO_DISPATCH_RECIPIENTS = 20;
/** Hard ceiling for automatic template dispatch regardless of caller-supplied threshold. */
export const MAX_AUTO_DISPATCH_SLOP_SCORE = MAX_AUTO_APPROVAL_SLOP_SCORE;
const NON_HUMAN_APPROVERS = new Set(['system', 'import', 'typefully', 'system:typefully-sync', 'system:promotion-auto-dispatch']);

export type { MaintainedProvenanceCatalog };

/** The maintained templates, copy-bank entries and human-reviewed units automatic approval is checked against. */
export async function loadProvenanceCatalog(
  client: DynamoDBDocumentClient,
  records?: Pick<Awaited<ReturnType<typeof loadPromotion>>, 'playbooks' | 'units'>,
): Promise<MaintainedProvenanceCatalog> {
  const [loaded, textTemplates] = await Promise.all([records ?? loadPromotion(client), getTextTemplatesRecord(client)]);
  return {
    playbooks: loaded.playbooks,
    textTemplates: new Map(textTemplates.templates.map((t) => [t.id, t.body] as const)),
    reviewedUnits: new Map(
      loaded.units
        .filter((u) => approvalMarkOf(u) === 'human' && (u.status === 'approved' || u.status === 'scheduled' || u.status === 'published'))
        .map((u) => [u.id, copyTextHash(u)] as const),
    ),
  };
}

export interface AutoDispatchEligibility {
  ok: true;
  outboxBasis: 'governed' | 'custom';
  approvalBasis: 'governed' | 'alexey';
  reviewedBy: string;
  reviewedAt: string;
  note: string;
}

/**
 * Whether the approval on record holds under the current rules. Automatic
 * dispatch and the scheduling queue read the same verdict: a status of
 * `approved` on its own proves nothing.
 */
export function validateAutoDispatchEligibility(
  unit: PromoUnit,
  now: string,
  catalog?: MaintainedProvenanceCatalog,
): AutoDispatchEligibility | { ok: false; reason: string } {
  if (!unit.approval) {
    return { ok: false, reason: 'Missing approval evidence; require explicit review' };
  }
  if (unit.approval.mode === 'imported') {
    return { ok: false, reason: 'Imported approval does not authorize scheduling; require explicit review' };
  }

  const mark = approvalMarkOf(unit);
  if (unit.approval.mode === 'manual' && mark === 'human') {
    const reviewer = String(unit.approval.by || '').trim();
    if (!reviewer || NON_HUMAN_APPROVERS.has(reviewer.toLowerCase())) {
      return { ok: false, reason: 'Manual approval requires an explicit human reviewer' };
    }
    return {
      ok: true,
      outboxBasis: 'custom',
      approvalBasis: 'alexey',
      reviewedBy: reviewer,
      reviewedAt: unit.approval.at || now,
      note: `Queued from manually approved promo unit ${unit.id} (reviewed by ${reviewer})`,
    };
  }

  if (unit.approval.mode === 'auto' || mark === 'automatic') {
    // 1. Genuine reviewed template/copy-bank provenance validated against maintained records.
    const validOrigin = unit.origin?.type === 'template' || unit.origin?.type === 'copy-bank';
    const provenanceRef = String(unit.origin?.ref || '').trim();
    if (!validOrigin || !provenanceRef || provenanceRef === 'typefully-import' || !hasMaintainedProvenance(unit, catalog)) {
      return {
        ok: false,
        reason: 'Automatic approval requires provenance matching a maintained template or copy-bank record',
      };
    }

    // 2. Fresh exact-copy Standing/style verdict required, with score strictly below 0.50
    //    even if the score writer supplied a more permissive threshold.
    const standing = standingBlocker(unit);
    if (standing) {
      return { ok: false, reason: standing };
    }
    const currentHash = copyTextHash(unit);

    const reviewer = String(unit.approval.by || 'system:template').trim();
    return {
      ok: true,
      outboxBasis: 'governed',
      approvalBasis: 'governed',
      reviewedBy: reviewer,
      reviewedAt: unit.approval.at || now,
      note: `Queued from governed template promo unit ${unit.id} (ref ${provenanceRef}, standing hash ${currentHash.slice(0, 12)})`,
    };
  }

  return { ok: false, reason: 'Unrecognized approval state; require explicit review' };
}

/** Copy to publish: the text, or the video of a short whose captions are still empty. */
const hasCopy = (unit: PromoUnit) => Boolean(unit.body?.trim() || unit.media);

/**
 * Why an approved, unblocked unit is kept out of the scheduling queue, or
 * null when the queue lists it: it has no copy, or its approval does not hold
 * under the current rules (see validateAutoDispatchEligibility). An approval
 * written before these rules existed, such as an imported status, an unmarked
 * manual approval or an automatic mark with no Standing result for the exact
 * copy, is not recognized, so the unit waits for a review or a score instead
 * of being scheduled on inference. An explicit human approval needs no
 * Standing result. Read only: the unit keeps its status and its approval.
 */
export function queueHold(unit: PromoUnit, now: string, catalog?: MaintainedProvenanceCatalog): string | null {
  if (!hasCopy(unit)) return 'No copy to schedule';
  const eligibility = validateAutoDispatchEligibility(unit, now, catalog);
  return eligibility.ok ? null : eligibility.reason;
}

function parseEmailRecipients(target: string): Array<{ email: string }> {
  return target
    .split(/[;,\s]+/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((email) => ({ email }));
}

function bumpAutoUnit(unit: PromoUnit, now: string): PromoUnit {
  return withScheduleMode(
    withApprovalFields(
      strip({
        ...unit,
        version: unit.version + 1,
        updatedAt: now,
        updatedBy: 'system:promotion-auto-dispatch',
      }),
    ),
  );
}

export async function reconcileAutoDispatch(
  client: DynamoDBDocumentClient,
  options: { now?: string; unitIds?: string[] } = {},
): Promise<AutoDispatchResult> {
  const now = options.now || new Date().toISOString();
  const filterIds = options.unitIds ? new Set(options.unitIds) : null;
  const records = await loadPromotion(client);
  const provenanceCatalog = await loadProvenanceCatalog(client, records);

  const queued: string[] = [];
  const sent: string[] = [];
  const failed: string[] = [];
  const skipped: string[] = [];

  for (const unit of records.units) {
    if (filterIds && !filterIds.has(unit.id)) continue;
    if (effectiveScheduleMode(unit) !== 'dataops-auto') continue;

    // Hard safety guard: never auto-dispatch any channel outside DATAOPS_AUTO_CHANNELS.
    if (!(DATAOPS_AUTO_CHANNELS as readonly string[]).includes(unit.channel)) {
      skipped.push(unit.id);
      continue;
    }

    // 1. Enqueue approved, unblocked, ready email units into the durable email outbox.
    if (
      unit.status === 'approved' &&
      !unit.blockedBy &&
      unit.body?.trim() &&
      unit.target?.trim() &&
      unit.plannedDate &&
      unit.plannedTime &&
      unit.autoDispatch?.status !== 'queued' &&
      unit.autoDispatch?.status !== 'sent'
    ) {
      const eligibility = validateAutoDispatchEligibility(unit, now, provenanceCatalog);
      if (!eligibility.ok) {
        const nextDispatch: PromoAutoDispatch = strip({
          executor: 'email-outbox' as const,
          status: 'failed' as const,
          lastError: eligibility.reason,
          updatedAt: now,
        });
        if (unit.autoDispatch?.status !== 'failed' || unit.autoDispatch?.lastError !== eligibility.reason) {
          try {
            await putUnit(client, bumpAutoUnit({ ...unit, autoDispatch: nextDispatch }, now));
          } catch (err) {
            if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
          }
        }
        failed.push(unit.id);
        continue;
      }

      const recipients = parseEmailRecipients(unit.target);
      if (recipients.length === 0 || recipients.length > MAX_AUTO_DISPATCH_RECIPIENTS) {
        const audienceError = recipients.length === 0
          ? 'Authorized audience target must include at least one valid email address'
          : `Authorized audience target exceeds automatic dispatch limit (${MAX_AUTO_DISPATCH_RECIPIENTS} recipients)`;
        const nextDispatch: PromoAutoDispatch = strip({
          executor: 'email-outbox' as const,
          status: 'failed' as const,
          lastError: audienceError,
          updatedAt: now,
        });
        if (unit.autoDispatch?.status !== 'failed' || unit.autoDispatch?.lastError !== audienceError) {
          try {
            await putUnit(client, bumpAutoUnit({ ...unit, autoDispatch: nextDispatch }, now));
          } catch (err) {
            if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
          }
        }
        failed.push(unit.id);
        continue;
      }

      const validated = validateEmailContent(
        {
          from: OPERATIONS_SENDER,
          recipients,
          subject: unit.title,
          text: unit.body,
        },
        { senderIdentity: OPERATIONS_SENDER, blocked: isBlockedRecipient },
      );

      if (typeof validated === 'string') {
        const nextDispatch: PromoAutoDispatch = strip({
          executor: 'email-outbox' as const,
          status: 'failed' as const,
          lastError: validated,
          updatedAt: now,
        });
        if (unit.autoDispatch?.status !== 'failed' || unit.autoDispatch?.lastError !== validated) {
          try {
            await putUnit(client, bumpAutoUnit({ ...unit, autoDispatch: nextDispatch }, now));
          } catch (err) {
            if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
          }
        }
        failed.push(unit.id);
        continue;
      }

      const sendAfter = civilToUtc(unit.plannedDate, unit.plannedTime, 'Europe/Berlin');
      const idempotencyKey = `promo-unit:${unit.id}`;
      const queueId = emailQueueItemId(idempotencyKey);

      let item = await getEmailQueueItem(client, queueId);
      if (!item) {
        const content: EmailContent = {
          from: validated.from,
          recipients: validated.recipients,
          cc: validated.cc,
          bcc: validated.bcc,
          ...(validated.replyTo ? { replyTo: validated.replyTo } : {}),
          subject: validated.subject,
          text: validated.text,
          html: validated.html ?? htmlFromText(validated.text),
          ...(validated.threadId ? { threadId: validated.threadId } : {}),
          attachments: validated.attachments,
        };
        const candidate: EmailQueueItem = {
          id: queueId,
          revision: 1,
          version: 1,
          status: 'scheduled',
          basis: eligibility.outboxBasis,
          kind: 'outreach',
          channel: 'email',
          content,
          contentHash: emailContentHash(content),
          idempotencyKey,
          source: 'promotion-auto-dispatch',
          tags: ['promotion'],
          links: [],
          ...(unit.taskId ? { taskId: unit.taskId } : {}),
          createdBy: unit.updatedBy || 'system:promotion-auto-dispatch',
          createdAt: now,
          updatedAt: now,
          approval: {
            basis: eligibility.approvalBasis,
            reviewedBy: eligibility.reviewedBy,
            reviewedAt: eligibility.reviewedAt,
            revision: 1,
          },
          approvedAt: eligibility.reviewedAt,
          sendAfter,
          attempts: 0,
          history: [
            {
              at: now,
              action: 'created',
              by: 'system:promotion-auto-dispatch',
              revision: 1,
              note: eligibility.note,
            },
          ],
        };
        try {
          await putEmailQueueItem(client, candidate);
          item = candidate;
        } catch (err) {
          const name = (err as Error)?.name || '';
          if (name === 'TransactionCanceledException' || name === 'ConditionalCheckFailedException') {
            item = await getEmailQueueItem(client, queueId);
          } else {
            throw err;
          }
        }
      }

      if (!item) {
        skipped.push(unit.id);
        continue;
      }

      const nextDispatch: PromoAutoDispatch = strip({
        executor: 'email-outbox' as const,
        queueId: item.id,
        idempotencyKey,
        scheduledAt: sendAfter,
        status: 'queued' as const,
        updatedAt: now,
      });

      try {
        await putUnit(client, bumpAutoUnit({ ...unit, status: 'scheduled', autoDispatch: nextDispatch }, now));
        queued.push(unit.id);
      } catch (err) {
        if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
      }
      continue;
    }

    // 2. Reconcile queued/scheduled email outbox items back to the promo unit.
    if (unit.autoDispatch?.queueId && unit.status === 'scheduled') {
      const item = await getEmailQueueItem(client, unit.autoDispatch.queueId);
      if (!item) {
        skipped.push(unit.id);
        continue;
      }
      if (item.status === 'sent' || item.status === 'replied') {
        const nextDispatch: PromoAutoDispatch = strip({
          ...unit.autoDispatch,
          status: 'sent' as const,
          dispatchedAt: item.receipt?.sentAt || item.updatedAt || now,
          messageId: item.receipt?.messageId,
          lastError: undefined,
          updatedAt: now,
        });
        try {
          await putUnit(client, bumpAutoUnit({ ...unit, status: 'published', autoDispatch: nextDispatch }, now));
          sent.push(unit.id);
        } catch (err) {
          if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
        }
        continue;
      }
      if (item.status === 'failed' || item.status === 'blocked' || item.status === 'rejected' || item.status === 'bounced') {
        const lastError = item.failure?.message || item.failure?.reason || `Email outbox ${item.status}`;
        if (unit.autoDispatch.status !== 'failed' || unit.autoDispatch.lastError !== lastError) {
          const nextDispatch: PromoAutoDispatch = strip({
            ...unit.autoDispatch,
            status: 'failed' as const,
            lastError,
            updatedAt: now,
          });
          try {
            await putUnit(client, bumpAutoUnit({ ...unit, autoDispatch: nextDispatch }, now));
          } catch (err) {
            if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
          }
        }
        failed.push(unit.id);
        continue;
      }
      skipped.push(unit.id);
      continue;
    }

    skipped.push(unit.id);
  }

  return { queued, sent, failed, skipped };
}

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
  PromotionError,
  approvalMarkOf,
  copyTextHash,
  effectiveScheduleMode,
  playbookRef,
  strip,
  withApprovalFields,
  withScheduleMode,
  type PromoAutoDispatch,
  type PromoPlaybook,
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
export const MAX_AUTO_DISPATCH_SLOP_SCORE = 0.5;
const NON_HUMAN_APPROVERS = new Set(['system', 'import', 'typefully', 'system:typefully-sync', 'system:promotion-auto-dispatch']);

export interface MaintainedProvenanceCatalog {
  playbooks: PromoPlaybook[];
  textTemplateIds: Set<string>;
  reviewedUnitIds: Set<string>;
}

function hasMaintainedProvenance(unit: PromoUnit, catalog?: MaintainedProvenanceCatalog): boolean {
  const provenanceRef = String(unit.origin?.ref || '').trim();
  if (!provenanceRef || provenanceRef === 'typefully-import' || !catalog) return false;

  const matchesTextTemplate = (ref: string): boolean => {
    if (catalog.textTemplateIds.has(ref)) return true;
    if (ref.startsWith('text-template:')) {
      return catalog.textTemplateIds.has(ref.slice('text-template:'.length));
    }
    return false;
  };

  if (unit.origin.type === 'template') {
    const matchesPlaybook = catalog.playbooks.some((pb) =>
      pb.steps.some((step) => step.channel === unit.channel && playbookRef(pb.id, step.key) === provenanceRef),
    );
    return matchesPlaybook || matchesTextTemplate(provenanceRef);
  }

  if (unit.origin.type === 'copy-bank') {
    const matchesPlaybookCopy = catalog.playbooks.some((pb) =>
      pb.steps.some((step) => step.channel === unit.channel && step.copyRef === provenanceRef),
    );
    const unitRefId = provenanceRef.startsWith('unit:') ? provenanceRef.slice('unit:'.length) : provenanceRef;
    const matchesReviewedUnit = unitRefId !== unit.id && catalog.reviewedUnitIds.has(unitRefId);
    return matchesPlaybookCopy || matchesTextTemplate(provenanceRef) || matchesReviewedUnit;
  }

  return false;
}

export interface AutoDispatchEligibility {
  ok: true;
  outboxBasis: 'governed' | 'custom';
  approvalBasis: 'governed' | 'alexey';
  reviewedBy: string;
  reviewedAt: string;
  note: string;
}

export function validateAutoDispatchEligibility(
  unit: PromoUnit,
  now: string,
  catalog?: MaintainedProvenanceCatalog,
): AutoDispatchEligibility | { ok: false; reason: string } {
  if (!unit.approval) {
    return { ok: false, reason: 'Missing approval evidence; cannot auto-dispatch' };
  }
  if (unit.approval.mode === 'imported') {
    return { ok: false, reason: 'Imported approval does not authorize automatic dispatch; require explicit review' };
  }

  const mark = approvalMarkOf(unit);
  if (unit.approval.mode === 'manual' && mark === 'human') {
    const reviewer = String(unit.approval.by || '').trim();
    if (!reviewer || NON_HUMAN_APPROVERS.has(reviewer.toLowerCase())) {
      return { ok: false, reason: 'Manual approval requires an explicit human reviewer before automatic dispatch' };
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
        reason: 'Automatic template dispatch requires provenance matching a maintained eligible template or copy-bank record',
      };
    }

    // 2. Fresh exact-copy Standing/style verdict required, with score strictly below 0.50
    //    even if the score writer supplied a more permissive threshold.
    const slop = unit.slopScore;
    if (!slop) {
      return {
        ok: false,
        reason: 'Automatic template dispatch requires a passing Standing slop-detect check on the exact copy',
      };
    }
    if (
      !slop.pass ||
      typeof slop.score !== 'number' ||
      !Number.isFinite(slop.score) ||
      slop.score >= MAX_AUTO_DISPATCH_SLOP_SCORE ||
      (slop.hardTells && Object.keys(slop.hardTells).length > 0)
    ) {
      return {
        ok: false,
        reason: `Standing slop-detect check did not pass (score must be strictly below ${MAX_AUTO_DISPATCH_SLOP_SCORE.toFixed(2)}); automatic dispatch withheld`,
      };
    }
    const currentHash = copyTextHash(unit);
    if (slop.stale || slop.textHash !== currentHash) {
      return {
        ok: false,
        reason: 'Standing slop-detect check is stale for the current copy; re-score exact copy before automatic dispatch',
      };
    }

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

  return { ok: false, reason: 'Unrecognized approval state; cannot auto-dispatch' };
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
  const [records, textTemplates] = await Promise.all([
    loadPromotion(client),
    getTextTemplatesRecord(client),
  ]);
  const provenanceCatalog: MaintainedProvenanceCatalog = {
    playbooks: records.playbooks,
    textTemplateIds: new Set(textTemplates.templates.map((t) => t.id)),
    reviewedUnitIds: new Set(
      records.units
        .filter((u) => approvalMarkOf(u) === 'human' && (u.status === 'approved' || u.status === 'scheduled' || u.status === 'published'))
        .map((u) => u.id),
    ),
  };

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

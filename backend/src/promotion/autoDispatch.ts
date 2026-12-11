/**
 * Safe DataOps automatic dispatch for promo units with `scheduleMode === 'dataops-auto'`.
 *
 * Only `email` (`DATAOPS_AUTO_CHANNELS`) is supported, delegating delivery to
 * the existing `emailQueue` outbox with a deterministic idempotency key
 * (`promo-unit:<unit.id>`) so a promo email can never be duplicated or replayed.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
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
  effectiveScheduleMode,
  strip,
  withApprovalFields,
  withScheduleMode,
  type PromoAutoDispatch,
  type PromoUnit,
} from './model';
import { loadPromotion, putUnit } from './store';

export interface AutoDispatchResult {
  queued: string[];
  sent: string[];
  failed: string[];
  skipped: string[];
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
      const recipients = parseEmailRecipients(unit.target);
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
        const approvedBy = unit.approval?.by || unit.updatedBy || 'owner';
        const approvedAt = unit.approval?.at || now;
        const candidate: EmailQueueItem = {
          id: queueId,
          revision: 1,
          version: 1,
          status: 'scheduled',
          basis: 'custom',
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
            basis: 'alexey',
            reviewedBy: approvedBy,
            reviewedAt: approvedAt,
            revision: 1,
          },
          approvedAt,
          sendAfter,
          attempts: 0,
          history: [
            {
              at: now,
              action: 'created',
              by: 'system:promotion-auto-dispatch',
              revision: 1,
              note: `Queued from promo unit ${unit.id}`,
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

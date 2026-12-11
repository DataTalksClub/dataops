/**
 * Bounded incremental automatic two-way Typefully sync.
 *
 * Runs inside a DynamoDB lease (`withTypefullySyncLease`) so scheduled ticks
 * and manual syncs never race. Reconciles linked units (edits, reschedules,
 * publish receipts, missing drafts, conflicts) and imports native-only
 * scheduled Typefully posts into `standalone:typefully-unassigned` with
 * deterministic IDs (`tf-<setId>-<draftId>`) so nothing is ever duplicated or
 * invisible.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { civilToUtc } from '../relativeDates';
import {
  PromotionError,
  UNASSIGNED_TYPEFULLY_OCCASION,
  berlinToday,
  effectiveScheduleMode,
  strip,
  typefullyCopy,
  withApprovalFields,
  withScheduleMode,
  type Actor,
  type PromoTypefully,
  type PromoUnit,
} from './model';
import { composeCopy, platformHashes } from './platformCopy';
import { orderPlatforms, type TypefullyPlatform } from './platforms';
import {
  ensureUnassignedTypefullyOccasion,
  getTypefullySyncStates,
  loadPromotion,
  putTypefullySyncState,
  putUnit,
  putUnitIfAbsent,
  withTypefullySyncLease,
  type TypefullySyncState,
} from './store';
import {
  TYPEFULLY_SOCIAL_SETS,
  draftPosts,
  extractDraftUrl,
  extractPublishedUrls,
  managedTypefully,
  normalizeRemoteStatus,
  openTypefully,
  typefullySet,
  utcToBerlinDateTime,
  type TypefullyDraftRecord,
} from './typefully';
import { mergeDraft } from './typefullyReconcile';

export interface TypefullyReconcileOptions {
  connect?: typeof openTypefully;
  socialSetIds?: string[];
  now?: string;
  actor?: Actor;
  force?: boolean;
  maxPages?: number;
}

export interface TypefullyReconcileResult {
  skippedByLease: boolean;
  sets: TypefullySyncState[];
  imported: string[];
  updated: string[];
  published: string[];
  conflicts: string[];
  missing: string[];
  errors: Array<{ socialSetId: string; error: string }>;
}

const DEFAULT_ACTOR: Actor = { id: 'system:typefully-sync' };
const DETAIL_CONCURRENCY = 6;

function safeCivilToUtc(date: string | undefined, time: string | undefined): string | null {
  if (!date || !time) return null;
  try {
    return civilToUtc(date, time, 'Europe/Berlin');
  } catch {
    return null;
  }
}

function sameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a && !b) return true;
  if (!a || !b) return false;
  const pa = Date.parse(a);
  const pb = Date.parse(b);
  if (Number.isNaN(pa) || Number.isNaN(pb)) return a === b;
  return pa === pb;
}

function sameRecord(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  const ka = Object.keys(a || {}).sort();
  const kb = Object.keys(b || {}).sort();
  if (ka.length !== kb.length) return false;
  return ka.every((k, i) => k === kb[i] && (a || {})[k] === (b || {})[k]);
}

function firstLineTitle(body: string, fallback: string): string {
  const line = body.split('\n').map((l) => l.trim()).find(Boolean) || fallback;
  return line.slice(0, 300);
}

async function runBounded<T>(items: T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (!items.length) return;
  let index = 0;
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (index < items.length) {
        const current = index++;
        await fn(items[current]);
      }
    }),
  );
}

function backoffMinutes(failures: number): number {
  return Math.min(60, 2 ** Math.min(failures, 6));
}

function maxTimestamp(a: string | undefined, b: string | null | undefined): string | undefined {
  if (!b) return a;
  if (!a) return b;
  return b > a ? b : a;
}

function bumpUnit(unit: PromoUnit, actor: Actor, now: string): PromoUnit {
  return withScheduleMode(
    withApprovalFields(
      strip({
        ...unit,
        version: unit.version + 1,
        updatedAt: now,
        updatedBy: actor.id || DEFAULT_ACTOR.id,
      }),
    ),
  );
}

function unitNeedsDetail(unit: PromoUnit, record: TypefullyDraftRecord): boolean {
  if (record.platforms) return false;
  if (record.status === 'published' && unit.status === 'published' && unit.typefully?.remoteStatus === 'published') {
    return false;
  }
  return true;
}

function reconcileLinkedUnit(
  unit: PromoUnit,
  record: TypefullyDraftRecord,
  actor: Actor,
  now: string,
): { next: PromoUnit; changed: boolean; kind: 'published' | 'conflict' | 'updated' | 'noop' } {
  const remoteStatus = normalizeRemoteStatus(record.status);
  const remoteUpdatedAt = record.updated_at || unit.typefully?.remoteUpdatedAt;
  const url = extractDraftUrl(record) || unit.typefully?.url;
  const publishedUrls = extractPublishedUrls(record) || unit.typefully?.publishedUrls;

  // 1. Published receipt: terminal, never re-pushed or duplicated.
  if (remoteStatus === 'published') {
    const publishedAt = record.published_at || unit.typefully?.publishedAt || now;
    const nextTypefully: PromoTypefully = strip({
      ...(unit.typefully || { syncedAt: now }),
      syncedAt: now,
      remoteStatus: 'published' as const,
      remoteUpdatedAt,
      publishedAt,
      url,
      publishedUrls,
      syncState: 'in_sync' as const,
      conflictDetail: undefined,
      conflictPlatforms: undefined,
      conflictSchedule: undefined,
    });
    const nextExternalUrl = unit.externalUrl || url;
    const alreadySynced =
      unit.status === 'published' &&
      unit.typefully?.remoteStatus === 'published' &&
      unit.typefully?.syncState === 'in_sync' &&
      unit.typefully?.publishedAt === publishedAt &&
      unit.typefully?.url === url &&
      sameRecord(unit.typefully?.publishedUrls as Record<string, string> | undefined, publishedUrls as Record<string, string> | undefined) &&
      unit.externalUrl === nextExternalUrl;
    if (alreadySynced) return { next: unit, changed: false, kind: 'noop' };
    const next = bumpUnit(
      {
        ...unit,
        status: 'published',
        ...(nextExternalUrl ? { externalUrl: nextExternalUrl } : {}),
        typefully: nextTypefully,
      },
      actor,
      now,
    );
    return { next, changed: true, kind: 'published' };
  }

  // 2. Provider error state: surface visibly without mutating copy/status.
  if (remoteStatus === 'error') {
    if (unit.typefully?.remoteStatus === 'error' && unit.typefully?.syncState === 'error') {
      return { next: unit, changed: false, kind: 'noop' };
    }
    const nextTypefully: PromoTypefully = strip({
      ...(unit.typefully || { syncedAt: now }),
      syncedAt: now,
      remoteStatus: 'error' as const,
      remoteUpdatedAt,
      url,
      syncState: 'error' as const,
    });
    return { next: bumpUnit({ ...unit, typefully: nextTypefully }, actor, now), changed: true, kind: 'updated' };
  }

  // 3. Copy & schedule 3-way reconciliation for draft / scheduled / planned / publishing.
  const posts = record.platforms ? draftPosts(record) : null;
  const hasBaseline = Boolean(unit.typefully?.copyHashes && Object.keys(unit.typefully.copyHashes).length);
  let copyMerge: ReturnType<typeof mergeDraft> | null = null;
  let copyConflictPlatforms: TypefullyPlatform[] = [];
  let copyErrorDetail: string | undefined;

  if (posts && Object.keys(posts).length > 0) {
    if (hasBaseline) {
      try {
        copyMerge = mergeDraft(unit, unit, record, false);
        copyConflictPlatforms = copyMerge.conflicts;
      } catch (error) {
        if (error instanceof PromotionError) copyErrorDetail = error.message;
        else throw error;
      }
    } else {
      // Legacy linked unit without copyHashes: establish baseline if copy matches, else flag conflict.
      const remoteBody = composeCopy(posts);
      const localBody = (unit.body || '').trim();
      if (!localBody || localBody === remoteBody.trim()) {
        copyMerge = {
          platforms: orderPlatforms(Object.keys(posts)),
          body: localBody ? unit.body : remoteBody,
          posts,
          fromTypefully: localBody ? [] : orderPlatforms(Object.keys(posts)),
          removed: [],
          conflicts: [],
          unchanged: orderPlatforms(Object.keys(posts)),
          copyHashes: platformHashes(posts),
        };
      } else {
        copyConflictPlatforms = orderPlatforms([...(unit.platforms || []), ...Object.keys(posts)]);
        copyErrorDetail = 'Copy baseline missing and DataOps copy differs from Typefully; resolve conflict explicitly';
      }
    }
  }

  const baseScheduledAt = unit.typefully?.scheduledAt || null;
  const localScheduledAt = safeCivilToUtc(unit.plannedDate, unit.plannedTime);
  const remoteScheduledAt = record.scheduled_date || null;

  const localScheduleChanged =
    baseScheduledAt !== null &&
    ((localScheduledAt !== null && !sameInstant(localScheduledAt, baseScheduledAt)) ||
      (unit.status === 'scheduled' && !localScheduledAt));
  const remoteScheduleChanged = !sameInstant(remoteScheduledAt, baseScheduledAt);
  const scheduleConflict =
    remoteScheduleChanged &&
    localScheduleChanged &&
    !sameInstant(localScheduledAt, remoteScheduledAt);
  const blockedOrRejectedConflict =
    Boolean(remoteScheduledAt) &&
    remoteStatus === 'scheduled' &&
    (Boolean(unit.blockedBy) || unit.status === 'rejected');

  // If a unit is already in conflict (e.g. from linking differing copy/platforms), keep it in conflict until
  // an owner resolves it explicitly (or the draft publishes).
  const unresolvedExistingConflict =
    unit.typefully?.syncState === 'conflict' &&
    (Boolean(copyMerge?.fromTypefully.length) ||
      Boolean(posts && (unit.body || '').trim() !== composeCopy(posts).trim()) ||
      Boolean(posts && (unit.platforms || []).join(',') !== orderPlatforms(Object.keys(posts)).join(',')) ||
      !sameInstant(localScheduledAt, remoteScheduledAt));

  if (copyConflictPlatforms.length > 0 || copyErrorDetail || scheduleConflict || blockedOrRejectedConflict || unresolvedExistingConflict) {
    const details: string[] = [];
    if (copyConflictPlatforms.length > 0) {
      details.push(`Copy changed on both sides (${copyConflictPlatforms.join(', ')})`);
    } else if (copyErrorDetail) {
      details.push(copyErrorDetail);
    }
    if (scheduleConflict) {
      details.push(`Schedule changed on both sides (local ${localScheduledAt || 'unscheduled'} vs Typefully ${remoteScheduledAt || 'unscheduled'})`);
    }
    if (blockedOrRejectedConflict) {
      details.push(`Unit is ${unit.status === 'rejected' ? 'rejected' : `blocked (${unit.blockedBy})`} in DataOps while scheduled in Typefully`);
    }
    if (!details.length && unresolvedExistingConflict) {
      details.push(unit.typefully?.conflictDetail || 'Unresolved conflict between DataOps and Typefully');
    }
    const conflictDetail = details.join('; ');
    const conflictSchedule = scheduleConflict || blockedOrRejectedConflict
      ? { local: localScheduledAt, remote: remoteScheduledAt }
      : undefined;

    const alreadyRecorded =
      unit.typefully?.syncState === 'conflict' &&
      unit.typefully?.conflictDetail === conflictDetail &&
      unit.typefully?.remoteStatus === remoteStatus &&
      unit.typefully?.remoteUpdatedAt === remoteUpdatedAt;
    if (alreadyRecorded) return { next: unit, changed: false, kind: 'conflict' };

    const nextTypefully: PromoTypefully = strip({
      ...(unit.typefully || { syncedAt: now }),
      syncedAt: now,
      remoteStatus,
      remoteUpdatedAt,
      url,
      syncState: 'conflict' as const,
      conflictDetail,
      ...(copyConflictPlatforms.length ? { conflictPlatforms: copyConflictPlatforms } : {}),
      ...(conflictSchedule ? { conflictSchedule } : {}),
    });
    return { next: bumpUnit({ ...unit, typefully: nextTypefully }, actor, now), changed: true, kind: 'conflict' };
  }

  // No conflict: apply Typefully-only copy and/or schedule changes idempotently.
  let working: PromoUnit = { ...unit };
  let meaningfulChange = false;

  if (copyMerge && copyMerge.fromTypefully.length > 0) {
    const beforeBody = working.body || '';
    const beforePlatforms = (working.platforms || []).join(',');
    working = typefullyCopy(working, copyMerge, now);
    if ((working.body || '') !== beforeBody || (working.platforms || []).join(',') !== beforePlatforms) {
      meaningfulChange = true;
    }
  }

  let nextScheduledAt = unit.typefully?.scheduledAt;
  if (remoteStatus === 'scheduled' && remoteScheduledAt) {
    const berlin = utcToBerlinDateTime(remoteScheduledAt);
    if (berlin) {
      if (working.plannedDate !== berlin.plannedDate || working.plannedTime !== berlin.plannedTime) {
        working.plannedDate = berlin.plannedDate;
        working.plannedTime = berlin.plannedTime;
        meaningfulChange = true;
      }
    }
    if (!sameInstant(nextScheduledAt, remoteScheduledAt)) {
      nextScheduledAt = remoteScheduledAt;
      meaningfulChange = true;
    }
    if (working.status !== 'scheduled') {
      working.status = 'scheduled';
      meaningfulChange = true;
    }
  } else if (remoteStatus === 'draft' && !remoteScheduledAt) {
    if (nextScheduledAt !== undefined) {
      nextScheduledAt = undefined;
      meaningfulChange = true;
    }
    if (working.status === 'scheduled') {
      working.status = working.approval ? 'approved' : 'draft';
      meaningfulChange = true;
    }
  }

  const nextCopyHashes = copyMerge ? copyMerge.copyHashes : unit.typefully?.copyHashes;
  const nextTypefully: PromoTypefully = strip({
    ...(unit.typefully || { syncedAt: now }),
    syncedAt: now,
    copyHashes: nextCopyHashes,
    scheduledAt: nextScheduledAt,
    remoteStatus,
    remoteUpdatedAt,
    url,
    syncState: 'in_sync' as const,
    conflictDetail: undefined,
    conflictPlatforms: undefined,
    conflictSchedule: undefined,
  });

  if (
    !meaningfulChange &&
    unit.typefully?.syncState === 'in_sync' &&
    unit.typefully?.remoteStatus === remoteStatus &&
    unit.typefully?.remoteUpdatedAt === remoteUpdatedAt &&
    unit.typefully?.url === url &&
    sameRecord(unit.typefully?.copyHashes, nextCopyHashes)
  ) {
    return { next: unit, changed: false, kind: 'noop' };
  }

  return {
    next: bumpUnit({ ...working, typefully: nextTypefully }, actor, now),
    changed: true,
    kind: 'updated',
  };
}

/**
 * Run bounded incremental two-way reconciliation across the requested Typefully social sets.
 */
export async function runTypefullyReconcile(
  client: DynamoDBDocumentClient,
  options: TypefullyReconcileOptions = {},
): Promise<TypefullyReconcileResult> {
  const now = options.now || new Date().toISOString();
  const actor = options.actor || DEFAULT_ACTOR;
  const socialSetIds = options.socialSetIds?.length ? options.socialSetIds : [...TYPEFULLY_SOCIAL_SETS];
  const connect = options.connect || openTypefully;
  const maxPages = options.maxPages ?? 5;

  const existingStates = await getTypefullySyncStates(client);
  const stateBySet = new Map(existingStates.map((s) => [s.socialSetId, s]));

  try {
    return await withTypefullySyncLease(client, async () => {
      const records = await loadPromotion(client);
      const ignored = new Set(records.ignoredDrafts.map((item) => `${item.socialSetId}:${item.draftId}`));
      const linkedDraftIds = new Set(
        records.units.map((u) => u.typefully?.draftId).filter((id): id is string => Boolean(id)),
      );

      const imported: string[] = [];
      const updated: string[] = [];
      const published: string[] = [];
      const conflicts: string[] = [];
      const missing: string[] = [];
      const errors: Array<{ socialSetId: string; error: string }> = [];
      const outStates: TypefullySyncState[] = [];

      let remote: Awaited<ReturnType<typeof openTypefully>> | null = null;
      let unassignedEnsured = false;

      for (const setId of socialSetIds) {
        const prevState: TypefullySyncState = stateBySet.get(setId) || {
          socialSetId: setId,
          consecutiveFailures: 0,
        };

        if (!options.force && prevState.nextRetryAt && Date.parse(prevState.nextRetryAt) > Date.parse(now)) {
          outStates.push(prevState);
          continue;
        }

        try {
          if (!remote) remote = await connect();

          const [scheduledList, publishedList] = await Promise.all([
            remote.listDrafts(setId, {
              status: 'scheduled',
              orderBy: '-updated_at',
              limit: 50,
              maxPages,
            }),
            remote.listDrafts(setId, {
              status: 'published',
              orderBy: '-updated_at',
              limit: 50,
              maxPages: Math.min(maxPages, 2),
              stopBeforeUpdatedAt: prevState.cursorUpdatedAt,
            }),
          ]);

          const seen = new Map<string, TypefullyDraftRecord>();
          for (const item of [...scheduledList, ...publishedList]) {
            seen.set(String(item.id), item);
          }

          const linkedUnits = records.units.filter((unit) => {
            if (!unit.typefully?.draftId) return false;
            const unitSet = unit.typefully.socialSetId || typefullySet(unit.channel);
            if (unitSet !== setId) return false;
            return managedTypefully(unit) || effectiveScheduleMode(unit) === 'typefully';
          });

          const missingIds = new Set<string>();
          const unseenLinked = linkedUnits.filter(
            (unit) => unit.status !== 'published' && !seen.has(unit.typefully!.draftId!),
          );

          await runBounded(unseenLinked, DETAIL_CONCURRENCY, async (unit) => {
            const draftId = unit.typefully!.draftId!;
            const fetched = await remote!.getDraft(setId, draftId);
            if (fetched) seen.set(String(fetched.id), fetched);
            else missingIds.add(draftId);
          });

          // Fetch full detail (with `platforms`) for linked units and unlinked scheduled drafts lacking platforms.
          const needDetailIds: string[] = [];
          const linkedByDraftId = new Map(linkedUnits.map((u) => [u.typefully!.draftId!, u]));
          for (const [draftId, record] of seen.entries()) {
            const linked = linkedByDraftId.get(draftId);
            if (linked) {
              if (unitNeedsDetail(linked, record)) needDetailIds.push(draftId);
            } else if (record.status === 'scheduled' && !linkedDraftIds.has(draftId) && !ignored.has(`${setId}:${draftId}`)) {
              if (!record.platforms) needDetailIds.push(draftId);
            }
          }

          await runBounded(needDetailIds, DETAIL_CONCURRENCY, async (draftId) => {
            const full = await remote!.getDraft(setId, draftId);
            if (full) seen.set(draftId, full);
          });

          let setChecked = 0;
          let setUpdated = 0;
          let setImported = 0;
          let setPublished = 0;
          let setConflicts = 0;
          let setMissing = 0;

          // 1. Reconcile linked units
          for (const unit of linkedUnits) {
            setChecked += 1;
            const draftId = unit.typefully!.draftId!;
            if (missingIds.has(draftId)) {
              setMissing += 1;
              missing.push(unit.id);
              if (unit.typefully?.remoteStatus !== 'missing' || unit.typefully?.syncState !== 'missing') {
                const nextTypefully: PromoTypefully = strip({
                  ...unit.typefully!,
                  syncedAt: now,
                  remoteStatus: 'missing' as const,
                  syncState: 'missing' as const,
                });
                try {
                  await putUnit(client, bumpUnit({ ...unit, typefully: nextTypefully }, actor, now));
                } catch (err) {
                  if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
                }
              }
              continue;
            }

            const record = seen.get(draftId);
            if (!record) continue;

            const outcome = reconcileLinkedUnit(unit, record, actor, now);
            if (outcome.kind === 'conflict') {
              setConflicts += 1;
              conflicts.push(unit.id);
            }
            if (!outcome.changed) continue;
            try {
              await putUnit(client, outcome.next);
              if (outcome.kind === 'published') {
                setPublished += 1;
                published.push(unit.id);
              } else if (outcome.kind === 'updated') {
                setUpdated += 1;
                updated.push(unit.id);
              }
            } catch (err) {
              if (!(err instanceof PromotionError && err.code === 'version_conflict')) throw err;
            }
          }

          // 2. Import native-only Typefully schedules absent in DataOps
          for (const record of seen.values()) {
            if (record.status !== 'scheduled') continue;
            const draftId = String(record.id);
            if (linkedDraftIds.has(draftId) || ignored.has(`${setId}:${draftId}`)) continue;

            if (!unassignedEnsured) {
              await ensureUnassignedTypefullyOccasion(client, now);
              unassignedEnsured = true;
            }

            const posts = draftPosts(record);
            const platforms = orderPlatforms(Object.keys(posts));
            const body = Object.keys(posts).length ? composeCopy(posts) : String(record.preview || '').trim();
            const effectivePlatforms: TypefullyPlatform[] = platforms.length ? platforms : ['linkedin'];
            const berlin = utcToBerlinDateTime(record.scheduled_date);
            const plannedDate = berlin?.plannedDate || berlinToday(new Date(now));
            const plannedTime = berlin?.plannedTime;
            const title = String(record.draft_title || '').trim() || firstLineTitle(body, `Typefully post ${draftId}`);
            const unitId = `tf-${setId}-${draftId}`;

            const newImported: PromoUnit = withScheduleMode(
              withApprovalFields(
                strip({
                  id: unitId,
                  occasionKey: UNASSIGNED_TYPEFULLY_OCCASION,
                  needsOccasion: true,
                  channel: setId === '188312' ? 'alexey-social' : 'dtc-social',
                  platforms: effectivePlatforms,
                  title,
                  ...(body ? { body } : {}),
                  plannedDate,
                  ...(plannedTime ? { plannedTime } : {}),
                  status: 'scheduled',
                  origin: { type: 'custom', ref: 'typefully-import' },
                  approvalMark: 'none',
                  scheduleMode: 'typefully',
                  typefully: strip({
                    socialSetId: setId,
                    draftId,
                    managedDraftId: draftId,
                    url: extractDraftUrl(record),
                    scheduledAt: record.scheduled_date || undefined,
                    remoteUpdatedAt: record.updated_at || undefined,
                    remoteStatus: 'scheduled' as const,
                    syncState: 'in_sync' as const,
                    syncedAt: now,
                    ...(Object.keys(posts).length ? { copyHashes: platformHashes(posts) } : {}),
                  }),
                  versions: [{ n: 1, kind: 'typefully', at: now, by: 'typefully', body }],
                  version: 1,
                  createdAt: now,
                  updatedAt: now,
                  createdBy: actor.id || DEFAULT_ACTOR.id,
                  updatedBy: actor.id || DEFAULT_ACTOR.id,
                }) as PromoUnit,
              ),
            );

            const created = await putUnitIfAbsent(client, newImported);
            linkedDraftIds.add(draftId);
            if (created) {
              setImported += 1;
              imported.push(unitId);
            }
          }

          let cursorUpdatedAt = prevState.cursorUpdatedAt;
          for (const record of seen.values()) {
            cursorUpdatedAt = maxTimestamp(cursorUpdatedAt, record.updated_at);
          }

          const nextState: TypefullySyncState = strip({
            socialSetId: setId,
            cursorUpdatedAt,
            lastAttemptAt: now,
            lastSuccessAt: now,
            consecutiveFailures: 0,
            lastCounts: {
              checked: setChecked,
              updated: setUpdated,
              imported: setImported,
              published: setPublished,
              conflicts: setConflicts,
              missing: setMissing,
            },
          });
          await putTypefullySyncState(client, nextState);
          outStates.push(nextState);
        } catch (error) {
          const message = (error as Error)?.message || 'Typefully sync failed';
          const failures = (prevState.consecutiveFailures || 0) + 1;
          const retryAt = new Date(Date.parse(now) + backoffMinutes(failures) * 60_000).toISOString();
          const failedState: TypefullySyncState = strip({
            socialSetId: setId,
            cursorUpdatedAt: prevState.cursorUpdatedAt,
            lastSuccessAt: prevState.lastSuccessAt,
            lastAttemptAt: now,
            lastError: message,
            consecutiveFailures: failures,
            nextRetryAt: retryAt,
            lastCounts: prevState.lastCounts,
          });
          await putTypefullySyncState(client, failedState);
          outStates.push(failedState);
          errors.push({ socialSetId: setId, error: message });
        }
      }

      return {
        skippedByLease: false,
        sets: outStates,
        imported,
        updated,
        published,
        conflicts,
        missing,
        errors,
      };
    });
  } catch (error) {
    if (error instanceof PromotionError && error.code === 'typefully_sync_busy') {
      return {
        skippedByLease: true,
        sets: socialSetIds.map((id) => stateBySet.get(id) || { socialSetId: id, consecutiveFailures: 0 }),
        imported: [],
        updated: [],
        published: [],
        conflicts: [],
        missing: [],
        errors: [],
      };
    }
    throw error;
  }
}

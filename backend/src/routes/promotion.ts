/**
 * Promotion plan API (docs/promotion-plan.md).
 *
 *   GET    /api/promotion/plan?from&to           occasions, units, coverage gaps
 *   GET    /api/promotion/campaigns?scope=current|archive&page&pageSize   campaigns, paginated
 *   GET    /api/promotion/campaigns/{key}        one campaign, whatever its date
 *   GET    /api/promotion/queue                  approved units whose approval holds, not yet scheduled
 *   GET    /api/promotion/requests               changes-requested units, oldest request first
 *   GET    /api/promotion/channels               channel vocabulary
 *   GET    /api/promotion/feedback?since&until&kind&channel&by&limit&cursor   the feedback log, oldest first
 *   GET    /api/promotion/corrections?unitId&occasion&channel&approval         per-post copy-bank corrections
 *   PUT    /api/promotion/occasions/{key}        create/update an occasion record
 *   DELETE /api/promotion/occasions/{key}?version
 *   POST   /api/promotion/occasions/{key}/apply-playbook {playbookId}
 *   GET    /api/promotion/units?occasion&status&channel&from&to   list units
 *   POST   /api/promotion/units                  create a unit
 *   GET    /api/promotion/units/{id}
 *   PATCH  /api/promotion/units/{id}             {version, ...fields}
 *   POST   /api/promotion/units/{id}/restore     {n, version?}: copy version n back as a new version
 *   DELETE /api/promotion/units/{id}?version
 *   POST   /api/promotion/units/{id}/approve     owner only {version, note?}
 *   POST   /api/promotion/units/{id}/reject      owner only {version, note?}
 *   POST   /api/promotion/units/{id}/request-changes owner only {version, body}
 *   POST   /api/promotion/units/{id}/reopen      owner only {version}: approved/scheduled/rejected/changes-requested back to draft
 *   POST   /api/promotion/units/{id}/sync        {version?, typefully?, status?, externalUrl?}
 *   POST   /api/promotion/units/{id}/slop-score  {version?, score, threshold?, pass?, band?, hardTells?, softTells?, flaggedPhrases?, textHash?}
 *   POST   /api/promotion/units/{id}/slop-recalculate  {version?} (owner only; scores the current copy through the Contabo scorer)
 *   POST   /api/promotion/units/{id}/media/upload-url {name, contentType, size, kind?: video|poster}: presigned S3 PUT {url, key, headers}
 *   PUT    /api/promotion/units/{id}/media      {key, name, contentType, size?, durationSec?, width?, height?, posterKey?, version?}
 *   GET    /api/promotion/units/{id}/media      signed playback, download and poster URLs
 *   POST   /api/promotion/units/{id}/published  {platform: tiktok|instagram|youtube, url, version?}: a short posted by hand
 *   POST   /api/promotion/units/copy           {unitIds? | fromOccasion, toOccasion}
 *   POST   /api/promotion/sync                   {records: [{unitId | typefully.draftId, ...}]}
 *   POST   /api/promotion/import                 {occasions, units, dryRun?}
 *   POST   /api/promotion/typefully/retro-link   owner only {dryRun?, socialSetIds?}
 *   GET    /api/promotion/typefully/sync?set=ID,ID   owner only: what a sync would link and what it would ask
 *   POST   /api/promotion/typefully/sync         owner only {socialSetIds?}: link confident matches, list drafts to review
 *   POST   /api/promotion/typefully/link         owner only {unitId, draftId, socialSetId?, version?}: link one draft
 *   PUT    /api/promotion/typefully/ignored/{setId}/{draftId}   owner only: not in DataOps, stop asking
 *   DELETE /api/promotion/typefully/ignored/{setId}/{draftId}   owner only: ask about it again
 *   GET    /api/promotion/playbooks, PUT/DELETE /api/promotion/playbooks/{id}
 *
 * Approval can schedule drafts owned by DataOps. Sync also records externally managed drafts.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getTask } from '../db/tasks';
import { FileStorageError, MEDIA_PLAYBACK_URL_SECONDS, createMediaUpload, headMedia, mediaUrl } from '../storage';
import { loadPromotionImage, promotionImageInput } from '../promotion/image';
import { headerValue } from '../httpHeaders';
import { noStoreJson as json, parseJsonEvent as parseBody } from '../http';
import {
  isNonEnglishText,
  scoreTextForUnit,
  scoreViaService,
  slopScorerConfig,
  SlopScorerError,
} from '../promotion/slopScorer';
import { resolveInteractiveActor, type VerifiedActor } from '../identity/actor';
import { isOwnerEmail, OWNER_IDENTITIES_LABEL } from '../identity/operatingIdentities';
import type { LambdaEvent, LambdaResponse } from '../types';
import {
  PROMO_CHANNELS,
  PromotionError,
  SCHEDULE_MODES,
  UNASSIGNED_TYPEFULLY_OCCASION,
  addComment,
  addCorrection,
  approvalMarkInput,
  approveUnit,
  attachMedia,
  attachOccasion,
  copyInput,
  copyTextHash,
  deleteCorrection,
  effectiveScheduleMode,
  importedUnit,
  isMediaKeyFor,
  isOccasionKey,
  markShortPublished,
  mediaUploadInput,
  newUnit,
  occasionInput,
  patchUnit,
  playbookInput,
  playbookRef,
  playbookStepInput,
  recordSlopScore,
  rejectUnit,
  reopenUnit,
  requestChanges,
  requireDate,
  resolveTypefullyConflict,
  restoreUnit,
  refreshFromTypefully,
  linkTypefullyUnit,
  retroLinkUnit,
  samePlatforms,
  typefullyCopy,
  type PromoTypefully,
  type TypefullyConflictResolution,
  syncUnit,
  unitInput,
  unitOccasions,
  validateSocialBody,
  updateCorrection,
  withApprovalFields,
  type PromoOccasion,
  type PromoUnit,
} from '../promotion/model';
import {
  CAMPAIGN_MAX_PAGE_SIZE,
  CAMPAIGN_PAGE_SIZE,
  buildCampaign,
  buildCampaigns,
  buildPlan,
  campaignName,
  occasionDate,
} from '../promotion/plan';
import { FEEDBACK_KINDS, changeFeedback, type FeedbackKind, type PromoFeedback } from '../promotion/feedback';
import {
  TYPEFULLY_SOCIAL_SETS,
  draftImport,
  draftPosts,
  extractDraftUrl,
  extractPublishedUrls,
  managedTypefully,
  normalizeRemoteStatus,
  openTypefully,
  planTypefullyRetroLink,
  typefullySchedule,
  typefullySet,
  unitPlatforms,
  utcToBerlinDateTime,
  type TypefullyDraftRecord,
} from '../promotion/typefully';
import { composeCopy, platformHashes } from '../promotion/platformCopy';
import { orderPlatforms } from '../promotion/platforms';
import { runTypefullyReconcile } from '../promotion/typefullySyncJob';
import { loadProvenanceCatalog, queueHold, reconcileAutoDispatch } from '../promotion/autoDispatch';
import {
  REVIEW_REASONS,
  linkableUnits,
  matchTypefullyDrafts,
  syncDraft,
  type LinkedDrift,
  type SyncDraftMatch,
} from '../promotion/typefullyMatch';
import { conflictError, mergeDraft } from '../promotion/typefullyReconcile';
import {
  deleteIgnoredDraft,
  deleteOccasion,
  deletePlaybook,
  deleteUnit,
  getOccasion,
  getPlaybook,
  getTypefullySyncStates,
  getUnit,
  listFeedback,
  loadPromotion,
  putIgnoredDraft,
  putOccasion,
  putPlaybook,
  putUnit,
  withUnitSyncLease,
} from '../promotion/store';

type Dict = Record<string, any>;

/**
 * An owner approves: an owner identity signed in personally as an admin
 * (browser session or the CLI's personal login), never a scoped API token.
 * The same rule as newsletter approval.
 */
export function isPromotionOwner(actor: VerifiedActor, event: LambdaEvent): boolean {
  if (actor.testBypass) return true;
  return Boolean(
    actor.isAdmin && actor.user && isOwnerEmail(String(actor.user.email || '')) && !headerValue(event.headers, 'x-api-token-id'),
  );
}

const notFound = (what: string) => new PromotionError(404, 'not_found', `${what} not found`);

function versionOf(value: unknown): number {
  const version = Number(value);
  if (!Number.isInteger(version) || version < 1) throw new PromotionError(400, 'version_required', 'version is required');
  return version;
}

function positiveInt(value: string | undefined, field: string, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1) throw new PromotionError(400, 'invalid_query', `${field} must be a positive whole number`);
  return number;
}

async function requireUnit(client: DynamoDBDocumentClient, id: string, version?: unknown): Promise<PromoUnit> {
  let unit = await getUnit(client, id);
  if (!unit && /^[0-9a-f-]{6,}$/i.test(id)) {
    const matches = (await loadPromotion(client)).units.filter((item) => item.id.startsWith(id));
    if (matches.length === 1) unit = matches[0];
    else if (matches.length > 1) {
      throw new PromotionError(409, 'ambiguous_unit_id', `Promo unit prefix ${id} matches ${matches.length} units`);
    }
  }
  if (!unit) throw notFound(`Promo unit ${id}`);
  if (version !== undefined && unit.version !== versionOf(version)) {
    throw new PromotionError(409, 'version_conflict', `Promo unit ${id} is at version ${unit.version}; reload and try again`);
  }
  return unit;
}

/** What a unit change leaves in the feedback log, given the saved unit; null when it is not feedback. */
type FeedbackLog = (saved: PromoUnit) => PromoFeedback | null;

async function feedbackLog(
  client: DynamoDBDocumentClient,
  before: PromoUnit,
  event: { kind: FeedbackKind; actor: VerifiedActor; owner: boolean; now: string; note?: string; commentId?: string },
): Promise<FeedbackLog> {
  const campaign = await campaignName(client, before.occasionKey);
  const id = randomUUID();
  return (saved) => changeFeedback(before, saved, {
    id, by: event.actor.id || 'system', at: event.now, campaign, kind: event.kind, owner: event.owner, note: event.note, commentId: event.commentId,
  });
}

const FEEDBACK_SINCE = /^\d{4}-\d{2}-\d{2}(T[0-9:.]+Z)?$/;

function feedbackBound(value: string | undefined, field: string): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (!FEEDBACK_SINCE.test(value)) throw new PromotionError(400, 'invalid_query', `${field} must be a date YYYY-MM-DD or an ISO time`);
  return value;
}

function queryList(value: string | undefined): string[] | undefined {
  const items = (value || '').split(',').map((item) => item.trim()).filter(Boolean);
  return items.length ? items : undefined;
}

async function assertTask(client: DynamoDBDocumentClient, taskId: string | undefined) {
  if (taskId && !(await getTask(client, taskId))) throw new PromotionError(400, 'unknown_task', `Task ${taskId} does not exist`);
}

async function assertOccasion(client: DynamoDBDocumentClient, key: string, records: Awaited<ReturnType<typeof loadPromotion>>) {
  const found = await occasionDate(client, key, records);
  if (!found.exists) throw new PromotionError(404, 'unknown_occasion', `Occasion ${key} does not exist`);
  return found.date;
}


function hasExternalDraft(unit: PromoUnit): boolean {
  if (effectiveScheduleMode(unit) !== 'typefully') return true;
  const link = unit.typefully;
  return !managedTypefully(unit) && Boolean(link?.draftId || link?.scheduledAt || link?.postId || link?.publishedAt);
}

/** The Typefully sets a retro-link or sync reads: both DataOps sets unless narrowed. */
function requestedSocialSets(raw: unknown): string[] {
  if (raw === undefined) return [...TYPEFULLY_SOCIAL_SETS];
  if (Array.isArray(raw) && raw.length > 0 && raw.every((s) => typeof s === 'string' && /^\d+$/.test(s.trim()))) {
    return raw.map((s: string) => s.trim());
  }
  throw new PromotionError(400, 'invalid_body', 'socialSetIds must be a non-empty list of numeric set IDs');
}

interface MissingDraft {
  socialSetId: string;
  draftId: string;
  draftTitle: string;
  draftStatus: string;
  scheduledDate: string | null;
  reason: string;
}

/**
 * Read (never write) the open drafts of each set: drafts and scheduled posts,
 * plus any draft a unit already links to that has left those lists. Every
 * draft is read in full (except ignored ones), so matching sees its post text
 * and a linked draft can be compared with its unit.
 */
async function gatherTypefullyDrafts(
  units: PromoUnit[],
  remote: Awaited<ReturnType<typeof openTypefully>>,
  socialSetIds: string[],
  skip: Set<string> = new Set(),
): Promise<{ draftsBySet: Array<{ socialSetId: string; drafts: TypefullyDraftRecord[] }>; missing: MissingDraft[] }> {
  const draftsBySet: Array<{ socialSetId: string; drafts: TypefullyDraftRecord[] }> = [];
  const missing: MissingDraft[] = [];
  for (const setId of socialSetIds) {
    const seen = new Map<string, TypefullyDraftRecord>();
    for (const status of ['draft', 'scheduled'] as const) {
      for (const item of await remote.listDrafts(setId, status)) seen.set(String(item.id), item);
    }
    for (const unit of units) {
      const draftId = unit.typefully?.draftId;
      const unitSet = unit.typefully?.socialSetId || typefullySet(unit.channel);
      if (!draftId || unitSet !== setId || seen.has(draftId)) continue;
      const fetched = await remote.getDraft(setId, draftId);
      if (fetched) {
        seen.set(String(fetched.id), fetched);
      } else {
        missing.push({
          socialSetId: setId,
          draftId,
          draftTitle: unit.title,
          draftStatus: 'missing',
          scheduledDate: unit.typefully?.scheduledAt ?? null,
          reason: 'draft_not_found_in_typefully',
        });
      }
    }
    const items = [...seen.values()];
    const drafts: TypefullyDraftRecord[] = new Array(items.length);
    let next = 0;
    // A few detail reads at a time keeps a full sync inside the API timeout.
    await Promise.all(Array.from({ length: Math.min(6, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        const item = items[index];
        drafts[index] = !skip.has(`${setId}:${item.id}`) && !item.platforms
          ? (await remote.getDraft(setId, String(item.id))) || item
          : item;
      }
    }));
    draftsBySet.push({ socialSetId: setId, drafts });
  }
  return { draftsBySet, missing };
}

async function occasionTitles(client: DynamoDBDocumentClient, records: Awaited<ReturnType<typeof loadPromotion>>) {
  const titles = new Map<string, string>();
  for (const record of records.occasions) if (record.title) titles.set(record.key, record.title);
  try {
    for (const occasion of (await buildPlan(client, { records })).occasions) titles.set(occasion.key, occasion.title);
  } catch {
    // Campaign names only label the review step; the record title or key will do.
  }
  return (key: string) => titles.get(key) || key;
}

/** A unit as the sync review shows it: enough to recognise the post and compare its copy. */
function syncUnitView(unit: PromoUnit, titleOf: (key: string) => string) {
  return {
    unitId: unit.id,
    socialSetId: typefullySet(unit.channel) || null,
    title: unit.title,
    channel: unit.channel,
    plannedDate: unit.plannedDate,
    ...(unit.plannedTime ? { plannedTime: unit.plannedTime } : {}),
    status: unit.status,
    occasionKey: unit.occasionKey,
    occasionTitle: titleOf(unit.occasionKey),
    body: unit.body || '',
  };
}

/**
 * The repeatable Typefully sync (t126u). Reads the drafts in both sets and
 * sorts each into linked, auto (a confident match), ignored or review; every
 * review draft says why (`reason`). A linked draft is compared with its unit
 * (`drift`). With `apply` it links the auto matches and brings what changed
 * in Typefully into linked units: platforms switched on or off and
 * per-platform texts (typefullyReconcile.ts). GET runs it without writing. It
 * never writes to Typefully and never changes a unit's date, time or status.
 */
async function syncTypefullyDrafts(
  client: DynamoDBDocumentClient,
  payload: Dict,
  actor: VerifiedActor,
  now: string,
  connect: typeof openTypefully,
  apply: boolean,
) {
  const socialSetIds = requestedSocialSets(payload.socialSetIds);
  const records = await loadPromotion(client);
  const ignored = new Set(records.ignoredDrafts.map((item) => `${item.socialSetId}:${item.draftId}`));
  const [{ draftsBySet, missing }, titleOf] = await Promise.all([
    connect().then((remote) => gatherTypefullyDrafts(records.units, remote, socialSetIds, ignored)),
    occasionTitles(client, records),
  ]);
  const raw = new Map(draftsBySet.flatMap(({ socialSetId, drafts: list }) => list.map((record): [string, TypefullyDraftRecord] => [`${socialSetId}:${record.id}`, record])));
  const drafts: SyncDraftMatch[] = matchTypefullyDrafts(
    records.units,
    draftsBySet.map(({ socialSetId, drafts: list }) => ({ socialSetId, drafts: list.map((record) => syncDraft(socialSetId, record)) })),
    ignored,
  );

  const skipped: Array<{ socialSetId: string; draftId: string; unitId: string; reason: string }> = [];
  const refreshed: string[] = [];
  for (const draft of drafts) {
    const record = raw.get(`${draft.socialSetId}:${draft.draftId}`)!;
    if (draft.state === 'linked' && draft.unitId) {
      const unit = records.units.find((item) => item.id === draft.unitId)!;
      const { drift, merge } = linkedDrift(unit, record);
      draft.drift = drift;
      if (!apply || !merge || drift.state !== 'typefully_edited') continue;
      try {
        await putUnit(client, refreshFromTypefully(unit, merge, actor, now));
        refreshed.push(unit.id);
      } catch (error) {
        if (!(error instanceof PromotionError && error.code === 'version_conflict')) throw error;
        skipped.push({ socialSetId: draft.socialSetId, draftId: draft.draftId, unitId: unit.id, reason: 'unit_changed' });
      }
      continue;
    }
    if (!apply || draft.state !== 'auto' || !draft.unitId) continue;
    const fresh = await getUnit(client, draft.unitId);
    let saved = false;
    let reason: 'unit_changed' | 'no_text' = 'unit_changed';
    if (fresh && !fresh.typefully?.draftId) {
      try {
        await putUnit(client, linkTypefullyUnit(fresh, draft.socialSetId, draft.draftId, draftImport(fresh, record), actor, now));
        saved = true;
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        if (error.code !== 'version_conflict') reason = 'no_text';
      }
    }
    if (!saved) {
      skipped.push({ socialSetId: draft.socialSetId, draftId: draft.draftId, unitId: draft.unitId, reason });
      Object.assign(draft, { state: 'review', alternatives: [], reason });
    }
  }

  const referenced = new Set(drafts.flatMap((draft) => [draft.unitId, draft.duplicateOf, ...draft.alternatives.map((item) => item.unitId)]).filter(Boolean));
  const pool = new Set(socialSetIds.flatMap((setId) => linkableUnits(records.units, setId).map((unit) => unit.id)));
  const units = records.units
    .filter((unit) => referenced.has(unit.id) || pool.has(unit.id))
    .map((unit) => syncUnitView(unit, titleOf))
    .sort((a, b) => a.plannedDate.localeCompare(b.plannedDate) || a.title.localeCompare(b.title) || a.unitId.localeCompare(b.unitId));
  const autoLinked = new Set(drafts.filter((draft) => draft.state === 'auto').map((draft) => draft.unitId));
  const count = (state: string) => drafts.filter((draft) => draft.state === state).length;
  const drifted = (state: string) => drafts.filter((draft) => draft.drift?.state === state).length;

  return {
    applied: apply,
    socialSetIds,
    counts: {
      autoLinked: count('auto'),
      alreadyLinked: count('linked'),
      toReview: count('review'),
      ignored: count('ignored'),
      missing: missing.length,
      editedInTypefully: drifted('typefully_edited'),
      conflicts: drifted('conflict') + drifted('unsynced') + drifted('unreadable'),
      refreshed: refreshed.length,
    },
    reasons: REVIEW_REASONS,
    drafts,
    /** Units the drafts point at, plus every unit still free to link (`linkable`). */
    units: units.map((unit) => ({ ...unit, linkable: pool.has(unit.unitId) && !autoLinked.has(unit.unitId) })),
    missing,
    skipped,
    refreshed,
  };
}

/** A linked draft against its unit, and the merge that would bring Typefully's changes in. */
function linkedDrift(unit: PromoUnit, record: TypefullyDraftRecord): { drift: LinkedDrift; merge?: ReturnType<typeof mergeDraft> } {
  if (!managedTypefully(unit)) return { drift: { state: 'external', message: 'Linked by hand; DataOps does not write to this draft' } };
  try {
    const merge = mergeDraft(unit, unit, record, false);
    if (merge.conflicts.length) return { drift: { state: 'conflict', platforms: merge.conflicts, message: conflictError(merge, String(record.id)).message } };
    if (merge.fromTypefully.length) return { drift: { state: 'typefully_edited', platforms: merge.fromTypefully }, merge };
    return { drift: { state: 'in_sync' } };
  } catch (error) {
    if (!(error instanceof PromotionError)) throw error;
    return { drift: { state: error.code === 'typefully_baseline_missing' ? 'unsynced' : 'unreadable', message: error.message } };
  }
}
/**
 * The quick pick: link one Typefully draft to one unit. Reads the draft, then
 * sets the link fields and takes in the draft's platforms (and, for a live
 * unit, its per-platform copy): typefully.ts draftImport.
 */
async function linkTypefullyDraft(
  client: DynamoDBDocumentClient,
  payload: Dict,
  actor: VerifiedActor,
  now: string,
  connect: typeof openTypefully,
) {
  const unitId = typeof payload.unitId === 'string' ? payload.unitId.trim() : '';
  const draftId = typeof payload.draftId === 'string' || typeof payload.draftId === 'number' ? String(payload.draftId).trim() : '';
  if (!unitId || !/^\d+$/.test(draftId)) {
    throw new PromotionError(400, 'invalid_body', 'unitId and a numeric draftId are required');
  }
  const unit = await requireUnit(client, unitId, payload.version);
  const setId = typefullySet(unit.channel);
  if (!setId) {
    throw new PromotionError(409, 'not_typefully_channel', `${unit.channel} does not post through Typefully`);
  }
  if (payload.socialSetId !== undefined && String(payload.socialSetId).trim() !== setId) {
    throw new PromotionError(409, 'social_set_mismatch', `${unit.channel} posts through Typefully set ${setId}, not ${payload.socialSetId}`);
  }
  if (unit.status === 'rejected') throw new PromotionError(409, 'unit_rejected', 'A rejected unit cannot take a Typefully draft');
  if (unit.typefully?.draftId === draftId && managedTypefully(unit)) return { unit, alreadyLinked: true };
  if (unit.typefully?.draftId) {
    throw new PromotionError(409, 'unit_already_linked', `This unit already links Typefully draft ${unit.typefully.draftId}`);
  }
  const holder = (await loadPromotion(client)).units.find((item) => item.id !== unit.id && item.typefully?.draftId === draftId);
  if (holder) {
    throw new PromotionError(409, 'draft_already_linked', `Typefully draft ${draftId} is already linked to “${holder.title}”`);
  }
  const draft = await (await connect()).getDraft(setId, draftId);
  if (!draft) throw new PromotionError(404, 'draft_not_found', `Typefully draft ${draftId} is not in set ${setId}`);
  const saved = linkTypefullyUnit(unit, setId, draftId, draftImport(unit, draft), actor, now);
  await putUnit(client, saved);
  return { unit: saved, alreadyLinked: false };
}

/**
 * Write a unit to Typefully, creating its draft or updating the one DataOps
 * manages. An update first reads the draft and merges it with the unit
 * (typefullyReconcile.ts): what changed in Typefully comes into the unit,
 * every platform the draft has enabled is sent, and nothing is sent while a
 * platform changed on both sides.
 */
async function saveOutbound(
  client: DynamoDBDocumentClient,
  current: PromoUnit,
  next: PromoUnit,
  now: string,
  connect: typeof openTypefully,
  sendCopy = true,
  log?: FeedbackLog,
): Promise<PromoUnit> {
  const setId = typefullySet(next.channel);
  const managed = managedTypefully(current);
  if (next.images?.length && hasExternalDraft(current)) {
    throw new PromotionError(409, 'typefully_image_unlinked', 'The reviewed images require a DataOps-managed Typefully draft');
  }
  if (!setId || hasExternalDraft(current) || (!managed && (!next.body || next.blockedBy))) {
    await putUnit(client, next, undefined, log?.(next));
    return next;
  }
  const at = !next.blockedBy && (next.body || (managed && !sendCopy)) ? typefullySchedule(next, now) : null;
  return withUnitSyncLease(client, current, async (lease, saveLink) => {
    const remote = await connect();
    let outgoing = next;
    let removed: string[] = [];
    let skip: string[] = [];
    let link: PromoTypefully;
    if (managed) {
      const record = await remote.getDraft(current.typefully!.socialSetId!, current.typefully!.draftId!);
      if (!record) {
        throw new PromotionError(409, 'typefully_draft_missing', `Typefully draft ${current.typefully!.draftId} is gone; unlink it before saving`);
      }
      if (record.status === 'published') {
        // Already out: Typefully's published post is never rewritten or rescheduled.
        await putUnit(client, next, lease, log?.(next));
        return next;
      }
      const alreadyPublished = extractPublishedUrls(record) || current.typefully?.publishedUrls;
      const publishedPlatforms = Object.keys(alreadyPublished || {});
      if (publishedPlatforms.length > 0) {
        const unresolved = unitPlatforms(next).filter((p) => !alreadyPublished?.[p]);
        throw new PromotionError(
          409,
          'typefully_partial_delivery',
          `Already published on ${publishedPlatforms.join(', ')}; refusing to repost or overwrite draft.${unresolved.length ? ` Retry only unresolved platforms (${unresolved.join(', ')}) explicitly.` : ''}`,
        );
      }
      const send = sendCopy && Boolean(next.body);
      if (send) {
        const merge = mergeDraft(current, next, record, true);
        if (merge.conflicts.length) throw conflictError(merge, current.typefully!.draftId!);
        if (merge.fromTypefully.length) outgoing = typefullyCopy(next, merge, now);
        removed = merge.removed;
        skip = merge.unchanged;
        link = { ...current.typefully!, copyHashes: merge.copyHashes };
      } else {
        link = { ...current.typefully! };
      }
    } else {
      link = await remote.create(next, setId);
      await saveLink(link);
      if (next.images?.length) skip = unitPlatforms(next);
    }
    if (at || managed || next.images?.length) link = await remote.update(link, at, sendCopy && outgoing.body ? outgoing : undefined, removed, skip);
    const saved: PromoUnit = { ...outgoing, typefully: link, status: at ? 'scheduled' : 'approved' };
    await putUnit(client, saved, lease, log?.(saved));
    return saved;
  });
}

/**
 * Save an edited unit (a PATCH or a restore): checks new occasion links and
 * the task, and keeps a Typefully-managed draft in step with the copy.
 */
async function saveEdit(
  client: DynamoDBDocumentClient,
  unit: PromoUnit,
  next: PromoUnit,
  actor: VerifiedActor,
  event: LambdaEvent,
  now: string,
  typefully: typeof openTypefully | null,
  kind: 'edit' | 'restore',
): Promise<LambdaResponse> {
  const log = await feedbackLog(client, unit, { kind, actor, owner: isPromotionOwner(actor, event), now });
  const previousKeys = unitOccasions(unit);
  const addedKeys = unitOccasions(next).filter((key) => !previousKeys.includes(key));
  if (addedKeys.length) {
    const records = await loadPromotion(client);
    await Promise.all(addedKeys.map((key) => assertOccasion(client, key, records)));
  }
  if (next.taskId !== unit.taskId) await assertTask(client, next.taskId);
  if (typefully) {
    const managed = managedTypefully(unit);
    if (managed && unit.channel !== next.channel) {
      throw new PromotionError(409, 'typefully_channel_locked', 'Copy this unit to use a different channel');
    }
    const copyChanged = copyTextHash(unit) !== copyTextHash(next) || !samePlatforms(unit, next);
    const timingChanged = unit.plannedDate !== next.plannedDate || unit.plannedTime !== next.plannedTime;
    const blockerChanged = unit.blockedBy !== next.blockedBy;
    const approved = unit.status === 'approved' || unit.status === 'scheduled';
    const owner = isPromotionOwner(actor, event);
    if (managed && approved && (copyChanged || timingChanged || blockerChanged) && !owner) {
      throw new PromotionError(403, 'promotion_owner_required', 'An owner must change the copy, time or blocker on a Typefully-managed unit');
    }
    if (owner && approved && (copyChanged || (managed && (timingChanged || blockerChanged))) &&
        typefullySet(next.channel) && !hasExternalDraft(unit)) {
      // An edit never mints an approval: what the model left on `next` (a withdrawn draft, or an
      // explicit or gate-passing mark the caller asked for) decides whether the copy may be scheduled.
      if (!copyChanged) {
        const approval = next.approval ?? unit.approval;
        return json(200, { unit: await saveOutbound(client, unit, withApprovalFields({ ...next, status: 'approved', approval }), now, typefully, copyChanged, log) });
      }
      if (next.status === 'approved' && next.approval) {
        return json(200, { unit: await saveOutbound(client, unit, withApprovalFields(next), now, typefully, copyChanged, log) });
      }
      if (managed && copyChanged && unit.status !== 'published' && !unit.typefully?.publishedAt) {
        return json(200, { unit: await syncManagedDraftCopy(client, unit, next, now, typefully, log) });
      }
    }
    if (managed && !approved && (timingChanged || blockerChanged) &&
        typefullySet(next.channel) && !hasExternalDraft(unit) && unit.status !== 'published' && !unit.typefully?.publishedAt) {
      return json(200, { unit: await rescheduleManagedDraft(client, unit, next, now, owner, typefully, log) });
    }
  }
  if (typefully && managedTypefully(unit) && !samePlatforms(unit, next) && next.body && unit.status !== 'published' && !unit.typefully?.publishedAt) {
    return json(200, { unit: await patchDraftPlatforms(client, unit, next, now, typefully, log) });
  }
  await putUnit(client, next, undefined, log(next));
  return json(200, { unit: next });
}

type SyncLease = Parameters<Parameters<typeof withUnitSyncLease>[2]>[0];

async function syncUnscheduledPlatforms(
  client: DynamoDBDocumentClient,
  current: PromoUnit,
  next: PromoUnit,
  record: TypefullyDraftRecord,
  lease: SyncLease,
  remote: Awaited<ReturnType<typeof openTypefully>>,
  now: string,
  log: FeedbackLog,
): Promise<PromoUnit> {
  const merge = mergeDraft(current, next, record, true);
  if (merge.conflicts.length) throw conflictError(merge, current.typefully!.draftId!);
  const outgoing = merge.fromTypefully.length ? typefullyCopy(next, merge, now) : next;
  const link = await remote.update(
    { ...current.typefully!, copyHashes: merge.copyHashes }, null, outgoing, merge.removed, merge.unchanged,
  );
  const saved: PromoUnit = { ...outgoing, typefully: link };
  await putUnit(client, saved, lease, log(saved));
  return saved;
}

/** Push edited copy to the managed Typefully draft without scheduling it: the unit is not approved. */
async function syncManagedDraftCopy(
  client: DynamoDBDocumentClient,
  current: PromoUnit,
  next: PromoUnit,
  now: string,
  connect: typeof openTypefully,
  log: FeedbackLog,
): Promise<PromoUnit> {
  return withUnitSyncLease(client, current, async (lease) => {
    const remote = await connect();
    const record = await remote.getDraft(current.typefully!.socialSetId!, current.typefully!.draftId!);
    if (!record) {
      throw new PromotionError(409, 'typefully_draft_missing', `Typefully draft ${current.typefully!.draftId} is gone; unlink it before saving`);
    }
    if (record.status === 'published') {
      await putUnit(client, next, lease, log(next));
      return next;
    }
    return syncUnscheduledPlatforms(client, current, next, record, lease, remote, now, log);
  });
}

/**
 * A managed unit's planned time or blocker changed while the unit is not
 * approved in DataOps (for instance, a retro-linked draft scheduled by hand
 * in Typefully). When the Typefully draft is scheduled, move or unschedule
 * it to match without changing its copy or the unit's DataOps status.
 */
async function rescheduleManagedDraft(
  client: DynamoDBDocumentClient,
  current: PromoUnit,
  next: PromoUnit,
  now: string,
  owner: boolean,
  connect: typeof openTypefully,
  log: FeedbackLog,
): Promise<PromoUnit> {
  return withUnitSyncLease(client, current, async (lease) => {
    const remote = await connect();
    const record = await remote.getDraft(current.typefully!.socialSetId!, current.typefully!.draftId!);
    if (!record) {
      throw new PromotionError(409, 'typefully_draft_missing', `Typefully draft ${current.typefully!.draftId} is gone; unlink it before saving`);
    }
    if (record.status === 'published') {
      await putUnit(client, next, lease, log(next));
      return next;
    }
    if (record.status === 'scheduled' || record.scheduled_date) {
      if (!owner) {
        throw new PromotionError(403, 'promotion_owner_required', 'An owner must change the copy, time or blocker on a Typefully-managed unit');
      }
      const at = !next.blockedBy ? typefullySchedule(next, now) : null;
      const link = await remote.update(current.typefully!, at);
      const saved: PromoUnit = { ...next, typefully: link };
      await putUnit(client, saved, lease, log(saved));
      return saved;
    }
    if (!samePlatforms(current, next) && next.body) {
      return syncUnscheduledPlatforms(client, current, next, record, lease, remote, now, log);
    }
    await putUnit(client, next, lease, log(next));
    return next;
  });
}

/**
 * The platforms of a managed unit changed while its draft is not going out
 * (not approved, or an owner's approved path did not apply): bring the draft's
 * platforms in step. Only an unscheduled, unpublished Typefully draft is
 * written, and never rescheduled; any other draft is left as it is.
 */
async function patchDraftPlatforms(
  client: DynamoDBDocumentClient,
  current: PromoUnit,
  next: PromoUnit,
  now: string,
  connect: typeof openTypefully,
  log: FeedbackLog,
): Promise<PromoUnit> {
  return withUnitSyncLease(client, current, async (lease) => {
    const remote = await connect();
    const record = await remote.getDraft(current.typefully!.socialSetId!, current.typefully!.draftId!);
    if (!record || record.status !== 'draft' || record.scheduled_date) {
      await putUnit(client, next, lease, log(next));
      return next;
    }
    return syncUnscheduledPlatforms(client, current, next, record, lease, remote, now, log);
  });
}

/**
 * A short's video. The file never passes through the Lambda: upload-url
 * signs a PUT straight to the bucket, PUT media attaches what landed there
 * (its size read back from S3), GET media signs playback and download URLs.
 * `published` records one platform's manual post.
 */
async function mediaRoute(
  id: string,
  action: string,
  method: string,
  client: DynamoDBDocumentClient,
  actor: VerifiedActor,
  now: string,
  body: () => Dict,
): Promise<LambdaResponse> {
  try {
    if (action === 'media/upload-url' && method === 'POST') {
      const unit = await requireUnit(client, id);
      const input = mediaUploadInput(unit, body());
      return json(200, await createMediaUpload(unit.id, input.name, input.contentType, input.size));
    }
    if (action === 'media' && method === 'PUT') {
      const payload = body();
      const unit = await requireUnit(client, id, payload.version);
      if (!isMediaKeyFor(unit.id, payload.key)) {
        throw new PromotionError(400, 'invalid_media_key', 'key must be an upload key issued for this unit');
      }
      const stored = await headMedia(payload.key);
      if (!stored) throw new PromotionError(409, 'upload_missing', 'Nothing was uploaded under this key; upload the file first');
      if (payload.posterKey && isMediaKeyFor(unit.id, payload.posterKey) && !(await headMedia(payload.posterKey))) {
        throw new PromotionError(409, 'upload_missing', 'The poster frame was not uploaded; upload it first');
      }
      const next = attachMedia(unit, payload, stored, actor, now);
      await putUnit(client, next);
      return json(200, { unit: next });
    }
    if (action === 'media' && method === 'GET') {
      const unit = await requireUnit(client, id);
      const media = unit.media;
      if (!media) throw notFound(`The video of promo unit ${id}`);
      const [url, downloadUrl, posterUrl] = await Promise.all([
        mediaUrl(media.key, { contentType: media.contentType }),
        mediaUrl(media.key, { contentType: media.contentType, download: media.name }),
        media.posterKey ? mediaUrl(media.posterKey) : Promise.resolve(undefined),
      ]);
      return json(200, { media, url, downloadUrl, ...(posterUrl ? { posterUrl } : {}), expiresIn: MEDIA_PLAYBACK_URL_SECONDS });
    }
    if (action === 'published' && method === 'POST') {
      const payload = body();
      const unit = await requireUnit(client, id, payload.version);
      const next = markShortPublished(unit, payload, actor, now);
      await putUnit(client, next);
      return json(200, { unit: next });
    }
    return json(405, { error: 'Method not allowed' });
  } catch (error) {
    if (error instanceof FileStorageError) return json(error.statusCode, { error: error.message, code: error.code });
    throw error;
  }
}

export async function handlePromotionRoutes(
  reqPath: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
  typefully: typeof openTypefully | null = openTypefully,
): Promise<LambdaResponse | null> {
  if (reqPath !== '/api/promotion' && !reqPath.startsWith('/api/promotion/')) return null;
  const actorResult = await resolveInteractiveActor(client, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!actorResult.ok) return actorResult.response;
  const actor = actorResult.actor;
  const rest = reqPath.slice('/api/promotion'.length).replace(/\/$/, '');
  const query = event.queryStringParameters || {};
  try {
    return await route(rest, method, event, client, actor, query, typefully);
  } catch (error) {
    if (error instanceof PromotionError) return json(error.status, { error: error.message, code: error.code });
    throw error;
  }
}

async function route(
  rest: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
  actor: VerifiedActor,
  query: Record<string, string | undefined>,
  typefully: typeof openTypefully | null,
): Promise<LambdaResponse> {
  const now = new Date().toISOString();
  const body = (): Dict => {
    const parsed = parseBody(event);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new PromotionError(400, 'invalid_body', 'A JSON object body is required');
    }
    return parsed as Dict;
  };

  if (rest === '/plan' && method === 'GET') {
    const from = query.from ? requireDate(query.from, 'from') : undefined;
    const to = query.to ? requireDate(query.to, 'to') : undefined;
    const [records, syncStates] = await Promise.all([loadPromotion(client), getTypefullySyncStates(client)]);
    const plan = await buildPlan(client, { from, to, records });
    const lastSuccessAt = syncStates
      .map((s) => s.lastSuccessAt)
      .filter((v): v is string => Boolean(v))
      .sort()
      .at(-1) || null;
    const hasFailures = syncStates.some((s) => s.consecutiveFailures > 0 || Boolean(s.lastError));
    const conflictCount = records.units.filter(
      (u) => u.typefully?.syncState === 'conflict' || u.typefully?.syncState === 'partial',
    ).length;
    const unassignedCount = records.units.filter((u) => Boolean(u.needsOccasion) || u.occasionKey === UNASSIGNED_TYPEFULLY_OCCASION).length;
    return json(200, {
      ...plan,
      typefullySync: { sets: syncStates, lastSuccessAt, hasFailures, conflictCount, unassignedCount },
      viewer: { owner: isPromotionOwner(actor, event) },
    });
  }
  if (rest === '/typefully/status' && method === 'GET') {
    const [records, syncStates] = await Promise.all([loadPromotion(client), getTypefullySyncStates(client)]);
    const conflictUnits = records.units.filter(
      (u) =>
        u.typefully?.syncState === 'conflict' ||
        u.typefully?.syncState === 'missing' ||
        u.typefully?.syncState === 'error' ||
        u.typefully?.syncState === 'partial',
    );
    const unassignedUnits = records.units.filter(
      (u) => Boolean(u.needsOccasion) || u.occasionKey === UNASSIGNED_TYPEFULLY_OCCASION,
    );
    return json(200, { sets: syncStates, conflictUnits, unassignedUnits });
  }
  if (rest === '/campaigns' && method === 'GET') {
    const scope = query.scope === undefined ? 'current' : query.scope;
    if (scope !== 'current' && scope !== 'archive') throw new PromotionError(400, 'invalid_scope', 'scope must be current or archive');
    const page = positiveInt(query.page, 'page', 1);
    const pageSize = Math.min(positiveInt(query.pageSize, 'pageSize', CAMPAIGN_PAGE_SIZE), CAMPAIGN_MAX_PAGE_SIZE);
    const result = await buildCampaigns(client, { scope, page, pageSize });
    return json(200, { ...result, viewer: { owner: isPromotionOwner(actor, event) } });
  }
  const campaignMatch = /^\/campaigns\/([^/]+)$/.exec(rest);
  if (campaignMatch && method === 'GET') {
    const key = decodeURIComponent(campaignMatch[1]);
    if (!isOccasionKey(key)) throw new PromotionError(400, 'invalid_occasion', 'Campaign key must be card:<id>, podcast-episode:<id> or standalone:<id>');
    const campaign = await buildCampaign(client, key);
    if (!campaign) throw notFound(`Campaign ${key}`);
    return json(200, { campaign, viewer: { owner: isPromotionOwner(actor, event) } });
  }
  if (rest === '/channels' && method === 'GET') return json(200, { channels: PROMO_CHANNELS });
  if (rest === '/feedback' && method === 'GET') {
    const since = feedbackBound(query.since, 'since');
    const until = feedbackBound(query.until, 'until');
    const kinds = queryList(query.kind);
    const unknown = kinds?.filter((kind) => !(FEEDBACK_KINDS as readonly string[]).includes(kind));
    if (unknown?.length) throw new PromotionError(400, 'invalid_query', `kind must be one of: ${FEEDBACK_KINDS.join(', ')}`);
    const channels = queryList(query.channel);
    const by = queryList(query.by);
    const limit = Math.min(positiveInt(query.limit, 'limit', 100), 500);
    const page = await listFeedback(client, {
      since,
      until,
      cursor: query.cursor || undefined,
      limit,
      keep: (entry) => (!kinds || kinds.includes(entry.kind)) && (!channels || channels.includes(entry.channel)) && (!by || by.includes(entry.by)),
    });
    return json(200, page);
  }
  if (rest === '/comments' && method === 'GET') {
    const records = await loadPromotion(client);
    const items = records.units
      .filter((unit) => !query.unitId || unit.id === query.unitId)
      .filter((unit) => !query.occasion || unitOccasions(unit).includes(query.occasion))
      .flatMap((unit) =>
        (unit.comments || []).map((comment) => ({
          unitId: unit.id,
          unitTitle: unit.title,
          occasionKey: unit.occasionKey,
          channel: unit.channel,
          plannedDate: unit.plannedDate,
          status: unit.status,
          comment,
        })),
      )
      .sort((a, b) => b.comment.at.localeCompare(a.comment.at) || a.unitId.localeCompare(b.unitId));
    return json(200, { comments: items });
  }
  if (rest === '/corrections' && method === 'GET') {
    const approval = query.approval ? approvalMarkInput(query.approval) : '';
    const records = await loadPromotion(client);
    const items = records.units
      .filter((unit) => !query.unitId || unit.id === query.unitId || unit.id.startsWith(query.unitId))
      .filter((unit) => !query.occasion || unitOccasions(unit).includes(query.occasion))
      .filter((unit) => !query.channel || unit.channel === query.channel)
      .filter((unit) => !approval || unit.approvalMark === approval)
      .flatMap((unit) =>
        (unit.corrections || []).map((correction) => ({
          unitId: unit.id,
          unitTitle: unit.title,
          occasionKey: unit.occasionKey,
          channel: unit.channel,
          plannedDate: unit.plannedDate,
          status: unit.status,
          approvalMark: unit.approvalMark,
          approvedBy: unit.approvedBy,
          approvedAt: unit.approvedAt,
          origin: unit.origin,
          unitBody: unit.body || '',
          correction,
        })),
      )
      .sort((a, b) => b.correction.updatedAt.localeCompare(a.correction.updatedAt) || a.unitId.localeCompare(b.unitId));
    return json(200, { corrections: items });
  }
  if (rest === '/queue' && method === 'GET') {
    const records = await loadPromotion(client);
    const catalog = await loadProvenanceCatalog(client, records);
    const units = records.units
      .filter((unit) => unit.status === 'approved' && !unit.blockedBy)
      // The status alone proves nothing: queueHold names what still holds a unit back.
      .filter((unit) => !queueHold(unit, now, catalog))
      .sort((a, b) => a.plannedDate.localeCompare(b.plannedDate) || a.id.localeCompare(b.id));
    return json(200, { units });
  }
  if (rest === '/requests' && method === 'GET') {
    const records = await loadPromotion(client);
    const units = records.units
      .filter((unit) => unit.status === 'changes-requested')
      .sort((a, b) => String(a.changeRequest?.at).localeCompare(String(b.changeRequest?.at)) || a.id.localeCompare(b.id));
    return json(200, { units });
  }

  // ── Occasions ────────────────────────────────────────────────
  const occasionMatch = /^\/occasions\/([^/]+)(\/apply-playbook)?$/.exec(rest);
  if (occasionMatch) {
    const key = decodeURIComponent(occasionMatch[1]);
    if (!isOccasionKey(key)) throw new PromotionError(400, 'invalid_occasion', 'Occasion key must be card:<id>, podcast-episode:<id> or standalone:<id>');
    const records = await loadPromotion(client);
    if (occasionMatch[2]) {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      const payload = body();
      const playbook = await getPlaybook(client, String(payload.playbookId || ''));
      if (!playbook) throw notFound(`Playbook ${payload.playbookId}`);
      const date = await assertOccasion(client, key, records);
      if (!date) throw new PromotionError(409, 'occasion_undated', `Occasion ${key} has no date to plan from`);
      const done = new Set(records.units.filter((unit) => unit.occasionKey === key).map((unit) => unit.origin.ref));
      const created: PromoUnit[] = [];
      const skipped: string[] = [];
      for (const step of playbook.steps) {
        const input = playbookStepInput(playbook, step, key, date);
        if (done.has(input.origin.ref) || done.has(playbookRef(playbook.id, step.key))) {
          skipped.push(step.key);
          continue;
        }
        const unit = newUnit(randomUUID(), input, actor, now);
        await putUnit(client, unit);
        created.push(unit);
      }
      const current = await getOccasion(client, key);
      await putOccasion(client, occasionInput(key, { playbookId: playbook.id }, current, actor, now));
      return json(201, { created, skipped });
    }
    if (method === 'PUT') {
      const payload = body();
      const current = await getOccasion(client, key);
      if (current && payload.version !== undefined && versionOf(payload.version) !== current.version) {
        throw new PromotionError(409, 'version_conflict', `Occasion ${key} is at version ${current.version}`);
      }
      if (!key.startsWith('standalone:')) await assertOccasion(client, key, records);
      const next = occasionInput(key, payload, current, actor, now);
      await putOccasion(client, next);
      return json(current ? 200 : 201, { occasion: next });
    }
    if (method === 'DELETE') {
      const current = await getOccasion(client, key);
      if (!current) throw notFound(`Occasion record ${key}`);
      if (records.units.some((unit) => unitOccasions(unit).includes(key))) {
        throw new PromotionError(409, 'occasion_has_units', 'Remove the links to this occasion or delete its units first');
      }
      await deleteOccasion(client, key, versionOf(query.version));
      return json(200, { deleted: key });
    }
    return json(405, { error: 'Method not allowed' });
  }

  // ── Units ────────────────────────────────────────────────────
  if (rest === '/units' && method === 'GET') {
    const from = query.from ? requireDate(query.from, 'from') : '';
    const to = query.to ? requireDate(query.to, 'to') : '';
    const approval = query.approval ? approvalMarkInput(query.approval) : '';
    const scheduleMode = query.scheduleMode;
    if (scheduleMode && !SCHEDULE_MODES.some((mode) => mode === scheduleMode)) {
      throw new PromotionError(400, 'invalid_query', `scheduleMode must be one of: ${SCHEDULE_MODES.join(', ')}`);
    }
    const units = (await loadPromotion(client)).units
      .filter((unit) => !query.occasion || unitOccasions(unit).includes(query.occasion))
      .filter((unit) => !query.status || unit.status === query.status)
      .filter((unit) => !query.channel || unit.channel === query.channel)
      .filter((unit) => !approval || unit.approvalMark === approval)
      .filter((unit) => !scheduleMode || effectiveScheduleMode(unit) === scheduleMode)
      .filter((unit) => (!from || unit.plannedDate >= from) && (!to || unit.plannedDate <= to))
      .sort((a, b) => a.plannedDate.localeCompare(b.plannedDate) || a.id.localeCompare(b.id));
    return json(200, { units });
  }
  if (rest === '/units' && method === 'POST') {
    const payload = body();
    const input = unitInput(payload);
    const records = await loadPromotion(client);
    await Promise.all(unitOccasions(input).map((key) => assertOccasion(client, key, records)));
    await assertTask(client, input.taskId);
    const unit = newUnit(randomUUID(), input, actor, now);
    await putUnit(client, unit);
    return json(201, { unit });
  }
  if (rest === '/units/copy' && method === 'POST') {
    const payload = body();
    const toKey = String(payload.toOccasion || '');
    if (!isOccasionKey(toKey)) throw new PromotionError(400, 'invalid_occasion', 'toOccasion must be an occasion key');
    const records = await loadPromotion(client);
    const toDate = await assertOccasion(client, toKey, records);
    let sources: PromoUnit[];
    if (Array.isArray(payload.unitIds) && payload.unitIds.length) {
      sources = payload.unitIds.map((id: unknown) => {
        const unit = records.units.find((item) => item.id === id);
        if (!unit) throw notFound(`Promo unit ${id}`);
        return unit;
      });
    } else if (isOccasionKey(payload.fromOccasion)) {
      sources = records.units.filter((unit) => unit.occasionKey === payload.fromOccasion && unit.status !== 'rejected');
    } else {
      throw new PromotionError(400, 'nothing_to_copy', 'Give unitIds or fromOccasion');
    }
    const fromDates = new Map<string, string | null>();
    const created: PromoUnit[] = [];
    for (const source of sources) {
      if (!fromDates.has(source.occasionKey)) fromDates.set(source.occasionKey, (await occasionDate(client, source.occasionKey, records)).date);
      const shift = payload.keepDates === true ? null : fromDates.get(source.occasionKey) || null;
      const unit = newUnit(randomUUID(), copyInput(source, toKey, shift, toDate), actor, now, source.id);
      await putUnit(client, unit);
      created.push(unit);
    }
    return json(201, { created });
  }
  if (rest === '/typefully/push' && method === 'POST') {
    // Operator path: an approved Typefully-channel unit whose approval holds but that never got a
    // managed draft (auto-approved on creation, or a date edited after approval) gets one now.
    // It only does what approval already authorises, so it is not owner-gated.
    const payload = (parseBody(event) || {}) as Dict;
    const dryRun = payload.dryRun === true;
    const wanted = Array.isArray(payload.unitIds) ? payload.unitIds.map(String) : null;
    const records = await loadPromotion(client);
    const catalog = await loadProvenanceCatalog(client, records);
    const candidates = wanted
      ? await Promise.all(wanted.map((id) => requireUnit(client, id)))
      : records.units.filter((u) => u.status === 'approved');
    const pushed: Dict[] = [];
    const stuck: Dict[] = [];
    const skipped: Dict[] = [];
    for (const unit of candidates) {
      const row = { unitId: unit.id, channel: unit.channel, plannedDate: unit.plannedDate, plannedTime: unit.plannedTime, title: unit.title };
      if (!typefullySet(unit.channel) || effectiveScheduleMode(unit) !== 'typefully') continue;
      if (unit.status !== 'approved' || unit.blockedBy || hasExternalDraft(unit) || managedTypefully(unit)) {
        if (wanted) skipped.push({ ...row, reason: unit.blockedBy ? 'blocked' : managedTypefully(unit) ? 'already has a managed draft' : `status ${unit.status}` });
        continue;
      }
      const hold = queueHold(unit, now, catalog);
      if (hold) { stuck.push({ ...row, reason: hold }); continue; }
      let at: string | null = null;
      try {
        validateSocialBody(unit);
        at = typefullySchedule(unit, now);
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        stuck.push({ ...row, reason: error.code === 'typefully_time_passed' ? 'planned time is in the past: move it with promotion update --date/--time' : error.message });
        continue;
      }
      if (!unit.plannedTime && unit.plannedDate < now.slice(0, 10)) {
        stuck.push({ ...row, reason: 'planned date is in the past: move it with promotion update --date/--time' });
        continue;
      }
      if (dryRun) { pushed.push({ ...row, scheduledAt: at, dryRun: true }); continue; }
      if (!typefully) throw new PromotionError(503, 'typefully_credentials_missing', 'Typefully integration is unavailable');
      try {
        const log = await feedbackLog(client, unit, { kind: 'edit', actor, owner: isPromotionOwner(actor, event), now });
        const bumped: PromoUnit = { ...unit, version: unit.version + 1, updatedAt: now, updatedBy: actor.id || 'system' };
        const saved = await saveOutbound(client, unit, bumped, now, typefully, true, log);
        pushed.push({ ...row, status: saved.status, draftId: saved.typefully?.draftId, scheduledAt: saved.typefully?.scheduledAt ?? null });
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        stuck.push({ ...row, reason: `${error.code}: ${error.message}` });
      }
    }
    return json(200, { dryRun, pushed, stuck, skipped });
  }
  if (rest === '/typefully/retro-link' && method === 'POST') {
    if (!isPromotionOwner(actor, event)) {
      return json(403, {
        error: `Only an owner (${OWNER_IDENTITIES_LABEL}, signed in personally) can retro-link Typefully drafts.`,
        code: 'promotion_owner_required',
      });
    }
    if (!typefully) {
      throw new PromotionError(503, 'typefully_credentials_missing', 'Typefully integration is unavailable');
    }
    const payload = parseBody(event) as Dict | null;
    if (payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) {
      throw new PromotionError(400, 'invalid_body', 'A JSON object body is required');
    }
    const dryRun = payload?.dryRun !== false;
    const socialSetIds = requestedSocialSets(payload?.socialSetIds);

    const records = await loadPromotion(client);
    const { draftsBySet, missing: extraUnmatched } = await gatherTypefullyDrafts(records.units, await typefully(), socialSetIds);

    const plan = planTypefullyRetroLink(records.units, draftsBySet);
    const unmatched = [...plan.unmatched, ...extraUnmatched];
    let applied = 0;
    if (!dryRun) {
      for (const item of plan.matched) {
        const current = records.units.find((u) => u.id === item.unitId);
        const record = draftsBySet.find((set) => set.socialSetId === item.socialSetId)?.drafts.find((draft) => String(draft.id) === item.draftId);
        if (!current || !record) continue;
        const posts = draftPosts(record);
        const meta = {
          ...(Object.keys(posts).length ? { copyHashes: platformHashes(posts) } : {}),
          ...(record.updated_at ? { remoteUpdatedAt: record.updated_at } : {}),
          ...(normalizeRemoteStatus(record.status) ? { remoteStatus: normalizeRemoteStatus(record.status) } : {}),
          ...(extractDraftUrl(record) ? { url: extractDraftUrl(record) } : {}),
          ...(record.scheduled_date ? { scheduledAt: record.scheduled_date } : {}),
          ...(record.published_at ? { publishedAt: record.published_at } : {}),
          ...(extractPublishedUrls(record) ? { publishedUrls: extractPublishedUrls(record) } : {}),
        };
        const updated = retroLinkUnit(current, item.socialSetId, item.draftId, actor, now, meta);
        await putUnit(client, updated);
        applied += 1;
      }
    }
    return json(200, {
      dryRun,
      socialSetIds,
      counts: {
        matched: plan.matched.length,
        alreadyManaged: plan.alreadyManaged.length,
        ambiguous: plan.ambiguous.length,
        unmatched: unmatched.length,
        applied,
      },
      matched: plan.matched,
      alreadyManaged: plan.alreadyManaged,
      ambiguous: plan.ambiguous,
      unmatched,
    });
  }
  const ignoredMatch = /^\/typefully\/ignored\/(\d+)\/(\d+)$/.exec(rest);
  if ((rest === '/typefully/sync' && (method === 'GET' || method === 'POST')) ||
      (rest === '/typefully/link' && method === 'POST') ||
      (ignoredMatch && (method === 'PUT' || method === 'DELETE'))) {
    if (!isPromotionOwner(actor, event)) {
      return json(403, {
        error: `Only an owner (${OWNER_IDENTITIES_LABEL}, signed in personally) can link Typefully drafts to DataOps.`,
        code: 'promotion_owner_required',
      });
    }
    if (!typefully) {
      throw new PromotionError(503, 'typefully_credentials_missing', 'Typefully integration is unavailable');
    }
    const payload = parseBody(event) as Dict | null;
    if (payload !== null && (typeof payload !== 'object' || Array.isArray(payload))) {
      throw new PromotionError(400, 'invalid_body', 'A JSON object body is required');
    }
    if (ignoredMatch) {
      const [, socialSetId, draftId] = ignoredMatch;
      if (!(TYPEFULLY_SOCIAL_SETS as readonly string[]).includes(socialSetId)) {
        throw new PromotionError(400, 'invalid_social_set', `Typefully set ${socialSetId} is not a DataOps set`);
      }
      if (method === 'DELETE') {
        await deleteIgnoredDraft(client, socialSetId, draftId);
        return json(200, { socialSetId, draftId, ignored: false });
      }
      await putIgnoredDraft(client, { socialSetId, draftId, at: now, by: actor.id || 'system' });
      return json(200, { socialSetId, draftId, ignored: true });
    }
    if (rest === '/typefully/link') return json(200, await linkTypefullyDraft(client, payload || {}, actor, now, typefully));
    if (method === 'GET') {
      const sets = query.set ? query.set.split(',') : undefined;
      return json(200, await syncTypefullyDrafts(client, { socialSetIds: sets }, actor, now, typefully, false));
    }
    const syncPayload = payload || {};
    const socialSetIds = requestedSocialSets(syncPayload.socialSetIds);
    const syncResult = await syncTypefullyDrafts(client, syncPayload, actor, now, typefully, true);
    const reconciled = await runTypefullyReconcile(client, {
      connect: typefully,
      socialSetIds,
      now,
      actor,
      force: true,
    });
    return json(200, {
      ...syncResult,
      imported: reconciled.imported,
      published: reconciled.published,
      conflicts: reconciled.conflicts,
      syncState: reconciled.sets,
    });
  }
  if (rest === '/sync' && method === 'POST') {
    const payload = body();
    if (!Array.isArray(payload.records)) throw new PromotionError(400, 'invalid_body', 'records must be a list');
    const records = await loadPromotion(client);
    const results: Dict[] = [];
    for (const [index, record] of (payload.records as Dict[]).entries()) {
      const draftId = record?.typefully?.draftId;
      const unit = record?.unitId
        ? records.units.find((item) => item.id === record.unitId)
        : draftId
          ? records.units.find((item) => item.typefully?.draftId === String(draftId))
          : undefined;
      if (!unit) {
        results.push({ index, ok: false, error: `No unit for ${record?.unitId || `Typefully draft ${draftId}` || 'record'}` });
        continue;
      }
      try {
        const next = syncUnit(unit, record, actor, now);
        await putUnit(client, next);
        results.push({ index, ok: true, unitId: unit.id, status: next.status, publishedWithoutApproval: Boolean(next.publishedWithoutApproval) });
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        results.push({ index, ok: false, unitId: unit.id, code: error.code, error: error.message });
      }
    }
    return json(results.every((result) => result.ok) ? 200 : 207, { results });
  }
  const imageMatch = /^\/units\/([^/]+)\/image(?:\/([^/]+))?$/.exec(rest);
  if (imageMatch && (method === 'PUT' || (method === 'DELETE' && imageMatch[2]))) {
    const payload = method === 'PUT' ? body() : {};
    const unit = await requireUnit(client, decodeURIComponent(imageMatch[1]), method === 'PUT' ? payload.version : query.version);
    const images = [...(unit.images || [])];
    const targetId = imageMatch[2] ? promotionImageInput(decodeURIComponent(imageMatch[2])) : undefined;
    const targetIndex = targetId === undefined ? -1 : images.findIndex((image) => image.publicImageId === targetId);
    const imageId = method === 'PUT' ? promotionImageInput(payload.publicImageId) : undefined;
    if (imageId !== undefined) {
      const attached = images.some((image) => image.publicImageId === imageId);
      if (attached && (targetId === undefined || targetId === imageId)) return json(200, { unit });
      if (attached) throw new PromotionError(409, 'image_already_attached', 'The replacement image is already attached to this unit');
    }
    if (targetId !== undefined && targetIndex === -1) throw notFound(`Attached image ${targetId}`);
    if (effectiveScheduleMode(unit) !== 'typefully' || !typefullySet(unit.channel)) {
      throw new PromotionError(409, 'not_typefully_channel', 'This unit does not post through Typefully');
    }
    if (unit.approval || !['draft', 'changes-requested'].includes(unit.status) || unit.typefully?.draftId) {
      throw new PromotionError(409, 'image_review_required', 'Edit images on a DataOps review draft before approval and Typefully linking');
    }
    if (imageId === undefined) {
      images.splice(targetIndex, 1);
    } else {
      const { contentType, data, sha256 } = await loadPromotionImage(imageId);
      const image = { publicImageId: imageId, contentType, size: data.length, sha256, attachedAt: now, attachedBy: actor.id };
      if (targetIndex === -1) images.push(image);
      else images[targetIndex] = image;
    }
    const next: PromoUnit = {
      ...unit,
      images,
      version: unit.version + 1,
      updatedAt: now,
      updatedBy: actor.id,
    };
    await putUnit(client, next);
    return json(200, { unit: next });
  }
  const mediaMatch = /^\/units\/([^/]+)\/(media|media\/upload-url|published)$/.exec(rest);
  if (mediaMatch) return mediaRoute(decodeURIComponent(mediaMatch[1]), mediaMatch[2], method, client, actor, now, body);
  const correctionMatch = /^\/units\/([^/]+)\/corrections(?:\/([^/]+))?$/.exec(rest);
  if (correctionMatch) {
    const id = decodeURIComponent(correctionMatch[1]);
    const rawCorrectionId = correctionMatch[2] ? decodeURIComponent(correctionMatch[2]) : undefined;
    const resolveCorrectionId = (unit: PromoUnit, cid: string): string => {
      const list = unit.corrections || [];
      if (list.some((item) => item.id === cid)) return cid;
      if (/^[0-9a-f-]{6,}$/i.test(cid)) {
        const matches = list.filter((item) => item.id.startsWith(cid));
        if (matches.length === 1) return matches[0].id;
        if (matches.length > 1) {
          throw new PromotionError(409, 'ambiguous_correction_id', `Correction prefix ${cid} matches ${matches.length} notes`);
        }
      }
      return cid;
    };
    if (!rawCorrectionId && method === 'GET') {
      const unit = await requireUnit(client, id);
      return json(200, { corrections: unit.corrections || [] });
    }
    if (!rawCorrectionId && method === 'POST') {
      const payload = body();
      const unit = await requireUnit(client, id, payload.version);
      const { unit: next, correction } = addCorrection(unit, payload, actor, now, randomUUID());
      await putUnit(client, next);
      return json(201, { unit: next, correction });
    }
    if (rawCorrectionId && method === 'PATCH') {
      const payload = body();
      const unit = await requireUnit(client, id, payload.version);
      const { unit: next, correction } = updateCorrection(unit, resolveCorrectionId(unit, rawCorrectionId), payload, actor, now);
      await putUnit(client, next);
      return json(200, { unit: next, correction });
    }
    if (rawCorrectionId && method === 'DELETE') {
      const unit = await requireUnit(client, id, query.version);
      const targetId = resolveCorrectionId(unit, rawCorrectionId);
      const next = deleteCorrection(unit, targetId, actor, now);
      await putUnit(client, next);
      return json(200, { unit: next, deleted: targetId });
    }
    return json(405, { error: 'Method not allowed' });
  }
  const unitMatch = /^\/units\/([^/]+)(\/approve|\/reject|\/request-changes|\/reopen|\/sync|\/comments|\/slop-score|\/slop-recalculate|\/restore|\/attach-occasion|\/typefully\/resolve)?$/.exec(rest);
  if (unitMatch) {
    const id = decodeURIComponent(unitMatch[1]);
    const action = unitMatch[2];
    if (!action && method === 'GET') return json(200, { unit: await requireUnit(client, id) });
    if (action === '/comments' && method === 'GET') {
      const unit = await requireUnit(client, id);
      return json(200, { comments: unit.comments || [] });
    }
    if (!action && method === 'PATCH') {
      const payload = body();
      const unit = await requireUnit(client, id, payload.version ?? '');
      if (payload.status !== undefined) {
        throw new PromotionError(400, 'status_not_patchable', 'Change status with approve, reject, request-changes or sync');
      }
      return saveEdit(client, unit, patchUnit(unit, payload, actor, now, undefined, await loadProvenanceCatalog(client)), actor, event, now, typefully, 'edit');
    }
    if (action === '/restore' && method === 'POST') {
      const payload = body();
      const unit = await requireUnit(client, id, payload.version);
      return saveEdit(client, unit, restoreUnit(unit, payload.n, actor, now, await loadProvenanceCatalog(client)), actor, event, now, typefully, 'restore');
    }
    if (!action && method === 'DELETE') {
      const unit = await requireUnit(client, id, query.version ?? '');
      if (typefully && managedTypefully(unit)) {
        if (unit.status === 'scheduled' || unit.status === 'published' || unit.typefully?.scheduledAt || unit.typefully?.publishedAt) {
          throw new PromotionError(409, 'typefully_delete_locked', 'Remove the Typefully schedule before deleting this unit');
        }
        if (!isPromotionOwner(actor, event)) {
          throw new PromotionError(403, 'promotion_owner_required', 'An owner must delete a Typefully-managed unit');
        }
        await withUnitSyncLease(client, unit, async (lease) => {
          await (await typefully()).remove(unit.typefully!);
          await deleteUnit(client, unit.id, unit.version, lease);
        });
      } else {
        await deleteUnit(client, unit.id, unit.version);
      }
      return json(200, { deleted: unit.id });
    }
    if (action && method === 'POST') {
      const payload = body();
      if (action === '/comments') {
        const unit = await requireUnit(client, id, payload.version);
        const { unit: next, comment } = addComment(unit, payload.body, actor, now, randomUUID());
        const log = await feedbackLog(client, unit, {
          kind: 'comment', actor, owner: isPromotionOwner(actor, event), now, note: comment.body, commentId: comment.id,
        });
        await putUnit(client, next, undefined, log(next));
        return json(201, { unit: next, comment });
      }
      if (action === '/sync') {
        const unit = await requireUnit(client, id, payload.version);
        const next = syncUnit(unit, payload, actor, now);
        await putUnit(client, next);
        return json(200, { unit: next });
      }
      if (action === '/slop-score') {
        const unit = await requireUnit(client, id, payload.version);
        const next = recordSlopScore(unit, payload, actor, now, await loadProvenanceCatalog(client));
        await putUnit(client, next);
        return json(200, { unit: next });
      }
      if (action === '/slop-recalculate') {
        if (!isPromotionOwner(actor, event)) {
          return json(403, {
            error: `Only an owner (${OWNER_IDENTITIES_LABEL}, signed in personally) can recalculate a slop score.`,
            code: 'promotion_owner_required',
          });
        }
        const unit = await requireUnit(client, id, payload.version);
        const text = scoreTextForUnit(unit);
        if (!text) throw new PromotionError(400, 'no_copy', 'This unit has no copy to score yet');
        if (isNonEnglishText(text)) {
          return json(422, {
            error: 'This copy is not English, so the English-only slop model cannot score it',
            code: 'non_english',
          });
        }
        const scorer = slopScorerConfig();
        if (!scorer) {
          return json(503, {
            error: 'Score unavailable: the slop scorer is not configured',
            code: 'slop_scorer_unavailable',
          });
        }
        let scored;
        try {
          scored = await scoreViaService(text, scorer);
        } catch (error) {
          if (error instanceof SlopScorerError) {
            const status = error.code === 'rejected' ? 422 : 503;
            return json(status, {
              error: status === 503 ? `Score unavailable: ${error.message}` : error.message,
              code: status === 503 ? 'slop_scorer_unavailable' : 'slop_scorer_rejected',
            });
          }
          throw error;
        }
        const next = recordSlopScore(
          unit,
          {
            score: scored.score,
            meanScore: scored.meanScore,
            band: scored.band,
            threshold: scored.threshold,
            pass: scored.pass,
            hardTells: scored.hardTells,
            softTells: scored.softTells,
            textHash: copyTextHash(unit),
          },
          actor,
          now,
          await loadProvenanceCatalog(client),
        );
        await putUnit(client, next);
        return json(200, { unit: next });
      }
      if (action === '/attach-occasion') {
        const unit = await requireUnit(client, id, payload.version);
        const occasionKey = typeof payload.occasionKey === 'string' ? payload.occasionKey.trim() : '';
        if (!isOccasionKey(occasionKey)) {
          throw new PromotionError(400, 'invalid_occasion', 'occasionKey must be card:<id>, podcast-episode:<id> or standalone:<id>');
        }
        const records = await loadPromotion(client);
        await assertOccasion(client, occasionKey, records);
        const next = attachOccasion(unit, occasionKey, actor, now);
        await putUnit(client, next);
        return json(200, { unit: next });
      }
      if (action === '/typefully/resolve') {
        if (!isPromotionOwner(actor, event)) {
          return json(403, {
            error: `Only an owner (${OWNER_IDENTITIES_LABEL}, signed in personally) can resolve Typefully conflicts.`,
            code: 'promotion_owner_required',
          });
        }
        const resolution = payload.resolution as TypefullyConflictResolution;
        if (resolution !== 'keep-dataops' && resolution !== 'take-typefully' && resolution !== 'unlink') {
          throw new PromotionError(400, 'invalid_resolution', 'resolution must be keep-dataops, take-typefully or unlink');
        }
        const unit = await requireUnit(client, id, payload.version);
        if (resolution === 'unlink') {
          const saved = resolveTypefullyConflict(unit, null, 'unlink', actor, now);
          await putUnit(client, saved);
          return json(200, { unit: saved });
        }
        if (!typefully) {
          throw new PromotionError(503, 'typefully_credentials_missing', 'Typefully integration is unavailable');
        }
        const draftId = unit.typefully?.draftId;
        const setId = unit.typefully?.socialSetId || typefullySet(unit.channel);
        if (!draftId || !setId) {
          throw new PromotionError(409, 'not_linked', 'Unit is not linked to a Typefully draft');
        }
        const remote = await typefully();
        const record = await remote.getDraft(setId, draftId);
        if (!record) {
          throw new PromotionError(409, 'typefully_draft_missing', `Typefully draft ${draftId} is missing; choose unlink instead`);
        }
        const posts = draftPosts(record);
        const platforms = orderPlatforms(Object.keys(posts));
        const remoteBody = Object.keys(posts).length ? composeCopy(posts) : String(record.preview || '').trim();
        const berlin = utcToBerlinDateTime(record.scheduled_date);
        const remoteStatus = normalizeRemoteStatus(record.status);
        if (resolution === 'take-typefully') {
          const saved = resolveTypefullyConflict(
            unit,
            {
              platforms: platforms.length ? platforms : unitPlatforms(unit),
              body: remoteBody,
              copyHashes: platformHashes(posts),
              scheduledAt: record.scheduled_date ?? null,
              publishedAt: record.published_at ?? null,
              remoteStatus,
              remoteUpdatedAt: record.updated_at || undefined,
              url: extractDraftUrl(record),
              publishedUrls: extractPublishedUrls(record),
              plannedDate: berlin?.plannedDate,
              plannedTime: berlin?.plannedTime,
            },
            'take-typefully',
            actor,
            now,
          );
          await putUnit(client, saved);
          return json(200, { unit: saved });
        }
        // keep-dataops: push DataOps copy & schedule to Typefully
        if (record.status === 'published') {
          throw new PromotionError(409, 'typefully_already_published', 'Typefully draft is already published and cannot be overwritten; choose take-typefully');
        }
        const alreadyPublished = extractPublishedUrls(record) || unit.typefully?.publishedUrls;
        const publishedPlatforms = Object.keys(alreadyPublished || {});
        if (publishedPlatforms.length > 0) {
          const unresolved = unitPlatforms(unit).filter((p) => !alreadyPublished?.[p]);
          throw new PromotionError(
            409,
            'typefully_partial_delivery',
            `Typefully draft already published on ${publishedPlatforms.join(', ')}; refusing to repost.${unresolved.length ? ` Retry only unresolved platforms (${unresolved.join(', ')}) explicitly.` : ''}`,
          );
        }
        return withUnitSyncLease(client, unit, async (lease) => {
          const at = (unit.status === 'approved' || unit.status === 'scheduled') && !unit.blockedBy
            ? typefullySchedule(unit, now)
            : null;
          const desired = unitPlatforms(unit);
          const removed = Object.keys(posts).filter((p) => !desired.includes(p as any));
          const updatedLink = await remote.update(
            { ...unit.typefully!, socialSetId: setId, draftId, managedDraftId: draftId },
            at,
            unit.body ? unit : undefined,
            removed,
            [],
          );
          const saved = resolveTypefullyConflict(
            unit,
            {
              platforms: desired,
              body: unit.body || '',
              copyHashes: updatedLink.copyHashes || {},
              scheduledAt: updatedLink.scheduledAt ?? null,
              remoteStatus: updatedLink.remoteStatus,
              remoteUpdatedAt: updatedLink.remoteUpdatedAt,
              url: updatedLink.url,
            },
            'keep-dataops',
            actor,
            now,
          );
          const withStatus: PromoUnit = {
            ...saved,
            ...(at ? { status: 'scheduled' as const } : unit.status === 'scheduled' ? { status: 'approved' as const } : {}),
          };
          await putUnit(client, withStatus, lease);
          return json(200, { unit: withStatus });
        });
      }
      if (!isPromotionOwner(actor, event)) {
        return json(403, {
          error: `Only an owner (${OWNER_IDENTITIES_LABEL}, signed in personally) can approve, reject, request changes on or reopen promo units.`,
          code: 'promotion_owner_required',
        });
      }
      const unit = await requireUnit(client, id, payload.version ?? '');
      const note = typeof payload.note === 'string' && payload.note.trim() ? payload.note.trim().slice(0, 1000) : undefined;
      const approvalMark = payload.approval !== undefined ? approvalMarkInput(payload.approval) : undefined;
      const approvalRef = typeof payload.approvalRef === 'string' && payload.approvalRef.trim() ? payload.approvalRef.trim().slice(0, 200) : undefined;
      const approvedBy = typeof payload.approvedBy === 'string' && payload.approvedBy.trim() ? payload.approvedBy.trim().slice(0, 200) : undefined;
      const commentId = randomUUID();
      const next = action === '/approve'
        ? approveUnit(unit, actor, now, note, { mark: approvalMark, ref: approvalRef, approvedBy }, approvalMark === 'automatic' ? await loadProvenanceCatalog(client) : undefined)
        : action === '/reject'
          ? rejectUnit(unit, actor, now, note, commentId)
          : action === '/reopen'
            ? reopenUnit(unit, actor, now)
            : requestChanges(unit, payload.body, actor, now, commentId);
      const kind = ({ '/approve': 'approval', '/reject': 'rejection', '/reopen': 'reopen' } as const)[action as string] || 'change-request';
      const left = next.comments?.find((item) => item.id === commentId);
      const log = await feedbackLog(client, unit, {
        kind, actor, owner: true, now, note: kind === 'change-request' ? left?.body : note, commentId: left?.id,
      });
      // Typefully may already have it queued. A draft DataOps manages is
      // unscheduled below, like a change request; anything else stays put.
      if (action === '/reopen' && (unit.status === 'scheduled' || unit.typefully?.scheduledAt) && !(typefully && managedTypefully(unit))) {
        throw new PromotionError(409, 'typefully_scheduled', 'Typefully has this post queued; remove the schedule in Typefully first');
      }
      if (typefully && action === '/approve') {
        const saved = await saveOutbound(client, unit, next, now, typefully, true, log);
        if (effectiveScheduleMode(saved) === 'dataops-auto') {
          await reconcileAutoDispatch(client, { now, unitIds: [saved.id] });
          const refreshed = (await getUnit(client, saved.id)) || saved;
          return json(200, { unit: refreshed });
        }
        return json(200, { unit: saved });
      }
      if (action === '/approve' && effectiveScheduleMode(next) === 'dataops-auto') {
        await putUnit(client, next, undefined, log(next));
        await reconcileAutoDispatch(client, { now, unitIds: [next.id] });
        const refreshed = (await getUnit(client, next.id)) || next;
        return json(200, { unit: refreshed });
      }
      if (typefully && managedTypefully(unit)) {
        return withUnitSyncLease(client, unit, async (lease) => {
          const link = await (await typefully()).update(unit.typefully!, null);
          const saved = { ...next, typefully: link };
          await putUnit(client, saved, lease, log(saved));
          return json(200, { unit: saved });
        });
      }
      await putUnit(client, next, undefined, log(next));
      return json(200, { unit: next });
    }
    return json(405, { error: 'Method not allowed' });
  }

  // ── Import ───────────────────────────────────────────────────
  if (rest === '/import' && method === 'POST') {
    const payload = body();
    const dryRun = payload.dryRun === true;
    const records = await loadPromotion(client);
    const refToKey = new Map<string, string>();
    const occasionWrites: PromoOccasion[] = [];
    const problems: string[] = [];
    for (const [index, raw] of ((payload.occasions || []) as Dict[]).entries()) {
      try {
        const existing = raw.key ? records.occasions.find((item) => item.key === raw.key) : raw.ref
          ? records.occasions.find((item) => item.notes?.includes(`import-ref:${raw.ref}`) && item.key.startsWith('standalone:'))
          : undefined;
        const key = raw.key ? String(raw.key) : existing?.key || `standalone:${randomUUID()}`;
        if (!isOccasionKey(key)) throw new PromotionError(400, 'invalid_occasion', `Occasion key ${key} is invalid`);
        if (raw.ref) refToKey.set(String(raw.ref), key);
        if (!key.startsWith('standalone:') && !(await occasionDate(client, key, records)).exists) {
          throw new PromotionError(404, 'unknown_occasion', `Occasion ${key} does not exist`);
        }
        const fields = { ...raw };
        delete fields.key;
        delete fields.ref;
        if (raw.ref && key.startsWith('standalone:')) fields.notes = [raw.notes, `import-ref:${raw.ref}`].filter(Boolean).join('\n');
        occasionWrites.push(occasionInput(key, fields, existing || null, actor, now));
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        problems.push(`occasions[${index}]: ${error.message}`);
      }
    }
    const unitWrites: PromoUnit[] = [];
    for (const [index, raw] of ((payload.units || []) as Dict[]).entries()) {
      try {
        const occasionKey = raw.occasionKey || (raw.occasionRef ? refToKey.get(String(raw.occasionRef)) : undefined);
        if (!occasionKey) throw new PromotionError(400, 'unknown_occasion', `occasionRef ${raw.occasionRef} is not defined in this import`);
        const input = unitInput({ ...raw, occasionKey });
        const existingKeys = unitOccasions(input).filter((key) => !occasionWrites.some((item) => item.key === key));
        await Promise.all(existingKeys.map((key) => assertOccasion(client, key, records)));
        const unit = importedUnit(randomUUID(), input, raw, actor, now);
        const draftId = unit.typefully?.draftId;
        if (draftId && [...records.units, ...unitWrites].some((item) => item.typefully?.draftId === draftId)) {
          throw new PromotionError(409, 'duplicate', `Typefully draft ${draftId} is already imported`);
        }
        unitWrites.push(unit);
      } catch (error) {
        if (!(error instanceof PromotionError)) throw error;
        problems.push(`units[${index}]: ${error.message}`);
      }
    }
    if (problems.length) return json(400, { error: 'The import has problems; nothing was written', code: 'import_invalid', problems });
    if (!dryRun) {
      for (const occasion of occasionWrites) await putOccasion(client, occasion);
      for (const unit of unitWrites) await putUnit(client, unit);
    }
    const preview = dryRun ? {
      occasions: occasionWrites.map(({ key, title, date, kind, version }) => ({ key, title, date, kind, action: version === 1 ? 'create' : 'update' })),
      units: unitWrites.map(({ occasionKey, covers, channel, title, plannedDate, plannedTime, status, blockedBy, target, format, typefully }) => ({
        occasionKey, covers, channel, title, plannedDate, plannedTime, status, blockedBy, target, format, typefully,
      })),
    } : undefined;
    return json(dryRun ? 200 : 201, { dryRun, occasions: occasionWrites.length, units: unitWrites.length, occasionKeys: Object.fromEntries(refToKey), preview });
  }

  // ── Playbooks ────────────────────────────────────────────────
  if (rest === '/playbooks' && method === 'GET') {
    const records = await loadPromotion(client);
    return json(200, { playbooks: records.playbooks.sort((a, b) => a.id.localeCompare(b.id)) });
  }
  const playbookMatch = /^\/playbooks\/([^/]+)$/.exec(rest);
  if (playbookMatch) {
    const id = decodeURIComponent(playbookMatch[1]);
    const current = await getPlaybook(client, id);
    if (method === 'GET') {
      if (!current) throw notFound(`Playbook ${id}`);
      return json(200, { playbook: current });
    }
    if (method === 'PUT') {
      const payload = body();
      if (current && payload.version !== undefined && versionOf(payload.version) !== current.version) {
        throw new PromotionError(409, 'version_conflict', `Playbook ${id} is at version ${current.version}`);
      }
      const next = playbookInput(id, payload, current, now);
      await putPlaybook(client, next);
      return json(current ? 200 : 201, { playbook: next });
    }
    if (method === 'DELETE') {
      if (!current) throw notFound(`Playbook ${id}`);
      await deletePlaybook(client, id, versionOf(query.version));
      return json(200, { deleted: id });
    }
    return json(405, { error: 'Method not allowed' });
  }
  return json(404, { error: 'Not found' });
}

/**
 * Promotion plan API (docs/promotion-plan.md).
 *
 *   GET    /api/promotion/plan?from&to           occasions, units, coverage gaps
 *   GET    /api/promotion/queue                  approved units not yet scheduled
 *   GET    /api/promotion/requests               changes-requested units, oldest request first
 *   GET    /api/promotion/channels               channel vocabulary
 *   PUT    /api/promotion/occasions/{key}        create/update an occasion record
 *   DELETE /api/promotion/occasions/{key}?version
 *   POST   /api/promotion/occasions/{key}/apply-playbook {playbookId}
 *   GET    /api/promotion/units?occasion&status&channel&from&to   list units
 *   POST   /api/promotion/units                  create a unit
 *   GET    /api/promotion/units/{id}
 *   PATCH  /api/promotion/units/{id}             {version, ...fields}
 *   DELETE /api/promotion/units/{id}?version
 *   POST   /api/promotion/units/{id}/approve     owner only {version, note?}
 *   POST   /api/promotion/units/{id}/reject      owner only {version, note?}
 *   POST   /api/promotion/units/{id}/request-changes owner only {version, body}
 *   POST   /api/promotion/units/{id}/sync        {version?, typefully?, status?, externalUrl?}
 *   POST   /api/promotion/units/{id}/slop-score  {version?, score, threshold?, pass?, band?, hardTells?, softTells?, flaggedPhrases?, textHash?}
 *   POST   /api/promotion/units/copy             {unitIds? | fromOccasion, toOccasion}
 *   POST   /api/promotion/sync                   {records: [{unitId | typefully.draftId, ...}]}
 *   POST   /api/promotion/import                 {occasions, units, dryRun?}
 *   GET    /api/promotion/playbooks, PUT/DELETE /api/promotion/playbooks/{id}
 *
 * Approval can schedule drafts owned by DataOps. Sync also records externally managed drafts.
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getTask } from '../db/tasks';
import { headerValue } from '../httpHeaders';
import { noStoreJson as json, parseJsonEvent as parseBody } from '../http';
import { resolveInteractiveActor, type VerifiedActor } from '../identity/actor';
import { isOwnerEmail, OWNER_IDENTITIES_LABEL } from '../identity/operatingIdentities';
import type { LambdaEvent, LambdaResponse } from '../types';
import {
  PROMO_CHANNELS,
  PromotionError,
  addComment,
  approveUnit,
  copyInput,
  copyTextHash,
  importedUnit,
  isOccasionKey,
  newUnit,
  occasionInput,
  patchUnit,
  playbookInput,
  playbookRef,
  playbookStepInput,
  recordSlopScore,
  rejectUnit,
  requestChanges,
  requireDate,
  retroLinkUnit,
  syncUnit,
  unitInput,
  unitOccasions,
  type PromoOccasion,
  type PromoUnit,
} from '../promotion/model';
import { buildPlan, occasionDate } from '../promotion/plan';
import {
  TYPEFULLY_SOCIAL_SETS,
  managedTypefully,
  openTypefully,
  planTypefullyRetroLink,
  typefullySchedule,
  typefullyTarget,
  type TypefullyDraftRecord,
} from '../promotion/typefully';
import {
  deleteOccasion,
  deletePlaybook,
  deleteUnit,
  getOccasion,
  getPlaybook,
  getUnit,
  loadPromotion,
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

async function requireUnit(client: DynamoDBDocumentClient, id: string, version?: unknown): Promise<PromoUnit> {
  const unit = await getUnit(client, id);
  if (!unit) throw notFound(`Promo unit ${id}`);
  if (version !== undefined && unit.version !== versionOf(version)) {
    throw new PromotionError(409, 'version_conflict', `Promo unit ${id} is at version ${unit.version}; reload and try again`);
  }
  return unit;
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
  const link = unit.typefully;
  return !managedTypefully(unit) && Boolean(link?.draftId || link?.scheduledAt || link?.postId || link?.publishedAt);
}

async function saveOutbound(
  client: DynamoDBDocumentClient,
  current: PromoUnit,
  next: PromoUnit,
  now: string,
  connect: typeof openTypefully,
  sendCopy = true,
): Promise<PromoUnit> {
  const target = typefullyTarget(next.channel);
  const managed = managedTypefully(current);
  const linked = current.typefully;
  if (!target || hasExternalDraft(current)) {
    await putUnit(client, next);
    return next;
  }
  if (!managed && (!next.body || next.blockedBy)) {
    await putUnit(client, next);
    return next;
  }
  const [setId, platforms] = target;
  const at = !next.blockedBy && (next.body || (managed && !sendCopy)) ? typefullySchedule(next, now) : null;
  return withUnitSyncLease(client, current, async (lease, saveLink) => {
    const remote = await connect();
    let link = managed ? linked! : await remote.create(next, setId, platforms);
    if (!managed) await saveLink(link);
    if (at || managed) link = await remote.update(link, at, sendCopy && next.body ? next : undefined, platforms);
    const saved: PromoUnit = { ...next, typefully: link, status: at ? 'scheduled' : 'approved' };
    await putUnit(client, saved, lease);
    return saved;
  });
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
    const plan = await buildPlan(client, { from, to });
    return json(200, { ...plan, viewer: { owner: isPromotionOwner(actor, event) } });
  }
  if (rest === '/channels' && method === 'GET') return json(200, { channels: PROMO_CHANNELS });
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
  if (rest === '/queue' && method === 'GET') {
    const records = await loadPromotion(client);
    const units = records.units
      .filter((unit) => unit.status === 'approved' && !unit.blockedBy)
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
    const units = (await loadPromotion(client)).units
      .filter((unit) => !query.occasion || unitOccasions(unit).includes(query.occasion))
      .filter((unit) => !query.status || unit.status === query.status)
      .filter((unit) => !query.channel || unit.channel === query.channel)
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
    const rawSets = payload?.socialSetIds;
    const socialSetIds: string[] = rawSets === undefined
      ? [...TYPEFULLY_SOCIAL_SETS]
      : Array.isArray(rawSets) && rawSets.length > 0 && rawSets.every((s) => typeof s === 'string' && /^\d+$/.test(s.trim()))
        ? rawSets.map((s) => s.trim())
        : (() => { throw new PromotionError(400, 'invalid_body', 'socialSetIds must be a non-empty list of numeric set IDs'); })();

    const records = await loadPromotion(client);
    const remote = await typefully();
    const draftsBySet: Array<{ socialSetId: string; drafts: TypefullyDraftRecord[] }> = [];
    const extraUnmatched: Array<{ socialSetId: string; draftId: string; draftTitle: string; draftStatus: string; scheduledDate: string | null; reason: string }> = [];

    for (const setId of socialSetIds) {
      const seen = new Map<string, TypefullyDraftRecord>();
      for (const status of ['draft', 'scheduled'] as const) {
        const list = await remote.listDrafts(setId, status);
        for (const item of list) seen.set(String(item.id), item);
      }
      // Also verify any DataOps units already linked to this set whose draft wasn't in draft/scheduled (e.g. published)
      for (const unit of records.units) {
        const draftId = unit.typefully?.draftId;
        const unitSet = unit.typefully?.socialSetId || typefullyTarget(unit.channel)?.[0];
        if (!draftId || unitSet !== setId || seen.has(draftId)) continue;
        const fetched = await remote.getDraft(setId, draftId);
        if (fetched) {
          seen.set(String(fetched.id), fetched);
        } else {
          extraUnmatched.push({
            socialSetId: setId,
            draftId,
            draftTitle: unit.title,
            draftStatus: 'missing',
            scheduledDate: unit.typefully?.scheduledAt ?? null,
            reason: 'draft_not_found_in_typefully',
          });
        }
      }
      // Ensure unlinked drafts have platform post texts for copy matching
      const linkedIds = new Set(records.units.map((u) => u.typefully?.draftId).filter(Boolean));
      const drafts: TypefullyDraftRecord[] = [];
      for (const item of seen.values()) {
        if (!linkedIds.has(String(item.id)) && !item.platforms) {
          const detail = await remote.getDraft(setId, String(item.id));
          drafts.push(detail || item);
        } else {
          drafts.push(item);
        }
      }
      draftsBySet.push({ socialSetId: setId, drafts });
    }

    const plan = planTypefullyRetroLink(records.units, draftsBySet);
    const unmatched = [...plan.unmatched, ...extraUnmatched];
    let applied = 0;
    if (!dryRun) {
      for (const item of plan.matched) {
        const current = records.units.find((u) => u.id === item.unitId);
        if (!current) continue;
        const updated = retroLinkUnit(current, item.socialSetId, item.draftId, actor, now);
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
  const unitMatch = /^\/units\/([^/]+)(\/approve|\/reject|\/request-changes|\/sync|\/comments|\/slop-score)?$/.exec(rest);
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
      const next = patchUnit(unit, payload, actor, now);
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
        const copyChanged = copyTextHash(unit) !== copyTextHash(next);
        const timingChanged = unit.plannedDate !== next.plannedDate || unit.plannedTime !== next.plannedTime;
        const blockerChanged = unit.blockedBy !== next.blockedBy;
        const approved = unit.status === 'approved' || unit.status === 'scheduled';
        const owner = isPromotionOwner(actor, event);
        if (managed && approved && (copyChanged || timingChanged || blockerChanged) && !owner) {
          throw new PromotionError(403, 'promotion_owner_required', 'An owner must change the copy, time or blocker on a Typefully-managed unit');
        }
        if (owner && approved && (copyChanged || (managed && (timingChanged || blockerChanged))) &&
            typefullyTarget(next.channel) && !hasExternalDraft(unit)) {
          const approval = copyChanged ? { mode: 'manual' as const, by: actor.id, at: now } : unit.approval;
          return json(200, { unit: await saveOutbound(client, unit, { ...next, status: 'approved', approval }, now, typefully, copyChanged) });
        }
      }
      await putUnit(client, next);
      return json(200, { unit: next });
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
        await putUnit(client, next);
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
        const next = recordSlopScore(unit, payload, actor, now);
        await putUnit(client, next);
        return json(200, { unit: next });
      }
      if (!isPromotionOwner(actor, event)) {
        return json(403, {
          error: `Only an owner (${OWNER_IDENTITIES_LABEL}, signed in personally) can approve, reject or request changes on promo units.`,
          code: 'promotion_owner_required',
        });
      }
      const unit = await requireUnit(client, id, payload.version ?? '');
      const note = typeof payload.note === 'string' && payload.note.trim() ? payload.note.trim().slice(0, 1000) : undefined;
      const next = action === '/approve'
        ? approveUnit(unit, actor, now, note)
        : action === '/reject'
          ? rejectUnit(unit, actor, now, note)
          : requestChanges(unit, payload.body, actor, now, randomUUID());
      if (typefully && action === '/approve') {
        return json(200, { unit: await saveOutbound(client, unit, next, now, typefully) });
      }
      if (typefully && managedTypefully(unit)) {
        return withUnitSyncLease(client, unit, async (lease) => {
          const link = await (await typefully()).update(unit.typefully!, null);
          const saved = { ...next, typefully: link };
          await putUnit(client, saved, lease);
          return json(200, { unit: saved });
        });
      }
      await putUnit(client, next);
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
      units: unitWrites.map(({ occasionKey, covers, channel, title, plannedDate, plannedTime, status, blockedBy, typefully }) => ({
        occasionKey, covers, channel, title, plannedDate, plannedTime, status, blockedBy, typefully,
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

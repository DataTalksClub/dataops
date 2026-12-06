import { civilToUtc } from '../relativeDates';
import { readRuntimeSecret } from '../secrets/reader';
import { composeCopy, platformHashes, platformPosts } from './platformCopy';
import { PromotionError, type PromoChannel, type PromoTypefully, type PromoUnit } from './model';
import { THREAD_LIMITS, TYPEFULLY_CHANNELS, TYPEFULLY_PLATFORMS, isTypefullyPlatform, orderPlatforms, type TypefullyPlatform } from './platforms';

export const TYPEFULLY_SOCIAL_SETS = ['188312', '182343'] as const;

/** The Typefully social set a channel posts through, or undefined. */
export const typefullySet = (channel: PromoChannel): string | undefined => TYPEFULLY_CHANNELS[channel]?.socialSetId;

/** The platforms a unit of a Typefully channel goes to. */
export const unitPlatforms = (unit: Pick<PromoUnit, 'platforms'>): TypefullyPlatform[] => unit.platforms || [];

/** Characters per post where a platform of this channel cuts the shared text into a thread. */
export const postLimits = (channel: PromoChannel): Partial<Record<string, number>> =>
  ({ ...THREAD_LIMITS, ...(TYPEFULLY_CHANNELS[channel]?.postLimits || {}) });

/** What each platform of the unit posts. Throws a 409 for copy that cannot be split safely. */
export function unitPosts(unit: PromoUnit): Record<string, string[]> {
  if (!unitPlatforms(unit).length) throw new PromotionError(409, 'no_platforms', `Promo unit ${unit.id} has no platforms to post to`);
  return platformPosts(unit.body || '', unitPlatforms(unit), postLimits(unit.channel));
}

/** Inbound sync can replace the linked ID without granting write access to the replacement. */
export function managedTypefully(unit: PromoUnit): boolean {
  const draft = unit.typefully;
  return Boolean(draft?.draftId && draft.draftId === draft.managedDraftId && draft.socialSetId === typefullySet(unit.channel));
}

/** The posts of each platform enabled on a draft (Typefully's own platform keys only). */
export function draftPosts(record: TypefullyDraftRecord): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const [platform, value] of Object.entries(record.platforms || {})) {
    if (!isTypefullyPlatform(platform) || !value?.enabled) continue;
    out[platform] = (value.posts || []).map((post) => String(post?.text || '').trim()).filter(Boolean);
  }
  return out;
}

/** Enabled platforms Typefully has that DataOps does not model (x_article and anything new). */
export function unknownDraftPlatforms(record: TypefullyDraftRecord): string[] {
  return Object.entries(record.platforms || {})
    .filter(([platform, value]) => value?.enabled && !(TYPEFULLY_PLATFORMS as readonly string[]).includes(platform))
    .map(([platform]) => platform);
}

/**
 * What linking or refreshing from a draft writes into the unit: the draft's
 * enabled platforms always; its per-platform texts (as the body) when the
 * draft holds the copy that goes out, that is when the unit is approved,
 * scheduled or published, or `takeCopy` says so. A draft or a post with
 * changes requested keeps its DataOps copy, which approving sends.
 */
export function draftImport(unit: PromoUnit, record: TypefullyDraftRecord, takeCopy = false): Pick<PromoUnit, 'platforms' | 'body'> & {
  copyHashes: Record<string, string>;
} {
  const posts = draftPosts(record);
  const platforms = orderPlatforms(Object.keys(posts));
  const unknown = unknownDraftPlatforms(record);
  if (unknown.length) {
    throw new PromotionError(409, 'typefully_platform_unsupported', `Typefully draft ${record.id} posts to ${unknown.join(', ')}, which DataOps cannot carry`);
  }
  if (!platforms.length || platforms.some((platform) => !posts[platform].length)) {
    throw new PromotionError(409, 'typefully_draft_empty', `Typefully draft ${record.id} has no text on an enabled platform`);
  }
  const live = takeCopy || unit.status === 'approved' || unit.status === 'scheduled' || unit.status === 'published';
  return { platforms, body: live ? composeCopy(posts) : unit.body, copyHashes: platformHashes(posts) };
}

const berlinClock = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function typefullySchedule(unit: PromoUnit, now: string): string | null {
  if (!unit.plannedTime) return null;
  const at = civilToUtc(unit.plannedDate, unit.plannedTime, 'Europe/Berlin');
  if (berlinClock.format(new Date(at)) !== `${unit.plannedDate} ${unit.plannedTime}` ||
      berlinClock.format(new Date(Date.parse(at) - 3600000)) === `${unit.plannedDate} ${unit.plannedTime}`) {
    throw new PromotionError(400, 'invalid_typefully_time', 'Choose an unambiguous Berlin time outside the daylight-saving transition');
  }
  if (Date.parse(at) <= Date.parse(now)) {
    throw new PromotionError(409, 'typefully_time_passed', 'Choose a future planned time before scheduling in Typefully');
  }
  return at;
}

async function apiKey(): Promise<string> {
  if (process.env.TYPEFULLY_API_KEY?.trim()) return process.env.TYPEFULLY_API_KEY.trim();
  try {
    const key = await readRuntimeSecret('social.typefully-api-key');
    if (key?.trim()) return key.trim();
  } catch {
    // The portal response must never include credential values or SDK errors.
  }
  throw new PromotionError(503, 'typefully_credentials_missing', 'The Typefully API key is unavailable');
}

interface DraftResponse {
  id: number;
  status: string;
  scheduled_date?: string | null;
}

export interface TypefullyDraftRecord {
  id: number;
  status: string;
  draft_title?: string | null;
  scheduled_date?: string | null;
  preview?: string | null;
  platforms?: Record<string, { enabled?: boolean; posts?: Array<{ text?: string }> }>;
}

interface DraftListResponse {
  results: TypefullyDraftRecord[];
  count?: number;
  next?: string | null;
}

async function typefullyErrorDetail(result: Response): Promise<string> {
  try {
    const raw = (await result.text()).replace(/\s+/g, ' ').trim();
    return raw ? raw.slice(0, 500) : '';
  } catch {
    return '';
  }
}

export async function openTypefully() {
  const token = await apiKey();
  async function requestJson<T>(method: string, url: string, payload?: object): Promise<T> {
    try {
      const result = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (!result.ok) {
        const detail = await typefullyErrorDetail(result);
        throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} failed (HTTP ${result.status})${detail ? `: ${detail}` : ''}`);
      }
      return await result.json() as T;
    } catch (error) {
      if (error instanceof PromotionError) throw error;
      throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} failed`);
    }
  }

  async function draftRequest(method: string, setId: string, id?: string, payload?: object): Promise<DraftResponse | null> {
    const url = `https://api.typefully.com/v2/social-sets/${setId}/drafts${id ? `/${encodeURIComponent(id)}` : ''}`;
    try {
      const result = await fetch(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      if (method === 'DELETE' && (result.ok || result.status === 404)) return null;
      if (!result.ok) {
        const detail = await typefullyErrorDetail(result);
        throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} failed (HTTP ${result.status})${detail ? `: ${detail}` : ''}`);
      }
      const draft = await result.json() as DraftResponse;
      if (!Number.isSafeInteger(draft?.id) || draft.id < 1 || (id && String(draft.id) !== id)) {
        throw new Error('Invalid draft ID');
      }
      return draft;
    } catch (error) {
      if (error instanceof PromotionError) throw error;
      throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} could not confirm the draft`);
    }
  }

  /**
   * Every platform of the unit with its own posts (all but `skip`, the ones
   * Typefully already holds with the same words), plus `enabled: false` for
   * the platforms an owner took off this post (`removed`). Platforms neither
   * names are left alone: Typefully updates only the platforms a PATCH names.
   * When nothing changed on any platform, omit `platforms` so Typefully does
   * not reject an empty `platforms: {}` object with HTTP 422.
   */
  function copyPayload(unit: PromoUnit, removed: string[] = [], skip: string[] = []) {
    const posts = Object.fromEntries(Object.entries(unitPosts(unit)).filter(([platform]) => !skip.includes(platform)));
    const platforms = {
      ...Object.fromEntries(removed.map((platform) => [platform, { enabled: false }])),
      ...Object.fromEntries(Object.entries(posts).map(([platform, list]) => [platform, {
        enabled: true, posts: list.map((text) => ({ text })),
      }])),
    };
    return {
      payload: {
        draft_title: unit.title,
        ...(Object.keys(platforms).length ? { platforms } : {}),
      },
      copyHashes: platformHashes(posts),
    };
  }

  return {
    async listDrafts(setId: string, status?: string): Promise<TypefullyDraftRecord[]> {
      const records: TypefullyDraftRecord[] = [];
      let offset = 0;
      const limit = 50;
      const statusQuery = status ? `status=${encodeURIComponent(status)}&` : '';
      while (true) {
        const page = await requestJson<DraftListResponse>(
          'GET',
          `https://api.typefully.com/v2/social-sets/${encodeURIComponent(setId)}/drafts?${statusQuery}order_by=created_at&limit=${limit}&offset=${offset}`,
        );
        const batch = Array.isArray(page?.results) ? page.results : [];
        records.push(...batch);
        if (!page?.next || batch.length === 0 || (typeof page.count === 'number' && records.length >= page.count)) {
          break;
        }
        offset += limit;
      }
      return records;
    },
    async getDraft(setId: string, id: string): Promise<TypefullyDraftRecord | null> {
      const url = `https://api.typefully.com/v2/social-sets/${encodeURIComponent(setId)}/drafts/${encodeURIComponent(id)}?exclude_comment_markers=true`;
      try {
        const result = await fetch(url, {
          method: 'GET',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          redirect: 'error',
          signal: AbortSignal.timeout(8_000),
        });
        if (result.status === 404) return null;
        if (!result.ok) {
          const detail = await typefullyErrorDetail(result);
          throw new PromotionError(502, 'typefully_sync_failed', `Typefully GET failed (HTTP ${result.status})${detail ? `: ${detail}` : ''}`);
        }
        return await result.json() as TypefullyDraftRecord;
      } catch (error) {
        if (error instanceof PromotionError) throw error;
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully GET could not read the draft');
      }
    },
    async create(unit: PromoUnit, setId: string): Promise<PromoTypefully> {
      // Create inert, then persist its ID before making a scheduling request.
      const { payload, copyHashes } = copyPayload(unit);
      const draft = await draftRequest('POST', setId, undefined, payload);
      if (draft?.status !== 'draft' || draft.scheduled_date) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm an unscheduled draft');
      }
      const id = String(draft.id);
      return { socialSetId: setId, draftId: id, managedDraftId: id, syncedAt: new Date().toISOString(), copyHashes };
    },
    /** Reschedule, and with `unit` send its copy too (`removed`: platforms to switch off; `skip`: platforms left as they are). */
    async update(link: PromoTypefully, at: string | null, unit?: PromoUnit, removed: string[] = [], skip: string[] = []): Promise<PromoTypefully> {
      const copy = unit ? copyPayload(unit, removed, skip) : null;
      const draft = await draftRequest('PATCH', link.socialSetId!, link.draftId!, { ...(copy?.payload || {}), publish_at: at });
      if (!draft || (at ? draft.status !== 'scheduled' || Date.parse(draft.scheduled_date || '') !== Date.parse(at)
        : draft.status !== 'draft' || draft.scheduled_date)) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm the requested draft schedule');
      }
      const { scheduledAt: _previous, ...rest } = link;
      // The baseline covers every platform: the ones sent, and the skipped ones as the caller merged them.
      const copyHashes = copy ? { ...(link.copyHashes || {}), ...copy.copyHashes } : link.copyHashes;
      return { ...rest, ...(at ? { scheduledAt: at } : {}), ...(copyHashes ? { copyHashes } : {}), syncedAt: new Date().toISOString() };
    },
    async remove(link: PromoTypefully): Promise<void> {
      await draftRequest('DELETE', link.socialSetId!, link.draftId!);
    },
  };
}

export interface RetroLinkCandidate {
  unitId: string;
  title: string;
  channel: PromoChannel;
  plannedDate: string;
  status: string;
}

export interface RetroLinkMatch {
  socialSetId: string;
  draftId: string;
  draftTitle: string;
  draftStatus: string;
  scheduledDate: string | null;
  unitId: string;
  unitTitle: string;
  channel: PromoChannel;
  plannedDate: string;
  status: string;
  reason: 'existing_draft_id' | 'copy_match' | 'title_date_match';
}

export interface RetroLinkAmbiguous {
  socialSetId: string;
  draftId: string;
  draftTitle: string;
  draftStatus: string;
  scheduledDate: string | null;
  reason: string;
  candidates: RetroLinkCandidate[];
}

export interface RetroLinkUnmatched {
  socialSetId: string;
  draftId: string;
  draftTitle: string;
  draftStatus: string;
  scheduledDate: string | null;
  reason: string;
}

export interface RetroLinkAlreadyManaged {
  socialSetId: string;
  draftId: string;
  unitId: string;
  unitTitle: string;
  channel: PromoChannel;
}

export interface RetroLinkPlan {
  matched: RetroLinkMatch[];
  alreadyManaged: RetroLinkAlreadyManaged[];
  ambiguous: RetroLinkAmbiguous[];
  unmatched: RetroLinkUnmatched[];
}

function normalizeMatchText(value: string | null | undefined): string {
  return String(value || '').replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim().toLowerCase();
}

function enabledDraftPlatforms(draft: TypefullyDraftRecord): string[] {
  return Object.entries(draft.platforms || {})
    .filter(([, value]) => Boolean(value?.enabled))
    .map(([name]) => name);
}

function draftTextVariants(draft: TypefullyDraftRecord): string[] {
  const variants = new Set<string>();
  for (const platform of Object.values(draft.platforms || {})) {
    if (!platform?.enabled) continue;
    const texts = (platform.posts || []).map((post) => String(post?.text || '').trim()).filter(Boolean);
    if (texts.length) {
      variants.add(normalizeMatchText(texts.join('\n\n')));
      variants.add(normalizeMatchText(texts[0]));
    }
  }
  if (draft.preview) variants.add(normalizeMatchText(draft.preview));
  variants.delete('');
  return [...variants];
}

function draftBerlinDate(draft: TypefullyDraftRecord): string | null {
  if (!draft.scheduled_date) return null;
  const parsed = Date.parse(draft.scheduled_date);
  if (Number.isNaN(parsed)) return null;
  return berlinClock.format(new Date(parsed)).slice(0, 10);
}

/**
 * Pure matching planner for Typefully retro-link.
 * Never guesses on ambiguous or unmatched drafts.
 */
export function planTypefullyRetroLink(
  units: PromoUnit[],
  draftsBySet: Array<{ socialSetId: string; drafts: TypefullyDraftRecord[] }>,
): RetroLinkPlan {
  const matched: RetroLinkMatch[] = [];
  const alreadyManaged: RetroLinkAlreadyManaged[] = [];
  const ambiguous: RetroLinkAmbiguous[] = [];
  const unmatched: RetroLinkUnmatched[] = [];

  const toCandidate = (unit: PromoUnit): RetroLinkCandidate => ({
    unitId: unit.id,
    title: unit.title,
    channel: unit.channel,
    plannedDate: unit.plannedDate,
    status: unit.status,
  });

  const tentativeUnlinked: Array<{
    socialSetId: string;
    draft: TypefullyDraftRecord;
    unit: PromoUnit;
    reason: 'copy_match' | 'title_date_match';
  }> = [];

  for (const { socialSetId, drafts } of draftsBySet) {
    const unlinkedCandidates = units.filter(
      (unit) => typefullySet(unit.channel) === socialSetId && unit.status !== 'rejected' && !unit.typefully?.draftId,
    );

    for (const draft of drafts) {
      const draftId = String(draft.id);
      const draftTitle = String(draft.draft_title || '');
      const draftStatus = String(draft.status || '');
      const scheduledDate = draft.scheduled_date ?? null;

      // 1. Existing draftId link in DataOps
      const byDraftId = units.filter((unit) => unit.typefully?.draftId === draftId);
      if (byDraftId.length > 1) {
        ambiguous.push({
          socialSetId,
          draftId,
          draftTitle,
          draftStatus,
          scheduledDate,
          reason: 'duplicate_draft_id_in_dataops',
          candidates: byDraftId.map(toCandidate),
        });
        continue;
      }
      if (byDraftId.length === 1) {
        const unit = byDraftId[0];
        const expectedSet = typefullySet(unit.channel);
        if (!expectedSet || expectedSet !== socialSetId || (unit.typefully?.socialSetId && unit.typefully.socialSetId !== socialSetId)) {
          ambiguous.push({
            socialSetId,
            draftId,
            draftTitle,
            draftStatus,
            scheduledDate,
            reason: 'social_set_mismatch',
            candidates: [toCandidate(unit)],
          });
          continue;
        }
        if (unit.typefully?.managedDraftId === draftId && unit.typefully?.socialSetId === socialSetId) {
          alreadyManaged.push({ socialSetId, draftId, unitId: unit.id, unitTitle: unit.title, channel: unit.channel });
          continue;
        }
        matched.push({
          socialSetId,
          draftId,
          draftTitle,
          draftStatus,
          scheduledDate,
          unitId: unit.id,
          unitTitle: unit.title,
          channel: unit.channel,
          plannedDate: unit.plannedDate,
          status: unit.status,
          reason: 'existing_draft_id',
        });
        continue;
      }

      // 2. Unlinked draft: match strictly by copy, or by title + scheduled date
      const texts = draftTextVariants(draft);
      const enabledPlatforms = enabledDraftPlatforms(draft);
      let copyMatches = texts.length
        ? unlinkedCandidates.filter((unit) => {
            const bodyNorm = normalizeMatchText(unit.body);
            return Boolean(bodyNorm) && texts.includes(bodyNorm);
          })
        : [];
      if (copyMatches.length > 1 && enabledPlatforms.length > 0) {
        const platformFiltered = copyMatches.filter((unit) => {
          const platforms: string[] = unitPlatforms(unit);
          return platforms.length === enabledPlatforms.length && platforms.every((p) => enabledPlatforms.includes(p));
        });
        if (platformFiltered.length === 1) copyMatches = platformFiltered;
      }

      if (copyMatches.length > 1) {
        ambiguous.push({
          socialSetId,
          draftId,
          draftTitle,
          draftStatus,
          scheduledDate,
          reason: 'multiple_units_match_copy',
          candidates: copyMatches.map(toCandidate),
        });
        continue;
      }
      if (copyMatches.length === 1) {
        tentativeUnlinked.push({ socialSetId, draft, unit: copyMatches[0], reason: 'copy_match' });
        continue;
      }

      const normTitle = normalizeMatchText(draft.draft_title);
      const date = draftBerlinDate(draft);
      const titleDateMatches = normTitle && date
        ? unlinkedCandidates.filter((unit) => normalizeMatchText(unit.title) === normTitle && unit.plannedDate === date)
        : [];

      if (titleDateMatches.length > 1) {
        ambiguous.push({
          socialSetId,
          draftId,
          draftTitle,
          draftStatus,
          scheduledDate,
          reason: 'multiple_units_match_title_and_date',
          candidates: titleDateMatches.map(toCandidate),
        });
        continue;
      }
      if (titleDateMatches.length === 1) {
        tentativeUnlinked.push({ socialSetId, draft, unit: titleDateMatches[0], reason: 'title_date_match' });
        continue;
      }

      unmatched.push({
        socialSetId,
        draftId,
        draftTitle,
        draftStatus,
        scheduledDate,
        reason: 'no_matching_unit',
      });
    }
  }

  // 3. Ensure 1-to-1: if multiple unlinked drafts matched the same unit, mark all as ambiguous
  const byUnit = new Map<string, typeof tentativeUnlinked>();
  for (const item of tentativeUnlinked) {
    const list = byUnit.get(item.unit.id) || [];
    list.push(item);
    byUnit.set(item.unit.id, list);
  }
  for (const items of byUnit.values()) {
    if (items.length > 1) {
      for (const { socialSetId, draft, unit } of items) {
        ambiguous.push({
          socialSetId,
          draftId: String(draft.id),
          draftTitle: String(draft.draft_title || ''),
          draftStatus: String(draft.status || ''),
          scheduledDate: draft.scheduled_date ?? null,
          reason: 'multiple_drafts_match_unit',
          candidates: [toCandidate(unit)],
        });
      }
    } else {
      const { socialSetId, draft, unit, reason } = items[0];
      matched.push({
        socialSetId,
        draftId: String(draft.id),
        draftTitle: String(draft.draft_title || ''),
        draftStatus: String(draft.status || ''),
        scheduledDate: draft.scheduled_date ?? null,
        unitId: unit.id,
        unitTitle: unit.title,
        channel: unit.channel,
        plannedDate: unit.plannedDate,
        status: unit.status,
        reason,
      });
    }
  }

  return { matched, alreadyManaged, ambiguous, unmatched };
}


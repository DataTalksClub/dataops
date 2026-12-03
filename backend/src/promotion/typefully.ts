import { civilToUtc } from '../relativeDates';
import { readRuntimeSecret } from '../secrets/reader';
import { PromotionError, type PromoChannel, type PromoTypefully, type PromoUnit } from './model';

const targets: Partial<Record<PromoChannel, [string, string[]]>> = {
  'alexey-x': ['188312', ['x']],
  'alexey-linkedin': ['188312', ['linkedin']],
  'alexey-threads': ['188312', ['threads']],
  'alexey-substack-notes': ['188312', ['substack']],
  'alexey-social': ['188312', ['x', 'linkedin']],
  'dtc-x': ['182343', ['x']],
  'dtc-linkedin': ['182343', ['linkedin']],
  'dtc-social': ['182343', ['x', 'linkedin']],
};

export const TYPEFULLY_SOCIAL_SETS = ['188312', '182343'] as const;

export const typefullyTarget = (channel: PromoChannel) => targets[channel];

/** Inbound sync can replace the linked ID without granting write access to the replacement. */
export function managedTypefully(unit: PromoUnit): boolean {
  const draft = unit.typefully;
  return Boolean(draft?.draftId && draft.draftId === draft.managedDraftId && draft.socialSetId === targets[unit.channel]?.[0]);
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
        throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} failed (HTTP ${result.status})`);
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
        throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} failed (HTTP ${result.status})`);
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

  function copyPayload(unit: PromoUnit, platforms: string[]) {
    return {
      draft_title: unit.title,
      platforms: Object.fromEntries(platforms.map((platform) => [platform, {
        enabled: true, posts: [{ text: unit.body }],
      }])),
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
          throw new PromotionError(502, 'typefully_sync_failed', `Typefully GET failed (HTTP ${result.status})`);
        }
        return await result.json() as TypefullyDraftRecord;
      } catch (error) {
        if (error instanceof PromotionError) throw error;
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully GET could not read the draft');
      }
    },
    async create(unit: PromoUnit, setId: string, platforms: string[]): Promise<PromoTypefully> {
      // Create inert, then persist its ID before making a scheduling request.
      const draft = await draftRequest('POST', setId, undefined, copyPayload(unit, platforms));
      if (draft?.status !== 'draft' || draft.scheduled_date) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm an unscheduled draft');
      }
      const id = String(draft.id);
      return { socialSetId: setId, draftId: id, managedDraftId: id, syncedAt: new Date().toISOString() };
    },
    async update(link: PromoTypefully, at: string | null, unit?: PromoUnit, platforms: string[] = []): Promise<PromoTypefully> {
      const draft = await draftRequest('PATCH', link.socialSetId!, link.draftId!, {
        ...(unit ? copyPayload(unit, platforms) : {}),
        publish_at: at,
      });
      if (!draft || (at ? draft.status !== 'scheduled' || Date.parse(draft.scheduled_date || '') !== Date.parse(at)
        : draft.status !== 'draft' || draft.scheduled_date)) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm the requested draft schedule');
      }
      const { scheduledAt: _previous, ...rest } = link;
      return { ...rest, ...(at ? { scheduledAt: at } : {}), syncedAt: new Date().toISOString() };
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
      (unit) => targets[unit.channel]?.[0] === socialSetId && unit.status !== 'rejected' && !unit.typefully?.draftId,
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
        const expectedSet = targets[unit.channel]?.[0];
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
          const unitPlatforms = targets[unit.channel]?.[1] || [];
          return unitPlatforms.length === enabledPlatforms.length && unitPlatforms.every((p) => enabledPlatforms.includes(p));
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

/** A DataOps unit offered in the sync quick pick. */
export interface SyncUnitOption {
  unitId: string;
  title: string;
  channel: PromoChannel;
  plannedDate: string;
  plannedTime?: string;
  status: string;
  occasionKey: string;
  occasionTitle: string;
}

/** A Typefully draft no DataOps unit links to, with its quick-pick suggestions. */
export interface SyncPick {
  socialSetId: string;
  draftId: string;
  draftTitle: string;
  draftStatus: string;
  scheduledDate: string | null;
  preview: string;
  reason: string;
  candidates: Array<SyncUnitOption & { score: number }>;
}

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'you', 'your', 'our', 'this', 'that', 'from', 'are', 'was', 'will', 'how', 'what',
  'who', 'its', 'into', 'about', 'post', 'posts', 'https', 'http', 'www', 'com', 'club', 'datatalks',
]);

function matchTokens(value: string | null | undefined): Set<string> {
  const words = String(value || '').toLowerCase().replace(/https?:\/\/\S+/g, ' ').match(/[\p{L}\p{N}]+/gu) || [];
  return new Set(words.filter((word) => word.length >= 3 && !STOPWORDS.has(word)));
}

function draftUrls(value: string): Set<string> {
  return new Set((value.match(/https?:\/\/[^\s)>\]]+/g) || []).map((url) => url.replace(/[.,;:!?]+$/, '').toLowerCase()));
}

/** The draft's own words: its title and first post, for display and suggestions. */
export function draftPreview(draft: TypefullyDraftRecord): string {
  for (const platform of Object.values(draft.platforms || {})) {
    const text = (platform?.posts || []).map((post) => String(post?.text || '').trim()).find(Boolean);
    if (platform?.enabled && text) return text.slice(0, 280);
  }
  return String(draft.preview || '').trim().slice(0, 280);
}

/**
 * Rank the units a person might link an unlinked draft to. Suggestions only:
 * nothing here links anything, so a weak signal is fine as long as the order
 * is sensible. Shared words (title, copy, campaign), shared URLs and a nearby
 * planned date push a unit up.
 */
export function suggestUnitsForDraft(
  draft: TypefullyDraftRecord,
  pool: SyncUnitOption[],
  copyOf: (unitId: string) => string,
  limit = 5,
): Array<SyncUnitOption & { score: number }> {
  const text = draftPreview(draft);
  const draftWords = matchTokens(`${draft.draft_title || ''} ${text}`);
  const urls = draftUrls(`${draft.draft_title || ''} ${text}`);
  const date = draftBerlinDate(draft);
  const scored = pool.map((option) => {
    const copy = copyOf(option.unitId);
    const unitWords = matchTokens(`${option.title} ${option.occasionTitle} ${copy}`);
    let shared = 0;
    for (const word of draftWords) if (unitWords.has(word)) shared += 1;
    const smaller = Math.min(draftWords.size, unitWords.size);
    let score = smaller ? shared / smaller : 0;
    const unitUrls = draftUrls(copy);
    if ([...urls].some((url) => unitUrls.has(url))) score += 0.5;
    if (date && option.plannedDate) {
      const days = Math.abs(Date.parse(`${date}T00:00:00Z`) - Date.parse(`${option.plannedDate}T00:00:00Z`)) / 86_400_000;
      if (days === 0) score += 0.4;
      else if (days <= 7) score += 0.2 * (1 - days / 7);
    }
    return { ...option, score: Math.round(score * 100) / 100 };
  });
  return scored
    .filter((option) => option.score >= 0.2)
    .sort((a, b) => b.score - a.score || a.plannedDate.localeCompare(b.plannedDate) || a.unitId.localeCompare(b.unitId))
    .slice(0, limit);
}

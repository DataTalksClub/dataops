import { civilToUtc } from '../relativeDates';
import { readRuntimeSecret } from '../secrets/reader';
import { loadPromotionImage } from './image';
import { composeCopy, platformHashes, platformPosts, postLength } from './platformCopy';
import { PromotionError, validateSocialBody, type PromoChannel, type PromoImage, type PromoTypefully, type PromoUnit } from './model';
import { THREAD_LIMITS, TYPEFULLY_CHANNELS, TYPEFULLY_PLATFORMS, isTypefullyPlatform, orderPlatforms, type TypefullyPlatform } from './platforms';

export const TYPEFULLY_SOCIAL_SETS = ['188312', '182343'] as const;

/** The Typefully social set a channel posts through, or undefined. */
export const typefullySet = (channel: PromoChannel): string | undefined => TYPEFULLY_CHANNELS[channel]?.socialSetId;

/** The platforms a unit of a Typefully channel goes to. */
export const unitPlatforms = (unit: Pick<PromoUnit, 'platforms'>): TypefullyPlatform[] => unit.platforms || [];

/** Characters per post where a platform of this channel cuts the shared text into a thread. */
export const postLimits = (channel: PromoChannel): Partial<Record<string, number>> =>
  ({ ...THREAD_LIMITS, ...(TYPEFULLY_CHANNELS[channel]?.postLimits || {}) });

/** The DTC X account (set 182343) posts threads of 280-character posts; X rejects anything longer. */
export const DTC_X_POST_LIMIT = 280;

/**
 * What each platform of the unit posts. Throws a 409 for copy that cannot be split safely.
 *
 * On the DataTalksClub set (182343) every X post must fit 280 characters (links
 * count 23, the way t.co wraps them). A post that cannot be cut down — a token
 * with no whitespace longer than the limit — is refused with `x_post_too_long`
 * and never sent: every outbound path (Approve sync, promotion sync, push)
 * builds its payload here, so refusing here means no long X post can go out.
 * The LinkedIn text is never cut. Alexey's set (188312) has no X limit, so
 * long X posts stay allowed there.
 */
export function unitPosts(unit: PromoUnit): Record<string, string[]> {
  if (!unitPlatforms(unit).length) throw new PromotionError(409, 'no_platforms', `Promo unit ${unit.id} has no platforms to post to`);
  const posts = platformPosts(unit.body || '', unitPlatforms(unit), postLimits(unit.channel));
  if (typefullySet(unit.channel) === '182343' && posts.x) {
    const over = posts.x
      .map((post, index) => ({ index: index + 1, length: postLength(post, 'x') }))
      .filter((post) => post.length > DTC_X_POST_LIMIT);
    if (over.length) {
      const detail = over.map((post) => `post ${post.index} is ${post.length} characters`).join(', ');
      throw new PromotionError(
        409,
        'x_post_too_long',
        `Promo unit ${unit.id} cannot be split into X posts of ${DTC_X_POST_LIMIT} characters or fewer (${detail}): ` +
          'shorten the copy or give X its own shorter sections; nothing was sent to Typefully',
      );
    }
  }
  return posts;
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

export function normalizeRemoteStatus(status: unknown): PromoTypefully['remoteStatus'] {
  const s = String(status || '').toLowerCase();
  if (s === 'draft' || s === 'scheduled' || s === 'planned' || s === 'publishing' || s === 'published' || s === 'error' || s === 'missing') {
    return s;
  }
  return undefined;
}

export function extractPublishedUrls(record: Partial<TypefullyDraftRecord>): Partial<Record<TypefullyPlatform, string>> | undefined {
  const out: Partial<Record<TypefullyPlatform, string>> = {};
  const map: Array<[TypefullyPlatform, string | null | undefined]> = [
    ['x', record.x_published_url],
    ['linkedin', record.linkedin_published_url],
    ['threads', record.threads_published_url],
    ['substack', record.substack_published_url],
    ['bluesky', record.bluesky_published_url],
    ['mastodon', record.mastodon_published_url],
  ];
  for (const [platform, raw] of map) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) out[platform] = trimmed;
  }
  return Object.keys(out).length ? out : undefined;
}

export function extractDraftUrl(record: Partial<TypefullyDraftRecord>): string | undefined {
  const candidates = [
    record.linkedin_published_url,
    record.x_published_url,
    record.threads_published_url,
    record.substack_published_url,
    record.bluesky_published_url,
    record.mastodon_published_url,
    record.share_url,
    record.private_url,
  ];
  for (const raw of candidates) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (trimmed) return trimmed;
  }
  return undefined;
}

export function utcToBerlinDateTime(iso: string | null | undefined): { plannedDate: string; plannedTime: string } | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  const formatted = berlinClock.format(new Date(ms));
  const [plannedDate, plannedTime] = formatted.split(' ');
  if (!plannedDate || !plannedTime) return null;
  return { plannedDate, plannedTime };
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
  remoteUpdatedAt?: string;
  remoteStatus?: PromoTypefully['remoteStatus'];
  url?: string;
  scheduledAt?: string;
  publishedAt?: string;
  publishedUrls?: Partial<Record<TypefullyPlatform, string>>;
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
  const url = extractDraftUrl(record);
  const publishedUrls = extractPublishedUrls(record);
  return {
    platforms,
    body: live ? composeCopy(posts) : unit.body,
    copyHashes: platformHashes(posts),
    ...(record.updated_at ? { remoteUpdatedAt: record.updated_at } : {}),
    ...(normalizeRemoteStatus(record.status) ? { remoteStatus: normalizeRemoteStatus(record.status) } : {}),
    ...(url ? { url } : {}),
    ...(record.scheduled_date ? { scheduledAt: record.scheduled_date } : {}),
    ...(record.published_at ? { publishedAt: record.published_at } : {}),
    ...(publishedUrls ? { publishedUrls } : {}),
  };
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

export interface TypefullyDraftRecord {
  id: number;
  status: string;
  publish_state?: string | null;
  draft_title?: string | null;
  scheduled_date?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  published_at?: string | null;
  preview?: string | null;
  share_url?: string | null;
  private_url?: string | null;
  x_published_url?: string | null;
  linkedin_published_url?: string | null;
  threads_published_url?: string | null;
  substack_published_url?: string | null;
  bluesky_published_url?: string | null;
  mastodon_published_url?: string | null;
  platforms?: Record<string, { enabled?: boolean; posts?: TypefullyPost[]; settings?: Record<string, unknown> }>;
}

interface TypefullyPost {
  text?: string;
  media_ids?: string[];
  hide_link_preview?: boolean;
  linkedin_reshare_urn?: string;
  quote_post_url?: string;
}

export interface ListDraftsOptions {
  status?: string;
  orderBy?: string;
  limit?: number;
  maxPages?: number;
  stopBeforeUpdatedAt?: string;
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

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const trimmed = header.trim();
  if (/^\d+(\.\d+)?$/.test(trimmed)) return Math.round(Number(trimmed) * 1000);
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
  return null;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export async function openTypefully(options: { sleep?: (ms: number) => Promise<void> } = {}) {
  const token = await apiKey();
  const sleep = options.sleep ?? defaultSleep;
  const maxRetries = 2;

  async function fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
    let lastResponse: Response | null = null;
    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const result = await fetch(url, {
        ...init,
        redirect: 'error',
        signal: AbortSignal.timeout(8_000),
      });
      lastResponse = result;
      const method = (init.method || 'GET').toUpperCase();
      const retryable = result.status === 429 || (method === 'GET' && result.status >= 500 && result.status <= 599);
      if (!retryable || attempt === maxRetries) return result;
      const retryAfter = result.status === 429 ? parseRetryAfterMs(result.headers?.get?.('retry-after') ?? null) : null;
      const baseWait = process.env.NODE_ENV === 'test' ? 10 : 400;
      const waitMs = Math.min(retryAfter !== null ? retryAfter : baseWait * 2 ** attempt, process.env.NODE_ENV === 'test' ? 50 : 2_000);
      await sleep(waitMs);
    }
    return lastResponse!;
  }

  async function requestJson<T>(method: string, url: string, payload?: object): Promise<T> {
    try {
      const result = await fetchWithRetry(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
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

  async function draftRequest(method: string, setId: string, id?: string, payload?: object): Promise<TypefullyDraftRecord | null> {
    const url = `https://api.typefully.com/v2/social-sets/${setId}/drafts${id ? `/${encodeURIComponent(id)}` : ''}`;
    try {
      const result = await fetchWithRetry(url, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        ...(payload ? { body: JSON.stringify(payload) } : {}),
      });
      if (method === 'DELETE' && (result.ok || result.status === 404)) return null;
      if (!result.ok) {
        const detail = await typefullyErrorDetail(result);
        throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} failed (HTTP ${result.status})${detail ? `: ${detail}` : ''}`);
      }
      const draft = await result.json() as TypefullyDraftRecord;
      if (!Number.isSafeInteger(draft?.id) || draft.id < 1 || (id && String(draft.id) !== id)) {
        throw new Error('Invalid draft ID');
      }
      return draft;
    } catch (error) {
      if (error instanceof PromotionError) throw error;
      throw new PromotionError(502, 'typefully_sync_failed', `Typefully ${method} could not confirm the draft`);
    }
  }

  async function uploadImage(image: PromoImage, setId: string): Promise<NonNullable<PromoTypefully['imageMedia']>[number]> {
    const source = await loadPromotionImage(image.publicImageId);
    if (source.sha256 !== image.sha256 || source.data.length !== image.size || source.contentType !== image.contentType) {
      throw new PromotionError(409, 'promotion_image_changed', 'The stored image differs from the one attached for review');
    }
    const mediaPath = `https://api.typefully.com/v2/social-sets/${encodeURIComponent(setId)}/media`;
    const upload = await requestJson<{ media_id?: string; upload_url?: string }>('POST', `${mediaPath}/upload`, {
      file_name: image.publicImageId,
    });
    const id = upload?.media_id;
    let url: URL;
    try { url = new URL(upload?.upload_url || ''); }
    catch { throw new PromotionError(502, 'typefully_image_upload_failed', 'Typefully did not return a valid image upload URL'); }
    if (!id || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id)
        || url.protocol !== 'https:' || url.username || url.password || url.port
        || !/(^|\.)s3(?:[.-][a-z0-9.-]+)?\.amazonaws\.com$/.test(url.hostname)) {
      throw new PromotionError(502, 'typefully_image_upload_failed', 'Typefully did not return valid S3 upload details');
    }
    try {
      // The signed S3 upload accepts raw bytes without Typefully credentials or extra headers.
      const result = await fetch(url.href, { method: 'PUT', body: new Uint8Array(source.data), redirect: 'error', signal: AbortSignal.timeout(8_000) });
      if (!result.ok) throw new Error('Image upload was not accepted');
    } catch {
      throw new PromotionError(502, 'typefully_image_upload_failed', 'Could not upload the selected image to Typefully');
    }
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (attempt) await sleep(1_000);
      const media: { media_id?: string; status?: string } = await requestJson('GET', `${mediaPath}/${encodeURIComponent(id)}`);
      if (media.media_id === id && media.status === 'ready') return { id, sha256: image.sha256 };
      if (media.status === 'failed') break;
    }
    throw new PromotionError(502, 'typefully_image_not_ready', 'Typefully did not finish processing the selected image; retry before scheduling');
  }

  function imagesInOrder(media: string[], imageIds: string[]): boolean {
    const attached = media.filter((id) => imageIds.includes(id));
    return attached.length === imageIds.length && attached.every((id, index) => id === imageIds[index]);
  }

  function hasImages(record: TypefullyDraftRecord, platform: string, imageIds: string[]): boolean {
    const entry = record.platforms?.[platform];
    return Boolean(entry?.enabled && imagesInOrder(entry.posts?.[0]?.media_ids || [], imageIds));
  }

  /**
   * Every platform of the unit with its own posts (all but `skip`, the ones
   * Typefully already holds with the same words), plus `enabled: false` for
   * the platforms an owner took off this post (`removed`). Platforms neither
   * names are left alone: Typefully updates only the platforms a PATCH names.
   * When nothing changed on any platform, omit `platforms` so Typefully does
   * not reject an empty `platforms: {}` object with HTTP 422. The selected
   * images go on the lead post and other attachments stay on their posts.
   */
  function copyPayload(unit: PromoUnit, removed: string[] = [], skip: string[] = [], imageIds: string[] = [], current?: TypefullyDraftRecord) {
    validateSocialBody(unit);
    const posts = Object.fromEntries(Object.entries(unitPosts(unit)).filter(([platform]) => !skip.includes(platform)));
    for (const [platform, list] of Object.entries(posts)) {
      if (current?.platforms?.[platform]?.posts?.slice(list.length).some((post) => post.media_ids?.length)) {
        throw new PromotionError(409, 'typefully_media_conflict', `The edit would remove a post with media on ${platform}; resolve it in Typefully first`);
      }
    }
    const platforms = {
      ...Object.fromEntries(removed.map((platform) => [platform, { enabled: false }])),
      ...Object.fromEntries(Object.entries(posts).map(([platform, list]) => {
        const previous = current?.platforms?.[platform];
        return [platform, {
          enabled: true,
          ...(previous?.settings ? { settings: previous.settings } : {}),
          posts: list.map((text, index) => {
            const post = previous?.posts?.[index];
            const currentMedia = post?.media_ids || [];
            const media = index === 0 && !imagesInOrder(currentMedia, imageIds)
              ? [...currentMedia.filter((id) => !imageIds.includes(id)), ...imageIds]
              : currentMedia;
            return {
              text,
              ...(media.length ? { media_ids: media } : {}),
              ...(post?.hide_link_preview !== undefined ? { hide_link_preview: post.hide_link_preview } : {}),
              ...(post?.linkedin_reshare_urn ? { linkedin_reshare_urn: post.linkedin_reshare_urn } : {}),
              ...(post?.quote_post_url ? { quote_post_url: post.quote_post_url } : {}),
            };
          }),
        }];
      })),
    };
    return {
      payload: {
        draft_title: unit.title,
        ...(Object.keys(platforms).length ? { platforms } : {}),
      },
      copyHashes: platformHashes(posts),
    };
  }

  async function getDraft(setId: string, id: string): Promise<TypefullyDraftRecord | null> {
    const url = `https://api.typefully.com/v2/social-sets/${encodeURIComponent(setId)}/drafts/${encodeURIComponent(id)}?exclude_comment_markers=true`;
    try {
      const result = await fetchWithRetry(url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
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
  }

  return {
    async listDrafts(setId: string, optionsOrStatus?: string | ListDraftsOptions): Promise<TypefullyDraftRecord[]> {
      const opts: ListDraftsOptions = typeof optionsOrStatus === 'string' ? { status: optionsOrStatus } : (optionsOrStatus || {});
      const records: TypefullyDraftRecord[] = [];
      let offset = 0;
      const limit = opts.limit ?? 50;
      const maxPages = opts.maxPages ?? 20;
      const orderBy = opts.orderBy ?? '-updated_at';
      const statusQuery = opts.status ? `status=${encodeURIComponent(opts.status)}&` : '';
      let pages = 0;
      while (pages < maxPages) {
        pages += 1;
        const page = await requestJson<DraftListResponse>(
          'GET',
          `https://api.typefully.com/v2/social-sets/${encodeURIComponent(setId)}/drafts?${statusQuery}order_by=${encodeURIComponent(orderBy)}&limit=${limit}&offset=${offset}`,
        );
        const batch = Array.isArray(page?.results) ? page.results : [];
        let hitCursor = false;
        for (const item of batch) {
          if (opts.stopBeforeUpdatedAt && orderBy === '-updated_at' && item.updated_at && item.updated_at <= opts.stopBeforeUpdatedAt) {
            hitCursor = true;
            break;
          }
          records.push(item);
        }
        if (hitCursor || !page?.next || batch.length === 0 || (typeof page.count === 'number' && records.length >= page.count)) {
          break;
        }
        offset += limit;
      }
      return records;
    },
    getDraft,
    async create(unit: PromoUnit, setId: string): Promise<PromoTypefully> {
      // Create inert, then persist its ID before making a scheduling request.
      const images = unit.images || [];
      if (images.length) {
        if (!unit.approval) throw new PromotionError(409, 'not_approved', 'The post and its images must be approved before Typefully delivery');
        // Validate the copy before uploading any media.
        validateSocialBody(unit);
        unitPosts(unit);
      }
      const imageMedia = await Promise.all(images.map((image) => uploadImage(image, setId)));
      const { payload, copyHashes } = copyPayload(unit, [], [], imageMedia.map((image) => image.id));
      const draft = await draftRequest('POST', setId, undefined, payload);
      if (draft?.status !== 'draft' || draft.scheduled_date) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm an unscheduled draft');
      }
      const id = String(draft.id);
      const url = extractDraftUrl(draft);
      return {
        socialSetId: setId,
        draftId: id,
        managedDraftId: id,
        ...(url ? { url } : {}),
        ...(draft.updated_at ? { remoteUpdatedAt: draft.updated_at } : {}),
        remoteStatus: 'draft',
        syncState: 'in_sync',
        syncedAt: new Date().toISOString(),
        copyHashes,
        ...(imageMedia.length ? { imageMedia } : {}),
      };
    },
    /** Reschedule, and with `unit` send its copy too (`removed`: platforms to switch off; `skip`: platforms left as they are). */
    async update(link: PromoTypefully, at: string | null, unit?: PromoUnit, removed: string[] = [], skip: string[] = []): Promise<PromoTypefully> {
      const setId = link.socialSetId!;
      const id = link.draftId!;
      const imageMedia = link.imageMedia || [];
      const imageIds = imageMedia.map((image) => image.id);
      const hasImageMedia = imageIds.length > 0;
      const images = unit?.images || [];
      if (unit && (imageMedia.length !== images.length || images.some((image, index) => image.sha256 !== imageMedia[index].sha256))) {
        throw new PromotionError(409, 'typefully_image_unlinked', 'The Typefully draft does not match the reviewed DataOps images');
      }
      const current = hasImageMedia && (unit || at) ? await getDraft(setId, id) : undefined;
      if (current === null) throw new PromotionError(409, 'typefully_draft_missing', 'The Typefully draft carrying the images no longer exists');
      const expected = unit ? unitPlatforms(unit) : Object.entries(current?.platforms || {}).filter(([, entry]) => entry.enabled).map(([platform]) => platform);
      const copy = unit ? copyPayload(unit, removed, hasImageMedia && current ? skip.filter((platform) => hasImages(current, platform, imageIds)) : skip, imageIds, current) : null;
      let verifiedDraft: TypefullyDraftRecord | null | undefined = current;
      if (hasImageMedia && copy && (copy.payload.platforms || current?.draft_title !== unit?.title)) {
        // Verify the exact media in an inert draft before any publish time is sent.
        const saved = await draftRequest('PATCH', setId, id, { ...copy.payload, publish_at: null });
        if (saved?.status !== 'draft' || saved.scheduled_date) {
          throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm an unscheduled draft');
        }
        verifiedDraft = await getDraft(setId, id);
      }
      if (hasImageMedia && (at || unit) && (!verifiedDraft || !expected.length || expected.some((platform) => !hasImages(verifiedDraft, platform, imageIds)))) {
        throw new PromotionError(502, 'typefully_image_unconfirmed', 'Typefully did not confirm the selected images in order on every platform; the post was not scheduled');
      }
      const draft = hasImageMedia && copy && !at && verifiedDraft?.status === 'draft' ? verifiedDraft
        : await draftRequest('PATCH', setId, id, { ...(hasImageMedia ? {} : copy?.payload || {}), publish_at: at });
      if (!draft || (at ? draft.status !== 'scheduled' || Date.parse(draft.scheduled_date || '') !== Date.parse(at)
        : draft.status !== 'draft' || draft.scheduled_date)) {
        throw new PromotionError(502, 'typefully_sync_failed', 'Typefully did not confirm the requested draft schedule');
      }
      if (hasImageMedia && at) {
        const scheduled = draft.platforms ? draft : await getDraft(setId, id).catch(() => null);
        if (!scheduled || expected.some((platform) => !hasImages(scheduled, platform, imageIds))) {
          const reverted = await draftRequest('PATCH', setId, id, { publish_at: null }).catch(() => null);
          if (reverted?.status !== 'draft' || reverted.scheduled_date) {
            throw new PromotionError(502, 'typefully_image_rollback_unconfirmed', `Could not verify the images or unschedule Typefully draft ${id}; check the draft immediately`);
          }
          throw new PromotionError(502, 'typefully_image_unconfirmed', 'Could not verify the selected images in order after scheduling, so the draft was unscheduled');
        }
      }
      const { scheduledAt: _previous, conflictDetail: _cd, conflictPlatforms: _cp, conflictSchedule: _cs, ...rest } = link;
      // The baseline covers every platform: the ones sent, and the skipped ones as the caller merged them.
      const copyHashes = copy ? { ...(link.copyHashes || {}), ...copy.copyHashes } : link.copyHashes;
      const url = extractDraftUrl(draft) || rest.url;
      return {
        ...rest,
        ...(url ? { url } : {}),
        ...(at ? { scheduledAt: at } : {}),
        ...(draft.updated_at ? { remoteUpdatedAt: draft.updated_at } : {}),
        remoteStatus: at ? 'scheduled' : 'draft',
        syncState: 'in_sync',
        ...(copyHashes ? { copyHashes } : {}),
        syncedAt: new Date().toISOString(),
      };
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


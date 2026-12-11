/**
 * Guarded client for the DataTalks.Club website operations API.
 *
 * The origin is fixed: the credential is sent only to `https://datatalks.club`,
 * redirects are never followed (a redirect would forward the Authorization
 * header), and failures carry a code and a short fixed message, never a
 * response body, URL with a query, or the token. The credential is the
 * website-scoped Orin token held in the encrypted DataOps team store.
 */
import { createSecretReader, SecretNotFoundError } from '../secrets/reader';

export const SITE_ORIGIN = 'https://datatalks.club';
export const SITE_CREDENTIAL_SECRET = 'website-production.orin-dtc-token';
/** A separate website token scoped to events.livestream.read/write only; the publish token is never widened for it. */
export const SITE_LIVESTREAM_CREDENTIAL_SECRET = 'website-production.orin-dtc-livestream-token';
const API = '/api/v1/admin';
const RESPONSE_LIMIT = 1024 * 1024;
const PORTRAIT_LIMIT = 4 * 1024 * 1024;
/** Each picture chunk stays under the website WAF's request-body limit. */
export const PICTURE_CHUNK_BYTES = 4096;

export class SiteError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** A later identical attempt can succeed without anyone changing anything. */
    readonly retryable: boolean,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'SiteError';
  }
}

export interface SiteEvent {
  id: string;
  public_id: number;
  slug?: string;
  public_url: string;
  status?: string;
  title?: string;
  description?: string;
  type?: string;
  speakers?: Array<{ short?: string } | string>;
  start_datetime?: string | null;
  end_datetime?: string | null;
  timezone?: string;
  qna_url?: string | null;
  qna_shared?: boolean;
  [key: string]: unknown;
}

export interface SiteTransport {
  fetch: typeof fetch;
  /** The bearer token held in the named team-store secret. */
  credential: (secret: string) => Promise<string>;
}

async function readCredential(secret: string): Promise<string> {
  const read = createSecretReader({
    tableName: process.env.DATAOPS_SECRETS_TABLE || '',
    keyId: process.env.DATAOPS_SECRETS_KMS_KEY || '',
    region: process.env.AWS_REGION || '',
  });
  let fields: Record<string, string>;
  try { fields = await read(secret); }
  catch (error) {
    if (error instanceof SecretNotFoundError && secret !== SITE_CREDENTIAL_SECRET) {
      throw new SiteError('credential-not-configured', 'The website connection for this feature is not configured yet.', false);
    }
    throw new SiteError('credential-unavailable', 'The website credential could not be read from the DataOps team store.', true);
  }
  if (String(fields.url || '').replace(/\/+$/, '') !== SITE_ORIGIN) {
    throw new SiteError('credential-origin', 'The stored website credential is not for https://datatalks.club.', false);
  }
  if (!fields.token) throw new SiteError('credential-missing', 'The stored website credential has no token.', false);
  const expires = Date.parse(fields.expires_at || '');
  if (Number.isFinite(expires) && expires <= Date.now()) {
    throw new SiteError('credential-expired', 'The website credential has expired; a platform operator must renew it.', false);
  }
  return fields.token;
}

let transport: SiteTransport = { fetch: (...args) => fetch(...args), credential: readCredential };
export function setSiteTransportForTests(value?: Partial<SiteTransport>): void {
  transport = { fetch: (...args) => fetch(...args), credential: readCredential, ...value };
}

/** One decrypted credential for a bounded worker batch, instead of one KMS read per picture chunk. */
let batchCredential: Promise<string> | undefined;
let batchDepth = 0;
export async function withSiteBatch<T>(run: () => Promise<T>): Promise<T> {
  batchDepth++;
  try { return await run(); }
  finally { if (--batchDepth === 0) batchCredential = undefined; }
}
function credential(secret: string): Promise<string> {
  if (!batchDepth || secret !== SITE_CREDENTIAL_SECRET) return transport.credential(secret);
  if (!batchCredential) {
    const pending = transport.credential(secret);
    batchCredential = pending;
    pending.catch(() => { if (batchCredential === pending) batchCredential = undefined; });
  }
  return batchCredential;
}

/** Website error codes DataOps acts on; any other code is reduced to its HTTP status. */
const KNOWN_ERROR_CODES: Record<string, () => SiteError> = {
  event_picture_required: () => new SiteError('picture-required', 'The staged website picture expired; DataOps stages it again.', true, 400),
  banner_upload_not_initialized: () => new SiteError('picture-required', 'The staged website picture expired; DataOps stages it again.', true, 400),
  dataops_card_identity_retired: () => new SiteError('identity-retired', "This Card's website event was merged into another one. Link the Card to the current Event page.", false, 409),
  speaker_not_found: () => new SiteError('speaker-not-found', 'The website has no speaker with this short key.', false, 404),
};

function failureForStatus(status: number): SiteError {
  if (status === 401) return new SiteError('site-auth', 'The website rejected the DataOps credential; a platform operator must renew it.', false, status);
  if (status === 403) return new SiteError('site-forbidden', 'The website credential lacks permission for this event action.', false, status);
  if (status === 404) return new SiteError('site-not-found', 'The website does not know this event.', false, status);
  if (status === 409) return new SiteError('site-conflict', 'The website reports a conflicting event; check the event page link and retry.', false, status);
  if (status === 400 || status === 413 || status === 422) return new SiteError('site-rejected', 'The website rejected the event data; check the public title, description, speakers and time.', false, status);
  if (status === 429) return new SiteError('site-rate-limited', 'The website is rate limiting DataOps; retrying shortly.', true, status);
  return new SiteError('site-unavailable', 'The website is temporarily unavailable; retrying shortly.', true, status);
}

export async function request(method: string, path: string, options: { query?: Record<string, string>; body?: unknown; headers?: Record<string, string>; secret?: string } = {}): Promise<Record<string, any>> {
  const url = new URL(`${SITE_ORIGIN}${API}${path}`);
  for (const [key, value] of Object.entries(options.query || {})) url.searchParams.set(key, value);
  if (url.origin !== SITE_ORIGIN) throw new SiteError('site-origin', 'Refusing a request outside datatalks.club.', false);
  const token = await credential(options.secret ?? SITE_CREDENTIAL_SECRET);
  let response: Response;
  try {
    response = await transport.fetch(url.toString(), {
      method, redirect: 'manual', signal: AbortSignal.timeout(20000),
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(options.body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...options.headers },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch {
    // The outcome is unknown: the website may have applied the write. Callers repeat idempotent calls.
    throw new SiteError('site-unreachable', 'The website did not answer; the result is unknown and DataOps will check before repeating it.', true);
  }
  if (response.status >= 300 && response.status < 400) throw new SiteError('site-redirect', 'The website redirected the request; DataOps does not follow redirects with its credential.', false, response.status);
  if (!response.ok) {
    let code: unknown;
    try { code = JSON.parse((await response.text()).slice(0, RESPONSE_LIMIT))?.error?.code; } catch { /* the status decides */ }
    const known = typeof code === 'string' && Object.hasOwn(KNOWN_ERROR_CODES, code) ? KNOWN_ERROR_CODES[code] : undefined;
    throw known ? known() : failureForStatus(response.status);
  }
  const text = await response.text();
  if (text.length > RESPONSE_LIMIT) throw new SiteError('site-response', 'The website response was too large.', false);
  try { return text ? JSON.parse(text) : {}; }
  catch { throw new SiteError('site-response', 'The website returned an unreadable response.', true); }
}

const SITE_EVENT_URL = /^https:\/\/datatalks\.club\/events\/([1-9]\d*)\/([a-z0-9]+(?:-[a-z0-9]+)*)$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A site event whose identity and canonical first-party URL are consistent; anything else is refused. */
export function validateSiteEvent(value: unknown): SiteEvent {
  const event = value as Partial<SiteEvent> | null;
  const match = typeof event?.public_url === 'string' ? SITE_EVENT_URL.exec(event.public_url) : null;
  if (!event || typeof event.id !== 'string' || !UUID.test(event.id) || !Number.isInteger(event.public_id)
    || !match || Number(match[1]) !== event.public_id || (typeof event.slug === 'string' && match[2] !== event.slug)) {
    throw new SiteError('site-response', 'The website returned an event without a verified identity and canonical URL.', false);
  }
  return event as SiteEvent;
}

export async function getEventByPublicId(publicId: number): Promise<SiteEvent | null> {
  const data = await request('GET', '/events', { query: { public_id: String(publicId) } });
  const item = (Array.isArray(data.items) ? data.items : []).find((entry: any) => entry?.public_id === publicId);
  return item ? validateSiteEvent(item) : null;
}

export async function getEvent(uuid: string): Promise<SiteEvent> {
  if (!UUID.test(uuid)) throw new SiteError('site-response', 'Invalid website event id.', false);
  const data = await request('GET', `/events/${uuid}`);
  return validateSiteEvent(data.event ?? data);
}

export interface SiteSpeaker { short: string; name: string }
/** The website's speaker with exactly this short key, or null. */
export async function findSpeaker(short: string): Promise<SiteSpeaker | null> {
  const data = await request('GET', '/events/speakers', { query: { search: short } });
  const item = (Array.isArray(data.items) ? data.items : []).find((entry: any) => String(entry?.short) === short);
  return item ? { short, name: String(item.name || short) } : null;
}

export const SPEAKER_SHORT = /^[a-z0-9][a-z0-9_-]{0,63}$/i;
export const SPEAKER_TITLE_MAX = 80;

/**
 * Set only the headline of an existing website speaker. The website writes
 * nothing else (bio, photo, name and event links stay as they are) and
 * answers with the stored speaker, which must echo the short key and title.
 */
export async function updateSpeakerTitle(short: string, title: string): Promise<SiteSpeaker & { title: string }> {
  if (!SPEAKER_SHORT.test(short)) throw new SiteError('speaker-invalid', 'Invalid website speaker short key.', false);
  if (!title || title !== title.trim() || title.length > SPEAKER_TITLE_MAX || /[\u0000-\u001f\u007f<>]/.test(title)) {
    throw new SiteError('speaker-invalid', `The website speaker title must be 1-${SPEAKER_TITLE_MAX} characters of plain text.`, false);
  }
  let data: Record<string, any>;
  try { data = await request('PATCH', `/events/speakers/${encodeURIComponent(short)}`, { body: { title } }); }
  catch (error) {
    if (error instanceof SiteError && error.code === 'site-not-found') throw new SiteError('speaker-not-found', 'The website has no speaker with this short key.', false, 404);
    if (error instanceof SiteError && error.code === 'site-rejected') throw new SiteError('site-rejected', 'The website rejected the speaker title; it must be 1-80 characters of plain Latin-script text.', false, error.status);
    throw error;
  }
  const speaker = data.speaker ?? data;
  if (String(speaker?.short ?? '') !== short || speaker?.title !== title) {
    throw new SiteError('site-response', 'The website did not confirm the speaker title.', false);
  }
  return { short, name: String(speaker.name || short), title };
}

function sniffImage(bytes: Buffer): 'image/png' | 'image/jpeg' | 'image/webp' | null {
  if (bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png';
  if (bytes.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg';
  if (bytes.length >= 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

/**
 * The published portrait of a website speaker, from the site's own
 * `/images/authors/<short>.jpg`. Same-origin, no redirects, no credential,
 * with a size cap and a check that the bytes are an image.
 */
export async function fetchSpeakerPortrait(short: string): Promise<{ bytes: Buffer; contentType: string } | null> {
  if (!/^[a-z0-9][a-z0-9_-]{0,63}$/i.test(short)) return null;
  let response: Response;
  try { response = await transport.fetch(`${SITE_ORIGIN}/images/authors/${short}.jpg`, { redirect: 'manual', signal: AbortSignal.timeout(20000), headers: { Accept: 'image/*' } }); }
  catch { throw new SiteError('site-unreachable', 'The website portrait could not be fetched; retrying shortly.', true); }
  if (response.status === 404) return null;
  if (!response.ok) throw failureForStatus(response.status);
  if (Number(response.headers.get('content-length') || 0) > PORTRAIT_LIMIT) return null;
  const bytes = Buffer.from(await response.arrayBuffer());
  const contentType = sniffImage(bytes);
  if (!contentType || bytes.length === 0 || bytes.length > PORTRAIT_LIMIT) return null;
  return { bytes, contentType };
}

export function pictureChunkCount(bytes: Buffer): number {
  return Math.ceil(bytes.length / PICTURE_CHUNK_BYTES);
}

/**
 * Stage one WAF-sized chunk of the cover. Chunks go in order; every chunk
 * after the first carries the continuation header, which the website refuses
 * on chunk 0 and accepts only once chunk 0 of the same upload is stored.
 */
export async function stagePictureChunk(bytes: Buffer, uploadId: string, index: number): Promise<void> {
  const contentType = sniffImage(bytes);
  if (!contentType) throw new SiteError('cover-invalid', 'The generated cover is not a PNG, JPEG or WebP image.', false);
  const count = pictureChunkCount(bytes);
  if (!Number.isInteger(index) || index < 0 || index >= count) throw new SiteError('cover-invalid', 'Invalid cover chunk.', false);
  await request('POST', '/events', {
    headers: index > 0 ? { 'X-Banner-Upload-Chunk': '1' } : undefined,
    body: { picture_chunk: { upload_id: uploadId, chunk_index: index, chunk_count: count, content_type: contentType, chunk_base64: bytes.subarray(index * PICTURE_CHUNK_BYTES, (index + 1) * PICTURE_CHUNK_BYTES).toString('base64') } },
  });
}

/** The final create call. The website returns the same event for a repeated `dataops_card_id` and does not update it. */
export async function createEvent(body: Record<string, unknown>): Promise<SiteEvent> {
  const data = await request('POST', '/events', { body });
  return validateSiteEvent(data.event ?? data);
}

export async function patchEvent(uuid: string, body: Record<string, unknown>): Promise<SiteEvent> {
  if (!UUID.test(uuid)) throw new SiteError('site-response', 'Invalid website event id.', false);
  const data = await request('PATCH', `/events/${uuid}`, { body });
  return validateSiteEvent(data.event ?? data);
}

export function publicIdFromEventUrl(url: string): number | null {
  const match = SITE_EVENT_URL.exec(url);
  return match ? Number(match[1]) : null;
}

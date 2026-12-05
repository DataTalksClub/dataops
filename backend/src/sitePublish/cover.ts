/**
 * The automatic cover of a newly published website event.
 *
 * Built from the verified website speaker portraits with the existing native
 * Card banner renderer (`requestBanner`), never a manual image step: the
 * portrait comes from the site's own first-party speaker image, is saved as a
 * Card image File (same MIME, size and origin checks as any site fetch), and
 * the square template output is scaled to the website's 1000x1000 picture.
 *
 * Every step persists its result on the job before the next one can wait or
 * fail, so a later pass reuses it: the portrait File ids (which the native
 * banner id hashes) are saved before the render is requested, the banner job
 * id is saved before the render is awaited, and the scaled picture is stored
 * once so every chunk batch and every restage sends identical bytes.
 */
import { createHash } from 'node:crypto';
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getArtifact } from '../db/artifacts';
import { createFile, getFile } from '../db/files';
import { getPerson } from '../db/people';
import { requestBanner } from '../banners/service';
import { checksum, pngDimensions, BannerInputError } from '../banners/model';
import { getBannerJob } from '../banners/jobs';
import { FileStorageError, readFile, restoreTaskFileLocation, saveFile } from '../storage';
import type { Card } from '../types';
import type { EventCardFormat } from '../cards/eventFormats';
import { fetchSpeakerPortrait, findSpeaker, pictureChunkCount, SiteError } from './siteClient';
import type { SitePublishJob } from './store';

/** The operator must change something on the Card or the website; DataOps waits instead of retrying. */
export class SyncBlocked extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
/** Work is in flight (the cover is rendering); a dispatch continues it. */
export class SyncWaiting extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export const COVER_REVISION = 'site-cover-v1';
export const SITE_PICTURE_SIZE = 1000;
/** Retryable render failures are re-queued at most this often before an operator Retry is needed. */
export const COVER_RETRY_LIMIT = 3;
const RETRYABLE_RENDER_FAILURES = /^(renderer-cold-activating|queue-delivery-failed|[a-z-]+-temporarily-unavailable|renderer-invocation-failed)$/;

type Save = (fields: Partial<SitePublishJob>, removed?: (keyof SitePublishJob)[]) => Promise<void>;

let s3: Pick<S3Client, 'send'> | undefined;
async function s3ArtifactBytes(storageUri: string): Promise<Buffer> {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(storageUri);
  if (!match) throw new SyncBlocked('cover-storage', 'The generated cover is not in DataOps storage.');
  const result = await (s3 ||= new S3Client({})).send(new GetObjectCommand({ Bucket: match[1], Key: match[2] }));
  return Buffer.from(await result.Body!.transformToByteArray());
}
const defaults = { requestBanner, getBannerJob, artifactBytes: s3ArtifactBytes };
let deps = defaults;
/** Replace the renderer boundary (queue, banner job reads, artifact bytes) in tests; everything else runs for real. */
export function setCoverDependenciesForTests(value?: Partial<typeof defaults>): void { deps = { ...defaults, ...value }; }

/** The cover inputs; when any of them changes before the listing exists, the cover is made again. */
export function coverKeyFor(card: Card, format: EventCardFormat): string {
  const speakers = (card.publicSpeakers || []).map((speaker) => [speaker.short, speaker.personId]);
  return createHash('sha256').update(JSON.stringify([COVER_REVISION, card.title, format, speakers, card.eventTime?.startIso ?? null])).digest('hex').slice(0, 32);
}

/** Verified speaker portraits as Card image Files, reusing a File the job already holds; saved before anything can wait. */
async function ensurePortraits(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob, save: Save): Promise<string[]> {
  const portraits = { ...(job.portraits || {}) };
  const fileIds: string[] = [];
  let changed = false;
  for (const speaker of card.publicSpeakers || []) {
    if (!card.people?.includes(speaker.personId)) throw new SyncBlocked('speaker-person', `Link ${speaker.short}'s People entry to this Card, or pick another speaker.`);
    const person = await getPerson(db, speaker.personId);
    if (!person) throw new SyncBlocked('speaker-person', `The People entry for speaker ${speaker.short} no longer exists.`);
    const known = portraits[speaker.short] && await getFile(db, portraits[speaker.short].fileId);
    if (known && known.cardId === card.id && known.checksum === portraits[speaker.short].checksum) { fileIds.push(known.id); continue; }
    if (!await findSpeaker(speaker.short)) throw new SyncBlocked('speaker-unknown', `Speaker "${speaker.short}" is not on datatalks.club. Create the speaker on the website first.`);
    const portrait = await fetchSpeakerPortrait(speaker.short);
    if (!portrait) throw new SyncBlocked('portrait-missing', `Speaker "${speaker.short}" has no published portrait on datatalks.club. Add it on the website, then press Retry.`);
    const filename = `${speaker.short}.${portrait.contentType === 'image/png' ? 'png' : portrait.contentType === 'image/webp' ? 'webp' : 'jpg'}`;
    const stored = await saveFile(`site-speaker-${card.id}`, filename, portrait.bytes, portrait.contentType);
    const file = await createFile(db, {
      taskId: `site-speaker-${card.id}`, cardId: card.id, filename, category: 'image', tags: ['site-speaker-portrait'],
      ...stored, contentType: portrait.contentType, checksum: checksum(portrait.bytes), sizeBytes: portrait.bytes.length,
    });
    portraits[speaker.short] = { fileId: file.id, checksum: file.checksum! };
    fileIds.push(file.id);
    changed = true;
  }
  // The native banner id hashes these File ids: persist them before the render can enter its wait.
  if (changed) { await save({ portraits }); job.portraits = portraits; }
  return fileIds;
}

/** The finished render's artifact, or a wait/block/retry signal. Never re-queues a render that is in flight. */
async function ensureRender(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob, format: EventCardFormat, save: Save): Promise<{ storageUri: string; checksum: string }> {
  let banner = job.bannerJobId ? await deps.getBannerJob(db, job.bannerJobId) : null;
  if (banner && (banner.state === 'queued' || banner.state === 'rendering')) throw new SyncWaiting('cover-rendering', 'Rendering the cover…');
  if (banner?.state === 'failed') {
    if (!RETRYABLE_RENDER_FAILURES.test(banner.error || '')) {
      throw new SyncBlocked('cover-failed', `The cover could not be rendered (${banner.error || 'unknown'}). Check the title length and speaker names, then press Retry.`);
    }
    if ((job.coverRetries || 0) >= COVER_RETRY_LIMIT) throw new SiteError('cover-render-retry', 'The cover renderer kept failing; press Retry to try again.', false);
    await save({ coverRetries: (job.coverRetries || 0) + 1 });
    banner = null;
  }
  if (!banner || banner.state !== 'succeeded') {
    const fileIds = await ensurePortraits(db, card, job, save);
    try {
      banner = await deps.requestBanner(db, card.id, {
        eventType: format, layout: 'square', revision: COVER_REVISION,
        speakers: (card.publicSpeakers || []).map((speaker, index) => ({ personId: speaker.personId, portraitFileId: fileIds[index] })),
      }, 'system:site-publish');
    } catch (error) {
      if (error instanceof BannerInputError) throw new SyncBlocked('cover-input', error.message);
      throw error;
    }
    await save({ bannerJobId: banner.id });
    job.bannerJobId = banner.id;
    if (banner.state === 'failed') throw new SiteError('cover-render-retry', 'The cover could not be queued; DataOps retries automatically.', true);
    if (banner.state !== 'succeeded') throw new SyncWaiting('cover-rendering', 'Rendering the cover…');
  }
  const artifact = banner.artifactId ? await getArtifact(db, banner.artifactId) : null;
  if (!artifact?.storageUri || !artifact.checksum) throw new SyncBlocked('cover-storage', 'The generated cover artifact is missing.');
  return { storageUri: artifact.storageUri, checksum: artifact.checksum };
}

/** The renderer's square template is larger than the website's 1000x1000 picture. */
async function toSitePicture(png: Buffer): Promise<Buffer> {
  const { width, height } = pngDimensions(png);
  if (width !== height) throw new SyncBlocked('cover-shape', 'The square cover template did not produce a square image.');
  if (width === SITE_PICTURE_SIZE) return png;
  const { createCanvas, loadImage } = require('@napi-rs/canvas') as typeof import('@napi-rs/canvas');
  const canvas = createCanvas(SITE_PICTURE_SIZE, SITE_PICTURE_SIZE);
  canvas.getContext('2d').drawImage(await loadImage(png), 0, 0, SITE_PICTURE_SIZE, SITE_PICTURE_SIZE);
  return canvas.toBuffer('image/png');
}

/**
 * The website picture bytes. Throws `SyncWaiting` while the render is queued
 * or running, `SyncBlocked` when something must change, and `SiteError` for a
 * retryable failure.
 */
export async function preparePicture(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob, format: EventCardFormat, save: Save): Promise<Buffer> {
  const key = coverKeyFor(card, format);
  if (job.coverKey !== key) {
    // New inputs: the old render, picture and staged chunks no longer apply. Portrait Files are reused by speaker.
    await save({ coverKey: key, coverRetries: 0 }, ['bannerJobId', 'picture', 'staging']);
    Object.assign(job, { coverKey: key, coverRetries: 0, bannerJobId: undefined, picture: undefined, staging: undefined });
  }
  const taskId = `site-cover-${card.id}`;
  if (job.picture) {
    const picture = job.picture;
    let bytes: Buffer | undefined;
    let location = picture;
    try {
      if (picture.storageUri === undefined) {
        location = { ...picture, ...restoreTaskFileLocation(picture, taskId) };
      }
      bytes = await readFile(location);
    } catch (error) {
      // Preserve the staged upload during transient storage failures.
      if (!(error instanceof FileStorageError) || !['file_not_found', 'file_storage_mismatch'].includes(error.code)) throw error;
    }
    if (bytes && checksum(bytes) === picture.checksum) {
      if (location !== picture) {
        await save({ picture: location });
        job.picture = location;
      }
      return bytes;
    }
    await save({}, ['picture', 'staging']);
    job.picture = undefined; job.staging = undefined;
  }
  const artifact = await ensureRender(db, card, job, format, save);
  const rendered = await deps.artifactBytes(artifact.storageUri);
  if (checksum(rendered) !== artifact.checksum) throw new SyncBlocked('cover-checksum', 'The generated cover does not match its recorded checksum.');
  const bytes = await toSitePicture(rendered);
  const stored = await saveFile(taskId, 'site-cover.png', bytes, 'image/png');
  const picture = { ...stored, checksum: checksum(bytes), sizeBytes: bytes.length, chunkCount: pictureChunkCount(bytes) };
  await save({ picture }, ['staging']);
  job.picture = picture; job.staging = undefined;
  return bytes;
}

/**
 * The automatic cover of a newly published website event.
 *
 * Built from the verified website speaker portraits with the existing native
 * Card banner renderer (`requestBanner`), never a manual image step: the
 * portrait comes from the site's own first-party speaker image, is saved as a
 * Card image File (same MIME, size and origin checks as any site fetch), and
 * the square template output is scaled to the website's 1000x1000 picture.
 */
import { GetObjectCommand, S3Client } from '@aws-sdk/client-s3';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getArtifact } from '../db/artifacts';
import { createFile, getFile } from '../db/files';
import { getPerson } from '../db/people';
import { requestBanner } from '../banners/service';
import { checksum, pngDimensions, BannerInputError } from '../banners/model';
import { getBannerJob } from '../banners/jobs';
import { saveFile } from '../storage';
import type { Card } from '../types';
import type { EventCardFormat } from '../cards/eventFormats';
import { fetchSpeakerPortrait, findSpeaker, SiteError } from './siteClient';
import type { SitePublishJob } from './store';

/** The operator must change something on the Card or the website; DataOps waits instead of retrying. */
export class SyncBlocked extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}
/** Work is in flight (the cover is rendering); the next pass continues. */
export class SyncWaiting extends Error {
  constructor(readonly code: string, message: string) { super(message); }
}

export const COVER_REVISION = 'site-cover-v1';
export const SITE_PICTURE_SIZE = 1000;
const RETRYABLE_RENDER_FAILURES = /^(renderer-cold-activating|queue-delivery-failed|[a-z-]+-temporarily-unavailable|renderer-invocation-failed)$/;
let s3: Pick<S3Client, 'send'> | undefined;
export function setCoverS3ForTests(value?: Pick<S3Client, 'send'>): void { s3 = value; }

export interface CoverResult { bytes: Buffer; portraits: NonNullable<SitePublishJob['portraits']> }

/** Verified speaker portraits as Card image Files, reusing a File the job already holds. */
async function ensurePortraits(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob): Promise<{ portraits: NonNullable<SitePublishJob['portraits']>; fileIds: string[] }> {
  const portraits = { ...(job.portraits || {}) };
  const fileIds: string[] = [];
  for (const speaker of card.publicSpeakers || []) {
    if (!card.people?.includes(speaker.personId)) throw new SyncBlocked('speaker-person', `Link ${speaker.short}'s People entry to this Card, or pick another speaker.`);
    const person = await getPerson(db, speaker.personId);
    if (!person) throw new SyncBlocked('speaker-person', `The People entry for speaker ${speaker.short} no longer exists.`);
    if (!await findSpeaker(speaker.short)) throw new SyncBlocked('speaker-unknown', `Speaker "${speaker.short}" is not on datatalks.club. Create the speaker on the website first.`);
    const known = portraits[speaker.short] && await getFile(db, portraits[speaker.short].fileId);
    if (known && known.cardId === card.id && known.checksum === portraits[speaker.short].checksum) { fileIds.push(known.id); continue; }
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
  }
  return { portraits, fileIds };
}

async function artifactBytes(storageUri: string, expected: string): Promise<Buffer> {
  const match = /^s3:\/\/([^/]+)\/(.+)$/.exec(storageUri);
  if (!match) throw new SyncBlocked('cover-storage', 'The generated cover is not in DataOps storage.');
  const result = await (s3 ||= new S3Client({})).send(new GetObjectCommand({ Bucket: match[1], Key: match[2] }));
  const bytes = Buffer.from(await result.Body!.transformToByteArray());
  if (checksum(bytes) !== expected) throw new SyncBlocked('cover-checksum', 'The generated cover does not match its recorded checksum.');
  return bytes;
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
 * The cover bytes once the native renderer has produced them. Throws
 * `SyncWaiting` while the render is queued or running, `SyncBlocked` when
 * something must change, and `SiteError` for a retryable failure.
 */
async function renderCover(db: DynamoDBDocumentClient, card: Card, job: SitePublishJob, format: EventCardFormat): Promise<CoverResult> {
  const { portraits, fileIds } = await ensurePortraits(db, card, job);
  let banner;
  try {
    banner = await requestBanner(db, card.id, {
      eventType: format, layout: 'square', revision: COVER_REVISION,
      speakers: (card.publicSpeakers || []).map((speaker, index) => ({ personId: speaker.personId, portraitFileId: fileIds[index] })),
    }, 'system:site-publish');
  } catch (error) {
    if (error instanceof BannerInputError) throw new SyncBlocked('cover-input', error.message);
    throw error;
  }
  const current = await getBannerJob(db, banner.id) || banner;
  if (current.state === 'failed') {
    if (RETRYABLE_RENDER_FAILURES.test(current.error || '')) throw new SiteError('cover-render-retry', 'The cover renderer is warming up or busy; DataOps retries automatically.', true);
    throw new SyncBlocked('cover-failed', `The cover could not be rendered (${current.error || 'unknown'}). Check the title length and speaker names, then press Retry.`);
  }
  if (current.state !== 'succeeded' || !current.artifactId) throw new SyncWaiting('cover-rendering', 'Rendering the cover…');
  const artifact = await getArtifact(db, current.artifactId);
  if (!artifact?.storageUri || !artifact.checksum) throw new SyncBlocked('cover-storage', 'The generated cover artifact is missing.');
  const bytes = await toSitePicture(await artifactBytes(artifact.storageUri, artifact.checksum));
  return { bytes, portraits };
}

let preparer = renderCover;
export function setCoverPreparerForTests(value?: typeof renderCover): void { preparer = value ?? renderCover; }
export const prepareCover: typeof renderCover = (...args) => preparer(...args);

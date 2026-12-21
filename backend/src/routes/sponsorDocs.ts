import { guestPortalSlots, recordGuestPortalTimeChoice } from '../events/guestIntakePortal';
import { hydrateGuestEventSlotOptions } from '../sponsorDocs/templates';
import { recordPortalDocEdit } from '../sponsorDocs/portalEditTask';
import { projectDocumentEvent, readDocumentEventMetadata } from '../sponsorDocs/eventMetadata';
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { browserAuthOrigin } from '../auth/browserAuth';
import { headerValue } from '../httpHeaders';
import { normalizeCardLinks } from '../artifactLinks';
import { cardTemplateType, hydrateStructuredCardFields } from '../cards/cardTitleStructure';
import { eventFormatDocTemplateError } from '../cards/eventFormats';
import { getTemplateIdByType } from '../cards/createCard';
import { DOCX_CONTENT_TYPE, markdownToDocx } from '../docs/docxExport';
import { resolveCardQnaProjection } from '../qna/service';
import { getCardConsistent, updateCard } from '../db/cards';
import { getTaskConsistent, listTasksByCardConsistent, TaskVersionConflictError, updateTask } from '../db/tasks';
import {
  getNewsletterIssue,
  listNewsletterIssuesByCardId,
  updateNewsletterIssue,
  type NewsletterIssue,
  type NewsletterSlotPosition,
} from '../db/newsletterIssues';
import { getPodcastEpisode, listPodcastEpisodes, type PodcastEpisode } from '../db/podcastEpisodes';
import {
  checkSponsorDocRateLimit,
  clearSponsorDocRateLimit,
  computeSponsorDocChangedFields,
  createSponsorDoc,
  decryptSponsorDocAccessCode,
  deleteSponsorDoc,
  getLatestSponsorDocRevision,
  getSponsorDocRevision,
  getSponsorDocWithAuthMaterial,
  listAllSponsorDocSummaries,
  listSponsorDocRevisions,
  listSponsorDocSummariesByCardId,
  recordSponsorDocFailedAttempt,
  rotateSponsorDocAccessCode,
  setSponsorDocEmailDelivery,
  SponsorDocVersionConflict,
  updateSponsorDoc,
  verifySponsorDocCodeConstantTime,
  type SponsorDoc,
  type SponsorDocStatus,
} from '../db/sponsorDocs';
import {
  deliverSponsorDocEmail,
  isAutoSendEligibleTemplate,
  renderSponsorDocEmailDraft,
  SPONSOR_DOC_EMAIL_FROM,
  sponsorDocEmailCc,
  type SponsorDocEmailDelivery,
} from '../sponsorDocs/emailDelivery';
import { resolveSponsorDocBooking, type SponsorDocBooking } from '../sponsorDocs/bookingRecipient';
import { resolveInteractiveActor } from '../identity/actor';
import { TeamDirectory } from '../identity/directory';
import { projectCard } from '../identity/projections';
import { recordRequestError } from '../requestErrorLog';
import { sponsorTemplateWithFieldGuidelines } from '../newsletter/sponsorFieldGuidelines';
import { sponsorGuidelineWarnings } from '../newsletter/sponsorGuidelines';
import { newsletterSyncForDoc, summarizeSyncResults, syncSponsorDoc } from '../newsletter/sponsorBlocks';
import { dataImageHost } from './newsletterDraft';
import { BlocksError } from '../newsletter/blocksErrors';
import { scheduledIssuesForDoc, unscheduleDraftsForDocSave } from '../newsletter/docUnschedule';
import { FileStorageError } from '../storage';
import { assertGuestPhotoBytes, assertHostedGuestPhoto, GuestPhotoError } from '../guestPhoto';
import { savePublicImage } from '../publicImages';
import { extractMultipartImageBuffer, publicImagePayload } from './publicImages';
import {
  LEGACY_PODCAST_DOC_TEMPLATES,
  SPONSOR_DOC_CREATABLE_TEMPLATE_KEYS,
  SPONSOR_DOC_TEMPLATES,
  SponsorDocValidationError,
  getSponsorDocTemplate,
  hydratePodcastGuestSlotOptions,
  isSponsorDocTemplateKey,
  renderSponsorDocMarkdownExport,
  cleanPodcastIntroScript,
  speakerContentView,
  speakerTemplateView,
  type SponsorDocTemplateKey,
} from '../sponsorDocs/templates';
import { recordSponsorRouteAfterSend, ROUTE_SOURCE_TASK_REFS, SponsorRouteError } from '../newsletter/sponsorRoute';
import { listNextRecordingSlots } from '../podcast/resolveRecordingSlot';
import type { Card, LambdaEvent, LambdaResponse } from '../types';

const JSON_HEADERS: Record<string, string> = {
  'Content-Type': 'application/json',
  'Cache-Control': 'no-store',
  'Referrer-Policy': 'no-referrer',
};

class SponsorEmailTaskOwnerError extends Error {
  constructor(readonly statusCode: 400 | 404 | 422, message: string) {
    super(message);
  }
}

// Kept separate from http.json/http.noStoreJson: also sends Referrer-Policy: no-referrer, plus optional extraHeaders.
function json(statusCode: number, body: unknown, extraHeaders?: Record<string, string>): LambdaResponse {
  return {
    statusCode,
    headers: extraHeaders ? { ...JSON_HEADERS, ...extraHeaders } : JSON_HEADERS,
    body: JSON.stringify(body),
  };
}

/** The task note for a sent email, then the sponsor route it fixes when the task is `email-sponsor`. */
async function recordSponsorEmailOnTask(
  client: DynamoDBDocumentClient,
  taskId: string | null,
  cardId: string,
  delivery: SponsorDocEmailDelivery,
): Promise<SponsorDocEmailDelivery> {
  const recorded = await recordSponsorEmailNote(client, taskId, cardId, delivery);
  if (taskId && recorded.state === 'sent') await recordSponsorRouteAfterSend(client, taskId, recorded);
  return recorded;
}

async function recordSponsorEmailNote(
  client: DynamoDBDocumentClient,
  taskId: string | null,
  cardId: string,
  delivery: SponsorDocEmailDelivery,
): Promise<SponsorDocEmailDelivery> {
  if (!taskId || delivery.state !== 'sent' || !delivery.messageId) return delivery;
  const noteText = `Sponsor document email sent (Gmail message ID: ${delivery.messageId})`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const task = await getTaskConsistent(client, taskId);
    if (!task) throw new SponsorEmailTaskOwnerError(404, `Task ${taskId} not found`);
    if (task.cardId !== cardId) throw new SponsorEmailTaskOwnerError(400, `Task ${taskId} is not linked to this sponsor document`);
    if ((task.notesLog || []).some((note) => note.text === noteText)) return { ...delivery, taskId };
    const now = new Date().toISOString();
    try {
      await updateTask(client, task.id, {
        currentTask: task,
        expectedVersion: task.version,
        patch: {
          notesLog: [...(task.notesLog || []), { id: randomUUID(), text: noteText, authorId: 'system:sponsor-doc-email', createdAt: now }],
        },
        historyEvents: [{
          id: randomUUID(),
          taskId: task.id,
          cardId,
          action: 'noted',
          actorId: 'system:sponsor-doc-email',
          note: noteText,
          createdAt: now,
        }],
        actorId: 'system:sponsor-doc-email',
        triggerKind: 'sponsor-doc-email-sent',
      });
      return { ...delivery, taskId };
    } catch (error) {
      if (!(error instanceof TaskVersionConflictError) || attempt === 2) throw error;
    }
  }
  return { ...delivery, taskId };
}

async function assertSponsorEmailTaskOwner(
  client: DynamoDBDocumentClient,
  taskId: string | null,
  cardId: string,
): Promise<void> {
  if (!taskId) throw new SponsorEmailTaskOwnerError(400, 'A linked task is required to send a sponsor document email');
  const task = await getTaskConsistent(client, taskId);
  if (!task) throw new SponsorEmailTaskOwnerError(404, `Task ${taskId} not found`);
  if (task.cardId !== cardId) throw new SponsorEmailTaskOwnerError(400, `Task ${taskId} is not linked to this sponsor document`);
}

/**
 * The Task that owns a staff send's sent-message record, resolved from the
 * document's Card: its `email-sponsor` Task (`secondary-email-sponsor` for a
 * secondary-slot document). Never guessed: no Card, no such Task, or more
 * than one candidate is a 422 naming what is missing.
 */
export async function resolveSponsorEmailOwningTaskId(
  client: DynamoDBDocumentClient,
  doc: Pick<SponsorDoc, 'id' | 'cardId' | 'template'>,
): Promise<string> {
  if (!doc.cardId) {
    throw new SponsorEmailTaskOwnerError(422, `Sponsor document ${doc.id} has no linked Card, so the Task that owns the sent email cannot be found`);
  }
  const candidates = (await listTasksByCardConsistent(client, doc.cardId))
    .filter((task) => task.templateTaskRef && ROUTE_SOURCE_TASK_REFS[task.templateTaskRef]);
  const position = doc.template === 'newsletter-secondary' ? 'secondary' : 'primary';
  const sameSlot = candidates.filter((task) => ROUTE_SOURCE_TASK_REFS[task.templateTaskRef as string] === position);
  const pool = sameSlot.length ? sameSlot : candidates;
  if (pool.length === 1) return pool[0].id;
  if (!pool.length) {
    throw new SponsorEmailTaskOwnerError(422, `Card ${doc.cardId} has no email-sponsor Task, so the sent email cannot be recorded. Add the Task to the Card, then send again.`);
  }
  throw new SponsorEmailTaskOwnerError(422, `Card ${doc.cardId} has ${pool.length} email-sponsor Tasks (${pool.map((task) => task.id).join(', ')}); cannot tell which one owns this email`);
}

function parseBody(rawBody: string | null | undefined): Record<string, unknown> | null {
  if (!rawBody) return {};
  if (typeof rawBody === 'object') return rawBody as Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Guest event forms carry a `photoUrl` portrait field held to the guest photo rule. */
function templateHasGuestPhoto(template: string): boolean {
  if (!isSponsorDocTemplateKey(template)) return false;
  return getSponsorDocTemplate(template).sections.some((section) => section.fields.some((field) => field.key === 'photoUrl'));
}

/** A guest form save that points the photo at a newly hosted image must meet the guest photo rule. */
/** Whether a save would change what a newsletter draft stages from the doc (content, title or template). */
function docSaveChangesContent(doc: { template: string; title?: string; content?: Record<string, unknown> }, body: Record<string, unknown>): boolean {
  if (body.template !== undefined && body.template !== doc.template) return true;
  if (typeof body.title === 'string' && body.title !== doc.title) return true;
  if (!body.content || typeof body.content !== 'object') return false;
  const before = doc.content || {};
  return Object.entries(body.content as Record<string, unknown>).some(([key, value]) => String(value ?? '') !== String(before[key] ?? ''));
}

async function assertChangedGuestPhoto(template: string, before: Record<string, string> | undefined, content: unknown): Promise<void> {
  if (!content || typeof content !== 'object' || !Object.hasOwn(content, 'photoUrl') || !templateHasGuestPhoto(template)) return;
  const next = String((content as Record<string, unknown>).photoUrl ?? '').trim();
  if (!next || next === String(before?.photoUrl ?? '').trim()) return;
  try {
    await assertHostedGuestPhoto(next);
  } catch (err) {
    if (err instanceof GuestPhotoError) throw new SponsorDocValidationError({ photoUrl: err.message });
    throw err;
  }
}

function requestIp(event: LambdaEvent): string {
  const forwarded = headerValue(event.headers, 'x-forwarded-for');
  return forwarded.split(',')[0].trim() || 'unknown';
}

/** Canonical public materials page for each event or sponsorship template. */
export function sponsorDocPathForTemplate(template: string | null | undefined): string {
  if (template === 'webinar') return '/webinar-docs';
  if (template === 'workshop') return '/workshop-docs';
  if (template === 'podcast' || String(template || '').startsWith('podcast-')) return '/podcast-docs';
  return '/sponsor-docs';
}

/**
 * Retired legacy podcast prep doc IDs (episode-brief, run-sheet, guest-research)
 * whose content was folded into their card's single canonical `podcast` doc.
 */
const LEGACY_PODCAST_DOC_REDIRECTS: Record<string, string> = {
  'sdoc-f32e2d0cf444d425': 'sdoc-bd8460a27de69e0f',
  'sdoc-d3d717c93b05a84a': 'sdoc-bd8460a27de69e0f',
  'sdoc-f9eb105e3012e950': 'sdoc-bd8460a27de69e0f',
  'sdoc-fae3a5e82bd086bd': 'sdoc-c894d8bdd8ce41e0',
  'sdoc-8f7ca07b1e5952b2': 'sdoc-c894d8bdd8ce41e0',
  'sdoc-733deeacbf0c82d8': 'sdoc-c894d8bdd8ce41e0',
  'sdoc-200f61d017046c1e': 'sdoc-3c7c75fa8d78f881',
  'sdoc-02d072778a589afe': 'sdoc-3c7c75fa8d78f881',
  'sdoc-2eb9c9ab245386f4': 'sdoc-3c7c75fa8d78f881',
  'sdoc-e75c1e639da13f62': 'sdoc-01bb8ebd2e1a34f3f0b705c5',
  'sdoc-5e1d0241335b4681': 'sdoc-dd879cbb9b1917f0',
  'sdoc-77041907581c35c4': 'sdoc-dd879cbb9b1917f0',
  'sdoc-a58585451c05d994': 'sdoc-dd879cbb9b1917f0',
  'sdoc-5c4365c902518892': 'sdoc-88fcb2ee31012cd1',
  'sdoc-8242c4772ed42031': 'sdoc-88fcb2ee31012cd1',
  'sdoc-ab6c1449b9e97ce7': 'sdoc-88fcb2ee31012cd1',
  'sdoc-0c3846ea08efb724': 'sdoc-c8b13d5253fad7e1f628b225',
  'sdoc-961abc2f0100fa43': 'sdoc-c8b13d5253fad7e1f628b225',
  'sdoc-feeaf44bb31cf54b': 'sdoc-c8b13d5253fad7e1f628b225',
  'sdoc-7b8854fadfdc25ff': 'sdoc-40fa43800c86d13b',
  'sdoc-1ce72f3b936c143b': 'sdoc-40fa43800c86d13b',
  'sdoc-03a28cc607f84e38': 'sdoc-40fa43800c86d13b',
  'sdoc-83b036321c1e76af': 'sdoc-e7a941b39daa3804',
  'sdoc-2005735767baa70c': 'sdoc-e7a941b39daa3804',
  'sdoc-aaf40109b792a683': 'sdoc-e7a941b39daa3804',
  'sdoc-5a2eb0a393452ef9': 'sdoc-60478c50f377c561',
  'sdoc-96522ddf73f5db3b': 'sdoc-60478c50f377c561',
  'sdoc-4e725d97980b9ac2': 'sdoc-60478c50f377c561',
};

/**
 * Redirect legacy `/sponsor-docs/:id` requests for podcast/webinar/workshop
 * documents to their canonical `/podcast-docs/:id` (or webinar/workshop) URL,
 * and redirect retired legacy podcast prep doc IDs to their card's canonical
 * `/podcast-docs/:id`, preserving query parameters (e.g. `?code=...`).
 */
export async function redirectLegacySponsorDocPath(
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if ((event.httpMethod || 'GET').toUpperCase() !== 'GET') return null;
  const match = /^\/(sponsor-docs|podcast-docs)\/([^/?#]+)\/?$/.exec(event.path || '');
  if (!match) return null;
  const prefix = match[1];
  const docId = decodeURIComponent(match[2]);
  const rawQuery = event.queryStringParameters && Object.keys(event.queryStringParameters).length > 0
    ? `?${new URLSearchParams(
      Object.entries(event.queryStringParameters).filter((e): e is [string, string] => typeof e[1] === 'string'),
    ).toString()}`
    : '';
  const retiredTarget = LEGACY_PODCAST_DOC_REDIRECTS[docId];
  if (retiredTarget) {
    return {
      statusCode: 302,
      headers: {
        Location: `/podcast-docs/${encodeURIComponent(retiredTarget)}${rawQuery}`,
        'Cache-Control': 'no-store',
        'Referrer-Policy': 'no-referrer',
      },
      body: '',
    };
  }
  if (prefix !== 'sponsor-docs') return null;
  const loaded = await getSponsorDocWithAuthMaterial(client, docId);
  if (!loaded) return null;
  const canonicalPrefix = sponsorDocPathForTemplate(loaded.doc.template);
  if (canonicalPrefix === '/sponsor-docs') return null;
  return {
    statusCode: 302,
    headers: {
      Location: `${canonicalPrefix}/${encodeURIComponent(docId)}${rawQuery}`,
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
    body: '',
  };
}

export function sponsorDocPortalBaseUrl(event: LambdaEvent): string {
  const browserOrigin = browserAuthOrigin();
  if (browserOrigin) return browserOrigin.replace(/\/$/, '');
  const configured = process.env.DATAOPS_PORTAL_URL || '';
  if (configured) return configured.replace(/\/$/, '');
  const host = headerValue(event.headers, 'x-forwarded-host') || headerValue(event.headers, 'host');
  const forwardedProto = headerValue(event.headers, 'x-forwarded-proto');
  if (host) {
    const isLoopback = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host);
    const proto = forwardedProto || (isLoopback ? 'http' : 'https');
    return `${proto}://${host}`;
  }
  return 'https://ops.dtcdev.click';
}

/**
 * Anonymous external sponsor requests are allowed to reach `/api/sponsor-docs/:id`
 * (`GET` and `PUT`) and `/api/sponsor-docs/:id/export` (`GET`), where they are
 * gated by the document's per-doc access code and rate limiter.
 */
export function isAnonymousSponsorDocRequest(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if ((m === 'GET' || m === 'PUT') && /^\/api\/sponsor-docs\/[^/]+\/?$/.test(path)) {
    const segment = path.replace(/^\/api\/sponsor-docs\//, '').replace(/\/$/, '');
    return segment !== 'templates';
  }
  if (m === 'GET' && /^\/api\/sponsor-docs\/[^/]+\/export\/?$/.test(path)) {
    return true;
  }
  if (m === 'POST' && /^\/api\/sponsor-docs\/[^/]+\/images\/?$/.test(path)) {
    return true;
  }
  return false;
}

/**
 * Browser page and static assets required to render the standalone `/sponsor-docs/:id`
 * editor for an external sponsor who has no DataOps portal session cookie.
 */
export function isAnonymousSponsorDocAsset(method: string, path: string): boolean {
  if (method.toUpperCase() !== 'GET') return false;
  if (/^\/(sponsor-docs|podcast-docs|guest-docs|webinar-docs|workshop-docs)\/[^/]+\/?$/.test(path)) return true;
  return (
    path === '/src/sponsor-doc-page.js'
    || path === '/src/core/guarded-fetch.js'
    || path === '/src/core/dates.js'
    || path === '/src/surfaces/operations/sponsor-docs.js'
    || path === '/src/surfaces/operations/sponsor-doc-gate.js'
    || path === '/src/surfaces/operations/sponsor-doc-select.js'
    || path === '/src/surfaces/operations/sponsor-doc-radio.js'
    || path === '/src/surfaces/operations/sponsor-doc-bullets.js'
    || path === '/src/surfaces/operations/sponsor-doc-newsletter-sync.js'
    || path === '/src/surfaces/operations/sponsor-doc-visual.js'
    || path === '/src/surfaces/operations/sponsor-doc-x-thread.js'
    || path === '/src/surfaces/operations/sponsor-doc-autosave.js'
    || path === '/src/surfaces/operations/sponsor-doc-files.js'
    || path === '/src/surfaces/operations/sponsor-doc-email-card.js'
    || path === '/src/surfaces/operations/sponsor-doc-event-time.js'
    || path === '/src/surfaces/operations/sponsor-doc-guest-schedule.js'
    || path === '/src/surfaces/operations/sponsor-doc-podcast.js'
    || path === '/src/surfaces/operations/podcast-interview-questions.js'
    || path === '/src/styles/sponsor-docs.css'
    || path.startsWith('/src/dakit/')
  );
}

function extractProvidedAccessCode(
  event: LambdaEvent,
  body?: Record<string, unknown> | null,
): string {
  const fromHeader = headerValue(event.headers, 'x-sponsor-doc-code');
  if (fromHeader) return fromHeader;
  const fromQuery = event.queryStringParameters?.code;
  if (typeof fromQuery === 'string' && fromQuery.length > 0) return fromQuery;
  if (body && typeof body.code === 'string' && body.code.length > 0) return body.code;
  return '';
}

async function inferTemplateForCard(
  client: DynamoDBDocumentClient,
  card: Card,
  slotHint?: string,
): Promise<SponsorDocTemplateKey> {
  if (slotHint === 'secondary') return 'newsletter-secondary';
  if (slotHint === 'primary' || slotHint === 'main') return 'newsletter-main';
  if (slotHint === 'standalone' || slotHint === 'stand-alone') return 'newsletter-standalone';

  const templateIdByType = await getTemplateIdByType(client);
  const cType = cardTemplateType(card, templateIdByType);
  const combinedText = `${card.title || ''} ${(card.tags || []).join(' ')} ${card.description || ''}`.toLowerCase();

  if (cType === 'webinar' || cType === 'workshop' || cType === 'podcast') return cType;
  if (/\bworkshop\b/.test(combinedText)) return 'workshop';
  if (/\bwebinar\b/.test(combinedText)) return 'webinar';

  if (/\bpodcast\b/.test(combinedText)) {
    return 'podcast';
  }

  const issues = await listNewsletterIssuesByCardId(client, card.id);
  if (issues.length > 0) {
    const issue = issues[0];
    if (issue.kind === 'standalone') return 'newsletter-standalone';
    if (
      issue.kind === 'weekly'
      && !issue.slots?.primary?.sponsor
      && issue.slots?.secondary?.sponsor
    ) {
      return 'newsletter-secondary';
    }
  }

  if (/\bstand-?alone\b|\bdedicated\b/.test(combinedText)) {
    return 'newsletter-standalone';
  }
  if (/\bsecondary\b/.test(combinedText)) {
    return 'newsletter-secondary';
  }
  return 'newsletter-main';
}

/** After a type switch, point the owning Card's document link at the new page and label. */
async function relinkCardToDoc(
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
  after: SponsorDoc,
): Promise<void> {
  const card = await getCardConsistent(client, after.cardId);
  if (!card || !Array.isArray(card.cardLinks)) return;
  const docSuffixes = ['/sponsor-docs', '/podcast-docs', '/webinar-docs', '/workshop-docs']
    .map((prefix) => `${prefix}/${encodeURIComponent(after.id)}`);
  const newUrl = `${sponsorDocPortalBaseUrl(event)}${sponsorDocPathForTemplate(after.template)}/${encodeURIComponent(after.id)}`;
  let changed = false;
  const nextLinks = card.cardLinks.map((item) => {
    if (!docSuffixes.some((suffix) => String(item.url || '').endsWith(suffix))) return item;
    if (item.name === after.linkType && item.url === newUrl) return item;
    changed = true;
    return { ...item, name: after.linkType, url: newUrl };
  });
  if (!changed) return;
  await updateCard(client, card.id, {
    expectedVersion: card.version,
    patch: { cardLinks: normalizeCardLinks(nextLinks) as Card['cardLinks'] },
  });
}

/**
 * True when an unsent email record was prepared for another booking than the
 * slot's current one (the slot was rebooked after the record was written).
 */
function isStaleEmailRecord(record: SponsorDocEmailDelivery | null | undefined, booking: SponsorDocBooking | null): boolean {
  if (!record || record.state === 'sent' || !booking) return false;
  if (Boolean(record.ownCourse) !== booking.ownCourse) return true;
  const advertiser = String(booking.advertiserName || '').trim();
  if (!advertiser) return false;
  if (record.sponsorName) return record.sponsorName !== advertiser;
  // Records written before they named their advertiser start the subject with it.
  return Boolean(record.subject) && !record.subject.startsWith(`${advertiser} +`);
}

function optionalBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined;
}

async function buildDocResponsePayload(
  doc: SponsorDoc,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
  options: {
    viewerRole: 'staff' | 'sponsor';
    accessCode?: string | null;
  },
) {
  doc = await projectDocumentEvent(client, doc);
  if (doc.template === 'podcast' && doc.content?.introScript) {
    doc = { ...doc, content: { ...doc.content, introScript: cleanPodcastIntroScript(doc.content.introScript) } };
  }
  const base = sponsorDocPortalBaseUrl(event);
  const docPath = sponsorDocPathForTemplate(doc.template);
  const docUrl = `${base}${docPath}/${encodeURIComponent(doc.id)}`;
  let templateDefinition = await sponsorTemplateWithFieldGuidelines(getSponsorDocTemplate(doc.template));
  let intakeSlots = null;
  if (['podcast', 'webinar', 'workshop'].includes(doc.template)) {
    try { intakeSlots = await guestPortalSlots(client, doc); } catch { /* Confirmation stays available when alternate availability is unavailable. */ }
  }
  if (intakeSlots) {
    templateDefinition = hydrateGuestEventSlotOptions(templateDefinition, intakeSlots, { label: doc.eventMetadata?.label, startIso: doc.eventMetadata?.startIso, endIso: doc.eventMetadata?.endIso });
  } else if (doc.template === 'podcast') {
    try {
      const next = await listNextRecordingSlots(client, 6);
      const proposedLabel = String(doc.content?.proposedSlotLabel || '').trim() || null;
      templateDefinition = hydratePodcastGuestSlotOptions(
        templateDefinition,
        next.slots || [],
        proposedLabel,
      );
    } catch {
      // Keep static confirm/none-fit options if occupancy load fails.
    }
  }
  const markdownExport = renderSponsorDocMarkdownExport(doc);

  if (options.viewerRole === 'staff') {
    const accessCode = options.accessCode || null;
    const shareUrl = accessCode
      ? `${docUrl}?code=${encodeURIComponent(accessCode)}`
      : null;
    let emailDraft = null;
    let emailRecordStale = false;
    if (accessCode && shareUrl) {
      // Newsletter documents address the slot's current booking contact, so
      // a rebooked slot never greets the previous sponsor's contact.
      const booking = await resolveSponsorDocBooking(client, doc).catch(() => null);
      emailRecordStale = isStaleEmailRecord(doc.emailDelivery, booking);
      const recipient = booking
        ? booking.contact
        : doc.emailDelivery?.to ? { email: doc.emailDelivery.to, name: doc.emailDelivery.recipientName } : null;
      try {
        const rendered = await renderSponsorDocEmailDraft({
          template: doc.template,
          sponsorName: booking?.advertiserName || doc.sponsorName,
          recipientName: booking ? booking.contact?.name || null : doc.emailDelivery?.recipientName || null,
          publicationDate: doc.eventMetadata?.label || doc.publicationDate,
          shareUrl,
          accessCode,
        });
        const cc = sponsorDocEmailCc(doc.template, booking);
        emailDraft = {
          ...rendered,
          from: SPONSOR_DOC_EMAIL_FROM,
          to: recipient?.email || null,
          ...(recipient?.name ? { recipientName: recipient.name } : {}),
          cc,
          ...(booking ? { ownCourse: booking.ownCourse, recipientSource: booking.source } : {}),
        };
      } catch {
        // A form remains readable when the private email template is offline.
      }
    }
    let hostContext:
      | {
          cardId: string | null;
          sponsored: boolean;
          qna: Card['qna'] | null;
        }
      | undefined;
    if (doc.template === 'podcast') {
      let ownerCard: Card | null = null;
      try {
        ownerCard = doc.cardId ? await getCardConsistent(client, doc.cardId) : null;
        if (!ownerCard && doc.cardId) {
          const ep = await getPodcastEpisode(client, doc.cardId);
          if (ep?.cardId) ownerCard = await getCardConsistent(client, ep.cardId);
        }
      } catch {
        // Keep the document readable when host context lookup fails.
      }
      let projectedQna: Card['qna'] | null = null;
      if (ownerCard) {
        try {
          const projection = await resolveCardQnaProjection(client, ownerCard);
          projectedQna = projection.shared?.room ?? projection.qna ?? null;
        } catch {
          projectedQna = ownerCard.qna?.questionsSavedAt ? ownerCard.qna : null;
        }
      }
      hostContext = {
        cardId: ownerCard?.id || null,
        sponsored: ownerCard?.sponsored === true,
        qna: projectedQna,
      };
    }
    return {
      ...doc,
      viewerRole: 'staff' as const,
      templateDefinition,
      docUrl,
      shareUrl,
      accessCode,
      emailDraft,
      ...(emailRecordStale ? { emailRecordStale: true } : {}),
      markdownExport,
      ...(hostContext ? { hostContext } : {}),
    };
  }

  const speakerDoc = { ...doc, content: speakerContentView(doc.template, doc.content) };
  const { emailDelivery: _omittedEmailDelivery, ...safeSpeakerDoc } = speakerDoc;
  return {
    ...safeSpeakerDoc,
    viewerRole: 'sponsor' as const,
    templateDefinition: speakerTemplateView(templateDefinition),
    docUrl,
    markdownExport: renderSponsorDocMarkdownExport(speakerDoc),
  };
}

async function resolveStaffOrSponsorAccess(
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
  permission: 'work-read' | 'work-write',
  body?: Record<string, unknown> | null,
): Promise<{
  isStaff: boolean;
  staffActorId?: string;
  staffActorName?: string | null;
}> {
  const userIdHeader = headerValue(event.headers, 'x-user-id');
  const forceAnonymous = headerValue(event.headers, 'x-sponsor-doc-anonymous') === 'true';
  const hasExplicitCode = Boolean(extractProvidedAccessCode(event, body));
  const skipAuth = process.env.NODE_ENV === 'test' && process.env.SKIP_AUTH === 'true';

  if (!forceAnonymous && (userIdHeader || (skipAuth && !hasExplicitCode))) {
    const resolved = await resolveInteractiveActor(client, event, permission);
    if (resolved.ok) {
      let actorName: string | null = null;
      if (resolved.actor.id) {
        const proj = await new TeamDirectory(client).project(resolved.actor.id);
        actorName = proj.name;
      }
      return {
        isStaff: true,
        staffActorId: resolved.actor.id || 'staff',
        staffActorName: actorName || 'DataOps Staff',
      };
    }
  }
  return { isStaff: false };
}

async function verifyExternalCodeForDoc(
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
  docId: string,
  providedCode: string,
): Promise<
  | { ok: true; doc: SponsorDoc }
  | { ok: false; response: LambdaResponse }
> {
  const ip = requestIp(event);
  const rate = await checkSponsorDocRateLimit(client, docId, ip);
  if (!rate.allowed) {
    return {
      ok: false,
      response: json(
        429,
        {
          error: 'Too many failed access code attempts. Please wait and try again.',
          code: 'rate_limited',
          retryAfterSeconds: rate.retryAfterSeconds,
        },
        { 'Retry-After': String(rate.retryAfterSeconds) },
      ),
    };
  }

  const loaded = await getSponsorDocWithAuthMaterial(client, docId);
  if (!providedCode.trim()) {
    return {
      ok: false,
      response: json(401, {
        error: 'Access code is required to view or edit this document.',
        code: 'access_code_required',
      }),
    };
  }

  const valid = verifySponsorDocCodeConstantTime(
    providedCode,
    loaded ? loaded.accessCodeHash : '',
  );
  if (!loaded || !valid) {
    const afterFail = await recordSponsorDocFailedAttempt(client, docId, ip);
    if (!afterFail.allowed) {
      return {
        ok: false,
        response: json(
          429,
          {
            error: 'Too many failed access code attempts. Please wait and try again.',
            code: 'rate_limited',
            retryAfterSeconds: afterFail.retryAfterSeconds,
          },
          { 'Retry-After': String(afterFail.retryAfterSeconds) },
        ),
      };
    }
    return {
      ok: false,
      response: json(403, {
        error: 'Invalid access code.',
        code: 'invalid_access_code',
      }),
    };
  }

  await clearSponsorDocRateLimit(client, docId, ip);
  if (getSponsorDocTemplate(loaded.doc.template).staffOnly) {
    return {
      ok: false,
      response: json(403, {
        error: 'This document is for staff only.',
        code: 'staff_only_document',
      }),
    };
  }
  return { ok: true, doc: loaded.doc };
}

export async function handleSponsorDocRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (!path.startsWith('/api/sponsor-docs')) return null;

  try {
    const suffix = path.slice('/api/sponsor-docs'.length);
    const m = method.toUpperCase();

    // GET /api/sponsor-docs/templates
    if (m === 'GET' && /^\/templates\/?$/.test(suffix)) {
      const actor = await resolveInteractiveActor(client, event, 'work-read');
      if (!actor.ok) return actor.response;
      return json(200, {
        templates: SPONSOR_DOC_CREATABLE_TEMPLATE_KEYS.map((key) => SPONSOR_DOC_TEMPLATES[key]),
      });
    }

    // Collection: GET /api/sponsor-docs, POST /api/sponsor-docs
    if (suffix === '' || suffix === '/') {
      if (m === 'GET') {
        const actor = await resolveInteractiveActor(client, event, 'work-read');
        if (!actor.ok) return actor.response;
        const cardId = (event.queryStringParameters?.cardId || '').trim();
        const docs = cardId
          ? await listSponsorDocSummariesByCardId(client, cardId)
          : await listAllSponsorDocSummaries(client);
        const base = sponsorDocPortalBaseUrl(event);
        return json(200, {
          docs: docs.map((d) => ({
            ...d,
            docUrl: `${base}${sponsorDocPathForTemplate(d.template)}/${encodeURIComponent(d.id)}`,
          })),
        });
      }

      if (m === 'POST') {
        const actor = await resolveInteractiveActor(client, event, 'work-write');
        if (!actor.ok) return actor.response;
        const body = parseBody(event.body);
        if (!body) return json(400, { error: 'Invalid JSON body' });

        // Copy authored content only. createSponsorDoc supplies a new identity,
        // access code, draft status, author, timestamps and version.
        if (body.from !== undefined) {
          if (typeof body.from !== 'string' || !body.from.trim()) {
            return json(400, { error: 'from must be a document ID', code: 'invalid_source' });
          }
          const source = await getSponsorDocWithAuthMaterial(client, body.from.trim());
          if (!source) return json(404, { error: 'Source document not found', code: 'sponsor_doc_not_found' });
          if (body.template !== undefined && body.template !== source.doc.template) {
            return json(400, { error: 'A copy must use the source document template', code: 'template_mismatch' });
          }
          body.template = source.doc.template;
          if (body.title === undefined) body.title = source.doc.title;
          body.content = {
            ...source.doc.content,
            ...(body.content && typeof body.content === 'object' && !Array.isArray(body.content) ? body.content : {}),
          };
        }

        const rawTargetId = typeof body.cardId === 'string' && body.cardId.trim()
          ? body.cardId.trim()
          : typeof body.issueId === 'string' && body.issueId.trim()
            ? body.issueId.trim()
            : typeof body.episodeId === 'string' && body.episodeId.trim()
              ? body.episodeId.trim()
              : '';
        if (!rawTargetId) {
          return json(400, { error: 'cardId is required', code: 'missing_card_id' });
        }

        let existingCard = await getCardConsistent(client, rawTargetId);
        let existingIssue: NewsletterIssue | null = null;
        let existingEpisode: PodcastEpisode | null = null;

        if (existingCard) {
          const issues = await listNewsletterIssuesByCardId(client, existingCard.id);
          if (issues.length > 0) existingIssue = issues[0];
        } else {
          existingIssue = await getNewsletterIssue(client, rawTargetId);
          if (existingIssue && existingIssue.cardId) {
            existingCard = await getCardConsistent(client, existingIssue.cardId);
          }
          if (!existingIssue) {
            existingEpisode = await getPodcastEpisode(client, rawTargetId);
            if (existingEpisode && existingEpisode.cardId) {
              existingCard = await getCardConsistent(client, existingEpisode.cardId);
            }
          }
        }

        if (!existingCard && !existingIssue && !existingEpisode) {
          return json(404, { error: 'Card not found', code: 'card_not_found' });
        }

        const templateIdByType = await getTemplateIdByType(client);
        let hydratedCard: Card | null = null;
        if (existingCard) {
          hydratedCard = { ...existingCard };
          hydrateStructuredCardFields(hydratedCard, templateIdByType);
        }

        const slotHint = typeof body.slot === 'string' ? body.slot.trim().toLowerCase() : undefined;
        const standaloneFlag = body.standalone === true
          || body.standalone === 'true'
          || slotHint === 'standalone'
          || slotHint === 'stand-alone';

        let template: SponsorDocTemplateKey;
        if (body.template !== undefined && body.template !== null && String(body.template).trim() !== '') {
          const requested = String(body.template).trim();
          if (!isSponsorDocTemplateKey(requested) || LEGACY_PODCAST_DOC_TEMPLATES.includes(requested)) {
            return json(400, {
              error: `Invalid template "${requested}". Must be one of: ${SPONSOR_DOC_CREATABLE_TEMPLATE_KEYS.join(', ')}`,
              code: 'invalid_template',
            });
          }
          template = requested;
        } else if (standaloneFlag) {
          template = 'newsletter-standalone';
        } else if (slotHint === 'secondary') {
          template = 'newsletter-secondary';
        } else if (slotHint === 'primary' || slotHint === 'main') {
          template = existingIssue?.kind === 'standalone' ? 'newsletter-standalone' : 'newsletter-main';
        } else if (existingEpisode) {
          template = 'podcast';
        } else if (existingIssue && !existingCard) {
          if (existingIssue.kind === 'standalone') {
            template = 'newsletter-standalone';
          } else if (!existingIssue.slots?.primary?.sponsor && existingIssue.slots?.secondary?.sponsor) {
            template = 'newsletter-secondary';
          } else {
            template = 'newsletter-main';
          }
        } else if (existingCard) {
          template = await inferTemplateForCard(client, existingCard, slotHint);
        } else {
          template = 'newsletter-main';
        }

        // Event cards (podcast, webinar, workshop) never create sponsor-docs.
        const cardType = existingCard ? (cardTemplateType(existingCard, templateIdByType) || '') : '';
        if ((existingEpisode || ['podcast', 'webinar', 'workshop'].includes(cardType)) && template.startsWith('newsletter-')) {
          return json(422, {
            error: 'Event cards (podcast, webinar, workshop) do not use sponsorship documents.',
            code: 'event_card_no_sponsor_docs',
          });
        }

        // An event Card carries only its format's documents: a workshop
        // document cannot hang off a podcast Card, and vice versa. Newsletter
        // Cards keep their existing slot behaviour.
        if (existingCard) {
          const cardFormatError = eventFormatDocTemplateError(
            cardTemplateType(existingCard, templateIdByType),
            template,
          );
          if (cardFormatError) {
            return json(422, { error: cardFormatError, code: 'doc_template_format_mismatch' });
          }
        }

        const eventDocumentTemplate = getSponsorDocTemplate(template).metadataSource === 'card-event';
        if (eventDocumentTemplate && !existingCard && !existingEpisode) {
          return json(422, { error: 'Link this event document to a Card first.', code: 'event_card_required' });
        }

        // Enforce max ONE podcast document per podcast card.
        const ownerForCheck = existingCard?.id || existingIssue?.id || existingEpisode?.id || '';
        if (template === 'podcast' && ownerForCheck) {
          const existingDocs = await listSponsorDocSummariesByCardId(client, ownerForCheck);
          const existingPodcastDoc = existingDocs.find((d) => d.template === 'podcast');
          if (existingPodcastDoc) {
            return json(409, {
              error: `This podcast card already has a guest document (${existingPodcastDoc.id}). Only one podcast document is allowed per card.`,
              code: 'podcast_doc_already_exists',
              existingDocId: existingPodcastDoc.id,
            });
          }
        }

        const publicationDate = typeof body.publicationDate === 'string' && body.publicationDate.trim()
          ? body.publicationDate.trim()
          : existingIssue?.publicationDate
            || existingEpisode?.releaseDate
            || existingEpisode?.recordingDate
            || (hydratedCard?.anchorDate ? String(hydratedCard.anchorDate).slice(0, 10) : null);

        let sponsorName: string | null = null;
        if (typeof body.sponsorName === 'string' && body.sponsorName.trim()) {
          sponsorName = body.sponsorName.trim();
        } else if (template === 'newsletter-secondary') {
          sponsorName = existingIssue?.slots?.secondary?.sponsor
            || hydratedCard?.secondarySponsors?.[0]
            || hydratedCard?.sponsor
            || existingIssue?.slots?.primary?.sponsor
            || null;
        } else if (template === 'webinar' || template === 'workshop') {
          sponsorName = hydratedCard?.people?.[0] || null;
        } else if (template === 'podcast' || template.startsWith('podcast-')) {
          sponsorName = hydratedCard?.sponsor
            || hydratedCard?.people?.[0]
            || existingEpisode?.guests?.[0]?.name
            || null;
        } else {
          sponsorName = existingIssue?.slots?.primary?.sponsor
            || hydratedCard?.sponsor
            || hydratedCard?.people?.[0]
            || null;
        }

        let title = typeof body.title === 'string' ? body.title.trim() : '';
        if (!title) {
          if (publicationDate && sponsorName) {
            title = `${publicationDate} - ${sponsorName}`;
          } else if (publicationDate && hydratedCard?.title) {
            title = `${publicationDate} - ${hydratedCard.title}`;
          } else if (publicationDate && existingEpisode?.title) {
            title = `${publicationDate} - ${existingEpisode.title}`;
          } else {
            title = hydratedCard?.title || existingEpisode?.title || getSponsorDocTemplate(template).label;
          }
        }

        const linkType = typeof body.linkType === 'string' && body.linkType.trim()
          ? body.linkType.trim()
          : getSponsorDocTemplate(template).defaultLinkType;

        const directory = new TeamDirectory(client);
        const staffProj = actor.actor.id ? await directory.project(actor.actor.id) : null;
        const ownerRecordId = existingCard?.id || existingIssue?.id || existingEpisode!.id;
        const explicitRecipient = typeof body.recipientEmail === 'string' && body.recipientEmail.trim()
          ? body.recipientEmail.trim()
          : typeof body.to === 'string' && body.to.trim()
            ? body.to.trim()
            : null;
        const booking = await resolveSponsorDocBooking(client, { cardId: ownerRecordId, template, sponsorName });
        // An own-course slot's advertiser is the owner: no sponsor email is
        // prepared unless a recipient is named explicitly.
        const ownCourseWithoutRecipient = Boolean(booking?.ownCourse) && !explicitRecipient;
        const shouldAutoSend = body.autoSendEmail !== false
          && !ownCourseWithoutRecipient
          && (isAutoSendEligibleTemplate(template) || Boolean(explicitRecipient));
        const taskId = typeof body.taskId === 'string' && body.taskId.trim() ? body.taskId.trim() : null;
        if (shouldAutoSend && taskId) await assertSponsorEmailTaskOwner(client, taskId, ownerRecordId);
        const { doc, accessCode } = await createSponsorDoc(client, {
          cardId: ownerRecordId,
          template,
          title,
          sponsorName,
          publicationDate,
          linkType,
          content: body.content && typeof body.content === 'object' && !Array.isArray(body.content)
            ? (body.content as Record<string, unknown>)
            : undefined,
          createdBy: actor.actor.id || 'staff',
          createdByName: staffProj?.name || 'DataOps Staff',
        });

        const base = sponsorDocPortalBaseUrl(event);
        const docUrl = `${base}${sponsorDocPathForTemplate(template)}/${encodeURIComponent(doc.id)}`;

        let projectedCard = null;
        if (existingCard) {
          const currentLinks = Array.isArray(existingCard.cardLinks) ? existingCard.cardLinks : [];
          let matchedSlot = false;
          const updatedLinks = currentLinks.map((item) => {
            if (String(item.name || '').toLowerCase() === linkType.toLowerCase()) {
              matchedSlot = true;
              return { ...item, name: item.name || linkType, url: docUrl };
            }
            return item;
          });
          if (!matchedSlot) {
            updatedLinks.push({ name: linkType, url: docUrl });
          }
          const nextCardLinks = normalizeCardLinks(updatedLinks) as Card['cardLinks'];

          const updatedCard = await updateCard(client, existingCard.id, {
            expectedVersion: existingCard.version,
            patch: { cardLinks: nextCardLinks },
          });
          projectedCard = await projectCard(directory, updatedCard, undefined, templateIdByType);
        }

        let updatedIssue: NewsletterIssue | null = null;
        if (existingIssue && docUrl.startsWith('https://')) {
          const slotPos: NewsletterSlotPosition =
            template === 'newsletter-secondary' && existingIssue.kind === 'weekly'
              ? 'secondary'
              : 'primary';
          const currentSlot = existingIssue.slots?.[slotPos] || {};
          const nextSlots = {
            ...(existingIssue.slots || {}),
            [slotPos]: { ...currentSlot, documentUrl: docUrl },
          };
          updatedIssue = await updateNewsletterIssue(client, existingIssue, { slots: nextSlots }).catch(() => existingIssue);
        }

        let finalDoc = doc;
        let emailDelivery: SponsorDocEmailDelivery | null = null;
        if (shouldAutoSend) {
          const shareUrl = `${docUrl}?code=${encodeURIComponent(accessCode)}`;
          emailDelivery = await deliverSponsorDocEmail(client, {
            template,
            sponsorName,
            publicationDate,
            shareUrl,
            accessCode,
            recipientEmail: explicitRecipient,
            recipientName: typeof body.recipientName === 'string' ? body.recipientName : null,
            taskId,
            booking,
            ccReviewer: optionalBoolean(body.ccReviewer),
          });
          if (taskId) emailDelivery = { ...emailDelivery, taskId };
          const withDelivery = await setSponsorDocEmailDelivery(client, doc.id, emailDelivery);
          if (withDelivery) finalDoc = withDelivery;
          emailDelivery = await recordSponsorEmailOnTask(client, taskId, doc.cardId, emailDelivery);
          if (taskId) {
            const withTask = await setSponsorDocEmailDelivery(client, doc.id, emailDelivery);
            if (withTask) finalDoc = withTask;
          }
        }

        if (!emailDelivery && ownCourseWithoutRecipient && body.autoSendEmail !== false) {
          // Reported, not stored: the document keeps no email record.
          emailDelivery = {
            state: 'skipped',
            from: SPONSOR_DOC_EMAIL_FROM,
            subject: '',
            ownCourse: true,
            reason: 'own_course',
            message: 'Own-course slot (DataTalks.Club): the advertiser is Alexey, so no sponsor email was prepared or sent.',
          };
        }
        return json(201, {
          doc: await buildDocResponsePayload(finalDoc, event, client, { viewerRole: 'staff', accessCode }),
          card: projectedCard,
          ...(emailDelivery ? { emailDelivery } : {}),
          ...(updatedIssue ? { issue: updatedIssue } : {}),
        });
      }

      return json(405, { error: 'Method not allowed' });
    }

    // GET /api/sponsor-docs/:id/history/:rev
    const historyRevMatch = suffix.match(/^\/([^/]+)\/history\/([^/]+)\/?$/);
    if (historyRevMatch) {
      if (m !== 'GET') return json(405, { error: 'Method not allowed' });
      const actor = await resolveInteractiveActor(client, event, 'work-read');
      if (!actor.ok) return actor.response;
      const docId = decodeURIComponent(historyRevMatch[1]);
      const revParam = decodeURIComponent(historyRevMatch[2]);
      const loaded = await getSponsorDocWithAuthMaterial(client, docId);
      if (!loaded) {
        return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
      }
      const doc = await projectDocumentEvent(client, loaded.doc);
      let revisionRecord;
      if (revParam === 'latest') {
        revisionRecord = await getLatestSponsorDocRevision(client, docId);
        if (!revisionRecord) {
          return json(404, {
            error: `No revisions recorded for document ${docId}`,
            code: 'sponsor_doc_revision_not_found',
          });
        }
      } else {
        if (!/^[1-9]\d*$/.test(revParam)) {
          return json(400, {
            error: 'Revision number must be a positive integer or "latest"',
            code: 'invalid_revision',
          });
        }
        const revNum = Number(revParam);
        revisionRecord = await getSponsorDocRevision(client, docId, revNum);
        if (!revisionRecord) {
          return json(404, {
            error: `Revision ${revNum} not found for document ${docId}`,
            code: 'sponsor_doc_revision_not_found',
          });
        }
      }
      return json(200, {
        doc: {
          id: doc.id,
          cardId: doc.cardId,
          title: doc.title,
          template: doc.template,
          status: doc.status,
          version: doc.version,
        },
        templateDefinition: getSponsorDocTemplate(doc.template),
        revision: {
          ...revisionRecord,
          changedFields: computeSponsorDocChangedFields(revisionRecord.before, revisionRecord.after),
        },
      });
    }

    // GET /api/sponsor-docs/:id/history
    const historyMatch = suffix.match(/^\/([^/]+)\/history\/?$/);
    if (historyMatch) {
      if (m !== 'GET') return json(405, { error: 'Method not allowed' });
      const actor = await resolveInteractiveActor(client, event, 'work-read');
      if (!actor.ok) return actor.response;
      const docId = decodeURIComponent(historyMatch[1]);
      const loaded = await getSponsorDocWithAuthMaterial(client, docId);
      if (!loaded) {
        return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
      }
      const doc = await projectDocumentEvent(client, loaded.doc);
      const revisions = await listSponsorDocRevisions(client, docId);
      return json(200, {
        doc: {
          id: doc.id,
          cardId: doc.cardId,
          title: doc.title,
          template: doc.template,
          status: doc.status,
          version: doc.version,
        },
        revisions: revisions.map((rev) => ({
          docId: rev.docId,
          revision: rev.revision,
          docVersion: rev.docVersion,
          beforeVersion: rev.beforeVersion,
          createdAt: rev.createdAt,
          actorKind: rev.actorKind,
          actorUserId: rev.actorUserId,
          actorName: rev.actorName,
          beforeStatus: rev.before.status,
          afterStatus: rev.after.status,
          changedFields: computeSponsorDocChangedFields(rev.before, rev.after),
        })),
      });
    }

    // GET /api/sponsor-docs/:id/export
    const exportMatch = suffix.match(/^\/([^/]+)\/export\/?$/);
    if (exportMatch) {
      if (m !== 'GET') return json(405, { error: 'Method not allowed' });
      const docId = decodeURIComponent(exportMatch[1]);
      const access = await resolveStaffOrSponsorAccess(client, event, 'work-read');
      let doc: SponsorDoc;
      if (access.isStaff) {
        const loaded = await getSponsorDocWithAuthMaterial(client, docId);
        if (!loaded) return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
        doc = loaded.doc;
      } else {
        const verified = await verifyExternalCodeForDoc(
          client,
          event,
          docId,
          extractProvidedAccessCode(event),
        );
        if (!verified.ok) return verified.response;
        doc = { ...verified.doc, content: speakerContentView(verified.doc.template, verified.doc.content) };
      }

      doc = await projectDocumentEvent(client, doc);
      const markdown = renderSponsorDocMarkdownExport(doc);
      const format = (event.queryStringParameters?.format || 'json').toLowerCase();
      if (format === 'docx') {
        const bytes = await markdownToDocx(markdown);
        return {
          statusCode: 200,
          headers: {
            'Content-Type': DOCX_CONTENT_TYPE,
            'Content-Disposition': `attachment; filename="${doc.id}.docx"`,
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          },
          body: bytes.toString('base64'),
          isBase64Encoded: true,
        };
      }
      if (!['json', 'markdown', 'md', 'text', 'txt'].includes(format)) {
        return json(400, { error: 'format must be md, docx, txt, or json', code: 'invalid_format' });
      }
      if (format === 'markdown' || format === 'md' || format === 'text' || format === 'txt') {
        return {
          statusCode: 200,
          headers: {
            'Content-Type': format === 'txt' || format === 'text' ? 'text/plain; charset=utf-8' : 'text/markdown; charset=utf-8',
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
          },
          body: markdown,
        };
      }
      return json(200, {
        id: doc.id,
        cardId: doc.cardId,
        title: doc.title,
        template: doc.template,
        status: doc.status,
        lastEditedAt: doc.lastEditedAt,
        lastEditedBy: doc.lastEditedBy,
        markdown,
      });
    }

    // POST /api/sponsor-docs/:id/send-email
    const sendEmailMatch = suffix.match(/^\/([^/]+)\/send-email\/?$/);
    if (sendEmailMatch) {
      if (m !== 'POST') return json(405, { error: 'Method not allowed' });
      const actor = await resolveInteractiveActor(client, event, 'work-write');
      if (!actor.ok) return actor.response;
      const body = parseBody(event.body);
      if (!body) return json(400, { error: 'Invalid JSON body' });
      const docId = decodeURIComponent(sendEmailMatch[1]);
      const loaded = await getSponsorDocWithAuthMaterial(client, docId);
      if (!loaded) {
        return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
      }
      const accessCode = decryptSponsorDocAccessCode(docId, loaded.accessCodeCiphertext);
      if (!accessCode) {
        return json(422, { error: 'Access code is unavailable; rotate the code first.', code: 'missing_access_code' });
      }
      const base = sponsorDocPortalBaseUrl(event);
      const docUrl = `${base}${sponsorDocPathForTemplate(loaded.doc.template)}/${encodeURIComponent(loaded.doc.id)}`;
      const shareUrl = `${docUrl}?code=${encodeURIComponent(accessCode)}`;
      const explicitRecipient = typeof body.recipientEmail === 'string' && body.recipientEmail.trim()
        ? body.recipientEmail.trim()
        : typeof body.to === 'string' && body.to.trim()
          ? body.to.trim()
          : null;
      // An explicit taskId (CLI --task) still wins; the portal sends none and
      // the owner comes from the document's Card.
      const taskId = typeof body.taskId === 'string' && body.taskId.trim()
        ? body.taskId.trim()
        : loaded.doc.emailDelivery?.taskId || await resolveSponsorEmailOwningTaskId(client, loaded.doc);
      await assertSponsorEmailTaskOwner(client, taskId, loaded.doc.cardId);
      let emailDelivery = await deliverSponsorDocEmail(client, {
        template: loaded.doc.template,
        sponsorName: loaded.doc.sponsorName,
        publicationDate: loaded.doc.publicationDate,
        shareUrl,
        accessCode,
        recipientEmail: explicitRecipient,
        recipientName: typeof body.recipientName === 'string' ? body.recipientName : null,
        taskId,
        booking: await resolveSponsorDocBooking(client, loaded.doc),
        ccReviewer: optionalBoolean(body.ccReviewer),
      });
      if (taskId) emailDelivery = { ...emailDelivery, taskId };
      let updatedDoc = (await setSponsorDocEmailDelivery(client, docId, emailDelivery)) || loaded.doc;
      emailDelivery = await recordSponsorEmailOnTask(client, taskId, loaded.doc.cardId, emailDelivery);
      if (taskId) updatedDoc = (await setSponsorDocEmailDelivery(client, docId, emailDelivery)) || updatedDoc;
      return json(200, {
        doc: await buildDocResponsePayload(updatedDoc, event, client, {
          viewerRole: 'staff',
          accessCode,
        }),
        emailDelivery,
      });
    }

    // POST /api/sponsor-docs/:id/email-record — clear or rebuild the unsent email record
    const emailRecordMatch = suffix.match(/^\/([^/]+)\/email-record\/?$/);
    if (emailRecordMatch) {
      if (m !== 'POST') return json(405, { error: 'Method not allowed' });
      const actor = await resolveInteractiveActor(client, event, 'work-write');
      if (!actor.ok) return actor.response;
      const body = parseBody(event.body);
      if (!body) return json(400, { error: 'Invalid JSON body' });
      const action = body.action;
      if (action !== 'clear' && action !== 'rebuild') {
        return json(400, { error: 'action must be "clear" or "rebuild"', code: 'invalid_email_record_action' });
      }
      const docId = decodeURIComponent(emailRecordMatch[1]);
      const loaded = await getSponsorDocWithAuthMaterial(client, docId);
      if (!loaded) {
        return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
      }
      const previous = loaded.doc.emailDelivery || null;
      if (previous?.state === 'sent') {
        return json(409, {
          error: `The email was already sent (Gmail message ${previous.messageId || 'unknown'}); a sent record is evidence and stays.`,
          code: 'email_already_sent',
        });
      }
      const accessCode = decryptSponsorDocAccessCode(docId, loaded.accessCodeCiphertext);
      let next: SponsorDocEmailDelivery | null = null;
      if (action === 'rebuild') {
        if (!accessCode) {
          return json(422, { error: 'Access code is unavailable; rotate the code first.', code: 'missing_access_code' });
        }
        // Re-derive the recipient from the current booking and render the
        // email without sending it: no task is passed, so nothing goes out.
        const booking = await resolveSponsorDocBooking(client, loaded.doc);
        const base = sponsorDocPortalBaseUrl(event);
        const docUrl = `${base}${sponsorDocPathForTemplate(loaded.doc.template)}/${encodeURIComponent(loaded.doc.id)}`;
        const prepared = await deliverSponsorDocEmail(client, {
          template: loaded.doc.template,
          sponsorName: loaded.doc.sponsorName,
          publicationDate: loaded.doc.publicationDate,
          shareUrl: `${docUrl}?code=${encodeURIComponent(accessCode)}`,
          accessCode,
          taskId: null,
          booking,
          ccReviewer: optionalBoolean(body.ccReviewer),
        });
        next = {
          ...prepared,
          ...(previous?.taskId ? { taskId: previous.taskId } : {}),
          ...(prepared.reason === 'task_required'
            ? { reason: 'not_sent', message: 'Rebuilt from the current booking; not sent. Send it with send-email.' }
            : {}),
        };
      }
      const updated = (await setSponsorDocEmailDelivery(client, docId, next)) || loaded.doc;
      return json(200, {
        doc: await buildDocResponsePayload(updated, event, client, { viewerRole: 'staff', accessCode }),
        action,
        previous,
        emailDelivery: next,
      });
    }

    // POST /api/sponsor-docs/:id/rotate-code
    const rotateMatch = suffix.match(/^\/([^/]+)\/rotate-code\/?$/);
    if (rotateMatch) {
      if (m !== 'POST') return json(405, { error: 'Method not allowed' });
      const actor = await resolveInteractiveActor(client, event, 'work-write');
      if (!actor.ok) return actor.response;
      const docId = decodeURIComponent(rotateMatch[1]);
      const rotated = await rotateSponsorDocAccessCode(client, docId);
      if (!rotated) {
        return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
      }
      return json(200, {
        doc: await buildDocResponsePayload(rotated.doc, event, client, {
          viewerRole: 'staff',
          accessCode: rotated.accessCode,
        }),
      });
    }

    // POST /api/sponsor-docs/:id/images — upload an inline brief image to shared durable public hosting
    const imagesMatch = suffix.match(/^\/([^/]+)\/images\/?$/);
    if (imagesMatch) {
      if (m !== 'POST') return json(405, { error: 'Method not allowed' });
      const docId = decodeURIComponent(imagesMatch[1]);
      const access = await resolveStaffOrSponsorAccess(client, event, 'work-write');
      let docTitle = docId;
      let docTemplate = '';
      if (access.isStaff) {
        const loaded = await getSponsorDocWithAuthMaterial(client, docId);
        if (!loaded) {
          return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
        }
        docTitle = loaded.doc.title || docId;
        docTemplate = loaded.doc.template;
      } else {
        const verified = await verifyExternalCodeForDoc(
          client,
          event,
          docId,
          extractProvidedAccessCode(event),
        );
        if (!verified.ok) return verified.response;
        docTitle = verified.doc.title || docId;
        docTemplate = verified.doc.template;
      }
      // `?field=photoUrl` marks the guest form's photo upload: it must meet the event picture size.
      const guestPhoto = event.queryStringParameters?.field === 'photoUrl' && templateHasGuestPhoto(docTemplate);
      try {
        const buffer = extractMultipartImageBuffer(event);
        if (guestPhoto) assertGuestPhotoBytes(buffer);
        const saved = await savePublicImage(buffer);
        return json(201, { image: publicImagePayload(saved, event) });
      } catch (err: unknown) {
        if (err instanceof GuestPhotoError) {
          // A guest's photo that is too small is their input to fix, not a failed upload to alert on.
          console.log(JSON.stringify({ event: 'guest_photo_rejected', docId, code: err.code }));
          throw err;
        }
        if (err instanceof FileStorageError) {
          console.error(JSON.stringify({
            event: 'sponsor_image_upload_failed',
            level: 'ERROR',
            docId,
            docTitle,
            code: err.code,
            statusCode: err.statusCode,
            message: err.message,
          }));
        }
        throw err;
      }
    }

    // Single resource: GET, PUT, DELETE /api/sponsor-docs/:id
    const idMatch = suffix.match(/^\/([^/]+)\/?$/);
    if (idMatch) {
      const docId = decodeURIComponent(idMatch[1]);

      if (m === 'GET') {
        const access = await resolveStaffOrSponsorAccess(client, event, 'work-read');
        if (access.isStaff) {
          const loaded = await getSponsorDocWithAuthMaterial(client, docId);
          if (!loaded) {
            return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
          }
          const accessCode = decryptSponsorDocAccessCode(docId, loaded.accessCodeCiphertext);
          const newsletterSync = await newsletterSyncForDoc(client, loaded.doc).catch(() => null);
          return json(200, {
            doc: {
              ...(await buildDocResponsePayload(loaded.doc, event, client, { viewerRole: 'staff', accessCode })),
              newsletterSync,
            },
          });
        }

        const verified = await verifyExternalCodeForDoc(
          client,
          event,
          docId,
          extractProvidedAccessCode(event),
        );
        if (!verified.ok) return verified.response;
        return json(200, {
          doc: await buildDocResponsePayload(verified.doc, event, client, { viewerRole: 'sponsor' }),
        });
      }

      if (m === 'PUT') {
        const body = parseBody(event.body);
        if (!body) return json(400, { error: 'Invalid JSON body' });

        if (body.status !== undefined && body.status !== 'draft' && body.status !== 'submitted') {
          return json(400, {
            error: 'status must be "draft" or "submitted"',
            code: 'invalid_status',
          });
        }
        if (body.content !== undefined && (!body.content || typeof body.content !== 'object' || Array.isArray(body.content))) {
          return json(400, {
            error: 'content must be an object mapping template field keys to strings',
            code: 'invalid_content',
          });
        }

        const access = await resolveStaffOrSponsorAccess(client, event, 'work-write', body);
        if (access.isStaff) {
          if (body.template !== undefined && (!isSponsorDocTemplateKey(body.template) || LEGACY_PODCAST_DOC_TEMPLATES.includes(body.template))) {
            return json(400, { error: 'Unknown template', code: 'invalid_template' });
          }
          const loaded = await getSponsorDocWithAuthMaterial(client, docId);
          if (!loaded) {
            return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
          }
          // A template switch stays inside the owning event Card's format.
          if (body.template !== undefined && body.template !== loaded.doc.template) {
            const ownerCard = await getCardConsistent(client, loaded.doc.cardId);
            if (ownerCard) {
              const cardFormatError = eventFormatDocTemplateError(
                cardTemplateType(ownerCard, await getTemplateIdByType(client)),
                String(body.template),
              );
              if (cardFormatError) {
                return json(422, { error: cardFormatError, code: 'doc_template_format_mismatch' });
              }
            }
          }
          await assertChangedGuestPhoto(String(body.template ?? loaded.doc.template), loaded.doc.content, body.content);
          if (String(loaded.doc.template).startsWith('newsletter-') && docSaveChangesContent(loaded.doc, body)) {
            // A scheduled issue goes back to draft (verified in Relay) before the doc changes; if that fails, nothing is saved.
            try {
              await unscheduleDraftsForDocSave(client, loaded.doc, { id: access.staffActorId || 'staff', name: access.staffActorName || 'DataOps Staff' });
            } catch (error) {
              if (error instanceof BlocksError) return json(error.status, { error: `${error.message} The sponsor document was not saved.`, code: error.code });
              throw error;
            }
          }
          const updated = await updateSponsorDoc(client, docId, {
            template: body.template as SponsorDocTemplateKey | undefined,
            title: typeof body.title === 'string' ? body.title : undefined,
            sponsorName: body.sponsorName !== undefined ? (body.sponsorName as string | null) : undefined,
            publicationDate: body.publicationDate !== undefined ? (body.publicationDate as string | null) : undefined,
            content: body.content as Record<string, unknown> | undefined,
            status: body.status as SponsorDocStatus | undefined,
            actorKind: 'staff',
            actorUserId: access.staffActorId || null,
            actorName: access.staffActorName || 'DataOps Staff',
          });
          // Repeat explicit type-switch requests also repair a link left behind
          // if the previous request saved the doc but failed its Card update.
          if (updated && body.template !== undefined) {
            await relinkCardToDoc(client, event, updated);
          }
          const accessCode = decryptSponsorDocAccessCode(docId, loaded.accessCodeCiphertext);
          const newsletterSync = updated && String(updated.template).startsWith('newsletter-')
            ? summarizeSyncResults(await syncSponsorDoc(
              client,
              updated,
              { id: access.staffActorId || 'staff', name: access.staffActorName || 'DataOps Staff' },
              { hostDataImage: dataImageHost(event) },
            ))
            : null;
          return json(200, {
            doc: {
              ...(await buildDocResponsePayload(updated!, event, client, { viewerRole: 'staff', accessCode })),
              newsletterSync,
              warnings: await sponsorGuidelineWarnings(updated!, sponsorDocPortalBaseUrl(event)),
            },
          });
        }

        const verified = await verifyExternalCodeForDoc(
          client,
          event,
          docId,
          extractProvidedAccessCode(event, body),
        );
        if (!verified.ok) return verified.response;

        await assertChangedGuestPhoto(verified.doc.template, verified.doc.content, body.content);
        if (String(verified.doc.template).startsWith('newsletter-') && docSaveChangesContent(verified.doc, body)
          && (await scheduledIssuesForDoc(client, verified.doc)).length) {
          // A sponsor cannot unschedule DataTalks.Club's email; the newsletter team changes a scheduled issue.
          return json(409, {
            error: 'This newsletter issue is already scheduled to send, so the document is locked. Contact DataTalks.Club to change it.',
            code: 'newsletter_scheduled',
          });
        }
        const updated = await updateSponsorDoc(client, docId, {
          content: body.content as Record<string, unknown> | undefined,
          status: body.status as SponsorDocStatus | undefined,
          actorKind: 'sponsor',
        });
        if (updated) {
          const docUrl = `${sponsorDocPortalBaseUrl(event)}${sponsorDocPathForTemplate(updated.template)}/${encodeURIComponent(updated.id)}`;
          await recordPortalDocEdit(client, { before: verified.doc, after: updated, docUrl });
        }
        try { if (updated && body.timeChoiceIntent !== undefined) await recordGuestPortalTimeChoice(client, updated, body.timeChoiceIntent); }
        catch (error) { return json(422, { error: (error as Error).message, code: 'guest_time_choice_pending' }); }
        if (updated && String(updated.template).startsWith('newsletter-')) {
          // The sponsor's own save syncs the issue too; failures are recorded and alerted, never shown to the sponsor.
          await syncSponsorDoc(client, updated, { id: 'sponsor-portal', name: updated.sponsorName || 'Sponsor' }, { hostDataImage: dataImageHost(event) });
        }
        return json(200, {
          doc: {
            ...(await buildDocResponsePayload(updated!, event, client, { viewerRole: 'sponsor' })),
            warnings: await sponsorGuidelineWarnings(updated!, sponsorDocPortalBaseUrl(event)),
          },
        });
      }

      if (m === 'DELETE') {
        const actor = await resolveInteractiveActor(client, event, 'work-write');
        if (!actor.ok) return actor.response;
        const deleted = await deleteSponsorDoc(client, docId);
        if (!deleted) {
          return json(404, { error: 'Document not found', code: 'sponsor_doc_not_found' });
        }
        // Clean up the Card's link if it points at this sponsor doc
        const card = await getCardConsistent(client, deleted.cardId);
        if (card && Array.isArray(card.cardLinks)) {
          const encodedId = encodeURIComponent(deleted.id);
          const isEventCard = (card.tags || []).some((t) => /^(podcast|webinar|workshop)$/i.test(String(t || '').trim()));
          let changed = false;
          const nextLinks = card.cardLinks.flatMap((item) => {
            const url = String(item.url || '');
            if (
              url.endsWith(`/sponsor-docs/${encodedId}`)
              || url.endsWith(`/webinar-docs/${encodedId}`)
              || url.endsWith(`/workshop-docs/${encodedId}`)
              || url.endsWith(`/podcast-docs/${encodedId}`)
              || url.endsWith(`/guest-docs/${encodedId}`)
            ) {
              changed = true;
              return isEventCard ? [] : [{ ...item, url: '' }];
            }
            return [item];
          });
          if (changed) {
            await updateCard(client, card.id, {
              expectedVersion: card.version,
              patch: { cardLinks: nextLinks },
            });
          }
        }
        return json(200, { deleted: { id: deleted.id, cardId: deleted.cardId, title: deleted.title } });
      }

      return json(405, { error: 'Method not allowed' });
    }

    return json(404, { error: 'Not found' });
  } catch (err: unknown) {
    if (err instanceof FileStorageError) {
      return json(err.statusCode, { error: err.message, code: err.code });
    }
    if (err instanceof SponsorDocValidationError) {
      return json(422, { error: err.message, code: 'invalid_content', fields: err.fields });
    }
    if (err instanceof SponsorDocVersionConflict) {
      return json(409, { error: err.message, code: 'sponsor_doc_version_conflict' });
    }
    if (err instanceof SponsorEmailTaskOwnerError) {
      return json(err.statusCode, { error: err.message, code: 'invalid_email_task' });
    }
    if (err instanceof SponsorRouteError) {
      return json(500, { error: err.message, code: 'sponsor_route_not_recorded' });
    }
    recordRequestError(err);
    return json(500, { error: 'Internal server error' });
  }
}

/**
 * The Promotion plan model (docs/promotion-plan.md): info-occasions, promo
 * units across channels, playbooks, and the rules that decide what may be
 * queued. Pure functions only; storage is ./store.ts, assembly ./plan.ts.
 *
 * An occasion is named by the entity it is about (`card:<id>`,
 * `podcast-episode:<id>`) so event Cards appear without anyone registering
 * them, or by `standalone:<uuid>` for launches without a Card.
 */

import { PromotionError } from './error';
import { assertXPostLengths, platformPosts } from './platformCopy';
import { hasUnlinkedDtcBrand } from './brandMention';
import { templateTypeFamily } from '../templates/typeFamily';
import { createHash } from 'node:crypto';
import { TYPEFULLY_CHANNELS, X_POST_LIMITS, isTypefullyPlatform, orderPlatforms, type TypefullyPlatform } from './platforms';

export { PromotionError } from './error';

export const PROMO_CHANNELS = [
  { id: 'alexey-x', label: "Alexey's X", typefully: true },
  { id: 'alexey-linkedin', label: "Alexey's LinkedIn", typefully: true },
  { id: 'dtc-x', label: 'DTC X', typefully: true },
  { id: 'dtc-linkedin', label: 'DTC LinkedIn', typefully: true },
  { id: 'alexey-social', label: "Alexey's social post: LinkedIn, X, Threads, Substack Notes (Typefully set)", typefully: true },
  { id: 'dtc-social', label: 'DTC X + LinkedIn (Typefully set)', typefully: true },
  { id: 'alexey-substack', label: "Alexey's Substack", typefully: false },
  { id: 'dtc-newsletter', label: 'DTC newsletter (Relay)', typefully: false },
  { id: 'maven-broadcast', label: 'Maven broadcast', typefully: false },
  { id: 'aishl-newsletter', label: 'AISHL newsletter', typefully: false },
  { id: 'email', label: 'Email', typefully: false },
  { id: 'telegram', label: 'Telegram', typefully: false },
  { id: 'dtc-slack', label: 'DTC Slack', typefully: false },
  { id: 'youtube-community', label: 'YouTube Community', typefully: false },
  { id: 'alexey-shorts', label: "Alexey's short video: TikTok + Instagram + YouTube Shorts", typefully: false },
  { id: 'dtc-shorts', label: 'DTC short video: TikTok + Instagram + YouTube Shorts', typefully: false },
  { id: 'other', label: 'Other', typefully: false },
] as const;

/**
 * One vertical video posted to TikTok, Instagram Reels and YouTube Shorts.
 * The body carries a caption section per platform ("TikTok", "Instagram",
 * "YouTube"), the way a Typefully set carries "LinkedIn" and "X". Nothing
 * posts these automatically yet: each platform is published by hand and its
 * URL recorded in `publishedUrls`.
 */
export const SHORTS_CHANNEL = 'alexey-shorts';
export const DTC_SHORTS_CHANNEL = 'dtc-shorts';
export const SHORTS_CHANNELS = ['alexey-shorts', 'dtc-shorts'] as const;
export const isShortsChannel = (channel: string): boolean => (SHORTS_CHANNELS as readonly string[]).includes(channel);
export const SHORT_PLATFORMS = ['tiktok', 'instagram', 'youtube'] as const;
export type ShortPlatform = (typeof SHORT_PLATFORMS)[number];
export const VIDEO_CONTENT_TYPES = ['video/mp4', 'video/quicktime', 'video/webm'] as const;
export const POSTER_CONTENT_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
/** About 1 GB: a few minutes of phone video. */
export const MAX_VIDEO_BYTES = 1024 ** 3;
export const MAX_POSTER_BYTES = 5 * 1024 * 1024;
/** Prefix of every promo-unit media object in the task-files bucket. */
export const MEDIA_PREFIX = 'promotion-media/';

export type PromoChannel = (typeof PROMO_CHANNELS)[number]['id'];
const CHANNEL_IDS = new Set<string>(PROMO_CHANNELS.map((channel) => channel.id));

export const UNIT_STATUSES = ['draft', 'changes-requested', 'approved', 'rejected', 'scheduled', 'published'] as const;
export type UnitStatus = (typeof UNIT_STATUSES)[number];

export const ORIGIN_TYPES = ['template', 'copy-bank', 'custom'] as const;
export type OriginType = (typeof ORIGIN_TYPES)[number];

export const APPROVAL_MARKS = ['human', 'automatic', 'none'] as const;
export type ApprovalMark = (typeof APPROVAL_MARKS)[number];

export const SCHEDULE_MODES = ['typefully', 'external', 'dataops-auto', 'manual'] as const;
export type ScheduleMode = (typeof SCHEDULE_MODES)[number];

/** Only channels with a verified safe DataOps automatic executor (email outbox). */
export const DATAOPS_AUTO_CHANNELS = ['email'] as const;

/** Occasion holding native-only Typefully schedules imported into DataOps until attached. */
export const UNASSIGNED_TYPEFULLY_OCCASION = 'standalone:typefully-unassigned';

export const OCCASION_KINDS = ['launch', 'course', 'lightning-lesson', 'event', 'other'] as const;

/** A plan must start this many days before the occasion (Alexey, 2026-12-02). */
export const PLAN_LEAD_DAYS = 10;
/** A late start closer than this is a danger, not a warning. */
export const LATE_DANGER_DAYS = 3;
/** Drafts planned this close still wait for Alexey: warn. */
export const APPROVAL_WARNING_DAYS = 3;

/**
 * Templates whose Cards are promoted but which the calendar projection does
 * not show. The projection's own event kinds are occasions already.
 */
export const PROMOTABLE_EXTRA_CARD_TYPES = ['aishl-workshop', 'maven-cohort', 'lightning-lesson-podcast'] as const;
/** Calendar projection kinds that are not occasions. */
export const NON_OCCASION_KINDS = new Set(['podcast-release']);

export interface PromoOrigin {
  type: OriginType;
  ref?: string;
}

export interface PromoApproval {
  mode: 'auto' | 'manual' | 'imported';
  by: string;
  at: string;
  note?: string;
  mark?: ApprovalMark;
  ref?: string;
}

export interface PromoExternalSchedule {
  provider: string;
  externalId?: string;
  url?: string;
  scheduledAt?: string;
  publishedAt?: string;
  verifiedAt?: string;
  verifiedBy?: string;
  note?: string;
}

export interface PromoAutoDispatch {
  executor: 'email-outbox';
  queueId?: string;
  idempotencyKey?: string;
  scheduledAt?: string;
  dispatchedAt?: string;
  messageId?: string;
  status: 'pending' | 'queued' | 'sent' | 'failed';
  lastError?: string;
  updatedAt: string;
}

export interface PromoTypefully {
  socialSetId?: string;
  draftId?: string;
  managedDraftId?: string;
  postId?: string;
  url?: string;
  scheduledAt?: string;
  publishedAt?: string;
  syncedAt: string;
  /**
   * What each enabled platform of the draft said (platformCopy postsHash)
   * when DataOps last wrote or read it: a platform whose text no longer
   * matches, or that was switched on or off, was changed in Typefully.
   */
  copyHashes?: Record<string, string>;
  imageMedia?: { id: string; sha256: string }[];
  remoteUpdatedAt?: string;
  remoteStatus?: 'draft' | 'scheduled' | 'planned' | 'publishing' | 'published' | 'error' | 'missing';
  publishState?: string;
  syncState?: 'in_sync' | 'conflict' | 'missing' | 'error' | 'partial';
  conflictDetail?: string;
  conflictPlatforms?: TypefullyPlatform[];
  conflictSchedule?: { local?: string | null; remote?: string | null };
  publishedUrls?: Partial<Record<TypefullyPlatform, string>>;
  failedPlatforms?: TypefullyPlatform[];
  partialDelivery?: boolean;
  missingCheckedAt?: string;
}

export interface PromoComment {
  id: string;
  by: string;
  at: string;
  body: string;
  /** Set on the thread entry an owner's change request or rejection note leaves behind. */
  kind?: 'change-request' | 'rejection';
}

/**
 * A per-post copy-bank correction note: what copy was rejected or earlier,
 * what Alexey didn't like about it, and the final approved version (optional;
 * falls back to the unit's current body when omitted). Agents drafting new
 * posts read these notes so the same mistakes are not repeated.
 */
export interface PromoCorrection {
  id: string;
  rejectedCopy: string;
  comment: string;
  approvedCopy?: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}

/**
 * An owner's open request for new copy. `previous` is the copy the request
 * was made against, so the revision can be diffed; `revisedAt`/`revisedBy`
 * are stamped when the copy changes and the unit goes back to draft.
 * `withdrawnAt`/`withdrawnBy` are stamped when an owner moves the unit back
 * to review before Mira rewrote it: the request stays on record, closed.
 */
export interface PromoChangeRequest {
  by: string;
  at: string;
  body: string;
  previous: { title: string; body?: string };
  revisedAt?: string;
  revisedBy?: string;
  withdrawnAt?: string;
  withdrawnBy?: string;
}

/** Standing pre-publish slop-detect gate threshold (voi-slop-detect-380M). */
export const DEFAULT_SLOP_THRESHOLD = 0.18;

export interface PromoSlopScore {
  /** Model score in [0, 1] (0 human … 1 model). */
  score: number;
  /** Mean chunk score in [0, 1]. */
  meanScore?: number;
  /** Band from slop-detect ("human", "ai-edited", "ai-generated"). */
  band?: string;
  /** Gate threshold used (default 0.18). */
  threshold: number;
  /** Whether the draft passed the gate (score < threshold and no hard tells). */
  pass: boolean;
  /** Hard tells matched (fail the gate). */
  hardTells?: Record<string, number>;
  /** Soft tells matched (advisory). */
  softTells?: Record<string, number>;
  /** Flagged phrases/tells for display. */
  flaggedPhrases?: string[];
  /** ISO timestamp when scored. */
  scoredAt: string;
  /** Actor who recorded the score. */
  scoredBy?: string;
  /** SHA-256 hex digest of the draft copy (title + body) when scored. */
  textHash: string;
  /** True when the unit's current copy differs from the scored textHash. */
  stale?: boolean;
}

/**
 * One entry of a unit's copy history. `draft` is the first copy, `rewrite` a
 * revision made against an owner's change request (`note` is the request),
 * `edit` any other change to the body, `restore` a copy of version `from` made
 * current again, and `typefully` copy edited in Typefully and read back in.
 */
export interface PromoUnitVersion {
  n: number;
  kind: 'draft' | 'rewrite' | 'edit' | 'restore' | 'typefully';
  at: string;
  by: string;
  body: string;
  note?: string;
  from?: number;
}

/** The video of a short-video unit, stored in the task-files bucket under MEDIA_PREFIX. */
export interface PromoMedia {
  key: string;
  name: string;
  contentType: string;
  size: number;
  durationSec?: number;
  width?: number;
  height?: number;
  /** A poster frame the browser captured from the video. */
  posterKey?: string;
  uploadedAt: string;
  uploadedBy: string;
}

/** An existing DataOps-hosted image, pinned to the exact bytes chosen for review. */
export interface PromoImage {
  publicImageId: string;
  contentType: string;
  size: number;
  sha256: string;
  attachedAt: string;
  attachedBy: string;
}

export interface PromoUnit {
  id: string;
  occasionKey: string;
  covers?: string[];
  channel: PromoChannel;
  /**
   * The Typefully platforms the post goes to (enabled on its draft); set on
   * every unit of a Typefully channel. Each gets the shared text of the body
   * unless the body has a section of its own for it (./platformCopy.ts).
   */
  platforms?: TypefullyPlatform[];
  title: string;
  body?: string;
  plannedDate: string;
  plannedTime?: string;
  status: UnitStatus;
  origin: PromoOrigin;
  approval?: PromoApproval;
  approvalMark?: ApprovalMark;
  approvedBy?: string;
  approvedAt?: string;
  approvalRef?: string;
  rejection?: { by: string; at: string; note?: string };
  changeRequest?: PromoChangeRequest;
  slopScore?: PromoSlopScore;
  publishedWithoutApproval?: boolean;
  scheduleMode?: ScheduleMode;
  externalSchedule?: PromoExternalSchedule;
  autoDispatch?: PromoAutoDispatch;
  needsOccasion?: boolean;
  typefully?: PromoTypefully;
  externalUrl?: string;
  taskId?: string;
  /** Working notes for whoever executes the unit; never part of the approved copy. */
  notes?: string;
  /**
   * Who or what the unit waits on. Keeps approved copy out of the queue and
   * blocked drafts out of the review feed, but never hides Approve from an
   * owner: approving clears it.
   */
  blockedBy?: string;
  /** Where the post goes on a channel with several places: Slack channel, email audience, Telegram chat. */
  target?: string;
  /**
   * What kind of piece it is (post, article, thread, email, message, video).
   * Optional; without it the desk guesses from the channel and the title.
   */
  format?: UnitFormat;
  /** The video of an `alexey-shorts` unit. */
  media?: PromoMedia;
  /** Reviewed public images in lead-post order. */
  images?: PromoImage[];
  /** Where each platform of an `alexey-shorts` unit was published by hand. */
  publishedUrls?: Partial<Record<ShortPlatform, string>>;
  comments?: PromoComment[];
  /** Per-post copy-bank correction notes (rejected copy, Alexey's comment, final approved version). */
  corrections?: PromoCorrection[];
  copiedFrom?: string;
  /** Copy history, oldest first; the last entry is the current body. */
  versions: PromoUnitVersion[];
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

/**
 * The history of a unit as stored, or for a unit stored before history was
 * kept, the one version that can be reconstructed: its current body (and the
 * copy a revised change request was made against, when there is one).
 */
export function unitVersions(unit: Omit<PromoUnit, 'versions'> & { versions?: PromoUnitVersion[] }): PromoUnitVersion[] {
  if (unit.versions?.length) return unit.versions;
  const body = unit.body || '';
  const request = unit.changeRequest;
  const first = { n: 1, kind: 'draft' as const, at: unit.createdAt, by: unit.createdBy };
  if (request?.revisedAt && (request.previous.body || '') !== body) {
    return [
      { ...first, body: request.previous.body || '' },
      { n: 2, kind: 'rewrite', at: request.revisedAt, by: request.revisedBy || unit.updatedBy, body, note: request.body },
    ];
  }
  return [{ ...first, body }];
}

/** Append a version when the body changed. */
function withVersion(
  previous: PromoUnit,
  next: PromoUnit,
  entry: Omit<PromoUnitVersion, 'n' | 'body'>,
): PromoUnit {
  const history = unitVersions(previous);
  if ((next.body || '') === (previous.body || '')) return { ...next, versions: history };
  return { ...next, versions: [...history, strip({ ...entry, n: history.length + 1, body: next.body || '' })] };
}

export interface PromoOccasion {
  key: string;
  title?: string;
  date?: string;
  kind?: string;
  cardId?: string;
  promotion?: 'required' | 'not-needed';
  notNeededReason?: string;
  playbookId?: string;
  notes?: string;
  links?: { label: string; url: string }[];
  version: number;
  createdAt: string;
  updatedAt: string;
  updatedBy: string;
}

export interface PlaybookStep {
  key: string;
  offsetDays: number;
  channel: PromoChannel;
  title: string;
  copyRef?: string;
}

export interface PromoPlaybook {
  id: string;
  name: string;
  description?: string;
  sourceRef?: string;
  steps: PlaybookStep[];
  version: number;
  createdAt: string;
  updatedAt: string;
}

const bad = (message: string, code = 'invalid') => new PromotionError(400, code, message);

type Dict = Record<string, unknown>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const TIME = /^\d{2}:\d{2}$/;
const OCCASION_KEY = /^(card|podcast-episode|standalone):[A-Za-z0-9._-]+$/;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export function isOccasionKey(value: unknown): value is string {
  return typeof value === 'string' && OCCASION_KEY.test(value);
}

export function occasionSubject(key: string): { type: 'card' | 'podcast-episode' | 'standalone'; id: string } {
  const at = key.indexOf(':');
  return { type: key.slice(0, at) as 'card' | 'podcast-episode' | 'standalone', id: key.slice(at + 1) };
}

function text(value: unknown, field: string, max = 20000): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw bad(`${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw bad(`${field} is longer than ${max} characters`);
  return trimmed || undefined;
}

export function requireDate(value: unknown, field: string): string {
  if (typeof value !== 'string' || !DATE.test(value) || Number.isNaN(Date.parse(`${value}T00:00:00Z`))) {
    throw bad(`${field} must be a date YYYY-MM-DD`);
  }
  return value;
}

export function channelOf(value: unknown): PromoChannel {
  if (typeof value !== 'string' || !CHANNEL_IDS.has(value)) {
    throw bad(`channel must be one of: ${[...CHANNEL_IDS].join(', ')}`, 'invalid_channel');
  }
  return value as PromoChannel;
}

/**
 * The platforms of a post on `channel`: the given list (any Typefully
 * platform, so a platform enabled in Typefully is never refused), or the
 * channel's defaults. Undefined for a channel that does not post through Typefully.
 */
export function platformsOf(value: unknown, channel: PromoChannel): TypefullyPlatform[] | undefined {
  const target = TYPEFULLY_CHANNELS[channel];
  if (value === undefined || value === null) return target ? [...target.defaults] : undefined;
  if (!target) throw bad(`${channel} does not post through Typefully, so it has no platforms`, 'invalid_platforms');
  if (!Array.isArray(value) || !value.length || !value.every(isTypefullyPlatform)) {
    throw bad(`platforms must be a non-empty list of: ${target.choices.join(', ')}`, 'invalid_platforms');
  }
  const missing = (target.required || []).filter((platform) => !value.includes(platform));
  if (missing.length) {
    throw bad(
      `${channel} posts must go to ${(target.required || []).join(', ')}; platforms is missing ${missing.join(', ')} (leave platforms out to get all of them)`,
      'invalid_platforms',
    );
  }
  return orderPlatforms(value);
}

/** What kind of piece a unit is, when the channel alone does not say (a LinkedIn post or article). */
export const UNIT_FORMATS = ['post', 'article', 'thread', 'email', 'message', 'video'] as const;
export type UnitFormat = typeof UNIT_FORMATS[number];

/** An optional format: absent, null or '' means none (on PATCH it clears the field). */
function formatOf(value: unknown): UnitFormat | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !(UNIT_FORMATS as readonly string[]).includes(value)) {
    throw bad(`format must be one of: ${UNIT_FORMATS.join(', ')}`, 'invalid_format');
  }
  return value as UnitFormat;
}

export function originOf(value: unknown): PromoOrigin {
  if (value === undefined || value === null) return { type: 'custom' };
  const raw = (typeof value === 'string' ? { type: value } : value) as Dict;
  if (typeof raw !== 'object' || !ORIGIN_TYPES.includes(raw.type as OriginType)) {
    throw bad(`origin.type must be one of: ${ORIGIN_TYPES.join(', ')}`);
  }
  const ref = text(raw.ref, 'origin.ref', 500);
  if (raw.type !== 'custom' && !ref) {
    throw bad('A template or copy-bank origin needs origin.ref naming the template or copy-bank entry');
  }
  return { type: raw.type as OriginType, ...(ref ? { ref } : {}) };
}

/** A template or copy-bank origin is eligible for automatic approval, but only through automaticApprovalBlocker. */
export const isAutoApproved = (origin: PromoOrigin) => origin.type !== 'custom';

export function approvalMarkInput(value: unknown, field = 'approval'): ApprovalMark | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !(APPROVAL_MARKS as readonly string[]).includes(value)) {
    throw bad(`${field} must be one of: ${APPROVAL_MARKS.join(', ')}`, 'invalid_approval');
  }
  return value as ApprovalMark;
}

export function approvalMarkOf(unit: Pick<PromoUnit, 'approval' | 'approvalMark'>): ApprovalMark {
  if (!unit.approval) return 'none';
  if (unit.approval.mark && (APPROVAL_MARKS as readonly string[]).includes(unit.approval.mark)) return unit.approval.mark;
  if (unit.approval.mode === 'auto') return 'automatic';
  return 'none';
}

export function withApprovalFields(unit: PromoUnit): PromoUnit {
  const mark = approvalMarkOf(unit);
  const next: PromoUnit = { ...unit, approvalMark: mark };
  if (unit.approval) {
    next.approvedBy = unit.approval.by;
    next.approvedAt = unit.approval.at;
    if (unit.approval.ref) next.approvalRef = unit.approval.ref;
    else delete next.approvalRef;
  } else {
    delete next.approvedBy;
    delete next.approvedAt;
    delete next.approvalRef;
  }
  return next;
}

function buildApproval(mark: ApprovalMark, by: string, at: string, ref?: string, note?: string): PromoApproval | undefined {
  if (mark === 'none') return undefined;
  return strip({
    mode: mark === 'automatic' ? 'auto' : 'manual',
    by,
    at,
    mark,
    ...(ref ? { ref } : {}),
    ...(note ? { note } : {}),
  });
}

/** Automatic approval and automatic dispatch need a Standing score strictly below this, whatever threshold the scorer used. */
export const MAX_AUTO_APPROVAL_SLOP_SCORE = 0.5;

/** The maintained records a template or copy-bank origin must point at to count as source-backed. */
export interface MaintainedProvenanceCatalog {
  playbooks: PromoPlaybook[];
  /** Text template id -> body with its `<UPPER_SNAKE>` placeholders. */
  textTemplates: Map<string, string>;
  /** Units a human approved (approved, scheduled or published), id -> hash of their copy: the copy-bank. */
  reviewedUnits: Map<string, string>;
}

const PLACEHOLDER = /<[A-Z][A-Z0-9_]*(?:\/[A-Z][A-Z0-9_]*)*>/g;
const squash = (value: string) => value.replace(/\s+/g, ' ').trim();

/** True when `body` is the template body with each placeholder filled by some text. */
function rendersTextTemplate(templateBody: string, body: string): boolean {
  const target = squash(body);
  if (!target) return false;
  const parts = squash(templateBody).split(PLACEHOLDER).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.+?')}$`, 's').test(target);
}

/**
 * The reference must exist AND the unit's current copy must be provably
 * derived from it: a rendering of the maintained text template, or the exact
 * copy of a different human-reviewed unit. A playbook step only carries
 * metadata (title, channel, copyRef), so it cannot prove textual approval on its
 * own; a step's copyRef counts only when it points at one of those two sources.
 */
export function hasMaintainedProvenance(unit: PromoUnit, catalog?: MaintainedProvenanceCatalog): boolean {
  const provenanceRef = String(unit.origin?.ref || '').trim();
  if (!provenanceRef || provenanceRef === 'typefully-import' || !catalog) return false;

  const matchesTextTemplate = (): boolean => {
    const id = provenanceRef.startsWith('text-template:') ? provenanceRef.slice('text-template:'.length) : provenanceRef;
    const templateBody = catalog.textTemplates.get(id);
    return templateBody !== undefined && rendersTextTemplate(templateBody, unit.body || '');
  };

  if (unit.origin.type === 'template') return matchesTextTemplate();

  if (unit.origin.type === 'copy-bank') {
    const unitRefId = provenanceRef.startsWith('unit:') ? provenanceRef.slice('unit:'.length) : provenanceRef;
    // A unit is never its own source; the reviewed copy must be this exact copy.
    const matchesReviewedUnit = unitRefId !== unit.id && catalog.reviewedUnits.get(unitRefId) === copyTextHash(unit);
    return matchesTextTemplate() || matchesReviewedUnit;
  }

  return false;
}

/** Why the unit's Standing score does not allow automatic approval or dispatch, or null when it does. */
export function standingBlocker(unit: Pick<PromoUnit, 'title' | 'body' | 'slopScore'>): string | null {
  const slop = unit.slopScore;
  if (!slop) return 'Requires a passing Standing slop-detect check on the exact copy';
  if (
    !slop.pass ||
    typeof slop.score !== 'number' ||
    !Number.isFinite(slop.score) ||
    slop.score >= MAX_AUTO_APPROVAL_SLOP_SCORE ||
    (slop.hardTells && Object.keys(slop.hardTells).length > 0)
  ) {
    return `Standing slop-detect check did not pass (score must be strictly below ${MAX_AUTO_APPROVAL_SLOP_SCORE.toFixed(2)})`;
  }
  if (slop.stale || slop.textHash !== copyTextHash(unit)) {
    return 'Standing slop-detect check is stale for the current copy; re-score the exact copy';
  }
  return null;
}

/**
 * Automatic approval needs source-backed template/copy-bank provenance and a
 * fresh exact-copy Standing pass. Returns the reason it is refused, or null.
 * Without a catalog nothing can be proven, so it is refused.
 */
export function automaticApprovalBlocker(unit: PromoUnit, catalog?: MaintainedProvenanceCatalog): string | null {
  if (!isAutoApproved(unit.origin) || !hasMaintainedProvenance(unit, catalog)) {
    return 'Automatic approval requires provenance matching a maintained template or copy-bank record';
  }
  return standingBlocker(unit);
}

function automaticApprovalRefused(reason: string): PromotionError {
  return new PromotionError(409, 'automatic_approval_blocked', reason);
}

export function addDays(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`) + days * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

export function dayDiff(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86400000);
}

/** Today in Europe/Berlin, the date every DataOps plan is anchored to. */
export function berlinToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin' }).format(now);
}

/** The workflow/scheduling authority of a unit, independent of its lifecycle `status`. */
export function effectiveScheduleMode(
  unit: Pick<PromoUnit, 'channel' | 'scheduleMode' | 'typefully' | 'externalSchedule'>,
): ScheduleMode {
  if (unit.scheduleMode && (SCHEDULE_MODES as readonly string[]).includes(unit.scheduleMode)) {
    return unit.scheduleMode;
  }
  if (TYPEFULLY_CHANNELS[unit.channel]) {
    if (unit.typefully?.draftId && unit.typefully.draftId !== unit.typefully.managedDraftId) {
      return 'external';
    }
    return 'typefully';
  }
  if (unit.externalSchedule) return 'external';
  return 'manual';
}

export function withScheduleMode(unit: PromoUnit): PromoUnit {
  return { ...unit, scheduleMode: effectiveScheduleMode(unit) };
}

export function validateScheduleMode(value: unknown, channel: PromoChannel): ScheduleMode | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string' || !(SCHEDULE_MODES as readonly string[]).includes(value)) {
    throw bad(`scheduleMode must be one of: ${SCHEDULE_MODES.join(', ')}`, 'invalid_schedule_mode');
  }
  if (value === 'typefully' && !TYPEFULLY_CHANNELS[channel]) {
    throw bad(`Channel ${channel} does not post through Typefully; cannot use scheduleMode=typefully`, 'invalid_schedule_mode');
  }
  if (value === 'dataops-auto' && !(DATAOPS_AUTO_CHANNELS as readonly string[]).includes(channel)) {
    throw bad(`Channel ${channel} has no safe DataOps automatic executor; use external or manual`, 'unsupported_auto_channel');
  }
  return value as ScheduleMode;
}

const ISO_INSTANT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

/**
 * An instant written as ISO-8601 with an explicit offset or Z, e.g.
 * 2026-12-11T17:00:00Z or 2026-12-11T18:00:00+01:00. Locale strings such as
 * "12/11/2026 17:00:00", date-only values and impossible dates are refused:
 * Date.parse would read them in the server's own zone (or not at all).
 */
export function isIsoInstant(value: string): boolean {
  const match = ISO_INSTANT.exec(value);
  if (!match) return false;
  const [, y, mo, d, h, mi, sec, oh, om] = match;
  const year = Number(y);
  const month = Number(mo);
  const day = Number(d);
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  if (month < 1 || month > 12 || day < 1 || day > daysInMonth) return false;
  if (Number(h) > 23 || Number(mi) > 59 || (sec !== undefined && Number(sec) > 59)) return false;
  if (oh !== undefined && (Number(oh) > 23 || Number(om) > 59)) return false;
  return !Number.isNaN(Date.parse(value));
}

function isoTimestamp(value: unknown, field: string, previous?: string): string | undefined {
  const raw = text(value, field, 64);
  if (!raw) return undefined;
  // Re-sending the value already on record is not a replacement: historical
  // evidence stays as written even when it predates this check.
  if (previous !== undefined && raw === previous) return raw;
  if (!isIsoInstant(raw)) {
    throw bad(
      `${field} must be an ISO-8601 datetime with an explicit offset or Z (e.g. 2026-12-11T17:00:00Z), got "${raw}"`,
      'invalid_external_schedule',
    );
  }
  return raw;
}

const EXTERNAL_SCHEDULE_FIELDS = ['provider', 'externalId', 'url', 'scheduledAt', 'publishedAt', 'verifiedAt', 'verifiedBy', 'note'] as const;

const sameIdentity = (a: unknown, b: unknown) =>
  typeof a === 'string' && typeof b === 'string' && a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Validate external schedule evidence. With `existing`, the input is a patch
 * of the same external item: fields the caller leaves out keep their saved
 * values, so a note-only update needs no provider, ID, URL or timestamps.
 * Naming a different provider or external ID describes a different item and
 * replaces the evidence outright. A field sent as "" or null clears it.
 */
export function externalScheduleInput(value: unknown, existing?: PromoExternalSchedule): PromoExternalSchedule | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw bad('externalSchedule must be an object', 'invalid_external_schedule');
  }
  const raw = value as Dict;
  const sameItem = Boolean(existing)
    && (raw.provider === undefined || sameIdentity(raw.provider, existing!.provider))
    && (raw.externalId === undefined || existing!.externalId === undefined || sameIdentity(raw.externalId, existing!.externalId));
  const base: Partial<PromoExternalSchedule> = sameItem ? existing! : {};
  const given = (field: typeof EXTERNAL_SCHEDULE_FIELDS[number]) => Object.prototype.hasOwnProperty.call(raw, field) && raw[field] !== undefined;
  const pick = <T>(field: typeof EXTERNAL_SCHEDULE_FIELDS[number], parse: () => T): T | string | undefined =>
    given(field) ? parse() : base[field];

  const provider = pick('provider', () => text(raw.provider, 'externalSchedule.provider', 120));
  if (!provider) throw bad('externalSchedule.provider is required', 'invalid_external_schedule');
  const url = pick('url', () => {
    const next = text(raw.url, 'externalSchedule.url', 2000);
    if (next && !/^https?:\/\/\S+$/i.test(next)) {
      throw bad('externalSchedule.url must be an http(s) URL', 'invalid_url');
    }
    return next;
  });
  return strip({
    provider,
    externalId: pick('externalId', () => text(raw.externalId, 'externalSchedule.externalId', 200)),
    url,
    scheduledAt: pick('scheduledAt', () => isoTimestamp(raw.scheduledAt, 'externalSchedule.scheduledAt', base.scheduledAt)),
    publishedAt: pick('publishedAt', () => isoTimestamp(raw.publishedAt, 'externalSchedule.publishedAt', base.publishedAt)),
    verifiedAt: pick('verifiedAt', () => isoTimestamp(raw.verifiedAt, 'externalSchedule.verifiedAt', base.verifiedAt)),
    verifiedBy: pick('verifiedBy', () => text(raw.verifiedBy, 'externalSchedule.verifiedBy', 200)),
    note: pick('note', () => text(raw.note, 'externalSchedule.note', 2000)),
  }) as PromoExternalSchedule;
}

export interface UnitDraftInput {
  occasionKey: string;
  covers?: string[];
  channel: PromoChannel;
  platforms?: TypefullyPlatform[];
  title: string;
  body?: string;
  plannedDate: string;
  plannedTime?: string;
  origin: PromoOrigin;
  taskId?: string;
  externalUrl?: string;
  notes?: string;
  blockedBy?: string;
  target?: string;
  format?: UnitFormat;
  scheduleMode?: ScheduleMode;
  externalSchedule?: PromoExternalSchedule;
  approval?: ApprovalMark;
  approvalRef?: string;
  approvedBy?: string;
}

/** Channels whose posts need a `target` (Slack channel, email audience or list, Telegram chat). */
export const TARGET_CHANNELS = new Set<string>(['dtc-slack', 'email', 'maven-broadcast', 'dtc-newsletter', 'aishl-newsletter', 'telegram']);
export const TARGET_MAX = 200;

function additionalOccasions(value: unknown, primary: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.every(isOccasionKey)) throw bad('covers must be a list of occasion keys');
  const keys = [...new Set<string>(value)].filter((key) => key !== primary);
  return keys.length ? keys : undefined;
}

export function unitOccasions(unit: Pick<PromoUnit, 'occasionKey' | 'covers'>): string[] {
  return [unit.occasionKey, ...(unit.covers || [])];
}

/** Validate the fields a caller may set when creating a unit. */
export function unitInput(body: Dict): UnitDraftInput {
  if (!isOccasionKey(body.occasionKey)) {
    throw bad('occasionKey must be card:<id>, podcast-episode:<id> or standalone:<id>');
  }
  const title = text(body.title, 'title', 300);
  if (!title) throw bad('title is required');
  const plannedTime = text(body.plannedTime, 'plannedTime', 5);
  if (plannedTime && !TIME.test(plannedTime)) throw bad('plannedTime must be HH:MM');
  const channel = channelOf(body.channel);
  const scheduleMode = validateScheduleMode(body.scheduleMode, channel);
  const externalSchedule = externalScheduleInput(body.externalSchedule);
  return {
    occasionKey: body.occasionKey,
    covers: additionalOccasions(body.covers, body.occasionKey),
    channel,
    platforms: platformsOf(body.platforms, channel),
    title,
    body: text(body.body, 'body'),
    plannedDate: requireDate(body.plannedDate, 'plannedDate'),
    ...(plannedTime ? { plannedTime } : {}),
    origin: originOf(body.origin),
    taskId: text(body.taskId, 'taskId', 200),
    externalUrl: text(body.externalUrl, 'externalUrl', 2000),
    notes: text(body.notes, 'notes', 5000),
    blockedBy: text(body.blockedBy, 'blockedBy', 300),
    target: text(body.target, 'target', TARGET_MAX),
    format: formatOf(body.format),
    ...(scheduleMode ? { scheduleMode } : {}),
    ...(externalSchedule ? { externalSchedule } : {}),
    approval: approvalMarkInput(body.approval),
    approvalRef: text(body.approvalRef, 'approvalRef', 200),
    approvedBy: text(body.approvedBy, 'approvedBy', 200),
  };
}

export interface Actor {
  id: string;
}

export function validateSocialBody(unit: Pick<PromoUnit, 'channel' | 'body' | 'platforms'>): void {
  const social = TYPEFULLY_CHANNELS[unit.channel] || isShortsChannel(unit.channel)
    || unit.channel === 'alexey-substack' || unit.channel === 'youtube-community';
  if (social && unit.body && hasUnlinkedDtcBrand(unit.body)) {
    throw bad(
      'Use @DataTalksClub or @[DataTalksClub](urn:li:organization:71802369) in social copy. Use an https:// URL when linking to datatalks.club.',
      'invalid_social_mention',
    );
  }
  const setId = TYPEFULLY_CHANNELS[unit.channel]?.socialSetId;
  if (setId && X_POST_LIMITS[setId] && unit.body && unit.platforms?.includes('x')) {
    assertXPostLengths(setId, platformPosts(unit.body, unit.platforms).x);
  }
}

/** A new unit is a draft; template and copy-bank units are approved automatically only once an exact-copy Standing pass is recorded. */
export function newUnit(id: string, input: UnitDraftInput, actor: Actor, now: string, copiedFrom?: string): PromoUnit {
  validateSocialBody(input);
  const { approval: explicitMark, approvalRef, approvedBy, ...fields } = input;
  // A new unit has no Standing score yet, so it can never be approved
  // automatically at creation; it stays a draft until an exact-copy pass is recorded.
  if (explicitMark === 'automatic') {
    throw automaticApprovalRefused('A new unit has no Standing slop-detect check yet; score its exact copy before automatic approval');
  }
  const mark: ApprovalMark = explicitMark ?? 'none';
  if (approvalRef && mark === 'none') {
    throw bad('approvalRef requires approval to be human or automatic', 'invalid_approval');
  }
  const approval = buildApproval(mark, approvedBy || actor.id || 'system', now, approvalRef);
  return withScheduleMode(withApprovalFields(strip({
    id,
    ...fields,
    status: approval ? 'approved' : 'draft',
    ...(approval ? { approval } : {}),
    ...(copiedFrom ? { copiedFrom } : {}),
    versions: [{ n: 1, kind: 'draft', at: now, by: actor.id || 'system', body: fields.body || '' }],
    version: 1,
    createdAt: now,
    updatedAt: now,
    createdBy: actor.id || 'system',
    updatedBy: actor.id || 'system',
  } as PromoUnit)));
}

const COPY_FIELDS = ['title', 'body'] as const;

export const samePlatforms = (a: Pick<PromoUnit, 'platforms'>, b: Pick<PromoUnit, 'platforms'>) =>
  (a.platforms || []).join(',') === (b.platforms || []).join(',');

/**
 * Apply a field patch. Changing the copy (title or body) withdraws an approval,
 * because Alexey approved that copy; re-timing keeps it. A patch that names a
 * template or copy-bank origin is approved again on its own terms.
 */
export function patchUnit(
  unit: PromoUnit,
  body: Dict,
  actor: Actor,
  now: string,
  restoreFrom?: number,
  catalog?: MaintainedProvenanceCatalog,
): PromoUnit {
  let next: PromoUnit = { ...unit };
  if (body.channel !== undefined) next.channel = channelOf(body.channel);
  if (body.platforms !== undefined || next.channel !== unit.channel) {
    next.platforms = platformsOf(body.platforms, next.channel);
  }
  if (body.title !== undefined) {
    const title = text(body.title, 'title', 300);
    if (!title) throw bad('title cannot be empty');
    next.title = title;
  }
  if (body.body !== undefined) next.body = text(body.body, 'body');
  if (body.body !== undefined || next.channel !== unit.channel || !samePlatforms(unit, next)) validateSocialBody(next);
  if (body.plannedDate !== undefined) next.plannedDate = requireDate(body.plannedDate, 'plannedDate');
  if (body.plannedTime !== undefined) {
    const time = text(body.plannedTime, 'plannedTime', 5);
    if (time && !TIME.test(time)) throw bad('plannedTime must be HH:MM');
    next.plannedTime = time;
  }
  if (body.occasionKey !== undefined) {
    if (!isOccasionKey(body.occasionKey)) throw bad('occasionKey is not a valid occasion key');
    next.occasionKey = body.occasionKey;
    if (body.occasionKey !== UNASSIGNED_TYPEFULLY_OCCASION && next.needsOccasion) {
      delete next.needsOccasion;
    }
  }
  if (body.covers !== undefined || next.occasionKey !== unit.occasionKey) {
    next.covers = additionalOccasions(body.covers === undefined ? unit.covers : body.covers, next.occasionKey);
  }
  if (body.taskId !== undefined) next.taskId = text(body.taskId, 'taskId', 200);
  if (body.externalUrl !== undefined) next.externalUrl = text(body.externalUrl, 'externalUrl', 2000);
  if (body.notes !== undefined) next.notes = text(body.notes, 'notes', 5000);
  if (body.blockedBy !== undefined) next.blockedBy = text(body.blockedBy, 'blockedBy', 300);
  if (body.target !== undefined) next.target = text(body.target, 'target', TARGET_MAX);
  if (body.format !== undefined) next.format = formatOf(body.format);
  if (body.externalSchedule !== undefined) {
    if (body.externalSchedule === null) delete next.externalSchedule;
    else next.externalSchedule = externalScheduleInput(body.externalSchedule, unit.externalSchedule);
  }
  if (body.scheduleMode !== undefined) {
    next.scheduleMode = validateScheduleMode(body.scheduleMode, next.channel);
  } else if (next.channel !== unit.channel) {
    if (next.scheduleMode === 'typefully' && !TYPEFULLY_CHANNELS[next.channel]) {
      next.scheduleMode = next.externalSchedule ? 'external' : 'manual';
    } else if (next.scheduleMode === 'dataops-auto' && !(DATAOPS_AUTO_CHANNELS as readonly string[]).includes(next.channel)) {
      throw bad(`Channel ${next.channel} has no safe DataOps automatic executor; use external or manual`, 'unsupported_auto_channel');
    }
  }
  if (next.images?.length && (effectiveScheduleMode(next) !== 'typefully' || !TYPEFULLY_CHANNELS[next.channel])) {
    throw new PromotionError(409, 'promotion_image_channel', 'The attached image belongs to a Typefully promotion unit');
  }

  // Where the post goes is part of what Alexey approves, like its copy.
  const copyChanged = COPY_FIELDS.some((field) => (next[field] || '') !== (unit[field] || '')) || !samePlatforms(unit, next);
  if (body.origin !== undefined) {
    next.origin = originOf(body.origin);
  } else if (copyChanged) {
    next.origin = { type: 'custom' };
  }
  if (copyChanged && unit.status === 'changes-requested') {
    // The revision the owner asked for: back to draft for him to look at again.
    next.status = 'draft';
    delete next.approval;
    next.changeRequest = { ...unit.changeRequest!, revisedAt: now, revisedBy: actor.id || 'system' };
  } else if ((copyChanged || body.origin !== undefined) && (unit.status === 'approved' || unit.status === 'draft' || (copyChanged && unit.status === 'scheduled'))) {
    if (isAutoApproved(next.origin) && !automaticApprovalBlocker(next, catalog)) {
      next.status = 'approved';
      next.approval = buildApproval('automatic', actor.id || 'system', now);
    } else if (copyChanged || unit.approval?.mode === 'auto' || (body.origin !== undefined && approvalMarkOf(unit) !== 'human')) {
      next.status = 'draft';
      delete next.approval;
    }
  }
  const explicitMark = approvalMarkInput(body.approval);
  const explicitRef = body.approvalRef !== undefined ? text(body.approvalRef, 'approvalRef', 200) : undefined;
  const explicitBy = body.approvedBy !== undefined ? text(body.approvedBy, 'approvedBy', 200) : undefined;
  if (explicitMark !== undefined) {
    if (explicitMark === 'none') {
      if (explicitRef) throw bad('approvalRef requires approval to be human or automatic', 'invalid_approval');
      delete next.approval;
      if (next.status === 'approved') next.status = 'draft';
    } else {
      if (explicitMark === 'automatic') {
        const reason = automaticApprovalBlocker(next, catalog);
        if (reason) throw automaticApprovalRefused(reason);
      }
      const ref = body.approvalRef !== undefined ? explicitRef : next.approval?.ref;
      const by = explicitBy || actor.id || 'system';
      const at = !copyChanged && next.approval?.at ? next.approval.at : now;
      next.approval = buildApproval(explicitMark, by, at, ref, next.approval?.note);
      if (next.status === 'draft' || next.status === 'rejected' || next.status === 'changes-requested') {
        next.status = 'approved';
        delete next.rejection;
        delete next.changeRequest;
        delete next.blockedBy;
      }
    }
  } else if (body.approvalRef !== undefined || body.approvedBy !== undefined) {
    if (!next.approval) throw bad('Cannot set approvalRef or approvedBy without an approval', 'invalid_approval');
    next.approval = strip({
      ...next.approval,
      ...(body.approvedBy !== undefined && explicitBy ? { by: explicitBy } : {}),
      ...(body.approvalRef !== undefined ? { ref: explicitRef } : {}),
    });
  }
  const by = actor.id || 'system';
  next = withVersion(
    unit,
    next,
    restoreFrom !== undefined
      ? { kind: 'restore', at: now, by, from: restoreFrom }
      : unit.status === 'changes-requested' && by !== unit.changeRequest?.by
        ? { kind: 'rewrite', at: now, by, note: unit.changeRequest?.body }
        : { kind: 'edit', at: now, by },
  );
  if (next.slopScore) {
    const stale = next.slopScore.textHash !== copyTextHash(next);
    next.slopScore = strip({ ...next.slopScore, stale });
  }
  return touch(next, actor, now);
}

/**
 * Make version `n` the current body again, as a new `restore` version. Goes
 * through the same rules as any other copy change.
 */
export function restoreUnit(unit: PromoUnit, rawN: unknown, actor: Actor, now: string, catalog?: MaintainedProvenanceCatalog): PromoUnit {
  const n = Number(rawN);
  const history = unitVersions(unit);
  const target = history.find((entry) => entry.n === n);
  if (!Number.isInteger(n) || !target) throw bad(`n must be a version number from 1 to ${history.length}`, 'unknown_version');
  if (target.body === (unit.body || '')) {
    throw new PromotionError(409, 'already_current', `Version ${n} is the same as the current copy`);
  }
  return patchUnit(unit, { body: target.body }, actor, now, n, catalog);
}

/** Deterministic SHA-256 digest of a unit's copy (title + body) for stale-score detection. */
export function copyTextHash(unit: Pick<PromoUnit, 'title' | 'body'>): string {
  const normalized = `${(unit.title || '').trim()}\n\n${(unit.body || '').trim()}`;
  return createHash('sha256').update(normalized, 'utf8').digest('hex');
}

function parseTellsMap(value: unknown, field: string): Record<string, number> | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw bad(`${field} must be an object of {phrase: count}`);
  const out: Record<string, number> = {};
  for (const [key, rawCount] of Object.entries(value as Dict)) {
    const label = key.trim();
    if (!label || label.length > 100) throw bad(`${field} keys must be 1-100 characters`);
    const count = Number(rawCount);
    if (!Number.isInteger(count) || count < 1) throw bad(`${field}.${label} must be a positive integer`);
    out[label] = count;
  }
  return Object.keys(out).length ? out : undefined;
}

function defaultFlaggedPhrases(
  hardTells: Record<string, number> | undefined,
  softTells: Record<string, number> | undefined,
): string[] | undefined {
  const items: string[] = [];
  for (const [k, v] of Object.entries(hardTells || {})) items.push(`${k} ×${v}`);
  for (const [k, v] of Object.entries(softTells || {})) items.push(`${k} ×${v}`);
  return items.length ? items : undefined;
}

/** Record a slop-detect score on a unit without changing its copy or approval state. */
export function recordSlopScore(
  unit: PromoUnit,
  body: Dict,
  actor: Actor,
  now: string,
  catalog?: MaintainedProvenanceCatalog,
): PromoUnit {
  const score = Number(body.score);
  if (!Number.isFinite(score) || score < 0 || score > 1) {
    throw bad('score must be a number between 0 and 1');
  }
  let meanScore: number | undefined;
  if (body.meanScore !== undefined && body.meanScore !== null) {
    meanScore = Number(body.meanScore);
    if (!Number.isFinite(meanScore) || meanScore < 0 || meanScore > 1) {
      throw bad('meanScore must be a number between 0 and 1');
    }
  }
  const threshold = body.threshold === undefined || body.threshold === null ? DEFAULT_SLOP_THRESHOLD : Number(body.threshold);
  if (!Number.isFinite(threshold) || threshold <= 0 || threshold > 1) {
    throw bad('threshold must be a number in (0, 1]');
  }
  const band = text(body.band, 'band', 40);
  const hardTells = parseTellsMap(body.hardTells, 'hardTells');
  const softTells = parseTellsMap(body.softTells, 'softTells');
  let flaggedPhrases: string[] | undefined;
  if (body.flaggedPhrases !== undefined && body.flaggedPhrases !== null) {
    if (!Array.isArray(body.flaggedPhrases)) throw bad('flaggedPhrases must be a list of strings');
    if (body.flaggedPhrases.length > 50) throw bad('flaggedPhrases may contain at most 50 entries');
    const cleaned = body.flaggedPhrases
      .map((item, index) => text(item, `flaggedPhrases[${index}]`, 200))
      .filter((item): item is string => Boolean(item));
    flaggedPhrases = cleaned.length ? cleaned : undefined;
  } else {
    flaggedPhrases = defaultFlaggedPhrases(hardTells, softTells);
  }
  let pass: boolean;
  if (body.pass !== undefined && body.pass !== null) {
    if (typeof body.pass !== 'boolean') throw bad('pass must be a boolean');
    pass = body.pass;
  } else {
    pass = score < threshold && !hardTells;
  }
  let scoredAt = now;
  if (body.scoredAt !== undefined && body.scoredAt !== null) {
    const rawAt = text(body.scoredAt, 'scoredAt', 64);
    if (!rawAt || Number.isNaN(Date.parse(rawAt))) throw bad('scoredAt must be a valid ISO timestamp');
    scoredAt = rawAt;
  }
  const currentHash = copyTextHash(unit);
  const textHash = text(body.textHash, 'textHash', 128) || currentHash;
  const stale = textHash !== currentHash;

  const slopScore: PromoSlopScore = strip({
    score: Math.round(score * 10000) / 10000,
    ...(meanScore !== undefined ? { meanScore: Math.round(meanScore * 10000) / 10000 } : {}),
    band,
    threshold,
    pass,
    hardTells,
    softTells,
    flaggedPhrases,
    scoredAt,
    scoredBy: actor.id || 'system',
    textHash,
    stale,
  });
  const scored: PromoUnit = { ...unit, slopScore };
  // A template or copy-bank draft waits for this check: an exact-copy pass on
  // source-backed provenance is what approves it automatically. Nothing is
  // scheduled here, and a unit that has an approval or a decision keeps it.
  if (unit.status === 'draft' && !unit.approval && !unit.changeRequest && !unit.rejection && !automaticApprovalBlocker(scored, catalog)) {
    scored.status = 'approved';
    scored.approval = buildApproval('automatic', actor.id || 'system', now);
  }
  return touch(scored, actor, now);
}

function touch(unit: PromoUnit, actor: Actor, now: string): PromoUnit {
  return withScheduleMode(withApprovalFields(strip({ ...unit, version: unit.version + 1, updatedAt: now, updatedBy: actor.id || 'system' })));
}

export function approveUnit(
  unit: PromoUnit,
  actor: Actor,
  now: string,
  note?: string,
  options?: { mark?: ApprovalMark; ref?: string; approvedBy?: string },
  catalog?: MaintainedProvenanceCatalog,
): PromoUnit {
  if (unit.status !== 'draft' && unit.status !== 'rejected' && unit.status !== 'changes-requested') {
    throw new PromotionError(
      409,
      'not_awaiting_approval',
      `This unit is ${unit.status}; only a draft, changes-requested or rejected unit can be approved`,
    );
  }
  if (unit.channel === SHORTS_CHANNEL && !unit.media) {
    throw new PromotionError(409, 'video_missing', 'Attach the video before approving a short');
  }
  validateSocialBody(unit);
  const mark = options?.mark ?? 'human';
  if (mark === 'none') throw bad('approval must be human or automatic when approving', 'invalid_approval');
  if (mark === 'automatic') {
    const reason = automaticApprovalBlocker(unit, catalog);
    if (reason) throw automaticApprovalRefused(reason);
  }
  // The owner's approval is the decision that nothing holds this unit back:
  // a blocker left on it is stale from this moment. Keeping it would park the
  // unit approved-but-blocked, out of the queue and out of Typefully.
  const next: PromoUnit = {
    ...unit,
    status: 'approved',
    approval: buildApproval(mark, options?.approvedBy || actor.id, now, options?.ref, note),
  };
  delete next.rejection;
  delete next.changeRequest;
  delete next.blockedBy;
  return touch(next, actor, now);
}

/**
 * An owner rejects the unit. A rejection note is also left on the thread
 * (kind `rejection`), so it survives the rejection being cleared by a later
 * approval or reopen.
 */
export function rejectUnit(unit: PromoUnit, actor: Actor, now: string, note: string | undefined, commentId: string): PromoUnit {
  if (unit.status === 'published' || unit.status === 'rejected') {
    throw new PromotionError(409, 'cannot_reject', `This unit is already ${unit.status}`);
  }
  const by = actor.id || 'system';
  const next: PromoUnit = {
    ...unit,
    status: 'rejected',
    rejection: { by: actor.id, at: now, ...(note ? { note } : {}) },
    ...(note ? { comments: [...(unit.comments || []), { id: commentId, by, at: now, body: note, kind: 'rejection' as const }] } : {}),
  };
  delete next.approval;
  delete next.changeRequest;
  return touch(next, actor, now);
}

const REQUESTABLE: UnitStatus[] = ['draft', 'approved', 'scheduled'];

/**
 * An owner asks for new copy. The unit leaves the approval feed for Mira's
 * to-do list (`changes-requested`), any approval is withdrawn, and the request
 * replaces an earlier one with the current copy as `previous`. The text is
 * also left on the thread so the history survives the request being cleared.
 */
export function requestChanges(
  unit: PromoUnit,
  rawBody: unknown,
  actor: Actor,
  now: string,
  commentId: string,
): PromoUnit {
  if (!REQUESTABLE.includes(unit.status)) {
    throw new PromotionError(
      409,
      'cannot_request_changes',
      `This unit is ${unit.status}; changes can be requested on a draft, approved or scheduled unit`,
    );
  }
  const body = text(rawBody, 'body', 5000);
  if (!body) throw bad('body is required: say what should change');
  const by = actor.id || 'system';
  const next: PromoUnit = {
    ...unit,
    status: 'changes-requested',
    changeRequest: { by, at: now, body, previous: strip({ title: unit.title, body: unit.body }) },
    comments: [...(unit.comments || []), { id: commentId, by, at: now, body, kind: 'change-request' }],
  };
  delete next.approval;
  return touch(next, actor, now);
}

const REOPENABLE: UnitStatus[] = ['approved', 'scheduled', 'rejected', 'changes-requested'];

/**
 * An owner moves a decided unit back to review ("Move back to review"): it
 * becomes a draft again with no approval or rejection. An open change request
 * stays on record, marked withdrawn. The copy is untouched, so no version is
 * added. Whether a scheduled unit can leave Typefully's queue is the route's
 * call (it withdraws a DataOps-managed draft, refuses anything else).
 */
export function reopenUnit(unit: PromoUnit, actor: Actor, now: string): PromoUnit {
  if (!REOPENABLE.includes(unit.status)) {
    throw new PromotionError(
      409,
      'cannot_reopen',
      `This unit is ${unit.status}; only an approved, scheduled, rejected or changes-requested unit can move back to review`,
    );
  }
  const next: PromoUnit = { ...unit, status: 'draft' };
  delete next.approval;
  delete next.rejection;
  if (unit.status === 'changes-requested' && unit.changeRequest) {
    next.changeRequest = { ...unit.changeRequest, withdrawnAt: now, withdrawnBy: actor.id || 'system' };
  }
  return touch(next, actor, now);
}

/** Append an operator/owner comment to a promo unit without changing its approval status. */
export function addComment(unit: PromoUnit, rawBody: unknown, actor: Actor, now: string, id: string): { unit: PromoUnit; comment: PromoComment } {
  const body = text(rawBody, 'comment', 5000);
  if (!body) throw bad('comment body is required');
  const comment: PromoComment = {
    id,
    by: actor.id || 'system',
    at: now,
    body,
  };
  const next: PromoUnit = {
    ...unit,
    comments: [...(unit.comments || []), comment],
  };
  return { unit: touch(next, actor, now), comment };
}

/** Add a copy-bank correction note without changing the unit's copy, versions or approval state. */
export function addCorrection(
  unit: PromoUnit,
  raw: Dict,
  actor: Actor,
  now: string,
  id: string,
): { unit: PromoUnit; correction: PromoCorrection } {
  const rejectedCopy = text(raw.rejectedCopy, 'rejectedCopy', 20000);
  if (!rejectedCopy) throw bad('rejectedCopy is required');
  const comment = text(raw.comment, 'comment', 5000);
  if (!comment) throw bad('comment is required');
  const approvedCopy = text(raw.approvedCopy, 'approvedCopy', 20000);
  const by = actor.id || 'system';
  const correction: PromoCorrection = strip({
    id,
    rejectedCopy,
    comment,
    approvedCopy,
    createdAt: now,
    createdBy: by,
    updatedAt: now,
    updatedBy: by,
  });
  const next: PromoUnit = {
    ...unit,
    corrections: [...(unit.corrections || []), correction],
  };
  return { unit: touch(next, actor, now), correction };
}

/** Update an existing copy-bank correction note without changing the unit's copy or approval state. */
export function updateCorrection(
  unit: PromoUnit,
  correctionId: string,
  raw: Dict,
  actor: Actor,
  now: string,
): { unit: PromoUnit; correction: PromoCorrection } {
  const list = unit.corrections || [];
  const index = list.findIndex((item) => item.id === correctionId);
  if (index < 0) throw new PromotionError(404, 'not_found', `Correction ${correctionId} not found`);
  const existing = list[index];
  const rejectedCopy = raw.rejectedCopy !== undefined ? text(raw.rejectedCopy, 'rejectedCopy', 20000) : existing.rejectedCopy;
  if (!rejectedCopy) throw bad('rejectedCopy cannot be empty');
  const comment = raw.comment !== undefined ? text(raw.comment, 'comment', 5000) : existing.comment;
  if (!comment) throw bad('comment cannot be empty');
  const approvedCopy = raw.approvedCopy !== undefined ? text(raw.approvedCopy, 'approvedCopy', 20000) : existing.approvedCopy;
  const by = actor.id || 'system';
  const correction: PromoCorrection = strip({
    ...existing,
    rejectedCopy,
    comment,
    approvedCopy,
    updatedAt: now,
    updatedBy: by,
  });
  const corrections = list.slice();
  corrections[index] = correction;
  return { unit: touch({ ...unit, corrections }, actor, now), correction };
}

/** Delete a copy-bank correction note without changing the unit's copy or approval state. */
export function deleteCorrection(unit: PromoUnit, correctionId: string, actor: Actor, now: string): PromoUnit {
  const list = unit.corrections || [];
  if (!list.some((item) => item.id === correctionId)) {
    throw new PromotionError(404, 'not_found', `Correction ${correctionId} not found`);
  }
  const corrections = list.filter((item) => item.id !== correctionId);
  const next: PromoUnit = { ...unit, corrections: corrections.length ? corrections : undefined };
  return touch(next, actor, now);
}

const isApproved = (unit: PromoUnit) => unit.status === 'approved' || unit.status === 'scheduled';

/**
 * Record what Typefully (or the channel's own tool) says about a unit.
 * Scheduling needs approval: that is the gate that keeps unapproved copy out
 * of the queue. Publication is a fact and is always recorded, flagged when
 * the unit was never approved.
 */
export function syncUnit(unit: PromoUnit, body: Dict, actor: Actor, now: string): PromoUnit {
  const next: PromoUnit = { ...unit };
  if (body.typefully !== undefined) {
    if (!body.typefully || typeof body.typefully !== 'object') throw bad('typefully must be an object');
    const raw = body.typefully as Dict;
    const merged: PromoTypefully = { ...(unit.typefully || {}), syncedAt: now };
    for (const field of ['socialSetId', 'draftId', 'postId', 'url', 'scheduledAt', 'publishedAt'] as const) {
      if (raw[field] !== undefined) merged[field] = text(raw[field], `typefully.${field}`, 2000);
    }
    if (merged.draftId !== unit.typefully?.draftId || merged.socialSetId !== unit.typefully?.socialSetId) {
      delete merged.managedDraftId;
      delete merged.imageMedia;
    }
    next.typefully = strip(merged);
  }
  if (body.externalUrl !== undefined) next.externalUrl = text(body.externalUrl, 'externalUrl', 2000);
  if (body.plannedDate !== undefined) next.plannedDate = requireDate(body.plannedDate, 'plannedDate');
  if (body.externalSchedule !== undefined) {
    if (body.externalSchedule === null) delete next.externalSchedule;
    else next.externalSchedule = externalScheduleInput(body.externalSchedule, unit.externalSchedule);
  }
  if (body.scheduleMode !== undefined) {
    next.scheduleMode = validateScheduleMode(body.scheduleMode, next.channel);
  }
  if (body.status !== undefined) {
    const status = body.status;
    if (status === 'scheduled') {
      if (!isApproved(unit)) {
        throw new PromotionError(409, 'not_approved', `Unit ${unit.id} is ${unit.status}; only an approved unit can be scheduled`);
      }
      next.status = 'scheduled';
    } else if (status === 'published') {
      if (unit.status !== 'published' && !isApproved(unit)) next.publishedWithoutApproval = true;
      next.status = 'published';
    } else if (status === 'approved') {
      // Unscheduled again (the Typefully schedule was removed).
      if (unit.status !== 'scheduled') throw new PromotionError(409, 'invalid_transition', 'Only a scheduled unit can go back to approved by sync');
      next.status = 'approved';
    } else {
      throw bad('sync status must be scheduled, published or approved');
    }
  }
  return touch(next, actor, now);
}

export interface TypefullyLinkMeta {
  copyHashes?: Record<string, string>;
  remoteUpdatedAt?: string;
  remoteStatus?: PromoTypefully['remoteStatus'];
  url?: string;
  scheduledAt?: string;
  publishedAt?: string;
  publishedUrls?: PromoTypefully['publishedUrls'];
}

/**
 * Bring an existing Typefully draft under DataOps management by setting
 * management fields (`socialSetId`, `draftId`, `managedDraftId`, `syncedAt`)
 * and the remote baseline (`copyHashes`, `remoteUpdatedAt`, `remoteStatus`, `url`).
 * Never changes the unit's copy, platforms, date, time or status.
 */
export function retroLinkUnit(
  unit: PromoUnit,
  socialSetId: string,
  draftId: string,
  actor: Actor,
  now: string,
  meta?: TypefullyLinkMeta,
): PromoUnit {
  const typefully: PromoTypefully = strip({
    ...(unit.typefully || {}),
    socialSetId,
    draftId,
    managedDraftId: draftId,
    syncedAt: now,
    syncState: 'in_sync' as const,
    ...(meta?.copyHashes ? { copyHashes: meta.copyHashes } : {}),
    ...(meta?.remoteUpdatedAt ? { remoteUpdatedAt: meta.remoteUpdatedAt } : {}),
    ...(meta?.remoteStatus ? { remoteStatus: meta.remoteStatus } : {}),
    ...(meta?.url ? { url: meta.url } : {}),
    ...(meta?.scheduledAt && !unit.typefully?.scheduledAt ? { scheduledAt: meta.scheduledAt } : {}),
    ...(meta?.publishedAt ? { publishedAt: meta.publishedAt } : {}),
    ...(meta?.publishedUrls ? { publishedUrls: meta.publishedUrls } : {}),
  });
  return touch({ ...unit, typefully }, actor, now);
}

/**
 * Link an existing Typefully draft and store its baseline (`copyHashes`) and
 * remote metadata. Never silently clobbers DataOps copy or platforms when they
 * differ from Typefully: drafts/changes-requested keep DataOps copy, and
 * live units (`approved`/`scheduled`/`published`) with differing copy/platforms
 * record a conflict unless `options.takeTypefully` is explicitly true.
 */
export function linkTypefullyUnit(
  unit: PromoUnit,
  socialSetId: string,
  draftId: string,
  imported: Pick<PromoUnit, 'platforms' | 'body'> & TypefullyLinkMeta & { copyHashes: Record<string, string> },
  actor: Actor,
  now: string,
  options?: { takeTypefully?: boolean },
): PromoUnit {
  if (unit.images?.length && (unit.typefully?.draftId !== draftId || unit.typefully?.socialSetId !== socialSetId)) {
    throw new PromotionError(409, 'typefully_image_unlinked', 'Publish the reviewed images from DataOps before linking a Typefully draft');
  }
  const baseTypefully: PromoTypefully = strip({
    ...(unit.typefully || {}),
    socialSetId,
    draftId,
    managedDraftId: draftId,
    syncedAt: now,
    copyHashes: imported.copyHashes,
    ...(imported.remoteUpdatedAt ? { remoteUpdatedAt: imported.remoteUpdatedAt } : {}),
    ...(imported.remoteStatus ? { remoteStatus: imported.remoteStatus } : {}),
    ...(imported.url ? { url: imported.url } : {}),
    ...(imported.scheduledAt ? { scheduledAt: imported.scheduledAt } : {}),
    ...(imported.publishedAt ? { publishedAt: imported.publishedAt } : {}),
    ...(imported.publishedUrls ? { publishedUrls: imported.publishedUrls } : {}),
    conflictDetail: undefined,
    conflictPlatforms: undefined,
    conflictSchedule: undefined,
  });

  const isPending = unit.status === 'draft' || unit.status === 'changes-requested';
  if (isPending && !options?.takeTypefully) {
    return touch({ ...unit, typefully: strip({ ...baseTypefully, syncState: 'in_sync' as const }) }, actor, now);
  }

  const hasLocalBody = Boolean((unit.body || '').trim());
  const bodyDiffers = hasLocalBody && (unit.body || '').trim() !== (imported.body || '').trim();
  const platformsDiffer = Boolean(unit.platforms?.length) && Boolean(imported.platforms?.length) && !samePlatforms(unit, imported);

  if (!options?.takeTypefully && (bodyDiffers || platformsDiffer)) {
    const conflictPlatforms = orderPlatforms([...(unit.platforms || []), ...(imported.platforms || [])]);
    const typefully: PromoTypefully = strip({
      ...baseTypefully,
      syncState: 'conflict' as const,
      conflictDetail: 'DataOps copy or platforms differ from the linked Typefully draft; choose Keep DataOps or Take Typefully',
      ...(conflictPlatforms.length ? { conflictPlatforms } : {}),
    });
    return touch({ ...unit, typefully }, actor, now);
  }

  const typefully: PromoTypefully = strip({ ...baseTypefully, syncState: 'in_sync' as const });
  return touch(typefullyCopy({ ...unit, typefully }, imported, now), actor, now);
}

/** Attach a unit (such as an imported unassigned Typefully post) to an occasion, clearing `needsOccasion`. */
export function attachOccasion(unit: PromoUnit, occasionKey: string, actor: Actor, now: string): PromoUnit {
  if (!isOccasionKey(occasionKey)) {
    throw bad('occasionKey must be card:<id>, podcast-episode:<id> or standalone:<id>', 'invalid_occasion');
  }
  const next: PromoUnit = { ...unit, occasionKey };
  delete next.needsOccasion;
  if (next.covers?.length) {
    const filtered = next.covers.filter((key) => key !== occasionKey);
    if (filtered.length) next.covers = filtered;
    else delete next.covers;
  }
  return touch(next, actor, now);
}

export type TypefullyConflictResolution = 'keep-dataops' | 'take-typefully' | 'unlink';

export interface TypefullyRemoteResolutionData {
  platforms: TypefullyPlatform[];
  body: string;
  copyHashes: Record<string, string>;
  scheduledAt?: string | null;
  publishedAt?: string | null;
  remoteStatus?: PromoTypefully['remoteStatus'];
  remoteUpdatedAt?: string;
  url?: string;
  publishedUrls?: PromoTypefully['publishedUrls'];
  plannedDate?: string;
  plannedTime?: string;
}

/** Resolve a Typefully sync conflict or missing-draft state cleanly without losing history. */
export function resolveTypefullyConflict(
  unit: PromoUnit,
  remote: TypefullyRemoteResolutionData | null,
  resolution: TypefullyConflictResolution,
  actor: Actor,
  now: string,
): PromoUnit {
  if (resolution === 'unlink') {
    const next: PromoUnit = { ...unit };
    delete next.typefully;
    if (next.status === 'scheduled') {
      next.status = next.approval ? 'approved' : 'draft';
    }
    return touch(next, actor, now);
  }
  if (!remote) {
    throw new PromotionError(409, 'typefully_draft_missing', 'Typefully draft is missing; choose unlink instead');
  }
  if (resolution === 'take-typefully') {
    const typefully: PromoTypefully = strip({
      ...(unit.typefully || {}),
      syncedAt: now,
      copyHashes: remote.copyHashes,
      syncState: 'in_sync' as const,
      remoteStatus: remote.remoteStatus,
      remoteUpdatedAt: remote.remoteUpdatedAt,
      url: remote.url || unit.typefully?.url,
      publishedUrls: remote.publishedUrls || unit.typefully?.publishedUrls,
      scheduledAt: remote.scheduledAt || undefined,
      publishedAt: remote.publishedAt || unit.typefully?.publishedAt,
      conflictDetail: undefined,
      conflictPlatforms: undefined,
      conflictSchedule: undefined,
    });
    let next: PromoUnit = typefullyCopy({ ...unit, typefully }, { platforms: remote.platforms, body: remote.body }, now);
    if (remote.remoteStatus === 'published') {
      next.status = 'published';
      if (!next.externalUrl && typefully.url) next.externalUrl = typefully.url;
    } else if (remote.remoteStatus === 'scheduled' && remote.scheduledAt) {
      if (remote.plannedDate) next.plannedDate = remote.plannedDate;
      if (remote.plannedTime) next.plannedTime = remote.plannedTime;
      if (next.status !== 'rejected') next.status = 'scheduled';
    } else if (remote.remoteStatus === 'draft' && next.status === 'scheduled') {
      next.status = next.approval ? 'approved' : 'draft';
    }
    return touch(next, actor, now);
  }
  // keep-dataops
  const typefully: PromoTypefully = strip({
    ...(unit.typefully || {}),
    syncedAt: now,
    copyHashes: remote.copyHashes,
    syncState: 'in_sync' as const,
    remoteStatus: remote.remoteStatus,
    remoteUpdatedAt: remote.remoteUpdatedAt,
    url: remote.url || unit.typefully?.url,
    scheduledAt: remote.scheduledAt === null ? undefined : (remote.scheduledAt ?? unit.typefully?.scheduledAt),
    conflictDetail: undefined,
    conflictPlatforms: undefined,
    conflictSchedule: undefined,
  });
  return touch({ ...unit, typefully }, actor, now);
}

/** A linked unit brought up to date with what changed in its draft (the sync's inbound half). */
export function refreshFromTypefully(
  unit: PromoUnit,
  copy: Pick<PromoUnit, 'platforms' | 'body'> & { copyHashes: Record<string, string> },
  actor: Actor,
  now: string,
): PromoUnit {
  const typefully = { ...unit.typefully!, copyHashes: copy.copyHashes, syncedAt: now };
  return touch(typefullyCopy({ ...unit, typefully }, copy, now), actor, now);
}

/**
 * The unit with the platforms and copy its Typefully draft holds: a
 * `typefully` version when the copy changed. Status and approval stay: the
 * copy is what Typefully will post.
 */
export function typefullyCopy(unit: PromoUnit, copy: Pick<PromoUnit, 'platforms' | 'body'>, at: string): PromoUnit {
  const next = withVersion(unit, { ...unit, platforms: copy.platforms, body: copy.body }, { kind: 'typefully', at, by: 'typefully' });
  if (next.slopScore) next.slopScore = strip({ ...next.slopScore, stale: next.slopScore.textHash !== copyTextHash(next) });
  return next;
}

// ── Short videos ───────────────────────────────────────────────

function requireShort(unit: PromoUnit): void {
  if (!isShortsChannel(unit.channel)) {
    throw new PromotionError(409, 'not_video_channel', `Only ${SHORTS_CHANNELS.join(' or ')} units carry a video; this one is ${unit.channel}`);
  }
}

export interface MediaUploadInput {
  kind: 'video' | 'poster';
  name: string;
  contentType: string;
  size: number;
}

function fileName(value: unknown): string {
  const name = text(value, 'name', 255);
  if (!name || /[\x00-\x1f\x7f/\\]/.test(name) || name === '.' || name === '..') {
    throw bad('name must be a plain file name', 'invalid_filename');
  }
  return name;
}

function byteSize(value: unknown, max: number, what: string): number {
  const size = Number(value);
  if (!Number.isSafeInteger(size) || size < 1) throw bad('size must be the file size in bytes', 'invalid_size');
  if (size > max) {
    throw new PromotionError(413, 'file_too_large', `The ${what} is ${(size / 1024 ** 2).toFixed(0)} MB; the limit is ${(max / 1024 ** 2).toFixed(0)} MB`);
  }
  return size;
}

/** What may be uploaded to a short: an mp4/mov/webm video up to ~1 GB, or a poster image. */
export function mediaUploadInput(unit: PromoUnit, body: Dict): MediaUploadInput {
  requireShort(unit);
  const kind = body.kind === undefined ? 'video' : body.kind;
  if (kind !== 'video' && kind !== 'poster') throw bad('kind must be video or poster');
  const contentType = String(body.contentType || '').toLowerCase().split(';')[0].trim();
  const allowed: readonly string[] = kind === 'video' ? VIDEO_CONTENT_TYPES : POSTER_CONTENT_TYPES;
  if (!allowed.includes(contentType)) {
    throw bad(`contentType must be one of: ${allowed.join(', ')}`, kind === 'video' ? 'unsupported_video' : 'unsupported_image');
  }
  return {
    kind,
    name: fileName(body.name),
    contentType,
    size: byteSize(body.size, kind === 'video' ? MAX_VIDEO_BYTES : MAX_POSTER_BYTES, kind),
  };
}

/** Whether `key` names an object uploaded for unit `unitId`. */
export function isMediaKeyFor(unitId: string, key: unknown): key is string {
  return typeof key === 'string' && key.length <= 1024 &&
    key.startsWith(`${MEDIA_PREFIX}${encodeURIComponent(unitId)}/`) &&
    key.split('/').every((part) => part && part !== '.' && part !== '..');
}

function optionalNumber(value: unknown, field: string, max: number, integer: boolean): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0 || number > max || (integer && !Number.isInteger(number))) {
    throw bad(`${field} must be a positive ${integer ? 'whole number' : 'number'} up to ${max}`);
  }
  return integer ? number : Math.round(number * 100) / 100;
}

/**
 * Attach an uploaded video (and its poster frame). `stored` is what the
 * bucket holds under the key, read back by the caller, so the unit never
 * points at an upload that did not happen. A new video withdraws an
 * approval: Alexey approved the video he saw.
 */
export function attachMedia(
  unit: PromoUnit,
  body: Dict,
  stored: { size: number; contentType?: string },
  actor: Actor,
  now: string,
): PromoUnit {
  requireShort(unit);
  if (!isMediaKeyFor(unit.id, body.key)) throw bad('key must be an upload key issued for this unit', 'invalid_media_key');
  const input = mediaUploadInput(unit, { ...body, kind: 'video', size: stored.size });
  if (body.size !== undefined && Number(body.size) !== stored.size) {
    throw new PromotionError(409, 'upload_incomplete', `The upload holds ${stored.size} bytes, not ${body.size}; upload the file again`);
  }
  if (body.posterKey !== undefined && body.posterKey !== null && !isMediaKeyFor(unit.id, body.posterKey)) {
    throw bad('posterKey must be an upload key issued for this unit', 'invalid_media_key');
  }
  const media: PromoMedia = strip({
    key: body.key,
    name: input.name,
    contentType: input.contentType,
    size: stored.size,
    durationSec: optionalNumber(body.durationSec, 'durationSec', 24 * 3600, false),
    width: optionalNumber(body.width, 'width', 16384, true),
    height: optionalNumber(body.height, 'height', 16384, true),
    posterKey: typeof body.posterKey === 'string' ? body.posterKey : undefined,
    uploadedAt: now,
    uploadedBy: actor.id || 'system',
  });
  const next: PromoUnit = { ...unit, media };
  if (unit.media?.key !== media.key && (unit.status === 'approved' || unit.status === 'scheduled')) {
    next.status = 'draft';
    delete next.approval;
  }
  return touch(next, actor, now);
}

function publishedUrl(value: unknown): string | undefined {
  const url = text(value, 'url', 2000);
  if (url && !/^https?:\/\/\S+$/i.test(url)) throw bad('url must be an http(s) link to the published post', 'invalid_url');
  return url;
}

/**
 * Record (or clear, with an empty url) where one platform of a short went
 * out. The unit is published once every platform has its link; publishing
 * is a fact, recorded even without approval and flagged like a sync.
 */
export function markShortPublished(unit: PromoUnit, body: Dict, actor: Actor, now: string): PromoUnit {
  requireShort(unit);
  const platform = body.platform as ShortPlatform;
  if (!SHORT_PLATFORMS.includes(platform)) throw bad(`platform must be one of: ${SHORT_PLATFORMS.join(', ')}`, 'invalid_platform');
  if (unit.status === 'rejected') throw new PromotionError(409, 'unit_rejected', 'A rejected short cannot be marked published');
  const url = publishedUrl(body.url);
  const urls = strip({ ...(unit.publishedUrls || {}), [platform]: url });
  const next: PromoUnit = { ...unit, publishedUrls: Object.keys(urls).length ? urls : undefined };
  const all = SHORT_PLATFORMS.every((name) => urls[name]);
  if (all && unit.status !== 'published') {
    if (!isApproved(unit)) next.publishedWithoutApproval = true;
    next.status = 'published';
  } else if (!all && unit.status === 'published') {
    next.status = unit.approval ? 'approved' : 'draft';
    delete next.publishedWithoutApproval;
  }
  return touch(next, actor, now);
}

/** An imported unit keeps the status the inventory gives it, honestly marked. */
export function importedUnit(id: string, input: UnitDraftInput, raw: Dict, actor: Actor, now: string): PromoUnit {
  const unit = newUnit(id, input, actor, now);
  const status = raw.status === undefined ? unit.status : raw.status;
  const importable: readonly UnitStatus[] = UNIT_STATUSES.filter((value) => value !== 'changes-requested');
  if (!importable.includes(status as UnitStatus)) throw bad(`status must be one of: ${importable.join(', ')}`);
  if (status === 'draft') {
    delete unit.approval;
  } else if (status === 'rejected') {
    delete unit.approval;
    unit.rejection = { by: actor.id || 'import', at: now, note: 'Imported as rejected' };
  } else if (!unit.approval) {
    unit.approval = { mode: 'imported', by: actor.id || 'import', at: now };
  }
  unit.status = status as UnitStatus;
  const typefully = raw.typefully;
  if (typefully !== undefined && (!typefully || typeof typefully !== 'object' || Array.isArray(typefully))) {
    throw bad('typefully must be an object');
  }
  const ids = typefully as Dict | undefined;
  if (raw.scheduledAt !== undefined && ids?.scheduledAt !== undefined && raw.scheduledAt !== ids.scheduledAt) {
    throw bad('scheduledAt and typefully.scheduledAt must agree');
  }
  if (typefully === undefined && raw.scheduledAt === undefined) return unit;
  return syncUnit({ ...unit, version: 0 }, {
    typefully: { ...ids, ...(raw.scheduledAt !== undefined ? { scheduledAt: raw.scheduledAt } : {}) },
  }, actor, now);
}

export function occasionInput(key: string, body: Dict, current: PromoOccasion | null, actor: Actor, now: string): PromoOccasion {
  const subject = occasionSubject(key);
  const promotion = body.promotion === undefined ? current?.promotion : body.promotion;
  if (promotion !== undefined && promotion !== 'required' && promotion !== 'not-needed') throw bad('promotion must be required or not-needed');
  const reason = body.notNeededReason !== undefined ? text(body.notNeededReason, 'notNeededReason', 500) : current?.notNeededReason;
  if (promotion === 'not-needed' && !reason) throw bad('notNeededReason is required when promotion is not-needed');
  const next: PromoOccasion = {
    ...(current || { key, version: 0, createdAt: now }),
    key,
    promotion,
    notNeededReason: promotion === 'not-needed' ? reason : undefined,
    updatedAt: now,
    updatedBy: actor.id || 'system',
  } as PromoOccasion;
  for (const field of ['notes', 'playbookId'] as const) {
    if (body[field] !== undefined) next[field] = text(body[field], field, 5000);
  }
  if (body.links !== undefined) {
    if (!Array.isArray(body.links)) throw bad('links must be a list of {label, url}');
    next.links = body.links.map((link: Dict, index: number) => {
      const url = text(link?.url, `links[${index}].url`, 2000);
      if (!url) throw bad(`links[${index}].url is required`);
      return { label: text(link?.label, `links[${index}].label`, 200) || url, url };
    });
  }
  if (subject.type === 'standalone') {
    if (body.title !== undefined) next.title = text(body.title, 'title', 300);
    if (body.date !== undefined) next.date = requireDate(body.date, 'date');
    if (body.kind !== undefined) {
      if (!OCCASION_KINDS.includes(body.kind as (typeof OCCASION_KINDS)[number])) {
        throw bad(`kind must be one of: ${OCCASION_KINDS.join(', ')}`);
      }
      next.kind = body.kind as string;
    }
    if (body.cardId !== undefined) next.cardId = text(body.cardId, 'cardId', 200);
    if (!next.title) throw bad('A standalone occasion needs a title');
    if (!next.date) throw bad('A standalone occasion needs a date');
    next.kind = next.kind || 'launch';
  } else if (['title', 'date', 'kind', 'cardId'].some((field) => body[field] !== undefined)) {
    throw bad(`The title and date of ${key} come from the ${subject.type === 'card' ? 'Card' : 'podcast episode'}; change them there`);
  }
  next.version = (current?.version || 0) + 1;
  return strip(next);
}

export function playbookInput(id: string, body: Dict, current: PromoPlaybook | null, now: string): PromoPlaybook {
  if (!SLUG.test(id)) throw bad('Playbook id must be a lowercase slug');
  const name = text(body.name, 'name', 200) || current?.name;
  if (!name) throw bad('name is required');
  const rawSteps = body.steps === undefined ? current?.steps : body.steps;
  if (!Array.isArray(rawSteps) || rawSteps.length === 0) throw bad('steps must be a non-empty list');
  const keys = new Set<string>();
  const steps = rawSteps.map((raw: Dict, index: number) => {
    const key = text(raw?.key, `steps[${index}].key`, 64);
    if (!key || !SLUG.test(key)) throw bad(`steps[${index}].key must be a lowercase slug`);
    if (keys.has(key)) throw bad(`steps[${index}].key ${key} is used twice`);
    keys.add(key);
    const offsetDays = Number(raw?.offsetDays);
    if (!Number.isInteger(offsetDays) || Math.abs(offsetDays) > 365) throw bad(`steps[${index}].offsetDays must be a whole number of days`);
    const title = text(raw?.title, `steps[${index}].title`, 300);
    if (!title) throw bad(`steps[${index}].title is required`);
    const copyRef = text(raw?.copyRef, `steps[${index}].copyRef`, 500);
    return strip({ key, offsetDays, channel: channelOf(raw?.channel), title, copyRef });
  });
  return strip({
    id,
    name,
    description: body.description !== undefined ? text(body.description, 'description', 2000) : current?.description,
    sourceRef: body.sourceRef !== undefined ? text(body.sourceRef, 'sourceRef', 500) : current?.sourceRef,
    steps,
    version: (current?.version || 0) + 1,
    createdAt: current?.createdAt || now,
    updatedAt: now,
  }) as PromoPlaybook;
}

/** The unit a playbook step creates on an occasion dated `date`. */
export function playbookStepInput(playbook: PromoPlaybook, step: PlaybookStep, occasionKey: string, date: string): UnitDraftInput {
  return {
    occasionKey,
    channel: step.channel,
    platforms: platformsOf(undefined, step.channel),
    title: step.title,
    plannedDate: addDays(date, step.offsetDays),
    origin: step.copyRef ? { type: 'copy-bank', ref: step.copyRef } : { type: 'template', ref: playbookRef(playbook.id, step.key) },
  };
}

export const playbookRef = (playbookId: string, stepKey: string) => `playbook:${playbookId}#${stepKey}`;

/** The copy of `unit` on another occasion, keeping its offset from the occasion date. */
export function copyInput(unit: PromoUnit, toKey: string, fromDate: string | null, toDate: string | null): UnitDraftInput {
  const plannedDate = fromDate && toDate ? addDays(toDate, dayDiff(fromDate, unit.plannedDate)) : unit.plannedDate;
  return strip({
    occasionKey: toKey,
    channel: unit.channel,
    platforms: unit.platforms,
    title: unit.title,
    body: unit.body,
    plannedDate,
    plannedTime: unit.plannedTime,
    origin: unit.origin,
    format: unit.format,
  }) as UnitDraftInput;
}

export interface CoverageGap {
  code: 'no-posts' | 'late-start' | 'awaiting-approval' | 'withdrawn-but-scheduled' | 'target-missing';
  severity: 'danger' | 'warning';
  message: string;
  unitIds?: string[];
}

/**
 * Coverage of one occasion, computed on read so it never goes stale. Only
 * occasions from today on raise gaps; history is shown without alerts.
 */
export function coverageGaps(
  occasion: { date: string | null; promotion: 'required' | 'not-needed'; leadDays?: number },
  units: PromoUnit[],
  today: string,
): CoverageGap[] {
  const gaps: CoverageGap[] = [];
  const live = units.filter((unit) => unit.status !== 'rejected');
  const zombies = units.filter(
    (unit) => (unit.status === 'rejected' || unit.status === 'changes-requested') && unit.typefully?.scheduledAt && !unit.typefully.publishedAt,
  );
  if (zombies.length) {
    gaps.push({
      code: 'withdrawn-but-scheduled',
      severity: 'danger',
      message: `${zombies.length} rejected or changes-requested unit${zombies.length === 1 ? ' is' : 's are'} still scheduled in Typefully`,
      unitIds: zombies.map((unit) => unit.id),
    });
  }
  if (!occasion.date || occasion.date < today || occasion.promotion === 'not-needed') return gaps;
  const daysToGo = dayDiff(today, occasion.date);
  if (live.length === 0) {
    gaps.push({
      code: 'no-posts',
      severity: 'danger',
      message: `No posts, ${daysToGo === 0 ? 'the occasion is today' : `${daysToGo} day${daysToGo === 1 ? '' : 's'} to go`}`,
    });
    return gaps;
  }
  const firstDate = live.map((unit) => unit.plannedDate).sort()[0];
  const lead = dayDiff(firstDate, occasion.date);
  const leadDays = occasion.leadDays ?? PLAN_LEAD_DAYS;
  if (lead < leadDays) {
    gaps.push({
      code: 'late-start',
      severity: lead < LATE_DANGER_DAYS ? 'danger' : 'warning',
      message: lead < 0
        ? `Promotion starts after the occasion; plan needs ${leadDays}+ days of lead time`
        : `Promotion starts ${lead === 0 ? 'on the day' : `${lead} day${lead === 1 ? '' : 's'} before`}; plan needs ${leadDays}+ days`,
    });
  }
  // Intake ba3ffe5a AC7: blocked drafts stay out of Alexey's queue and out
  // of the awaiting-approval gap; they surface in the coverage view instead.
  const waiting = live.filter((unit) => unit.status === 'draft' && !unit.blockedBy && dayDiff(today, unit.plannedDate) <= APPROVAL_WARNING_DAYS);
  if (waiting.length) {
    gaps.push({
      code: 'awaiting-approval',
      severity: 'warning',
      message: `${waiting.length} draft${waiting.length === 1 ? '' : 's'} due within ${APPROVAL_WARNING_DAYS} days still await Alexey`,
      unitIds: waiting.map((unit) => unit.id),
    });
  }
  const untargeted = live.filter((unit) => TARGET_CHANNELS.has(unit.channel) && !unit.target && unit.status !== 'published' && unit.plannedDate >= today);
  if (untargeted.length) {
    gaps.push({
      code: 'target-missing',
      severity: 'warning',
      message: `${untargeted.length} Slack, email, newsletter or Telegram post${untargeted.length === 1 ? ' does' : 's do'} not say where it goes`,
      unitIds: untargeted.map((unit) => unit.id),
    });
  }
  return gaps;
}

/** Occasion kinds promoted with the course playbook; newsletters have none; the rest get the general one. */
const COURSE_PLAYBOOK_KINDS = new Set(['webinar', 'course', 'course-deadline', 'course-module-start', 'maven-cohort', 'maven-ll']);
export const COURSE_PLAYBOOK_ID = 'course-event';
export const GENERAL_PLAYBOOK_ID = 'general-event';
/** A unit within this many days of a step's date covers the step. */
export const STEP_MATCH_DAYS = 3;

/** The playbook an occasion follows: its explicit `playbookId`, else the default for its kind. */
export function playbookIdFor(kind: string, explicit?: string): string | null {
  if (explicit) return explicit;
  if (kind.startsWith('newsletter')) return null;
  return COURSE_PLAYBOOK_KINDS.has(templateTypeFamily(kind)) ? COURSE_PLAYBOOK_ID : GENERAL_PLAYBOOK_ID;
}

/** X, LinkedIn and the combined set of one account count as the same channel. */
export const channelFamily = (channel: string) => channel.replace(/-(x|linkedin)$/, '-social');

const STAGE_LABELS: Record<string, string> = {
  announcement: 'Announcement',
  education: 'Education post',
  reminder: 'Reminder',
  recap: 'Recap',
};

export interface CoverageStep {
  key: string;
  stage: string;
  channel: PromoChannel;
  date: string;
  unitId: string | null;
  state: 'planned' | 'open' | 'missed';
}

export interface PlaybookCoverage {
  expected: number;
  planned: number;
  missed: number;
  steps: CoverageStep[];
  next: { key: string; stage: string; channel: PromoChannel; date: string } | null;
  dueInDays: number | null;
}

/**
 * Which playbook steps an occasion's posts cover. A step is planned when a
 * non-rejected unit on the same channel family falls within
 * STEP_MATCH_DAYS of the step date; each unit covers one step, the closest.
 */
export function playbookCoverage(playbook: PromoPlaybook, date: string, units: PromoUnit[], today: string): PlaybookCoverage {
  const used = new Set<string>();
  const live = units.filter((unit) => unit.status !== 'rejected');
  const dated = playbook.steps
    .map((step) => ({ step, date: addDays(date, step.offsetDays) }))
    .sort((a, b) => a.date.localeCompare(b.date));
  const byKey = new Map<string, CoverageStep>();
  for (const { step, date: stepDate } of dated) {
    const family = channelFamily(step.channel);
    const match = live
      .filter((unit) => !used.has(unit.id) && channelFamily(unit.channel) === family &&
        Math.abs(dayDiff(stepDate, unit.plannedDate)) <= STEP_MATCH_DAYS)
      .sort((a, b) => Math.abs(dayDiff(stepDate, a.plannedDate)) - Math.abs(dayDiff(stepDate, b.plannedDate)) ||
        a.plannedDate.localeCompare(b.plannedDate) || a.id.localeCompare(b.id))[0];
    if (match) used.add(match.id);
    byKey.set(step.key, {
      key: step.key,
      stage: STAGE_LABELS[step.key.split('-')[0]] || step.title,
      channel: step.channel,
      date: stepDate,
      unitId: match?.id || null,
      state: match ? 'planned' : stepDate < today ? 'missed' : 'open',
    });
  }
  const steps = playbook.steps.map((step) => byKey.get(step.key)!)
    .sort((a, b) => a.date.localeCompare(b.date));
  const open = steps.find((step) => step.state === 'open');
  return {
    expected: steps.length,
    planned: steps.filter((step) => step.state === 'planned').length,
    missed: steps.filter((step) => step.state === 'missed').length,
    steps,
    next: open ? { key: open.key, stage: open.stage, channel: open.channel, date: open.date } : null,
    dueInDays: open ? dayDiff(today, open.date) : null,
  };
}

/** Drop undefined fields so a record can be written as a DynamoDB item. */
export function strip<T>(value: T): T {
  return Object.fromEntries(Object.entries(value as Dict).filter(([, field]) => field !== undefined)) as T;
}

/**
 * Email outbox: one durable, approved and paced queue for outbound mail.
 *
 * An item binds the exact email an approval covers: recipients and envelope,
 * sender identity, subject, text, html, thread and attachment revisions. Any
 * edit is a new revision that must be approved again. Nothing here reads or
 * writes storage; the pacing maths is pure so the queue view and the drain
 * agree on which Berlin day an item goes out.
 *
 * Each sender has its own budget per Europe/Berlin calendar day.
 */
import { OPERATIONS_SENDER, OUTBOX_SENDERS } from '../identity/operatingIdentities';
import { addDays, civilToUtc, todayIn } from '../relativeDates';
import { digest } from '../sponsorFinance/core';

export const EMAIL_QUEUE_TIMEZONE = 'Europe/Berlin';
export const DEFAULT_DAILY_OUTREACH_LIMIT = 10;
export const MIN_DAILY_OUTREACH_LIMIT = 1;
export const MAX_DAILY_OUTREACH_LIMIT = 100;
/** Hour of the Berlin day from which the outbox hands mail to the sender; nothing goes out at night. */
export const OUTBOX_SEND_HOUR_BERLIN = 9;
/** A claimed item returns to the queue by itself when the worker that claimed it dies. */
export const SEND_LEASE_MS = 2 * 60_000;
/** Minutes to wait before a definitely-not-sent attempt is tried again. */
export const RETRY_BACKOFF_MINUTES = [5, 30, 120, 720] as const;
export const MAX_SEND_ATTEMPTS = RETRY_BACKOFF_MINUTES.length + 1;
/** Days of cap usage the queue view always shows. */
export const FORECAST_DAYS = 7;
export const MAX_REVISIONS_PER_ITEM = 50;

export const EMAIL_QUEUE_STATUSES = [
  'pending-approval',
  'changes-requested',
  'scheduled',
  'sending',
  'sent',
  'replied',
  'failed',
  'unknown',
  'blocked',
  'bounced',
  'rejected',
  'held',
] as const;
export type EmailQueueStatus = (typeof EMAIL_QUEUE_STATUSES)[number];

export type EmailQueueStatusGroup = 'review' | 'scheduled' | 'sent' | 'problem' | 'all';

/** The filter groups the queue view offers; `all` is every status. */
export const STATUS_GROUPS: Readonly<Record<EmailQueueStatus, Exclude<EmailQueueStatusGroup, 'all'>>> = {
  'pending-approval': 'review',
  'changes-requested': 'review',
  scheduled: 'scheduled',
  sending: 'scheduled',
  held: 'scheduled',
  sent: 'sent',
  replied: 'sent',
  failed: 'problem',
  unknown: 'problem',
  blocked: 'problem',
  bounced: 'problem',
  rejected: 'problem',
};

/** Statuses that still owe an email: the sendable backlog. */
export const SENDABLE_STATUSES: ReadonlySet<EmailQueueStatus> = new Set<EmailQueueStatus>(['scheduled', 'sending', 'held']);
/** Statuses where a person or the sender must step in before anything more can go out. */
export const ATTENTION_STATUSES: ReadonlySet<EmailQueueStatus> = new Set<EmailQueueStatus>(['failed', 'unknown', 'blocked', 'bounced']);

export type EmailBasis = 'governed' | 'custom';
/** `outreach` is sales and marketing mail and counts against the daily cap; `transactional` is ordinary mail. */
export type EmailKind = 'outreach' | 'transactional';

export interface EmailRecipient { email: string; name?: string }
/**
 * One private stored file (a Task file or a library document) sent as an
 * attachment. The bytes never enter the item: the approval binds this
 * reference, and the send reads the file and checks it against `sha256`.
 */
export interface EmailAttachment {
  fileId: string;
  /** The attachment filename the recipient sees. */
  name: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}
/** What a request names: the stored file, and optionally the name it is sent under. */
export interface EmailAttachmentRequest { fileId: string; name?: string }

/** Everything an approval binds. Changing any field is a new revision. */
export interface EmailContent {
  from: string;
  recipients: EmailRecipient[];
  cc: string[];
  bcc: string[];
  replyTo?: string;
  subject: string;
  text: string;
  html: string;
  threadId?: string;
  attachments: EmailAttachment[];
}

/** The governed template an item was server-rendered from, at one exact version. */
export interface EmailTemplateBinding {
  id: string;
  revision: string;
  sectionHeading?: string;
  subjectVariant?: string;
  /** The explicit placeholder values it was rendered with, so a later re-render reproduces the email. */
  values: Record<string, string>;
  /** Digest of the template markdown, so a template edit is a different binding. */
  digest: string;
}

export interface EmailQueueApproval {
  /** `governed`: the active template approved itself. `alexey`: a person approved the presented revision. */
  basis: 'governed' | 'alexey';
  reviewedBy: string;
  reviewedAt: string;
  revision: number;
}

export interface EmailQueueReceipt {
  provider: 'gmail';
  messageId: string;
  threadId?: string;
  subject: string;
  to: string[];
  cc: string[];
  sentAt: string;
}

export interface EmailQueueHistoryEntry {
  at: string;
  action: string;
  by: string;
  revision?: number;
  note?: string;
}

export interface EmailQueueItem {
  id: string;
  /** Content revision: what an approval binds. Every edit starts a new one. */
  revision: number;
  /** Optimistic-concurrency token for every mutation of the item. */
  version: number;
  status: EmailQueueStatus;
  basis: EmailBasis;
  kind: EmailKind;
  channel: 'email';
  content: EmailContent;
  contentHash: string;
  template?: EmailTemplateBinding;
  idempotencyKey: string;
  source: string;
  /** Set on an imported draft; an import is reviewed even when it matches a governed template. */
  importSource?: string;
  tags: string[];
  links: { label: string; href: string }[];
  campaignId?: string;
  organizationId?: string;
  contactId?: string;
  dealId?: string;
  taskId?: string;
  /** CRM classification recorded with the confirmed send, e.g. `sponsorship-outreach`. */
  classification?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  approval?: EmailQueueApproval;
  rejection?: { by: string; at: string; note?: string };
  changeRequest?: { by: string; at: string; note: string };
  hold?: { by: string; at: string; reason?: string };
  /** Queue position is the approval order. */
  approvedAt?: string;
  /** Creator's lower bound, as a UTC ISO instant. */
  sendAfter?: string;
  /** Berlin calendar day whose cap slot this item already consumed. */
  slotDate?: string;
  attempt?: { number: number; claimedAt: string; leaseExpiresAt: string; worker: string; messageId: string };
  attempts: number;
  nextAttemptAt?: string;
  receipt?: EmailQueueReceipt;
  failure?: { at: string; reason: string; message?: string; fatal?: boolean };
  reply?: { at: string; snippet?: string };
  /** Set once the confirmed send has been recorded in the CRM exactly once. */
  crmSyncedAt?: string;
  crmFollowUp?: unknown;
  crmSyncError?: { at: string; error: string };
  history: EmailQueueHistoryEntry[];
}

/** One immutable content revision; kept so a review can show what was approved and when. */
export interface EmailQueueRevision {
  revision: number;
  contentHash: string;
  basis: EmailBasis;
  createdBy: string;
  createdAt: string;
  /** review tokens, by the actor they were presented to: `{ [actorId]: token }`. */
  presentedTo: Record<string, string>;
  approval?: EmailQueueApproval;
}

export interface EmailQueueDay {
  date: string;
  limit: number;
  /** Cap slots already claimed by this sender on this day. */
  used: number;
  remaining: number;
}

export interface PacingView {
  today: string;
  dailyLimit: number;
  timezone: string;
  sendHourBerlin: number;
  /** Berlin day the earliest waiting item goes out; null when nothing is waiting. */
  firstSendDate: string | null;
  /** The Berlin days the rest of the backlog spills into, after the first. */
  subsequentSendDates: string[];
  days: EmailQueueDay[];
  bySender: Record<string, { dailyLimit: number; days: EmailQueueDay[] }>;
}

export interface PlannedSend {
  sendDate: string;
  /** UTC instant from which the drain may claim the item. */
  scheduledAt: string;
  position: number;
  /** Berlin days the item has been pushed past the first day it could have gone out. */
  rollovers: number;
}

export interface SenderCap {
  dailyLimit: number;
  usage: Record<string, number>;
}

interface PacingOptions {
  now: Date;
  caps: Record<string, SenderCap>;
  sendHour?: number;
}

export function usesSendCap(item: EmailQueueItem): boolean {
  return item.kind === 'outreach' || OUTBOX_SENDERS.get(item.content.from)?.defaultDailyLimit !== undefined;
}

export const ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const OPAQUE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TAG_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PLACEHOLDER_PATTERN = /<[A-Z][A-Z0-9_]*>|\{\{[A-Z][A-Z0-9_]*\}\}|\bMM-DD-YYYY\b/;
/** Markup no email body may carry, whatever its basis. */
const UNSAFE_HTML_PATTERN = /<script\b|\bon[a-z]+\s*=|javascript:|<iframe\b|<object\b|<embed\b|data:text\/html/i;

export const EMAIL_CONTENT_LIMITS = {
  recipients: 20,
  copies: 10,
  subject: 300,
  text: 100_000,
  html: 300_000,
  tags: 20,
  links: 20,
  attachments: 10,
} as const;
/** All attachments of one email together. Each is at most the 4 MiB upload limit; Gmail takes a 25 MB message. */
export const MAX_ATTACHMENTS_BYTES = 20 * 1024 * 1024;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
/** A filename that is sent as is: no path, no control characters. */
const ATTACHMENT_NAME_PATTERN = /^[^\x00-\x1f\x7f/\\]+$/;

/** A normal form address, or null when it is not one. */
export function normalizeAddress(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const address = value.trim().toLowerCase();
  return ADDRESS_PATTERN.test(address) ? address : null;
}

export function berlinDay(now: Date = new Date()): string {
  return todayIn(EMAIL_QUEUE_TIMEZONE, now);
}

export function berlinDayOfInstant(instant: string): string {
  return berlinDay(new Date(instant));
}

/** The instant the Berlin calendar day `day` opens for sending. DST days are 23 or 25 hours long; this is still 09:00 there. */
export function sendMoment(day: string, hour: number = OUTBOX_SEND_HOUR_BERLIN): string {
  return civilToUtc(day, `${String(hour).padStart(2, '0')}:00:00`, EMAIL_QUEUE_TIMEZONE);
}

/** Whole Berlin calendar days from `from` to `to` (positive when `to` is later). */
function maxDay(a: string, b: string): string {
  return a > b ? a : b;
}

export function dayDistance(from: string, to: string): number {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);
}

/** The content an approval binds, as one hash. */
export function emailContentHash(content: EmailContent): string {
  return digest(content);
}

export interface QueueEntry {
  id: string;
  from: string;
  approvedAt: string;
  sendAfter?: string;
  paced: boolean;
  slotDate?: string;
}

/**
 * Berlin send days for approved items, in approval order. Each item takes the
 * first day that still has a cap slot and is not before its own lower bound.
 * Cap usage is what earlier claims already took, so concurrent viewers and the
 * drain all compute the same plan from the same stored counters.
 */
export function planSchedule(
  queue: QueueEntry[],
  pacing: PacingOptions,
): Map<string, PlannedSend> {
  const today = berlinDay(pacing.now);
  const hour = pacing.sendHour ?? OUTBOX_SEND_HOUR_BERLIN;
  const taken = new Map(Object.entries(pacing.caps).map(([sender, cap]) => [sender, { ...cap.usage }]));
  const plan = new Map<string, PlannedSend>();
  const ordered = [...queue].sort((a, b) => a.approvedAt.localeCompare(b.approvedAt) || a.id.localeCompare(b.id));
  for (const [index, entry] of ordered.entries()) {
    // The first day this item could go out: today, or the day its lower bound opens.
    const notBefore = entry.sendAfter ? new Date(entry.sendAfter) : pacing.now;
    const base = entry.sendAfter ? maxDay(berlinDay(notBefore), today) : today;
    let day = base;
    const senderUsage = taken.get(entry.from);
    if (entry.paced && senderUsage && entry.slotDate !== day) {
      const limit = pacing.caps[entry.from].dailyLimit;
      while ((senderUsage[day] || 0) >= limit && entry.slotDate !== day) day = addDays(day, 1);
      if (entry.slotDate !== day) senderUsage[day] = (senderUsage[day] || 0) + 1;
    }
    const opens = new Date(sendMoment(day, hour));
    plan.set(entry.id, {
      sendDate: day,
      scheduledAt: new Date(Math.max(opens.getTime(), notBefore.getTime())).toISOString(),
      position: index + 1,
      rollovers: dayDistance(base, day),
    });
  }
  return plan;
}

/** The queue's Berlin delivery dates and the cap table, from a plan and the stored counters. */
export function pacingView(
  plan: Map<string, PlannedSend>,
  pacing: PacingOptions,
): PacingView {
  const today = berlinDay(pacing.now);
  const sends = [...plan.values()].sort((a, b) => a.sendDate.localeCompare(b.sendDate));
  const firstSendDate = sends[0]?.sendDate ?? null;
  const subsequent = [...new Set(sends.map((send) => send.sendDate).filter((day) => day !== firstSendDate))];
  const horizon = Math.max(FORECAST_DAYS, firstSendDate ? dayDistance(today, subsequent[subsequent.length - 1] ?? firstSendDate) + 1 : FORECAST_DAYS);
  const bySender = Object.fromEntries(Object.entries(pacing.caps).map(([sender, { dailyLimit, usage }]) => [
    sender,
    {
      dailyLimit,
      days: Array.from({ length: horizon }, (_, offset) => {
        const date = addDays(today, offset);
        const used = usage[date] || 0;
        return { date, limit: dailyLimit, used, remaining: Math.max(0, dailyLimit - used) };
      }),
    },
  ]));
  return {
    today,
    ...bySender[OPERATIONS_SENDER],
    timezone: EMAIL_QUEUE_TIMEZONE,
    sendHourBerlin: OUTBOX_SEND_HOUR_BERLIN,
    firstSendDate,
    subsequentSendDates: subsequent,
    bySender,
  };
}

export interface EmailContentInput {
  from?: unknown;
  recipients?: unknown;
  cc?: unknown;
  bcc?: unknown;
  replyTo?: unknown;
  subject?: unknown;
  text?: unknown;
  html?: unknown;
  threadId?: unknown;
  attachments?: unknown;
}

export interface ValidatedEnvelope {
  from: string;
  recipients: EmailRecipient[];
  cc: string[];
  bcc: string[];
  replyTo?: string;
  threadId?: string;
  attachments: EmailAttachment[];
  subject: string;
  text: string;
  /** The exact HTML, or null to derive it from the text. */
  html: string | null;
}

function addressList(value: unknown, field: string, max: number, problem: (address: string) => string | null): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) return `${field} must be a list of email addresses`;
  if (value.length > max) return `${field} must have ${max} addresses or fewer`;
  const out: string[] = [];
  for (const raw of value) {
    const address = normalizeAddress(raw);
    if (!address) return `${field} has an invalid email address: "${String(raw)}"`;
    const failure = problem(address);
    if (failure) return failure;
    if (!out.includes(address)) out.push(address);
  }
  return out;
}

/**
 * Validate the envelope and body of one email. Returns the normal-form
 * envelope, or the reason it cannot be queued. Nothing here reads the sender
 * or the CRM: those checks run again at send time, when they can still stop
 * the email.
 */
export function validateEmailContent(input: EmailContentInput, options: { senderIdentity: string; blocked: (address: string) => boolean }): ValidatedEnvelope | string {
  const from = input.from === undefined ? options.senderIdentity : normalizeAddress(input.from);
  if (!from || !OUTBOX_SENDERS.has(from)) return 'from must be a registered email outbox sender';
  if (input.replyTo !== undefined && input.replyTo !== null && input.replyTo !== '') {
    if (!normalizeAddress(input.replyTo)) return 'replyTo must be a valid email address';
  }
  const blockedProblem = (address: string) => (options.blocked(address) ? `emails are never sent to ${address}` : null);
  if (!Array.isArray(input.recipients) || input.recipients.length === 0 || input.recipients.length > EMAIL_CONTENT_LIMITS.recipients) {
    return `recipients must list 1 to ${EMAIL_CONTENT_LIMITS.recipients} email addresses`;
  }
  const recipients: EmailRecipient[] = [];
  for (const entry of input.recipients as unknown[]) {
    const source = entry && typeof entry === 'object' ? entry as { email?: unknown; name?: unknown } : { email: entry };
    const email = normalizeAddress(source.email);
    if (!email) return `recipients has an invalid email address: "${String(source.email)}"`;
    const failure = blockedProblem(email);
    if (failure) return failure;
    if (recipients.some((recipient) => recipient.email === email)) continue;
    const name = typeof source.name === 'string' ? source.name.trim().slice(0, 200) : '';
    recipients.push(name ? { email, name } : { email });
  }
  const addresses = recipients.map((recipient) => recipient.email);
  const cc = addressList(input.cc, 'cc', EMAIL_CONTENT_LIMITS.copies, blockedProblem);
  if (typeof cc === 'string') return cc;
  const bcc = addressList(input.bcc, 'bcc', EMAIL_CONTENT_LIMITS.copies, blockedProblem);
  if (typeof bcc === 'string') return bcc;
  if (cc.some((address) => addresses.includes(address)) || bcc.some((address) => addresses.includes(address) || cc.includes(address))) {
    return 'an address may appear on only one of recipients, cc and bcc';
  }
  const subject = typeof input.subject === 'string' ? input.subject.trim() : '';
  if (!subject) return 'subject is required';
  if (subject.length > EMAIL_CONTENT_LIMITS.subject || /[\r\n\x00]/.test(subject)) return `subject must be ${EMAIL_CONTENT_LIMITS.subject} characters or fewer, on one line`;
  const text = typeof input.text === 'string' ? input.text.replace(/\r\n?/g, '\n').trim() : '';
  if (!text) return 'text is required';
  if (text.length > EMAIL_CONTENT_LIMITS.text) return `text must be ${EMAIL_CONTENT_LIMITS.text} characters or fewer`;
  let html: string | null = null;
  if (input.html !== undefined && input.html !== null && input.html !== '') {
    if (typeof input.html !== 'string') return 'html must be text';
    if (input.html.length > EMAIL_CONTENT_LIMITS.html) return `html must be ${EMAIL_CONTENT_LIMITS.html} characters or fewer`;
    if (UNSAFE_HTML_PATTERN.test(input.html)) return 'html may not carry scripts, event handlers or embedded frames';
    html = input.html;
  }
  if (PLACEHOLDER_PATTERN.test(subject) || PLACEHOLDER_PATTERN.test(text) || (html !== null && PLACEHOLDER_PATTERN.test(html))) {
    return 'the email still contains an unresolved placeholder';
  }
  let threadId: string | undefined;
  if (input.threadId !== undefined && input.threadId !== null && input.threadId !== '') {
    if (typeof input.threadId !== 'string' || !OPAQUE_ID_PATTERN.test(input.threadId)) return 'threadId must be an opaque id';
    threadId = input.threadId;
  }
  let attachments: EmailAttachment[] = [];
  if (input.attachments !== undefined && input.attachments !== null) {
    if (!Array.isArray(input.attachments) || input.attachments.length > EMAIL_CONTENT_LIMITS.attachments) {
      return `attachments must list ${EMAIL_CONTENT_LIMITS.attachments} or fewer files`;
    }
    attachments = [];
    let totalBytes = 0;
    for (const entry of input.attachments as Record<string, unknown>[]) {
      const problem = attachmentProblem(entry);
      if (problem) return problem;
      totalBytes += entry.sizeBytes as number;
      if (totalBytes > MAX_ATTACHMENTS_BYTES) return `attachments carry at most ${MAX_ATTACHMENTS_BYTES} bytes together`;
      attachments.push({
        fileId: entry.fileId as string, name: entry.name as string, contentType: entry.contentType as string,
        sizeBytes: entry.sizeBytes as number, sha256: entry.sha256 as string,
      });
    }
  }
  const replyTo = input.replyTo ? normalizeAddress(input.replyTo) : null;
  return {
    from,
    recipients,
    cc,
    bcc,
    ...(replyTo ? { replyTo } : {}),
    ...(threadId ? { threadId } : {}),
    attachments,
    subject,
    text,
    html,
  };
}

/** Why `entry` is not a resolved attachment reference; null when it is one. */
export function attachmentProblem(entry: unknown): string | null {
  if (!entry || typeof entry !== 'object') return 'every attachment needs a stored file';
  const { fileId, name, contentType, sizeBytes, sha256 } = entry as Record<string, unknown>;
  if (typeof fileId !== 'string' || !OPAQUE_ID_PATTERN.test(fileId)) return 'every attachment needs the id of a stored file';
  if (typeof name !== 'string' || !name.trim() || name.length > 200 || !ATTACHMENT_NAME_PATTERN.test(name)) {
    return 'every attachment needs a filename without path separators';
  }
  if (typeof contentType !== 'string' || !/^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/i.test(contentType)) {
    return `attachment "${name}" needs a content type`;
  }
  if (!Number.isSafeInteger(sizeBytes) || (sizeBytes as number) < 0) return `attachment "${name}" needs its byte count`;
  if (typeof sha256 !== 'string' || !SHA256_PATTERN.test(sha256)) return `attachment "${name}" needs the SHA-256 of its content`;
  return null;
}

export function validateTags(value: unknown): string[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > EMAIL_CONTENT_LIMITS.tags) return `tags must be a list of ${EMAIL_CONTENT_LIMITS.tags} or fewer`;
  const tags: string[] = [];
  for (const tag of value) {
    const normalized = typeof tag === 'string' ? tag.trim().toLowerCase() : '';
    if (!TAG_PATTERN.test(normalized)) return `tag "${String(tag)}" must match [a-z0-9][a-z0-9-]{0,39}`;
    if (!tags.includes(normalized)) tags.push(normalized);
  }
  return tags;
}

export function validateLinks(value: unknown): { label: string; href: string }[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > EMAIL_CONTENT_LIMITS.links) return `links must be a list of ${EMAIL_CONTENT_LIMITS.links} or fewer`;
  const links: { label: string; href: string }[] = [];
  for (const entry of value as { label?: unknown; href?: unknown; url?: unknown }[]) {
    const href = typeof entry?.href === 'string' ? entry.href : typeof entry?.url === 'string' ? entry.url : '';
    let parsed: URL;
    try { parsed = new URL(href); } catch { return 'every link needs a valid href'; }
    if (!['http:', 'https:'].includes(parsed.protocol) || href.length > 2000) return 'every link href must be http(s)';
    const label = typeof entry.label === 'string' ? entry.label.trim().slice(0, 120) : '';
    links.push({ label: label || href, href });
  }
  return links;
}

/** The RFC 5322 Message-ID of one send attempt; the outbox reconciles an unknown result by looking for exactly this. */
export function outboxMessageId(item: Pick<EmailQueueItem, 'id' | 'revision' | 'attempts'>): string {
  return `<outbox-${item.id}-r${item.revision}-a${item.attempts + 1}@datatalks.club>`;
}

/** Backoff before the next attempt after `failures` definitely-not-sent attempts; null when the item is out of attempts. */
export function retryDelayMinutes(failures: number): number | null {
  return RETRY_BACKOFF_MINUTES[failures - 1] ?? null;
}

/** The queue's filter for one status name or group. */
export function matchesStatusFilter(status: EmailQueueStatus, filter: string): boolean {
  if (filter === 'all') return true;
  if (STATUS_GROUPS[status] === filter) return true;
  return status === filter;
}

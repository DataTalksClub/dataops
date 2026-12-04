/**
 * Sales campaign planning model (sponsorship pipeline backend).
 *
 * Two campaign kinds with real actionable dates:
 * - `dated`: a course/event sponsorship milestone. Outreach starts
 *   `leadTimeMonths` calendar months before `milestoneDate`
 *   (default 5, editable, month-end clamped), with a dated timeline and
 *   pipeline actions derived from those two inputs.
 * - `evergreen`: a newsletter/workshop cadence with `cadenceDays` and a
 *   concrete `nextActionDate`, advanced idempotently or rescheduled by hand.
 *
 * Pure functions only; storage is ./store.ts, HTTP is ./routes.ts.
 * No external send, no seeds: this module never touches the network.
 */

export const SALES_CAMPAIGN_KINDS = ['dated', 'evergreen'] as const;
export type SalesCampaignKind = (typeof SALES_CAMPAIGN_KINDS)[number];

export const SALES_CAMPAIGN_STATUSES = ['active', 'paused', 'closed'] as const;
export type SalesCampaignStatus = (typeof SALES_CAMPAIGN_STATUSES)[number];

/** Dated campaigns start outreach this many calendar months before the milestone. */
export const DEFAULT_LEAD_TIME_MONTHS = 5;
export const MAX_LEAD_TIME_MONTHS = 12;
export const MAX_CADENCE_DAYS = 365;
export const MAX_TAGS = 20;
export const MAX_TAG_LENGTH = 60;

export interface SalesTimelineEntry {
  key: string;
  label: string;
  date: string;
}

export interface SalesCampaign {
  id: string;
  kind: SalesCampaignKind;
  title: string;
  description?: string;
  status: SalesCampaignStatus;
  tags: string[];
  /** Dated only: the course/event milestone (YYYY-MM-DD). */
  milestoneDate?: string;
  /** Dated only: editable lead time in calendar months (default 5). */
  leadTimeMonths?: number;
  /** Dated only, derived: milestone minus leadTimeMonths with month-end clamping. */
  outreachStartDate?: string;
  /** Evergreen only: cadence step in days. */
  cadenceDays?: number;
  /** Next actionable date (dated: outreach pipeline; evergreen: cadence). */
  nextActionDate: string;
  /** Human next step alongside the date. */
  nextAction?: string;
  organizationId?: string;
  contactIds?: string[];
  dealId?: string;
  emailDraftIds?: string[];
  lastAdvanceKey?: string;
  lastAdvancedAt?: string;
  lastRescheduledAt?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
  updatedBy: string;
}

export class SalesCampaignError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
    this.name = 'SalesCampaignError';
  }
}

const bad = (message: string, code = 'invalid_body') => new SalesCampaignError(400, code, message);

type Dict = Record<string, unknown>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export function isCalendarDate(value: unknown): value is string {
  if (typeof value !== 'string' || !DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function requireDate(value: unknown, field: string): string {
  if (!isCalendarDate(value)) throw bad(`${field} must be a date YYYY-MM-DD`, 'invalid_date');
  return value as string;
}

function text(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw bad(`${field} must be a string`);
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > max) throw bad(`${field} is longer than ${max} characters`);
  return trimmed;
}

function requiredText(value: unknown, field: string, max: number): string {
  const out = text(value, field, max);
  if (!out) throw bad(`${field} is required`);
  return out;
}

function idRef(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !ID.test(value.trim())) throw bad(`${field} must be a record id`);
  return value.trim();
}

function idList(value: unknown, field: string, max = 50): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw bad(`${field} must be a list of ids`);
  if (value.length > max) throw bad(`${field} holds at most ${max} entries`);
  const out = value.map((item) => {
    if (typeof item !== 'string' || !ID.test(item.trim())) throw bad(`${field} must be a list of ids`);
    return item.trim();
  });
  return [...new Set(out)];
}

export function cleanTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw bad('tags must be a list of strings', 'invalid_tags');
  if (value.length > MAX_TAGS) throw bad(`tags holds at most ${MAX_TAGS} entries`, 'invalid_tags');
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || !item.trim()) throw bad('tags must be non-empty strings', 'invalid_tags');
    const tag = item.trim();
    if (tag.length > MAX_TAG_LENGTH) throw bad(`tag "${tag.slice(0, 20)}" is longer than ${MAX_TAG_LENGTH} characters`, 'invalid_tags');
    if (!out.includes(tag)) out.push(tag);
  }
  return out;
}

export function addDays(date: string, days: number): string {
  const ms = Date.parse(`${date}T00:00:00Z`) + days * 86400000;
  return new Date(ms).toISOString().slice(0, 10);
}

function daysInMonth(year: number, monthIndex: number): number {
  return new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
}

/**
 * Subtract calendar months with month-end clamping: the day stays the same
 * unless the target month is shorter, in which case it clamps to the last
 * day (2026-03-31 minus 1 month = 2026-02-28; 2024-03-31 minus 1 = 2024-02-29).
 */
export function subtractCalendarMonths(date: string, months: number): string {
  if (!isCalendarDate(date)) throw bad('date must be a date YYYY-MM-DD', 'invalid_date');
  if (!Number.isInteger(months) || months < 0 || months > MAX_LEAD_TIME_MONTHS) {
    throw bad(`leadTimeMonths must be a whole number from 0 to ${MAX_LEAD_TIME_MONTHS}`, 'invalid_lead_time');
  }
  const [y, m, d] = date.split('-').map(Number);
  const total = (m - 1) - months;
  const year = y + Math.floor(total / 12);
  const monthIndex = ((total % 12) + 12) % 12;
  const day = Math.min(d, daysInMonth(year, monthIndex));
  const mm = String(monthIndex + 1).padStart(2, '0');
  const dd = String(day).padStart(2, '0');
  return `${year}-${mm}-${dd}`;
}

/** Dated outreach start for a milestone and lead time. */
export function outreachStartFor(milestoneDate: string, leadTimeMonths: number): string {
  return subtractCalendarMonths(milestoneDate, leadTimeMonths);
}

/** The date list/detail filters and the queue sort on. */
export function relevantDate(campaign: Pick<SalesCampaign, 'kind' | 'milestoneDate' | 'nextActionDate'>): string {
  if (campaign.kind === 'dated') return campaign.milestoneDate || campaign.nextActionDate;
  return campaign.nextActionDate;
}

/**
 * Dated timeline: outreach start, a first follow-up 21 days later, a final
 * push 30 days before the milestone, and the milestone itself. Entries are
 * sorted by date; intermediate steps clamp into the [start, milestone]
 * window so short lead times keep pipeline order (no follow-up after the
 * milestone, no final push before outreach starts).
 */
export function buildTimeline(campaign: Pick<SalesCampaign, 'kind' | 'milestoneDate' | 'leadTimeMonths' | 'nextActionDate' | 'outreachStartDate'>): SalesTimelineEntry[] {
  if (campaign.kind === 'evergreen') {
    return [{ key: 'next_action', label: 'Next cadence action', date: campaign.nextActionDate }];
  }
  const milestone = campaign.milestoneDate!;
  const lead = campaign.leadTimeMonths ?? DEFAULT_LEAD_TIME_MONTHS;
  const start = campaign.outreachStartDate || outreachStartFor(milestone, lead);
  const clamp = (date: string): string => {
    if (date < start) return start;
    if (date > milestone) return milestone;
    return date;
  };
  const entries: SalesTimelineEntry[] = [
    { key: 'outreach_start', label: 'Outreach starts', date: start },
    { key: 'first_followup', label: 'First follow-up', date: clamp(addDays(start, 21)) },
    { key: 'final_push', label: 'Final push', date: clamp(addDays(milestone, -30)) },
    { key: 'milestone', label: 'Course/event milestone', date: milestone },
  ];
  entries.sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
  return entries;
}

/** Pipeline actions mirror the dated timeline; evergreen has one rolling action. */
export function pipelineActions(campaign: Pick<SalesCampaign, 'kind' | 'milestoneDate' | 'leadTimeMonths' | 'nextActionDate' | 'outreachStartDate' | 'nextAction'>): SalesTimelineEntry[] {
  if (campaign.kind === 'evergreen') {
    return [{ key: 'cadence_action', label: campaign.nextAction || 'Run the cadence action', date: campaign.nextActionDate }];
  }
  return buildTimeline(campaign);
}

function kindOf(value: unknown): SalesCampaignKind {
  if (value === 'dated' || value === 'evergreen') return value;
  throw bad('kind must be dated or evergreen', 'invalid_kind');
}

function statusOf(value: unknown): SalesCampaignStatus {
  if (value === undefined || value === null || value === '') return 'active';
  if (value === 'active' || value === 'paused' || value === 'closed') return value;
  throw bad('status must be active, paused or closed', 'invalid_status');
}

export interface SalesCampaignInput {
  kind: SalesCampaignKind;
  title: string;
  description?: string;
  status: SalesCampaignStatus;
  tags: string[];
  milestoneDate?: string;
  leadTimeMonths?: number;
  cadenceDays?: number;
  nextActionDate: string;
  nextAction?: string;
  organizationId?: string;
  contactIds?: string[];
  dealId?: string;
  emailDraftIds?: string[];
}

export function validateCreate(body: Dict): SalesCampaignInput {
  const kind = kindOf(body.kind);
  const title = requiredText(body.title, 'title', 300);
  const status = statusOf(body.status);
  const tags = cleanTags(body.tags);
  const description = text(body.description, 'description', 5000);
  const nextAction = text(body.nextAction, 'nextAction', 500);
  const organizationId = idRef(body.organizationId ?? body.companyId ?? body.company, 'organizationId');
  const contactIds = idList(body.contactIds ?? body.contacts, 'contactIds');
  const dealId = idRef(body.dealId, 'dealId');
  const emailDraftIds = idList(body.emailDraftIds ?? body.emailDrafts, 'emailDraftIds');

  if (kind === 'dated') {
    const milestoneDate = requireDate(body.milestoneDate, 'milestoneDate');
    let leadTimeMonths = DEFAULT_LEAD_TIME_MONTHS;
    if (body.leadTimeMonths !== undefined && body.leadTimeMonths !== null && body.leadTimeMonths !== '') {
      const n = Number(body.leadTimeMonths);
      if (!Number.isInteger(n) || n < 0 || n > MAX_LEAD_TIME_MONTHS) {
        throw bad(`leadTimeMonths must be a whole number from 0 to ${MAX_LEAD_TIME_MONTHS}`, 'invalid_lead_time');
      }
      leadTimeMonths = n;
    }
    if (body.cadenceDays !== undefined && body.cadenceDays !== null && body.cadenceDays !== '') {
      throw bad('cadenceDays belongs to evergreen campaigns, not dated ones', 'invalid_cadence');
    }
    const start = outreachStartFor(milestoneDate, leadTimeMonths);
    const rawNext = body.nextActionDate === undefined || body.nextActionDate === null || body.nextActionDate === ''
      ? start
      : requireDate(body.nextActionDate, 'nextActionDate');
    return {
      kind, title, status, tags, milestoneDate, leadTimeMonths,
      nextActionDate: rawNext,
      ...(description ? { description } : {}),
      ...(nextAction ? { nextAction } : {}),
      ...(organizationId ? { organizationId } : {}),
      ...(contactIds ? { contactIds } : {}),
      ...(dealId ? { dealId } : {}),
      ...(emailDraftIds ? { emailDraftIds } : {}),
    };
  }

  let cadenceDays: number | undefined;
  if (body.cadenceDays === undefined || body.cadenceDays === null || body.cadenceDays === '') {
    throw bad('cadenceDays is required for evergreen campaigns', 'invalid_cadence');
  } else {
    const n = Number(body.cadenceDays);
    if (!Number.isInteger(n) || n < 1 || n > MAX_CADENCE_DAYS) {
      throw bad(`cadenceDays must be a whole number from 1 to ${MAX_CADENCE_DAYS}`, 'invalid_cadence');
    }
    cadenceDays = n;
  }
  if (body.milestoneDate !== undefined && body.milestoneDate !== null && body.milestoneDate !== '') {
    throw bad('milestoneDate belongs to dated campaigns, not evergreen ones', 'invalid_milestone');
  }
  if (body.leadTimeMonths !== undefined && body.leadTimeMonths !== null && body.leadTimeMonths !== '') {
    throw bad('leadTimeMonths belongs to dated campaigns, not evergreen ones', 'invalid_lead_time');
  }
  const nextActionDate = requireDate(body.nextActionDate, 'nextActionDate');
  return {
    kind, title, status, tags, cadenceDays, nextActionDate,
    ...(description ? { description } : {}),
    ...(nextAction ? { nextAction } : {}),
    ...(organizationId ? { organizationId } : {}),
    ...(contactIds ? { contactIds } : {}),
    ...(dealId ? { dealId } : {}),
    ...(emailDraftIds ? { emailDraftIds } : {}),
  };
}

export function newSalesCampaign(id: string, input: SalesCampaignInput, actorId: string, now: string): SalesCampaign {
  const base = {
    id,
    ...input,
    version: 1,
    createdAt: now,
    updatedAt: now,
    createdBy: actorId || 'system',
    updatedBy: actorId || 'system',
  } as SalesCampaign;
  if (input.kind === 'dated') {
    return strip({ ...base, outreachStartDate: outreachStartFor(input.milestoneDate!, input.leadTimeMonths ?? DEFAULT_LEAD_TIME_MONTHS) });
  }
  return strip(base);
}

function strip<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_key, item) => (item === undefined ? undefined : item))) as T;
}

export interface SalesPatchResult {
  campaign: SalesCampaign;
  moved: boolean;
}

/** Apply a PATCH: scalar edits, link edits, and dated schedule movement. */
export function applyPatch(campaign: SalesCampaign, body: Dict, actorId: string, now: string): SalesPatchResult {
  const allowed = new Set([
    'title', 'description', 'status', 'tags', 'milestoneDate', 'leadTimeMonths',
    'cadenceDays', 'nextActionDate', 'nextAction', 'organizationId', 'contactIds',
    'dealId', 'emailDraftIds', 'companyId', 'company', 'contacts', 'emailDrafts',
  ]);
  for (const key of Object.keys(body)) {
    if (key === 'version' || key === 'idempotencyKey') continue;
    if (!allowed.has(key)) throw bad(`Unknown field: ${key}`, 'unknown_field');
  }
  let next: SalesCampaign = { ...campaign, tags: [...campaign.tags] };
  let moved = false;

  if (body.title !== undefined) next.title = requiredText(body.title, 'title', 300);
  if (body.description !== undefined) {
    const d = text(body.description, 'description', 5000);
    if (d === undefined) delete next.description;
    else next.description = d;
  }
  if (body.status !== undefined) next.status = statusOf(body.status);
  if (body.tags !== undefined) next.tags = cleanTags(body.tags);
  if (body.nextAction !== undefined) {
    const n = text(body.nextAction, 'nextAction', 500);
    if (n === undefined) delete next.nextAction;
    else next.nextAction = n;
  }
  const orgRaw = body.organizationId ?? body.companyId ?? body.company;
  if (orgRaw !== undefined) {
    const v = idRef(orgRaw, 'organizationId');
    if (v === undefined) delete next.organizationId;
    else next.organizationId = v;
  }
  const contactsRaw = body.contactIds ?? body.contacts;
  if (contactsRaw !== undefined) {
    const v = idList(contactsRaw, 'contactIds');
    if (v === undefined || v.length === 0) delete next.contactIds;
    else next.contactIds = v;
  }
  if (body.dealId !== undefined) {
    const v = idRef(body.dealId, 'dealId');
    if (v === undefined) delete next.dealId;
    else next.dealId = v;
  }
  const draftsRaw = body.emailDraftIds ?? body.emailDrafts;
  if (draftsRaw !== undefined) {
    const v = idList(draftsRaw, 'emailDraftIds');
    if (v === undefined || v.length === 0) delete next.emailDraftIds;
    else next.emailDraftIds = v;
  }

  if (next.kind === 'dated') {
    let milestone = next.milestoneDate!;
    let lead = next.leadTimeMonths ?? DEFAULT_LEAD_TIME_MONTHS;
    if (body.milestoneDate !== undefined) {
      milestone = requireDate(body.milestoneDate, 'milestoneDate');
      next.milestoneDate = milestone;
      moved = true;
    }
    if (body.leadTimeMonths !== undefined) {
      if (body.leadTimeMonths === null || body.leadTimeMonths === '') {
        lead = DEFAULT_LEAD_TIME_MONTHS;
        next.leadTimeMonths = lead;
      } else {
        const n = Number(body.leadTimeMonths);
        if (!Number.isInteger(n) || n < 0 || n > MAX_LEAD_TIME_MONTHS) {
          throw bad(`leadTimeMonths must be a whole number from 0 to ${MAX_LEAD_TIME_MONTHS}`, 'invalid_lead_time');
        }
        lead = n;
        next.leadTimeMonths = n;
      }
      moved = true;
    }
    if (body.cadenceDays !== undefined && body.cadenceDays !== null && body.cadenceDays !== '') {
      throw bad('cadenceDays belongs to evergreen campaigns, not dated ones', 'invalid_cadence');
    }
    const start = outreachStartFor(milestone, lead);
    next.outreachStartDate = start;
    if (body.nextActionDate !== undefined) {
      if (body.nextActionDate === null || body.nextActionDate === '') {
        next.nextActionDate = start;
        moved = true;
      } else {
        next.nextActionDate = requireDate(body.nextActionDate, 'nextActionDate');
        moved = true;
      }
    } else if (moved) {
      // Milestone/lead movement carries the next action with the outreach start.
      next.nextActionDate = start;
    }
  } else {
    if (body.milestoneDate !== undefined && body.milestoneDate !== null && body.milestoneDate !== '') {
      throw bad('milestoneDate belongs to dated campaigns, not evergreen ones', 'invalid_milestone');
    }
    if (body.leadTimeMonths !== undefined && body.leadTimeMonths !== null && body.leadTimeMonths !== '') {
      throw bad('leadTimeMonths belongs to dated campaigns, not evergreen ones', 'invalid_lead_time');
    }
    if (body.cadenceDays !== undefined) {
      if (body.cadenceDays === null || body.cadenceDays === '') throw bad('cadenceDays is required for evergreen campaigns', 'invalid_cadence');
      const n = Number(body.cadenceDays);
      if (!Number.isInteger(n) || n < 1 || n > MAX_CADENCE_DAYS) {
        throw bad(`cadenceDays must be a whole number from 1 to ${MAX_CADENCE_DAYS}`, 'invalid_cadence');
      }
      next.cadenceDays = n;
    }
    if (body.nextActionDate !== undefined) {
      if (body.nextActionDate === null || body.nextActionDate === '') throw bad('nextActionDate is required', 'invalid_date');
      next.nextActionDate = requireDate(body.nextActionDate, 'nextActionDate');
      moved = true;
    }
  }

  next.version = campaign.version + 1;
  next.updatedAt = now;
  next.updatedBy = actorId || 'system';
  return { campaign: strip(next), moved };
}

export interface AdvanceResult {
  campaign: SalesCampaign;
  advanced: boolean;
}

/**
 * Evergreen advance: move nextActionDate forward by cadenceDays.
 * Idempotent on `idempotencyKey`: a repeated key returns the stored row
 * unchanged, so retries and double-clicks never double-advance.
 */
export function advanceEvergreen(
  campaign: SalesCampaign,
  options: { idempotencyKey?: string; now: string; actorId: string },
): AdvanceResult {
  if (campaign.kind !== 'evergreen') {
    throw new SalesCampaignError(409, 'not_evergreen', 'Only evergreen campaigns advance; dated campaigns move with their milestone');
  }
  const key = typeof options.idempotencyKey === 'string' && options.idempotencyKey.trim()
    ? options.idempotencyKey.trim().slice(0, 128)
    : undefined;
  if (key && campaign.lastAdvanceKey === key) return { campaign, advanced: false };
  const step = campaign.cadenceDays ?? 7;
  const next: SalesCampaign = strip({
    ...campaign,
    nextActionDate: addDays(campaign.nextActionDate, step),
    lastAdvancedAt: options.now,
    ...(key ? { lastAdvanceKey: key } : {}),
    version: campaign.version + 1,
    updatedAt: options.now,
    updatedBy: options.actorId || 'system',
  });
  return { campaign: next, advanced: true };
}

/** Set an explicit next action date; repeating the same date is a no-op. */
export function rescheduleCampaign(
  campaign: SalesCampaign,
  date: string,
  actorId: string,
  now: string,
): AdvanceResult {
  const nextDate = requireDate(date, 'date');
  if (nextDate === campaign.nextActionDate) return { campaign, advanced: false };
  const next: SalesCampaign = strip({
    ...campaign,
    nextActionDate: nextDate,
    lastRescheduledAt: now,
    version: campaign.version + 1,
    updatedAt: now,
    updatedBy: actorId || 'system',
  });
  return { campaign: next, advanced: true };
}

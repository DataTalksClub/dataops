/**
 * The promotion feedback log (docs/promotion-plan.md, "Feedback log"): one
 * append-only entry per piece of reviewer feedback on a promo unit, kept for
 * refining the post-writing skills. Every entry snapshots the copy it was
 * about and the unit's context, so it stays readable after the unit changes
 * or is deleted. Nothing here updates or deletes an entry.
 *
 * Pure functions only; storage is ./store.ts.
 */

import { strip, unitVersions, type PromoOrigin, type PromoUnit, type UnitFormat, type UnitStatus } from './model';
import { typefullyTarget } from './typefully';

/**
 * `rewrite` is the writer's revision against an open change request: not
 * feedback itself, but it closes the loop from a request to the copy it
 * produced. `edit` is an owner's own change to the copy.
 */
export const FEEDBACK_KINDS = ['change-request', 'comment', 'rejection', 'approval', 'edit', 'rewrite', 'restore', 'reopen'] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export interface FeedbackQuote {
  /** The selected piece of the post. */
  text: string;
  /** What the reviewer said about it. */
  comment?: string;
}

/** A copy of the post: `n` is the body version (titles are not versioned). */
export interface FeedbackCopy {
  n: number;
  title: string;
  body: string;
}

export interface PromoFeedback {
  id: string;
  at: string;
  kind: FeedbackKind;
  by: string;
  unitId: string;
  /** The reviewer's words: comment, request, rejection or approval note. A request keeps its quotes in the text too. */
  note?: string;
  /** Inline comments on selected text, parsed from a change request. */
  quotes?: FeedbackQuote[];
  /** The thread entry this feedback also left on the unit. */
  commentId?: string;
  /** The copy the feedback is about; for edit, rewrite and restore the copy it produced. */
  copy: FeedbackCopy;
  /** For edit, rewrite and restore: the copy before the change. */
  before?: FeedbackCopy;
  restoredFrom?: number;
  /** An approval: of the copy as written, or of a copy the approver edited first. */
  approvedAs?: 'as-written' | 'after-owner-edit';
  /** Null when the history does not say (entries reconstructed from older units). */
  statusBefore: UnitStatus | null;
  statusAfter: UnitStatus | null;
  channel: string;
  /** Whose voice: Alexey's or DataTalks.Club's accounts; null for channels that are neither. */
  account: 'alexey' | 'dtc' | null;
  socialSetId?: string;
  format?: UnitFormat;
  target?: string;
  occasionKey: string;
  /** The campaign name when the entry was written. */
  campaign: string;
  plannedDate: string;
  /** Who wrote the first draft, and where its copy came from. */
  draftBy: string;
  origin: PromoOrigin;
  /** `backfill` for entries reconstructed from units that existed before the log. */
  source?: 'backfill';
}

export function accountOf(channel: string): 'alexey' | 'dtc' | null {
  if (channel.startsWith('alexey-')) return 'alexey';
  if (channel.startsWith('dtc-')) return 'dtc';
  return null;
}

/** The current copy of a unit. */
export function currentCopy(unit: PromoUnit): FeedbackCopy {
  const versions = unitVersions(unit);
  return { n: versions.at(-1)!.n, title: unit.title, body: unit.body || '' };
}

/**
 * The inline comments of a change request. The desk writes each as a
 * "> quoted text" block (every line prefixed) with its comment on the lines
 * right under it, and blocks apart by a blank line (formatRequestBody in
 * frontend/src/surfaces/promotion-comments.js).
 */
export function requestQuotes(body: string): FeedbackQuote[] {
  const quotes: FeedbackQuote[] = [];
  let quote: { text: string[]; comment: string[] } | null = null;
  const close = () => {
    if (quote) {
      const text = quote.text.join('\n').trim();
      const comment = quote.comment.join('\n').trim();
      if (text) quotes.push(comment ? { text, comment } : { text });
    }
    quote = null;
  };
  for (const line of body.split('\n')) {
    if (/^>/.test(line)) {
      if (!quote || quote.comment.length) {
        close();
        quote = { text: [], comment: [] };
      }
      quote.text.push(line.replace(/^> ?/, ''));
    } else if (!line.trim()) {
      close();
    } else if (quote) {
      quote.comment.push(line);
    }
  }
  close();
  return quotes;
}

/**
 * Whether the approver approved a copy they edited themselves: the current
 * version is their edit or restore of a draft someone else wrote.
 */
export function approvedAs(unit: PromoUnit, approver: string): 'as-written' | 'after-owner-edit' {
  const versions = unitVersions(unit);
  const last = versions.at(-1)!;
  const edited = (last.kind === 'edit' || last.kind === 'restore') && last.by === approver && versions.some((item) => item.by !== approver);
  return edited ? 'after-owner-edit' : 'as-written';
}

export interface FeedbackDetails {
  id: string;
  kind: FeedbackKind;
  by: string;
  at: string;
  campaign: string;
  note?: string;
  commentId?: string;
  restoredFrom?: number;
  approvedAs?: 'as-written' | 'after-owner-edit';
  copy?: FeedbackCopy;
  before?: FeedbackCopy;
  statusBefore?: UnitStatus | null;
  statusAfter?: UnitStatus | null;
  source?: 'backfill';
}

/** A log entry about `unit` (its state after the event, for the context fields). */
export function feedbackEntry(unit: PromoUnit, details: FeedbackDetails): PromoFeedback {
  const quotes = details.kind === 'change-request' && details.note ? requestQuotes(details.note) : [];
  return strip({
    id: details.id,
    at: details.at,
    kind: details.kind,
    by: details.by,
    unitId: unit.id,
    note: details.note,
    quotes: quotes.length ? quotes : undefined,
    commentId: details.commentId,
    copy: details.copy || currentCopy(unit),
    before: details.before,
    restoredFrom: details.restoredFrom,
    approvedAs: details.approvedAs,
    statusBefore: details.statusBefore ?? null,
    statusAfter: details.statusAfter ?? null,
    channel: unit.channel,
    account: accountOf(unit.channel),
    socialSetId: typefullyTarget(unit.channel)?.[0],
    format: unit.format,
    target: unit.target,
    occasionKey: unit.occasionKey,
    campaign: details.campaign,
    plannedDate: unit.plannedDate,
    draftBy: unitVersions(unit)[0].by,
    origin: unit.origin,
    source: details.source,
  });
}

/**
 * The entry a change from `before` to `after` leaves, if it is feedback:
 * every reviewer decision and comment, a restore, a rewrite against a change
 * request, and a copy change an owner made. `kind` names the event; for a
 * copy change (PATCH) pass `edit` and the version history decides.
 */
export function changeFeedback(
  before: PromoUnit,
  after: PromoUnit,
  event: { id: string; by: string; at: string; campaign: string; kind: FeedbackKind; owner: boolean; note?: string; commentId?: string },
): PromoFeedback | null {
  const common = {
    id: event.id, by: event.by, at: event.at, campaign: event.campaign,
    statusBefore: before.status, statusAfter: after.status,
  };
  if (event.kind === 'edit' || event.kind === 'restore') {
    const copy = currentCopy(after);
    const previous = currentCopy(before);
    if (copy.title === previous.title && copy.body === previous.body) return null;
    const version = unitVersions(after).at(-1)!;
    const kind: FeedbackKind = copy.n !== previous.n && (version.kind === 'rewrite' || version.kind === 'restore') ? version.kind : 'edit';
    if (kind === 'edit' && !event.owner) return null;
    return feedbackEntry(after, {
      ...common, kind, copy, before: previous,
      ...(kind === 'rewrite' ? { note: version.note } : {}),
      ...(kind === 'restore' ? { restoredFrom: version.from } : {}),
    });
  }
  return feedbackEntry(after, {
    ...common,
    kind: event.kind,
    copy: currentCopy(before),
    note: event.note,
    commentId: event.commentId,
    ...(event.kind === 'approval' ? { approvedAs: approvedAs(before, event.by) } : {}),
  });
}

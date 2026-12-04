/**
 * Typefully sync matcher (pure). Pairs open Typefully drafts with the DataOps
 * posts (units) they belong to, so the sync can link the confident pairs on its
 * own and ask a person about the rest, one draft at a time.
 *
 * Confident = the unit posts through the draft's social set on a platform the
 * draft has enabled, the normalized post text is nearly the same (word-trigram
 * Dice >= AUTO_LINK_SCORE), no other unit comes close (margin), the pair is
 * mutual (the unit's best draft is this draft), and a scheduled draft is within
 * AUTO_LINK_DAYS of the unit's planned date, and no post already linked to
 * another draft has the same copy (that draft is then a leftover copy:
 * duplicateOf).
 *
 * Tuned on the production drafts (Dec 2026): a reworded post that is the same
 * slot scores 0.3 to 0.7, while two different posts cut from one template (two
 * Lightning Lesson announcements) reach 0.38 with each other, so auto-linking
 * starts at 0.5 with a 0.15 margin. Unrelated posts of one campaign stay under
 * 0.2, so a guess below SUGGEST_SCORE is not shown at all.
 */
import type { PromoChannel, PromoUnit } from './model';
import { TYPEFULLY_CHANNELS } from './platforms';
import { typefullySet, type TypefullyDraftRecord } from './typefully';

export const AUTO_LINK_SCORE = 0.5;
export const AUTO_LINK_MARGIN = 0.15;
export const AUTO_LINK_DAYS = 3;
/** Below this a unit is not worth showing as the best guess. */
export const SUGGEST_SCORE = 0.2;

export interface TypefullyIgnored {
  socialSetId: string;
  draftId: string;
  at: string;
  by: string;
}

/** A Typefully draft as the review step shows it. */
export interface SyncDraft {
  socialSetId: string;
  draftId: string;
  status: string;
  title: string;
  scheduledAt: string | null;
  /** Enabled platforms with their posts (a thread has several). */
  posts: Record<string, string[]>;
}

export type SyncDraftState = 'linked' | 'auto' | 'review' | 'ignored';

export interface SyncDraftMatch extends SyncDraft {
  state: SyncDraftState;
  /** The linked unit (linked, auto) or the best guess (review). */
  unitId: string | null;
  score: number | null;
  /** Other likely units for a review draft, best first (never includes unitId). */
  alternatives: Array<{ unitId: string; score: number }>;
  /** A review draft with the same copy as a post already linked to another draft: a leftover copy. */
  duplicateOf?: string;
  /** Why a review draft was not linked on its own (REVIEW_REASONS). */
  reason?: ReviewReason;
  /** A linked draft against its unit (routes/promotion.ts): changed in Typefully since the last sync, or not. */
  drift?: LinkedDrift;
}

export interface LinkedDrift {
  /** external: linked by hand (POST /sync), so DataOps never writes to it and does not compare it. */
  state: 'in_sync' | 'typefully_edited' | 'conflict' | 'unsynced' | 'unreadable' | 'external';
  /** The platforms that changed in Typefully (typefully_edited) or on both sides (conflict). */
  platforms?: string[];
  message?: string;
}

/** Every reason a draft can need a person; a draft the sync does not link always carries one. */
export const REVIEW_REASONS = {
  no_text: 'The draft has no text on any enabled platform',
  no_platform_match: 'No post here goes to the platforms this draft has enabled',
  no_matching_post: 'No post here has copy like this draft',
  duplicate_of_linked: 'Same copy as a post already linked to another draft: likely a leftover copy',
  low_score: 'The closest post is not similar enough to link on its own',
  close_alternative: 'Another post is nearly as similar',
  contested: 'Another draft matches the same post as well',
  date_far: `The draft is scheduled more than ${AUTO_LINK_DAYS} days from the closest post's date`,
  unit_changed: 'The post changed while the sync ran',
} as const;
export type ReviewReason = keyof typeof REVIEW_REASONS;

const berlinDay = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' });

export function draftDay(scheduledAt: string | null): string | null {
  if (!scheduledAt) return null;
  const parsed = Date.parse(scheduledAt);
  return Number.isNaN(parsed) ? null : berlinDay.format(new Date(parsed));
}

export function syncDraft(socialSetId: string, record: TypefullyDraftRecord): SyncDraft {
  const posts: Record<string, string[]> = {};
  for (const [platform, value] of Object.entries(record.platforms || {})) {
    if (!value?.enabled) continue;
    const texts = (value.posts || []).map((post) => String(post?.text || '').trim()).filter(Boolean);
    if (texts.length) posts[platform] = texts;
  }
  if (!Object.keys(posts).length && record.preview?.trim()) posts.preview = [record.preview.trim()];
  return {
    socialSetId,
    draftId: String(record.id),
    status: String(record.status || ''),
    title: String(record.draft_title || '').trim(),
    scheduledAt: record.scheduled_date || null,
    posts,
  };
}

// The body of a Typefully-set unit carries each platform's copy under a short
// heading line ("LinkedIn", "X", "X thread 2", "X 1/3", "LinkedIn (reminder)").
const VARIANT_HEADING =
  /^(linkedin|x|twitter|threads|substack|bluesky|mastodon)(?:\s+(?:thread|post|tweet|reminder))?(?:\s+\d+(?:\s*\/\s*\d+)?)?(?:\s*\([^()\n]{1,40}\))?\s*:?$/i;

/** The unit's copy split by platform heading; text before any heading counts for every platform. */
export function bodyVariants(body: string): { all: string; byPlatform: Record<string, string> } {
  const byPlatform: Record<string, string[]> = {};
  const all: string[] = [];
  let current = '';
  for (const line of String(body || '').replace(/\r\n/g, '\n').split('\n')) {
    const heading = VARIANT_HEADING.exec(line.trim());
    if (heading) {
      current = heading[1].toLowerCase() === 'twitter' ? 'x' : heading[1].toLowerCase();
      continue;
    }
    all.push(line);
    (byPlatform[current] ||= []).push(line);
  }
  const shared = (byPlatform[''] || []).join('\n');
  const out: Record<string, string> = {};
  for (const [platform, lines] of Object.entries(byPlatform)) {
    if (platform) out[platform] = `${shared}\n${lines.join('\n')}`.trim();
  }
  return { all: all.join('\n').trim(), byPlatform: out };
}

/**
 * Lowercase words and URLs; punctuation, emoji, thread counters ("2/4"), URL
 * query strings (utm tags) and bracketed placeholders ("[REAL NUMBER]",
 * "[CONFIRM: date]") do not count.
 */
export function matchWords(text: string): string[] {
  return String(text || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/(?:www\.)?([^\s)>\]?#]+)[^\s)>\]]*/g, (_, rest: string) => ` url:${rest.replace(/[.,;:!?/]+$/, '')} `)
    .replace(/\[[^[\]\n]{1,200}\]/g, ' ')
    .replace(/(^|\n)\s*\d+\s*\/\s*\d+\s*(?=\n|$)/g, ' ')
    .match(/url:\S+|[\p{L}\p{N}]+/gu) || [];
}

function shingles(words: string[]): Set<string> {
  if (words.length < 3) return new Set(words.length ? [words.join(' ')] : []);
  const out = new Set<string>();
  for (let i = 0; i + 3 <= words.length; i += 1) out.add(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
  return out;
}

function dice(a: Set<string>, b: Set<string>): number {
  if (!a.size || !b.size) return 0;
  let shared = 0;
  for (const item of a) if (b.has(item)) shared += 1;
  return (2 * shared) / (a.size + b.size);
}

/** Platforms a unit may post to in its Typefully set: what its channel offers, plus any it already has. */
const channelPlatforms = (unit: PromoUnit): string[] => [...(TYPEFULLY_CHANNELS[unit.channel]?.choices || []), ...(unit.platforms || [])];

interface Prepared {
  unit: PromoUnit;
  all: Set<string>;
  byPlatform: Record<string, Set<string>>;
  loose: Set<string>;
}

function prepareUnit(unit: PromoUnit): Prepared {
  const variants = bodyVariants(unit.body || '');
  const byPlatform: Record<string, Set<string>> = {};
  for (const [platform, text] of Object.entries(variants.byPlatform)) byPlatform[platform] = shingles(matchWords(text));
  const loose = new Set(matchWords(`${unit.title}\n${variants.all}`).filter((word) => word.length >= 4));
  return { unit, all: shingles(matchWords(variants.all)), byPlatform, loose };
}

/**
 * How alike a draft and a unit's copy are, 0..1: the best word-trigram Dice
 * over the draft's platforms, compared with the unit's copy for that platform
 * (or its whole copy when it has no per-platform headings).
 */
function similarity(draft: SyncDraft, prepared: Prepared): number {
  let best = 0;
  for (const [platform, texts] of Object.entries(draft.posts)) {
    const words = shingles(matchWords(texts.join('\n\n')));
    best = Math.max(best, dice(words, prepared.byPlatform[platform] || prepared.all));
  }
  return Math.round(best * 1000) / 1000;
}

/** Loose relatedness for ranking guesses: shared words of 4+ letters. Never used to auto-link. */
function looseSimilarity(draft: SyncDraft, prepared: Prepared): number {
  const words = new Set(matchWords(`${draft.title}\n${Object.values(draft.posts).flat().join('\n')}`).filter((word) => word.length >= 4));
  return Math.round(dice(words, prepared.loose) * 1000) / 1000;
}

export function draftSimilarity(draft: SyncDraft, unit: PromoUnit): number {
  return similarity(draft, prepareUnit(unit));
}

function platformsFit(draft: SyncDraft, unit: PromoUnit): boolean {
  const enabled = Object.keys(draft.posts).filter((platform) => platform !== 'preview');
  if (!enabled.length) return true;
  return channelPlatforms(unit).some((platform) => enabled.includes(platform));
}

/** Days between the draft's schedule and the unit's planned date; 0 when the draft has no schedule. */
function dayGap(draft: SyncDraft, unit: PromoUnit): number {
  const day = draftDay(draft.scheduledAt);
  if (!day || !unit.plannedDate) return 0;
  return Math.abs(Date.parse(`${day}T00:00:00Z`) - Date.parse(`${unit.plannedDate}T00:00:00Z`)) / 86_400_000;
}

export const datesFit = (draft: SyncDraft, unit: PromoUnit, days = AUTO_LINK_DAYS) => dayGap(draft, unit) <= days;

/** Units a draft in `setId` may link to: live, unlinked, posting through that set. */
export function linkableUnits(units: PromoUnit[], setId: string): PromoUnit[] {
  return units.filter((unit) => typefullySet(unit.channel) === setId && unit.status !== 'rejected' && !unit.typefully?.draftId);
}

/**
 * Sort every open draft into linked (a unit already links it), auto (a
 * confident match the sync links now), ignored (a person said it is not in
 * DataOps) or review (ask, with the best guess and alternatives).
 */
export function matchTypefullyDrafts(
  units: PromoUnit[],
  draftsBySet: Array<{ socialSetId: string; drafts: SyncDraft[] }>,
  ignored: Set<string>,
  { score: minScore = AUTO_LINK_SCORE, margin = AUTO_LINK_MARGIN, days = AUTO_LINK_DAYS } = {},
): SyncDraftMatch[] {
  const out: SyncDraftMatch[] = [];
  for (const { socialSetId, drafts } of draftsBySet) {
    const pool = linkableUnits(units, socialSetId).map(prepareUnit);
    // Posts already linked can take no draft, but one that matches as well blocks an auto-link.
    const linkedPool = units
      .filter((unit) => typefullySet(unit.channel) === socialSetId && unit.status !== 'rejected' && unit.typefully?.draftId)
      .map(prepareUnit);
    const open: SyncDraft[] = [];
    for (const draft of drafts) {
      const holder = units.find((unit) => unit.typefully?.draftId === draft.draftId);
      if (holder) out.push({ ...draft, state: 'linked', unitId: holder.id, score: null, alternatives: [] });
      else if (ignored.has(`${socialSetId}:${draft.draftId}`)) out.push({ ...draft, state: 'ignored', unitId: null, score: null, alternatives: [] });
      else open.push(draft);
    }
    // Score every open draft against every linkable unit once.
    const scores = open.map((draft) =>
      pool
        .map((prepared) => ({ unit: prepared.unit, score: platformsFit(draft, prepared.unit) ? similarity(draft, prepared) : 0 }))
        .sort((a, b) => b.score - a.score || a.unit.plannedDate.localeCompare(b.unit.plannedDate) || a.unit.id.localeCompare(b.unit.id)),
    );
    const bestDraftFor = new Map<string, { index: number; score: number }>();
    scores.forEach((ranked, index) => {
      for (const { unit, score } of ranked) {
        if (score > (bestDraftFor.get(unit.id)?.score ?? -1)) bestDraftFor.set(unit.id, { index, score });
      }
    });
    // Why each open draft cannot be linked on its own, or null when it can.
    const blocker = open.map((draft, index): ReviewReason | null => {
      const [first, second] = scores[index];
      if (!Object.keys(draft.posts).some((platform) => platform !== 'preview')) return 'no_text';
      if (!pool.some((prepared) => platformsFit(draft, prepared.unit))) return 'no_platform_match';
      if (!first || first.score < minScore) return 'low_score';
      if (first.score - (second?.score || 0) < margin || linkedPool.some((prepared) => first.score - similarity(draft, prepared) < margin)) {
        return 'close_alternative';
      }
      if (bestDraftFor.get(first.unit.id)?.index !== index ||
        // No other open draft is nearly as good a match for this unit.
        open.some((_, other) => other !== index && (scores[other].find((item) => item.unit.id === first.unit.id)?.score || 0) > first.score - margin)) {
        return 'contested';
      }
      return datesFit(draft, first.unit, days) ? null : 'date_far';
    });
    const taken = new Set(open.flatMap((_, index) => (blocker[index] === null ? [scores[index][0].unit.id] : [])));
    open.forEach((draft, index) => {
      if (blocker[index] === null) {
        const { unit, score } = scores[index][0];
        out.push({ ...draft, state: 'auto', unitId: unit.id, score, alternatives: [] });
        return;
      }
      const twin = linkedPool
        .map((prepared) => ({ unit: prepared.unit, score: similarity(draft, prepared) }))
        .filter((item) => item.score >= minScore)
        .sort((a, b) => b.score - a.score)[0];
      if (twin) {
        out.push({ ...draft, state: 'review', unitId: null, score: null, alternatives: [], duplicateOf: twin.unit.id, reason: 'duplicate_of_linked' });
        return;
      }
      // Guesses: the exact-copy score, or half the loose word overlap when the copy was reworded.
      const likely = pool
        .filter((prepared) => !taken.has(prepared.unit.id) && platformsFit(draft, prepared.unit))
        .map((prepared) => ({
          unit: prepared.unit,
          score: Math.max(scores[index].find((item) => item.unit.id === prepared.unit.id)?.score || 0, looseSimilarity(draft, prepared) / 2),
        }))
        .filter((item) => item.score >= SUGGEST_SCORE)
        .sort((a, b) => b.score - a.score || dayGap(draft, a.unit) - dayGap(draft, b.unit) || a.unit.id.localeCompare(b.unit.id));
      const reason = blocker[index]!;
      out.push({
        ...draft,
        state: 'review',
        unitId: likely[0]?.unit.id || null,
        score: likely[0]?.score ?? null,
        alternatives: likely.slice(1, 5).map((item) => ({ unitId: item.unit.id, score: item.score })),
        reason: reason === 'low_score' && !likely.length ? 'no_matching_post' : reason,
      });
    });
  }
  return out;
}

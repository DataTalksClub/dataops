/**
 * Stale-date detection for newsletter drafts (Weekly #305 lesson).
 *
 * Issue #305 went out with an ad for a session dated the send day and a
 * subject reading "Free session today". Any event, session, deadline or
 * offer dated on or before the send day must block approval, so the check
 * scans the subject, the inbox preview text and every text field of every
 * block for:
 *
 *   - explicit calendar dates (ISO, `30 November [2026]`, `November 30`,
 *     `30 Nov`, European numeric `30.11[.2026]`) that resolve on or before
 *     the send day;
 *   - same-day urgency words (`today`, `tonight`, `this morning/afternoon/
 *     evening`), which read as the send day itself.
 *
 * Deliberately not flagged: past-tense recap phrasing (`yesterday`,
 * `last week`) and version-like numbers. A recap that names an explicit
 * past date is still flagged: rephrase it relatively instead of dating it.
 */

const ISO_DATE = /\b(20\d{2})-(\d{2})-(\d{2})\b/g;
const ISO_SLASH_DATE = /\b(20\d{2})\/(\d{2})\/(\d{2})\b/g;

const MONTHS: Record<string, number> = {
  january: 1, february: 2, march: 3, april: 4, may: 5, june: 6,
  july: 7, august: 8, september: 9, october: 10, november: 11, december: 12,
  jan: 1, feb: 2, mar: 3, apr: 4, jun: 6, jul: 7, aug: 8,
  sep: 9, sept: 9, oct: 10, nov: 11, dec: 12,
};

const MONTH_NAMES = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

/** `30 November 2026`, `30 November`, `November 30, 2026`, `November 30`, `30 Nov`, `Nov 30`. */
const MONTH_NAME_DATE = new RegExp(
  `\\b(?:(\\d{1,2})(?:st|nd|rd|th)?\\s+(${MONTH_NAMES})|(\\b${MONTH_NAMES})\\s+(\\d{1,2})(?:st|nd|rd|th)?)\\b(?:\\s*,?\\s*(20\\d{2}))?`,
  'gi',
);

/** European numeric `30.11` / `30.11.2026` (a trailing dot is sentence punctuation, as in German dates), never inside a longer dotted run (versions, decimals). */
const NUMERIC_DATE = /(?<![\d.])([0-3]?\d)\.(0?[1-9]|1[0-2])(?:\.(20\d{2}))?\.?(?![\d.])/g;

/** Same-day urgency words: they read as the send day itself. */
const SAME_DAY_WORDS = /\b(today|tonight|this\s+(?:morning|afternoon|evening))\b/gi;

export interface StaleDateHit {
  /** The exact text that was matched. */
  match: string;
  /** The civil date it reads as (YYYY-MM-DD), on or before the send day. */
  date: string;
}

const pad = (value: number) => String(value).padStart(2, '0');

function civilDate(year: number, month: number, day: number): string | null {
  if (!Number.isInteger(year) || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return `${year}-${pad(month)}-${pad(day)}`;
}

const isSendDay = (value: unknown): value is string =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(Date.parse(`${value}T00:00:00Z`));

/**
 * Resolve a month/day without an explicit year against the send day. Dates
 * far in the past are read as next year (a January event advertised in
 * December), dates far in the future as last year, so only genuinely stale
 * dates are reported.
 */
function resolveYearless(month: number, day: number, sendDay: string, sendYear: number): string | null {
  const candidate = civilDate(sendYear, month, day);
  if (!candidate) return null;
  const deltaDays = Math.round((Date.parse(`${candidate}T00:00:00Z`) - Date.parse(`${sendDay}T00:00:00Z`)) / 86_400_000);
  if (deltaDays >= 0 && deltaDays <= 180) return candidate;
  if (deltaDays < 0 && deltaDays >= -180) return candidate;
  const rolled = civilDate(deltaDays > 0 ? sendYear - 1 : sendYear + 1, month, day);
  return rolled;
}

/** Every stale date read in `text`: explicit dates on/before `sendDay` plus same-day urgency words. */
export function findStaleDates(text: string, sendDay: string): StaleDateHit[] {
  if (!isSendDay(sendDay) || !text) return [];
  const sendYear = Number(sendDay.slice(0, 4));
  const hits: StaleDateHit[] = [];
  const stale = (match: string, date: string | null) => {
    if (date && date <= sendDay && !hits.some((hit) => hit.match === match && hit.date === date)) {
      hits.push({ match, date });
    }
  };

  for (const pattern of [ISO_DATE, ISO_SLASH_DATE]) {
    pattern.lastIndex = 0;
    for (let found = pattern.exec(text); found; found = pattern.exec(text)) {
      stale(found[0], civilDate(Number(found[1]), Number(found[2]), Number(found[3])));
    }
  }

  MONTH_NAME_DATE.lastIndex = 0;
  for (let found = MONTH_NAME_DATE.exec(text); found; found = MONTH_NAME_DATE.exec(text)) {
    const dayFirst = found[1] !== undefined;
    const day = Number(dayFirst ? found[1] : found[4]);
    const month = MONTHS[(dayFirst ? found[2] : found[3]).toLowerCase()];
    if (!month) continue;
    const year = found[5] ? Number(found[5]) : null;
    stale(found[0].trim(), year ? civilDate(year, month, day) : resolveYearless(month, day, sendDay, sendYear));
  }

  NUMERIC_DATE.lastIndex = 0;
  for (let found = NUMERIC_DATE.exec(text); found; found = NUMERIC_DATE.exec(text)) {
    const day = Number(found[1]);
    const month = Number(found[2]);
    const year = found[3] ? Number(found[3]) : null;
    stale(found[0], year ? civilDate(year, month, day) : resolveYearless(month, day, sendDay, sendYear));
  }

  SAME_DAY_WORDS.lastIndex = 0;
  for (let found = SAME_DAY_WORDS.exec(text); found; found = SAME_DAY_WORDS.exec(text)) {
    stale(found[0], sendDay);
  }

  return hits;
}

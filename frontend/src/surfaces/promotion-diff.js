/**
 * Word diff for revised copy, and the review feed's three sections.
 *
 * diffWords(before, after) → [{ op: "same" | "add" | "del", text }]
 *   An LCS over word tokens. Each token keeps the whitespace that follows it,
 *   so joining the "same" and "add" texts gives back `after` and joining the
 *   "same" and "del" texts gives back `before` (modulo whitespace inside a
 *   "same" run, which comes from `after`). Adjacent segments with the same op
 *   are merged.
 *
 * changeRatio(segments) → 0..1
 *   Share of words that were added or deleted. Above 0.5 the card shows the
 *   two versions side by side instead of an inline diff.
 *
 * reviewSections(plan, { channel }) → { revised, fresh, waiting }
 *   Each entry is `{ unit, occasion }`, one per unit even when the unit covers
 *   several campaigns.
 *   revised  revised drafts Mira can act on: status draft, a change request
 *            with revisedAt, real copy, and NOT blocked (blocked drafts stay
 *            out of Alexey's queue even after a revision), newest first
 *   fresh    other ready drafts (copy, not blocked), by planned date then time
 *   waiting  changes-requested units, oldest request first
 */

// Past this many LCS cells the diff is not worth computing word by word.
const MAX_CELLS = 4_000_000;

function tokenize(text) {
  const source = String(text ?? "");
  const tokens = source.match(/\S+\s*/g) || [];
  const lead = /^\s+/.exec(source)?.[0];
  if (lead) {
    if (tokens.length) tokens[0] = lead + tokens[0];
    else tokens.push(lead);
  }
  return tokens;
}

const wordOf = (token) => token.trim();

function push(out, op, text) {
  const last = out[out.length - 1];
  if (last && last.op === op) last.text += text;
  else out.push({ op, text });
}

export function diffWords(before, after) {
  const a = tokenize(before);
  const b = tokenize(after);
  const out = [];
  if ((a.length + 1) * (b.length + 1) > MAX_CELLS) {
    if (a.length) push(out, "del", a.join(""));
    if (b.length) push(out, "add", b.join(""));
    return out;
  }
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  // lengths[i * width + j] = LCS length of a[i..] and b[j..]
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        wordOf(a[i]) === wordOf(b[j])
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (wordOf(a[i]) === wordOf(b[j])) {
      push(out, "same", b[j]);
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      push(out, "del", a[i]);
      i += 1;
    } else {
      push(out, "add", b[j]);
      j += 1;
    }
  }
  while (i < n) push(out, "del", a[i++]);
  while (j < m) push(out, "add", b[j++]);
  return out;
}

const wordCount = (text) => (String(text).match(/\S+/g) || []).length;

export function changeRatio(segments) {
  let changed = 0;
  let total = 0;
  for (const segment of segments || []) {
    const words = wordCount(segment.text);
    // A kept word appears in both versions.
    total += segment.op === "same" ? words * 2 : words;
    if (segment.op !== "same") changed += words;
  }
  return total ? changed / total : 0;
}

const hasCopy = (unit) => typeof unit?.body === "string" && Boolean(unit.body.trim());

export function isRevised(unit) {
  return unit?.status === "draft" && Boolean(unit.changeRequest?.revisedAt);
}

export function reviewSections(plan, { channel = "" } = {}) {
  const revised = [];
  const fresh = [];
  const waiting = [];
  const seen = new Set();
  for (const occasion of plan?.occasions || []) {
    for (const unit of occasion.units || []) {
      if (seen.has(unit.id)) continue;
      if (channel && unit.channel !== channel) continue;
      seen.add(unit.id);
      // Blocked drafts never enter the review feed: not as Revised, not as
      // New drafts. A revision does not lift the block; the card's Clear
      // blocker does (and an owner's approval clears it on the way through).
      if (isRevised(unit) && !unit.blockedBy && hasCopy(unit)) revised.push({ unit, occasion });
      else if (unit.status === "draft" && !unit.blockedBy && hasCopy(unit)) fresh.push({ unit, occasion });
      else if (unit.status === "changes-requested") waiting.push({ unit, occasion });
    }
  }
  const byId = (x, y) => String(x.unit.id).localeCompare(String(y.unit.id));
  revised.sort((x, y) => String(y.unit.changeRequest.revisedAt).localeCompare(String(x.unit.changeRequest.revisedAt)) || byId(x, y));
  fresh.sort(
    (x, y) =>
      String(x.unit.plannedDate || "").localeCompare(String(y.unit.plannedDate || "")) ||
      String(x.unit.plannedTime || "").localeCompare(String(y.unit.plannedTime || "")) ||
      byId(x, y),
  );
  waiting.sort((x, y) => String(x.unit.changeRequest?.at || "").localeCompare(String(y.unit.changeRequest?.at || "")) || byId(x, y));
  return { revised, fresh, waiting };
}

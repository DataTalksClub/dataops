/**
 * Carry one post's edit over to its related posts (the Slack, email and
 * Telegram copies of one announcement, promotion-siblings.js). They are
 * different formats, so the edit is never copied wholesale: each changed
 * stretch is found in the related post and replaced there, and a stretch the
 * related post does not contain exactly once is left alone and reported.
 *
 *   applyEdit(before, after, target) -> { text, applied, missed }
 *     `applied` and `missed` count the changed stretches.
 */

/** The changed stretches between two texts, line by line: [{ removed: [...], added: [...], anchor }]. */
function hunks(before, after) {
  const a = before.split("\n");
  const b = after.split("\n");
  // Longest common subsequence table; posts are short.
  const lcs = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
  }
  const out = [];
  let current = null;
  let anchor = null;
  let i = 0;
  let j = 0;
  const close = () => {
    if (current) out.push(current);
    current = null;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      anchor = a[i];
      i += 1;
      j += 1;
    } else if (j < b.length && (i >= a.length || lcs[i][j + 1] >= lcs[i + 1][j])) {
      (current ||= { removed: [], added: [], anchor }).added.push(b[j]);
      j += 1;
    } else {
      (current ||= { removed: [], added: [], anchor }).removed.push(a[i]);
      i += 1;
    }
  }
  close();
  return out;
}

const occurrences = (text, part) => (part ? text.split(part).length - 1 : 0);

/** Narrow a one-line change to the words that changed, so it still applies when the rest of the line differs. */
function narrowed(removed, added) {
  let start = 0;
  while (start < removed.length && removed[start] === added[start]) start += 1;
  let end = 0;
  while (end < removed.length - start && end < added.length - start && removed[removed.length - 1 - end] === added[added.length - 1 - end]) end += 1;
  // Widen to whole words on both sides.
  while (start > 0 && /\S/.test(removed[start - 1])) start -= 1;
  while (end > 0 && /\S/.test(removed[removed.length - end])) end -= 1;
  return { from: removed.slice(start, removed.length - end), to: added.slice(start, added.length - end) };
}

export function applyEdit(before, after, target) {
  let text = String(target ?? "");
  let applied = 0;
  let missed = 0;
  for (const hunk of hunks(String(before ?? ""), String(after ?? ""))) {
    const removed = hunk.removed.join("\n");
    const added = hunk.added.join("\n");
    if (removed.trim() && occurrences(text, removed) === 1) {
      text = text.replace(removed, () => added);
      applied += 1;
      continue;
    }
    if (hunk.removed.length === 1 && hunk.added.length === 1) {
      const { from, to } = narrowed(removed, added);
      if (from.trim() && occurrences(text, from) === 1) {
        text = text.replace(from, () => to);
        applied += 1;
        continue;
      }
    }
    if (!removed && hunk.anchor?.trim() && occurrences(text, hunk.anchor) === 1) {
      text = text.replace(hunk.anchor, () => `${hunk.anchor}\n${added}`);
      applied += 1;
      continue;
    }
    if (!removed.trim() && !added.trim()) continue;
    missed += 1;
  }
  return { text, applied, missed };
}

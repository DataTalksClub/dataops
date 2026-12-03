/**
 * Side-by-side version diff for the Content queue (promotion.js).
 *
 * diffWords(before, after) -> [{ op: "same" | "add" | "del", text }]
 *   An LCS over word tokens. Each token keeps the whitespace that follows it,
 *   so joining the "same" and "add" texts gives back `after` and joining the
 *   "same" and "del" texts gives back `before` (modulo whitespace inside a
 *   "same" run, which comes from `after`). Adjacent segments with the same op
 *   are merged.
 *
 * alignParagraphs(before, after) -> [{ left, right, same }]
 *   Paragraph rows: unchanged paragraphs anchor the alignment, the paragraphs
 *   between two anchors pair up in order. `left` or `right` is null when a
 *   paragraph was added or removed.
 *
 * createVersionDiff(doc, older, newer, label) -> HTMLElement `div.promo-diff`
 *   A one-line summary, then a two-column grid: headers "v2 · …" / "v3 · …",
 *   unchanged paragraphs in full (muted), changed paragraphs with removed
 *   words tinted on the left and added words on the right. `older`/`newer`
 *   are versions `{ n, body }`; `label(version)` names a version.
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

/** LCS edit script over two arrays: ["same", i, j] | ["del", i] | ["add", j]. */
function lcs(a, b, key) {
  const n = a.length;
  const m = b.length;
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        key(a[i]) === key(b[j])
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (key(a[i]) === key(b[j])) ops.push(["same", i++, j++]);
    else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) ops.push(["del", i++]);
    else ops.push(["add", null, j++]);
  }
  while (i < n) ops.push(["del", i++]);
  while (j < m) ops.push(["add", null, j++]);
  return ops;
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
  for (const [op, i, j] of lcs(a, b, wordOf)) push(out, op, op === "del" ? a[i] : b[j]);
  return out;
}

const paragraphs = (text) =>
  String(text ?? "")
    .split(/\n\s*\n/)
    .map((part) => part.trim())
    .filter(Boolean);

export function alignParagraphs(before, after) {
  const a = paragraphs(before);
  const b = paragraphs(after);
  const rows = [];
  let left = [];
  let right = [];
  const flush = () => {
    for (let k = 0; k < Math.max(left.length, right.length); k += 1) {
      rows.push({ left: left[k] ?? null, right: right[k] ?? null, same: false });
    }
    left = [];
    right = [];
  };
  for (const [op, i, j] of lcs(a, b, (p) => p)) {
    if (op === "same") {
      flush();
      rows.push({ left: a[i], right: b[j], same: true });
    } else if (op === "del") left.push(a[i]);
    else right.push(b[j]);
  }
  flush();
  return rows;
}

const wordCount = (text) => (String(text).match(/\S+/g) || []).length;
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

function cell(doc, className, version) {
  const node = doc.createElement("div");
  node.className = className;
  if (version) node.dataset.v = version;
  return node;
}

function mark(doc, tag, text) {
  const node = doc.createElement(tag);
  node.textContent = text;
  return node;
}

export function createVersionDiff(doc, older, newer, label = (v) => `v${v.n}`) {
  const wrap = cell(doc, "promo-diff");
  const grid = cell(doc, "promo-diff__grid");
  const head = (text, extra) => {
    const node = cell(doc, `promo-diff__head${extra}`);
    node.textContent = text;
    return node;
  };
  grid.append(head(`v${older.n} · ${label(older)}`, ""), head(`v${newer.n} · ${label(newer)}`, " promo-diff__head--after"));
  const oldTag = `v${older.n}`;
  const newTag = `v${newer.n}`;
  let rewritten = 0;
  let removed = 0;
  let added = 0;
  let same = 0;
  let out = 0;
  let inWords = 0;
  for (const row of alignParagraphs(older.body, newer.body)) {
    if (row.same) {
      same += 1;
      const l = cell(doc, "promo-diff__p promo-diff__p--same");
      l.textContent = row.left;
      const r = cell(doc, "promo-diff__p promo-diff__p--same promo-diff__p--dup");
      r.textContent = row.right;
      grid.append(l, r);
      continue;
    }
    const l = cell(doc, row.left == null ? "promo-diff__p promo-diff__p--none promo-diff__p--dup" : "promo-diff__p promo-diff__p--old", row.left == null ? "" : oldTag);
    const r = cell(doc, row.right == null ? "promo-diff__p promo-diff__p--none promo-diff__p--dup" : "promo-diff__p promo-diff__p--new", row.right == null ? "" : newTag);
    if (row.left != null && row.right != null) {
      rewritten += 1;
      for (const segment of diffWords(row.left, row.right)) {
        if (segment.op === "same") {
          l.append(segment.text);
          r.append(segment.text);
        } else if (segment.op === "del") {
          l.append(mark(doc, "del", segment.text));
          out += wordCount(segment.text);
        } else {
          r.append(mark(doc, "ins", segment.text));
          inWords += wordCount(segment.text);
        }
      }
    } else if (row.left != null) {
      removed += 1;
      out += wordCount(row.left);
      l.append(mark(doc, "del", row.left));
    } else {
      added += 1;
      inWords += wordCount(row.right);
      r.append(mark(doc, "ins", row.right));
    }
    grid.append(l, r);
  }
  const bits = [];
  if (rewritten) bits.push(`${plural(rewritten, "paragraph")} rewritten`);
  if (removed) bits.push(`${removed} removed`);
  if (added) bits.push(`${added} added`);
  if (same) bits.push(`${same} unchanged`);
  const summary = cell(doc, "promo-diff__summary");
  summary.textContent = (bits.length ? bits.join(", ") : "No changes")
    + (out + inWords ? ` · ${plural(out, "word")} out, ${inWords} in` : "");
  wrap.append(summary, grid);
  return wrap;
}

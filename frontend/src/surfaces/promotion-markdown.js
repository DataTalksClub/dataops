/**
 * Markdown in a post for a platform that shows it as typed (LinkedIn, X).
 * Email renders HTML and Slack has its own mrkdwn, so those are exempt, and
 * so are long-form pieces rendered as documents.
 *
 *   detectMarkdown(text) -> [{ kind, start, end }] sorted, non-overlapping
 *     kind: 'link' [text](url) · 'bold' **x** / __x__ · 'italic' *x* (only
 *     clear emphasis: no space inside the stars, no word character outside)
 *     · 'heading' the "# " at a line start · 'code' `x` or a ``` fence line
 *     · 'list' a "* " / "+ " marker at a line start (soft: it reads oddly
 *     but is not broken). "- " lists are left alone: a dash reads fine as
 *     typed and is common in posts.
 *   markdownSummary(spans) -> "4 links, 2 bold" (soft list markers last), or "".
 *   splitByMarkdown(text, spans) -> [{ text, span|null }] covering the text.
 */

const RULES = [
  ["code", /^[ \t]*```.*$/gm],
  ["code", /`[^`\n]+`/g],
  ["link", /(?<!@)\[[^\]\n]+\]\((?!urn:)[^)\s]+\)/g],
  ["heading", /^#{1,6}[ \t]+(?=\S)/gm],
  ["bold", /\*\*(?=\S)[^*\n]+?(?<=\S)\*\*/g],
  ["bold", /(?<!\w)__(?=\S)[^_\n]*\s[^_\n]*?(?<=\S)__(?!\w)/g],
  ["italic", /(?<![*\w])\*(?=[^\s*])[^*\n]+?(?<=[^\s*])\*(?![*\w])/g],
  ["list", /^[ \t]*[*+][ \t]+(?=\S)/gm],
];

export function detectMarkdown(text) {
  const value = String(text ?? "");
  const spans = [];
  for (const [kind, pattern] of RULES) {
    for (const match of value.matchAll(pattern)) {
      const start = match.index;
      const end = start + match[0].length;
      if (end > start && !spans.some((span) => start < span.end && end > span.start)) spans.push({ kind, start, end });
    }
  }
  return spans.sort((a, b) => a.start - b.start);
}

const NAMES = {
  link: ["link", "links"],
  bold: ["bold", "bold"],
  italic: ["italic", "italic"],
  heading: ["heading", "headings"],
  code: ["code", "code"],
  list: ["list marker", "list markers"],
};

export function markdownSummary(spans = []) {
  const counts = new Map();
  for (const span of spans) counts.set(span.kind, (counts.get(span.kind) || 0) + 1);
  return Object.keys(NAMES)
    .filter((kind) => counts.has(kind))
    .map((kind) => `${counts.get(kind)} ${NAMES[kind][counts.get(kind) === 1 ? 0 : 1]}`)
    .join(", ");
}

/** Only soft findings (list markers): worth a word, not a warning. */
export function onlySoft(spans = []) {
  return spans.length > 0 && spans.every((span) => span.kind === "list");
}

export function splitByMarkdown(text, spans = []) {
  const value = String(text ?? "");
  const pieces = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) pieces.push({ text: value.slice(cursor, span.start), span: null });
    pieces.push({ text: value.slice(span.start, span.end), span });
    cursor = span.end;
  }
  if (cursor < value.length) pieces.push({ text: value.slice(cursor), span: null });
  return pieces;
}

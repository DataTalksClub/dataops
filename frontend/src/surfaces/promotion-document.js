/**
 * The generic card for long-form pieces (a LinkedIn article, a blog or
 * Substack post): not a fake platform replica but a calm document view, the
 * title as a heading and the body rendered as markdown so it reads like the
 * finished piece. Text only ever lands in text nodes.
 *
 *   renderDocument(doc, { title, body, label, textNode }) -> div.promo-post.promo-doc
 *     `textNode` replaces the rendered body (the in-place editor).
 *   markdownBody(doc, body) -> div.promo-post__text.promo-doc__body
 *     Headings (#), paragraphs, "-"/"*"/"1." lists, ``` fences, and inline
 *     [links](url), **bold**, *italic*, `code`, bare URLs and [PLACEHOLDERS].
 *     The whole body is one text block, so an inline comment can span
 *     paragraphs.
 */
import { postTokenNode, tokenizeBody } from "./promotion-preview.js";

const INLINE = /\[([^\]\n]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)|\*\*(?=\S)([^*\n]+?)\*\*|__(?=\S)([^_\n]+?)__|(?<![*\w])\*(?=[^\s*])([^*\n]+?)\*(?![*\w])|`([^`\n]+)`/g;

function el(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function plain(documentRef, parent, text) {
  for (const token of tokenizeBody(text)) parent.append(postTokenNode(documentRef, token, { shortLinks: false }));
}

/** Inline markdown into `parent`. */
export function inlineMarkdown(documentRef, parent, text) {
  let cursor = 0;
  for (const match of String(text).matchAll(INLINE)) {
    if (match.index > cursor) plain(documentRef, parent, text.slice(cursor, match.index));
    if (match[1]) {
      const link = el(documentRef, "a", "promo-post__link");
      link.setAttribute("href", match[2]);
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener");
      inlineMarkdown(documentRef, link, match[1]);
      parent.append(link);
    } else if (match[3] || match[4]) {
      const strong = el(documentRef, "strong");
      inlineMarkdown(documentRef, strong, match[3] || match[4]);
      parent.append(strong);
    } else if (match[5]) {
      const em = el(documentRef, "em");
      inlineMarkdown(documentRef, em, match[5]);
      parent.append(em);
    } else {
      parent.append(el(documentRef, "code", "", match[6]));
    }
    cursor = match.index + match[0].length;
  }
  if (cursor < text.length) plain(documentRef, parent, text.slice(cursor));
}

const HEADING = /^(#{1,6})[ \t]+(.+)$/;
const BULLET = /^[ \t]*[-*+][ \t]+(.*)$/;
const NUMBERED = /^[ \t]*\d+[.)][ \t]+(.*)$/;

export function markdownBody(documentRef, body) {
  const root = el(documentRef, "div", "promo-post__text promo-doc__body");
  const lines = String(body ?? "").replace(/\r\n?/g, "\n").split("\n");
  let paragraph = [];
  let list = null;
  const flush = () => {
    if (paragraph.length) {
      const p = el(documentRef, "p");
      inlineMarkdown(documentRef, p, paragraph.join("\n"));
      root.append(p);
    }
    paragraph = [];
    list = null;
  };
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^[ \t]*```/.test(line)) {
      flush();
      const code = [];
      while (index + 1 < lines.length && !/^[ \t]*```/.test(lines[index + 1])) code.push(lines[(index += 1)]);
      index += 1;
      root.append(el(documentRef, "pre", "", code.join("\n")));
      continue;
    }
    const heading = HEADING.exec(line);
    const bullet = BULLET.exec(line);
    const numbered = !bullet && NUMBERED.exec(line);
    if (!line.trim()) {
      flush();
    } else if (heading) {
      flush();
      const h = el(documentRef, `h${Math.min(heading[1].length + 2, 6)}`);
      inlineMarkdown(documentRef, h, heading[2]);
      root.append(h);
    } else if (bullet || numbered) {
      const tag = bullet ? "ul" : "ol";
      if (paragraph.length) flush();
      if (!list || list.tagName.toLowerCase() !== tag) {
        list = el(documentRef, tag);
        root.append(list);
      }
      const item = el(documentRef, "li");
      inlineMarkdown(documentRef, item, (bullet || numbered)[1]);
      list.append(item);
    } else {
      if (list) list = null;
      paragraph.push(line);
    }
  }
  flush();
  return root;
}

export function renderDocument(documentRef, { title, body, label, textNode = null }) {
  const post = el(documentRef, "div", "promo-post promo-doc");
  post.setAttribute("aria-label", label || "Document");
  // A body that opens with the title repeats it: show it once, as the heading.
  const text = String(body ?? "");
  const first = /^\s*(?:#{1,6}[ \t]+)?(.+)\n*/.exec(text);
  const shown = first && title && first[1].trim() === String(title).trim() ? text.slice(first[0].length) : text;
  post.append(el(documentRef, "h3", "promo-doc__title", title || "(untitled)"), textNode || markdownBody(documentRef, shown));
  return post;
}

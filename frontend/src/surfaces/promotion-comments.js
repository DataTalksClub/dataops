/**
 * Inline comments on the Content queue card, like Google Docs: select a
 * piece of the post text, press the floating "Comment" button (or C), and
 * the quote lands in the Request changes composer with its own note line.
 *
 *   formatRequestBody(quotes, note) -> string
 *     The change request Mira reads: per quote a "> quoted text" block
 *     (every line prefixed) with its note under it, then the general note.
 *   quoteChipText(text, max) -> “first words of the quote…”
 *   quoteFromSelection(documentRef, selection, stage)
 *     -> { block, start, end, text } | null: the selection as character
 *     offsets inside one `.promo-post__text` block of the card (blocks are
 *     numbered in document order: one per tweet in an X thread). The
 *     "…more" button's text is not counted, so the offsets survive a
 *     repaint whether or not the post is folded.
 *   markQuotes(documentRef, stage, quotes)
 *     Wraps each pending quote's range in `mark.promo-quote`, unfolding the
 *     text first when the quote reaches past the fold.
 *   createQuoteButton(documentRef, { findStage, onQuote, reserveBottom })
 *     -> { element, current(), update(), hide() }: the floating button.
 *     It follows the selection; on touch screens it sits under the
 *     selection so the native selection menu above keeps its place, and
 *     above the bottom `reserveBottom()` pixels (the phone's pinned bar).
 */

const TEXT_NODE = 3;
const TEXT_BLOCK = ".promo-post__text";

export function formatRequestBody(quotes = [], note = "") {
  const parts = [];
  for (const quote of quotes) {
    const text = String(quote?.text ?? "").trim();
    if (!text) continue;
    const lines = text.split("\n").map((line) => (line.trim() ? `> ${line.trimEnd()}` : ">"));
    const comment = String(quote.note ?? "").trim();
    parts.push(comment ? `${lines.join("\n")}\n${comment}` : lines.join("\n"));
  }
  const general = String(note ?? "").trim();
  if (general) parts.push(general);
  return parts.join("\n\n");
}

export function quoteChipText(text, max = 48) {
  const flat = String(text ?? "").replace(/\s+/g, " ").trim();
  if (flat.length <= max) return `“${flat}”`;
  const cut = flat.lastIndexOf(" ", max - 1);
  return `“${flat.slice(0, cut > max / 2 ? cut : max - 1).trimEnd()}…”`;
}

function textNodes(block) {
  const nodes = [];
  const walk = (node) => {
    for (const child of node.childNodes || []) {
      if (child.nodeType === TEXT_NODE) nodes.push(child);
      else if (!child.classList?.contains("promo-post__more")) walk(child);
    }
  };
  walk(block);
  return nodes;
}

/** The character offset of the boundary point (container, offset) inside `block`. */
function offsetIn(documentRef, block, container, offset) {
  let position = 0;
  const point = documentRef.createRange();
  point.setStart(container, offset);
  point.collapse(true);
  for (const node of textNodes(block)) {
    if (node === container) return position + offset;
    if (point.comparePoint(node, 0) > 0) return position;
    position += node.data.length;
  }
  return position;
}

export function quoteFromSelection(documentRef, selection, stage) {
  if (!selection || !stage || selection.isCollapsed || !selection.rangeCount) return null;
  const range = selection.getRangeAt(0);
  const blockOf = (node) => (node?.nodeType === TEXT_NODE ? node.parentElement : node)?.closest?.(TEXT_BLOCK);
  const block = blockOf(range.startContainer);
  if (!block || block !== blockOf(range.endContainer) || !stage.contains(block)) return null;
  const full = textNodes(block).map((node) => node.data).join("");
  let start = offsetIn(documentRef, block, range.startContainer, range.startOffset);
  let end = offsetIn(documentRef, block, range.endContainer, range.endOffset);
  while (start < end && /\s/.test(full[start])) start += 1;
  while (end > start && /\s/.test(full[end - 1])) end -= 1;
  if (end <= start) return null;
  const blocks = [...stage.querySelectorAll(TEXT_BLOCK)];
  return { block: blocks.indexOf(block), start, end, text: full.slice(start, end) };
}

function markRange(documentRef, block, start, end) {
  let position = 0;
  for (const node of textNodes(block)) {
    const length = node.data.length;
    const from = Math.max(start, position);
    const to = Math.min(end, position + length);
    if (from < to) {
      let target = node;
      if (to < position + length) target.splitText(to - position);
      if (from > position) target = target.splitText(from - position);
      const mark = documentRef.createElement("mark");
      mark.className = "promo-quote";
      target.parentNode.insertBefore(mark, target);
      mark.append(target);
    }
    position += length;
  }
}

export function markQuotes(documentRef, stage, quotes = []) {
  if (!stage || !quotes.length) return;
  const blocks = [...stage.querySelectorAll(TEXT_BLOCK)];
  for (const quote of quotes) {
    const block = blocks[quote.block];
    if (!block) continue;
    const shown = textNodes(block).reduce((total, node) => total + node.data.length, 0);
    if (quote.end > shown) block.querySelector(".promo-post__more")?.click();
    markRange(documentRef, block, quote.start, quote.end);
  }
}

const COMMENT_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" '
  + 'stroke-linejoin="round" aria-hidden="true"><path d="M4 5h16v11H9l-5 4z"/><path d="M8 9h8M8 12h5"/></svg>';
const GAP = 8;
// Room for the native selection handles under the text on touch screens.
const TOUCH_GAP = 32;

export function createQuoteButton(documentRef, { findStage, onQuote, reserveBottom }) {
  const view = documentRef.defaultView || globalThis;
  const button = documentRef.createElement("button");
  button.type = "button";
  button.className = "dk-button dk-button--sm dk-button--secondary promo-quote-btn";
  button.innerHTML = COMMENT_ICON;
  button.append("Comment");
  button.title = "Comment on the selected text (C)";
  button.hidden = true;
  let quote = null;
  let pressing = false;

  const coarse = () => Boolean(view.matchMedia?.("(pointer: coarse)").matches);
  const hide = () => {
    quote = null;
    button.hidden = true;
  };
  const update = () => {
    if (pressing) return;
    const selection = view.getSelection?.();
    quote = quoteFromSelection(documentRef, selection, findStage());
    if (!quote) {
      button.hidden = true;
      return;
    }
    const range = selection.getRangeAt(0);
    const rects = [...range.getClientRects()].filter((rect) => rect.width || rect.height);
    const box = range.getBoundingClientRect();
    button.hidden = false;
    const width = button.offsetWidth || 96;
    const height = button.offsetHeight || 28;
    const maxLeft = (view.innerWidth || 1024) - width - GAP;
    let top;
    let left;
    if (coarse()) {
      // Under the selection: the native copy/paste menu owns the space above it.
      // Never under the pinned bottom bar: then it sits just above the bar.
      top = Math.min(box.bottom + TOUCH_GAP, (view.innerHeight || 800) - (reserveBottom?.() || 0) - height - GAP);
      left = box.left + box.width / 2 - width / 2;
    } else {
      // Just above the end of the selection, where the pointer let go.
      const last = rects.at(-1) || box;
      top = last.top - height - GAP;
      left = last.right - width / 2;
      if (top < GAP) top = last.bottom + GAP;
    }
    button.style.top = `${Math.round(top)}px`;
    button.style.left = `${Math.round(Math.max(GAP, Math.min(left, maxLeft)))}px`;
  };

  let frame = 0;
  const schedule = () => {
    if (frame) return;
    frame = (view.requestAnimationFrame || ((fn) => setTimeout(fn, 16)))(() => {
      frame = 0;
      update();
    });
  };
  documentRef.addEventListener("selectionchange", schedule);
  view.addEventListener?.("scroll", () => !button.hidden && schedule(), true);
  view.addEventListener?.("resize", () => !button.hidden && schedule());
  // Keep the selection (and the quote) alive while the button is pressed.
  const press = (event) => {
    event.preventDefault();
    pressing = true;
  };
  button.addEventListener("pointerdown", press);
  button.addEventListener("mousedown", press);
  // A press that ends off the button (no click) must not freeze it.
  view.addEventListener?.("pointerup", () => setTimeout(() => { pressing = false; }, 0));
  button.addEventListener("click", () => {
    pressing = false;
    const picked = quote;
    if (!picked) return;
    view.getSelection?.()?.removeAllRanges?.();
    hide();
    onQuote(picked);
  });

  return { element: button, current: () => quote, update, hide };
}

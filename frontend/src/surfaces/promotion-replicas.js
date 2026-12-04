/**
 * Replicas of the two Typefully platforms beyond LinkedIn and X, for the
 * Content queue desk (promotion-preview.js createPostCard):
 *
 *   renderThreads(doc, unit, posts, { textNodes })  a Threads post, or a thread of
 *     posts joined by the connector line; `textNodes[i]` replaces post i's text
 *     (the composer's textareas)
 *   renderSubstackNote(doc, unit, text, { textNode })  a Substack note
 *
 * Text is inserted as text nodes only, never as HTML.
 */
import { avatarFor, personFor, postText } from "./promotion-preview.js";

const SVG_NS = "http://www.w3.org/2000/svg";

/** Outline action icons, 24px grid, drawn with the platform marks' stroke. */
const ICONS = {
  heart: "M12 20s-7.5-4.4-7.5-10A4.25 4.25 0 0 1 12 7.6 4.25 4.25 0 0 1 19.5 10c0 5.6-7.5 10-7.5 10z",
  comment: "M20 11.5a8 7.5 0 0 1-11.6 6.7L4 19.5l1.4-3.8A8 7.5 0 1 1 20 11.5z",
  repost: "M7 6.5h9.5a2 2 0 0 1 2 2V12M17 17.5H7.5a2 2 0 0 1-2-2V12M15.5 4l2.5 2.5L15.5 9M8.5 20 6 17.5 8.5 15",
  share: "M20.5 3.5 10 14M20.5 3.5 14 20.5l-4-6.5-6.5-4z",
};

function el(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(documentRef, name) {
  const root = documentRef.createElementNS(SVG_NS, "svg");
  root.setAttribute("viewBox", "0 0 24 24");
  root.setAttribute("aria-hidden", "true");
  root.setAttribute("focusable", "false");
  root.setAttribute("class", "promo-ics");
  const path = documentRef.createElementNS(SVG_NS, "path");
  path.setAttribute("d", ICONS[name]);
  root.append(path);
  return root;
}

function actions(documentRef, className, items) {
  const row = el(documentRef, "div", className);
  for (const [name, count] of items) {
    const action = el(documentRef, "span", "promo-replica__action");
    action.append(icon(documentRef, name));
    if (count) action.append(documentRef.createTextNode(count));
    row.append(action);
  }
  return row;
}

/** The account's Threads username (Alexey's is algrigorx), or its X handle in lower case. */
function username(unit) {
  const person = personFor(unit);
  return person.threads || (person.handle || person.name).replace(/^@/, "").toLowerCase();
}

/** A Threads post, or a thread of posts joined by the connector line. */
export function renderThreads(documentRef, unit, posts, { textNodes = null } = {}) {
  const list = posts.length ? posts : [""];
  const post = el(documentRef, "div", `promo-post promo-threads${list.length > 1 ? " promo-threads--thread" : ""}`);
  post.setAttribute("aria-label", list.length > 1 ? `Threads thread, ${list.length} posts` : "Threads post");
  list.forEach((text, index) => {
    const item = el(documentRef, "article", "promo-threads__post");
    const side = el(documentRef, "div", "promo-threads__side");
    side.append(avatarFor(documentRef, unit));
    if (index < list.length - 1) side.append(el(documentRef, "span", "promo-threads__line"));
    const main = el(documentRef, "div", "promo-threads__main");
    const head = el(documentRef, "div", "promo-threads__head");
    head.append(el(documentRef, "b", "", username(unit)), el(documentRef, "span", "promo-threads__time", index ? "" : "2h"));
    main.append(
      head,
      textNodes?.[index] || postText(documentRef, text, { block: true, shortLinks: true, markdown: "Threads" }),
      actions(documentRef, "promo-threads__foot", [["heart", index ? "" : "24"], ["comment", index ? "" : "3"], ["repost", ""], ["share", ""]]),
    );
    item.append(side, main);
    post.append(item);
  });
  return post;
}

/** A Substack note. */
export function renderSubstackNote(documentRef, unit, text, { textNode = null } = {}) {
  const person = personFor(unit);
  const post = el(documentRef, "div", "promo-post promo-substack");
  post.setAttribute("aria-label", "Substack note");
  const head = el(documentRef, "div", "promo-substack__head");
  const who = el(documentRef, "div", "promo-substack__who");
  who.append(el(documentRef, "b", "", person.name), el(documentRef, "span", "promo-substack__time", "2h"));
  head.append(avatarFor(documentRef, unit), who);
  post.append(
    head,
    textNode || postText(documentRef, text, { block: true, markdown: "Substack" }),
    actions(documentRef, "promo-substack__foot", [["heart", "18"], ["comment", "2"], ["repost", ""], ["share", ""]]),
  );
  return post;
}

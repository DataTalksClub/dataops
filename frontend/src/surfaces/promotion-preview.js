/**
 * API (agreed with the Content queue desk, promotion.js). Body text is only
 * ever inserted as text nodes, never as HTML.
 *
 * promotion-preview.js
 *   platformsFor(unit) -> [[platform, label], ...] in tab order, where
 *     platform is 'li' | 'x' | 'mail' | 'chat'. A *-social channel gives
 *     [['li','LinkedIn'],['x','X']]; *-linkedin [['li','LinkedIn']];
 *     *-x [['x','X']]; newsletters/email [['mail','Email']]; dtc-slack
 *     [['chat','Slack']]; telegram [['chat','Telegram']]; anything else
 *     [['chat', <channel label>]].
 *   createPostCard(doc, unit, { platform, collapsed = true, version })
 *     -> HTMLElement `div.promo-stage[data-platform]`: a flex row holding
 *     one faithful platform replica (LinkedIn post, X post or thread,
 *     Slack message, Gmail reading view). LinkedIn/X are 560px wide, mail
 *     and chat fill the width. `version: {body}` renders that version's
 *     body instead of unit.body. `collapsed` cuts the text where the feed
 *     does (LinkedIn ~3 lines/210 chars, a single long X post at 280) with
 *     a clickable "…more" / "Show more" that expands in place. The desk
 *     prepends its version rail into the returned element (it is a flex
 *     row, items aligned to the top), so the rail hugs the card's left edge.
 *   foldsAt(unit, platform, version?) -> boolean: whether the collapsed
 *     view hides anything (drives the "Show collapsed" checkbox).
 *   countIssues(doc, unit, platform, version?) -> HTMLElement | null: the
 *     quiet bottom note ("333 / 280 · long post, needs Premium",
 *     "Fill before it goes out: [CODE]"), only when there is a problem.
 *   platformLogo(doc, kind, { small } = {}) -> `svg.promo-plogo` for
 *     'li' | 'x' | 'mail' | 'chat' (tabs and queue marks; currentColor).
 *   postSections(body) -> { li, x: [...] }: the outgoing text per platform.
 *   splitSocialBody, xCharacterCount, tokenizeBody (now also LinkedIn
 *     `@[Name](urn:li:…)` mentions), isVariantHeading: text helpers.
 *
 * promotion-composer.js (in-place editors)
 *   createDraft(unit, version?) -> { li: string, x: string[] }: one shared
 *     draft per post; keep it while the user switches LinkedIn/X tabs.
 *   composeBody(unit, draft) -> string: the body Save writes. A social set
 *     is recomposed with "LinkedIn" / "X" / "X thread N" sections as Mira
 *     writes them (one section when LinkedIn and a single tweet agree).
 *   createEditor(doc, unit, { platform, draft, onSubmit, onCancel })
 *     -> { element, getBody(), focus() }. `element` is a stage built like
 *     createPostCard's (same chrome and size) with only the text replaced
 *     by editors: LinkedIn a textarea with identical metrics and an
 *     "n / 3,000" count in the reactions row; X the thread composer (one
 *     textarea per post, character ring, × remove, "+ Add post"); mail
 *     and chat a textarea in place of the body. Swap the card for it;
 *     typing writes into `draft`. Esc calls onCancel, Cmd/Ctrl+Enter
 *     calls onSubmit(body); keydown inside does not bubble to page
 *     shortcuts. The desk focuses it with focus() once it is mounted.
 *   promotion-composer.js is not in backend/src/docs/frontend-assets.json
 *   yet: an unreachable manifest module fails the deploy, so its entry lands
 *   in the same commit as its first importer (promotion-unit-card.js).
 */

import { AVATAR_ALEXEY, AVATAR_DTC } from "./promotion-avatars.js";
import { GMAIL_ICONS, LI_ICONS, LOGOS, X_ICONS } from "./promotion-icons.js";
import { detectMarkdown, markdownSummary, onlySoft, splitByMarkdown } from "./promotion-markdown.js";
import { renderDocument } from "./promotion-document.js";
import { SHORT_PLATFORMS } from "./promotion-video-card.js";

/** X's post limit; a URL counts as 23 characters however long it is. */
export const X_LIMIT = 280;
const X_URL_WEIGHT = 23;
/** Roughly where LinkedIn collapses a post behind "…see more". */
export const LINKEDIN_FOLD_CHARS = 210;

const TOKEN_PATTERN =
  /(https?:\/\/[^\s<>"'`]+)|(\[[A-Z0-9_ -]+\]|\{\{[^}]+\}\})|(@\[([^\]]+)\]\(urn:li:[^)]+\))/g;
const URL_TRAILING = ".,;:!?'\")]}";

/** Trim sentence punctuation off a matched URL; keep a ")" that closes a "(" inside it. */
function trimUrl(url) {
  let end = url.length;
  while (end > 0 && URL_TRAILING.includes(url[end - 1])) {
    const candidate = url.slice(0, end);
    const opens = candidate.split("(").length - 1;
    const closes = candidate.split(")").length - 1;
    if (url[end - 1] === ")" && opens >= closes) break;
    end -= 1;
  }
  return url.slice(0, end);
}

/**
 * Split body text into text, link, placeholder and LinkedIn mention
 * (`@[Name](urn:li:…)`, with `name`) tokens. Concatenating the
 * tokens' `text` reproduces the body exactly.
 */
export function tokenizeBody(body) {
  const text = String(body ?? "");
  const tokens = [];
  let cursor = 0;
  const push = (type, start, end) => {
    if (end > start) tokens.push({ type, text: text.slice(start, end), start, end });
  };
  for (const match of text.matchAll(TOKEN_PATTERN)) {
    const start = match.index;
    const raw = match[1] ? trimUrl(match[1]) : match[2] || match[3];
    if (!raw) continue;
    push("text", cursor, start);
    push(match[1] ? "link" : match[2] ? "placeholder" : "mention", start, start + raw.length);
    if (match[3]) tokens[tokens.length - 1].name = match[4];
    cursor = start + raw.length;
  }
  push("text", cursor, text.length);
  return tokens;
}

/** Characters X counts against the limit: code points, each URL at 23, a mention as "@name". */
export function xCharacterCount(body) {
  return tokenizeBody(body).reduce(
    (total, token) =>
      total +
      (token.type === "link"
        ? X_URL_WEIGHT
        : token.type === "mention"
          ? Array.from(token.name).length + 1
          : Array.from(token.text).length),
    0,
  );
}

/**
 * Offset where LinkedIn's "…see more" fold falls: just after the last
 * whitespace at or before the fold length, or null when the post is short
 * enough to show in full.
 */
export function linkedInFoldIndex(body) {
  const text = String(body ?? "");
  if (text.length <= LINKEDIN_FOLD_CHARS) return null;
  for (let index = LINKEDIN_FOLD_CHARS; index > 0; index -= 1) {
    if (/\s/.test(text[index - 1])) return index;
  }
  const code = text.charCodeAt(LINKEDIN_FOLD_CHARS - 1);
  return code >= 0xd800 && code <= 0xdbff ? LINKEDIN_FOLD_CHARS - 1 : LINKEDIN_FOLD_CHARS;
}

// A Typefully set carries every platform's variant in one body, each under a
// short heading line: "LinkedIn", "X", "Threads", "Substack", optionally
// qualified ("X thread 1", "X 1/3", "X reminder 1/2", "LinkedIn (day-of
// reminder)"). The heading is not the copy.
const VARIANT_PLATFORMS = {
  linkedin: "linkedin",
  x: "x",
  twitter: "x",
  threads: "threads",
  substack: "substack",
  bluesky: "bluesky",
  mastodon: "mastodon",
};
const VARIANT_HEADING =
  /^(linkedin|x|twitter|threads|substack|bluesky|mastodon)(?:\s+(?:thread|post|tweet|reminder))?(?:\s+\d+(?:\s*\/\s*\d+)?)?(?:\s*\([^()\n]{1,40}\))?\s*:?$/i;
// A tweet in a single-heading X thread ends with its "2/4" counter line.
const THREAD_COUNTER = /^\d+\s*\/\s*\d+$/;

/** The platform a variant heading line names ("x", "linkedin", …), or null. */
export function variantHeadingPlatform(line) {
  const match = VARIANT_HEADING.exec(String(line ?? "").trim());
  return match ? VARIANT_PLATFORMS[match[1].toLowerCase()] : null;
}

export function isVariantHeading(line) {
  return variantHeadingPlatform(line) !== null;
}

function splitThread(content) {
  const posts = [];
  let current = [];
  const flush = () => {
    const post = current.join("\n").trim();
    if (post) posts.push(post);
    current = [];
  };
  for (const line of content.split("\n")) {
    current.push(line);
    if (THREAD_COUNTER.test(line.trim())) flush();
  }
  flush();
  return posts;
}

/**
 * Split a Typefully set body into per-platform outgoing text.
 * → { xPosts: string[], linkedin: string | null, hasVariants }
 * xPosts holds one entry per tweet: each X heading starts a tweet, and inside
 * one X section a "n/m" counter line ends a tweet. Headings and surrounding
 * blank lines are stripped; other platforms' variants (Threads, Substack) are
 * dropped. A platform the set does not carry is empty (or null). Without
 * any X or LinkedIn heading the whole body stands for both platforms and
 * hasVariants is false.
 */
export function splitSocialBody(body) {
  const text = String(body ?? "");
  const sections = [];
  let current = null;
  for (const line of text.split("\n")) {
    const platform = variantHeadingPlatform(line);
    if (platform) {
      current = { platform, lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    }
  }
  const xPosts = [];
  const linkedInParts = [];
  for (const section of sections) {
    const content = section.lines.join("\n").trim();
    if (section.platform === "x") xPosts.push(...splitThread(content));
    if (section.platform === "linkedin" && content) linkedInParts.push(content);
  }
  const hasVariants = sections.some((section) => section.platform === "x" || section.platform === "linkedin");
  if (!hasVariants) return { xPosts: [text], linkedin: text, hasVariants: false };
  return { xPosts, linkedin: linkedInParts.length ? linkedInParts.join("\n\n") : null, hasVariants: true };
}

// ---------------------------------------------------------------------------
// Post cards: faithful platform replicas for the Content queue desk.
// ---------------------------------------------------------------------------

const SVG_NS = "http://www.w3.org/2000/svg";

/** What each channel publishes as, who posts it, and the label a chat tab uses. */
const CHANNEL_META = {
  "alexey-social": { kind: "social", who: "alexey" },
  "dtc-social": { kind: "social", who: "dtc" },
  "alexey-x": { kind: "x", who: "alexey" },
  "dtc-x": { kind: "x", who: "dtc" },
  "alexey-linkedin": { kind: "li", who: "alexey" },
  "dtc-linkedin": { kind: "li", who: "dtc" },
  "alexey-substack": { kind: "mail", who: "alexey" },
  "dtc-newsletter": { kind: "mail", who: "dtc" },
  "aishl-newsletter": { kind: "mail", who: "aishl" },
  "maven-broadcast": { kind: "mail", who: "maven" },
  email: { kind: "mail", who: "alexey" },
  "dtc-slack": { kind: "chat", who: "alexey", label: "Slack" },
  telegram: { kind: "chat", who: "dtc", label: "Telegram" },
  "youtube-community": { kind: "chat", who: "dtc", label: "YouTube Community", room: "Community" },
  "alexey-threads": { kind: "chat", who: "alexey", label: "Threads", room: "Threads" },
  "alexey-substack-notes": { kind: "chat", who: "alexey", label: "Substack Notes", room: "Substack Notes" },
  "alexey-shorts": { kind: "video", who: "alexey", label: "Short video" },
  other: { kind: "chat", who: "alexey", label: "Other", room: "Other" },
};

// Channels whose posts only make sense with a `target` (Slack channel,
// email audience, Telegram chat): without one we say so, never guess.
const TARGET_NEEDED = {
  "dtc-slack": "channel not set",
  telegram: "chat not set",
  email: "audience not set",
  "maven-broadcast": "audience not set",
};

// Which email it is: the short word for queue rows, the name for the
// "what it is" line, and the list a newsletter goes to when no target says otherwise.
const MAIL_KINDS = {
  "dtc-newsletter": { short: "Newsletter", name: "DataTalks.Club newsletter", audience: "DataTalks.Club newsletter" },
  "aishl-newsletter": { short: "AISHL", name: "AISHL newsletter", audience: "AISHL members" },
  "alexey-substack": { short: "Substack", name: "Substack", audience: "Substack subscribers" },
  "maven-broadcast": { short: "Maven", name: "Maven" },
  email: { short: "Email" },
};

/** The word a queue row shows for an email in place of a bare envelope: "Maven", "AISHL", … */
export function mailShortLabel(unit) {
  return MAIL_KINDS[unit?.channel]?.short || null;
}

const WHO_SHORT = { alexey: "Alexey", dtc: "DTC", aishl: "AISHL", maven: "Alexey" };

/** The account a post goes out from, short: "Alexey" or "DTC" (AISHL for its newsletter). */
export function accountLabel(unit) {
  return WHO_SHORT[channelMeta(unit?.channel).who] || "Alexey";
}

/** Where the post goes: its `target`, or the warning when it needs one and has none. */
export function unitTarget(unit) {
  const target = String(unit?.target ?? "").trim();
  if (target) return { text: unit?.channel === "dtc-slack" && !target.startsWith("#") ? `#${target}` : target, missing: false };
  const audience = MAIL_KINDS[unit?.channel]?.audience;
  if (audience) return { text: audience, missing: false };
  const missing = TARGET_NEEDED[unit?.channel];
  return missing ? { text: missing, missing: true } : null;
}

// Long-form pieces get the generic document card, not a feed replica.
const LONG_FORM_TITLE = /^(linkedin article|substack (?:post|article)|blog post|article|essay|long-?read)\s*:\s*/i;
const LONG_FORM_CHARS = 3000;

function titleCase(text) {
  const lower = text.toLowerCase().replace(/^linkedin/, "LinkedIn").replace(/^substack/, "Substack");
  return lower.charAt(0).toUpperCase() + lower.slice(1);
}

/**
 * The content type when it is not a plain post, email or message:
 * { kind: 'article', label, title } or null. An explicit `unit.format`
 * (post | article | thread | email | message | video) wins: only 'article'
 * is long-form, labelled by its title prefix or "LinkedIn article" on a
 * LinkedIn channel; any other format is the channel's own replica. Without
 * one: a title prefix ("LinkedIn article:", "Blog post:", "Substack post:",
 * "Article:"), or a very long body with markdown headings on a social channel.
 */
export function contentFormat(unit) {
  const title = String(unit?.title ?? "");
  const match = LONG_FORM_TITLE.exec(title);
  const bare = match ? title.slice(match[0].length) : title;
  if (unit?.format) {
    if (unit.format !== "article") return null;
    const linkedIn = ["social", "li"].includes(channelMeta(unit.channel).kind);
    const label = match ? titleCase(match[1]) : linkedIn ? "LinkedIn article" : "Article";
    return { kind: "article", label, title: bare };
  }
  if (match) return { kind: "article", label: titleCase(match[1]), title: bare };
  const body = String(unit?.body ?? "");
  const social = ["social", "li", "x"].includes(channelMeta(unit?.channel).kind);
  if (social && body.length > LONG_FORM_CHARS && /^#{1,3}[ \t]+\S/m.test(body)) return { kind: "article", label: "Article", title };
  return null;
}

/** The publishing shape of this unit: 'doc' for long-form, else its channel's kind. */
export function unitKind(unit) {
  return contentFormat(unit) ? "doc" : channelMeta(unit?.channel).kind;
}

/**
 * One quiet line saying what the post is and where it goes, as parts
 * [{ text, warn? }]: "LinkedIn article · Alexey", "Post on LinkedIn + X ·
 * Alexey", "Email · AI Shipping Labs list", "Slack · #announcements".
 */
export function describeUnit(unit) {
  const meta = channelMeta(unit?.channel);
  const who = WHO_SHORT[meta.who] || "Alexey";
  const format = contentFormat(unit);
  if (format) return [{ text: format.label }, { text: who }];
  const target = unitTarget(unit);
  const where = target ? { text: target.text, warn: target.missing } : { text: who };
  if (meta.kind === "social") return [{ text: "Post on LinkedIn + X" }, { text: who }];
  if (meta.kind === "li") return [{ text: "Post on LinkedIn" }, { text: who }];
  if (meta.kind === "x") return [{ text: "Post on X" }, { text: who }];
  if (meta.kind === "mail") {
    const mail = MAIL_KINDS[unit?.channel] || {};
    const own = String(unit?.target ?? "").trim();
    // A newsletter is named by its list; Maven and plain emails by their audience.
    if (mail.audience && !own) return [{ text: "Email" }, { text: mail.name }];
    return [{ text: "Email" }, ...(mail.name ? [{ text: mail.name.replace(/ newsletter$/, "") }] : []), where];
  }
  return [{ text: meta.label }, where];
}

const PEOPLE = {
  alexey: {
    name: "Alexey Grigorev",
    avatar: AVATAR_ALEXEY,
    handle: "@Al_Grigor",
    headline: "Founder of DataTalks.Club | AI Engineering Buildcamp",
    degree: "You",
  },
  dtc: {
    name: "DataTalks.Club",
    avatar: AVATAR_DTC,
    handle: "@DataTalksClub",
    headline: "68,412 followers",
    org: true,
  },
  aishl: {
    name: "AI Shipping Labs",
    avatar: AVATAR_DTC,
    handle: "@aishippinglabs",
    headline: "",
    org: true,
  },
  maven: {
    name: "Alexey Grigorev via Maven",
    avatar: AVATAR_ALEXEY,
    handle: "",
    headline: "",
  },
};

/** LinkedIn's post limit. */
export const LINKEDIN_LIMIT = 3000;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function channelMeta(channelId) {
  return CHANNEL_META[channelId] || CHANNEL_META.other;
}

export function personFor(unit) {
  return PEOPLE[channelMeta(unit?.channel).who] || PEOPLE.alexey;
}

/** Platforms this post goes to, in tab order: [[platform, label], ...]. */
export function platformsFor(unit) {
  const format = contentFormat(unit);
  if (format) return [["doc", format.label]];
  const meta = channelMeta(unit?.channel);
  if (meta.kind === "social") return [["li", "LinkedIn"], ["x", "X"]];
  if (meta.kind === "li") return [["li", "LinkedIn"]];
  if (meta.kind === "x") return [["x", "X"]];
  if (meta.kind === "mail") return [["mail", "Email"]];
  if (meta.kind === "video") return SHORT_PLATFORMS; // promotion-video.js owns these units
  return [["chat", meta.label]];
}

/** The channel's publishing shape: 'social' | 'li' | 'x' | 'mail' | 'chat'. */
export function channelKind(channelId) {
  return channelMeta(channelId).kind;
}

function bodyOf(unit, version) {
  return String(version?.body ?? unit?.body ?? "");
}

/**
 * The outgoing text per platform: LinkedIn's text and X's posts (one entry
 * per tweet). A set without one platform's variant shows the other's copy.
 */
export function postSections(body) {
  const split = splitSocialBody(body);
  const x = split.xPosts.length ? split.xPosts : [split.linkedin ?? ""];
  return { li: split.linkedin ?? split.xPosts.join("\n\n"), x };
}

/** A mail body may open with a "Subject: …" line; the rest is what readers see. */
export function splitMailSubject(body) {
  const match = /^Subject:[ \t]*(.+)\n+/.exec(String(body ?? ""));
  return match ? { subject: match[1], rest: body.slice(match[0].length) } : { subject: null, rest: String(body ?? "") };
}

/**
 * Where the feed cuts the post, as a character offset, or null when it shows
 * in full. LinkedIn shows about three lines (or ~210 characters), X cuts a
 * long post at 280. A cut that would hide only a few characters is skipped.
 */
export function feedFoldIndex(text, platform) {
  const value = String(text ?? "");
  if (platform === "li") {
    let index = -1;
    let lines = 0;
    while (lines < 3 && (index = value.indexOf("\n", index + 1)) >= 0) lines += 1;
    const byLines = lines >= 3 && index >= 0 ? index : Infinity;
    const at = Math.min(LINKEDIN_FOLD_CHARS, byLines);
    return value.length > at + 20 ? at : null;
  }
  if (platform === "x") return value.length > X_LIMIT ? X_LIMIT : null;
  return null;
}

/** Whether the collapsed feed view of this post hides anything. */
export function foldsAt(unit, platform, version) {
  const sections = postSections(bodyOf(unit, version));
  if (platform === "li") return feedFoldIndex(sections.li, "li") !== null;
  if (platform === "x") return sections.x.length === 1 && feedFoldIndex(sections.x[0], "x") !== null;
  return false;
}

function el(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function svg(documentRef, shapes, className, viewBox = "0 0 24 24") {
  const root = documentRef.createElementNS(SVG_NS, "svg");
  root.setAttribute("viewBox", viewBox);
  root.setAttribute("aria-hidden", "true");
  root.setAttribute("focusable", "false");
  if (className) root.setAttribute("class", className);
  for (const [tag, attrs] of shapes) {
    const shape = documentRef.createElementNS(SVG_NS, tag);
    for (const [name, value] of Object.entries(attrs)) shape.setAttribute(name, value);
    root.append(shape);
  }
  return root;
}

function glyph(documentRef, d, className = "promo-icf", viewBox) {
  return svg(documentRef, [["path", { d }]], className, viewBox);
}

/** A platform's logo mark (currentColor) for tabs and queue rows. */
export function platformLogo(documentRef, kind, { small = false } = {}) {
  return svg(documentRef, LOGOS[kind] || LOGOS.chat, `promo-plogo${small ? " promo-plogo--sm" : ""}`);
}

export function avatarFor(documentRef, unit, className = "") {
  const person = personFor(unit);
  const img = el(documentRef, "img", `promo-post__avatar${person.org ? " promo-post__avatar--org" : ""}${className ? ` ${className}` : ""}`);
  img.setAttribute("src", person.avatar);
  img.setAttribute("alt", "");
  return img;
}

function shortUrl(url) {
  const text = url.replace(/^https?:\/\/(www\.)?/, "");
  return text.length > 26 ? `${text.slice(0, 25)}…` : text;
}

export function postTokenNode(documentRef, token, { shortLinks }) {
  if (token.type === "link") {
    const link = el(documentRef, "a", "promo-post__link", shortLinks ? shortUrl(token.text) : token.text);
    link.setAttribute("href", token.text);
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener");
    link.addEventListener("click", (event) => event.stopPropagation?.());
    return link;
  }
  if (token.type === "placeholder") {
    const mark = el(documentRef, "mark", "promo-post__placeholder", token.text);
    mark.setAttribute("title", "Placeholder: fill it before this goes out");
    return mark;
  }
  if (token.type === "mention") {
    const name = token.name === "DataTalksClub" ? "DataTalks.Club" : token.name;
    return el(documentRef, "span", "promo-post__mention", shortLinks ? `@${name.replace(/[^\w]/g, "")}` : name);
  }
  return documentRef.createTextNode(token.text);
}

/**
 * Post text with links, mentions and placeholders. With `foldAt` it shows
 * the part the feed shows, then a platform-styled "more" button that
 * expands the text in place. `markdown` names a platform that shows
 * markdown as typed ("LinkedIn", "X"): its markdown gets a warning mark.
 */
export function postText(documentRef, text, { foldAt = null, more = "…more", block = false, shortLinks = false, markdown = null } = {}) {
  const node = el(documentRef, "div", "promo-post__text");
  const pieces = splitByMarkdown(text, markdown ? detectMarkdown(text) : []);
  const paint = (limit) => {
    node.textContent = "";
    let left = limit ?? Infinity;
    for (const piece of pieces) {
      if (left <= 0) break;
      let target = node;
      if (piece.span) {
        target = el(documentRef, "mark", `promo-post__md${piece.span.kind === "list" ? " promo-post__md--soft" : ""}`);
        target.setAttribute("title", `Markdown does not render on ${markdown}; it will show as typed`);
        node.append(target);
      }
      for (const token of tokenizeBody(piece.text)) {
        if (left <= 0) break;
        if (token.type === "text" && token.text.length > left) {
          const cut = token.text.lastIndexOf(" ", left);
          target.append(documentRef.createTextNode(token.text.slice(0, cut > 0 ? cut : left).replace(/\s+$/, "")));
        } else {
          target.append(postTokenNode(documentRef, token, { shortLinks }));
        }
        left -= token.text.length;
      }
    }
    if (limit === null) return;
    if (block) node.append(el(documentRef, "br"));
    const button = el(documentRef, "button", "promo-post__more", more);
    button.setAttribute("type", "button");
    button.addEventListener("click", (event) => {
      event.stopPropagation?.();
      paint(null);
    });
    node.append(button);
  };
  paint(foldAt);
  return node;
}

function linkedInHead(documentRef, unit) {
  const person = personFor(unit);
  const head = el(documentRef, "div", "promo-li__head");
  const who = el(documentRef, "div", "promo-li__who");
  const name = el(documentRef, "div", "promo-li__name");
  name.append(el(documentRef, "b", "", person.name));
  if (person.degree) name.append(el(documentRef, "span", "promo-li__degree", ` • ${person.degree}`));
  who.append(name);
  if (person.headline) who.append(el(documentRef, "span", "promo-li__sub", person.headline));
  const age = el(documentRef, "span", "promo-li__sub", "8d • ");
  age.append(glyph(documentRef, LI_ICONS.globe, "promo-icf promo-li__globe", "0 0 16 16"));
  who.append(age);
  const menu = el(documentRef, "span", "promo-li__menu");
  menu.append(glyph(documentRef, LI_ICONS.more));
  head.append(avatarFor(documentRef, unit), who, menu);
  return head;
}

function linkedInReactions(documentRef) {
  const row = el(documentRef, "div", "promo-li__react");
  const bubbles = el(documentRef, "span", "promo-li__rx");
  for (const kind of ["like", "love", "clap"]) bubbles.append(el(documentRef, "i", `promo-li__rx-${kind}`));
  row.append(bubbles, el(documentRef, "span", "", "128"), el(documentRef, "span", "promo-post__spacer"), el(documentRef, "span", "", "14 comments • 6 reposts"));
  return row;
}

function linkedInFoot(documentRef) {
  const foot = el(documentRef, "div", "promo-li__foot");
  for (const [icon, label] of [["like", "Like"], ["comment", "Comment"], ["repost", "Repost"], ["send", "Send"]]) {
    const action = el(documentRef, "span", "promo-li__action");
    action.append(glyph(documentRef, LI_ICONS[icon]), documentRef.createTextNode(label));
    foot.append(action);
  }
  return foot;
}

/**
 * A LinkedIn feed post. `textNode` and `reactNode` replace the post text and
 * the reactions row (the composer swaps in its textarea and count).
 */
export function renderLinkedIn(documentRef, unit, text, { collapsed = true, textNode = null, reactNode = null } = {}) {
  const post = el(documentRef, "div", "promo-post promo-li");
  post.setAttribute("aria-label", "LinkedIn post");
  post.append(
    linkedInHead(documentRef, unit),
    textNode || postText(documentRef, text, { foldAt: collapsed ? feedFoldIndex(text, "li") : null, more: "…more", markdown: "LinkedIn" }),
    reactNode || linkedInReactions(documentRef),
    linkedInFoot(documentRef),
  );
  return post;
}

function xDate(iso) {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(iso ?? ""));
  return match ? `${MONTHS[Number(match[2]) - 1]} ${Number(match[3])}` : "";
}

function xHead(documentRef, unit) {
  const person = personFor(unit);
  const head = el(documentRef, "div", "promo-x__head");
  const meta = [person.handle, xDate(unit?.plannedDate)].filter(Boolean).join(" · ");
  const menu = el(documentRef, "span", "promo-x__menu");
  menu.append(glyph(documentRef, X_ICONS.more));
  head.append(
    el(documentRef, "b", "", person.name),
    glyph(documentRef, X_ICONS.verified, "promo-icf promo-x__check"),
    el(documentRef, "span", "promo-x__meta", meta),
    menu,
  );
  return head;
}

function xFoot(documentRef) {
  const foot = el(documentRef, "div", "promo-x__foot");
  for (const [icon, count] of [["reply", "4"], ["repost", "12"], ["like", "87"], ["views", "9.2K"]]) {
    const action = el(documentRef, "span", "promo-x__action");
    action.append(glyph(documentRef, X_ICONS[icon]), documentRef.createTextNode(count));
    foot.append(action);
  }
  const end = el(documentRef, "span", "promo-x__action promo-x__end");
  end.append(glyph(documentRef, X_ICONS.bookmark), glyph(documentRef, X_ICONS.share));
  foot.append(end);
  return foot;
}

/** One post of an X timeline; `main` holds what sits right of the avatar. */
export function xTweetFrame(documentRef, unit, main, { last = true } = {}) {
  const tweet = el(documentRef, "article", "promo-x__tweet");
  if (!last) tweet.append(el(documentRef, "span", "promo-x__line"));
  const column = el(documentRef, "div", "promo-x__main");
  column.append(...main);
  tweet.append(avatarFor(documentRef, unit), column);
  return tweet;
}

/** An X post, or a thread of posts joined by the connector line. */
export function renderX(documentRef, unit, tweets, { collapsed = true } = {}) {
  const post = el(documentRef, "div", `promo-post promo-x${tweets.length > 1 ? " promo-x--thread" : ""}`);
  post.setAttribute("aria-label", tweets.length > 1 ? `X thread, ${tweets.length} posts` : "X post");
  tweets.forEach((tweet, index) => {
    const foldAt = tweets.length === 1 && collapsed ? feedFoldIndex(tweet, "x") : null;
    const text = postText(documentRef, tweet, { foldAt, more: "Show more", block: true, shortLinks: true, markdown: "X" });
    post.append(xTweetFrame(documentRef, unit, [xHead(documentRef, unit), text, xFoot(documentRef)], { last: index === tweets.length - 1 }));
  });
  return post;
}

/** A chat message (Slack and the other chat-like channels). */
export function renderChat(documentRef, unit, body, { textNode = null } = {}) {
  const meta = channelMeta(unit?.channel);
  const person = personFor(unit);
  const post = el(documentRef, "div", "promo-post promo-chat");
  post.setAttribute("aria-label", `${meta.label} message`);
  const message = el(documentRef, "div", "promo-chat__message");
  const column = el(documentRef, "div", "promo-chat__main");
  const head = el(documentRef, "div", "promo-chat__head");
  head.append(el(documentRef, "b", "", person.name), el(documentRef, "span", "", unit?.plannedTime || "9:00 AM"));
  column.append(head, textNode || postText(documentRef, body));
  message.append(avatarFor(documentRef, unit), column);
  const target = unitTarget(unit);
  const room = el(documentRef, "div", `promo-chat__room${target?.missing ? " is-missing" : ""}`, target ? target.text : meta.room);
  post.append(room, message);
  return post;
}

function gmailIcon(documentRef, kind) {
  const icon = el(documentRef, "span", "promo-mail__icon");
  icon.append(svg(documentRef, GMAIL_ICONS[kind]));
  return icon;
}

const SUBJECT_PREFIX = /^(Email|Newsletter|Issue|Teaser|Article block|Broadcast)[^:]*:\s*/i;

/** The Gmail reading view of an email. `textNode` replaces the message body. */
export function renderMail(documentRef, unit, body, { textNode = null } = {}) {
  const person = personFor(unit);
  const { subject, rest } = splitMailSubject(body);
  const post = el(documentRef, "div", "promo-post promo-mail");
  post.setAttribute("aria-label", "Email");

  const subjectRow = el(documentRef, "div", "promo-mail__subject");
  const chip = el(documentRef, "span", "promo-mail__chip", "Inbox");
  chip.append(el(documentRef, "i", "", "×"));
  subjectRow.append(
    el(documentRef, "h4", "", subject || String(unit?.title || "").replace(SUBJECT_PREFIX, "") || "(no subject)"),
    chip,
    el(documentRef, "span", "promo-post__spacer"),
    gmailIcon(documentRef, "print"),
  );

  const from = el(documentRef, "div", "promo-mail__from");
  const who = el(documentRef, "div", "promo-mail__who");
  const line = el(documentRef, "div");
  line.append(el(documentRef, "b", "", person.name));
  const target = unitTarget(unit);
  const to = !target ? "to me ▾" : target.missing ? `to: ${target.text}` : `to ${target.text} ▾`;
  who.append(line, el(documentRef, "div", `promo-mail__to${target?.missing ? " is-missing" : ""}`, to));
  const meta = el(documentRef, "div", "promo-mail__meta");
  const when = [xDate(unit?.plannedDate), unit?.plannedTime || "09:00"].filter(Boolean).join(", ");
  meta.append(el(documentRef, "span", "promo-mail__when", when), gmailIcon(documentRef, "star"), gmailIcon(documentRef, "reply"), gmailIcon(documentRef, "more"));
  from.append(avatarFor(documentRef, unit), who, meta);

  const content = el(documentRef, "div", "promo-mail__body");
  content.append(textNode || postText(documentRef, rest));

  const actions = el(documentRef, "div", "promo-mail__actions");
  for (const [icon, label] of [["reply", "Reply"], ["fwd", "Forward"]]) {
    const pill = el(documentRef, "span", "promo-mail__button");
    pill.append(gmailIcon(documentRef, icon), documentRef.createTextNode(label));
    actions.append(pill);
  }
  post.append(subjectRow, from, content, actions);
  return post;
}

/** The flex row a replica sits in; the desk prepends its version rail. */
export function postStage(documentRef, platform, replica) {
  const stage = el(documentRef, "div", `promo-stage promo-stage--${platform}`);
  stage.setAttribute("data-platform", platform);
  stage.append(replica);
  return stage;
}

/** The post as it will look on `platform`, inside its stage. */
export function createPostCard(documentRef, unit, { platform, collapsed = true, version } = {}) {
  const shown = platform || platformsFor(unit)[0][0];
  const body = bodyOf(unit, version);
  let replica;
  if (shown === "li") replica = renderLinkedIn(documentRef, unit, postSections(body).li, { collapsed });
  else if (shown === "x") replica = renderX(documentRef, unit, postSections(body).x, { collapsed });
  else if (shown === "mail") replica = renderMail(documentRef, unit, body);
  else if (shown === "doc") {
    const format = contentFormat(unit);
    replica = renderDocument(documentRef, { title: format?.title || unit?.title, body, label: format?.label });
  }
  else replica = renderChat(documentRef, unit, body);
  return postStage(documentRef, shown, replica);
}

function placeholdersIn(text) {
  return [...new Set(tokenizeBody(text).filter((token) => token.type === "placeholder").map((token) => token.text))];
}

/**
 * The quiet note under the post: characters over the platform's limit and
 * unfilled placeholders. Null when nothing needs attention.
 */
export function countIssues(documentRef, unit, platform, version) {
  const body = bodyOf(unit, version);
  const sections = postSections(body);
  const parts = [];
  let over = false;
  if (platform === "li") {
    const count = Array.from(sections.li).length;
    over = count > LINKEDIN_LIMIT;
    parts.push(el(documentRef, "span", over ? "is-over" : "", `${count.toLocaleString("en")} / 3,000 characters`));
  } else if (platform === "x") {
    const counts = sections.x.map(xCharacterCount);
    over = counts.some((count) => count > X_LIMIT);
    if (counts.length > 1) {
      const line = el(documentRef, "span", "", `Thread of ${counts.length} · `);
      counts.forEach((count, index) => {
        if (index) line.append(documentRef.createTextNode(", "));
        line.append(el(documentRef, "span", count > X_LIMIT ? "is-over" : "", String(count)));
      });
      line.append(documentRef.createTextNode(` / ${X_LIMIT}`));
      parts.push(line);
    } else {
      const count = counts[0];
      parts.push(el(documentRef, "span", over ? "is-over" : "", `${count} / ${X_LIMIT}${over ? " · long post, needs Premium" : ""}`));
    }
  } else {
    parts.push(el(documentRef, "span", "", `${Array.from(body).length.toLocaleString("en")} characters`));
  }
  const text = platform === "li" ? sections.li : platform === "x" ? sections.x.join("\n") : body;
  const placeholders = placeholdersIn(text);
  if (placeholders.length) parts.push(el(documentRef, "span", "is-warn", `Fill before it goes out: ${placeholders.join(", ")}`));
  const markdown = platform === "li" || platform === "x" ? detectMarkdown(text) : [];
  if (markdown.length) parts.push(el(documentRef, "span", onlySoft(markdown) ? "" : "is-warn", `Markdown will show as typed: ${markdownSummary(markdown)}`));
  if (!over && !placeholders.length && !markdown.length) return null;
  const note = el(documentRef, "div", "promo-count-note");
  parts.forEach((part, index) => {
    if (index) note.append(el(documentRef, "span", "promo-count-note__sep", " · "));
    note.append(part);
  });
  return note;
}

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
 *   createPostPreview, channelPreviewKind: the old unit-card preview, kept
 *     only until promotion-unit-card.js switches to createPostCard; delete
 *     them (and the legacy CSS section) in that change.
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

const KIND_BY_CHANNEL = {
  "alexey-x": "x",
  "dtc-x": "x",
  "alexey-linkedin": "linkedin",
  "dtc-linkedin": "linkedin",
  "alexey-social": "social",
  "dtc-social": "social",
  "alexey-substack": "email",
  "dtc-newsletter": "email",
  "aishl-newsletter": "email",
  "maven-broadcast": "email",
  email: "email",
  telegram: "message",
  "dtc-slack": "message",
  "youtube-community": "message",
};

/** X's post limit; a URL counts as 23 characters however long it is. */
export const X_LIMIT = 280;
const X_URL_WEIGHT = 23;
/** Roughly where LinkedIn collapses a post behind "…see more". */
export const LINKEDIN_FOLD_CHARS = 210;

const IDENTITIES = {
  alexey: {
    name: "Alexey Grigorev",
    initials: "AG",
    handle: "@Al_Grigor",
    headline: "Founder, DataTalks.Club",
  },
  dtc: {
    name: "DataTalks.Club",
    initials: "DTC",
    handle: "@DataTalksClub",
    headline: "Company page",
  },
  aishl: { name: "AI Shipping Labs", initials: "ASL", handle: "", headline: "" },
  maven: { name: "Maven", initials: "M", handle: "", headline: "" },
};

const PLACEHOLDER_TITLE = "Placeholder — fill before approving";
const TOKEN_PATTERN =
  /(https?:\/\/[^\s<>"'`]+)|(\[[A-Z0-9_ -]+\]|\{\{[^}]+\}\})|(@\[([^\]]+)\]\(urn:li:[^)]+\))/g;
const URL_TRAILING = ".,;:!?'\")]}";

export function channelPreviewKind(channelId) {
  return KIND_BY_CHANNEL[channelId] || "plain";
}

function identityFor(channelId) {
  const id = String(channelId || "");
  if (id.startsWith("dtc-") || id === "youtube-community") return IDENTITIES.dtc;
  if (id.startsWith("aishl-")) return IDENTITIES.aishl;
  if (id.startsWith("maven-")) return IDENTITIES.maven;
  return IDENTITIES.alexey;
}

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
  "dtc-slack": { kind: "chat", who: "alexey", label: "Slack", room: "# announcements" },
  telegram: { kind: "chat", who: "dtc", label: "Telegram", room: "DataTalks.Club" },
  "youtube-community": { kind: "chat", who: "dtc", label: "YouTube Community", room: "Community" },
  "alexey-threads": { kind: "chat", who: "alexey", label: "Threads", room: "Threads" },
  "alexey-substack-notes": { kind: "chat", who: "alexey", label: "Substack Notes", room: "Substack Notes" },
  other: { kind: "chat", who: "alexey", label: "Other", room: "Other" },
};

const PEOPLE = {
  alexey: {
    name: "Alexey Grigorev",
    avatar: AVATAR_ALEXEY,
    handle: "@Al_Grigor",
    headline: "Founder of DataTalks.Club | AI Engineering Buildcamp",
    degree: "You",
    address: "hello@datatalks.club",
  },
  dtc: {
    name: "DataTalks.Club",
    avatar: AVATAR_DTC,
    handle: "@DataTalksClub",
    headline: "68,412 followers",
    org: true,
    address: "newsletter@datatalks.club",
  },
  aishl: {
    name: "AI Shipping Labs",
    avatar: AVATAR_DTC,
    handle: "@aishippinglabs",
    headline: "",
    org: true,
    address: "hello@aishippinglabs.com",
  },
  maven: {
    name: "Alexey Grigorev via Maven",
    avatar: AVATAR_ALEXEY,
    handle: "",
    headline: "",
    address: "no-reply@maven.com",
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
  const meta = channelMeta(unit?.channel);
  if (meta.kind === "social") return [["li", "LinkedIn"], ["x", "X"]];
  if (meta.kind === "li") return [["li", "LinkedIn"]];
  if (meta.kind === "x") return [["x", "X"]];
  if (meta.kind === "mail") return [["mail", "Email"]];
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

function postTokenNode(documentRef, token, { shortLinks }) {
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
 * expands the text in place.
 */
export function postText(documentRef, text, { foldAt = null, more = "…more", block = false, shortLinks = false } = {}) {
  const node = el(documentRef, "div", "promo-post__text");
  const paint = (limit) => {
    node.textContent = "";
    let left = limit ?? Infinity;
    for (const token of tokenizeBody(text)) {
      if (left <= 0) break;
      if (token.type === "text" && token.text.length > left) {
        const cut = token.text.lastIndexOf(" ", left);
        node.append(documentRef.createTextNode(token.text.slice(0, cut > 0 ? cut : left).replace(/\s+$/, "")));
      } else {
        node.append(postTokenNode(documentRef, token, { shortLinks }));
      }
      left -= token.text.length;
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
    textNode || postText(documentRef, text, { foldAt: collapsed ? feedFoldIndex(text, "li") : null, more: "…more" }),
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
    const text = postText(documentRef, tweet, { foldAt, more: "Show more", block: true, shortLinks: true });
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
  post.append(el(documentRef, "div", "promo-chat__room", meta.room), message);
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
  line.append(el(documentRef, "b", "", person.name), el(documentRef, "span", "promo-mail__address", ` <${person.address}>`));
  who.append(line, el(documentRef, "div", "promo-mail__to", "to me ▾"));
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
  if (!over && !placeholders.length) return null;
  const note = el(documentRef, "div", "promo-count-note");
  parts.forEach((part, index) => {
    if (index) note.append(el(documentRef, "span", "promo-count-note__sep", " · "));
    note.append(part);
  });
  return note;
}

// ---------------------------------------------------------------------------
// Legacy unit-card preview, still used by promotion-unit-card.js. Delete
// this section (and its CSS) when the desk stops importing createPostPreview.
// ---------------------------------------------------------------------------

function shortDate(iso) {
  if (!iso) return "Unscheduled";
  const date = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function tokenNode(documentRef, token) {
  if (token.type === "link") {
    const link = el(documentRef, "a", "promo-preview__link");
    link.setAttribute("href", token.text);
    link.setAttribute("target", "_blank");
    link.setAttribute("rel", "noopener");
    link.append(documentRef.createTextNode(token.text));
    // A unit card may react to clicks; opening a link should not.
    link.addEventListener("click", (event) => event.stopPropagation?.());
    return link;
  }
  if (token.type === "placeholder") {
    const mark = el(documentRef, "mark", "promo-preview__placeholder");
    mark.setAttribute("title", PLACEHOLDER_TITLE);
    mark.append(documentRef.createTextNode(token.text));
    return mark;
  }
  return documentRef.createTextNode(token.text);
}

function foldMarker(documentRef) {
  // No text nodes: the visible label comes from CSS ::after, so the copy's
  // textContent stays equal to the body.
  const fold = el(documentRef, "span", "promo-preview__fold");
  fold.setAttribute("role", "separator");
  fold.setAttribute("aria-label", "LinkedIn see more fold");
  return fold;
}

function textBlock(documentRef, body, className, { foldAt = null } = {}) {
  const block = el(documentRef, "div", className);
  let folded = foldAt === null;
  const insertFold = () => {
    block.append(foldMarker(documentRef));
    folded = true;
  };
  for (const token of tokenizeBody(body)) {
    if (!folded && token.start >= foldAt) insertFold();
    if (!folded && token.start < foldAt && foldAt < token.end) {
      if (token.type === "text") {
        const cut = foldAt - token.start;
        block.append(documentRef.createTextNode(token.text.slice(0, cut)));
        insertFold();
        block.append(documentRef.createTextNode(token.text.slice(cut)));
        continue;
      }
      insertFold();
    }
    block.append(tokenNode(documentRef, token));
  }
  if (!folded) insertFold();
  return block;
}

function copyClass(isCopy, kind) {
  return `${isCopy ? "promo-unit__copy " : ""}promo-preview__text promo-preview__text--${kind}`;
}

function avatar(documentRef, identity) {
  const node = el(documentRef, "span", "promo-preview__avatar", identity.initials);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function legacyGlyph(documentRef, kind, text) {
  const node = el(documentRef, "span", `promo-preview__glyph promo-preview__glyph--${kind}`, text);
  node.setAttribute("aria-hidden", "true");
  return node;
}

function actions(documentRef, labels) {
  const row = el(documentRef, "span", "promo-preview__actions");
  row.setAttribute("aria-hidden", "true");
  for (const label of labels) row.append(el(documentRef, "span", "promo-preview__action", label));
  return row;
}

function xCounter(documentRef, body) {
  const count = xCharacterCount(body);
  const over = count > X_LIMIT;
  const counter = el(
    documentRef,
    "span",
    `promo-preview__counter${over ? " promo-preview__counter--over" : ""}`,
    `${count} / ${X_LIMIT}`,
  );
  counter.setAttribute(
    "title",
    over ? `${count - X_LIMIT} characters over X's ${X_LIMIT} limit` : `${count} of ${X_LIMIT} characters`,
  );
  return counter;
}

function xPost(documentRef, unit, channelId, { isCopy }) {
  const identity = identityFor(channelId);
  const post = el(documentRef, "article", "promo-preview__post promo-preview__post--x");
  const head = el(documentRef, "header", "promo-preview__head");
  const who = el(documentRef, "div", "promo-preview__who");
  who.append(
    el(documentRef, "span", "promo-preview__name", identity.name),
    el(documentRef, "span", "promo-preview__meta", `${identity.handle} · ${shortDate(unit.plannedDate)}`),
  );
  head.append(avatar(documentRef, identity), who, legacyGlyph(documentRef, "x", "𝕏"));
  const foot = el(documentRef, "footer", "promo-preview__foot");
  foot.append(actions(documentRef, ["↩", "⇄", "♡", "▥"]), xCounter(documentRef, unit.body));
  post.append(head, textBlock(documentRef, unit.body, copyClass(isCopy, "x")), foot);
  return post;
}

function linkedInPost(documentRef, unit, channelId, { isCopy }) {
  const identity = identityFor(channelId);
  const post = el(documentRef, "article", "promo-preview__post promo-preview__post--linkedin");
  const head = el(documentRef, "header", "promo-preview__head");
  const who = el(documentRef, "div", "promo-preview__who");
  who.append(
    el(documentRef, "span", "promo-preview__name", identity.name),
    el(documentRef, "span", "promo-preview__headline", identity.headline),
    el(documentRef, "span", "promo-preview__meta", `${shortDate(unit.plannedDate)} · 🌐`),
  );
  head.append(avatar(documentRef, identity), who, legacyGlyph(documentRef, "linkedin", "in"));
  const text = textBlock(documentRef, unit.body, copyClass(isCopy, "linkedin"), {
    foldAt: linkedInFoldIndex(unit.body),
  });
  const foot = el(documentRef, "footer", "promo-preview__foot");
  foot.append(actions(documentRef, ["Like", "Comment", "Repost", "Send"]));
  post.append(head, text, foot);
  return post;
}

function socialPreview(documentRef, root, unit, channelId) {
  const toggle = el(documentRef, "div", "promo-preview__toggle dk-tabs dk-tabs--sm");
  toggle.setAttribute("role", "group");
  toggle.setAttribute("aria-label", "Preview platform");
  const panes = el(documentRef, "div", "promo-preview__panes");
  const xPane = el(documentRef, "div", "promo-preview__pane promo-preview__pane--x");
  const linkedInPane = el(documentRef, "div", "promo-preview__pane promo-preview__pane--linkedin");
  // A social body holds both variants under bare headings. Each tab shows
  // only its platform's outgoing text, so Alexey judges what will go out.
  // An X thread is one bubble per tweet, each with its own counter.
  const split = splitSocialBody(unit?.body);
  if (split.xPosts.length > 1) {
    const thread = el(documentRef, "div", "promo-preview__thread");
    thread.setAttribute("aria-label", `X thread, ${split.xPosts.length} posts`);
    for (const body of split.xPosts) thread.append(xPost(documentRef, { ...unit, body }, channelId, { isCopy: true }));
    xPane.append(thread);
  } else if (split.xPosts.length === 1) {
    xPane.append(xPost(documentRef, { ...unit, body: split.xPosts[0] }, channelId, { isCopy: true }));
  } else {
    xPane.append(el(documentRef, "p", "promo-preview__missing", "This set has no X variant."));
  }
  if (split.linkedin !== null) {
    linkedInPane.append(linkedInPost(documentRef, { ...unit, body: split.linkedin }, channelId, { isCopy: true }));
  } else {
    linkedInPane.append(el(documentRef, "p", "promo-preview__missing", "This set has no LinkedIn variant."));
  }
  panes.append(xPane, linkedInPane);

  const buttons = [
    ["x", "X"],
    ["linkedin", "LinkedIn"],
  ].map(([platform, label]) => {
    const button = el(documentRef, "button", "promo-preview__toggle-button dk-tab", label);
    button.setAttribute("type", "button");
    button.setAttribute("data-platform", platform);
    button.setAttribute("aria-pressed", platform === "x" ? "true" : "false");
    return { platform, button };
  });
  const show = (platform) => {
    root.className = `promo-preview promo-preview--social promo-preview--show-${platform}`;
    for (const item of buttons) item.button.setAttribute("aria-pressed", item.platform === platform ? "true" : "false");
  };
  for (const { platform, button } of buttons) {
    button.addEventListener("click", () => show(platform));
    toggle.append(button);
  }
  show("x");
  root.append(toggle, panes);
}

function emailPreview(documentRef, unit, channelId) {
  const identity = identityFor(channelId);
  const mail = el(documentRef, "article", "promo-preview__mail");
  const head = el(documentRef, "dl", "promo-preview__mail-head");
  head.append(
    el(documentRef, "dt", "promo-preview__mail-label", "From:"),
    el(documentRef, "dd", "promo-preview__mail-value", identity.name),
    el(documentRef, "dt", "promo-preview__mail-label", "Subject:"),
    el(documentRef, "dd", "promo-preview__mail-value promo-preview__mail-subject", unit.title || "(no subject)"),
  );
  const content = el(documentRef, "div", "promo-preview__mail-body");
  content.append(textBlock(documentRef, unit.body, copyClass(true, "email")));
  mail.append(head, content);
  return mail;
}

function messagePreview(documentRef, unit, channelId, channelLabel) {
  const identity = identityFor(channelId);
  const bubble = el(documentRef, "article", "promo-preview__bubble");
  const head = el(documentRef, "header", "promo-preview__bubble-head");
  head.append(
    el(documentRef, "span", "promo-preview__name", identity.name),
    el(documentRef, "span", "promo-preview__platform", channelLabel || channelId || ""),
  );
  const time = unit.plannedTime || shortDate(unit.plannedDate);
  bubble.append(
    head,
    textBlock(documentRef, unit.body, copyClass(true, "message")),
    el(documentRef, "span", "promo-preview__time", time),
  );
  return bubble;
}

export function createPostPreview(documentRef, unit, { channelId, channelLabel } = {}) {
  const kind = channelPreviewKind(channelId);
  const root = el(documentRef, "div", `promo-preview promo-preview--${kind}`);
  root.setAttribute("data-preview-kind", kind);
  root.setAttribute("role", "group");
  root.setAttribute("aria-label", `${channelLabel || channelId || "Post"} preview`);
  if (kind === "x") root.append(xPost(documentRef, unit, channelId, { isCopy: true }));
  else if (kind === "linkedin") root.append(linkedInPost(documentRef, unit, channelId, { isCopy: true }));
  else if (kind === "social") socialPreview(documentRef, root, unit, channelId);
  else if (kind === "email") root.append(emailPreview(documentRef, unit, channelId));
  else if (kind === "message") root.append(messagePreview(documentRef, unit, channelId, channelLabel));
  else root.append(textBlock(documentRef, unit.body, copyClass(true, "plain")));
  return root;
}

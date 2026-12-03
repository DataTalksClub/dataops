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
 *   splitSocialBody, xCharacterCount, tokenizeBody, channelPreviewKind,
 *     isVariantHeading: text helpers, unchanged.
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
 *     calls onSubmit; keydown inside does not bubble to page shortcuts.
 */
/**
 * Channel previews for promo units: each unit's copy rendered inside chrome
 * that resembles where it will be published (an X post, a LinkedIn post, an
 * email, a chat message), so the owner can judge it in context.
 *
 * A Typefully set carries each platform's variant in one body, each under a
 * short heading ("LinkedIn", "X", "X 1/3", "Threads"). The social preview
 * splits the body on those headings so each tab shows only its platform's
 * outgoing text, an X thread as one bubble per tweet; single-platform
 * previews show the whole body. Links, placeholder marks and
 * the LinkedIn fold marker only wrap or sit between text; they never add text.
 * Body text is only ever inserted as text nodes, never as HTML.
 */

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
const TOKEN_PATTERN = /(https?:\/\/[^\s<>"'`]+)|(\[[A-Z0-9_ -]+\]|\{\{[^}]+\}\})/g;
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
 * Split body text into text, link and placeholder tokens. Concatenating the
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
    const raw = match[1] ? trimUrl(match[1]) : match[2];
    if (!raw) continue;
    push("text", cursor, start);
    push(match[1] ? "link" : "placeholder", start, start + raw.length);
    cursor = start + raw.length;
  }
  push("text", cursor, text.length);
  return tokens;
}

/** Characters X counts against the limit: code points, with each URL at 23. */
export function xCharacterCount(body) {
  return tokenizeBody(body).reduce(
    (total, token) => total + (token.type === "link" ? X_URL_WEIGHT : Array.from(token.text).length),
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

function shortDate(iso) {
  if (!iso) return "Unscheduled";
  const date = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return String(iso);
  return date.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
}

function el(documentRef, tag, className, text) {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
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

function glyph(documentRef, kind, text) {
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
  head.append(avatar(documentRef, identity), who, glyph(documentRef, "x", "𝕏"));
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
  head.append(avatar(documentRef, identity), who, glyph(documentRef, "linkedin", "in"));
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

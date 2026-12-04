/**
 * Which platforms a Typefully post goes to and the text each one gets: the
 * desk's copy of backend/src/promotion/platformCopy.ts and platforms.ts.
 *
 * A unit's body is the shared text every platform of the post receives,
 * plus a section for each platform with its own text, under a heading line
 * ("X", "X thread 2", "Threads post 1", "Substack"). When any platform has
 * its own text the shared text sits under "LinkedIn" (or above the first
 * heading on a post without LinkedIn). Editing the shared text changes every
 * platform without its own section.
 *
 *   PLATFORM_KIND / KIND_PLATFORM   Typefully key <-> the desk's tab kind
 *   platformChoices(unit)           platforms the desk offers for the post
 *   unitPlatforms(unit)             platforms it goes to, in tab order
 *   parseCopy(body)                 { shared, own: { x: [...], ... } } (never throws)
 *   platformPosts(unit, platform, body?) the posts that platform gets
 *   composeCopy({ shared, own, platforms }) the body to save
 */

export const TYPEFULLY_PLATFORMS = ["linkedin", "x", "threads", "substack", "bluesky", "mastodon"];
export const PLATFORM_KIND = { linkedin: "li", x: "x", threads: "threads", substack: "substack", bluesky: "bluesky", mastodon: "mastodon" };
export const KIND_PLATFORM = Object.fromEntries(Object.entries(PLATFORM_KIND).map(([key, kind]) => [kind, key]));
export const PLATFORM_LABEL = { linkedin: "LinkedIn", x: "X", threads: "Threads", substack: "Substack Notes", bluesky: "Bluesky", mastodon: "Mastodon" };
const HEADING_LABEL = { linkedin: "LinkedIn", x: "X", threads: "Threads", substack: "Substack", bluesky: "Bluesky", mastodon: "Mastodon" };

/**
 * Mirrors ALEXEY_SOCIAL_DEFAULT_PLATFORMS and TYPEFULLY_CHANNELS in
 * backend/src/promotion/platforms.ts. Alexey's posts always go to Threads
 * and Substack Notes too (`fixed`: no toggle for them).
 */
const CHANNELS = {
  "alexey-social": { choices: ["linkedin", "x", "threads", "substack"], defaults: ["linkedin", "x", "threads", "substack"], fixed: ["threads", "substack"] },
  "alexey-x": { choices: ["x"], defaults: ["x"] },
  "alexey-linkedin": { choices: ["linkedin"], defaults: ["linkedin"] },
  "dtc-social": { choices: ["linkedin", "x"], defaults: ["linkedin", "x"], limits: { x: 280 } },
  "dtc-x": { choices: ["x"], defaults: ["x"], limits: { x: 280 } },
  "dtc-linkedin": { choices: ["linkedin"], defaults: ["linkedin"] },
};
const THREAD_LIMITS = { threads: 500, bluesky: 300, mastodon: 500 };
const THREAD_PLATFORMS = new Set(["x", "threads", "bluesky", "mastodon"]);
const LINK_WEIGHTS = { x: 23 };

const order = (platforms) => TYPEFULLY_PLATFORMS.filter((platform) => platforms.includes(platform));

export function isTypefullyChannel(channel) {
  return Boolean(CHANNELS[channel]);
}

/** Platforms the desk offers a toggle for: its channel's (less the ones every post keeps), plus any it already goes to. */
export function platformChoices(unit) {
  const fixed = CHANNELS[unit?.channel]?.fixed || [];
  return order([...(CHANNELS[unit?.channel]?.choices || []), ...(unit?.platforms || [])]).filter((platform) => !fixed.includes(platform));
}

/** Platforms every post on this channel keeps (Threads and Substack Notes on Alexey's). */
export function fixedPlatforms(unit) {
  return CHANNELS[unit?.channel]?.fixed || [];
}

/** Platforms the post goes to, in tab order. */
export function unitPlatforms(unit) {
  if (unit?.platforms?.length) return order(unit.platforms);
  return [...(CHANNELS[unit?.channel]?.defaults || [])];
}

const VARIANT_PLATFORMS = { linkedin: "linkedin", x: "x", twitter: "x", threads: "threads", substack: "substack", bluesky: "bluesky", mastodon: "mastodon" };
const VARIANT_HEADING =
  /^(linkedin|x|twitter|threads|substack|bluesky|mastodon)(?:\s+(?:thread|post|tweet|reminder))?(?:\s+\d+(?:\s*\/\s*\d+)?)?(?:\s*\([^()\n]{1,40}\))?\s*:?$/i;
const THREAD_COUNTER = /^\d+\s*\/\s*\d+$/;

/** The Typefully platform a variant heading line names, or null. */
export function headingPlatform(line) {
  const match = VARIANT_HEADING.exec(String(line ?? "").trim());
  return match ? VARIANT_PLATFORMS[match[1].toLowerCase()] : null;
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
 * The body as shared text plus each platform's own posts. Lenient where the
 * backend refuses: a repeated LinkedIn section joins the shared text, and
 * text above a LinkedIn heading is kept in front of it.
 */
export function parseCopy(body) {
  const text = String(body ?? "").replace(/\r\n/g, "\n");
  const preamble = [];
  const sections = [];
  for (const line of text.split("\n")) {
    const platform = headingPlatform(line);
    if (platform) sections.push({ platform, lines: [] });
    else if (sections.length) sections.at(-1).lines.push(line);
    else preamble.push(line);
  }
  if (!sections.length) return { shared: text.trim(), own: {} };
  const own = {};
  for (const { platform, lines } of sections) {
    const content = lines.join("\n").trim();
    if (!content) continue;
    own[platform] = [...(own[platform] || []), ...(THREAD_PLATFORMS.has(platform) ? splitThread(content) : [content])];
  }
  const above = preamble.join("\n").trim();
  const shared = [above, ...(own.linkedin || [])].filter(Boolean).join("\n\n");
  delete own.linkedin;
  return { shared, own };
}

const chars = (text, weight) => Array.from(weight ? text.replace(/https?:\/\/\S+/g, "x".repeat(weight)) : text).length;

/** Split text into posts of at most `limit` characters: at paragraphs, then sentences, then words. */
export function threadPosts(text, limit, weight) {
  const count = (value) => chars(value, weight);
  const trimmed = String(text ?? "").trim();
  if (count(trimmed) <= limit) return trimmed ? [trimmed] : [];
  const pieces = [];
  for (const paragraph of trimmed.split(/\n{2,}/)) {
    let joint = "\n\n";
    const push = (piece) => {
      pieces.push({ text: piece, joint });
      joint = " ";
    };
    if (count(paragraph) <= limit) {
      push(paragraph);
      continue;
    }
    for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
      if (count(sentence) <= limit) {
        push(sentence);
        continue;
      }
      let line = "";
      for (const word of sentence.split(/\s+/)) {
        const next = line ? `${line} ${word}` : word;
        if (count(next) > limit && line) {
          push(line);
          line = word;
        } else line = next;
      }
      if (line) push(line);
    }
  }
  const posts = [];
  for (const { text: piece, joint } of pieces) {
    const last = posts.at(-1);
    if (last !== undefined && count(`${last}${joint}${piece}`) <= limit) posts[posts.length - 1] = `${last}${joint}${piece}`;
    else posts.push(piece);
  }
  return posts;
}

const UTM_SOURCE = /([?&]utm_source=)(linkedin|x|twitter|threads|substack|bluesky|mastodon)\b/gi;
const LINKEDIN_MENTION = /@\[([^\]\n]+)\]\(urn:li:[^)\s]+\)/g;

/** The shared text as one platform posts it: its own link tag, and @Name or the plain name for a LinkedIn mention. */
export function adaptShared(text, platform) {
  const tagged = String(text ?? "").replace(UTM_SOURCE, (_, prefix) => `${prefix}${platform}`);
  if (platform === "linkedin") return tagged;
  return tagged.replace(LINKEDIN_MENTION, (_, name) => (platform === "x" && !/\s/.test(name.trim()) ? `@${name.trim()}` : name.trim()));
}

/** The posts `platform` gets from this body: its own section, or the shared text (cut into a thread where it must be). */
export function platformPosts(unit, platform, body = unit?.body) {
  const { shared, own } = parseCopy(body);
  const limit = CHANNELS[unit?.channel]?.limits?.[platform] ?? THREAD_LIMITS[platform];
  // A post over the platform's limit is cut into a thread, own text included.
  const fit = (list) => (limit ? list.flatMap((post) => threadPosts(post, limit, LINK_WEIGHTS[platform])) : list);
  return fit(own[platform] || [adaptShared(shared, platform)]);
}

/** Platforms of the post that have their own text in this body. */
export function ownPlatforms(unit, body = unit?.body) {
  const { own } = parseCopy(body);
  return unitPlatforms(unit).filter((platform) => own[platform]);
}

function heading(platform, index, count) {
  if (count === 1) return HEADING_LABEL[platform];
  return platform === "x" ? `X thread ${index + 1}` : `${HEADING_LABEL[platform]} post ${index + 1}`;
}

/**
 * The body to save: the shared text, plus a section for each platform of the
 * post with its own text. Own text for a platform the post no longer goes to
 * is dropped, so the backend never sees a section it would refuse.
 */
export function composeCopy({ shared, own = {}, platforms }) {
  const text = String(shared ?? "").trim();
  const sections = [];
  for (const platform of order(platforms).filter((item) => item !== "linkedin")) {
    const posts = (own[platform] || []).map((post) => String(post).trim()).filter(Boolean);
    posts.forEach((post, index) => sections.push(`${heading(platform, index, posts.length)}\n${post}`));
  }
  if (!sections.length) return text;
  return [platforms.includes("linkedin") ? `LinkedIn\n${text}` : text, ...sections].filter(Boolean).join("\n\n");
}

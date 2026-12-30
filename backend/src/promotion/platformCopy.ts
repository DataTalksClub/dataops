/**
 * The text each Typefully platform receives from a unit body.
 *
 * The body is the shared text, which every platform of the post receives,
 * plus a section for each platform with its own text, under a short heading
 * line ("X", "X thread 2", "Threads post 1", "Substack"). When any platform
 * has its own text, the shared text sits under a "LinkedIn" heading (or above
 * the first heading on a post without LinkedIn), the way Mira and the desk
 * write it. Heading lines are never copy. Same parser as the desk
 * (frontend/src/surfaces/promotion-platform-copy.js).
 *
 * Editing the shared text therefore changes every platform without its own
 * section. A body that cannot be split safely is refused, never sent: no
 * platform may receive another platform's section or a heading line.
 */
import { createHash } from 'node:crypto';
import { parseTweet } from 'twitter-text';
import { formatDtcMention } from './brandMention';
import { PromotionError } from './error';
import { THREAD_LIMITS, THREAD_PLATFORMS, X_POST_LIMITS, orderPlatforms, type TypefullyPlatform } from './platforms';

const VARIANT_PLATFORMS: Record<string, TypefullyPlatform> = {
  linkedin: 'linkedin', x: 'x', twitter: 'x', threads: 'threads', substack: 'substack', bluesky: 'bluesky', mastodon: 'mastodon',
};
const VARIANT_HEADING =
  /^(linkedin|x|twitter|threads|substack|bluesky|mastodon)(?:\s+(?:thread|post|tweet|reminder))?(?:\s+\d+(?:\s*\/\s*\d+)?)?(?:\s*\([^()\n]{1,40}\))?\s*:?$/i;
const THREAD_COUNTER = /^\d+\s*\/\s*\d+$/;

export const PLATFORM_LABELS: Record<TypefullyPlatform, string> = {
  linkedin: 'LinkedIn', x: 'X', threads: 'Threads', substack: 'Substack', bluesky: 'Bluesky', mastodon: 'Mastodon',
};

/** The platform a variant heading line names ("x", "linkedin", ...), or null. */
export function variantHeadingPlatform(line: string): TypefullyPlatform | null {
  const match = VARIANT_HEADING.exec(String(line ?? '').trim());
  return match ? VARIANT_PLATFORMS[match[1].toLowerCase()] : null;
}

function splitThread(content: string): string[] {
  const posts: string[] = [];
  let current: string[] = [];
  const flush = () => {
    const post = current.join('\n').trim();
    if (post) posts.push(post);
    current = [];
  };
  for (const line of content.split('\n')) {
    current.push(line);
    if (THREAD_COUNTER.test(line.trim())) flush();
  }
  flush();
  return posts;
}

const refuse = (message: string) => new PromotionError(409, 'ambiguous_platform_copy', message);
const chars = (text: string) => Array.from(text).length;

/** Count X's weighted characters, including its shortened URL and emoji rules. */
export function postLength(text: string, platform?: string): number {
  return platform === 'x' ? parseTweet(text).weightedLength : chars(text);
}

export function xPostOverages(setId: string, posts: readonly string[] = []) {
  const limit = X_POST_LIMITS[setId];
  if (limit === undefined) return [];
  return posts.map((text, index) => ({ post: index + 1, length: postLength(text, 'x'), limit }))
    .filter(({ length }) => length > limit);
}

export function assertXPostLengths(setId: string, posts?: readonly string[]): void {
  const over = xPostOverages(setId, posts);
  if (!over.length) return;
  const detail = over.map(({ post, length }) => `post ${post} is ${length} characters`).join(', ');
  throw new PromotionError(409, 'x_post_too_long',
    `X has a ${over[0].limit}-character limit per post for Typefully social set ${setId} (${detail}). Shorten the copy or split it into explicit X thread posts.`);
}

/** The body as shared text plus each platform's own posts. Throws when it cannot be read one way only. */
export function parseCopy(body: string): {
  shared: string;
  /** Posts of each platform with its own text (never LinkedIn: its section is the shared text). */
  own: Partial<Record<TypefullyPlatform, string[]>>;
  /** Every platform the body has a heading for. */
  headings: TypefullyPlatform[];
} {
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const preamble: string[] = [];
  const sections: Array<{ platform: TypefullyPlatform; heading: string; lines: string[] }> = [];
  for (const line of text.split('\n')) {
    const platform = variantHeadingPlatform(line);
    if (platform) sections.push({ platform, heading: line.trim(), lines: [] });
    else if (sections.length) sections.at(-1)!.lines.push(line);
    else preamble.push(line);
  }
  if (!sections.length) return { shared: text.trim(), own: {}, headings: [] };
  const own: Partial<Record<TypefullyPlatform, string[]>> = {};
  for (const section of sections) {
    const content = section.lines.join('\n').trim();
    if (!content) throw refuse(`The "${section.heading}" section of the copy is empty`);
    const posts = own[section.platform];
    if (posts && !THREAD_PLATFORMS.has(section.platform)) {
      throw refuse(`The copy has more than one ${PLATFORM_LABELS[section.platform]} section; keep one per platform`);
    }
    own[section.platform] = [...(posts || []), ...(THREAD_PLATFORMS.has(section.platform) ? splitThread(content) : [content])];
  }
  const above = preamble.join('\n').trim();
  if (above && own.linkedin) {
    throw refuse('The copy has text above its "LinkedIn" heading; put it under a heading so each platform has one text');
  }
  const headings = orderPlatforms(sections.map((section) => section.platform));
  const shared = above || (own.linkedin ? own.linkedin.join('\n\n') : '');
  delete own.linkedin;
  return { shared, own, headings };
}

/** Split text into posts of at most `limit` characters: at paragraphs, then sentences, then words.
 * Keep words and URLs intact. A token can exceed the limit by itself. */
export function threadPosts(text: string, limit: number): string[] {
  const count = chars;
  const trimmed = text.trim();
  if (count(trimmed) <= limit) return trimmed ? [trimmed] : [];
  // Pieces that fit, each with the separator that joined it to the previous one.
  const pieces: Array<{ text: string; joint: string }> = [];
  trimmed.split(/\n{2,}/).forEach((paragraph) => {
    let joint = '\n\n';
    const push = (text: string) => { pieces.push({ text, joint }); joint = ' '; };
    if (count(paragraph) <= limit) return push(paragraph);
    for (const sentence of paragraph.split(/(?<=[.!?])\s+/)) {
      if (count(sentence) <= limit) { push(sentence); continue; }
      let line = '';
      for (const word of sentence.split(/\s+/)) {
        const next = line ? `${line} ${word}` : word;
        if (count(next) > limit && line) { push(line); line = word; } else line = next;
      }
      if (line) push(line);
    }
  });
  const posts: string[] = [];
  for (const { text, joint } of pieces) {
    const last = posts.at(-1);
    if (last !== undefined && count(`${last}${joint}${text}`) <= limit) posts[posts.length - 1] = `${last}${joint}${text}`;
    else posts.push(text);
  }
  return posts;
}

/**
 * The posts each of `platforms` receives. Platforms without their own
 * section get the shared text, cut into a thread where the platform limits a
 * post (`limits`). Refuses a section for a platform the post does not go to,
 * and a platform left with no text at all.
 */
export function platformPosts(
  body: string,
  platforms: string[],
): Record<string, string[]> {
  const { shared, own, headings } = parseCopy(body);
  const foreign = headings.filter((platform) => !platforms.includes(platform));
  if (foreign.length) {
    throw refuse(`The copy has a section for ${foreign.join(', ')}, which this post does not go to (${platforms.join(', ')})`);
  }
  const out: Record<string, string[]> = {};
  for (const platform of platforms) {
    const limit = THREAD_LIMITS[platform as TypefullyPlatform];
    // A post over the platform's limit is cut into a thread, own text included.
    const fit = (list: string[]) => (limit ? list.flatMap((post) => threadPosts(post, limit)) : list);
    const posts = own[platform as TypefullyPlatform]?.map((post) => formatDtcMention(post, platform));
    if (posts) {
      if (platforms.length === 1 && THREAD_PLATFORMS.has(platform as TypefullyPlatform) && shared) {
        out[platform] = fit([adaptShared(shared, platform), ...posts]);
      } else {
        out[platform] = fit(posts);
      }
      continue;
    }
    if (!shared) throw refuse(`The copy has platform sections but no text for ${platform}`);
    out[platform] = fit([adaptShared(shared, platform)]);
  }
  return out;
}

const UTM_SOURCE = /([?&]utm_source=)(linkedin|x|twitter|threads|substack|bluesky|mastodon)\b/gi;
const LINKEDIN_MENTION = /@\[([^\]\n]+)\]\(urn:li:[^)\s]+\)/g;

/**
 * The shared text as one platform posts it: a link tagged for a platform
 * (utm_source=linkedin) is tagged for this one, and a LinkedIn mention
 * (@[Name](urn:li:...)) becomes @Name on X (a one-word name) or the plain name
 * elsewhere, the way the posts in Typefully write them.
 */
export function adaptShared(text: string, platform: string): string {
  const tagged = formatDtcMention(text, platform).replace(UTM_SOURCE, (_, prefix: string) => `${prefix}${platform}`);
  if (platform === 'linkedin') return tagged;
  return tagged.replace(LINKEDIN_MENTION, (_, name: string) => (platform === 'x' && !/\s/.test(name.trim()) ? `@${name.trim()}` : name.trim()));
}

const norm = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Text with what adaptShared changes per platform taken out: link tags and the mention markup. */
const canonical = (text: string) => norm(text)
  .replace(UTM_SOURCE, (_, prefix: string) => `${prefix}*`)
  .replace(LINKEDIN_MENTION, (_, name: string) => name.trim())
  .replace(/(^|\s)@(?=[\p{L}\p{N}_])/gu, '$1');

/** Whether two post lists say the same thing, however a thread was cut or its links tagged. */
export const samePosts = (a: string[], b: string[]) => canonical(a.join(' ')) === canonical(b.join(' '));

/** A fingerprint of what a platform says, blind to whitespace and thread cuts. */
export const postsHash = (posts: string[]) => createHash('sha256').update(norm(posts.join(' ')), 'utf8').digest('hex').slice(0, 24);

/** postsHash of each platform. */
export function platformHashes(posts: Record<string, string[]>): Record<string, string> {
  return Object.fromEntries(orderPlatforms(Object.keys(posts)).map((platform) => [platform, postsHash(posts[platform])]));
}

function sectionHeading(platform: TypefullyPlatform, index: number, count: number): string {
  if (count === 1) return PLATFORM_LABELS[platform];
  return platform === 'x' ? `X thread ${index + 1}` : `${PLATFORM_LABELS[platform]} post ${index + 1}`;
}

/**
 * The body for these per-platform posts: LinkedIn's text (or the first
 * platform's) is the shared text; a platform that says something else gets
 * its own section. Preserve the boundaries of explicit X threads.
 */
export function composeCopy(posts: Record<string, string[]>): string {
  const platforms = orderPlatforms(Object.keys(posts));
  if (!platforms.length) return '';
  const base = platforms[0];
  const basePosts = posts[base];
  const baseIsThread = THREAD_PLATFORMS.has(base) && basePosts.length > 1;
  if (baseIsThread) {
    const sections: string[] = [];
    for (const platform of platforms) {
      const list = posts[platform];
      list.forEach((post, index) => sections.push(`${sectionHeading(platform, index, list.length)}\n${post.trim()}`));
    }
    return sections.join('\n\n');
  }
  const shared = basePosts.join('\n\n').trim();
  const sections: string[] = [];
  for (const platform of platforms.slice(1)) {
    const list = posts[platform];
    if ((platform !== 'x' || list.length === 1) && samePosts(list, [adaptShared(shared, platform)])) continue;
    list.forEach((post, index) => sections.push(`${sectionHeading(platform, index, list.length)}\n${post.trim()}`));
  }
  if (!sections.length) return shared;
  return [base === 'linkedin' ? `LinkedIn\n${shared}` : shared, ...sections].join('\n\n');
}

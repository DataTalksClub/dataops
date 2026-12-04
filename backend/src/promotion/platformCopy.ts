/**
 * The text each Typefully platform receives from a unit body. A body may carry
 * every platform's copy under a short heading line ("LinkedIn", "X",
 * "X thread 2", "X 1/3", "LinkedIn (reminder)"); the heading is never copy.
 * Same parser as the desk preview (splitSocialBody in
 * frontend/src/surfaces/promotion-preview.js): each X heading starts a tweet,
 * and inside one X section an "n/m" counter line ends a tweet.
 *
 * A body that cannot be split safely is refused rather than sent: no platform
 * may ever receive another platform's section or a heading line.
 */
import { PromotionError } from './model';

const VARIANT_PLATFORMS: Record<string, string> = {
  linkedin: 'linkedin', x: 'x', twitter: 'x', threads: 'threads', substack: 'substack', bluesky: 'bluesky', mastodon: 'mastodon',
};
const VARIANT_HEADING =
  /^(linkedin|x|twitter|threads|substack|bluesky|mastodon)(?:\s+(?:thread|post|tweet|reminder))?(?:\s+\d+(?:\s*\/\s*\d+)?)?(?:\s*\([^()\n]{1,40}\))?\s*:?$/i;
const THREAD_COUNTER = /^\d+\s*\/\s*\d+$/;

/** The platform a variant heading line names ("x", "linkedin", ...), or null. */
export function variantHeadingPlatform(line: string): string | null {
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

/**
 * The posts each of `platforms` receives. Without headings the whole body goes
 * to every platform as one post. With headings, every targeted platform needs
 * its own section, every section must name a targeted platform, and no copy
 * may sit above the first heading.
 */
export function platformPosts(body: string, platforms: string[]): Record<string, string[]> {
  const text = String(body ?? '').replace(/\r\n/g, '\n');
  const preamble: string[] = [];
  const sections: Array<{ platform: string; heading: string; lines: string[] }> = [];
  for (const line of text.split('\n')) {
    const platform = variantHeadingPlatform(line);
    if (platform) sections.push({ platform, heading: line.trim(), lines: [] });
    else if (sections.length) sections.at(-1)!.lines.push(line);
    else preamble.push(line);
  }
  if (!sections.length) return Object.fromEntries(platforms.map((platform) => [platform, [text.trim()]]));

  if (preamble.join('\n').trim()) {
    throw refuse('The copy has text above its first platform heading; put it under a heading such as "LinkedIn" or "X"');
  }
  const foreign = [...new Set(sections.map((section) => section.platform).filter((platform) => !platforms.includes(platform)))];
  if (foreign.length) {
    throw refuse(`The copy has a section for ${foreign.join(', ')}, which this post does not go to (${platforms.join(', ')})`);
  }
  const out: Record<string, string[]> = {};
  for (const section of sections) {
    const content = section.lines.join('\n').trim();
    if (!content) throw refuse(`The "${section.heading}" section of the copy is empty`);
    if (section.platform === 'x') {
      (out.x ||= []).push(...splitThread(content));
    } else if (out[section.platform]) {
      throw refuse(`The copy has more than one ${section.heading.replace(/\s.*$/, '')} section; keep one per platform`);
    } else {
      out[section.platform] = [content];
    }
  }
  const missing = platforms.filter((platform) => !out[platform]);
  if (missing.length) throw refuse(`The copy has platform headings but no section for ${missing.join(', ')}`);
  return out;
}

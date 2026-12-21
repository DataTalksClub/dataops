import type { SponsorDoc } from '../db/sponsorDocs';
import { hostedPublicImageId } from '../guestPhoto';
import { MAX_PUBLIC_IMAGE_BYTES, readPublicImage, validatePublicImage } from '../publicImages';
import { SPONSOR_COPY_MAX_LINES } from '../sponsorDocs/templates';
import { sponsorBlockData } from './sponsorBlocks';
import { loadSponsorFieldGuidelines } from './sponsorFieldGuidelines';

const sentenceSegmenter = new Intl.Segmenter('en', { granularity: 'sentence' });

function sentenceCount(text: string | undefined): number {
  return Array.from(sentenceSegmenter.segment(text?.trim() || '')).filter(({ segment }) => segment.trim()).length;
}

// The SOP calls for short lines without defining a width. Count logical lines
// (including each bullet), wrapping long lines at about 80 characters.
const SHORT_LINE_CHARS = 80;

function shortLineCount(copy: string): number {
  let total = 0;
  for (const raw of copy.split(/\r?\n/)) {
    const line = raw.trim().replace(/\s+/g, ' ');
    if (line) total += Math.ceil(Array.from(line).length / SHORT_LINE_CHARS);
  }
  return total;
}

async function graphicWarning(value: string, portalBase: string, expectedWidth: number, expectedHeight: number): Promise<string | null> {
  const target = `${expectedWidth} × ${expectedHeight}`;
  try {
    const embedded = /^data:image\/(?:png|jpe?g|gif|webp);base64,(.+)$/is.exec(value);
    const imageId = !embedded && new URL(value, portalBase).origin === new URL(portalBase).origin
      ? hostedPublicImageId(value) : null;
    // Read only DataOps storage or the legacy embedded artwork.
    const bytes = embedded && embedded[1].length <= Math.ceil(MAX_PUBLIC_IMAGE_BYTES / 3) * 4
      ? Buffer.from(embedded[1], 'base64')
      : imageId ? (await readPublicImage(imageId)).data : null;
    if (bytes) {
      const { width, height } = validatePublicImage(bytes);
      return width === expectedWidth && height === expectedHeight
        ? null : `Please use a ${target} pixel graphic. This one is ${width} × ${height} pixels.`;
    }
  } catch {
    // A missing or unreadable image still allows the document save.
  }
  return `Could not verify the graphic size. Please check that it is ${target} pixels, or upload it to DataOps to check automatically.`;
}

export async function sponsorGuidelineWarnings(
  doc: Pick<SponsorDoc, 'template' | 'content'>,
  portalBase: string,
): Promise<string[]> {
  if (!doc.template.startsWith('newsletter-')) return [];
  const block = sponsorBlockData(doc);
  const warnings = [];
  const lines = [block.body, block.main_body, block.bullets, block.closing]
    .reduce((sum, copy) => sum + shortLineCount(copy || ''), 0);
  if (lines > SPONSOR_COPY_MAX_LINES) {
    warnings.push(`Please carefully reconsider the sponsored block. It is too long (about ${lines} short lines). Keep it to at most ${SPONSOR_COPY_MAX_LINES} short lines.`);
  }
  if (!block.cta_text || !block.cta_url) {
    warnings.push('Please include a clear call to action with button text and a working link.');
  }
  const limits = await loadSponsorFieldGuidelines();
  const subjectLength = Array.from(doc.content.subjectLine?.trim() || '').length;
  const previewLength = Array.from(doc.content.previewText?.trim() || '').length;
  const titleWords = block.title?.split(/\s+/).length || 0;
  if (subjectLength > limits.subjectChars) {
    warnings.push(`Please shorten the subject to at most ${limits.subjectChars} characters (currently ${subjectLength}).`);
  }
  if (previewLength > limits.previewChars) {
    warnings.push(`Please shorten the preview to at most ${limits.previewChars} characters (currently ${previewLength}).`);
  }
  if (titleWords > limits.titleWords) {
    warnings.push(`Please shorten the title to at most ${limits.titleWords} words (currently ${titleWords}).`);
  }
  const introSentences = sentenceCount(doc.content.intro);
  if (introSentences < limits.introMinSentences || introSentences > limits.introMaxSentences) {
    const target = limits.introMinSentences === limits.introMaxSentences
      ? String(limits.introMinSentences) : `${limits.introMinSentences}–${limits.introMaxSentences}`;
    warnings.push(`Please keep the intro to ${target} ${target === '1' ? 'sentence' : 'sentences'} (currently ${introSentences}).`);
  }
  const bullets = block.bullets?.split('\n').length || 0;
  if (bullets !== limits.bulletCount) {
    warnings.push(`Please include exactly ${limits.bulletCount} bullet points (currently ${bullets}).`);
  }
  const closingSentences = sentenceCount(doc.content.closing);
  if (closingSentences !== limits.closingSentences) {
    warnings.push(`Please use exactly ${limits.closingSentences} ${limits.closingSentences === 1 ? 'sentence' : 'sentences'} in the closing (currently ${closingSentences}).`);
  }
  const posts = doc.content.twitterPost?.split(/\n\s*---\s*\n/).map((post) => post.trim()).filter(Boolean) || [];
  const longPosts = posts.flatMap((post, index) => post.length > limits.postChars ? [index + 1] : []);
  if (longPosts.length) {
    warnings.push(`Please keep each X post to at most ${limits.postChars} characters (over limit: ${longPosts.join(', ')}).`);
  }
  if (block.image_url) {
    const warning = await graphicWarning(block.image_url, portalBase, limits.graphicWidth, limits.graphicHeight);
    if (warning) warnings.push(warning);
  }
  return warnings;
}

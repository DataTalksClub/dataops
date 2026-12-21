import { docsKnowledgeStore } from '../docs/contentApi';
import { parseFrontmatter, splitFrontmatter } from '../docs/frontmatter';
import { NEWSLETTER_SPONSOR_FIELD_LIMITS, SPONSOR_COPY_MAX_LINES, type SponsorDocTemplateDefinition } from '../sponsorDocs/templates';

type FieldLimits = typeof NEWSLETTER_SPONSOR_FIELD_LIMITS;

const SOP_ID = 'sop.newsletter.sponsorship.fill-in-the-sponsored-block-in-the-newsletter';
const SOP_PATH = 'content/02-partnerships-and-revenue/deliver-sponsored-campaigns/sops/complete-the-sponsored-block-in-the-newsletter.md';
const CACHE_MS = 60_000;

/** Read numeric rules from the SOP's Field guidelines list or table. */
export function parseSponsorFieldGuidelines(markdown: string): FieldLimits | null {
  const lines = markdown.split(/\r?\n/);
  const heading = lines.findIndex((line) => /^#{2,6}\s+Field guidelines\s*$/i.test(line));
  if (heading < 0) return null;
  const section = lines.slice(heading + 1);
  const nextHeading = section.findIndex((line) => /^#{1,6}\s/.test(line));
  const rows = nextHeading < 0 ? section : section.slice(0, nextHeading);

  function numbers(field: RegExp): number[] {
    const row = rows.map((line) => line.replace(/^[\s|*-]+|\*\*/g, '').trim())
      .find((line) => field.test(line));
    return (row?.match(/\b\d+\b/g) || []).map(Number).filter((value) => value > 0 && value <= 1000);
  }

  const [subjectChars] = numbers(/^(?:email\s+)?subject\b/i);
  const [previewChars] = numbers(/^(?:email\s+)?(?:inbox\s+)?preview\b/i);
  const [titleWords] = numbers(/^title\b/i);
  const [introMinSentences, introMaxSentences = introMinSentences] = numbers(/^intro\b|^introduction\b/i);
  const [bulletCount] = numbers(/^bullet(?:s| points)\b/i);
  const [closingSentences] = numbers(/^closing\b/i);
  const [postChars = NEWSLETTER_SPONSOR_FIELD_LIMITS.postChars] = numbers(/^x\b|^twitter\b/i);
  const sizeRow = rows.find((line) => /graphics?\s*[*|:]/i.test(line));
  const size = sizeRow?.match(/(\d+)\s*[x×]\s*(\d+)/i);
  const graphicWidth = Number(size?.[1]) || NEWSLETTER_SPONSOR_FIELD_LIMITS.graphicWidth;
  const graphicHeight = Number(size?.[2]) || NEWSLETTER_SPONSOR_FIELD_LIMITS.graphicHeight;
  if (!subjectChars || !previewChars || !titleWords || !introMinSentences || introMaxSentences < introMinSentences || !bulletCount || !closingSentences) {
    return null;
  }
  return { subjectChars, previewChars, titleWords, introMinSentences, introMaxSentences, bulletCount, closingSentences, graphicWidth, graphicHeight, postChars };
}

let cached: { expiresAt: number; limits: Promise<FieldLimits> } | undefined;

export function loadSponsorFieldGuidelines(): Promise<FieldLimits> {
  const store = docsKnowledgeStore();
  if (!store.bucket && !store.offline) return Promise.resolve(NEWSLETTER_SPONSOR_FIELD_LIMITS);
  const read = async (): Promise<FieldLimits> => {
    try {
      const markdown = await store.readFile(SOP_PATH);
      const [frontmatter, body] = splitFrontmatter(markdown);
      if (parseFrontmatter(frontmatter).id === SOP_ID) {
        return parseSponsorFieldGuidelines(body) || NEWSLETTER_SPONSOR_FIELD_LIMITS;
      }
    } catch {
      // Sponsor saves can proceed with the editor defaults while knowledge is unavailable.
    }
    return NEWSLETTER_SPONSOR_FIELD_LIMITS;
  };
  if (store.offline) return read();
  if (!cached || cached.expiresAt <= Date.now()) {
    cached = { expiresAt: Date.now() + CACHE_MS, limits: read() };
  }
  return cached.limits;
}

export async function sponsorTemplateWithFieldGuidelines(definition: SponsorDocTemplateDefinition): Promise<SponsorDocTemplateDefinition> {
  if (!definition.key.startsWith('newsletter-')) return definition;
  const limits = await loadSponsorFieldGuidelines();
  const intro = limits.introMinSentences === limits.introMaxSentences
    ? String(limits.introMinSentences) : `${limits.introMinSentences}–${limits.introMaxSentences}`;
  const closingUnit = limits.closingSentences === 1 ? 'sentence' : 'sentences';
  const hints: Record<string, { label?: string; maxCharsHint?: number; maxWordsHint?: number; minItems?: number }> = {
    subjectLine: { label: `Email Subject Line (≤ ${limits.subjectChars} characters)`, maxCharsHint: limits.subjectChars },
    previewText: { label: `Email Preview Text (≤ ${limits.previewChars} characters)`, maxCharsHint: limits.previewChars },
    title: { label: `Title (≤ ${limits.titleWords} words)`, maxWordsHint: limits.titleWords },
    intro: { label: `Intro (${intro} ${intro === '1' ? 'sentence' : 'sentences'})` },
    bullets: { label: `Bullet Points (exactly ${limits.bulletCount})`, minItems: limits.bulletCount },
    closing: { label: `Closing (${limits.closingSentences} ${closingUnit} with a call to action)` },
    twitterPost: { label: `X (Twitter) Post (≤ ${limits.postChars} characters per tweet)`, maxCharsHint: limits.postChars },
  };

  const placement = definition.sections[0];
  const subjectAndPreview = placement.fields.some((field) => field.key === 'subjectLine')
    ? [`Subject at most ${limits.subjectChars} characters and preview at most ${limits.previewChars} characters.`]
    : [];
  return {
    ...definition,
    guidelines: [
      `Keep the sponsored block to at most ${SPONSOR_COPY_MAX_LINES} short lines.`,
      'Include a clear call to action with a working link.',
      `Use graphics sized ${limits.graphicWidth} × ${limits.graphicHeight} pixels.`,
      ...subjectAndPreview,
      `Title at most ${limits.titleWords} words.`,
      `Intro ${intro} ${intro === '1' ? 'sentence' : 'sentences'}.`,
      `Exactly ${limits.bulletCount} bullet points.`,
      `Closing exactly ${limits.closingSentences} ${closingUnit}.`,
    ],
    sections: [
      ...definition.sections.map((section) => ({ ...section, fields: section.fields.map((field) => ({ ...field, ...hints[field.key] })) })),
    ],
  };
}

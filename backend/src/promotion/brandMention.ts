const X_MENTION = '@DataTalksClub';
const LINKEDIN_MENTION = '@[DataTalksClub](urn:li:organization:71802369)';

// Consume HTTPS links before examining the surrounding prose, including Markdown link targets.
const BRAND_TOKEN = /(?<![\p{L}\p{N}_])https:\/\/[^\s<>"`]+|@+\[DataTalksClub\]\(urn:li:organization:71802369\)|(?<![\p{L}\p{N}_@])@DataTalksClub(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])DataTalks\.?Club(?![\p{L}\p{N}_])/giu;

const isLink = (token: string) => token.toLowerCase().startsWith('https://');
// Existing Typefully imports can include an extra @ before the LinkedIn markup.
const isMention = (token: string) => {
  const name = token.toLowerCase().replace(/^@+(?=\[)/, '@');
  return name === X_MENTION.toLowerCase() || name === LINKEDIN_MENTION.toLowerCase();
};

export function hasUnlinkedDtcBrand(text: string): boolean {
  return Array.from(text.matchAll(BRAND_TOKEN)).some(([token]) => !isLink(token) && !isMention(token));
}

export function formatDtcMention(text: string, platform: string): string {
  if (platform !== 'x' && platform !== 'linkedin') return text;
  const mention = platform === 'x' ? X_MENTION : LINKEDIN_MENTION;
  return text.replace(BRAND_TOKEN, (token) => isMention(token) ? mention : token);
}

export function dtcMentionCount(posts: string[], platform: string): number {
  const mention = platform === 'x' ? X_MENTION : platform === 'linkedin' ? LINKEDIN_MENTION : undefined;
  if (!mention) return 0;
  return posts.reduce((count, post) =>
    count + Array.from(post.matchAll(BRAND_TOKEN)).filter(([token]) => token === mention).length, 0);
}

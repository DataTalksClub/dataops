import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { blockRows, blockText, markdownBlocks, renderIssueEmail } from '../src/newsletter/emailRender';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
// Intentional footer change: the legacy Mailchimp Subscribe link now points
// at the Relay newsletter page. The golden fixture still holds the historical
// bytes, so the shell test normalizes this one href back before comparing.
const LEGACY_SUBSCRIBE_HTML =
  'https://club.us19.list-manage.com/subscribe?u=0d7822ab98152f5afc118c176&amp;id=97178021aa';
const LEGACY_SUBSCRIBE_TEXT =
  'https://club.us19.list-manage.com/subscribe?u=0d7822ab98152f5afc118c176&id=97178021aa';
const NEW_SUBSCRIBE_URL = 'https://datatalks.club/newsletter';
// Intentional footer change: Instagram and TikTok join the social icon row.
// The golden fixture predates them, so the shell test strips both cells.
const INSTAGRAM_URL = 'https://www.instagram.com/datatalksclub/';
const TIKTOK_URL = 'https://www.tiktok.com/@datatalksclub';
const SOCIAL_CELL = (url: string) =>
  new RegExp(`<!--\\[if mso\\]><td align="center" valign="top"><!\\[endif\\]--><table(?:(?!<!--\\[if mso\\]><td).)*?href="${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}".*?<!--\\[if mso\\]></td><!\\[endif\\]-->`);
const golden = JSON.parse(readFileSync(join(__dirname, 'fixtures/newsletter-relay-golden.json'), 'utf8')) as {
  subject: string;
  preheader: string;
  webViewUrl: string;
  forwardUrl: string;
  blocks: { type: string; data: Record<string, string>; rowsSha256: string }[];
  htmlSha256: string;
};

describe('newsletter email renderer (DataOps port of Relay layout)', () => {
  it('renders every block of issue #302 byte for byte like Relay did', () => {
    for (const [index, block] of golden.blocks.entries()) {
      assert.strictEqual(sha(blockRows(block.type, block.data)), block.rowsSha256, `block ${index} (${block.type})`);
    }
  });

  it('fills the #302 shell exactly like Relay (subject, preheader, intro, sections, footer)', () => {
    const email = renderIssueEmail({
      kind: 'weekly',
      subject: golden.subject,
      previewText: golden.preheader,
      blocks: golden.blocks.map(({ type, data }) => ({ type, data })),
      webViewUrl: golden.webViewUrl,
    });
    assert.ok(
      email.html.includes(`<a href="${NEW_SUBSCRIBE_URL}" target="_blank">Subscribe</a>`),
      'HTML Subscribe points at the newsletter page',
    );
    assert.ok(
      email.text.includes(`Subscribe (${NEW_SUBSCRIBE_URL})`),
      'text Subscribe points at the newsletter page',
    );
    assert.ok(!email.html.includes(LEGACY_SUBSCRIBE_HTML), 'legacy HTML Subscribe is gone');
    assert.ok(!email.text.includes(LEGACY_SUBSCRIBE_TEXT), 'legacy text Subscribe is gone');
    for (const url of [INSTAGRAM_URL, TIKTOK_URL]) {
      assert.ok(email.html.includes(`<a href="${url}" target="_blank" rel="noreferrer">`), `HTML icon row links ${url}`);
      assert.ok(email.text.includes(`\n${url}\n`), `text footer lists ${url}`);
    }
    const withoutNewIcons = email.html.replace(SOCIAL_CELL(INSTAGRAM_URL), '').replace(SOCIAL_CELL(TIKTOK_URL), '');
    const normalized = withoutNewIcons.replaceAll(NEW_SUBSCRIBE_URL, LEGACY_SUBSCRIBE_HTML);
    const comparable = normalized.replace(/mailto:\?subject=[^"]*/, golden.forwardUrl);
    assert.strictEqual(sha(comparable), golden.htmlSha256);
  });

  it('escapes raw HTML in Markdown and keeps only http(s)/mailto links', () => {
    assert.deepStrictEqual(markdownBlocks('<img src=x onerror=alert(1)> [a](javascript:x) [b](https://ok.example/?a=1&b=2) [c](mailto:x@y.z)'), [
      '<p>&lt;img src=x onerror=alert(1)&gt; <a href="#" target="_blank">a</a> <a href="https://ok.example/?a=1&amp;b=2" target="_blank">b</a> <a href="mailto:x@y.z" target="_blank">c</a></p>',
    ]);
    const injected = markdownBlocks('[x](https://a.co/`"onmouseover="alert(1)//`)')[0];
    assert.ok(!/<a [^>]*onmouseover/.test(injected), injected);
    assert.deepStrictEqual(markdownBlocks('one\ntwo\n\n- a\n- b'), ['<p>one<br/>two</p>', '<ul><li><p>a</p></li><li><p>b</p></li></ul>']);
  });

  it('writes the plain-text part with links in brackets and the CTA', () => {
    const text = blockText('sponsor', { title: 'T', body: 'See [docs](https://d.example).', cta_text: 'Go', cta_url: 'https://g.example' });
    assert.strictEqual(text, `SPONSORED\n\n\n** T\n${'-'.repeat(60)}\n\nSee docs (https://d.example).\n\nGo (https://g.example)`);
  });

  it('is deterministic: the same draft always gives the same bytes', () => {
    const input = { kind: 'weekly' as const, subject: 'S', previewText: 'P', blocks: golden.blocks.slice(0, 3).map(({ type, data }) => ({ type, data })), webViewUrl: '#' };
    assert.strictEqual(renderIssueEmail(input).html, renderIssueEmail(input).html);
  });
});

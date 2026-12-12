import { describe, it } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { validateBlockData } from '../src/newsletter/blocks';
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
const SLACK_REQUEST_URL = 'https://datatalks.club/slack';
// Normalize the intentionally updated Slack paragraph back for the Relay golden.
const SLACK_REQUEST_HTML = /open a request on the <a href="https:\/\/datatalks\.club\/slack"([^>]+)>DataTalks\.Club Slack page<\/a>\./;
const LEGACY_SLACK_HTML = 'use this <a href="http://join.datatalks.club/"$1>invite link</a>. '
  + 'If you have problems with the invite link, <a href="https://airtable.com/shrhUBN51Jy10fjJq"$1>fill in this form</a>, '
  + "and we'll add you to Slack manually.";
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
    assert.match(email.html, SLACK_REQUEST_HTML);
    assert.ok(email.text.includes(`open a request on the DataTalks.Club Slack page (${SLACK_REQUEST_URL}).`));
    for (const part of [email.html, email.text]) {
      assert.strictEqual(part.split(SLACK_REQUEST_URL).length - 1, 1, 'one Slack request link in each footer');
      assert.doesNotMatch(part, /join\.datatalks\.club|airtable\.com|add you to Slack manually/i);
    }
    const withoutNewIcons = email.html.replace(SOCIAL_CELL(INSTAGRAM_URL), '').replace(SOCIAL_CELL(TIKTOK_URL), '');
    const normalized = withoutNewIcons.replaceAll(NEW_SUBSCRIBE_URL, LEGACY_SUBSCRIBE_HTML)
      .replace(SLACK_REQUEST_HTML, LEGACY_SLACK_HTML);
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

  it("renders a stand-alone sponsor's early CTA as a second button between its opening and its main body", () => {
    const data = {
      kicker: 'SPONSORED', title: 'Sponsor feature', image_url: 'https://datatalks.club/images/sponsor.png', image_link: 'https://c.example/x',
      body: 'A new way to manage your data model.', early_cta_text: 'Start building for free', early_cta_url: 'https://e.example/x',
      main_body: 'Today Example Sponsor launches Automations.', bullets: 'Draft fixes on a branch\nReview every change',
      closing: 'Sign up and connect your warehouse.', cta_text: 'Get started', cta_url: 'https://c.example/x',
    };
    const html = blockRows('sponsor', data);
    const htmlOrder = [
      '<h2 class="last-child">Sponsor feature</h2>',
      `src="${data.image_url}"`,
      '<p class="last-child">A new way to manage your data model.</p>',
      `href="${data.early_cta_url}" target="_blank" class="mceButtonLink"`,
      '<p>Today Example Sponsor launches Automations.</p>',
      '<li><p>Draft fixes on a branch</p></li>',
      '<p class="last-child">Sign up and connect your warehouse.</p>',
      `href="${data.cta_url}" target="_blank" class="mceButtonLink"`,
    ].map((needle) => {
      const at = html.indexOf(needle);
      assert.ok(at >= 0, `missing ${needle}`);
      return at;
    });
    assert.deepStrictEqual(htmlOrder, [...htmlOrder].sort((a, b) => a - b), 'the card reads in the sponsor doc order');
    // Each button twice (the non-Outlook link and the Outlook VML); the image links to the closing CTA.
    assert.strictEqual(html.split(data.early_cta_url).length - 1, 2);
    assert.strictEqual(html.split(data.cta_url).length - 1, 4);
    assert.strictEqual(
      blockText('sponsor', data),
      `SPONSORED\n\n\n** Sponsor feature\n${'-'.repeat(60)}\n\nhttps://c.example/x\n\nA new way to manage your data model.\n\n`
        + 'Start building for free (https://e.example/x)\n\nToday Example Sponsor launches Automations.\n\n'
        + '* Draft fixes on a branch\n* Review every change\n\nSign up and connect your warehouse.\n\nGet started (https://c.example/x)',
    );
    // The early button belongs to sponsor blocks only.
    assert.throws(() => validateBlockData('course_promo', data), /early_cta_text unknown_field/);
    // Without a usable early button the main body just continues the text.
    const single = { ...data, body: `${data.body}\n\n${data.main_body}`, early_cta_text: '', early_cta_url: '', main_body: '' };
    assert.strictEqual(blockRows('sponsor', { ...data, early_cta_url: '' }), blockRows('sponsor', single));
    assert.strictEqual(blockText('sponsor', { ...data, early_cta_url: '' }), blockText('sponsor', single));
  });

  it('renders sponsor blocks staged before the early button existed byte for byte', () => {
    // sha256 of what main produced for this stand-alone card before early_cta_text/early_cta_url/main_body existed:
    // a draft approved or scheduled before the early CTA keeps its payload hash.
    const staged = {
      kicker: 'SPONSORED', title: 'Sponsor feature', image_url: 'https://datatalks.club/images/sponsor.png',
      image_link: 'https://example.com/start?utm_source=datatalksclub-newsletter&utm_content=standalone-closing',
      body: 'A new way to manage your data model.\n\nToday Example Sponsor launches Automations.',
      bullets: 'Draft fixes on a branch\nReview every change', closing: 'Sign up and connect your warehouse.',
      cta_text: 'Get started', cta_url: 'https://example.com/start?utm_source=datatalksclub-newsletter&utm_content=standalone-closing',
    };
    assert.strictEqual(sha(blockRows('sponsor', staged)), '7aad62aee107746af29d78f7f8b3f7d01ea263f4d69e3d865e14d4804d60aec7');
    assert.strictEqual(sha(blockText('sponsor', staged)), '68b783ebdadba8f4154e92b62a5ef3171a3d16d67f3064ad6785b765541f964e');
  });

  it('is deterministic: the same draft always gives the same bytes', () => {
    const input = { kind: 'weekly' as const, subject: 'S', previewText: 'P', blocks: golden.blocks.slice(0, 3).map(({ type, data }) => ({ type, data })), webViewUrl: '#' };
    assert.strictEqual(renderIssueEmail(input).html, renderIssueEmail(input).html);
  });
});

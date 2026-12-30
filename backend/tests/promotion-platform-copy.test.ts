import assert from 'node:assert/strict';
import test from 'node:test';
import { composeCopy, parseCopy, platformHashes, platformPosts, postLength } from '../src/promotion/platformCopy';
import { newUnit, patchUnit, PromotionError, unitInput, type PromoUnit } from '../src/promotion/model';
import { draftImport, openTypefully, unitPosts, type TypefullyDraftRecord } from '../src/promotion/typefully';
import { mergeDraft } from '../src/promotion/typefullyReconcile';
import { ALEXEY_SOCIAL_DEFAULT_PLATFORMS } from '../src/promotion/platforms';

// Shaped like a dtc-social unit whose draft once went out with the headings in it.
const HEADED = [
  'LinkedIn',
  'When models touch tabular data, a pipeline can fail silently.',
  '',
  'Watch the talk: https://example.com/talk',
  '',
  'X thread 1',
  'When models touch tabular data, a pipeline can fail silently.',
  '',
  'X thread 2',
  'The fix is a contract between the model and the table.',
  '',
  'X thread 3',
  'Watch the talk: https://example.com/talk',
].join('\n');

const refused = (fn: () => unknown, pattern: RegExp) =>
  assert.throws(fn, (error: unknown) => error instanceof PromotionError && error.status === 409 && error.code === 'ambiguous_platform_copy' && pattern.test(error.message));

test('a heading-style body becomes a LinkedIn post and an X thread, with no heading lines', () => {
  const posts = platformPosts(HEADED, ['linkedin', 'x']);
  assert.deepEqual(posts.linkedin, ['When models touch tabular data, a pipeline can fail silently.\n\nWatch the talk: https://example.com/talk']);
  assert.deepEqual(posts.x, [
    'When models touch tabular data, a pipeline can fail silently.',
    'The fix is a contract between the model and the table.',
    'Watch the talk: https://example.com/talk',
  ]);
  for (const text of [...posts.x, ...posts.linkedin]) assert.doesNotMatch(text, /^(LinkedIn|X thread \d)$/m);
});

test('the shared text goes to every platform without its own section', () => {
  const posts = platformPosts(HEADED, ['linkedin', 'x', 'threads', 'substack']);
  assert.deepEqual(posts.substack, posts.linkedin);
  assert.deepEqual(posts.threads, posts.linkedin);
  assert.equal(posts.x.length, 3, 'X keeps its own thread');
  // No headings at all: one text everywhere.
  assert.deepEqual(platformPosts('Same copy\n\nwith two paragraphs', ['linkedin', 'x']), {
    linkedin: ['Same copy\n\nwith two paragraphs'], x: ['Same copy\n\nwith two paragraphs'],
  });
  // A LinkedIn section alone is the shared text, so X gets it too.
  assert.deepEqual(platformPosts('LinkedIn\nOnly LinkedIn copy', ['linkedin', 'x']).x, ['Only LinkedIn copy']);
});

test('one X section splits into tweets at its n/m counter lines; Threads posts number too', () => {
  const posts = platformPosts('LinkedIn\nLong post\n\nX\nFirst tweet\n1/2\nSecond tweet\n2/2\n\nThreads post 1\nA\n\nThreads post 2\nB', ['linkedin', 'x', 'threads']);
  assert.deepEqual(posts.x, ['First tweet\n1/2', 'Second tweet\n2/2']);
  assert.deepEqual(posts.threads, ['A', 'B']);
});

test('a long shared text is cut into a thread where the platform limits a post', () => {
  const paragraph = 'word '.repeat(70).trim();
  const body = [paragraph, paragraph, paragraph].join('\n\n');
  const posts = platformPosts(body, ['linkedin', 'threads']);
  assert.deepEqual(posts.linkedin, [body]);
  assert.ok(posts.threads.length > 1 && posts.threads.every((post) => post.length <= 500));
  assert.equal(posts.threads.join(' ').replace(/\s+/g, ' '), body.replace(/\s+/g, ' '));
  // X counts a link as 23 characters, so a short post with a long link stays whole.
  const linked = `See ${'a'.repeat(240)} https://example.com/${'p'.repeat(200)}`;
  assert.equal(postLength(linked, 'x'), 268);
});

test('ambiguous bodies are refused rather than sent', () => {
  refused(() => platformPosts(`${HEADED}\n\nThreads\nA Threads version`, ['linkedin', 'x']), /threads/);
  refused(() => platformPosts('Intro\n\nLinkedIn\nA\n\nX\nB', ['linkedin', 'x']), /above its "LinkedIn" heading/);
  refused(() => platformPosts('LinkedIn\nA\n\nLinkedIn (reminder)\nB\n\nX\nC', ['linkedin', 'x']), /more than one LinkedIn/);
  refused(() => platformPosts('LinkedIn\n\nX\nC', ['linkedin', 'x']), /empty/);
  refused(() => platformPosts('X\nOnly X', ['linkedin', 'x']), /no text for linkedin/);
  refused(() => platformPosts(HEADED, ['x']), /linkedin/);
});

test('composeCopy writes per-platform posts back as the shared text plus own sections', () => {
  const body = composeCopy({ linkedin: ['Long'], x: ['Short'], threads: ['Long'], substack: ['Long'] });
  assert.equal(body, 'LinkedIn\nLong\n\nX\nShort');
  assert.deepEqual(parseCopy(body).own, { x: ['Short'] });
  assert.equal(composeCopy({ linkedin: ['Same'], x: ['Same'] }), 'Same');
  // A thread cut differently from the shared text is not its own text.
  assert.equal(composeCopy({ linkedin: ['One. Two.'], threads: ['One.', 'Two.'] }), 'One. Two.');
  assert.equal(composeCopy({ linkedin: ['L'], x: ['a', 'b'] }), 'LinkedIn\nL\n\nX thread 1\na\n\nX thread 2\nb');
});

test('each platform gets its own link tag and mention form, which does not count as its own text', () => {
  const shared = 'Built with @[DataTalksClub](urn:li:organization:7) and @[Jane Doe](urn:li:person:9): https://x.co/a?utm_source=linkedin&utm_medium=social';
  const posts = platformPosts(shared, ['linkedin', 'x', 'substack']);
  assert.equal(posts.linkedin[0], shared);
  assert.equal(posts.x[0], 'Built with @DataTalksClub and Jane Doe: https://x.co/a?utm_source=x&utm_medium=social');
  assert.equal(posts.substack[0], 'Built with DataTalksClub and Jane Doe: https://x.co/a?utm_source=substack&utm_medium=social');
  // Typefully drafts written that way read back as one shared text.
  assert.equal(composeCopy(posts), shared);
  assert.equal(composeCopy({ linkedin: [shared], x: [shared] }), shared, 'an X post tagged for LinkedIn is still the shared text');
});

function unit(fields: Partial<PromoUnit> = {}): PromoUnit {
  return {
    id: 'u1', occasionKey: 'standalone:x', channel: 'alexey-social', platforms: ['linkedin', 'x'], title: 'Talk', body: 'Shared',
    plannedDate: '2090-01-01', status: 'scheduled', origin: { type: 'custom' }, versions: [], version: 1,
    createdAt: '2090-01-01T00:00:00Z', updatedAt: '2090-01-01T00:00:00Z', createdBy: 'a', updatedBy: 'a', ...fields,
  };
}

function record(platforms: Record<string, string[] | false>): TypefullyDraftRecord {
  return {
    id: 5, status: 'scheduled',
    platforms: Object.fromEntries(Object.entries(platforms).map(([name, posts]) =>
      [name, posts ? { enabled: true, posts: posts.map((text) => ({ text })) } : { enabled: false }])),
  };
}

const linked = (fields: Partial<PromoUnit>, base: Record<string, string[]>) =>
  unit({ ...fields, typefully: { socialSetId: '188312', draftId: '5', managedDraftId: '5', syncedAt: 'then', copyHashes: platformHashes(base) } });

test('social drafts require a DTC mention in every section and allow HTTPS links', () => {
  const draft = unit({ channel: 'dtc-social', status: 'draft' });
  const actor = { id: 'editor' };
  const now = '2090-01-01T00:00:00Z';
  const invalid = (error: unknown) =>
    error instanceof PromotionError && error.status === 400 && error.code === 'invalid_social_mention';
  for (const body of [
    'Follow DataTalksClub.',
    'Follow DataTalks.Club.',
    'Visit datatalks.club/events.',
    'Visit http://datatalks.club/events.',
    'LinkedIn\nFollow @DataTalksClub.\n\nX\nFollow DataTalksClub.',
    'Follow @[DataTalksClub](urn:li:organization:999).',
  ]) {
    assert.throws(() => newUnit('id', unitInput({ ...draft, body }), actor, now), invalid);
    assert.throws(() => patchUnit(draft, { body }, actor, now), invalid);
  }
  const body = 'Follow @DataTalksClub or @[DataTalksClub](urn:li:organization:71802369). '
    + 'Visit [events](https://datatalks.club/events) or https://example.com/wiki/(DataTalksClub).';
  assert.equal(newUnit('id', unitInput({ ...draft, body }), actor, now).body, body);
  assert.equal(patchUnit(unit({ channel: 'email' }), { body: 'From DataTalks.Club.' }, actor, now).body, 'From DataTalks.Club.');
});

test('Typefully sends native DTC mentions on shared and platform-specific copy', async (t) => {
  const mention = '@[DataTalksClub](urn:li:organization:71802369)';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    requests.push(JSON.parse(String(init.body)));
    return new Response(JSON.stringify({ id: 77, status: 'draft' }), { status: 200 });
  });
  const oldKey = process.env.TYPEFULLY_API_KEY;
  process.env.TYPEFULLY_API_KEY = 'mock-key';
  t.after(() => {
    if (oldKey === undefined) delete process.env.TYPEFULLY_API_KEY;
    else process.env.TYPEFULLY_API_KEY = oldKey;
  });
  const requests: Array<{ platforms: Record<string, { posts: Array<{ text: string }> }> }> = [];
  const remote = await openTypefully();
  await remote.create(dtcUnit('Join @DataTalksClub.'), '182343');
  await remote.create(dtcUnit(`LinkedIn\nJoin @${mention}.\n\nX\nFollow ${mention}.`), '182343');
  assert.equal(requests[0].platforms.linkedin.posts[0].text, `Join ${mention}.`);
  assert.equal(requests[0].platforms.x.posts[0].text, 'Join @DataTalksClub.');
  assert.equal(requests[1].platforms.linkedin.posts[0].text, `Join ${mention}.`);
  assert.equal(requests[1].platforms.x.posts[0].text, 'Follow @DataTalksClub.');
  await assert.rejects(remote.create(dtcUnit('Follow DataTalksClub.'), '182343'), /Use @DataTalksClub/);
  assert.equal(requests.length, 2);
});

test('correcting plain DTC text sends the mention even when the words did not change', () => {
  const base = { linkedin: ['Follow DataTalksClub.'], x: ['Follow DataTalksClub.'] };
  const current = linked({ body: 'Follow DataTalksClub.' }, base);
  const merge = mergeDraft(current, { ...current, body: 'Follow @DataTalksClub.' }, record(base));
  assert.deepEqual(merge.conflicts, []);
  assert.deepEqual(merge.unchanged, []);
  assert.deepEqual(merge.posts, {
    linkedin: ['Follow @[DataTalksClub](urn:li:organization:71802369).'],
    x: ['Follow @DataTalksClub.'],
  });
});

test('a LinkedIn edit propagates; platforms switched on and texts written in Typefully survive', () => {
  // DataOps last wrote LinkedIn + X with the shared text; since then Threads was switched on in Typefully
  // and X got its own shorter text there.
  const current = linked({ body: 'Shared' }, { linkedin: ['Shared'], x: ['Shared'] });
  const draft = record({ linkedin: ['Shared'], x: ['Short X'], threads: ['Shared'], substack: false });
  const merge = mergeDraft(current, { ...current, body: 'Shared, edited' }, draft);
  assert.deepEqual(merge.conflicts, []);
  assert.deepEqual(merge.platforms, ['linkedin', 'x', 'threads']);
  assert.deepEqual(merge.posts, { linkedin: ['Shared, edited'], x: ['Short X'], threads: ['Shared, edited'] });
  assert.deepEqual(merge.fromTypefully, ['x', 'threads']);
  assert.deepEqual(merge.removed, []);
  assert.equal(merge.body, 'LinkedIn\nShared, edited\n\nX\nShort X');
});

test('switching Threads and Substack on sends only them: platforms Typefully holds with the same words stay as they are', () => {
  // X was written with LinkedIn's link tag; it still says the same thing, so it is not resent with utm_source=x.
  const shared = 'Join us https://a.io/?utm_source=linkedin';
  const current = linked({ body: shared, platforms: ['linkedin', 'x'] }, { linkedin: [shared], x: [shared] });
  const draft = record({ linkedin: [shared], x: [shared], threads: false, substack: false });
  const merge = mergeDraft(current, { ...current, platforms: ['linkedin', 'x', 'threads', 'substack'] }, draft);
  assert.deepEqual(merge.unchanged, ['linkedin', 'x']);
  assert.deepEqual(merge.posts.threads, ['Join us https://a.io/?utm_source=threads']);
  assert.equal(merge.copyHashes.x, platformHashes({ x: [shared] }).x, 'the baseline is what Typefully keeps');
  assert.deepEqual(ALEXEY_SOCIAL_DEFAULT_PLATFORMS, ['linkedin', 'x', 'threads', 'substack']);
});

test('an owner taking a platform off is sent; the same platform edited on both sides is a conflict', () => {
  const current = linked({ platforms: ['linkedin', 'x', 'threads'] }, { linkedin: ['Shared'], x: ['Shared'], threads: ['Shared'] });
  const draft = record({ linkedin: ['Shared'], x: ['Shared'], threads: ['Shared'] });
  const off = mergeDraft(current, { ...current, platforms: ['linkedin', 'x'] }, draft);
  assert.deepEqual(off.removed, ['threads']);
  assert.deepEqual(off.platforms, ['linkedin', 'x']);
  const edited = record({ linkedin: ['Typefully edit'], x: ['Shared'], threads: ['Shared'] });
  assert.deepEqual(mergeDraft(current, { ...current, body: 'DataOps edit' }, edited).conflicts, ['linkedin']);
  // A unit read before baselines existed must sync first.
  assert.throws(() => mergeDraft(unit(), unit(), draft), (error: unknown) => error instanceof PromotionError && error.code === 'typefully_baseline_missing');
});

test('linking takes the draft platforms always, and its copy when the unit is live', () => {
  const draft = record({ linkedin: ['Long'], x: ['Short'], threads: ['Long'], substack: false });
  const live = draftImport(unit(), draft);
  assert.deepEqual(live.platforms, ['linkedin', 'x', 'threads']);
  assert.equal(live.body, 'LinkedIn\nLong\n\nX\nShort');
  const pending = draftImport(unit({ status: 'draft', body: 'Mira copy' }), draft);
  assert.equal(pending.body, 'Mira copy');
  assert.deepEqual(Object.keys(pending.copyHashes), ['linkedin', 'x', 'threads']);
});

test('Typefully receives per-platform posts, switch-offs, and nothing for a body it cannot split', async (t) => {
  process.env.TYPEFULLY_API_KEY = 'mock-key';
  t.after(() => { delete process.env.TYPEFULLY_API_KEY; });
  const sent: Array<{ method: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    sent.push({ method: String(init.method), body });
    return new Response(JSON.stringify({ id: 77, status: 'draft', scheduled_date: null }), { status: 200 });
  });
  const remote = await openTypefully();
  const created = await remote.create(unit({ channel: 'dtc-social', body: HEADED }), '182343');
  assert.equal(sent.length, 1);
  const platforms = sent[0].body.platforms;
  assert.equal(platforms.x.posts.length, 3);
  assert.equal(platforms.linkedin.posts.length, 1);
  assert.ok(!JSON.stringify(platforms).includes('X thread'));
  assert.deepEqual(Object.keys(created.copyHashes!), ['linkedin', 'x']);

  await remote.update({ socialSetId: '188312', draftId: '77', syncedAt: 'now' }, null, unit({ status: 'approved' }), ['threads']);
  assert.deepEqual(sent[1].body.platforms.threads, { enabled: false });
  assert.deepEqual(sent[1].body.platforms.x, { enabled: true, posts: [{ text: 'Shared' }] });
  await remote.update({ socialSetId: '188312', draftId: '77', syncedAt: 'now' }, null,
    unit({ status: 'approved', platforms: ['linkedin', 'x', 'threads'] }), [], ['linkedin', 'x']);
  assert.deepEqual(Object.keys(sent[2].body.platforms), ['threads'], 'skipped platforms are left out of the PATCH');

  await assert.rejects(remote.update({ socialSetId: '182343', draftId: '77', syncedAt: 'now' }, null, unit({ body: 'X\nOnly X' })),
    (error: unknown) => error instanceof PromotionError && error.status === 409);
  assert.equal(sent.length, 3, 'no request is made for over-limit copy');
});

test('Cube X-only five-part thread round-trips through composeCopy and platformPosts with current and canonical headings', () => {
  const parts = [
    'Cube turns raw warehouse tables into a semantic layer your BI tools and AI agents share.',
    'Without a semantic layer, every dashboard and agent re-invents metrics slightly differently.',
    'With Cube, definitions live in code: measures, dimensions, joins, and access policies in one place.',
    'That means faster queries, governed data access, and consistent answers across SQL, REST, and MCP.',
    'Try Cube with your stack and see how teams keep analytics reliable: https://cube.dev/',
  ];

  // Canonical headings: X thread 1..5
  const canonical = parts.map((text, idx) => `X thread ${idx + 1}\n${text}`).join('\n\n');
  assert.equal(composeCopy({ x: parts }), canonical, 'composeCopy must preserve X-only thread boundaries');
  assert.deepEqual(platformPosts(canonical, ['x']), { x: parts });

  // Current headings: part 1 as preamble + X thread 2..5
  const currentHeadings = [parts[0], ...parts.slice(1).map((text, idx) => `X thread ${idx + 2}\n${text}`)].join('\n\n');
  assert.deepEqual(platformPosts(currentHeadings, ['x']), { x: parts });

  // Legitimate inbound Typefully edit on an X-only 5-part thread must not collapse the thread
  const baseUnit = linked({ channel: 'alexey-x', platforms: ['x'], body: currentHeadings }, { x: parts });
  const editedParts = [...parts];
  editedParts[2] = 'With Cube, definitions live in versioned code: measures, dimensions, joins, and access policies.';
  const merge = mergeDraft(baseUnit, baseUnit, record({ x: editedParts }), false);
  assert.deepEqual(merge.conflicts, []);
  assert.deepEqual(merge.fromTypefully, ['x']);
  assert.deepEqual(platformPosts(merge.body!, ['x']), { x: editedParts });
  assert.match(merge.body!, /^X thread 1\n/);
  assert.match(merge.body!, /\n\nX thread 5\n/);
});

/** A dtc-social unit carrying `body`, the way the Approve sync sends it. */
function dtcUnit(body: string, channel: PromoUnit['channel'] = 'dtc-social'): PromoUnit {
  return {
    id: 'u1', occasionKey: 'standalone:x', channel, platforms: ['linkedin', 'x'], title: 'Talk', body,
    plannedDate: '2090-01-01', status: 'approved', origin: { type: 'custom' }, versions: [], version: 1,
    createdAt: '2090-01-01T00:00:00Z', updatedAt: '2090-01-01T00:00:00Z', createdBy: 'a', updatedBy: 'a',
  };
}

test('X uses weighted length, including shortened URLs and Unicode', () => {
  const url = `https://example.com/${'p'.repeat(220)}`;
  const atLimit = `${'a'.repeat(256)} ${url}`;
  assert.equal(postLength(url, 'x'), 23);
  assert.deepEqual(unitPosts(dtcUnit(atLimit)).x, [atLimit]);
  assert.throws(() => unitPosts(dtcUnit(`a${atLimit}`)), /281 characters/);
  assert.equal(postLength('界'.repeat(140), 'x'), 280);
  assert.equal(postLength('👩‍💻', 'x'), 2);
});

test('X thread boundaries survive when the text matches LinkedIn', () => {
  const posts = { linkedin: ['One. Two.'], x: ['One.', 'Two.'] };
  assert.deepEqual(unitPosts(dtcUnit(composeCopy(posts))), posts);
  const previous = { linkedin: ['One. Two.'], x: ['One. Two.'] };
  const draft = { id: 8, status: 'draft', platforms: {
    linkedin: { enabled: true, posts: [{ text: 'One. Two.' }] },
    x: { enabled: true, posts: [{ text: 'One. Two.' }] },
  } };
  const current = { ...dtcUnit(composeCopy(previous)), typefully: { copyHashes: platformHashes(previous) } };
  const merge = mergeDraft(current, { ...current, body: composeCopy(posts) }, draft);
  assert.deepEqual(merge.posts.x, posts.x);
  assert.deepEqual(merge.unchanged, ['linkedin']);
});

test("Alexey's set keeps long X posts whole and LinkedIn is never cut", () => {
  const long = `Shared lead. ${'word '.repeat(120).trim()}`;
  assert.deepEqual(unitPosts(dtcUnit(long, 'alexey-social')).x, [long]);
  assert.deepEqual(unitPosts(dtcUnit(long, 'alexey-social'), '311017').x, [long]);
  assert.deepEqual(unitPosts(dtcUnit(`LinkedIn\n${long}\n\nX\nShort post`)).linkedin, [long]);
});

test('an over-limit X post is refused before requesting draft creation', async (t) => {
  const token = 'x'.repeat(300);
  const body = `LinkedIn\nShort shared text.\n\nX\n${token}`;
  assert.throws(() => unitPosts(dtcUnit(body)), (error: unknown) =>
    error instanceof PromotionError && error.status === 409 && error.code === 'x_post_too_long' && /280-character limit.*300 characters/.test(error.message));
  assert.throws(() => unitPosts(dtcUnit(token)), (error: unknown) =>
    error instanceof PromotionError && error.status === 409 && error.code === 'x_post_too_long');

  process.env.TYPEFULLY_API_KEY = 'mock-key';
  t.after(() => { delete process.env.TYPEFULLY_API_KEY; });
  const sent: Array<{ method: string; body: unknown }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    sent.push({ method: String(init.method), body: init.body ? JSON.parse(String(init.body)) : null });
    return new Response(JSON.stringify({ id: 77, status: 'draft', scheduled_date: null }), { status: 200 });
  });
  const remote = await openTypefully();
  await assert.rejects(remote.create(dtcUnit(body), '182343'), (error: unknown) =>
    error instanceof PromotionError && error.code === 'x_post_too_long');
  assert.equal(sent.length, 0, 'no request is made for over-limit copy');
});

test('a time-only Typefully schedule checks its retained X copy before PATCH', async (t) => {
  process.env.TYPEFULLY_API_KEY = 'mock-key';
  t.after(() => { delete process.env.TYPEFULLY_API_KEY; });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    calls.push(String(init.method));
    return Response.json({ id: 77, platforms: { x: { enabled: true, posts: [{ text: 'a'.repeat(281) }] } } });
  });
  const remote = await openTypefully();
  await assert.rejects(remote.update({ draftId: '77', socialSetId: '182343' }, '2090-01-01T10:00:00Z'),
    /280-character limit.*281 characters/);
  assert.deepEqual(calls, ['GET']);
});

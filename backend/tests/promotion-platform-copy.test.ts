import assert from 'node:assert/strict';
import test from 'node:test';
import { composeCopy, parseCopy, platformHashes, platformPosts, postLength, threadPosts } from '../src/promotion/platformCopy';
import { newUnit, patchUnit, PromotionError, unitInput, type PromoUnit } from '../src/promotion/model';
import { DTC_X_POST_LIMIT, draftImport, openTypefully, unitPosts, type TypefullyDraftRecord } from '../src/promotion/typefully';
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
  const posts = platformPosts(body, ['linkedin', 'threads'], { threads: 500 });
  assert.deepEqual(posts.linkedin, [body]);
  assert.ok(posts.threads.length > 1 && posts.threads.every((post) => post.length <= 500));
  assert.equal(posts.threads.join(' ').replace(/\s+/g, ' '), body.replace(/\s+/g, ' '));
  // X counts a link as 23 characters, so a short post with a long link stays whole.
  const linked = `See ${'a'.repeat(240)} https://example.com/${'p'.repeat(200)}`;
  assert.equal(threadPosts(linked, 280, 23).length, 1);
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
  assert.equal(sent.length, 3, 'no request is made for copy that cannot be split');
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

// ── DTC X 280-character threads from real prod bodies (Hub-Task 0ad1d6b7) ──
// Bodies below are verbatim from prod (`dataops promotion show`, 2026-12-12):
// unit 0c9e08ab (Post: Podcast Hrishi Olickel, the 1,286-character body that
// went out as one X post), and the two scheduled MediaGen units 0c7703db and
// db851321 Mira hand-fixed in Typefully. They pin the splitter, not the copy.
const HRISHI_BODY = "LinkedIn\nWhen models touch tabular data, a pipeline can fail silently. Hrishi Olickel, co-founder and CEO of Southbridge AI, joins the DataTalks.Club podcast to talk about Building Reliable Data Pipelines with AI Agents.\n\nWe will talk about putting AI agents to work inside messy operational data pipelines, deterministic code guards around model steps, and testing pipelines against checked edge cases.\n\nJoin us live on Monday, 14 December 2026 at 12:30 CET.\n\nBuilding Reliable Data Pipelines with AI Agents\nhttps://luma.com/856s799e\n\nSend your questions for Hrishi in advance: https://qna.dtcdev.click/r/podcast-data-pipelines-ai-agents\n\nX thread 1\nWhen models touch tabular data, a pipeline can fail silently. Hrishi Olickel, co-founder and CEO of Southbridge AI, joins the DataTalks.Club podcast to talk about Building Reliable Data Pipelines with AI Agents.\n\nX thread 2\nThe conversation covers putting AI agents to work inside messy operational data pipelines, deterministic code guards around model steps, and testing pipelines against checked edge cases.\n\nX thread 3\nLive on Monday, 14 December 2026 at 12:30 CET.\nBuilding Reliable Data Pipelines with AI Agents\nhttps://luma.com/856s799e\n\nAsk your questions in advance: https://qna.dtcdev.click/r/podcast-data-pipelines-ai-agents";

const MEDIAGEN_MON_BODY = "Module 2 of Production AI Agents for Generative Media starts today.\n\nThis week we make it intelligent: give an agent GPU models as tools, let it start and stop the GPUs it needs, and add a reviewer that sends a keyframe back for regeneration before any video is made.\n\nHomework 2 is a Media Agent: a 10-second ad plus an execution trace. It is due on Monday, 14 December 2026.\n\nThe materials are public, so you can follow along with your own GPU access:\nhttps://github.com/DataTalksClub/production-ai-agents-for-media-generation";

const MEDIAGEN_NEXT_BODY = "Module 3 of Production AI Agents for Generative Media starts today.\n\nThis week we make it scale: run the same generation for every record over parallel Jobs, survive an interrupted Spot run without paying twice, and stop the run when it breaks a spending or quality limit.\n\nHomework 3 is the Factory Scale Challenge: all 200 records over 10 Jobs in parallel. It is due on Monday, 21 December 2026.\n\nThe materials are public, so you can follow along with your own GPU access:\nhttps://github.com/DataTalksClub/production-ai-agents-for-media-generation";


/** A dtc-social unit carrying `body`, the way the Approve sync sends it. */
function dtcUnit(body: string, channel: PromoUnit['channel'] = 'dtc-social'): PromoUnit {
  return {
    id: 'u1', occasionKey: 'standalone:x', channel, platforms: ['linkedin', 'x'], title: 'Talk', body,
    plannedDate: '2090-01-01', status: 'approved', origin: { type: 'custom' }, versions: [], version: 1,
    createdAt: '2090-01-01T00:00:00Z', updatedAt: '2090-01-01T00:00:00Z', createdBy: 'a', updatedBy: 'a',
  };
}

test('the Hrishi body posts LinkedIn whole and X as a 3-post thread within 280', () => {
  assert.equal(HRISHI_BODY.length, 1286);
  const posts = unitPosts(dtcUnit(HRISHI_BODY));
  assert.equal(posts.linkedin.length, 1, 'LinkedIn is never cut');
  assert.equal(posts.linkedin[0].length, 629);
  assert.ok(!/^(LinkedIn|X thread \d)$/m.test(posts.linkedin[0]), 'no heading lines in the copy');
  assert.deepEqual(posts.x, [
    'When models touch tabular data, a pipeline can fail silently. Hrishi Olickel, co-founder and CEO of Southbridge AI, joins the DataTalks.Club podcast to talk about Building Reliable Data Pipelines with AI Agents.',
    'The conversation covers putting AI agents to work inside messy operational data pipelines, deterministic code guards around model steps, and testing pipelines against checked edge cases.',
    'Live on Monday, 14 December 2026 at 12:30 CET.\nBuilding Reliable Data Pipelines with AI Agents\nhttps://luma.com/856s799e\n\nAsk your questions in advance: https://qna.dtcdev.click/r/podcast-data-pipelines-ai-agents',
  ]);
  for (const post of posts.x) {
    assert.ok(postLength(post, 'x') <= DTC_X_POST_LIMIT, `X post over the limit: ${post.length} chars`);
    assert.doesNotMatch(post, /^(LinkedIn|X thread \d)$/m);
  }
});

test('the MediaGen bodies post LinkedIn whole and X as 2-post threads within 280', () => {
  for (const [body, first, second] of [
    [MEDIAGEN_MON_BODY, 'Module 2', 'Homework 2'],
    [MEDIAGEN_NEXT_BODY, 'Module 3', 'Homework 3'],
  ] as const) {
    const posts = unitPosts(dtcUnit(body));
    assert.deepEqual(posts.linkedin, [body], 'LinkedIn carries the shared text unsplit');
    assert.equal(posts.x.length, 2);
    assert.ok(posts.x[0].startsWith(first) && posts.x[0].endsWith('made.') || posts.x[0].endsWith('limit.'), 'first post breaks at a sentence boundary');
    assert.ok(posts.x[1].startsWith(second), 'second post starts at a paragraph boundary');
    for (const post of posts.x) assert.ok(postLength(post, 'x') <= DTC_X_POST_LIMIT);
    assert.equal(posts.x.join(' ').replace(/\s+/g, ' '), body.replace(/\s+/g, ' '), 'the thread says the whole body');
  }
  const mon = unitPosts(dtcUnit(MEDIAGEN_MON_BODY));
  assert.deepEqual(mon.x, [
    'Module 2 of Production AI Agents for Generative Media starts today.\n\nThis week we make it intelligent: give an agent GPU models as tools, let it start and stop the GPUs it needs, and add a reviewer that sends a keyframe back for regeneration before any video is made.',
    'Homework 2 is a Media Agent: a 10-second ad plus an execution trace. It is due on Monday, 14 December 2026.\n\nThe materials are public, so you can follow along with your own GPU access:\nhttps://github.com/DataTalksClub/production-ai-agents-for-media-generation',
  ]);
});

test('a long URL stays whole in one X post and counts 23 characters', () => {
  const url = `https://example.com/${'p'.repeat(220)}`;
  assert.ok(url.length > 200);
  const body = `Episode twelve is out now. ${'We dig into reliable pipelines with a guest who runs them in production every day. '.repeat(4)}Watch it here: ${url} Send your questions in advance for the live Q&A session afterwards.`;
  assert.ok(postLength(body, 'x') > 280, 'the body must thread even with the link counting 23');
  const posts = unitPosts(dtcUnit(body));
  assert.ok(posts.x.length > 1, 'long shared text still threads');
  const holders = posts.x.filter((post) => post.includes(url));
  assert.equal(holders.length, 1, 'the URL is never split across posts');
  assert.ok(holders[0].includes(`${url}`));
  assert.ok(!holders[0].includes(`${url.slice(0, 40)} ${url.slice(40)}`), 'no whitespace was cut into the URL');
  for (const post of posts.x) assert.ok(postLength(post, 'x') <= DTC_X_POST_LIMIT);
  assert.ok(postLength(url, 'x') === 23, 'a link counts 23 however long it is');
});

test("Alexey's set keeps long X posts whole and LinkedIn is never cut anywhere", () => {
  const long = `Shared lead. ${'word '.repeat(120).trim()}`;
  assert.ok(long.length > 280);
  const alexey = unitPosts(dtcUnit(long, 'alexey-social'));
  assert.deepEqual(alexey.x, [long], "Alexey's set 188312 allows long X posts");
  const big = `${'Sentence one. '.repeat(60)}${'Sentence two. '.repeat(60)}`;
  const dtc = unitPosts(dtcUnit(big));
  assert.deepEqual(dtc.linkedin, [big.trim()], 'LinkedIn carries even a very long text unsplit');
  assert.ok(dtc.x.length > 1 && dtc.x.every((post) => postLength(post, 'x') <= DTC_X_POST_LIMIT));
});

test('an X body that cannot be split is refused and never sent to Typefully', async (t) => {
  const token = 'x'.repeat(300);
  const body = `LinkedIn\nShort shared text.\n\nX\n${token}`;
  assert.throws(() => unitPosts(dtcUnit(body)), (error: unknown) =>
    error instanceof PromotionError && error.status === 409 && error.code === 'x_post_too_long' && /nothing was sent/i.test(error.message));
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
  assert.equal(sent.length, 0, 'no request is made for copy that cannot be split');
});

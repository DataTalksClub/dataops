import assert from 'node:assert/strict';
import test from 'node:test';
import { platformPosts } from '../src/promotion/platformCopy';
import { PromotionError, type PromoUnit } from '../src/promotion/model';
import { openTypefully } from '../src/promotion/typefully';

// Shaped like a dtc-social unit whose draft went out with the headings in it.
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
  const posts = platformPosts(HEADED, ['x', 'linkedin']);
  assert.deepEqual(posts.linkedin, ['When models touch tabular data, a pipeline can fail silently.\n\nWatch the talk: https://example.com/talk']);
  assert.deepEqual(posts.x, [
    'When models touch tabular data, a pipeline can fail silently.',
    'The fix is a contract between the model and the table.',
    'Watch the talk: https://example.com/talk',
  ]);
  for (const text of [...posts.x, ...posts.linkedin]) assert.doesNotMatch(text, /^(LinkedIn|X thread \d)$/m);
});

test('one X section splits into tweets at its n/m counter lines', () => {
  const posts = platformPosts('LinkedIn\nLong post\n\nX\nFirst tweet\n1/2\nSecond tweet\n2/2', ['x', 'linkedin']);
  assert.deepEqual(posts.x, ['First tweet\n1/2', 'Second tweet\n2/2']);
  assert.deepEqual(posts.linkedin, ['Long post']);
});

test('a body without headings goes to every platform as one post', () => {
  assert.deepEqual(platformPosts('Same copy everywhere\n\nwith two paragraphs', ['x', 'linkedin']), {
    x: ['Same copy everywhere\n\nwith two paragraphs'],
    linkedin: ['Same copy everywhere\n\nwith two paragraphs'],
  });
});

test('ambiguous bodies are refused rather than sent', () => {
  refused(() => platformPosts(`${HEADED}\n\nThreads\nA Threads version`, ['x', 'linkedin']), /threads/);
  refused(() => platformPosts('LinkedIn\nOnly LinkedIn copy', ['x', 'linkedin']), /no section for x/);
  refused(() => platformPosts('Intro\n\nLinkedIn\nA\n\nX\nB', ['x', 'linkedin']), /above its first platform heading/);
  refused(() => platformPosts('LinkedIn\nA\n\nLinkedIn (reminder)\nB\n\nX\nC', ['x', 'linkedin']), /more than one LinkedIn/);
  refused(() => platformPosts('LinkedIn\n\nX\nC', ['x', 'linkedin']), /empty/);
});

function unit(body: string): PromoUnit {
  return {
    id: 'u1', occasionKey: 'standalone:x', channel: 'dtc-social', title: 'Talk', body, plannedDate: '2090-01-01',
    status: 'approved', origin: { type: 'custom' }, versions: [], version: 1,
    createdAt: '2090-01-01T00:00:00Z', updatedAt: '2090-01-01T00:00:00Z', createdBy: 'a', updatedBy: 'a',
  };
}

test('Typefully receives per-platform posts, and nothing for a body it cannot split', async (t) => {
  process.env.TYPEFULLY_API_KEY = 'mock-key';
  t.after(() => { delete process.env.TYPEFULLY_API_KEY; });
  const sent: Array<{ method: string; body: any }> = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const body = init.body ? JSON.parse(String(init.body)) : null;
    sent.push({ method: String(init.method), body });
    return new Response(JSON.stringify({ id: 77, status: 'draft', scheduled_date: null }), { status: 200 });
  });
  const remote = await openTypefully();
  await remote.create(unit(HEADED), '182343', ['x', 'linkedin']);
  assert.equal(sent.length, 1);
  const platforms = sent[0].body.platforms;
  assert.equal(platforms.x.posts.length, 3);
  assert.equal(platforms.linkedin.posts.length, 1);
  assert.ok(!JSON.stringify(platforms).includes('X thread'));
  assert.ok(!platforms.linkedin.posts[0].text.startsWith('LinkedIn'));

  await assert.rejects(remote.update({ socialSetId: '182343', draftId: '77', syncedAt: 'now' }, null, unit('LinkedIn\nOnly'), ['x', 'linkedin']),
    (error: unknown) => error instanceof PromotionError && error.status === 409);
  assert.equal(sent.length, 1, 'no request is made for copy that cannot be split');
});

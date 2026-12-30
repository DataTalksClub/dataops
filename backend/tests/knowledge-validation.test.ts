import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KnowledgeError, KnowledgeStore } from '../src/docs/knowledgeStore';
import { KnowledgeValidationError, dispatchValidation, recordValidation, requireKnowledgeValidation, validationCandidate, withValidatedKnowledgePublisher } from '../src/docs/knowledgeValidation';
import { knowledgeCacheRoot, syntheticKnowledge } from './helpers/knowledge';

const url = 'https://github.com/DataTalksClub/dataops-knowledge/actions/runs/123';
const change = [{ path: 'content/example.md', bytes: 'New content' }];
test('full gate holds activation, deduplicates retries, binds receipts to exact bytes, base and actor', async () => {
  const { s3, store, publication } = syntheticKnowledge({ 'content/example.md': 'Original' });
  const dispatched: string[] = [];
  const dispatch = async (id: string) => { dispatched.push(id); };
  let id = '';
  for (let retry = 0; retry < 2; retry++) {
    await assert.rejects(() => requireKnowledgeValidation(store, publication, change, 'editor', dispatch), (error: unknown) => {
      assert.ok(error instanceof KnowledgeValidationError);
      assert.equal(error.status, 'pending');
      id = error.id;
      return true;
    });
  }
  assert.equal(dispatched.length, 1);
  assert.equal(JSON.parse(s3.objects.get(`${store.bucket}/active.json`)!.toString()).revision, publication.revision);
  assert.equal((await validationCandidate(store, id)).mutations[0].base64, Buffer.from('New content').toString('base64'));
  await recordValidation(store, id, { status: 'passed', runUrl: url });
  await requireKnowledgeValidation(store, publication, change, 'editor', dispatch);
  for (const [base, mutations, actor] of [
    [publication, [{ ...change[0], bytes: 'Different' }], 'editor'],
    [{ ...publication, revision: 'another' }, change, 'editor'],
    [publication, change, 'another-editor'],
  ] as const) {
    await assert.rejects(() => requireKnowledgeValidation(store, base, [...mutations], actor, dispatch), KnowledgeValidationError);
  }
});
test('failed gates stay rejected and dispatch errors stay loud and retryable', async () => {
  const { store, publication } = syntheticKnowledge({ 'content/example.md': 'Original' });
  await assert.rejects(() => requireKnowledgeValidation(store, publication, change, 'editor', async () => { throw new Error('HTTP 403'); }), /Could not start full knowledge validation/);
  let id = '';
  await assert.rejects(() => requireKnowledgeValidation(store, publication, change, 'editor', async value => { id = value; }), KnowledgeValidationError);
  await recordValidation(store, id, { status: 'failed', runUrl: url });
  await assert.rejects(() => requireKnowledgeValidation(store, publication, change, 'editor'), (error: unknown) => {
    assert.ok(error instanceof KnowledgeValidationError);
    assert.equal(error.status, 'failed');
    assert.match(error.message, /rejected/);
    return true;
  });
});
test('store enforces the full gate and publisher trust is scoped to its async request', async () => {
  const { s3, publication } = syntheticKnowledge({ 'asset.bin': 'Original' });
  const store = new KnowledgeStore({ bucket: 'test-knowledge', client: s3, cacheDir: knowledgeCacheRoot(), offline: false, validate: (target, prior, mutations, actor) => requireKnowledgeValidation(target, prior, mutations, actor, async () => {}) });
  const mutation = [{ path: 'asset.bin', bytes: 'Changed' }];
  await assert.rejects(() => store.publish(mutation, publication.revision, 'editor', 'Edit'), KnowledgeValidationError);
  const saved = await withValidatedKnowledgePublisher(() => store.publish(mutation, publication.revision, 'publisher', 'Publish tested commit'));
  assert.notEqual(saved.revision, publication.revision);
  await assert.rejects(() => store.publish(mutation, saved.revision, 'editor', 'Edit'), KnowledgeValidationError);
});
test('rename with replacement and restore candidates carry exact effective bytes', async () => {
  const { store, publication } = syntheticKnowledge({ 'content/old.md': 'Original' });
  let id = '';
  const mutations = [{ path: 'content/new.md', sourcePath: 'content/old.md', bytes: 'Replacement' }, { path: 'content/restored.md', restoreRevision: publication.revision }];
  // Restore an existing historical path, including a rename in the same batch.
  mutations[1].path = 'content/old.md';
  await assert.rejects(() => requireKnowledgeValidation(store, publication, mutations, 'editor', async value => { id = value; }), KnowledgeValidationError);
  const candidate = await validationCandidate(store, id);
  assert.deepEqual(candidate.mutations, [
    { path: 'content/new.md', base64: Buffer.from('Replacement').toString('base64') },
    { path: 'content/old.md', base64: Buffer.from('Original').toString('base64') },
  ]);
});

test('candidate matches a rename of an earlier edit and canonicalizes independent write order', async () => {
  const { store, publication } = syntheticKnowledge({ 'content/a.md': 'Old', 'content/z.md': 'Z' });
  let id = '';
  const mutations = [{ path: 'content/a.md', bytes: 'New' }, { path: 'content/b.md', sourcePath: 'content/a.md' }];
  await assert.rejects(() => requireKnowledgeValidation(store, publication, mutations, 'editor', async value => { id = value; }), KnowledgeValidationError);
  assert.deepEqual((await validationCandidate(store, id)).mutations, [
    { path: 'content/a.md' }, { path: 'content/b.md', base64: Buffer.from('New').toString('base64') },
  ]);
  let first = '';
  const writes = [{ path: 'content/a.md', bytes: 'A' }, { path: 'content/z.md', bytes: 'Z' }];
  await assert.rejects(() => requireKnowledgeValidation(store, publication, writes, 'editor', async value => { first = value; }), KnowledgeValidationError);
  await recordValidation(store, first, { status: 'passed', runUrl: url });
  await requireKnowledgeValidation(store, publication, [...writes].reverse(), 'editor', async () => { throw new Error('Should reuse exact final state'); });
});

test('the actual docs save route exposes pending, failed and accepted validation decisions', async () => {
  const { configureDocsRuntime, resetDocsRuntime, handleDocsRoutes } = await import('../src/docs/contentApi');
  const content = '---\nid: reference.example\ndoc_type: reference\nstatus: proposed\nconfidentiality: internal\n---\n# Example\n\n## References\n- Service documentation\n';
  const { s3, publication } = syntheticKnowledge({ 'content/example.md': content });
  const store = new KnowledgeStore({ bucket: 'test-knowledge', client: s3, cacheDir: knowledgeCacheRoot(), offline: false, validate: (target, prior, mutations, actor) => requireKnowledgeValidation(target, prior, mutations, actor, async () => {}) });
  configureDocsRuntime(store);
  const event = { httpMethod: 'PUT', path: '/docs', headers: {}, queryStringParameters: { path: 'content/example.md' }, body: JSON.stringify({ content: content + '\nChanged.\n', expectedRevision: publication.revision }) };
  try {
    const pending = await handleDocsRoutes(event, 'editor');
    assert.equal(pending?.statusCode, 422, pending?.body);
    const decision = JSON.parse(pending!.body).validation;
    assert.equal(decision.status, 'pending');
    assert.match(JSON.parse(pending!.body).error, /has not been saved/);
    assert.equal((await store.pin()).revision, publication.revision);
    const inspect = { ...event, httpMethod: 'GET', path: `/knowledge/validation/${decision.id}`, body: null };
    const pendingRead = await handleDocsRoutes({ ...inspect, queryStringParameters: {} }, 'editor');
    assert.equal(pendingRead?.statusCode, 200);
    assert.equal(JSON.parse(pendingRead!.body).status, 'pending');
    assert.equal(JSON.parse(pendingRead!.body).base64, undefined);
    assert.equal((await handleDocsRoutes(inspect, 'other-editor'))?.statusCode, 404);
    assert.equal((await handleDocsRoutes({ ...inspect, httpMethod: 'POST' }, 'editor'))?.statusCode, 404);
    await recordValidation(store, decision.id, { status: 'failed', runUrl: url });
    const failedRead = await handleDocsRoutes(inspect, 'editor');
    assert.equal(failedRead?.headers?.['cache-control'], 'no-store');
    const failed = JSON.parse(failedRead!.body);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.runUrl, url);
    assert.equal(failed.activeRevision, publication.revision);
    assert.ok(failed.mutations.some((item: { path: string; matchesActive: boolean }) => item.path === 'content/example.md' && !item.matchesActive));
    assert.equal(Buffer.from(failed.base64, 'base64').toString('utf8'), content + '\nChanged.\n');
    const rejected = await handleDocsRoutes(event, 'editor');
    assert.equal(rejected?.statusCode, 400);
    assert.equal((await store.pin()).revision, publication.revision);
    await recordValidation(store, decision.id, { status: 'passed', runUrl: url });
    const accepted = await handleDocsRoutes(event, 'editor');
    assert.equal(accepted?.statusCode, 200, accepted?.body);
    assert.notEqual((await store.pin()).revision, publication.revision);
    assert.equal(await store.readFile('content/example.md'), content + '\nChanged.\n');
    const appliedRead = await handleDocsRoutes(inspect, 'editor');
    const applied = JSON.parse(appliedRead!.body);
    assert.equal(applied.status, 'passed');
    assert.ok(applied.mutations.some((item: { path: string; matchesActive: boolean }) => item.path === 'content/example.md' && item.matchesActive));
  } finally { resetDocsRuntime(); }
});


test('candidate dispatch uses the existing repository Contents-write grant without exposing credentials', async () => {
  const candidate = 'd'.repeat(64);
  await dispatchValidation(candidate, async (name) => {
    assert.equal(name, 'dataops-v1.knowledge.github-token');
    return 'synthetic-test-credential';
  }, async (url, options) => {
    assert.equal(url, 'https://api.github.com/repos/DataTalksClub/dataops-knowledge/dispatches');
    assert.deepEqual(JSON.parse(String(options?.body)), { event_type: 'knowledge_candidate', client_payload: { candidate } });
    assert.ok(!String(options?.body).includes('synthetic-test-credential'));
    return new Response(null, { status: 204 });
  });
  await assert.rejects(() => dispatchValidation(candidate, async () => 'synthetic-test-credential', async () => new Response(null, { status: 403 })), /HTTP 403/);
});

test('section-less drafts fail fast without dispatching a candidate', async () => {
  const sop = (body: string) => `---\nid: sop.example\ndoc_type: sop\nstatus: proposed\n---\n# Example\n${body}`;
  const complete = sop('## Validation\n\nConfirmed.\n\n## Troubleshooting\n\nRetry from the last known-good state.\n\n## References\n\n- `system.example`\n');
  const { s3, store, publication } = syntheticKnowledge({ 'content/sop.md': complete });
  let dispatched = 0;
  const dispatch = async (id: string) => { dispatched++; };
  // Missing Troubleshooting/References: synchronous rejection naming the
  // sections, no candidate stored and no workflow dispatched.
  await assert.rejects(
    () => requireKnowledgeValidation(store, publication, [{ path: 'content/sop.md', bytes: sop('## Validation\n\nConfirmed.\n') }], 'editor', dispatch),
    (error: unknown) => {
      assert.ok(error instanceof KnowledgeError);
      assert.match((error as Error).message, /content\/sop\.md: Authored-content validation failed: .*empty Troubleshooting section.*empty References section/);
      return true;
    },
  );
  assert.equal(dispatched, 0);
  assert.ok(![...s3.objects.keys()].some(key => key.includes('/jobs/knowledge-validation/')));
  assert.equal((await store.pin()).revision, publication.revision);
  // The same edit with the required sections dispatches as before.
  await assert.rejects(() => requireKnowledgeValidation(store, publication, [{ path: 'content/sop.md', bytes: complete + '\nTweak.\n' }], 'editor', dispatch), KnowledgeValidationError);
  assert.equal(dispatched, 1);
});

test('creating a document keeps its base available until the validated save is retried', async () => {
  const { configureDocsRuntime, resetDocsRuntime, handleDocsRoutes } = await import('../src/docs/contentApi');
  const { s3, publication } = syntheticKnowledge({ 'other.bin': 'Original' });
  const dispatched: string[] = [];
  const makeStore = () => new KnowledgeStore({
    bucket: 'test-knowledge', client: s3, cacheDir: knowledgeCacheRoot(), offline: false,
    validate: (store, prior, mutations, actor) =>
      requireKnowledgeValidation(store, prior, mutations, actor, async id => { dispatched.push(id); }),
  });
  const path = 'content/example.md';
  const content = '---\nid: reference.example\ndoc_type: reference\nstatus: proposed\nconfidentiality: internal\n---\n# Example\n\n## References\n- Service documentation\n';
  const event = { httpMethod: 'POST', path: '/docs', headers: {}, body: JSON.stringify({ path, content, absent: true, expectedRevision: publication.revision }) };
  const otherEdit = [{ path: 'other.bin', bytes: 'Changed independently' }];
  const other = makeStore();
  await assert.rejects(() => other.publish(otherEdit, publication.revision, 'other-editor', 'Edit'), KnowledgeValidationError);
  const [otherId] = dispatched;
  await recordValidation(makeStore(), otherId, { status: 'passed', runUrl: url });

  const withFreshRuntime = async (request: Parameters<typeof handleDocsRoutes>[0]) => {
    configureDocsRuntime(makeStore());
    try { return await handleDocsRoutes(request, 'editor'); }
    finally { resetDocsRuntime(); }
  };
  const initial = await withFreshRuntime(event);
  assert.equal(initial?.statusCode, 422, initial?.body);
  const { id } = JSON.parse(initial!.body).validation;
  // The competing request already pinned this same base and has a passing receipt.
  await assert.rejects(() => other.publish(otherEdit, publication.revision, 'other-editor', 'Edit'), /Knowledge changed/);
  const competing = await withFreshRuntime({
    httpMethod: 'POST', path: '/knowledge/publish', headers: {},
    body: JSON.stringify({ expectedRevision: publication.revision, mutations: [{ path: 'content/other.md', content }] }),
  });
  assert.equal(competing?.statusCode, 409, competing?.body);
  const resolve = { httpMethod: 'GET', path: '/docs/resolve', headers: {}, queryStringParameters: { ref: 'reference.example' } };
  assert.equal((await withFreshRuntime(resolve))?.statusCode, 404);

  await recordValidation(makeStore(), id, { status: 'passed', runUrl: url });
  const accepted = await withFreshRuntime(event);
  assert.equal(accepted?.statusCode, 201, accepted?.body);
  const { revision } = JSON.parse(accepted!.body);
  const unchanged = await withFreshRuntime({
    httpMethod: 'PUT', path: '/docs', headers: {}, queryStringParameters: { path },
    body: JSON.stringify({ content, expectedRevision: revision }),
  });
  assert.equal(unchanged?.statusCode, 200, unchanged?.body);
  assert.equal(JSON.parse(unchanged!.body).revision, revision);
  const resolved = await withFreshRuntime(resolve);
  assert.equal(resolved?.statusCode, 200, resolved?.body);
  assert.equal(JSON.parse(resolved!.body).document.path, path);
  assert.equal(await makeStore().readFile(path), content);
  assert.deepEqual(dispatched, [otherId, id]);
});

test('failed and abandoned creates release the publication for other saves', async (t) => {
  const { s3, publication } = syntheticKnowledge({ 'other.bin': 'Original' });
  const dispatched: string[] = [];
  const makeStore = () => new KnowledgeStore({
    bucket: 'test-knowledge', client: s3, cacheDir: knowledgeCacheRoot(), offline: false,
    validate: (store, prior, mutations, actor) =>
      requireKnowledgeValidation(store, prior, mutations, actor, async id => { dispatched.push(id); }),
  });
  const create = [{ path: 'content/example.md', bytes: 'New document', absent: true }];
  const otherEdit = [{ path: 'other.bin', bytes: 'Other bytes' }];
  const startCreate = (actor: string) => makeStore().publish(create, publication.revision, actor, 'Create');
  const saveOther = () => makeStore().publish(otherEdit, publication.revision, 'other-editor', 'Edit');

  await assert.rejects(() => startCreate('editor'), KnowledgeValidationError);
  await assert.rejects(saveOther, /awaiting validation or its save retry/);
  await recordValidation(makeStore(), dispatched[0], { status: 'failed', runUrl: url });
  await assert.rejects(saveOther, KnowledgeValidationError);
  await recordValidation(makeStore(), dispatched[1], { status: 'passed', runUrl: url });

  await assert.rejects(() => startCreate('another-editor'), KnowledgeValidationError);
  await assert.rejects(saveOther, /awaiting validation or its save retry/);
  t.mock.method(Date, 'now', () => Date.parse('2099-01-01T00:00:00Z'));
  await assert.rejects(() => startCreate('another-editor'), KnowledgeValidationError);
  const saved = await saveOther();
  assert.notEqual(saved.revision, publication.revision);
  assert.equal(dispatched.length, 3);
});

test('a create hold outlives a slow validation run and still releases an abandoned draft', async (t) => {
  const { s3, publication } = syntheticKnowledge({ 'other.bin': 'Original' });
  const dispatched: string[] = [];
  const makeStore = () => new KnowledgeStore({
    bucket: 'test-knowledge', client: s3, cacheDir: knowledgeCacheRoot(), offline: false,
    validate: (store, prior, mutations, actor) =>
      requireKnowledgeValidation(store, prior, mutations, actor, async id => { dispatched.push(id); }),
  });
  const create = [{ path: 'content/example.md', bytes: 'New document', absent: true }];
  const otherEdit = [{ path: 'other.bin', bytes: 'Other bytes' }];
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);

  // The other edit validates first, so only the create's hold can block it.
  await assert.rejects(() => makeStore().publish(otherEdit, publication.revision, 'other-editor', 'Edit'), KnowledgeValidationError);
  await recordValidation(makeStore(), dispatched[0], { status: 'passed', runUrl: url });
  await assert.rejects(() => makeStore().publish(create, publication.revision, 'editor', 'Create'), KnowledgeValidationError);
  assert.equal(dispatched.length, 2);

  // A real validation round trip takes ~13 minutes on the knowledge runners.
  // The hold must still freeze the base then, or the create's passed receipt
  // lands on a moved base and can never be consumed.
  now = start + 11 * 60_000;
  await assert.rejects(() => makeStore().publish(otherEdit, publication.revision, 'other-editor', 'Edit'), /awaiting validation or its save retry/);

  // An abandoned create still releases the publication once the hold lapses.
  now = start + 31 * 60_000;
  const saved = await makeStore().publish(otherEdit, publication.revision, 'other-editor', 'Edit');
  assert.notEqual(saved.revision, publication.revision);
  assert.equal(dispatched.length, 2);
});

test('template saves without stable frontmatter fail before dispatch or preview', async () => {
  const { configureDocsRuntime, resetDocsRuntime, handleDocsRoutes } = await import('../src/docs/contentApi');
  const { s3, publication } = syntheticKnowledge({ 'other.bin': 'Original' });
  let dispatched = 0;
  const store = new KnowledgeStore({
    bucket: 'test-knowledge', client: s3, cacheDir: knowledgeCacheRoot(), offline: false,
    validate: (target, prior, mutations, actor) =>
      requireKnowledgeValidation(target, prior, mutations, actor, async () => { dispatched++; }),
  });
  const path = 'content/example/templates/reply.md';
  const content = '# Reply\n\n## Usage\n\nReply in the thread.\n\n## Template\n\n```text\nThanks for writing.\n```\n\n## Notes\n\nUse the existing subject.\n';
  const body = { path, content, absent: true, expectedRevision: publication.revision };
  const event = { httpMethod: 'POST', path: '/docs', headers: {}, body: JSON.stringify(body) };
  configureDocsRuntime(store);
  try {
    const preview = await handleDocsRoutes({ ...event, path: '/docs/preview-write', body: JSON.stringify({ ...body, create: true }) }, 'editor');
    assert.equal(preview?.statusCode, 400, preview?.body);
    assert.match(JSON.parse(preview!.body).error, /missing or invalid frontmatter/);
    const rejected = await handleDocsRoutes(event, 'editor');
    assert.equal(rejected?.statusCode, 400, rejected?.body);
    assert.match(JSON.parse(rejected!.body).error, /missing stable id/);
    assert.equal(dispatched, 0);
    assert.equal((await store.pin()).revision, publication.revision);
    const complete = '---\nid: template.example.reply\ndoc_type: template\nstatus: proposed\n---\n' + content;
    const valid = await handleDocsRoutes({ ...event, body: JSON.stringify({ ...body, content: complete }) }, 'editor');
    assert.equal(valid?.statusCode, 422, valid?.body);
    assert.equal(dispatched, 1);
  } finally { resetDocsRuntime(); }
});

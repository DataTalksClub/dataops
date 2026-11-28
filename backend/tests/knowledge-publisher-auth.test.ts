import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { handler } from '../src/handler';
import { configureDocsRuntime, handleDocsRoutes, resetDocsRuntime } from '../src/docs/contentApi';
import { resetKnowledgePublisherCaches } from '../src/auth/knowledgePublisher';
import { syntheticKnowledge, MemoryS3 } from './helpers/knowledge';
import { truncateTestTables, useTestDatabase } from './helpers/db';
import { listTemplates } from '../src/db/templates';
import { setDeploymentTemplateLoaderForTest } from '../src/deploymentSeeds';
import { loadAuthoredTemplatesFromKnowledge } from '../src/templates/authoredTemplates';
import { syntheticAuthoredFiles, syntheticKnowledgeStore } from './helpers/authoredTemplates';

const REPO = 'ExampleOrg/knowledge';
const SHA = 'a'.repeat(40);
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const { privateKey: strangerKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'gh-key', alg: 'RS256', use: 'sig' };

const config = {
  DATAOPS_DOCS_DOMAIN: '1', WORK_ENGINE_AUTH_MODE: 'portal', SKIP_AUTH: 'false',
  AUTH_BASE_URL: 'https://auth.example.test', AUTH_ISSUER: 'https://issuer.example.test/pool',
  AUTH_CLIENT_ID: 'synthetic', AUTH_CALLBACK_URL: 'https://ops.example.test/auth/callback',
  KNOWLEDGE_PUBLISHER_REPOSITORY: REPO, KNOWLEDGE_PUBLISHER_BRANCH: 'main',
};
const saved = Object.fromEntries(Object.keys(config).map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: 'https://token.actions.githubusercontent.com', aud: 'dataops-knowledge-publish',
    iat: now, nbf: now, exp: now + 300, repository: REPO, ref: 'refs/heads/main', sha: SHA,
    workflow_ref: `${REPO}/.github/workflows/validate.yml@refs/heads/main`, event_name: 'push',
    ...overrides,
  };
}
function token(body = claims(), key = privateKey, kid = 'gh-key'): string {
  const head = Buffer.from(JSON.stringify({ alg: 'RS256', kid, typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify(body)).toString('base64url');
  return `${head}.${payload}.${sign('RSA-SHA256', Buffer.from(`${head}.${payload}`), key).toString('base64url')}`;
}
const request = (method: string, path: string, credential: string, body: unknown = {}) => handler({
  httpMethod: method, path, headers: { Authorization: `Bearer ${credential}`, 'x-user-id': 'spoofed-admin' },
  body: JSON.stringify(body),
}, {});

describe('GitHub Actions OIDC knowledge publisher', () => {
  let dir: string;
  let revision: string;
  let s3: MemoryS3;
  before(async () => {
    Object.assign(process.env, config);
    await useTestDatabase();
    globalThis.fetch = (async (url: string | URL) => {
      assert.equal(String(url), 'https://token.actions.githubusercontent.com/.well-known/jwks');
      return new Response(JSON.stringify({ keys: [jwk] }), { status: 200 });
    }) as typeof fetch;
  });
  after(() => {
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  beforeEach(() => {
    mkdirSync(resolve('../.tmp'), { recursive: true });
    dir = mkdtempSync(resolve('../.tmp/publisher-'));
    const fixture = syntheticKnowledge({ 'content/a.md': 'old' }, dir, async () => 'https://example.invalid/synthetic-download');
    configureDocsRuntime(fixture.store);
    s3 = fixture.s3;
    revision = fixture.publication.revision;
    resetKnowledgePublisherCaches();
  });
  afterEach(() => { resetDocsRuntime(); rmSync(dir, { recursive: true, force: true }); });

  it('reads the manifest and publishes as the verified commit, ignoring body attribution', async () => {
    const manifest = await request('GET', '/knowledge/manifest', token());
    assert.equal(manifest.statusCode, 200);
    assert.equal(JSON.parse(manifest.body).revision, revision);
    const published = await request('POST', '/knowledge/publish', token(), {
      expectedRevision: revision, message: 'forged', actor: 'forged',
      mutations: [{ path: 'content/a.md', base64: Buffer.from('new').toString('base64') }],
    });
    assert.equal(published.statusCode, 200);
    const history = await handleDocsRoutes({ httpMethod: 'GET', path: '/knowledge/history', headers: {}, queryStringParameters: { path: 'content/a.md' }, body: null }, 'reader');
    const version = JSON.parse(history!.body).versions[0];
    assert.equal(version.actor, `git:knowledge@${SHA.slice(0, 12)}`);
    assert.equal(version.message, `Publish knowledge ${SHA}`);
    const viaPublisher = await handler({ httpMethod: 'GET', path: '/knowledge/history', queryStringParameters: { path: 'content/a.md' },
      headers: { Authorization: `Bearer ${token()}` }, body: null }, {});
    assert.equal(viaPublisher.statusCode, 200);
    assert.deepEqual(JSON.parse(viaPublisher.body).versions.map((item: { sha256: string | null }) => item.sha256), [
      createHash('sha256').update('new').digest('hex'), createHash('sha256').update('old').digest('hex'),
    ]);
    const stale = await request('POST', '/knowledge/publish', token(), {
      expectedRevision: revision, mutations: [{ path: 'content/a.md', content: 'stale' }],
    });
    assert.equal(stale.statusCode, 409);
  });

  it('turns the mirror workflow heartbeat into knowledge-mirror metrics and rejects other credentials', async () => {
    const records: Record<string, unknown>[] = [];
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      try { records.push(JSON.parse(String(chunk))); } catch { return write(chunk); }
      return true;
    }) as typeof process.stdout.write;
    try {
      const failed = await request('POST', '/knowledge/mirror-heartbeat', token(claims({ event_name: 'schedule' })), { outcome: 'failure', revision: 'rev1', commit: SHA });
      assert.equal(failed.statusCode, 200);
      const ok = await request('POST', '/knowledge/mirror-heartbeat', token(), { outcome: 'success', revision: 'rev1' });
      assert.equal(ok.statusCode, 200);
      assert.equal((await request('POST', '/knowledge/mirror-heartbeat', token(), { outcome: 'maybe' })).statusCode, 400);
      assert.equal((await request('POST', '/knowledge/mirror-heartbeat', token(claims(), strangerKey))).statusCode, 401);
      assert.equal((await request('GET', '/knowledge/mirror-heartbeat', token())).statusCode, 403);
    } finally {
      process.stdout.write = write;
    }
    const mirror = records.filter((record) => record.Job === 'knowledge-mirror');
    assert.deepEqual(mirror.map((record) => [record.Success, record.Failure]), [[0, 1], [1, 0]]);
    // The last report persists for the repo-backup freshness check: it compares
    // the mirrored HEAD against the S3 backup manifest's commit. The success
    // heartbeat above (without a commit) overwrote the failure report.
    const stored = JSON.parse(s3.objects.get(`test-knowledge/jobs/knowledge-mirror/last-report.json`)!.toString());
    assert.equal(stored.outcome, 'success');
    assert.equal(stored.revision, 'rev1');
    assert.ok(stored.at);
  });

  it('syncs authored templates on request and reports failures', async () => {
    const { store } = syntheticKnowledgeStore(syntheticAuthoredFiles(3));
    setDeploymentTemplateLoaderForTest(() => loadAuthoredTemplatesFromKnowledge(store));
    try {
      const first = await request('POST', '/api/templates/sync', token());
      assert.equal(first.statusCode, 200);
      assert.deepEqual(JSON.parse(first.body), {
        templates: { total: 3, created: 3, updated: 0, unchanged: 0, deleted: 0 }, pinnedTypes: [], triggeredBy: SHA,
      });
      const again = JSON.parse((await request('POST', '/api/templates/sync', token())).body);
      assert.deepEqual(again.templates, { total: 3, created: 0, updated: 0, unchanged: 3, deleted: 0 });
      setDeploymentTemplateLoaderForTest(async () => { throw new Error('invalid template: broken.yaml'); });
      const failed = await request('POST', '/api/templates/sync', token());
      assert.equal(failed.statusCode, 409);
      assert.match(JSON.parse(failed.body).error, /broken\.yaml/);
      assert.equal((await request('GET', '/api/templates/sync', token())).statusCode, 403);
    } finally {
      setDeploymentTemplateLoaderForTest(null);
    }
  });

  it('does not regenerate a deleted Git Template view while publishing its source removal', async () => {
    const authored = syntheticAuthoredFiles(2);
    const deletedType = 'synthetic-1';
    const keptType = 'synthetic-2';
    const viewPath = (type: string) => `content/00-start-here/workflow-catalog/reference/${type}-workflow.md`;
    const view = (type: string) => [
      '---',
      `id: task-template.tasks.${type}`,
      `title: Synthetic ${type} Workflow View`,
      'doc_type: task-template',
      'schema_version: 1',
      'department: synthetic-department',
      'business_system: synthetic-system',
      'owner_role: synthetic-owner',
      'status: proposed',
      '---',
      '',
      `# Synthetic ${type} Workflow View`,
      '',
    ].join('\n');
    const files: Record<string, string> = Object.fromEntries(authored.map((file) => [file.path, file.content]));
    files[viewPath(deletedType)] = view(deletedType);
    files[viewPath(keptType)] = view(keptType);
    const fixture = syntheticKnowledge(files, dir, async () => 'https://example.invalid/synthetic-download');
    configureDocsRuntime(fixture.store);
    const { client } = await useTestDatabase();
    await truncateTestTables(client);
    setDeploymentTemplateLoaderForTest(() => loadAuthoredTemplatesFromKnowledge(fixture.store));
    try {
      const seeded = await request('POST', '/api/templates/sync', token());
      assert.equal(seeded.statusCode, 200, seeded.body);
      assert.equal(JSON.parse(seeded.body).templates.created, 2);

      const published = await request('POST', '/knowledge/publish', token(), {
        expectedRevision: fixture.store.revision,
        mutations: [
          { path: `workflow-templates/${deletedType}.yaml` },
          { path: viewPath(deletedType) },
        ],
      });
      assert.equal(published.statusCode, 200, published.body);
      let tree = await fixture.store.tree();
      assert.equal(tree[`workflow-templates/${deletedType}.yaml`], undefined);
      assert.equal(tree[viewPath(deletedType)], undefined);
      assert.ok(tree[`workflow-templates/${keptType}.yaml`]);
      assert.ok(tree[viewPath(keptType)]);

      const synced = await request('POST', '/api/templates/sync', token());
      assert.equal(synced.statusCode, 200, synced.body);
      assert.equal(JSON.parse(synced.body).templates.deleted, 1);
      assert.deepEqual((await listTemplates(client)).map((template) => template.type), [keptType]);
      tree = await fixture.store.tree();
      assert.equal(tree[viewPath(deletedType)], undefined);
    } finally {
      setDeploymentTemplateLoaderForTest(null);
      await truncateTestTables(client);
    }
  });

  it('reads inline versions and allows authenticated downloads for the mirror', async () => {
    const viaPublisher = await handler({
      httpMethod: 'GET', path: '/knowledge/version',
      queryStringParameters: { path: 'content/a.md', revision },
      headers: { Authorization: `Bearer ${token()}` }, body: null,
    }, {});
    assert.equal(viaPublisher.statusCode, 200);
    assert.equal(viaPublisher.isBase64Encoded, true);
    assert.equal(Buffer.from(viaPublisher.body, 'base64').toString(), 'old');
    assert.notEqual((await request('GET', '/knowledge/version', token())).statusCode, 403);
    const download = await handler({
      httpMethod: 'GET', path: '/knowledge/download',
      queryStringParameters: { path: 'content/a.md', revision },
      headers: { Authorization: `Bearer ${token()}` }, body: null,
    }, {});
    assert.equal(download.statusCode, 200);
    assert.deepEqual(JSON.parse(download.body), { url: 'https://example.invalid/synthetic-download', expiresIn: 300 });
  });

  it('accepts the schedule event the daily mirror runs on', async () => {
    const manifest = await request('GET', '/knowledge/manifest', token(claims({ event_name: 'schedule' })));
    assert.equal(manifest.statusCode, 200);
  });

  it('may not reach any other route', async () => {
    for (const [method, path] of [['GET', '/docs'], ['PUT', '/docs'], ['POST', '/knowledge/restore'],
      ['GET', '/api/me'], ['GET', '/api/tasks'], ['POST', '/api/tasks'], ['GET', '/knowledge/publication'], ['GET', '/content/a.md']]) {
      assert.equal((await request(method, path, token())).statusCode, 403, `${method} ${path}`);
    }
  });

  it('refuses tokens from another repository, branch, workflow, event, audience, key or time', async () => {
    const refused = [
      token(claims({ repository: 'ExampleOrg/other' })),
      token(claims({ ref: 'refs/heads/feature' })),
      token(claims({ workflow_ref: `${REPO}/.github/workflows/other.yml@refs/heads/main` })),
      token(claims({ workflow_ref: `${REPO}/.github/workflows/validate.yml@refs/heads/feature` })),
      token(claims({ event_name: 'pull_request' })),
      token(claims({ aud: 'sts.amazonaws.com' })),
      token(claims({ exp: Math.floor(Date.now() / 1000) - 600 })),
      token(claims({ nbf: Math.floor(Date.now() / 1000) + 600 })),
      token(claims({ sha: 'not-a-sha' })),
      token(claims(), strangerKey),
      token(claims(), privateKey, 'unknown-kid'),
      `${token().split('.').slice(0, 2).join('.')}.${Buffer.from('bad').toString('base64url')}`,
    ];
    for (const credential of refused) {
      assert.equal((await request('GET', '/knowledge/manifest', credential)).statusCode, 401);
    }
  });

  it('limits candidate workflow credentials to immutable reads and receipts', async () => {
    const credential = token(claims({ workflow_ref: `${REPO}/.github/workflows/validate-candidate.yml@refs/heads/main`, event_name: 'repository_dispatch', run_id: '123' }));
    for (const path of ['/knowledge/publish', '/knowledge/mirror-heartbeat', '/api/templates/sync']) {
      const denied = await request('POST', path, credential);
      assert.equal(denied.statusCode, 403, path);
    }
    const id = 'c'.repeat(64);
    s3.objects.set(`test-knowledge/jobs/knowledge-validation/${id}/request.json`, Buffer.from(JSON.stringify({ id })));
    const read = await request('GET', `/knowledge/validation/${id}`, credential);
    assert.equal(read.statusCode, 200);
    const recorded = await request('POST', `/knowledge/validation/${id}`, credential, { status: 'passed', runUrl: 'https://untrusted.example/' });
    assert.equal(recorded.statusCode, 200);
    const receipt = JSON.parse(s3.objects.get(`test-knowledge/jobs/knowledge-validation/${id}/result.json`)!.toString());
    assert.equal(receipt.runUrl, `https://github.com/${REPO}/actions/runs/123`);
  });

  it('answers 404, not 500, for an unknown validation candidate', async () => {
    const credential = token(claims({ workflow_ref: `${REPO}/.github/workflows/validate-candidate.yml@refs/heads/main`, event_name: 'workflow_dispatch', run_id: '124' }));
    const id = '0'.repeat(64);
    const read = await request('GET', `/knowledge/validation/${id}`, credential);
    assert.equal(read.statusCode, 404);
    const recorded = await request('POST', `/knowledge/validation/${id}`, credential, { status: 'failed' });
    assert.equal(recorded.statusCode, 404);
  });

  it('is disabled when the deployment names no repository', async () => {
    delete process.env.KNOWLEDGE_PUBLISHER_REPOSITORY;
    try {
      assert.equal((await request('GET', '/knowledge/manifest', token())).statusCode, 401);
    } finally {
      process.env.KNOWLEDGE_PUBLISHER_REPOSITORY = REPO;
    }
  });

  it('is configured from the deployed knowledge repository parameters', () => {
    const template = readFileSync(new URL('../../infra/template.full.yaml', import.meta.url), 'utf8');
    assert.match(template, /KNOWLEDGE_PUBLISHER_REPOSITORY: !Sub \$\{GitHubOwner\}\/\$\{GitHubRepo\}/);
    assert.match(template, /KNOWLEDGE_PUBLISHER_BRANCH: !Ref GitHubBranch/);
  });
});

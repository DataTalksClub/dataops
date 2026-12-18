import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import path from 'path';
import { readFileSync } from 'node:fs';
import { handler } from '../src/handler';
import { DEPLOYED_FRONTEND_FILE_LIST } from '../src/docs/frontendAssets';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTables } from '../scripts/local-dynamodb';
import { createBrowserSession } from '../src/db/sessions';
import { createUserWithId } from '../src/db/users';

const frontendRoot = path.resolve(__dirname, '../../frontend');
let authCookie = '';
const invoke = (requestPath: string) => handler({ httpMethod: 'GET', path: requestPath, headers: { cookie: authCookie } }, {});

describe('production portal bookkeeping frontend', () => {
  before(async () => {
    process.env.DATAOPS_DOCS_DOMAIN = '1';
    process.env.FRONTEND_ROOT = frontendRoot;
    Object.assign(process.env, { AUTH_BASE_URL: 'https://auth.example.test', AUTH_ISSUER: 'https://issuer.example.test/pool', AUTH_CLIENT_ID: 'dataops-client', AUTH_CALLBACK_URL: 'https://ops.example.test/auth/callback', AUTH_LOGOUT_URL: 'https://ops.example.test/' });
    const port = await startLocal();
    const client = await getClient(port);
    await createTables(client);
    await createUserWithId(client, 'synthetic-operator', { name: 'Synthetic operator', email: 'operator@datatalks.club', role: 'operator' });
    const session = await createBrowserSession(client, 'synthetic-operator', { lifetimeSeconds: 3600 });
    authCookie = `dataops_session=${session.token}`;
  });
  after(async () => {
    delete process.env.DATAOPS_DOCS_DOMAIN;
    delete process.env.FRONTEND_ROOT;
    for (const key of ['AUTH_BASE_URL', 'AUTH_ISSUER', 'AUTH_CLIENT_ID', 'AUTH_CALLBACK_URL', 'AUTH_LOGOUT_URL']) delete process.env[key];
    await stopLocal();
  });

  it('serves Bookkeeping navigation from the real deployed frontend', async () => {
    const response = await invoke('/');
    assert.equal(response.statusCode, 200);
    assert.match(response.body, /data-workspace-view="bookkeeping"/);
  });

  it('serves the complete bookkeeping operator surface and responsive styles', async () => {
    const finance = await invoke('/src/surfaces/finance/bookkeeping.js');

    // This suite exists to prove that the authenticated portal serves the real
    // `frontend/` artifact rather than a stub or a stale copy. Asserting the
    // served bytes equal the module on disk is that contract exactly, and it
    // cannot drift: both sides move together. The list of identifier and URL
    // fragments that used to stand here asserted the surface's *source text*,
    // so it broke on every rename while a broken surface still passed. The
    // surface's behaviour is covered by `frontend/test/finance-surface.test.mjs`
    // and the bookkeeping e2e specs.
    assert.equal(finance.statusCode, 200);
    assert.match(finance.headers?.['Content-Type'] || '', /javascript/);
    assert.equal(
      finance.body,
      readFileSync(path.join(frontendRoot, 'src', 'surfaces', 'finance', 'bookkeeping.js'), 'utf8'),
      'the portal must serve the real frontend module, byte for byte',
    );

    // Negative assertion worth keeping on its own: the non-atomic upload route
    // was retired in favour of prepare/complete, and a reintroduction would be
    // a data-integrity regression rather than a rename.
    assert.ok(!finance.body.includes('/documents/upload'), 'retired non-atomic upload route must stay absent');

    // Every stylesheet the entry HTML links must be declared by the canonical
    // asset manifest (the deployed handler 404s anything it does not list)
    // and served byte for byte from disk, so the split stylesheet set cannot
    // ship a deployed portal that loads only some of its styles.
    const html = readFileSync(path.join(frontendRoot, 'index.html'), 'utf8');
    const linkedStylesheets = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((match) => match[1]);
    assert.ok(linkedStylesheets.length > 0, 'the entry HTML must link the app stylesheets');
    for (const href of linkedStylesheets) {
      const manifestPath = href.slice(1);
      assert.ok(
        DEPLOYED_FRONTEND_FILE_LIST.includes(manifestPath),
        `${href} is linked from index.html but missing from the frontend asset manifest`,
      );
      const css = await invoke(href);
      assert.equal(css.statusCode, 200);
      assert.match(css.headers?.['Content-Type'] || '', /css/);
      assert.equal(
        css.body,
        readFileSync(path.join(frontendRoot, ...manifestPath.split('/')), 'utf8'),
        `the portal must serve ${href}, byte for byte`,
      );
    }
  });

  it('serves every new bookkeeping presentation module from the production asset manifest', async () => {
    for (const relativePath of [
      'src/surfaces/finance/bookkeeping-statement.js',
      'src/surfaces/finance/bookkeeping-paths.js',
      'src/surfaces/finance/bookkeeping-statement-line.js',
      'src/surfaces/finance/bookkeeping-transaction-page.js',
      'src/surfaces/finance/bookkeeping-transaction-record.js',
      'src/surfaces/finance/bookkeeping-upload.js',
      'src/surfaces/finance/record-page.js',
      'src/surfaces/finance/bookkeeping-vendors.js',
    ]) {
      assert.ok(DEPLOYED_FRONTEND_FILE_LIST.includes(relativePath), `${relativePath} must be deployable`);
      const response = await invoke(`/${relativePath}`);
      assert.equal(response.statusCode, 200, `${relativePath} should be served`);
      assert.equal(
        response.body,
        readFileSync(path.join(frontendRoot, ...relativePath.split('/')), 'utf8'),
      );
    }
  });
});

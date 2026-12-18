import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { serveCanonicalFrontend } from '../src/docs/portal';
import { DEPLOYED_FRONTEND_FILE_LIST } from '../src/docs/frontendAssets';
import type { LambdaEvent, LambdaResponse } from '../src/types';

const repoRoot = path.resolve(__dirname, '..', '..');
const frontendRoot = path.join(repoRoot, 'frontend');

const IMMUTABLE = 'private, max-age=31536000, immutable';
const REVALIDATE = 'private, no-cache';

function hashOf(file: string, root = frontendRoot): string {
  return createHash('sha256').update(readFileSync(path.join(root, file))).digest('hex').slice(0, 16);
}

function get(requestPath: string, options: { v?: string; headers?: Record<string, string> } = {}): LambdaResponse {
  const event: LambdaEvent = {
    httpMethod: 'GET',
    path: requestPath,
    headers: options.headers || {},
    queryStringParameters: options.v === undefined ? null : { v: options.v },
  };
  const response = serveCanonicalFrontend(event);
  assert.ok(response, `${requestPath} is served by the frontend`);
  return response;
}

function importMapOf(html: string): Record<string, string> {
  const maps = [...html.matchAll(/<script type="importmap">([^<]*)<\/script>/g)];
  assert.strictEqual(maps.length, 1, 'the page carries exactly one import map');
  return JSON.parse(maps[0][1]).imports;
}

function references(html: string): string[] {
  return [...html.matchAll(/\s(?:href|src)="(\/src\/[^"]*)"/g)].map((match) => match[1]);
}

describe('frontend file addresses and caching', () => {
  let previousRoot: string | undefined;

  beforeEach(() => {
    previousRoot = process.env.FRONTEND_ROOT;
    process.env.FRONTEND_ROOT = frontendRoot;
  });

  afterEach(() => {
    if (previousRoot === undefined) delete process.env.FRONTEND_ROOT;
    else process.env.FRONTEND_ROOT = previousRoot;
  });

  it('never stores the app shell, on the landing address or a deep link', () => {
    for (const requestPath of ['/', '/index.html', '/bookkeeping', '/sponsors/deals/deal-1', '/newsletter/issue-1']) {
      const response = get(requestPath);
      assert.strictEqual(response.statusCode, 200, requestPath);
      assert.strictEqual(response.headers?.['Cache-Control'], 'no-store', requestPath);
      assert.strictEqual(response.headers?.ETag, undefined, requestPath);
    }
  });

  it('names every stylesheet and script of the app shell by the hash of its bytes', () => {
    const found = references(get('/bookkeeping').body);
    assert.ok(found.some((url) => url.startsWith('/src/app.js?v=')));
    assert.ok(found.filter((url) => url.includes('.css?v=')).length > 20);
    for (const url of found) {
      const [file, query] = url.slice(1).split('?');
      assert.strictEqual(query, `v=${hashOf(file)}`, url);
    }
  });

  it('maps every deployed module to its hashed address before anything loads', () => {
    const html = get('/').body;
    const imports = importMapOf(html);
    const modules = DEPLOYED_FRONTEND_FILE_LIST.filter((file) => file.endsWith('.js'));
    assert.deepStrictEqual(Object.keys(imports).sort(), modules.map((file) => `/${file}`).sort());
    for (const file of modules) assert.strictEqual(imports[`/${file}`], `/${file}?v=${hashOf(file)}`);
    const mapAt = html.indexOf('<script type="importmap">');
    assert.ok(mapAt > html.indexOf('<meta charset="utf-8">'), 'the charset declaration stays first');
    assert.ok(mapAt < html.search(/<link\b/), 'the import map precedes every stylesheet');
    assert.ok(mapAt < html.search(/<script(?! type="importmap")/), 'the import map precedes every other script');
    // The entry module's own tag and the map agree, so it is one module.
    assert.ok(html.includes(`<script type="module" src="${imports['/src/app.js']}"></script>`));
  });

  it('keeps module imports relative, so the import map reaches every one of them', () => {
    let found = 0;
    for (const file of DEPLOYED_FRONTEND_FILE_LIST.filter((entry) => entry.endsWith('.js'))) {
      const source = readFileSync(path.join(frontendRoot, file), 'utf8');
      const specifiers = [
        /^\s*(?:import|export)\b[^'"`;]*?\bfrom\s*(["'])([^"'\n]+)\1/gm,
        /^\s*import\s*(["'])([^"'\n]+)\1/gm,
        /\bimport\(\s*(["'])([^"'\n]+)\1/g,
      ].flatMap((pattern) => [...source.matchAll(pattern)].map((match) => match[2]));
      for (const specifier of specifiers) {
        assert.match(specifier, /^\.\.?\//, `${file} imports ${specifier}`);
        assert.doesNotMatch(specifier, /[?#]/, `${file} imports ${specifier}`);
      }
      found += specifiers.length;
    }
    assert.ok(found > 500, 'the scan reads the import statements');
  });

  it('serves a file under its current hash as immutable', () => {
    for (const file of ['src/app.js', 'src/core/html.js', 'src/styles/base.css', 'src/dakit/dakit.css', 'src/dakit/fonts/inter-var.woff2']) {
      const response = get(`/${file}`, { v: hashOf(file) });
      assert.strictEqual(response.statusCode, 200, file);
      assert.strictEqual(response.headers?.['Cache-Control'], IMMUTABLE, file);
      assert.strictEqual(response.headers?.ETag, `"${hashOf(file)}"`, file);
    }
  });

  it('serves every address the app shell names as immutable', () => {
    const html = get('/').body;
    for (const url of [...references(html), ...Object.values(importMapOf(html))]) {
      const [requestPath, query] = url.split('?');
      const response = get(requestPath, { v: query.slice(2) });
      assert.strictEqual(response.headers?.['Cache-Control'], IMMUTABLE, url);
    }
  });

  it('serves a file under no hash, or one this deployment does not hold, for one checked use', () => {
    for (const v of [undefined, '', '0000000000000000', hashOf('src/core/html.js')]) {
      const response = get('/src/app.js', { v });
      assert.strictEqual(response.statusCode, 200);
      assert.strictEqual(response.headers?.['Cache-Control'], REVALIDATE, `v=${v}`);
      assert.strictEqual(response.headers?.ETag, `"${hashOf('src/app.js')}"`);
      assert.strictEqual(response.body, readFileSync(path.join(frontendRoot, 'src/app.js'), 'utf8'));
    }
  });

  it('answers a matching validator with 304 and no body', () => {
    const tag = `"${hashOf('src/app.js')}"`;
    // CloudFront weakens the tag of a response it compresses.
    for (const header of [tag, `W/${tag}`, `"other", W/${tag}`, '*']) {
      const response = get('/src/app.js', { headers: { 'If-None-Match': header } });
      assert.strictEqual(response.statusCode, 304, header);
      assert.strictEqual(response.body, '');
      assert.strictEqual(response.headers?.ETag, tag);
      assert.strictEqual(response.headers?.['Cache-Control'], REVALIDATE);
    }
    const stale = get('/src/app.js', { headers: { 'if-none-match': '"0000000000000000"' } });
    assert.strictEqual(stale.statusCode, 200);
    assert.ok(stale.body.length > 0);
  });

  it('stamps the standalone pages without an import map, and the secret viewer without any inline script', () => {
    for (const requestPath of ['/contracts/contract-1', '/document-review/review-1', '/sponsor-docs/doc-1', '/secrets']) {
      const response = get(requestPath);
      assert.strictEqual(response.statusCode, 200, requestPath);
      assert.match(String(response.headers?.['Cache-Control']), /no-store/, requestPath);
      assert.doesNotMatch(response.body, /importmap/, requestPath);
      const found = references(response.body);
      assert.ok(found.length >= 2, requestPath);
      for (const url of found) {
        const [file, query] = url.slice(1).split('?');
        assert.strictEqual(query, `v=${hashOf(file)}`, `${requestPath} ${url}`);
      }
    }
    assert.doesNotMatch(get('/secrets').body, /<script(?![^>]*\bsrc=)/);
  });
});

describe('a deploy changes addresses, not the bytes behind an address', () => {
  const scratch = path.join(repoRoot, '.tmp', 'frontend-caching-tests');
  let root: string;
  let previousRoot: string | undefined;

  beforeEach(() => {
    mkdirSync(scratch, { recursive: true });
    root = mkdtempSync(path.join(scratch, 'root-'));
    mkdirSync(path.join(root, 'src'));
    writeFileSync(path.join(root, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body><script type="module" src="/src/app.js"></script></body></html>');
    writeFileSync(path.join(root, 'src', 'app.js'), 'export const build = "first";\n');
    previousRoot = process.env.FRONTEND_ROOT;
    process.env.FRONTEND_ROOT = root;
  });

  afterEach(() => {
    if (previousRoot === undefined) delete process.env.FRONTEND_ROOT;
    else process.env.FRONTEND_ROOT = previousRoot;
    rmSync(root, { recursive: true, force: true });
  });

  it('gives a changed file a new address and stops calling the old one immutable', () => {
    const first = hashOf('src/app.js', root);
    assert.deepStrictEqual(references(get('/').body), [`/src/app.js?v=${first}`]);
    assert.deepStrictEqual(importMapOf(get('/').body), { '/src/app.js': `/src/app.js?v=${first}` });
    assert.strictEqual(get('/src/app.js', { v: first }).headers?.['Cache-Control'], IMMUTABLE);

    writeFileSync(path.join(root, 'src', 'app.js'), 'export const build = "second, and longer";\n');
    const second = hashOf('src/app.js', root);
    assert.notStrictEqual(second, first);
    assert.deepStrictEqual(references(get('/').body), [`/src/app.js?v=${second}`]);
    assert.deepStrictEqual(importMapOf(get('/').body), { '/src/app.js': `/src/app.js?v=${second}` });

    // A page from before the deploy still asks for the old address: it gets
    // the current file, marked for one checked use only.
    const old = get('/src/app.js', { v: first });
    assert.strictEqual(old.headers?.['Cache-Control'], REVALIDATE);
    assert.match(old.body, /second/);
    assert.strictEqual(get('/src/app.js', { v: second }).headers?.['Cache-Control'], IMMUTABLE);
  });
});

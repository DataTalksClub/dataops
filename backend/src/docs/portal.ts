
/**
 * Portal layer for the consolidated single-origin backend.
 *
 * Implements shared browser auth, static frontend serving, and
 * `/content/*` serving from `lambda-functions/.../full_app_handler.py` so that
 * one TypeScript origin serves the frontend, the docs content API, and the work
 * APIs together.
 *
 * Active only when {@link isDocsDomainEnabled} is true; the work-engine routes
 * and their tests are untouched while the flag is off.
 */

import { Buffer } from 'node:buffer';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import {resolveInteractiveActor} from '../identity/actor';
import { userDisplayNames } from '../identity/directory';
import { headerValue } from '../httpHeaders';
import { recordRequestActor } from '../apiRequestTelemetry';
import { authErrorPage, browserAuthConfigured, signInRefusal, browserUser, handleCallback, logout, startLogin, switchAccount, unauthenticatedApi } from '../auth/browserAuth';
import { RUNTIME_ROOT } from '../runtimePaths';
import type { LambdaEvent, LambdaResponse } from '../types';
import { isAnonymousDocumentReviewAsset, isAnonymousDocumentReviewRequest } from '../documents/reviews';
import { isAnonymousSponsorDocAsset, isAnonymousSponsorDocRequest } from '../routes/sponsorDocs';
import { isAnonymousPublicImageRequest } from '../routes/publicImages';
import { isClientErrorReport } from '../routes/clientErrors';
import { isAnonymousSponsorContractAsset, isAnonymousSponsorContractRequest } from '../routes/sponsorContracts';
import { isAnonymousNewsletterViewRequest } from '../newsletter/webView';
import { handleDocsRoutes, isDocsRoute } from './contentApi';
import { DEPLOYED_FRONTEND_FILES } from './frontendAssets';
import { PDF_VIEWER_ASSETS, isPdfViewerAsset } from './pdfViewerAssets';
import {
  ContentRootUnavailableError,
  contentRootUnavailableMessage,
  createKnowledgeStore,
  knowledgeStoreConfigFromEnv,
  isCanonicalContentAsset,
  isOperatingModelDownload,
  type KnowledgeStore,
} from './knowledgeStore';

/** Result of the portal pre-processing pass. */
export interface PortalOutcome {
  /** A finished response (login/frontend/content/docs/401/302), if handled. */
  response?: LambdaResponse;
  /** True when the request carried valid portal credentials (or auth is open). */
  authorized: boolean;
  /** The mapped local user for an OAuth browser session. */
  userId?: string;
}

const CONTENT_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.ico': 'image/x-icon',
};

let contentStore: KnowledgeStore | null = null;

function frontendRoot(): string {
  if (process.env.FRONTEND_ROOT) return resolve(process.env.FRONTEND_ROOT);
  // Both the tsc runtime and the bundled Lambda place the canonical frontend
  // beside the top-level compiled modules in dist/frontend.
  return resolve(RUNTIME_ROOT, 'frontend');
}

function store(): KnowledgeStore {
  return contentStore || createKnowledgeStore(knowledgeStoreConfigFromEnv());
}

/** Inject a content store (tests). */
export function configurePortalStore(s: KnowledgeStore | null): void {
  contentStore = s;
}

// ── Headers / auth primitives ─────────────────────────────────────────────────

function redirectToLogin(returnTo = ''): LambdaResponse {
  const location = returnTo ? `/login?return_to=${encodeURIComponent(returnTo)}` : '/login';
  return { statusCode: 302, headers: { location, 'cache-control': 'no-store' }, body: '' };
}

// ── Static frontend + content serving ─────────────────────────────────────────

function extOf(p: string): string {
  const name = p.split('/').pop() || '';
  const dot = name.lastIndexOf('.');
  return dot >= 0 ? name.slice(dot).toLowerCase() : '';
}

function guessType(p: string): string {
  return CONTENT_TYPES[extOf(p)] || 'application/octet-stream';
}

function fileResponse(bytes: Buffer, contentType: string): LambdaResponse {
  const isText = contentType.startsWith('text/') || contentType.startsWith('application/javascript') || contentType.startsWith('application/json');
  if (isText) {
    return { statusCode: 200, headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store' }, body: bytes.toString('utf-8') };
  }
  return {
    statusCode: 200,
    headers: { 'Content-Type': contentType, 'Cache-Control': 'no-store' },
    body: bytes.toString('base64'),
    isBase64Encoded: true,
  };
}

function servePdfViewerAsset(path: string): LambdaResponse | null {
  const filename = PDF_VIEWER_ASSETS[path];
  if (!filename) return null;
  try {
    const root = dirname(require.resolve('pdfjs-dist/package.json'));
    const bytes = readFileSync(resolve(root, 'legacy', 'build', filename));
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/javascript; charset=utf-8', 'Cache-Control': 'public, max-age=3600', 'X-Content-Type-Options': 'nosniff' },
      body: bytes.toString('utf-8'),
    };
  } catch {
    return null;
  }
}

const FORBIDDEN_BROWSER_NAMESPACES = new Set(['assets', 'frontend', 'pages', 'public', 'static', 'ui']);

function resolveFrontendFile(root: string, rel: string): string | null {
  const normalized = rel.replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = normalized.split('/');
  if (!DEPLOYED_FRONTEND_FILES.has(normalized) || parts.includes('..') || parts.includes('')) return null;
  let current = root;
  try {
    const rootStat = lstatSync(root);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
    for (let index = 0; index < parts.length; index += 1) {
      current = resolve(current, parts[index]);
      if (current !== root && !current.startsWith(root + sep)) return null;
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) return null;
      if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile()) return null;
    }
  } catch {
    return null;
  }
  return current;
}

function serveIndex(entry = 'index.html'): LambdaResponse {
  const index = resolveFrontendFile(frontendRoot(), entry);
  if (!index) {
    return {
      statusCode: 500,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
      body: JSON.stringify({ error: 'Canonical frontend artifact is missing' }),
    };
  }
  return fileResponse(readFileSync(index), 'text/html; charset=utf-8');
}

/**
 * The secret viewer page carries no values (they arrive only in a verified
 * POST response), and is never cached, framed, or given a referrer.
 */
const SECRET_VIEWER_PAGE_HEADERS = {
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'no-store, max-age=0',
  Pragma: 'no-cache',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; font-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  'Permissions-Policy': "publickey-credentials-get=(self), publickey-credentials-create=(self), clipboard-write=(self), camera=(), microphone=(), geolocation=()",
};

function serveSecretViewerPage(): LambdaResponse {
  const page = serveIndex('src/secrets.html');
  if (page.statusCode !== 200) return page;
  return { ...page, headers: SECRET_VIEWER_PAGE_HEADERS };
}

function serveFrontend(event: LambdaEvent, method: string, path: string): LambdaResponse | null {
  if (method !== 'GET') return null;

  if (path === '/secrets' || path === '/secrets/') return serveSecretViewerPage();

  if (/^\/document-review\/[^/]+\/?$/.test(path)) return serveIndex('src/document-review.html');
  if (/^\/contracts\/[^/]+\/?$/.test(path)) return serveIndex('src/contract-sign.html');
  if (/^\/(sponsor-docs|podcast-docs|guest-docs|webinar-docs|workshop-docs)\/[^/]+\/?$/.test(path)) return serveIndex('src/sponsor-doc.html');
  if (/^\/newsletter-issues\/[^/]+\/preview\/?$/.test(path)) return serveIndex('src/newsletter-preview.html');
  if (path === '/' || path === '/index.html') return serveIndex();
  if (isPdfViewerAsset(path)) return servePdfViewerAsset(path);

  const firstSegment = path.replace(/^\/+/, '').split('/')[0].toLowerCase();
  if (FORBIDDEN_BROWSER_NAMESPACES.has(firstSegment)) return null;

  // The deployed static namespace is the exact validated manifest allowlist.
  if (path.startsWith('/src/')) {
    const target = resolveFrontendFile(frontendRoot(), path);
    if (target) return fileResponse(readFileSync(target), guessType(target));
    return null;
  }

  // Canonical document routes intentionally expose the repository-relative
  // markdown path in browser history. A fresh load still needs the one app
  // shell so the client can resolve that exact document through /docs. The
  // forbidden namespace check above runs first.
  if (path.endsWith('.md')) return serveIndex();

  // Other unknown static-looking requests never fall through to the app shell.
  if (extOf(path)) return null;

  // Extensionless browser deep links render the one app shell on direct load.
  if (!extOf(path)) return serveIndex();

  return null;
}

/** Serve the one canonical browser frontend outside full portal mode as well. */
export function serveCanonicalFrontend(event: LambdaEvent): LambdaResponse | null {
  return serveFrontend(event, (event.httpMethod || 'GET').toUpperCase(), event.path || '/');
}

async function serveContent(path: string): Promise<LambdaResponse> {
  const repoPath = path.replace(/^\/+/, '');
  if (!isCanonicalContentAsset(repoPath)) {
    return {
      statusCode: 400,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ error: 'Unsupported content asset' }),
    };
  }
  try {
    const contentStore=store();
    if(!contentStore.offline && (await contentStore.tree())[repoPath]?.size>4_000_000) {
      return {statusCode:303,headers:{location:await contentStore.assetUrl(repoPath,guessType(repoPath)),'cache-control':'no-store'},body:''};
    }
    const bytes = await contentStore.readBytes(repoPath);
    return fileResponse(Buffer.from(bytes), guessType(repoPath));
  } catch (err) {
    if (err instanceof ContentRootUnavailableError) {
      return {
        statusCode: 503,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ error: contentRootUnavailableMessage(err.contentRoot) }),
      };
    }
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { statusCode: 404, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ error: 'Not found' }) };
    }
    throw err;
  }
}

async function serveKnowledgeDownload(path: string): Promise<LambdaResponse> {
  const repoPath = path.replace(/^\/knowledge-files\/+/, '');
  if (!isOperatingModelDownload(repoPath)) {
    return {
      statusCode: 400,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
      body: JSON.stringify({ error: 'Unsupported knowledge download' }),
    };
  }
  try {
    const bytes = await store().readBytes(repoPath);
    const type = repoPath.endsWith('.csv') ? 'text/csv; charset=utf-8' : 'application/yaml; charset=utf-8';
    const response = fileResponse(Buffer.from(bytes), type);
    response.headers = { ...(response.headers || {}), 'Cache-Control': 'no-store' };
    return response;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { statusCode: 404, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, body: JSON.stringify({ error: 'Not found' }) };
    }
    throw err;
  }
}

/** Serve `/content/*` and `/knowledge-files/*` for bearer-authenticated callers in router.ts. */
export async function servePortalContentAsset(method: string, path: string): Promise<LambdaResponse | null> {
  if (method === 'GET' && path.startsWith('/content/')) {
    return await serveContent(path);
  }
  if (method === 'GET' && path.startsWith('/knowledge-files/')) {
    return await serveKnowledgeDownload(path);
  }
  return null;
}

// ── Entry point ───────────────────────────────────────────────────────────────

function isDataPath(path: string): boolean {
  return (
    path.startsWith('/api/') ||
    path === '/api' ||
    isDocsRoute(path) ||
    path.startsWith('/content/')
    || path.startsWith('/knowledge-files/')
  );
}

/**
 * Pre-process a request for the single-origin portal. Returns a finished
 * response for login/frontend/content/docs routes, or `{ authorized }` to let
 * the work-engine routes handle `/api/*` once credentials are verified.
 */
export async function handlePortal(event: LambdaEvent, client: DynamoDBDocumentClient): Promise<PortalOutcome> {
  const method = (event.httpMethod || 'GET').toUpperCase();
  const path = event.path || '/';

  // Shared Cognito browser auth. Local development remains open when the
  // non-secret relying-party configuration is intentionally absent.
  if (path === '/login' && method === 'GET') return { response: await startLogin(event, client), authorized: false };
  if (path === '/auth/callback' && method === 'GET') return { response: await handleCallback(event, client), authorized: false };
  if (path === '/auth/error' && method === 'GET') return { response: authErrorPage(signInRefusal(event.queryStringParameters?.reason), event.queryStringParameters?.account), authorized: false };
  if (path === '/logout' && (method === 'GET' || method === 'POST')) return { response: await logout(event, client), authorized: false };
  if (path === '/auth/switch-account' && method === 'GET') {
    await logout(event, client);
    return { response: switchAccount(), authorized: false };
  }
  // Full portal mode replaces password login with the shared browser sign-in. Docs-domain
  // local development keeps the canonical login reachable.
  if (process.env.WORK_ENGINE_AUTH_MODE === 'portal' && path === '/api/auth/login') {
    return {
      response: {
        statusCode: 404,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        body: JSON.stringify({ error: 'Not found' }),
      },
      authorized: false,
    };
  }
  if (path === '/api/health') return { authorized: false };
  // Non-browser API clients authenticate with shared-issuer JWTs through the
  // router's bearer middleware; the portal itself has no device-grant page.
  const authEnabled = browserAuthConfigured();
  const user = authEnabled ? await browserUser(event, client) : null;
  if (user) recordRequestActor('browser');
  if (!user && isDataPath(path) && /^Bearer\s+\S+$/i.test(headerValue(event.headers, 'authorization'))) {
    return { authorized: false };
  }
  const authorized = !authEnabled || Boolean(user);
  if (!authorized) {
    if (isAnonymousDocumentReviewAsset(method, path) || isAnonymousSponsorDocAsset(method, path) || isAnonymousSponsorContractAsset(method, path)) {
      const fe = serveFrontend(event, method, path);
      if (fe) return { response: fe, authorized: false };
    }
    if (isAnonymousDocumentReviewRequest(method, path) || isAnonymousSponsorDocRequest(method, path) || isAnonymousSponsorContractRequest(method, path) || isAnonymousPublicImageRequest(method, path) || isClientErrorReport(method, path) || isAnonymousNewsletterViewRequest(method, path)) {
      return { authorized: false };
    }
    // Existing non-browser bearer clients continue through the router's own
    // server-side session validation, but a bearer token never serves a page.
    if (isDataPath(path) && /^Bearer\s+\S+$/i.test(headerValue(event.headers, 'authorization'))) return { authorized: false };
    // Keep the page the visitor opened (a link tapped on a phone, say) so
    // sign-in returns there instead of the home page. /login re-validates it.
    const returnTo = method === 'GET' && path !== '/' ? path : '';
    return { response: isDataPath(path) ? unauthenticatedApi() : redirectToLogin(returnTo), authorized: false };
  }

  if ((path === '/work' || path.startsWith('/work/')) && method === 'GET') {
    return { response: serveIndex(), authorized: true, userId: user?.id };
  }

  // Every private file endpoint uses the same verified actor/role gate.
  let knowledgeActor='';
  if (isDocsRoute(path) || path.startsWith('/content/') || path.startsWith('/knowledge-files/')) {
    if(user?.id) event.headers={...event.headers,'x-user-id':user.id};
    else if(authEnabled) return {response:unauthenticatedApi(),authorized:false};
    const resolved=await resolveInteractiveActor(client,event,method==='GET'?'work-read':'work-write');
    if(!resolved.ok)return {response:resolved.response,authorized:false};
    knowledgeActor=resolved.actor.id || (resolved.actor.testBypass?'local-test-operator':'');
  }
  // Docs content API.
  if (isDocsRoute(path)) {
    const result = await handleDocsRoutes(event, knowledgeActor, undefined, (ids) => userDisplayNames(client, ids), client);
    if (result) return { response: result, authorized: true, userId: user?.id };
  }

  // Markdown / image content from the knowledge publication cache.
  if (method === 'GET' && path.startsWith('/content/')) {
    return { response: await serveContent(path), authorized: true, userId: user?.id };
  }
  if (method === 'GET' && path.startsWith('/knowledge-files/')) {
    return { response: await serveKnowledgeDownload(path), authorized: true, userId: user?.id };
  }

  // Work/API routes are handled by the router after this authentication pass;
  // never let the SPA fallback turn an API response into HTML.
  if (isDataPath(path)) return { authorized: true, userId: user?.id };

  // Static frontend + SPA shell.
  const fe = serveFrontend(event, method, path);
  if (fe) return { response: fe, authorized: true, userId: user?.id };

  // Not a portal-owned route — let the work-engine routes proceed (authorized).
  return { authorized: true, userId: user?.id };
}

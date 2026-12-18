/**
 * Content-addressed URLs for the deployed frontend.
 *
 * The frontend is a few hundred unbundled ES modules. A page names each file
 * it loads as `/src/<file>?v=<hash of that file's bytes>`: the stylesheets and
 * scripts in its own tags, and every module import through an import map. A
 * file asked for under its current hash never changes at that address, so the
 * browser keeps it; the page itself is never stored, so a deploy moves a
 * browser to the new set of addresses in one step and it can never run a mix
 * of old and new modules out of its cache.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { headerValue } from '../httpHeaders';
import type { LambdaEvent, LambdaResponse } from '../types';
import { DEPLOYED_FRONTEND_FILE_LIST, DEPLOYED_FRONTEND_FILES } from './frontendAssets';

/** A file under its own hash is the same bytes for good. */
export const IMMUTABLE_CACHE_CONTROL = 'private, max-age=31536000, immutable';
/** Any other address is checked with the server on every use. */
export const REVALIDATE_CACHE_CONTROL = 'private, no-cache';

export function contentVersion(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16);
}

interface KnownVersion {
  mtimeMs: number;
  size: number;
  version: string;
}

const knownVersions = new Map<string, KnownVersion>();

/** The current hash of one deployed file, re-read only when the file changed. */
function fileVersion(root: string, file: string): string | null {
  const target = resolve(root, file);
  try {
    const stat = statSync(target);
    const known = knownVersions.get(target);
    if (known && known.mtimeMs === stat.mtimeMs && known.size === stat.size) return known.version;
    const version = contentVersion(readFileSync(target));
    knownVersions.set(target, { mtimeMs: stat.mtimeMs, size: stat.size, version });
    return version;
  } catch {
    return null;
  }
}

function versionedUrl(root: string, file: string): string | null {
  const version = DEPLOYED_FRONTEND_FILES.has(file) ? fileVersion(root, file) : null;
  return version ? `/${file}?v=${version}` : null;
}

/** Every deployed module's plain address mapped to its hashed one. */
function importMap(root: string): string {
  const imports: Record<string, string> = {};
  for (const file of DEPLOYED_FRONTEND_FILE_LIST) {
    if (!file.endsWith('.js')) continue;
    const url = versionedUrl(root, file);
    if (url) imports[`/${file}`] = url;
  }
  return `<script type="importmap">${JSON.stringify({ imports })}</script>`;
}

const FRONTEND_REFERENCE = /(\s(?:href|src)=")\/(src\/[^"?#]+)"/g;
const FIRST_LOADING_TAG = /<(?:link|script)\b/;

/**
 * Point a page's own stylesheet and script tags at hashed addresses. With
 * `modules`, an import map ahead of the first loading tag does the same for
 * every module the page imports, however deep.
 */
export function stampFrontendPage(html: string, root: string, options: { modules: boolean }): string {
  const stamped = html.replace(FRONTEND_REFERENCE, (match, attribute: string, file: string) => {
    const url = versionedUrl(root, file);
    return url ? `${attribute}${url}"` : match;
  });
  if (!options.modules) return stamped;
  const first = stamped.search(FIRST_LOADING_TAG);
  if (first < 0) return stamped;
  return `${stamped.slice(0, first)}${importMap(root)}\n${stamped.slice(first)}`;
}

function matchesEntityTag(header: string, entityTag: string): boolean {
  return header.split(',').some((candidate) => {
    const tag = candidate.trim().replace(/^W\//, '');
    return tag === '*' || tag === entityTag;
  });
}

/**
 * Serve one deployed frontend file. Asked for under its current hash it is
 * immutable; under no hash, or one this deployment does not hold (a page from
 * before or after a deploy), it is served as it is now and never kept without
 * a check, so a stale address cannot pin the wrong bytes.
 */
export function frontendFileResponse(event: LambdaEvent, bytes: Buffer, contentType: string): LambdaResponse {
  const version = contentVersion(bytes);
  const entityTag = `"${version}"`;
  const headers = {
    'Content-Type': contentType,
    'Cache-Control': event.queryStringParameters?.v === version ? IMMUTABLE_CACHE_CONTROL : REVALIDATE_CACHE_CONTROL,
    ETag: entityTag,
  };
  if (matchesEntityTag(headerValue(event.headers, 'if-none-match'), entityTag)) {
    return { statusCode: 304, headers, body: '' };
  }
  const isText = contentType.startsWith('text/') || contentType.startsWith('application/javascript');
  if (isText) return { statusCode: 200, headers, body: bytes.toString('utf-8') };
  return { statusCode: 200, headers, body: bytes.toString('base64'), isBase64Encoded: true };
}

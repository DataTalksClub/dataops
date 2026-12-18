/**
 * Areas of the workspace that only an admin account may open.
 *
 * The workspace has two account categories: `admin` sees everything, every
 * other account works in the Tasks, Operations, Marketing and Knowledge areas
 * and cannot open finance, bookkeeping and inventory, the CRM, sales
 * campaigns, the document library, or account management.
 *
 * The router asks this module once, after it has established who is calling
 * and before any handler runs, so the browser, the CLI, the MCP server and API
 * tokens all get the same answer. The sidebar and the CLI only mirror this
 * list to keep the closed areas out of sight; this is the enforcement.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { getUser } from '../db/users';
import { json } from '../http';
import { headerValue } from '../httpHeaders';
import type { LambdaEvent, LambdaResponse, User } from '../types';

export type AdminOnlyArea =
  | 'finance'
  | 'bookkeeping'
  | 'crm'
  | 'sales-campaigns'
  | 'documents'
  | 'users';

const AREA_LABELS: Record<AdminOnlyArea, string> = {
  finance: 'Finance',
  bookkeeping: 'Bookkeeping and inventory',
  crm: 'CRM',
  'sales-campaigns': 'Sales campaigns',
  documents: 'Documents',
  users: 'Users',
};

const AREA_PREFIXES: ReadonlyArray<readonly [string, AdminOnlyArea]> = [
  ['/api/finance', 'finance'],
  ['/api/reconcile', 'finance'],
  ['/api/tuition', 'finance'],
  ['/api/vies', 'finance'],
  // Inventory and invoices live under `/api/bookkeeping`.
  ['/api/bookkeeping', 'bookkeeping'],
  ['/api/sponsor-crm', 'crm'],
  ['/api/sales-campaigns', 'sales-campaigns'],
  ['/api/document-library', 'documents'],
  ['/api/contracts', 'documents'],
  ['/api/users', 'users'],
];

function withoutQuery(rawPath: string): string {
  return rawPath.split('?')[0] || '/';
}

function cleanPath(rawPath: string): string {
  return withoutQuery(rawPath).replace(/\/+$/, '') || '/';
}

function matchesPrefix(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

/**
 * The signing page's own requests. Each of these exact method and path pairs
 * is dispatched by the contract routes to the signer handler, which refuses
 * anything but a valid signing token. Every other `/api/contracts` request is
 * a staff request authorized by the session alone, so the match is exact: no
 * trailing slash, no other method, no deeper path.
 */
const SIGNER_READ = /^\/api\/contracts\/[^/]+\/signing$/;
const SIGNER_ACTION = /^\/api\/contracts\/[^/]+\/(sign|decline|approve|request-link|student-details|recipient-details|phone-link|phone-upload|phone-status)$/;

function isSignerPath(method: string, path: string): boolean {
  if (method === 'GET') return SIGNER_READ.test(path);
  if (method === 'POST') return SIGNER_ACTION.test(path);
  return false;
}

function carriesSigningToken(event: LambdaEvent): boolean {
  if (headerValue(event.headers, 'x-contract-token')) return true;
  const fromQuery = event.queryStringParameters?.token;
  if (typeof fromQuery === 'string' && fromQuery.length > 0) return true;
  if (typeof event.body !== 'string' || !event.body.includes('"token"')) return false;
  try {
    const body = JSON.parse(event.body) as Record<string, unknown> | null;
    return Boolean(body && typeof body.token === 'string' && body.token.length > 0);
  } catch {
    return false;
  }
}

/**
 * A signer opens an agreement with the signing token from their email. That
 * link must keep working for a signer who also happens to be signed in to the
 * workspace as a non-admin, so a signing-page request that carries a signing
 * token goes on to the contract routes, which authorize it by that token.
 */
function isSignerRequest(method: string, rawPath: string, event: LambdaEvent): boolean {
  return isSignerPath(method, withoutQuery(rawPath)) && carriesSigningToken(event);
}

/** The admin-only area this request belongs to, or null when it is open to every account. */
export function adminOnlyAreaForRequest(method: string, rawPath: string, event: LambdaEvent): AdminOnlyArea | null {
  const path = cleanPath(rawPath);
  const match = AREA_PREFIXES.find(([prefix]) => matchesPrefix(path, prefix));
  if (!match) return null;
  const area = match[1];
  const upperMethod = method.toUpperCase();
  // Work views label assignees and owners from the user list. Every account
  // may read it; `teamUserListing` reduces it for a non-admin reader.
  if (area === 'users' && path === '/api/users' && upperMethod === 'GET') return null;
  if (area === 'documents' && isSignerRequest(upperMethod, rawPath, event)) return null;
  return area;
}

export function adminOnlyAreaForbidden(area: AdminOnlyArea): LambdaResponse {
  return json(403, {
    error: `${AREA_LABELS[area]} is available to admin accounts only`,
    code: 'admin_only_area',
    area,
  });
}

/**
 * Refuse a signed-in non-admin account that asks for an admin-only area.
 *
 * Returns null when the request may continue: the path is open to everyone,
 * the caller is an admin, or no workspace user is attached to the request
 * (anonymous signer and intake flows, service identities). Those keep the
 * authorization their own routes already apply.
 */
export async function refuseAdminOnlyArea(
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
  method: string,
  rawPath: string,
): Promise<LambdaResponse | null> {
  const area = adminOnlyAreaForRequest(method, rawPath, event);
  if (!area) return null;
  const actorId = headerValue(event.headers, 'x-user-id').trim();
  if (!actorId) return null;
  const user = await getUser(client, actorId);
  if (!user || user.role === 'admin') return null;
  return adminOnlyAreaForbidden(area);
}

/**
 * The user list as a non-admin account receives it: enough to name people in
 * work views, without email addresses or other account fields. The reader's
 * own record stays complete. A request with no workspace user attached is not
 * reduced, matching `refuseAdminOnlyArea`.
 */
export function teamUserListing(users: User[], reader: User | null): Array<Partial<User>> {
  if (!reader || reader.role === 'admin') return users;
  return users.map((user) => {
    if (user.id === reader.id) return user;
    return {
      id: user.id,
      name: user.name,
      role: user.role,
      disabled: user.disabled === true,
      ...(user.picture ? { picture: user.picture } : {}),
    };
  });
}

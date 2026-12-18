/**
 * Areas of the workspace that only an admin account may open.
 *
 * The workspace has two account categories: `admin` sees everything, every
 * other account works in the Tasks, Operations, Marketing and Knowledge areas
 * and cannot open finance, bookkeeping and inventory, the CRM, sales
 * campaigns, the email queue, the document library, or account management.
 *
 * The router asks this module once, after it has established who is calling
 * and before any handler runs, so the browser, the CLI, the MCP server and API
 * tokens all get the same answer. The sidebar and the CLI only mirror this
 * list to keep the closed areas out of sight; this is the enforcement.
 *
 * Two open route families, `/api/files` and `/api/artifacts`, store closed
 * records next to ordinary Task and Card material. Those are closed per
 * record: `adminOnlyAreaForFile` and `adminOnlyAreaForArtifact` say which
 * area a stored record belongs to, and the routes ask them for every record a
 * non-admin account touches.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { LIBRARY_TASK_ID } from '../db/files';
import { getIntakeItems } from '../db/intake';
import { getUser } from '../db/users';
import { json } from '../http';
import { headerValue } from '../httpHeaders';
import { isInvoiceRouteIntake } from '../invoices/intakeRoute';
import type { ArtifactRecord, FileRecord, LambdaEvent, LambdaResponse, User } from '../types';
import type { VerifiedActor } from './actor';

export type AdminOnlyArea =
  | 'finance'
  | 'bookkeeping'
  | 'crm'
  | 'sales-campaigns'
  | 'email-queue'
  | 'documents'
  | 'users';

const AREA_LABELS: Record<AdminOnlyArea, string> = {
  finance: 'Finance',
  bookkeeping: 'Bookkeeping and inventory',
  crm: 'CRM',
  'sales-campaigns': 'Sales campaigns',
  'email-queue': 'Email queue',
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
  // The outbox holds sponsor outreach: bodies, recipients, CRM record ids and
  // reply snippets. Features that queue mail themselves (promotion dispatch)
  // write to the queue in process and never come through this prefix.
  ['/api/email-queue', 'email-queue'],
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
 * True when this actor is held to the admin-only areas: a signed-in workspace
 * account that is not an admin. Service identities and requests with no
 * workspace user attached are not, matching `refuseAdminOnlyArea`.
 */
export function isHeldToAdminOnlyAreas(actor: VerifiedActor): boolean {
  return actor.user !== null && actor.role !== 'admin';
}

/**
 * The admin-only area a stored file belongs to, or null for Task and Card
 * files. Document-library records share the file table: the library writes
 * them with `library: true`, and uploads filed under the reserved `library`
 * task id are stored under `tasks/library/`.
 */
export function adminOnlyAreaForFile(
  file: Partial<Pick<FileRecord, 'taskId' | 'storagePath'>> & { library?: unknown },
): AdminOnlyArea | null {
  if (file.library === true) return 'documents';
  if (file.taskId === LIBRARY_TASK_ID) return 'documents';
  if (typeof file.storagePath === 'string' && file.storagePath.startsWith(`tasks/${LIBRARY_TASK_ID}/`)) return 'documents';
  return null;
}

/** Tags the bookkeeping writers put on the documents they store. */
const EMAIL_DOCUMENT_TAGS = ['email-document', 'invoice-document'];

/**
 * The object key of an artifact stored in the private email-documents bucket,
 * without the destination prefix; null when the artifact lives elsewhere.
 * Email intake stores `<intake id>/<artifact id>/<file>` there and invoice
 * document replacement stores `invoices/<invoice id>/<artifact id>/<file>`.
 */
function emailDocumentKey(artifact: Pick<ArtifactRecord, 'storageUri'>): string | null {
  const bucket = process.env.EMAIL_DOCUMENTS_BUCKET;
  if (!bucket) return null;
  const match = /^s3:\/\/([^/]+)\/(.*)$/.exec(String(artifact.storageUri || '').trim());
  if (!match || match[1].toLowerCase() !== bucket.toLowerCase()) return null;
  const prefix = (process.env.EMAIL_DOCUMENT_DESTINATION_PREFIX || 'artifacts/').replace(/^\/+|\/+$/g, '');
  return match[2].startsWith(`${prefix}/`) ? match[2].slice(prefix.length + 1) : match[2];
}

type ArtifactAreaInput = Pick<ArtifactRecord, 'storageUri' | 'tags' | 'metadata'>;

function isEmailDocument(artifact: ArtifactAreaInput): boolean {
  if (emailDocumentKey(artifact) !== null) return true;
  return Array.isArray(artifact.tags) && artifact.tags.some((tag) => EMAIL_DOCUMENT_TAGS.includes(tag));
}

function emailIntakeId(artifact: ArtifactAreaInput): string {
  const id = artifact.metadata?.intakeItemId;
  return typeof id === 'string' ? id : '';
}

/**
 * The admin-only area each artifact belongs to, in the order given; null for
 * ordinary Task and Card artifacts.
 *
 * Documents imported from email are bookkeeping material: invoices, receipts
 * and bank statements arrive through the invoice addresses, and replacement
 * invoice documents are stored beside them. Such a document is open only when
 * it provably came through an email route that is not an invoice route: its
 * intake record exists, names such a route, and the stored object sits in that
 * intake's own folder. Anything else in that storage is closed, whatever its
 * type, tags or links say, so relabelling a record cannot open it.
 */
export async function adminOnlyAreasForArtifacts(
  client: DynamoDBDocumentClient,
  artifacts: ArtifactAreaInput[],
): Promise<Array<AdminOnlyArea | null>> {
  const candidates = artifacts.map((artifact) => isEmailDocument(artifact));
  const intakeIds = artifacts.filter((_, index) => candidates[index]).map(emailIntakeId).filter(Boolean);
  const intakes = intakeIds.length ? await getIntakeItems(client, intakeIds) : new Map();
  return artifacts.map((artifact, index) => {
    if (!candidates[index]) return null;
    const intakeId = emailIntakeId(artifact);
    const intake = intakeId ? intakes.get(intakeId) : undefined;
    if (!intake || intake.source !== 'email' || isInvoiceRouteIntake(intake)) return 'bookkeeping';
    const key = emailDocumentKey(artifact);
    if (key !== null && !key.startsWith(`${intakeId}/`)) return 'bookkeeping';
    return null;
  });
}

export async function adminOnlyAreaForArtifact(
  client: DynamoDBDocumentClient,
  artifact: ArtifactAreaInput,
): Promise<AdminOnlyArea | null> {
  return (await adminOnlyAreasForArtifacts(client, [artifact]))[0];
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

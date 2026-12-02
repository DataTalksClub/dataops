import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { LambdaEvent, LambdaResponse } from '../types';
import { headerValue } from '../httpHeaders';
import { recordRequestActor, serviceActor } from '../apiRequestTelemetry';
import {
  serviceClientScopes,
  scopesInclude,
  servicePrincipalId,
  verifySharedIssuerJwt,
  type SharedIssuerClaims,
} from './sharedIssuer';
import { handleInvoiceRoutes } from '../routes/invoices';
import { handleSponsorCrmRoutes } from '../routes/sponsorCrm';
import { handleDealAttachmentRoutes } from '../routes/dealAttachments';
import { handleCrmWorkspaceRoutes } from '../routes/crmWorkspace';
import { handleSponsorLeadRoutes } from '../routes/sponsorLeads';
import { handleSponsorNewsletterRoutes } from '../routes/sponsorNewsletters';
import { handleSponsorCommunicationRoutes } from '../routes/sponsorCommunications';
import { handleSponsorFinanceRoutes } from '../routes/sponsorFinance';
import { handleTaskRoutes } from '../routes/tasks';
import { handleOffersRoutes } from '../routes/offers';
import { handleFinanceRoutes } from '../routes/finance';
import { resolveDefaultAssigneeId } from '../db/workspaceSettings';
import { listUsers } from '../db/users';

const response = (statusCode: number, body: unknown): LambdaResponse => ({
  statusCode, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

export function isSponsorCommunicationRoute(pathname: string): boolean {
  const prefix = '/api/sponsor-crm/';
  if (!pathname.startsWith(prefix)) return false;
  const segments = pathname.slice(prefix.length).split('/');
  if (segments.some((segment) => segment.length === 0)) return false;

  const [family] = segments;
  if (family === 'deals') {
    return segments.length === 3 && segments[2] === 'communications';
  }
  if (family === 'communication-suggestions') {
    return segments.length === 3 && segments[2] === 'drafts';
  }
  if (family === 'contacts') {
    return segments.length === 3 && segments[2] === 'suppressions';
  }
  if (family !== 'communications') return false;
  return true;
}

async function handleSponsorRoute(
  reqPath: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  if (reqPath === '/api/sponsor-crm/leads' || reqPath.startsWith('/api/sponsor-crm/leads/')) {
    return await handleSponsorLeadRoutes(reqPath, method, event, client);
  }
  if (/^\/api\/sponsor-crm\/(directory|views|activity|notes)(\/|$)/.test(reqPath)) {
    const workspace = await handleCrmWorkspaceRoutes(reqPath, method, event, client);
    if (workspace) return workspace;
  }
  if (reqPath === '/api/sponsor-crm/newsletters' || reqPath.startsWith('/api/sponsor-crm/newsletters/')) {
    return await handleSponsorNewsletterRoutes(reqPath, method, event, client);
  }
  if (isSponsorCommunicationRoute(reqPath)) {
    return await handleSponsorCommunicationRoutes(reqPath, method, event, client);
  }
  if (/^\/api\/sponsor-crm\/deals\/[^/]+\/attachments(\/|$)/.test(reqPath)) {
    const attachment = await handleDealAttachmentRoutes(reqPath, method, event, client);
    if (attachment) return attachment;
  }
  const finance = await handleSponsorFinanceRoutes(reqPath, method, event, client);
  if (finance) return finance;
  return await handleSponsorCrmRoutes(reqPath, method, event, client);
}

async function resolveServiceActorId(client: DynamoDBDocumentClient): Promise<string> {
  const defaultId = await resolveDefaultAssigneeId(client);
  if (defaultId) return defaultId;
  const users = await listUsers(client);
  const activeUser = users.find((u) => !u.disabled && (u.role === 'admin' || u.role === 'operator'));
  return activeUser ? activeUser.id : 'service-agent';
}

/**
 * A deployment-managed service credential never becomes an interactive
 * user: it is a `client_credentials` JWT from the shared issuer bound to
 * this API, and it only reaches the route families its issuer-registered
 * scopes cover. Non-service bearers fall through untouched.
 */
export async function handleInvoiceReader(
  event: LambdaEvent, client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  const header = Object.entries(event.headers || {}).find(([key]) => key.toLowerCase() === 'authorization')?.[1] || '';
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1] || '';
  if (!token) return null;
  const claims = await verifySharedIssuerJwt(token);
  const scopes = serviceClientScopes(claims);
  if (!claims || !scopes) return null;
  const path = event.path || '/';
  const cleanPath = path.split('?')[0];
  const method = (event.httpMethod || 'GET').toUpperCase();
  const principal = servicePrincipalId(claims);
  recordRequestActor(serviceActor(claims.client_id));

  const canInvoiceRead = scopesInclude(scopes, 'invoice:read') || scopesInclude(scopes, 'dataops:read');
  const canDataRead = scopesInclude(scopes, 'dataops:read');
  const canDataWrite = scopesInclude(scopes, 'dataops:write');
  if (method === 'GET' && cleanPath === '/api/me') return response(200, { service: { id: claims.client_id, scopes: [...scopes] } });

  const isInvoiceAllowed = canInvoiceRead && (cleanPath === '/api/bookkeeping/invoices' || cleanPath === '/api/bookkeeping/invoices/readiness'
    || /^\/api\/bookkeeping\/invoices\/[a-f0-9]{64}(?:\/document)?$/.test(cleanPath));
  if (isInvoiceAllowed) {
    if (method !== 'GET') return response(403, { error: 'Service credential permits invoice reads only' });
    return handleInvoiceRoutes(cleanPath, 'GET', event, client, true);
  }

  // Finance aggregates are reads over the same books the invoice scope covers.
  if (cleanPath.startsWith('/api/finance/')) {
    if (!canInvoiceRead) return response(403, { error: `Service credential ${principal} lacks invoice read scope` });
    if (method !== 'GET') return response(403, { error: 'Service credential permits finance reads only' });
    return (await handleFinanceRoutes(cleanPath, 'GET', event, client)) || response(404, { error: 'Not found' });
  }

  const isCrmAllowed = canDataRead && cleanPath.startsWith('/api/sponsor-crm/');
  const isTaskAllowed = canDataRead && (cleanPath === '/api/tasks' || cleanPath.startsWith('/api/tasks/'));
  const isOffersReadAllowed = canDataRead && method === 'GET' && (cleanPath === '/api/offers' || cleanPath.startsWith('/api/offers/'));

  if (isCrmAllowed || isTaskAllowed || isOffersReadAllowed) {
    if (method !== 'GET' && !canDataWrite) return response(403, { error: `Service credential ${principal} lacks write scope` });
    const actorId = await resolveServiceActorId(client);
    if (!event.headers) event.headers = {};
    event.headers['x-user-id'] = actorId;
    if (isCrmAllowed) {
      return await handleSponsorRoute(cleanPath, method, event, client);
    }
    if (isOffersReadAllowed) {
      const offersRes = await handleOffersRoutes(cleanPath, method, event, client);
      if (offersRes) return offersRes;
    }
    return await handleTaskRoutes(cleanPath, method, event, client);
  }

  return response(403, { error: `Service credential ${principal} permits invoice and dataops scopes only` });
}

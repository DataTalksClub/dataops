import { OwnerAvailabilityError } from './calendar/assertOwnerAvailable';
import { handleTuitionRoutes } from './routes/tuition';
import { handleAcademyPageviewsRoutes } from './routes/academyPageviews';
import { timingSafeEqual } from 'crypto';
import { portalRuntimeSecret } from './runtimeSecret';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { handleCardBannerRoutes } from './routes/cardBanners';
import { handleCardPublicEventRoutes } from './routes/cardPublicEvent';
import { handleCardLivestreamRoutes } from './routes/cardLivestream';
import { handleLivestreamRehearsalRoutes } from './routes/livestreamRehearsals';
import { handleCardRoutes, resolveCardRoutePath } from './routes/cards';
import { handleTemplateRoutes } from './routes/templates';
import { handleRecurringRoutes } from './routes/recurring';
import { handleAutomationRoutes } from './routes/automations';
import { handleUserRoutes } from './routes/users';
import { handleCompanyRoutes } from './routes/company';
import { handleOffersRoutes } from './routes/offers';
import { handleTextTemplateRoutes } from './routes/textTemplates';
import { handleKbGdocImportRoutes } from './routes/kbGdocImport';
import { handleSecretRoutes } from './routes/secrets';
import { SECRET_VIEWER_ENROLLMENT_CODES, handleSecretViewerEnrollmentCodes, handleSecretViewerRoutes } from './routes/secretViewer';
import { handleFileRoutes } from './routes/files';
import { handlePublicImageRoutes, isAnonymousPublicImageRequest } from './routes/publicImages';
import { handleArtifactRoutes } from './routes/artifacts';
import { handleDocsRoutes, isDocsDomainEnabled, isDocsRoute } from './docs';
import { handlePortal, serveCanonicalFrontend, servePortalContentAsset } from './docs/portal';
import { handleEmailDocumentIntake } from './routes/emailDocuments';
import { handleCronRoutes } from './routes/cron';
import { handleBookkeepingRoutes } from './routes/bookkeeping';
import { handleFinanceRoutes } from './routes/finance';
import { handleReconcileRoutes } from './routes/reconcile';
import { handleViesRoutes } from './routes/vies';
import { handleSponsorCrmRoutes } from './routes/sponsorCrm';
import { handleDealAttachmentRoutes } from './routes/dealAttachments';
import { handleCrmWorkspaceRoutes } from './routes/crmWorkspace';
import { handleSponsorSignalsRoute } from './routes/sponsorSignals';
import { handleSponsorLeadIntake, handleSponsorLeadRoutes } from './routes/sponsorLeads';
import { handleSponsorNewsletterRoutes } from './routes/sponsorNewsletters';
import { handleSponsorFinanceRoutes } from './routes/sponsorFinance';
import { handleSponsorCommunicationRoutes } from './routes/sponsorCommunications';
import { handleNewsletterIssueRoutes } from './routes/newsletterIssues';
import { handlePodcastEpisodeRoutes } from './routes/podcastEpisodes';
import { handlePodcastFirstContactRoutes } from './routes/podcastFirstContact';
import { handlePeopleRoutes } from './routes/people';
import { handlePlanRoutes } from './routes/plans';
import { handleMetricsRoutes } from './routes/metrics';
import { handlePromotionRoutes } from './routes/promotion';
import { handleSalesCampaignRoutes } from './salesCampaigns/routes';
import { handleBookRoutes } from './routes/books';
import { handleEventArchiveRoutes } from './routes/eventArchive';
import { handleCalendarRoutes } from './routes/calendar';
import { handleCalendarHoldRoutes } from './routes/calendarHolds';
import { handleEventRoutes } from './routes/events';
import { handleOperatingModelRoutes } from './routes/operatingModel';
import { handleAuthRoutes, extractToken } from './routes/auth';
import { handleTeamMemberRoutes } from './routes/teamMembers';
import { handleWorkspaceSettingsRoutes } from './routes/workspaceSettings';
import { handleMePreferencesRoutes, ME_PREFERENCES_PATH } from './routes/mePreferences';
import { handleResourceRoutes } from './routes/resources';
import { handleTaskRoutes } from './routes/tasks';
import { handleReadyTasksRoute } from './routes/tasksReady';
import { resolveInteractiveActor } from './identity/actor';
import { identityProjection } from './identity/projections';
import { headerValue } from './httpHeaders';
import { getUser, getUsersByNormalizedEmail, normalizeEmail } from './db/users';
import { userDisplayNames } from './identity/directory';
import { isMcpAudienceToken, verifySharedIssuerJwt } from './auth/sharedIssuer';
import { apiTokenActor, recordRequestActor, serviceActor } from './apiRequestTelemetry';
import { getTaskConsistent, TaskVersionConflictError, CardLifecycleConflictError, ShelvedCardTaskError } from './db/tasks';
import { EventLinkUnsupportedError } from './calendar/eventLinks';
import { TaskDependencyError } from './db/taskDependencies';
import { CardNotFoundError, getCardConsistent } from './db/cards';
import { withCrmReadSnapshot } from './db/sponsorCrm';
import { withBookkeepingReadSnapshot } from './db/bookkeepingTableRead';
import { handleInvoiceReader } from './auth/invoiceReader';
import { handleKnowledgePublisher } from './auth/knowledgePublisher';
import { isScopedTokenRequestAllowed } from './auth/tokenScopes';
import { getApiToken, projectApiToken } from './db/apiTokens';
import { handleSponsorDocRoutes, isAnonymousSponsorDocRequest, redirectLegacySponsorDocPath } from './routes/sponsorDocs';
import { handleClientErrorRoute, isClientErrorReport } from './routes/clientErrors';
import { handleViewTelemetryRoute, VIEW_TELEMETRY_PATH } from './routes/usageTelemetry';
import { handleEmailTemplateRoutes } from './routes/emailTemplates';
import { handleEmailQueueRoutes } from './routes/emailQueue';
import { handleApiTokenRoutes } from './routes/apiTokens';
import { handleSponsorContractRoutes, isAnonymousSponsorContractRequest } from './routes/sponsorContracts';
import { getDocument } from './db/documents';
import { handleCardDocumentRoutes } from './routes/cardDocuments';
import { handleCampaignCalendarRoutes } from './routes/campaignCalendar';
import { handleDocumentLibraryRoutes } from './routes/documentLibrary';
import { handleDocumentRoutes } from './routes/documents';
import { handleInboxRoutes } from './routes/inbox';
import { ADHOC_QUEUE_POST_PATH, handleAdhocQueueRoutes } from './routes/adhocQueue';
import { handleDocumentReviewRoutes, isAnonymousDocumentReviewRequest } from './documents/reviews';
import { handleNewsletterView, isAnonymousNewsletterViewRequest } from './newsletter/webView';
import { refuseAdminOnlyArea } from './identity/adminOnlyAreas';
import { jsonResponse } from './http';
import { markTiming } from './requestTiming';
import type { LambdaEvent, LambdaResponse } from './types';
import { recordRequestError } from './requestErrorLog';

let cachedPortalSecret: string | null | undefined;

// Routes that do NOT require authentication
const AUTH_EXEMPT_PATHS = new Set([
  '/',
  '/api/health',
]);

function isAuthExempt(method: string, path: string): boolean {
  if (isAnonymousDocumentReviewRequest(method, path)) return true;
  if (isAnonymousSponsorDocRequest(method, path)) return true;
  if (isClientErrorReport(method, path)) return true;
  if (isAnonymousSponsorContractRequest(method, path)) return true;
  if (isAnonymousNewsletterViewRequest(method, path)) return true;
  if (isAnonymousPublicImageRequest(method, path)) return true;
  if (AUTH_EXEMPT_PATHS.has(path)) return true;
  if (method === 'POST' && path === '/api/v1/intake/email-documents') return true;
  if (method === 'POST' && path === '/api/v1/intake/leads') return true;
  // Local-dev file content links carry their own short-lived HMAC proof,
  // minted only after an authorized download request. They serve exclusively
  // local-dev storage, which production cannot create, so the link is the
  // credential and bearer middleware has nothing to add.
  if (method === 'GET' && /^\/api\/files\/[^/]+\/content$/.test(path)) return true;
  if (method === 'GET' && /^\/api\/document-library\/[^/]+\/content$/.test(path)) return true;
  if (method === 'GET' && /^\/api\/sponsor-crm\/deals\/[^/]+\/attachments\/[^/]+\/content$/.test(path)) return true;
  return false;
}

function deleteHeader(headers: Record<string, string> | null | undefined, name: string): void {
  if (!headers) return;
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
  }
}

async function portalSecret(): Promise<string> {
  if (process.env.WORK_ENGINE_PORTAL_SECRET) return process.env.WORK_ENGINE_PORTAL_SECRET;
  if (cachedPortalSecret !== undefined) return cachedPortalSecret || '';

  const secretName = process.env.WORK_ENGINE_PORTAL_SECRET_NAME;
  if (!secretName) {
    cachedPortalSecret = null;
    return '';
  }

  const secret = await portalRuntimeSecret();
  cachedPortalSecret = secret || null;
  return secret;
}

function constantTimeEquals(actual: string, expected: string): boolean {
  if (!actual || !expected) return false;
  const actualBuffer = Buffer.from(actual);
  const expectedBuffer = Buffer.from(expected);
  return actualBuffer.length === expectedBuffer.length && timingSafeEqual(actualBuffer, expectedBuffer);
}

/**
 * Resolve a shared-issuer human JWT to this workspace's user id by its
 * verified email. Service tokens (no email) have no generic identity: they
 * only reach the scoped service families via the service-credential gate.
 */
async function sharedIssuerUserId(client: DynamoDBDocumentClient, token: string): Promise<string | null> {
  const claims = await verifySharedIssuerJwt(token);
  if (!claims || typeof claims.email !== 'string' || !claims.email) return null;
  if (claims.email_verified !== true && claims.email_verified !== 'true') return null;
  const users = await getUsersByNormalizedEmail(client, normalizeEmail(claims.email));
  if (users.length !== 1) return null;
  const user = users[0];
  if (!user || user.disabled) return null;
  recordRequestActor(isMcpAudienceToken(claims) ? 'mcp' : 'cli');
  return user.id;
}

/**
 * A brokered identity is trusted only when it does not name a disabled
 * account: routes that never resolve an actor (reads, `/api/tokens`) would
 * otherwise serve a disabled user. The `portal-admin` placeholder and other
 * non-user ids pass through unchanged; actor resolution still refuses them on
 * attributed writes.
 */
async function portalTrustedUserId(event: LambdaEvent, client: DynamoDBDocumentClient): Promise<string | null> {
  if (process.env.WORK_ENGINE_AUTH_MODE !== 'portal') return null;
  const portalAuth = headerValue(event.headers, 'x-portal-auth');
  if (portalAuth !== 'true') return null;
  const expectedSecret = await portalSecret();
  const providedSecret = headerValue(event.headers, 'x-portal-secret');
  if (!constantTimeEquals(providedSecret, expectedSecret)) return null;
  const userId = headerValue(event.headers, 'x-user-id') || 'portal-admin';
  const user = await getUser(client, userId);
  return user?.disabled ? null : userId;
}

function decodeBase64Body(event: LambdaEvent): void {
  if (!event.isBase64Encoded || typeof event.body !== 'string') return;
  event.body = Buffer.from(event.body, 'base64').toString('binary');
  event.isBase64Encoded = false;
}

/**
 * Every request lists each sponsor CRM type at most once (writes invalidate the
 * written type), whichever route family reads it.
 */
function route(event: LambdaEvent, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  return withCrmReadSnapshot(() => withBookkeepingReadSnapshot(() => routeRequest(event, client)));
}

async function routeRequest(event: LambdaEvent, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  const method = event.httpMethod || 'GET';
  let reqPath = event.path || '/';
  const portalMode = process.env.WORK_ENGINE_AUTH_MODE === 'portal';
  const skipAuth = process.env.NODE_ENV === 'test' && process.env.SKIP_AUTH === 'true';

  try {
    // Machine-to-machine intake has its own rotated secret and must not pass
    // through interactive session or portal authentication.
    if (method === 'POST' && reqPath === '/api/v1/intake/email-documents') {
      recordRequestActor(serviceActor('email-intake'));
      return await handleEmailDocumentIntake(event, client);
    }
    if (method === 'POST' && reqPath === '/api/v1/intake/leads') {
      recordRequestActor(serviceActor('lead-intake'));
      return await handleSponsorLeadIntake(event, client);
    }
    // Ad-hoc queue posts authenticate with a per-source token, never a session.
    if (method === 'POST' && reqPath === ADHOC_QUEUE_POST_PATH) {
      recordRequestActor(serviceActor('queue-intake'));
      return (await handleAdhocQueueRoutes(event, client))!;
    }

    decodeBase64Body(event);

    // The knowledge repository's publish workflow presents its own GitHub
    // OIDC token; it is a scoped service principal, never a portal session.
    if (isDocsDomainEnabled()) {
      const publisherResponse = await handleKnowledgePublisher(event, client);
      if (publisherResponse) return publisherResponse;
    }

    const legacyDocRedirect = await redirectLegacySponsorDocPath(event, client);
    if (legacyDocRedirect) return legacyDocRedirect;

    // ── Single-origin portal layer (docs domain, flag-gated) ─────
    // When the docs domain is enabled, the portal serves the frontend, the docs
    // content API, and `/content/*`, and enforces the opaque browser session. A verified portal
    // session also authorizes the work `/api/*` routes (portalAuthorized).
    let portalAuthorized = false;
    let browserUserId: string | undefined;
    if (isDocsDomainEnabled()) {
      const portal = await handlePortal(event, client);
      if (portal.response) return portal.response;
      portalAuthorized = portal.authorized;
      browserUserId = portal.userId;
    }

    // ── Auth routes (exempt from middleware) ─────────────────────
    const portalUserId = await portalTrustedUserId(event, client);
    if (portalUserId && !browserUserId) recordRequestActor('portal-proxy');
    // x-user-id is an internal identity propagation header, never a client
    // credential. Preserve it only in the explicit test auth bypass; all real
    // requests must replace it with an identity established below.
    if (!skipAuth) {
      deleteHeader(event.headers, 'x-user-id');
      deleteHeader(event.headers, 'x-api-token-id');
    }
    const serviceResponse = await handleInvoiceReader(event, client);
    if (serviceResponse) return serviceResponse;
    const verifiedInteractiveUserId = browserUserId || portalUserId;
    if (verifiedInteractiveUserId) {
      if (!event.headers) event.headers = {};
      event.headers['x-user-id'] = verifiedInteractiveUserId;
    }
    // The secret viewer accepts only the browser session cookie, so it runs
    // before the bearer middleware could establish any other identity.
    const secretViewerResponse = await handleSecretViewerRoutes(reqPath, method, event, client, browserUserId);
    if (secretViewerResponse) return secretViewerResponse;
    // Portal mode serves no /api/auth routes at all: non-browser clients
    // obtain credentials from the shared issuer, not from this portal.
    if (portalMode && reqPath.startsWith('/api/auth')) {
      return jsonResponse(404, { error: 'Not found' });
    }
    const testTemplateActorId = skipAuth ? process.env.E2E_TEMPLATE_ACTOR_ID || '' : '';
    if (skipAuth && !headerValue(event.headers, 'x-user-id') && testTemplateActorId) {
      if (!event.headers) event.headers = {};
      event.headers['x-user-id'] = testTemplateActorId;
    }
    if (skipAuth && reqPath === '/api/me' && (headerValue(event.headers, 'x-user-id') || testTemplateActorId)) {
      const user = await getUser(client, headerValue(event.headers, 'x-user-id') || testTemplateActorId);
      return user && !user.disabled
        ? jsonResponse(200, { user: identityProjection(user) })
        : jsonResponse(401, { error: 'Unauthorized' });
    }
    if (portalMode && reqPath === '/api/me') {
      if (verifiedInteractiveUserId) {
        const user = await getUser(client, verifiedInteractiveUserId);
        return user && !user.disabled
          ? jsonResponse(200, { user: identityProjection(user) })
          : jsonResponse(401, { error: 'Unauthorized' });
      }
      // Non-browser clients identify with an API token or a shared-issuer
      // JWT: `whoami` for CLI/MCP clients runs through here.
      const bearer = extractToken(event);
      const apiToken = bearer ? await getApiToken(client, bearer) : null;
      const bearerUserId = apiToken?.userId
        || (bearer && !apiToken ? await sharedIssuerUserId(client, bearer) : null) || '';
      if (apiToken) recordRequestActor(apiTokenActor(apiToken.label));
      if (bearerUserId) {
        const user = await getUser(client, bearerUserId);
        return user && !user.disabled
          ? jsonResponse(200, {
            user: identityProjection(user),
            ...(apiToken ? { apiToken: projectApiToken(apiToken) } : {}),
          })
          : jsonResponse(401, { error: 'Unauthorized' });
      }
      return jsonResponse(401, { error: 'Unauthorized' });
    }
    if (reqPath.startsWith('/api/auth') || reqPath === '/api/me') {
      const result = await handleAuthRoutes(event);
      if (result) return result;
    }

    // API-only/local configurations still expose the same canonical frontend;
    // full portal mode serves it earlier after browser authentication.
    if (!portalMode && method === 'GET' && !isDocsRoute(reqPath) && !/^\/(?:api|work|docs|knowledge|content|auth|login|logout)(?:\/|$)/.test(reqPath)) {
      const frontend = serveCanonicalFrontend(event);
      if (frontend) return frontend;
    }

    // ── Auth middleware ───────────────────────────────────────────
    // All /api/* routes (except exempt ones) require a verified identity: the
    // portal browser cookie above, or a bearer API token or shared-issuer JWT
    // here. Browser session tokens are never accepted as bearers.
    // In test mode (NODE_ENV=test), auth can be bypassed with SKIP_AUTH=true.
    // A portal pass without an identity (local development with browser auth
    // unconfigured) must not skip bearer validation: without it no x-user-id
    // is ever established and every interactive route fails closed.
    if (
      !skipAuth &&
      !verifiedInteractiveUserId &&
      (reqPath.startsWith('/api/') ||
        isDocsRoute(reqPath) ||
        reqPath.startsWith('/content/') ||
        reqPath.startsWith('/knowledge-files/'))
    ) {
      const token = extractToken(event);
      const exempt = isAuthExempt(method, reqPath);
      if (!token) {
        if (!exempt) {
          return jsonResponse(401, { error: 'Unauthorized' });
        }
      } else {
        const apiToken = await getApiToken(client, token);
        // Humans on the CLI present a shared-issuer JWT; its verified email
        // resolves to an enabled user, so every downstream role check is
        // unchanged.
        const jwtUserId = apiToken ? null : await sharedIssuerUserId(client, token);
        if (!apiToken && !jwtUserId) {
          if (!exempt) {
            return jsonResponse(401, { error: 'Unauthorized' });
          }
        } else if (apiToken) {
          const user = await getUser(client, apiToken.userId);
          if (!user || user.disabled) return jsonResponse(401, { error: 'Unauthorized' });
          recordRequestActor(apiTokenActor(apiToken.label));
          if (!isScopedTokenRequestAllowed(apiToken.scopes, method, reqPath)) {
            return jsonResponse(403, { error: 'Token does not have scope for this operation', code: 'insufficient_scope' });
          }
          if (!event.headers) event.headers = {};
          event.headers['x-user-id'] = apiToken.userId;
          event.headers['x-api-token-id'] = apiToken.id;
        } else {
          // Attach userId to event headers for downstream use
          if (!event.headers) event.headers = {};
          event.headers['x-user-id'] = jwtUserId!;
        }
      }
    }

    // Admin-only areas: one answer for the browser, the CLI, MCP and API
    // tokens, given before any handler runs.
    const adminOnlyRefusal = await refuseAdminOnlyArea(client, event, method, reqPath);
    markTiming('auth');
    if (adminOnlyRefusal) return adminOnlyRefusal;

    // GET /api/health — health check
    if (method === 'GET' && reqPath === '/api/health') {
      return jsonResponse(200, { status: 'ok' });
    }

    if (reqPath === '/api/tokens' || reqPath.startsWith('/api/tokens/')) {
      const result = await handleApiTokenRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // ── Safe team directory ───────────────────────────────────────
    // The work projection of the workspace. `/api/users` stays the
    // account-management surface and is not used by routine work views.
    if (reqPath.startsWith('/api/team-members')) {
      const result = await handleTeamMemberRoutes(reqPath, method, event);
      if (result) return result;
    }
    if (reqPath === ME_PREFERENCES_PATH) {
      const result = await handleMePreferencesRoutes(reqPath, method, event);
      if (result) return result;
    }
    if (reqPath.startsWith('/api/workspace-settings')) {
      const result = await handleWorkspaceSettingsRoutes(reqPath, method, event);
      if (result) return result;
    }

    // ── Task routes ────────────────────────────────────────────────
    if (reqPath.startsWith('/api/bookkeeping')) {
      return await handleBookkeepingRoutes(reqPath, method, event, client, skipAuth || !!portalUserId || portalAuthorized || !!headerValue(event.headers, 'x-user-id'));
    }

    if (reqPath.startsWith('/api/finance/')) {
      if (!(skipAuth || portalUserId || portalAuthorized || headerValue(event.headers, 'x-user-id'))) return jsonResponse(401, { error: 'Unauthorized' });
      const finance = await handleFinanceRoutes(reqPath, method, event, client);
      if (finance) return finance;
    }

    if (reqPath === '/api/vies/check' || reqPath === '/api/vies/preflight') {
      const vies = await handleViesRoutes(reqPath, method, event, client);
      if (vies) return vies;
    }
    if (reqPath.startsWith('/api/reconcile')) {
      return await handleReconcileRoutes(reqPath, method, event, client);
    }
    if (reqPath === '/api/tuition' || reqPath.startsWith('/api/tuition/')) return await handleTuitionRoutes(reqPath, method, event, client);
    if (reqPath === '/api/academy-pageviews') {
      const pageviews = await handleAcademyPageviewsRoutes(reqPath, method, event);
      if (pageviews) return pageviews;
    }
    if (reqPath === '/api/contracts' || reqPath.startsWith('/api/contracts/')) {
      return await handleSponsorContractRoutes(reqPath, method, event, client, { skipAuth, browserUserId: browserUserId || (skipAuth ? testTemplateActorId : undefined) });
    }
    if (reqPath.startsWith('/api/sponsor-crm')) {
      return await handleSponsorRoute(reqPath, method, event, client);
    }
    if (isAnonymousNewsletterViewRequest(method, reqPath)) return await handleNewsletterView(reqPath, client);
    if (reqPath.startsWith('/api/newsletter-issues')) return await handleNewsletterIssueRoutes(reqPath,method,event,client);
    if (reqPath === '/api/podcast-episodes' || reqPath.startsWith('/api/podcast-episodes/')) return await handlePodcastEpisodeRoutes(reqPath, method, event, client);
    if (reqPath.startsWith('/api/podcast-first-contact')) return await handlePodcastFirstContactRoutes(reqPath, method, event, client);
    if (reqPath === '/api/people' || reqPath.startsWith('/api/people/')) return await handlePeopleRoutes(reqPath, method, event, client);
    if (reqPath === '/api/plans' || reqPath.startsWith('/api/plans/')) return await handlePlanRoutes(reqPath, method, event, client);
    if (reqPath === '/api/metrics' || reqPath.startsWith('/api/metrics/')) return await handleMetricsRoutes(reqPath, method, event, client);
    if (reqPath === '/api/promotion' || reqPath.startsWith('/api/promotion/')) return (await handlePromotionRoutes(reqPath, method, event, client))!;
    if (reqPath === '/api/sales-campaigns' || reqPath.startsWith('/api/sales-campaigns/')) {
      const sales = await handleSalesCampaignRoutes(reqPath, method, event, client);
      if (sales) return sales;
    }
    if (reqPath === '/api/books' || reqPath.startsWith('/api/books/')) return await handleBookRoutes(reqPath, method, event, client);
    if (reqPath === '/api/event-records' || reqPath.startsWith('/api/event-records/')) return await handleEventArchiveRoutes(reqPath, method, event, client);
    if (reqPath.startsWith('/api/events')) {
      const events = await handleEventRoutes(reqPath, method, event, client);
      if (events) return events;
    }
    if (reqPath.startsWith('/api/calendar-holds')) {
      const holds = await handleCalendarHoldRoutes(reqPath, method, event, client);
      if (holds) return holds;
    }
    if (reqPath.startsWith('/api/calendar-items')) return await handleCalendarRoutes(reqPath,method,event,client);

    if (reqPath.startsWith('/api/resources')) {
      const result = await handleResourceRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // ── Task routes ────────────────────────────────────────────────
    // `/api/tasks/ready` is a collection of its own, not a Task id.
    if (method === 'GET' && reqPath === '/api/tasks/ready') {
      return await handleReadyTasksRoute(event, client);
    }
    if (reqPath.startsWith('/api/tasks')) {
      const result = await handleTaskRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // ── Artifact and file routes ──────────────────────

    if (reqPath === '/api/operating-model') {
      const result = await handleOperatingModelRoutes(event, client);
      if (result) return result;
    }

    if (reqPath.startsWith('/api/artifacts')) {
      const result = await handleArtifactRoutes(event);
      if (result) return result;
    }

    if (reqPath.startsWith('/api/livestream-rehearsals')) {
      const result = await handleLivestreamRehearsalRoutes(event, client);
      if (result) return result;
    }

    if (reqPath.startsWith('/api/files')) {
      const result = await handleFileRoutes(event);
      if (result) return result;
    }

    if (reqPath.startsWith('/api/public-images')) {
      const result = await handlePublicImageRoutes(event, client);
      if (result) return result;
    }

    if (reqPath.startsWith('/api/card-documents')) {
      const result = await handleCardDocumentRoutes(event, client);
      if (result) return result;
    }

    if (reqPath.startsWith('/api/campaign-calendar')) {
      const result = await handleCampaignCalendarRoutes(event, client);
      if (result) return result;
    }

    if (reqPath === '/api/document-library' || reqPath.startsWith('/api/document-library/')) {
      const library = await handleDocumentLibraryRoutes(event, client);
      if (library) return library;
    }

    if (reqPath.startsWith('/api/documents')) {
      const review = await handleDocumentReviewRoutes(event, client, id => getDocument(client, id));
      if (review) return review;
      const document = await handleDocumentRoutes(event, client);
      if (document) return document;
    }

    if (reqPath === '/api/queue' || reqPath.startsWith('/api/queue/')) {
      const queue = await handleAdhocQueueRoutes(event, client);
      if (queue) return queue;
    }

    if (reqPath.startsWith('/api/inbox')) {
      const inbox = await handleInboxRoutes(event, client);
      if (inbox) return inbox;
    }

    // ── Sponsor content document routes ────────────────────────────

    if (reqPath.startsWith('/api/email-templates')) {
      const result = await handleEmailTemplateRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // Email outbox: approved, paced outbound mail (`/api/email-queue`).
    if (reqPath === '/api/email-queue' || reqPath.startsWith('/api/email-queue/')) {
      const outbox = await handleEmailQueueRoutes(reqPath, method, event, client);
      if (outbox) return outbox;
    }

    if (isClientErrorReport(method, reqPath)) return handleClientErrorRoute(event);
    if (reqPath === VIEW_TELEMETRY_PATH) return handleViewTelemetryRoute(event);

    if (reqPath.startsWith('/api/sponsor-docs')) {
      const result = await handleSponsorDocRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // ── Card routes ──────────────────────────────────────────────

    if (reqPath.startsWith('/api/cards')) {
      // Every /api/cards/:id route accepts a unique short id prefix, resolved once here.
      const cardPath = await resolveCardRoutePath(client, reqPath);
      if ('response' in cardPath) return cardPath.response;
      const cardEvent = cardPath.path === reqPath ? event : { ...event, path: cardPath.path };
      const bannerResult = await handleCardBannerRoutes(cardEvent, client);
      if (bannerResult) return bannerResult;
      const publicEventResult = await handleCardPublicEventRoutes(cardEvent, client);
      if (publicEventResult) return publicEventResult;
      const livestreamResult = await handleCardLivestreamRoutes(cardEvent, client);
      if (livestreamResult) return livestreamResult;
      const result = await handleCardRoutes(cardPath.path, method, cardEvent.body || null, cardEvent, client);
      if (result) return result;
    }

    // ── Template routes ────────────────────────────────────────────

    if (reqPath.startsWith('/api/templates')) {
      const result = await handleTemplateRoutes(reqPath, method, event.body || null, event, client);
      if (result) return result;
    }

    // ── Recurring routes ───────────────────────────────────────────

    if (reqPath.startsWith('/api/recurring')) {
      const result = await handleRecurringRoutes(reqPath, method, event.body || null, event);
      if (result) return result;
    }

    if (reqPath.startsWith('/api/automations')) {
      const result = await handleAutomationRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // ── User routes ──────────────────────────────────────────────

   if (reqPath.startsWith('/api/users')) {
      const result = await handleUserRoutes(reqPath, method, event.body || null, event);
      if (result) return result;
   }

    // ── Team secrets store (admin-only) ─────────────────────────

    if (reqPath === SECRET_VIEWER_ENROLLMENT_CODES) {
      return handleSecretViewerEnrollmentCodes(method, event, client, browserUserId);
    }

    if (reqPath.startsWith('/api/secrets')) {
      const result = await handleSecretRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // ── Company/vendor details (admin-only) ─────────────────────

    if (reqPath === '/api/company' || reqPath.startsWith('/api/company/')) {
      const result = await handleCompanyRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    if (reqPath === '/api/offers' || reqPath.startsWith('/api/offers/')) {
      const result = await handleOffersRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    if (reqPath === '/api/text-templates' || reqPath.startsWith('/api/text-templates/')) {
      const result = await handleTextTemplateRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    if (reqPath === '/api/kb/import-gdoc') {
      const result = await handleKbGdocImportRoutes(reqPath, method, event, client);
      if (result) return result;
    }

    // ── Cron routes ───────────────────────────────────────────────

    if (reqPath.startsWith('/api/cron')) {
      const result = await handleCronRoutes(reqPath, method, event);
      if (result) return result;
    }

    // ── Docs domain (flag-gated) ─────────────────────────────────
    if (isDocsDomainEnabled()) {
      if (reqPath.startsWith('/content/') || reqPath.startsWith('/knowledge-files/')) {
        const resolved = await resolveInteractiveActor(client, event, 'work-read');
        if (!resolved.ok) return resolved.response;
        const asset = await servePortalContentAsset(method, reqPath);
        if (asset) return asset;
      }
      if (isDocsRoute(reqPath)) {
        const resolved=await resolveInteractiveActor(client,event,method==='GET'?'work-read':'work-write');
        if(!resolved.ok)return resolved.response;
        const result=await handleDocsRoutes(event,resolved.actor.id || (resolved.actor.testBypass?'local-test-operator':''),undefined,(ids)=>userDisplayNames(client,ids),client);
        if(result)return result;
      }
    }

    // Anything else — 404
    return jsonResponse(404, { error: 'Not found' });
  } catch (err: unknown) {
    if (err instanceof OwnerAvailabilityError) return jsonResponse(err.statusCode, { error: err.message, code: 'owner_calendar_unavailable_or_conflict' });
    if (err instanceof TaskVersionConflictError) {
      const currentTask = await getTaskConsistent(client, err.taskId);
      if (!currentTask) {
        return jsonResponse(404, { error: 'Task not found', code: 'task_not_found' });
      }
      return jsonResponse(409, {
        error: 'Task changed; review the current task and retry',
        code: 'task_version_conflict',
        expectedVersion: err.expectedVersion,
        currentVersion: currentTask.version,
        currentTask,
      });
    }
    if (err instanceof TaskDependencyError) {
      return jsonResponse(err.statusCode, {
        error: err.message,
        code: err.code,
        ...(err.tasks.length > 0 ? { tasks: err.tasks } : {}),
      });
    }
    if (err instanceof CardNotFoundError) {
      return jsonResponse(404, { error: 'Card not found', code: 'card_not_found' });
    }
    if (err instanceof EventLinkUnsupportedError) {
      return jsonResponse(err.statusCode, { error: err.message, code: err.code });
    }
    if (err instanceof ShelvedCardTaskError) {
      return jsonResponse(409, {
        error: err.message,
        code: 'card_shelved',
        cardId: err.cardId,
        cardStatus: err.status,
      });
    }
    if (err instanceof CardLifecycleConflictError) {
      const [currentTask, ...currentCards] = await Promise.all([
        getTaskConsistent(client, err.taskId),
        ...err.cardIds.map((cardId) => getCardConsistent(client, cardId)),
      ]);
      if (!currentTask && !err.taskMayBeMissing) {
        return jsonResponse(404, { error: 'Task not found', code: 'task_not_found' });
      }
      const cards = currentCards.filter((card): card is NonNullable<typeof card> => card !== null);
      if (cards.length !== err.cardIds.length) {
        return jsonResponse(404, { error: 'Card not found', code: 'card_not_found' });
      }
      return jsonResponse(409, {
        error: 'Card or its Tasks changed; review current work and retry',
        code: 'card_lifecycle_conflict',
        currentTask: currentTask || undefined,
        currentCard: cards.length === 1 ? cards[0] : undefined,
        currentCards: cards.length > 1 ? cards : undefined,
      });
    }
    recordRequestError(err);
    return jsonResponse(500, { error: 'Internal server error' });
  }
}

async function handleSponsorRoute(
  reqPath: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  if (reqPath === '/api/sponsor-crm/signals') {
    if (method !== 'GET') return jsonResponse(405, { error: 'Method not allowed' });
    return await handleSponsorSignalsRoute(event, client);
  }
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

  if (
    segments.length === 2
    && (segments[1] === 'config' || segments[1] === 'evaluate')
  ) return true;
  return (
    (segments.length === 3 && segments[2] === 'presentations')
    || (segments.length === 5
      && segments[2] === 'presentations'
      && segments[4] === 'reject')
  );
}

export { route };

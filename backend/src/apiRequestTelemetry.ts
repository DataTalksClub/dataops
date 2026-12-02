import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { writeEmbeddedMetric } from './embeddedMetrics';
import usageCatalog from './usageCatalog.json';

export const API_TELEMETRY_NAMESPACE = 'DataOps/PortalAPI';

/**
 * Usage telemetry answers "which features does anyone still use, and who".
 *
 * Every API request writes one EMF record. Its only metric dimension is
 * `StatusClass` (a handful of metrics in total); `Feature` and `Actor` ride
 * along as plain log properties, which cost nothing and are queried with
 * CloudWatch Logs Insights (`scripts/usage-report.mjs`). Both are bounded:
 * `Feature` comes from the closed table in `usageCatalog.json`, `Actor` from
 * the credential channel that authenticated the request, never a user id or
 * email. See docs/usage-telemetry.md.
 */
export const API_REQUEST_EVENT = 'api_request';
export const VIEW_OPENED_EVENT = 'view_opened';

export type ApiRequestMethod =
  | 'DELETE'
  | 'GET'
  | 'HEAD'
  | 'OPTIONS'
  | 'OTHER'
  | 'PATCH'
  | 'POST'
  | 'PUT';

export type ApiStatusClass = '2xx' | '3xx' | '4xx' | '5xx';
export type ApiErrorClass = 'route_handled' | 'unhandled_exception';
export type ApiRequestMetricEmitter = (input: ApiRequestMetricInput) => void;

export interface ApiRequestMetricInput {
  feature: string;
  actor: string;
  method: ApiRequestMethod;
  statusCode: number;
  durationMs: number;
  requestId: string;
  coldStart: boolean;
  timestamp?: number;
  errorClass?: ApiErrorClass;
}

const REQUEST_METHODS = new Set([
  'DELETE',
  'GET',
  'HEAD',
  'OPTIONS',
  'PATCH',
  'POST',
  'PUT',
]);

const API_FEATURES = new Set<string>(usageCatalog.apiFeatures);
const API_SUBFEATURES = new Map<string, Set<string>>(
  Object.entries(usageCatalog.apiSubfeatures).map(([feature, subs]) => [feature, new Set(subs)])
);
const V1_FEATURES = new Map<string, string>(Object.entries(usageCatalog.v1Features));
const PAGE_FEATURES = new Map<string, string>(Object.entries(usageCatalog.pageFeatures));

/** Fallback for an `/api/*` path outside the table. */
export const OTHER_API_FEATURE = 'other';
/** Fallback for any other path: the frontend shell and its assets. */
export const FRONTEND_FEATURE = 'frontend';

/** Every value `classifyApiFeature` can return. */
export const API_FEATURE_VALUES: ReadonlySet<string> = new Set<string>([
  ...API_FEATURES,
  ...[...API_SUBFEATURES].flatMap(([feature, subs]) => [...subs].map((sub) => `${feature}/${sub}`)),
  ...V1_FEATURES.values(),
  ...PAGE_FEATURES.values(),
  OTHER_API_FEATURE,
  FRONTEND_FEATURE,
]);

/**
 * The feature a request path belongs to: the first segment after `/api/`
 * (plus a named second segment for the large sponsor CRM, bookkeeping and
 * finance areas), looked up in the closed catalog so ids never become values.
 */
export function classifyApiFeature(path: unknown): string {
  const normalized = typeof path === 'string' && path.length > 0 ? path.split('?')[0] : '/';
  const segments = normalized.split('/').slice(1);
  if (segments[0] !== 'api') return PAGE_FEATURES.get(segments[0] ?? '') ?? FRONTEND_FEATURE;

  const [first = '', second = '', third = ''] = segments.slice(1);
  if (first === 'v1') return V1_FEATURES.get(`${second}/${third}`) ?? OTHER_API_FEATURE;
  if (!API_FEATURES.has(first)) return OTHER_API_FEATURE;
  return API_SUBFEATURES.get(first)?.has(second) ? `${first}/${second}` : first;
}

// ── Actor ──────────────────────────────────────────────────────────────
// Who made the call, by credential channel only. Values:
//   browser        portal session cookie (the web app)
//   portal-proxy   trusted x-portal-secret identity header
//   cli            shared-issuer human JWT minted for this API (dataops CLI)
//   mcp            shared-issuer human JWT minted for the MCP server
//   token:<label>  admin-issued opaque API token, by its slugged label
//   service:<id>   deployment service principal (issuer client id, GitHub
//                  knowledge publisher, machine intake secrets)
//   anonymous      nothing authenticated

export const ANONYMOUS_ACTOR = 'anonymous';
const FIXED_ACTORS = new Set(['browser', 'portal-proxy', 'cli', 'mcp', ANONYMOUS_ACTOR]);
const NAMED_ACTOR = /^(?:token|service):[a-z0-9][a-z0-9-]{0,39}$/;

export function isApiActor(value: unknown): value is string {
  return typeof value === 'string' && (FIXED_ACTORS.has(value) || NAMED_ACTOR.test(value));
}

function actorSlug(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 40).replace(/-+$/, '');
}

/** An API token's actor: its admin-given label, slugged (`Mira hub` → `token:mira-hub`). */
export function apiTokenActor(label: unknown): string {
  return `token:${actorSlug(typeof label === 'string' ? label : '') || 'unlabelled'}`;
}

export function serviceActor(id: unknown): string {
  return `service:${actorSlug(typeof id === 'string' ? id : '') || 'unknown'}`;
}

interface RequestActorScope { actor: string }

const actorStorage = new AsyncLocalStorage<RequestActorScope>();

/** Open the per-request scope `recordRequestActor` writes into. */
export function runWithRequestActorScope<T>(operation: () => Promise<T>): { scope: RequestActorScope; result: Promise<T> } {
  const scope: RequestActorScope = { actor: ANONYMOUS_ACTOR };
  return { scope, result: actorStorage.run(scope, operation) };
}

/**
 * Called by the auth layer once a credential is verified. Outside an HTTP
 * request (tests that call the router directly, scripts) it does nothing.
 */
export function recordRequestActor(actor: string): void {
  const scope = actorStorage.getStore();
  if (scope && isApiActor(actor)) scope.actor = actor;
}

export function currentRequestActor(): string {
  return actorStorage.getStore()?.actor ?? ANONYMOUS_ACTOR;
}

export function apiRequestMethod(method: unknown): ApiRequestMethod {
  const normalized = String(method ?? 'GET').trim().toUpperCase();
  return REQUEST_METHODS.has(normalized) ? normalized as ApiRequestMethod : 'OTHER';
}

export function apiStatusClass(statusCode: number): ApiStatusClass {
  if (statusCode >= 300 && statusCode < 400) return '3xx';
  if (statusCode >= 400 && statusCode < 500) return '4xx';
  if (statusCode >= 500 && statusCode < 600) return '5xx';
  return '2xx';
}

function safeHeaderId(candidate: string): string | null {
  return candidate.length > 0
    && candidate.length <= 128
    && /^[A-Za-z0-9._-]+$/.test(candidate)
    ? candidate
    : null;
}

/**
 * CloudWatch accepts each serialized object as one EMF record. Only fixed
 * dimensions and platform-provided correlation metadata are exposed here.
 */
export function emitApiRequestMetrics(input: ApiRequestMetricInput): void {
  try {
    const timestamp = input.timestamp ?? Date.now();
    const durationMs = Math.max(0, Number.isFinite(input.durationMs) ? input.durationMs : 0);
    const statusClass = apiStatusClass(input.statusCode);
    const failureValue = statusClass === '5xx' ? 1 : 0;
    const requestId = safeHeaderId(input.requestId);
    if (
      !Number.isSafeInteger(timestamp)
      || requestId === null
      || !API_FEATURE_VALUES.has(input.feature)
    ) return;

    const record: Record<string, unknown> = {
      _aws: {
        Timestamp: timestamp,
        CloudWatchMetrics: [{
          Namespace: API_TELEMETRY_NAMESPACE,
          Dimensions: [['StatusClass']],
          Metrics: [
            { Name: 'RequestCount', Unit: 'Count' },
            { Name: 'RequestDurationMs', Unit: 'Milliseconds' },
            { Name: 'HandledApiFailures', Unit: 'Count' },
          ],
        }],
      },
      Event: API_REQUEST_EVENT,
      Feature: input.feature,
      Actor: isApiActor(input.actor) ? input.actor : ANONYMOUS_ACTOR,
      Method: input.method,
      StatusClass: statusClass,
      RequestCount: 1,
      RequestDurationMs: durationMs,
      HandledApiFailures: failureValue,
      RequestId: requestId,
      ColdStart: Boolean(input.coldStart),
    };

    if (failureValue === 1) record.ErrorClass = input.errorClass ?? 'route_handled';
    writeEmbeddedMetric(record);
  } catch {
    // Observability must never replace the HTTP business response.
  }
}

// A view is a frontend workspace route: the frontend sends its route pattern
// and view id straight from WORKSPACE_ROUTE_DEFINITIONS, so renamed or new
// routes flow through without a backend list to keep in step. The values are
// only log properties (never metric dimensions), the route is authenticated
// and rate-limited, and both are held to a strict shape: a route pattern is
// lowercase literal segments and `:param` placeholders, never a concrete id.
const VIEW_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const ROUTE_SEGMENT = /^(?:[a-z0-9][a-z0-9-]{0,39}|:[A-Za-z][A-Za-z0-9]{0,39})$/;
const MAX_ROUTE_SEGMENTS = 6;

export function isViewName(value: unknown): value is string {
  return typeof value === 'string' && VIEW_NAME.test(value);
}

export function isViewRoute(value: unknown): value is string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.length > 120) return false;
  if (value === '/') return true;
  const segments = value.slice(1).split('/');
  return segments.length <= MAX_ROUTE_SEGMENTS && segments.every((segment) => ROUTE_SEGMENT.test(segment));
}

/**
 * One frontend route render. `ViewOpened` has no dimensions (one metric for
 * 15-month totals); `View`, `Route` and `Actor` are Logs Insights properties.
 */
export function emitViewOpened(input: { view: unknown; route: unknown; actor: string; timestamp?: number }): boolean {
  if (!isViewName(input.view) || !isViewRoute(input.route)) return false;
  try {
    writeEmbeddedMetric({
      _aws: {
        Timestamp: input.timestamp ?? Date.now(),
        CloudWatchMetrics: [{
          Namespace: API_TELEMETRY_NAMESPACE,
          Dimensions: [[]],
          Metrics: [{ Name: 'ViewOpened', Unit: 'Count' }],
        }],
      },
      Event: VIEW_OPENED_EVENT,
      View: input.view,
      Route: input.route,
      Actor: isApiActor(input.actor) ? input.actor : ANONYMOUS_ACTOR,
      ViewOpened: 1,
    });
  } catch {
    // Observability must never replace the HTTP business response.
  }
  return true;
}

export function safeApiRequestId(context: unknown): string {
  const candidate = (context as { awsRequestId?: unknown } | null | undefined)?.awsRequestId;
  if (typeof candidate !== 'string') return randomUUID();
  return safeHeaderId(candidate.trim()) ?? randomUUID();
}

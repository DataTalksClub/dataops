import { currentRequestActor, emitViewOpened } from '../apiRequestTelemetry';
import { headerValue } from '../httpHeaders';
import { noStoreJson } from '../http';
import type { LambdaEvent, LambdaResponse } from '../types';

/**
 * POST /api/telemetry/view: the web app reports one workspace route render
 * (`{view, route}` from its route registry) with `navigator.sendBeacon`. The
 * report becomes one `view_opened` EMF log line; nothing is stored. Signed-in
 * callers only, a per-identity budget per Lambda instance, and
 * `emitViewOpened` refuses anything that is not a route pattern.
 */
export const VIEW_TELEMETRY_PATH = '/api/telemetry/view';

const BUDGET_PER_WINDOW = 120;
const WINDOW_MS = 60_000;
const budgets = new Map<string, { windowStart: number; count: number }>();

function withinBudget(key: string, now: number): boolean {
  const entry = budgets.get(key);
  if (!entry || now - entry.windowStart >= WINDOW_MS) {
    if (budgets.size > 1000) budgets.clear();
    budgets.set(key, { windowStart: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= BUDGET_PER_WINDOW;
}

export function resetViewTelemetryBudgetsForTest(): void {
  budgets.clear();
}

export function handleViewTelemetryRoute(event: LambdaEvent, now = Date.now()): LambdaResponse {
  if ((event.httpMethod || '').toUpperCase() !== 'POST') return noStoreJson(405, { error: 'Method not allowed' });
  const userId = headerValue(event.headers, 'x-user-id');
  if (!userId) return noStoreJson(401, { error: 'Unauthorized' });
  let body: Record<string, unknown>;
  try {
    const parsed = JSON.parse(event.body || '{}') as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
    body = parsed as Record<string, unknown>;
  } catch {
    return noStoreJson(400, { error: 'Invalid JSON body' });
  }
  if (!withinBudget(userId, now)) return noStoreJson(429, { error: 'Too many view reports' });
  if (!emitViewOpened({ view: body.view, route: body.route, actor: currentRequestActor(), timestamp: now })) {
    return noStoreJson(400, { error: 'view must be a view id and route a workspace route pattern' });
  }
  // 200, not 204: Chromium reports a POST answered with 204 as net::ERR_ABORTED.
  return noStoreJson(200, {});
}

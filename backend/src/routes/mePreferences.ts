/**
 * `/api/me/preferences`: the signed-in person's own UI preferences, kept on
 * their user record so a default follows them across browsers.
 *
 * GET returns every known preference, a stored value or its default.
 * PATCH takes `{ key: value }` for keys in {@link PREFERENCES} only (400 on
 * an unknown key or a value of the wrong type) and returns the full set.
 */

import { getClient } from '../db/client';
import { updateUserPreferences } from '../db/users';
import { resolveInteractiveActor } from '../identity/actor';
import { json, parseJsonObjectEvent as parseBody } from '../http';
import type { LambdaEvent, LambdaResponse, User } from '../types';

export const ME_PREFERENCES_PATH = '/api/me/preferences';

/** The allowlist: each preference's type and default. */
export const PREFERENCES: Record<string, { type: 'boolean'; default: boolean }> = {
  'contentQueue.showCollapsed': { type: 'boolean', default: true },
};

export function preferencesOf(user: User | null): Record<string, unknown> {
  const stored = user?.preferences || {};
  return Object.fromEntries(
    Object.entries(PREFERENCES).map(([key, spec]) => [key, typeof stored[key] === spec.type ? stored[key] : spec.default]),
  );
}

export async function handleMePreferencesRoutes(path: string, method: string, event: LambdaEvent): Promise<LambdaResponse | null> {
  if (path !== ME_PREFERENCES_PATH) return null;
  if (method !== 'GET' && method !== 'PATCH') return json(405, { error: 'Method not allowed' });
  const client = await getClient();
  const resolution = await resolveInteractiveActor(client, event, 'team-read');
  if (!resolution.ok) return resolution.response;
  const { user } = resolution.actor;
  if (!user) return json(403, { error: 'Preferences belong to a signed-in person' });
  if (method === 'GET') return json(200, { preferences: preferencesOf(user) });

  const body = parseBody(event);
  if (!body || !Object.keys(body).length) return json(400, { error: 'Name a preference to change' });
  for (const [key, value] of Object.entries(body)) {
    const spec = PREFERENCES[key];
    if (!spec) return json(400, { error: `${key} is not a known preference` });
    if (typeof value !== spec.type) return json(400, { error: `${key} must be a ${spec.type}` });
  }
  const saved = await updateUserPreferences(client, user.id, { ...(user.preferences || {}), ...body });
  if (!saved) return json(404, { error: 'User not found' });
  return json(200, { preferences: preferencesOf(saved) });
}

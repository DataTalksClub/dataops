/**
 * `GET /api/automations`: what runs without anyone pressing a button. Settings
 * the automations read are changed through `PUT /api/workspace-settings`, the
 * one place workspace settings are written; `canEdit` tells the caller whether
 * it may.
 */

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import { automationsOverview } from '../automations/view';
import { recordAutomationRun } from '../automations/runs';
import { GUEST_REMINDER_AUTOMATION_ID, guestReminderSummary, runGuestReminders } from '../guestReminders/run';
import { parseJsonObjectEventOrEmpty } from '../http';
import { resolveInteractiveActor } from '../identity/actor';
import type { LambdaEvent, LambdaResponse } from '../types';

const GUEST_REMINDERS_PATH = '/api/automations/guest-reminders/run';

/**
 * `POST /api/automations/guest-reminders/run`: run the guest reminder
 * automation now. `dryRun` (the default) resolves and renders every due or
 * upcoming reminder and changes nothing; a live run (admin) is exactly the
 * scheduled run. `cardId` limits it to one Card, `at` evaluates a dry run as
 * of another instant.
 */
async function handleGuestReminderRun(method: string, event: LambdaEvent, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  if (method !== 'POST') return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  const resolution = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolution.ok) return resolution.response;
  const body = parseJsonObjectEventOrEmpty(event);
  if (!body) return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Invalid JSON body' }) };
  const dryRun = body.dryRun !== false;
  if (!dryRun && !resolution.actor.isAdmin) {
    return { statusCode: 403, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Only an admin can run the guest reminders live' }) };
  }
  const cardId = typeof body.cardId === 'string' && body.cardId.trim() ? body.cardId.trim() : undefined;
  if (cardId && !/^[0-9a-f-]{36}$/i.test(cardId)) return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'cardId must be a full Card id' }) };
  let now: Date | undefined;
  if (body.at !== undefined) {
    if (!dryRun) return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'at is only allowed on a dry run' }) };
    now = new Date(String(body.at));
    if (typeof body.at !== 'string' || Number.isNaN(now.getTime())) return { statusCode: 400, headers: JSON_HEADERS, body: JSON.stringify({ error: 'at must be an ISO instant' }) };
  }
  const result = await runGuestReminders(client, { dryRun, ...(cardId ? { cardId } : {}), ...(now ? { now } : {}) });
  if (!dryRun) {
    await recordAutomationRun(client, GUEST_REMINDER_AUTOMATION_ID, { ok: result.counts.error === 0, summary: guestReminderSummary(result) });
  }
  return { statusCode: 200, headers: { ...JSON_HEADERS, 'Cache-Control': 'no-store' }, body: JSON.stringify(result) };
}

const JSON_HEADERS: Record<string, string> = { 'Content-Type': 'application/json' };

export async function handleAutomationRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (path === GUEST_REMINDERS_PATH) return handleGuestReminderRun(method, event, client);
  if (path !== '/api/automations' && path !== '/api/automations/') return null;
  if (method !== 'GET') {
    return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }
  const resolution = await resolveInteractiveActor(client, event, 'work-read');
  if (!resolution.ok) return resolution.response;
  const overview = await automationsOverview(client);
  return {
    statusCode: 200,
    headers: JSON_HEADERS,
    body: JSON.stringify({ ...overview, canEdit: resolution.actor.isAdmin }),
  };
}

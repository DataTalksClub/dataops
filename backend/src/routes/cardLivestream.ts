/**
 * Card livestream routes:
 *   GET  /api/cards/:id/livestream   the opt-in, the send status and the website's state (read back live)
 *   POST /api/cards/:id/livestream   {action: "set", expectedVersion, mode?, privacy?, zoomMeetingId?} or {action: "retry"}
 *
 * The website owns the livestream state machine; these routes store the
 * operator's opt-in on the Card and proxy the website's read and retry.
 * A website without the livestream API (404/501), or a missing livestream
 * credential, is shown as a state, never as a failure of the Card.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCardConsistent } from '../db/cards';
import { transactWrite } from '../db/transactWrite';
import { TABLE_ARTIFACTS, TABLE_CARDS } from '../db/tableNames';
import { json, parseJsonObjectBody } from '../http';
import { resolveInteractiveActor, workAdminForbidden } from '../identity/actor';
import { getWebsiteLivestream, retryWebsiteLivestream, type WebsiteLivestream } from '../livestream/client';
import { recordLivestreamEvidence, recordLivestreamRetry } from '../livestream/evidence';
import { planLinkedEvent, readLinkedEvent, usesLinkedEvent } from '../livestream/linkedEvent';
import { eventZoomMeetingId, LIVESTREAM_MODES, LIVESTREAM_PRIVACY, livestreamClosed, livestreamZoom, ZOOM_MEETING_ID } from '../livestream/model';
import { getLivestreamRow, LIVESTREAM_PENDING, livestreamKey, syncCardLivestream } from '../livestream/sync';
import { SiteError } from '../sitePublish/siteClient';
import type { Card, CardLivestream, LambdaEvent, LambdaResponse } from '../types';
import { mayAdministerCard } from './cards';

type Website = ({ available: true } & WebsiteLivestream) | { available: false; code: string; message: string };

/** How a sponsored Card reaches its website event: through the Event page linked on the Card, verified on every read. */
type LinkView =
  | { state: 'verified'; eventPageUrl: string; publicId: number }
  | { state: 'blocked'; code: string; message: string }
  | { state: 'waiting'; message: string };

/**
 * The website event the Card's opt-in goes to: its bound listing, else for a
 * sponsored Card the event behind its linked Event page, once verified to be
 * the Card's own. Only GET reaches the website.
 */
async function streamTarget(db: DynamoDBDocumentClient, card: Card): Promise<{ siteEventId: string | null; link: LinkView | null }> {
  if (!usesLinkedEvent(card)) return { siteEventId: card.publicSite?.siteEventId ?? null, link: null };
  try {
    const plan = await planLinkedEvent(db, card);
    if (plan.kind === 'waiting') return { siteEventId: null, link: { state: 'waiting', message: plan.message } };
    if (plan.kind === 'refused') return { siteEventId: null, link: { state: 'blocked', code: plan.code, message: plan.message } };
    const link = await readLinkedEvent(plan, card);
    return link.ok
      ? { siteEventId: link.siteEventId, link: { state: 'verified', eventPageUrl: link.eventPageUrl, publicId: link.publicId } }
      : { siteEventId: null, link: { state: 'blocked', code: link.code, message: link.message } };
  } catch (error) {
    if (error instanceof SiteError) return { siteEventId: null, link: { state: 'blocked', code: error.code, message: error.message } };
    throw error;
  }
}

async function readWebsite(db: DynamoDBDocumentClient, card: Card, read: (id: string) => Promise<WebsiteLivestream>, siteEventId: string | null): Promise<Website | null> {
  if (!siteEventId) return null;
  try {
    const view = await read(siteEventId);
    await recordLivestreamEvidence(db, card, view).catch((error) => console.error('livestream evidence failed', { cardId: card.id, error: (error as Error)?.name }));
    return { available: true, ...view };
  } catch (error) {
    if (error instanceof SiteError) return { available: false, code: error.code, message: error.message };
    console.error('livestream read failed', { cardId: card.id, error: (error as Error)?.name });
    return { available: false, code: 'internal', message: 'DataOps could not read the livestream state.' };
  }
}

/** The opt-in, the send status and the website's state; `link` tells a sponsored Card how it reaches its event and, if it cannot, why. */
export async function livestreamView(db: DynamoDBDocumentClient, card: Card, website: Website | null, link: LinkView | null = null) {
  const zoom = livestreamZoom(card);
  const row = await getLivestreamRow(db, card.id);
  return {
    cardVersion: card.version,
    config: {
      mode: card.livestream?.mode ?? 'off',
      privacy: card.livestream?.privacy ?? 'public',
      zoomMeetingId: zoom.id,
      zoomMeetingSource: zoom.source,
      eventZoomMeetingId: zoom.eventId,
    },
    listing: Boolean(card.publicSite?.siteEventId),
    ...(link ? { link } : {}),
    closed: livestreamClosed(card),
    sync: row ? { status: row.status, code: row.code ?? null, message: row.message ?? null, lastSyncedAt: row.lastSyncedAt ?? null } : null,
    // A linked event that cannot be used says so where the website's state would be.
    website: website ?? (link?.state === 'blocked' ? { available: false, code: link.code, message: link.message } : null),
  };
}

export async function handleCardLivestreamRoutes(event: LambdaEvent, db: DynamoDBDocumentClient): Promise<LambdaResponse | null> {
  const match = /^\/api\/cards\/([a-zA-Z0-9-]+)\/livestream\/?$/.exec(event.path || '');
  if (!match) return null;
  const method = event.httpMethod || 'GET';
  if (method !== 'GET' && method !== 'POST') return json(405, { error: 'Method not allowed' });
  const resolved = await resolveInteractiveActor(db, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!resolved.ok) return resolved.response;
  const card = await getCardConsistent(db, match[1]);
  if (!card) return json(404, { error: 'Card not found' });
  if (method === 'GET') {
    const target = await streamTarget(db, card);
    return json(200, { livestream: await livestreamView(db, card, await readWebsite(db, card, getWebsiteLivestream, target.siteEventId), target.link) });
  }

  if (!mayAdministerCard(resolved.actor, card)) return workAdminForbidden('Changing the livestream requires the Card owner or an admin');
  const body = parseJsonObjectBody(event.body);
  if (!body) return json(400, { error: 'Invalid JSON' });

  if (body.action === 'retry') {
    const target = await streamTarget(db, card);
    if (!target.siteEventId) {
      const link = target.link;
      if (link?.state === 'blocked') return json(409, { error: link.message, code: link.code });
      if (link?.state === 'waiting') return json(409, { error: link.message, code: 'no-listing' });
      return json(409, { error: 'This Card has no datatalks.club event yet.', code: 'no-listing' });
    }
    // A refused send goes again first, so the website retries with the current settings.
    await syncCardLivestream(db, card.id, { force: true });
    const website = await readWebsite(db, card, retryWebsiteLivestream, target.siteEventId);
    await recordLivestreamRetry(db, card, resolved.actor.id || 'operator', website?.available ? website : null)
      .catch((error) => console.error('livestream retry evidence failed', { cardId: card.id, error: (error as Error)?.name }));
    return json(202, { livestream: await livestreamView(db, (await getCardConsistent(db, card.id)) ?? card, website, target.link) });
  }
  if (body.action !== 'set') return json(400, { error: 'action must be set or retry' });
  if (!Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) return json(400, { error: 'expectedVersion must be an integer greater than or equal to 1' });
  if (body.mode !== undefined && !(LIVESTREAM_MODES as readonly unknown[]).includes(body.mode)) return json(400, { error: 'mode must be off, auto or manual' });
  if (body.privacy !== undefined && !(LIVESTREAM_PRIVACY as readonly unknown[]).includes(body.privacy)) return json(400, { error: 'privacy must be public or unlisted' });
  const zoomInput = body.zoomMeetingId === undefined ? undefined : body.zoomMeetingId === null ? null : String(body.zoomMeetingId).replace(/[\s-]/g, '');
  if (zoomInput !== undefined && zoomInput !== null && zoomInput !== '' && !ZOOM_MEETING_ID.test(zoomInput)) return json(400, { error: 'zoomMeetingId must be a Zoom meeting id of 9 to 12 digits, or null to use the event Zoom link' });
  if (card.version !== body.expectedVersion) return json(409, { error: 'The Card changed; reload it and try again.', code: 'version_conflict' });

  const current = card.livestream;
  // A Card without a stored opt-in (made before the default, or not a broadcast) takes its mode only from an explicit choice: Off is never written by omission.
  if (body.mode === undefined && !current) return json(400, { error: 'This Card has no livestream setting yet; choose a mode.', code: 'mode-required' });
  const mode = (body.mode ?? current!.mode) as CardLivestream['mode'];
  if (mode !== 'off' && livestreamClosed(card)) return json(409, { error: 'This Card is closed or its event was released; it cannot stream.', code: 'card-closed' });
  const eventId = eventZoomMeetingId(card);
  const override = zoomInput === undefined ? current?.zoomMeetingId : zoomInput || undefined;
  const next: CardLivestream = {
    mode,
    privacy: (body.privacy ?? current?.privacy ?? 'public') as CardLivestream['privacy'],
    // An override equal to the event's own meeting is no override: it follows the event if the meeting changes.
    ...(override && override !== eventId ? { zoomMeetingId: override } : {}),
    updatedBy: resolved.actor.id || 'system',
    updatedAt: new Date().toISOString(),
  };
  const target = await streamTarget(db, card);
  try {
    // The opt-in and its reconciliation row commit together; the Cards stream then sends it to the website.
    await transactWrite(db, [
      { Update: {
        TableName: TABLE_CARDS, Key: { PK: `CARD#${card.id}`, SK: `CARD#${card.id}` },
        UpdateExpression: 'SET livestream = :ls, updatedAt = :at ADD #version :one',
        ConditionExpression: '#version = :expected',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':ls': next, ':at': next.updatedAt, ':one': 1, ':expected': card.version },
      } },
      { Update: {
        TableName: TABLE_ARTIFACTS, Key: livestreamKey(card.id),
        UpdateExpression: 'SET cardId = :id, #s = :pending, updatedAt = :at, pendingKind = :kind REMOVE failedKey',
        ExpressionAttributeNames: { '#s': 'status' },
        ExpressionAttributeValues: { ':id': card.id, ':pending': target.siteEventId ? 'pending' : 'waiting-listing', ':at': next.updatedAt, ':kind': LIVESTREAM_PENDING },
      } },
    ]);
  } catch (error) {
    const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException' || reasons?.some((reason) => reason.Code === 'ConditionalCheckFailed')) {
      return json(409, { error: 'The Card changed; reload it and try again.', code: 'version_conflict' });
    }
    throw error;
  }
  const saved = (await getCardConsistent(db, card.id))!;
  return json(200, { livestream: await livestreamView(db, saved, await readWebsite(db, saved, getWebsiteLivestream, target.siteEventId), target.link) });
}

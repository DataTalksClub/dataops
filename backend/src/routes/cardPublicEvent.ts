import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { Card, LambdaEvent, LambdaResponse } from '../types';
import { resolveInteractiveActor } from '../identity/actor';
import { workAdminForbidden } from '../identity/actor';
import { json, parseJsonObjectBody } from '../http';
import { getCardConsistent } from '../db/cards';
import { getTemplate } from '../db/templates';
import { transactWrite } from '../db/transactWrite';
import { TABLE_ARTIFACTS, TABLE_CARDS } from '../db/tableNames';
import { evaluatePublicCard } from '../sitePublish/projection';
import { getSiteJob, requeueSiteJob, siteItem, type SitePublishJob } from '../sitePublish/store';
import { kickSitePublish } from '../sitePublish/worker';
import { mayAdministerCard } from './cards';

/** What the Card editor shows in its Public event section. */
export async function publicEventView(db: DynamoDBDocumentClient, card: Card) {
  const job = await getSiteJob(db, card.id);
  const template = await getTemplate(db, card.templateId);
  const eligibility = evaluatePublicCard(card, template?.type);
  return {
    published: Boolean(card.publicSite),
    // Before the first Publish: what is missing. After it: the sync state of the outbox row.
    ready: eligibility.ok,
    ...(eligibility.ok ? { mode: eligibility.mode } : { blocker: { code: eligibility.code, message: eligibility.message } }),
    ...(job ? {
      status: job.status, message: job.message, code: job.code, retryable: job.retryable,
      lastSyncedAt: job.lastSyncedAt, publicUrl: job.publicUrl, siteEventId: job.siteEventId, mode: job.mode,
    } : {}),
  };
}

export async function handleCardPublicEventRoutes(event: LambdaEvent, db: DynamoDBDocumentClient): Promise<LambdaResponse | null> {
  const match = /^\/api\/cards\/([a-zA-Z0-9-]+)\/public-event\/?$/.exec(event.path || '');
  if (!match) return null;
  const method = event.httpMethod || 'GET';
  if (method !== 'GET' && method !== 'POST') return json(405, { error: 'Method not allowed' });
  const resolved = await resolveInteractiveActor(db, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!resolved.ok) return resolved.response;
  const card = await getCardConsistent(db, match[1]);
  if (!card) return json(404, { error: 'Card not found' });
  if (method === 'GET') return json(200, { publicEvent: await publicEventView(db, card) });
  if (!mayAdministerCard(resolved.actor, card)) return workAdminForbidden('Publishing this Card requires its owner or an admin');

  const body = parseJsonObjectBody(event.body);
  if (!body) return json(400, { error: 'Invalid JSON' });
  if (body.action === 'retry') {
    if (!card.publicSite) return json(409, { error: 'This Card has not been published yet.' });
    await requeueSiteJob(db, card.id);
    await kickSitePublish(db, card);
    return json(202, { publicEvent: await publicEventView(db, card) });
  }
  if (body.action !== 'publish') return json(400, { error: 'action must be publish or retry' });
  // Publishing is explicit and idempotent: a repeat only reports the current state.
  if (card.publicSite) return json(200, { publicEvent: await publicEventView(db, card) });
  if (!Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) return json(400, { error: 'expectedVersion must be an integer greater than or equal to 1' });
  if (card.version !== body.expectedVersion) return json(409, { error: 'The Card changed; reload it and publish again.', code: 'version_conflict' });

  const template = await getTemplate(db, card.templateId);
  const eligibility = evaluatePublicCard(card, template?.type);
  if (!eligibility.ok) return json(409, { error: eligibility.message, code: eligibility.code });
  const now = new Date().toISOString();
  const publicSite = { requestedBy: resolved.actor.id || 'system', requestedAt: now, mode: eligibility.mode, ...(eligibility.adoptPublicId ? { adoptPublicId: eligibility.adoptPublicId } : {}) };
  const job: SitePublishJob = {
    cardId: card.id, status: 'queued', message: eligibility.mode === 'adopt' ? 'Adopting the linked website event…' : 'Publishing to datatalks.club…',
    mode: eligibility.mode, ...(eligibility.adoptPublicId ? { adoptPublicId: eligibility.adoptPublicId } : {}),
    requestedBy: publicSite.requestedBy, requestedAt: now, attempts: 0, updatedAt: now,
  };
  try {
    // The Card marker and its outbox row commit together, or neither does.
    await transactWrite(db, [
      { Update: {
        TableName: TABLE_CARDS, Key: { PK: `CARD#${card.id}`, SK: `CARD#${card.id}` },
        UpdateExpression: 'SET publicSite = :site, updatedAt = :at ADD #version :one',
        ConditionExpression: '#version = :expected AND attribute_not_exists(publicSite)',
        ExpressionAttributeNames: { '#version': 'version' },
        ExpressionAttributeValues: { ':site': publicSite, ':at': now, ':one': 1, ':expected': card.version },
      } },
      { Put: { TableName: TABLE_ARTIFACTS, Item: siteItem(job), ConditionExpression: 'attribute_not_exists(PK)' } },
    ]);
  } catch (error) {
    const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> }).CancellationReasons;
    if ((error as { name?: string }).name === 'ConditionalCheckFailedException' || reasons?.some((reason) => reason.Code === 'ConditionalCheckFailed')) {
      return json(409, { error: 'The Card changed or was just published; reload it.', code: 'version_conflict' });
    }
    throw error;
  }
  const published = (await getCardConsistent(db, card.id))!;
  await kickSitePublish(db, published);
  return json(202, { publicEvent: await publicEventView(db, published) });
}

import { validateGuestAgreement } from '../events/guestAgreement';
import { berlinParts } from '../events/guestIntakeSlots';
import { checkTitle } from '../events/titleQuality';
import { getSponsorDocWithAuthMaterial, decryptSponsorDocAccessCode } from '../db/sponsorDocs';
import { GuestInviteValidationError } from '../calendar/guestInvite';
import { collectOverlapFlags } from '../calendar/overlapFlags';
import { getEventRecord } from '../events/store';
import { rescheduleEvent, EventInputError, EventConflictError } from '../events/service';
import { loadGuestFirstContact } from '../events/guestFirstContact';
import { provenPreSendFailure } from '../events/guestFirstContactDelivery';
import { getTaskConsistent } from '../db/tasks';
import { PutCommand } from '@aws-sdk/lib-dynamodb';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { getGuestIntakeJob, guestIntakeItem } from '../events/guestIntakeStore';
import { settleSentGuestIntake } from '../events/guestIntakeWorker';
import { cardEventInterval } from '../calendar/cardEventTime';
import { adoptCardInvite, adoptEventDate, CardInviteConflictError, CardInviteGoogleError, CardInviteInputError, cardGuests, cardHasHoldInvite, effectiveInviteZoomUrl, isSilentPublicEvent, parseCardGuests, syncCardInvite, syncCardPublicEntry, unlinkCardInvite, verifyCardInvites } from '../calendar/cardInvite';
import { cardEventLinksError, eventLinkForEventCard } from '../calendar/eventLinks';
import { hostCopyDeps, previewCardHostCopy, refreshHostCopyAfterCardWrite, removeCardHostEntry, syncCardHostCopy, syncHostCopyAfterInviteWrite } from '../calendar/hostCopySync';
import { addPrivateInviteGuests, HOLD_ORGANIZER, mergeHoldGoogleResults, type HoldGoogleResult } from '../calendar/holdGoogleSync';
import { HOLD_ZOOM_LOCATION } from '../calendar/holds';
import { PUBLIC_DTC_EVENTS_CALENDAR } from '../calendar/dapierBroker';
import { OwnerAvailabilityError } from '../calendar/assertOwnerAvailable';
import { sendCalendarOnlyInvitation, CalendarOnlyInviteError } from '../events/guestIntakeCalendarOnly';
import { calendarInviteDeps } from './calendarHolds';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  CardNotFoundError,
  CardStatusTransitionError,
  CardVersionConflictError,
  archiveCard,
  getCard,
  getCardConsistent,
  parkCard,
  resumeCard,
  unarchiveCard,
  updateCard,
  updateCardAdditive,
  listCardsPage,
  resolveCardIdPrefix,
} from '../db/cards';
import { attachLinkedCards, cardBackReferences } from '../cards/taskCardLinkView';
import { ensureEventSlotCards } from '../cards/eventSlots';
import { buildFormatAuditReport } from '../cards/formatAudit';
import { resolveCardQnaProjection } from '../qna/service';
import { handleCardQnaRoute } from './cardQna';
import { redateCardTemplateTasks } from '../cards/redateTemplateTasks';
import {
  CardDeletionBlockedError,
  CardDeletionConflictError,
  CardDeletionTooLargeError,
  deleteCardCascade,
} from '../db/cardDeletion';
import { CollectionCursorError, encodeCollectionCursor } from '../db/collectionPagination';
import { getTemplate } from '../db/templates';
import {
  createCardFromInput,
  getTemplateIdByType,
  ownerAssignmentError,
  requestedOwner,
  validateCardPeople,
  validateCardRefs,
} from '../cards/createCard';
import { resolveTemplateConditionalValidation } from '../cards/conditionalRequired';
import { listTasksByCard, listTasksByCardConsistent } from '../db/tasks';
import {
  ensureEventRescheduleTask,
  EVENT_RESCHEDULE_CHECKLIST_ID,
  loadTaskChecklistDefinition,
  TaskChecklistSourceError,
} from '../taskChecklist';
import {
  applyCardTemplateUpdate,
  CardTemplateUpdateConflictError,
} from '../db/cardTemplateUpdates';
import {
  resolveInteractiveActor,
  workAdminForbidden,
  type VerifiedActor,
} from '../identity/actor';
import { TeamDirectory } from '../identity/directory';
import { listNewsletterIssuesByCardId } from '../db/newsletterIssues';
import { isSponsorWrittenCard, syncStandaloneMarkdownTask } from '../newsletter/markdownTask';
import { projectCard, projectCards, projectTasks } from '../identity/projections';
import { attachPrerequisites } from '../db/taskDependencies';
import { normalizeCardLinks } from '../artifactLinks';
import {
  matchesOwnerFilter,
  ownerFilterUserId,
  resolveOwnerFilter,
} from '../identity/ownerFilter';
import {
  buildCardTemplateUpdatePlan,
  CardTemplateUpdateInvalidStateError,
} from '../templates/cardTemplateUpdates';
import { json, JSON_HEADERS } from '../http';
import { publicFieldsError } from '../sitePublish/projection';
import type { Card, CardCalendarInvite, LambdaEvent, LambdaResponse, Task } from '../types';
import { recordRequestError } from '../requestErrorLog';

class CardTemplateUpdateRequestError extends Error {
  constructor(readonly statusCode: number, readonly code: string, message: string) {
    super(message);
    this.name = 'CardTemplateUpdateRequestError';
  }
}

// Kept separate from http.parseJsonObjectBody: throws CardTemplateUpdateRequestError with distinct codes ('invalid-json' vs 'invalid-body').
function parseObject(rawBody: string | null): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody || '');
  } catch {
    throw new CardTemplateUpdateRequestError(400, 'invalid-json', 'Invalid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CardTemplateUpdateRequestError(400, 'invalid-body', 'Request body must be an object');
  }
  return parsed as Record<string, unknown>;
}

/**
 * The Card administration boundary.
 *
 * An operator administers only a Card they own. Unassigned Cards, and Cards
 * owned by somebody else, are admin-managed. This is deliberately separate
 * from Task execution: completing a teammate's Task may still update this
 * Card's counters, lifecycle, and audit through the accepted Task/Card
 * transaction, and that never becomes permission to edit the Card itself.
 */
export function mayAdministerCard(actor: VerifiedActor, card: Card | null): boolean {
  if (actor.testBypass || actor.isAdmin) return true;
  return Boolean(card && actor.id && card.ownerId === actor.id);
}

async function loadTemplateUpdate(cardId: string, client: DynamoDBDocumentClient) {
  // Card first, then its Tasks from the base table: every graph-affecting
  // write bumps the Card, so a Task list read after the Card cannot be older
  // than the version the update will be conditioned on.
  const card = await getCardConsistent(client, cardId);
  if (!card) throw new CardTemplateUpdateRequestError(404, 'card-not-found', 'Card not found');
  const stored = await getTemplate(client, card.templateId);
  if (!stored) throw new CardTemplateUpdateRequestError(409, 'template-not-found', 'Card Template projection no longer exists');
  // Same resolution the apply path performs, so the preview an operator
  // reviews already carries the required/optional outcome being confirmed.
  const template = card.anchorDate
    ? await resolveTemplateConditionalValidation(client, stored, card.anchorDate)
    : stored;
  const tasks = await listTasksByCardConsistent(client, card.id);
  try {
    return { card, template, tasks, plan: buildCardTemplateUpdatePlan(card, tasks, template) };
  } catch (error) {
    if (error instanceof CardTemplateUpdateInvalidStateError) {
      throw new CardTemplateUpdateRequestError(422, 'invalid-template-state', error.message);
    }
    throw error;
  }
}

function updateError(error: unknown): LambdaResponse {
  if (error instanceof CardTemplateUpdateRequestError) {
    return json(error.statusCode, { error: error.message, code: error.code });
  }
  if (error instanceof CardTemplateUpdateInvalidStateError) {
    return json(422, { error: error.message, code: 'invalid-template-state' });
  }
  if (error instanceof CardTemplateUpdateConflictError) {
    return json(409, {
      error: error.message,
      code: 'template-update-conflict',
      reloadLatest: true,
    });
  }
  throw error;
}

async function handleSingleTemplateUpdate(
  method: string,
  cardId: string,
  rawBody: string | null,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  const resolution = await resolveInteractiveActor(
    client, event, method === 'GET' ? 'work-read' : 'work-write',
  );
  if (!resolution.ok) return resolution.response;
  const actor = resolution.actor;

  try {
    const loaded = await loadTemplateUpdate(cardId, client);
    if (method === 'GET') return json(200, { preview: loaded.plan.preview });
    if (method !== 'POST') return json(405, { error: 'Method not allowed' });
    if (!mayAdministerCard(actor, loaded.card)) {
      return workAdminForbidden('Applying a Template update requires the Card owner or an admin');
    }
    const body = parseObject(rawBody);
    if (body.previewOnly !== undefined && typeof body.previewOnly !== 'boolean') {
      return json(400, { error: 'previewOnly must be a boolean' });
    }
    if (body.previewOnly === true) {
      try {
        return json(200, {
          preview: buildCardTemplateUpdatePlan(
            loaded.card, loaded.tasks, loaded.template, body.optionalGroups, body.counts,
          ).preview,
        });
      } catch (error) {
        return updateError(error);
      }
    }
    const previewToken = typeof body.previewToken === 'string' ? body.previewToken : '';
    if (!/^[a-f0-9]{64}$/.test(previewToken)) {
      return json(400, { error: 'previewToken must be a SHA-256 digest', code: 'invalid-preview-token' });
    }
    // Only the explicit test bypass can leave the verified actor id empty.
    const actorId = actor.id || 'system';
    const result = await applyCardTemplateUpdate(
      client,
      loaded.card,
      loaded.tasks,
      loaded.template,
      previewToken,
      actorId,
      body.optionalGroups,
      body.counts,
    );
    return json(200, { ...result, ...await eventSlotsAfterWrite(client, actor, loaded.card) });
  } catch (error) {
    return updateError(error);
  }
}

/**
 * Event Cards for the Card's open slot Tasks, created after the Card or its
 * Tasks were written. A failure leaves the Card in place and names the
 * command that finishes the job.
 */
async function eventSlotsAfterWrite(client: DynamoDBDocumentClient, actor: VerifiedActor, card: Card) {
  try {
    return { eventSlots: await ensureEventSlotCards(client, actor, card, { apply: true }) };
  } catch (error) {
    const reason = error instanceof Error ? error.message : 'event Card creation failed';
    return { eventSlots: [], eventSlotsError: `${reason}. Finish with: dataops cards event-slots ${card.id} --apply` };
  }
}

/** /api/cards/:id/event-slots: GET previews, POST creates the missing event Cards. */
async function handleCardEventSlots(method: string, id: string, client: DynamoDBDocumentClient, event: LambdaEvent): Promise<LambdaResponse> {
  if (method !== 'GET' && method !== 'POST') return json(405, { error: 'Method not allowed' });
  const resolved = await resolveInteractiveActor(client, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!resolved.ok) return resolved.response;
  const card = await getCardConsistent(client, id);
  if (!card) return json(404, { error: 'Card not found' });
  if (method === 'POST' && !mayAdministerCard(resolved.actor, card)) {
    return workAdminForbidden('Creating event Cards requires the Card owner or an admin');
  }
  return json(200, { eventSlots: await ensureEventSlotCards(client, resolved.actor, card, { apply: method === 'POST' }) });
}

function selectedCardIds(body: Record<string, unknown>): string[] {
  if (!Array.isArray(body.cardIds) || body.cardIds.length === 0 || body.cardIds.length > 25) {
    throw new CardTemplateUpdateRequestError(400, 'invalid-card-selection', 'cardIds must select between 1 and 25 Cards');
  }
  const cardIds = body.cardIds.map((id) => typeof id === 'string' ? id.trim() : '');
  if (cardIds.some((id) => !id) || new Set(cardIds).size !== cardIds.length) {
    throw new CardTemplateUpdateRequestError(400, 'invalid-card-selection', 'cardIds must contain unique non-empty IDs');
  }
  return cardIds;
}

async function handleBatchTemplateUpdates(
  action: string,
  method: string,
  rawBody: string | null,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  if (method !== 'POST') return json(405, { error: 'Method not allowed' });
  const resolution = await resolveInteractiveActor(
    client, event, action === 'preview' ? 'work-read' : 'work-write',
  );
  if (!resolution.ok) return resolution.response;
  const actor = resolution.actor;

  try {
    const body = parseObject(rawBody);
    if (action === 'preview') {
      const cardIds = selectedCardIds(body);
      const results = [];
      for (const cardId of cardIds) {
        try {
          const loaded = await loadTemplateUpdate(cardId, client);
          results.push({ cardId, status: 'ready', preview: loaded.plan.preview });
        } catch (error) {
          const response = updateError(error);
          const detail = JSON.parse(response.body);
          results.push({ cardId, status: 'failed', httpStatus: response.statusCode, ...detail });
        }
      }
      return json(results.some(({ status }) => status === 'failed') ? 207 : 200, { results });
    }

    if (!Array.isArray(body.updates) || body.updates.length === 0 || body.updates.length > 25) {
      throw new CardTemplateUpdateRequestError(400, 'invalid-update-selection', 'updates must contain between 1 and 25 reviewed Cards');
    }
    if (body.updates.some((value) => !value || typeof value !== 'object' || Array.isArray(value))) {
      throw new CardTemplateUpdateRequestError(400, 'invalid-update-selection', 'Each update must be an object');
    }
    const updates = body.updates.map((value) => value as Record<string, unknown>);
    const identities = updates.map(({ cardId }) => typeof cardId === 'string' ? cardId.trim() : '');
    if (
      updates.some(({ cardId, previewToken }) => (
        typeof cardId !== 'string'
        || !cardId.trim()
        || typeof previewToken !== 'string'
        || !/^[a-f0-9]{64}$/.test(previewToken)
      ))
      || new Set(identities).size !== identities.length
    ) {
      throw new CardTemplateUpdateRequestError(400, 'invalid-update-selection', 'Each update needs a unique Card ID and preview token');
    }

    // Only the explicit test bypass can leave the verified actor id empty.
    const actorId = actor.id || 'system';
    const results = [];
    for (const update of updates) {
      const cardId = String(update.cardId);
      try {
        const loaded = await loadTemplateUpdate(cardId, client);
        if (!mayAdministerCard(actor, loaded.card)) {
          throw new CardTemplateUpdateRequestError(
            403,
            'work_admin_forbidden',
            'Applying a Template update requires the Card owner or an admin',
          );
        }
        const applied = await applyCardTemplateUpdate(
          client,
          loaded.card,
          loaded.tasks,
          loaded.template,
          String(update.previewToken),
          actorId,
        );
        results.push({
          cardId,
          status: applied.applied ? 'applied' : 'unchanged',
          idempotent: applied.idempotent,
          cardVersion: applied.card.version,
          auditEventId: applied.auditEvent?.id || null,
        });
      } catch (error) {
        const response = updateError(error);
        const detail = JSON.parse(response.body);
        results.push({ cardId, status: 'failed', httpStatus: response.statusCode, ...detail });
      }
    }
    return json(results.some(({ status }) => status === 'failed') ? 207 : 200, { results });
  } catch (error) {
    return updateError(error);
  }
}

/**
 * Rewrite `/api/cards/<short-id>/...` to the full Card id. A prefix matching no
 * Card is the ordinary 404; one matching several Cards is a 409 naming them,
 * never a silent pick.
 */
async function resolveCardRoutePath(
  client: DynamoDBDocumentClient,
  path: string,
): Promise<{ path: string } | { response: LambdaResponse }> {
  const match = /^\/api\/cards\/([^/]+)(\/.*)?$/.exec(path);
  if (!match) return { path };
  let segment: string;
  try {
    segment = decodeURIComponent(match[1]);
  } catch {
    return { path };
  }
  const resolution = await resolveCardIdPrefix(client, segment);
  if (resolution.kind === 'exact') return { path };
  if (resolution.kind === 'resolved') return { path: `/api/cards/${resolution.id}${match[2] || ''}` };
  if (resolution.kind === 'none') return { response: json(404, { error: 'Card not found', code: 'card_not_found' }) };
  const shown = resolution.matches.slice(0, 5).join(', ');
  const more = resolution.matches.length > 5 ? ` +${resolution.matches.length - 5} more` : '';
  return {
    response: json(409, {
      error: `Ambiguous Card id prefix "${segment}": ${resolution.matches.length} Cards match (${shown}${more}). Use a longer prefix or the full id.`,
      code: 'card_id_ambiguous',
      matches: resolution.matches,
    }),
  };
}

/**
 * Handle all /api/cards routes.
 */
async function handleCardRoutes(
  path: string,
  method: string,
  rawBody: string | null,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  // Match /api/cards paths
  if (!path.startsWith('/api/cards')) {
    return null;
  }

  try {
    // Parse the path segments after /api/cards
    const suffix = path.slice('/api/cards'.length);

    // Route: /api/cards (collection)
    if (suffix === '' || suffix === '/') {
      return await handleCollection(method, rawBody, client, event);
    }

    const qnaResponse = await handleCardQnaRoute(method, suffix, event, client);
    if (qnaResponse) return qnaResponse;

    // Route: /api/cards/template-updates/:action
    const batchTemplateUpdateMatch = suffix.match(/^\/template-updates\/(preview|apply)\/?$/);
    if (batchTemplateUpdateMatch) {
      return await handleBatchTemplateUpdates(
        batchTemplateUpdateMatch[1], method, rawBody, event, client,
      );
    }

    // Route: /api/cards/:id/template-update
    const templateUpdateMatch = suffix.match(/^\/([^/]+)\/template-update\/?$/);
    if (templateUpdateMatch) {
      return await handleSingleTemplateUpdate(
        method, templateUpdateMatch[1], rawBody, event, client,
      );
    }

    const hostCopyMatch = suffix.match(/^\/([^/]+)\/host-copy\/?$/);
    if (hostCopyMatch) return await handleCardHostCopy(method, hostCopyMatch[1], rawBody, client, event);

    const calendarOnlyMatch = suffix.match(/^\/([^/]+)\/guest-intake\/send-calendar\/?$/);
    if (calendarOnlyMatch) {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      const actor = await resolveInteractiveActor(client, event, 'work-write');
      if (!actor.ok) return actor.response;
      const card = await getCardConsistent(client, calendarOnlyMatch[1]);
      if (!card) return json(404, { error: 'Card not found' });
      if (!mayAdministerCard(actor.actor, card)) return workAdminForbidden('Sending this invitation requires the Card owner or an admin');
      let body: { dryRun?: unknown; guestEmails?: unknown };
      try { body = JSON.parse(rawBody || '{}'); } catch { return json(400, { error: 'Invalid JSON body' }); }
      if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return json(400, { error: 'dryRun must be boolean' });
      let extraGuests: string[] = [];
      try { if (body.guestEmails !== undefined) extraGuests = parseCardGuests(body.guestEmails); }
      catch (error) { return json(400, { error: error instanceof Error ? error.message : 'Invalid guests' }); }
      try {
        return json(200, await sendCalendarOnlyInvitation(client, card.id, { actor: actor.actor.id, extraGuests, dryRun: body.dryRun === true }));
      } catch (error) {
        if (error instanceof CalendarOnlyInviteError) return json(error.status, { error: error.message });
        throw error;
      }
    }

    const firstInviteMatch = suffix.match(/^\/([^/]+)\/guest-intake(?:\/(send|retry))?\/?$/);
    if (firstInviteMatch) {
      const action = firstInviteMatch[2];
      if (method !== (action ? 'POST' : 'GET')) return json(405, { error: 'Method not allowed' });
      const actor = await resolveInteractiveActor(client, event, action ? 'work-write' : 'work-read');
      if (!actor.ok) return actor.response;
      const card = await getCardConsistent(client, firstInviteMatch[1]);
      if (!card) return json(404, { error: 'Card not found' });
      const stored = card.guestIntake ? await getGuestIntakeJob(client, card.guestIntake.jobId) : null;
      if (!stored) return json(404, { error: 'This Card has no creation invitation' });
      // A delivered invitation (stored Gmail message id) is settled as sent with no stale error; this never sends.
      const job = await settleSentGuestIntake(client, stored);
      if (!action) {
        let email;
        if (event.queryStringParameters?.preview === '1' && job.docId && job.holdId && job.policy) {
          const [loaded, hold] = await Promise.all([getSponsorDocWithAuthMaterial(client, job.docId), getEventRecord(client, job.holdId)]);
          const code = loaded ? decryptSponsorDocAccessCode(job.docId, loaded.accessCodeCiphertext) : null;
          if (loaded && hold && code) email = await loadGuestFirstContact(client, { type: job.type, templateId: job.policy.emailTemplateId, guestName: job.guestName, topic: job.topic, startIso: hold.startIso, guestTimezone: job.guestTimezone,
            formUrl: `${(process.env.DATAOPS_PORTAL_URL || 'https://ops.dtcdev.click').replace(/\/$/, '')}/${job.policy.formTemplate}-docs/${encodeURIComponent(job.docId)}?code=${encodeURIComponent(code)}`, accessCode: code });
        }
        return json(200, { invitation: job, ...(email ? { preview: true, email: { ...email, to: job.guestEmail, cc: [] } } : {}) });
      }
      if (!mayAdministerCard(actor.actor, card)) return workAdminForbidden('Sending this invitation requires the Card owner or an admin');
      if (action === 'send' && (job.status !== 'skipped' || !job.skipEmail)) return json(409, { error: 'Only a skipped initial invitation can be sent here; existing delivery attempts must be reconciled' });
      if (action === 'send' && job.calendarOnly) return json(409, { error: `The [Proposed] calendar invitation was already sent on ${job.calendarOnly.sentAt} without the first-contact email because first contact happened outside DataOps; refusing to send a duplicate first-contact email. Continue in the existing email thread.` });
      if (action === 'retry') {
        const task = await getTaskConsistent(client, job.taskId);
        const prior = task?.podcastFirstContact;
        if (task?.status === 'done') return json(409, { error: 'Invitation Task is completed; existing delivery must not be replayed' });
        if (job.status !== 'failed' || job.retryable !== true || (prior && prior.state !== 'sent' && !provenPreSendFailure(prior.delivery))) return json(409, { error: 'Only a proven safe preparation or pre-send failure can be retried; reconcile uncertain delivery first' });
      }
      const scheduling = parseObject(rawBody);
      const agreedFrom = scheduling.agreedFrom ?? job.agreedFrom;
      const agreedTo = scheduling.agreedTo ?? job.agreedTo;
      const requestedDate = scheduling.date as string | undefined || card.anchorDate || job.requestedDate;
      try { validateGuestAgreement({ agreedFrom: agreedFrom as string, agreedTo: agreedTo as string }, requestedDate); }
      catch (error) { return json(422, { error: (error as Error).message }); }
      if ((job.leaseUntil || 0) > Date.now()) return json(409, { error: 'Invitation worker is active; retry after its lease' });
      const skipEmail = action === 'send' ? false : job.skipEmail;
      // A retry may move the requested slot, so a date the policy rejected is never replayed forever.
      let retarget: { requestedDate?: string; requestedTime?: string } = {};
      if (action === 'retry' && rawBody?.trim()) {
        let body: Record<string, unknown>;
        try { body = JSON.parse(rawBody); } catch { return json(400, { error: 'Invalid JSON body' }); }
        if (body.date !== undefined || body.time !== undefined) {
          if (typeof body.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) return json(400, { error: 'date must be YYYY-MM-DD' });
          if (body.time !== undefined && (typeof body.time !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.time))) return json(400, { error: 'time must be HH:MM' });
          if (job.holdId) return json(409, { error: 'This invitation already owns an event; move it with cards time instead' });
          retarget = { requestedDate: body.date, requestedTime: body.time };
        }
      }
      await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: guestIntakeItem({ ...job, agreedFrom: agreedFrom as string | undefined, agreedTo: agreedTo as string | undefined, requestedDate, ...(card.eventTime ? { requestedTime: berlinParts(card.eventTime.startIso).time, timeZone: 'Europe/Berlin' } : {}), ...retarget, status: 'queued', skipEmail, updatedAt: new Date().toISOString() }),

        ConditionExpression: '#s = :prior AND updatedAt = :updated', ExpressionAttributeNames: { '#s': 'status' }, ExpressionAttributeValues: { ':prior': job.status, ':updated': job.updatedAt } }));
      const updated = await updateCardAdditive(client, card, c => ({ ...(requestedDate ? { anchorDate: requestedDate } : {}), guestIntake: { ...c.guestIntake!, status: 'queued', skipEmail } }));
      return json(202, { card: updated, invitation: { status: 'queued', recipient: job.guestEmail, taskId: job.taskId } });
    }

    // Route: /api/cards/:id/tasks
    const tasksMatch = suffix.match(/^\/([^/]+)\/tasks\/?$/);
    if (tasksMatch) {
      const id = tasksMatch[1];
      return await handleCardTasks(method, id, client, event);
    }

    // Route: /api/cards/:id/park, resume, archive and unarchive
    const parkMatch = suffix.match(/^\/([^/]+)\/(park|resume|archive|unarchive)\/?$/);
    if (parkMatch) {
      return await handleParkResume(method, parkMatch[1], parkMatch[2] as 'park' | 'resume' | 'archive' | 'unarchive', rawBody, client, event);
    }

    const timeMatch = suffix.match(/^\/([^/]+)\/time\/?$/);
    if (timeMatch) return await handleCardTime(method, timeMatch[1], rawBody, client, event);

    const eventSlotsMatch = suffix.match(/^\/([^/]+)\/event-slots\/?$/);
    if (eventSlotsMatch) return await handleCardEventSlots(method, eventSlotsMatch[1], client, event);

    const redateMatch = suffix.match(/^\/([^/]+)\/redate-tasks\/?$/);
    if (redateMatch) return await handleCardRedateTasks(method, redateMatch[1], rawBody, client, event);

    // Route: /api/cards/:id/calendar-invites
    const invitesMatch = suffix.match(/^\/([^/]+)\/calendar-invites\/?$/);
    if (invitesMatch) {
      return await handleCardCalendarInvites(method, invitesMatch[1], rawBody, client, event);
    }

    // Route: /api/cards/format-audit — read-only three-formats policy report
    if (suffix === '/format-audit' || suffix === '/format-audit/') {
      if (method !== 'GET') return json(405, { error: 'Method not allowed' });
      const auditActor = await resolveInteractiveActor(client, event, 'work-read');
      if (!auditActor.ok) return auditActor.response;
      if (!auditActor.actor.isAdmin) return workAdminForbidden('The format audit requires an admin');
      return json(200, await buildFormatAuditReport(client));
    }

    // Route: /api/cards/:id
    const idMatch = suffix.match(/^\/([^/]+)\/?$/);
    if (idMatch) {
      const id = idMatch[1];
      return await handleSingle(method, id, rawBody, client, event);
    }

    // No match within /api/cards
    return {
      statusCode: 404,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Not found' }),
    };
  } catch (err: unknown) {
    if (err instanceof CardInviteConflictError) return json(409, { error: err.message, code: 'card_invite_conflict' });
    // The owner calendar guard names its cause (a conflict, or the read Google refused) instead of a bare 500.
    if (err instanceof OwnerAvailabilityError) return json(err.statusCode, { error: err.message, code: 'owner_calendar_unavailable_or_conflict' });
    if (err instanceof CardNotFoundError) {
      return json(404, { error: 'Card not found', code: 'card_not_found' });
    }
    if (err instanceof CardVersionConflictError) {
      const currentCard = await getCardConsistent(client, err.cardId);
      if (!currentCard) return json(404, { error: 'Card not found', code: 'card_not_found' });
      return json(409, {
        error: 'Card changed; review the current card and retry',
        code: 'card_version_conflict',
        expectedVersion: err.expectedVersion,
        currentVersion: currentCard.version,
        currentCard,
      });
    }
    if (err instanceof CardDeletionBlockedError) {
      return json(409, {
        error: err.message,
        code: 'card_has_references',
        references: err.references,
      });
    }
    if (err instanceof CardDeletionConflictError) {
      return json(409, { error: err.message, code: 'card_delete_conflict' });
    }
    if (err instanceof CardDeletionTooLargeError) {
      return json(422, { error: err.message, code: 'card_delete_too_large' });
    }
    if (err instanceof CardStatusTransitionError) {
      return json(422, {
        error: err.message,
        code: 'card-status-transition',
        status: err.status,
      });
    }
    recordRequestError(err);
    return {
      statusCode: 500,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Internal server error' }),
    };
  }
}

/**
 * Handle /api/cards collection routes (GET list, POST create).
 */
async function handleCollection(
  method: string,
  rawBody: string | null,
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
): Promise<LambdaResponse> {
  if (method === 'GET') {
    const listActor = await resolveInteractiveActor(client, event, 'work-read');
    if (!listActor.ok) return listActor.response;

    const ownerParse = await resolveOwnerFilter(client, (event.queryStringParameters || {}).owner, listActor.actor);
    if (!ownerParse.ok) return json(400, { error: ownerParse.error });
    const ownerFilter = ownerParse.filter;

    const directory = new TeamDirectory(client);
    await directory.loadAll();
    const activeMemberIds = await directory.activeMemberIds();
    const binding = {
      collection: 'cards',
      filters: { owner: ownerFilter },
      principal: listActor.actor.id || 'test-bypass',
    };
    let cardPage;
    try {
      cardPage = await listCardsPage(client, {
        binding,
        pagination: event.queryStringParameters || {},
        matches: (card) => matchesOwnerFilter(card.ownerId, ownerFilter, activeMemberIds),
      });
    } catch (error) {
      if (error instanceof CollectionCursorError) {
        return json(400, { error: 'Invalid pagination input', code: 'invalid_pagination_input' });
      }
      throw error;
    }

    // Query tasks for the cards on this page using GSI-Card instead of scanning the full table
    const perCardTasks = await Promise.all(
      cardPage.items.map((card) => listTasksByCard(client, card.id)),
    );
    const tasksByCardId = new Map<string, Task[]>();
    for (let index = 0; index < cardPage.items.length; index++) {
      tasksByCardId.set(cardPage.items[index].id, perCardTasks[index]);
    }

    const templateIdByType = await getTemplateIdByType(client);
    const responseBody: {
      cards: Record<string, unknown>;
      owner?: Awaited<ReturnType<TeamDirectory['project']>>;
    } = {
      cards: {
        items: await projectCards(directory, cardPage.items, tasksByCardId, templateIdByType),
      },
    };
    if (cardPage.nextExclusiveStartKey) {
      responseBody.cards.nextCursor = await encodeCollectionCursor(binding, cardPage.nextExclusiveStartKey);
    }
    const ownerReference = ownerFilterUserId(ownerFilter);
    if (ownerReference) responseBody.owner = await directory.project(ownerReference);
    return json(200, responseBody);
  }

  if (method === 'POST') {
    const createActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!createActor.ok) return createActor.response;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody!);
    } catch {
      return json(400, { error: 'Invalid JSON' });
    }
    const { dryRun, ...cardBody } = body;
    if (dryRun !== undefined && typeof dryRun !== 'boolean') return json(400, { error: 'dryRun must be boolean' });
    const created = await createCardFromInput(client, createActor.actor, cardBody, { dryRun: dryRun === true });
    if (!created.ok) return created.response;
    if (created.dryRun) {
      return json(200, {
        dryRun: true,
        card: created.card,
        tasks: created.tasks.map((task) => ({
          id: task.id, ref: task.templateTaskRef, description: task.description, date: task.date, status: task.status,
          ...(task.dependsOn?.length ? { dependsOn: task.dependsOn } : {}),
        })),
      });
    }
    const slots = await eventSlotsAfterWrite(client, createActor.actor, created.card);
    const templateIdByType = await getTemplateIdByType(client);
    const tasks = slots.eventSlots.length ? await listTasksByCardConsistent(client, created.card.id) : created.tasks;
    const projected = await projectCard(new TeamDirectory(client), created.card, tasks, templateIdByType);
    const qnaProjection = await resolveCardQnaProjection(client, created.card).catch(() => ({
      mode: 'native' as const,
      qna: created.card.qna?.questionsSavedAt ? created.card.qna : undefined,
      shared: null,
    }));
    const { qna: _rawQna, ...projectedWithoutRawQna } = projected;
    const card = {
      ...projectedWithoutRawQna,
      ...(qnaProjection.qna ? { qna: qnaProjection.qna } : {}),
      ...(qnaProjection.shared ? { sharedQna: qnaProjection.shared.room, sharedQnaCourseCardId: qnaProjection.shared.courseCardId } : {}),
    };
    return json(201, { card, tasks, ...slots, titleQuality: checkTitle(created.card.title, created.card.people) });
  }

  // Method not allowed
  return {
    statusCode: 405,
    headers: JSON_HEADERS,
    body: JSON.stringify({ error: 'Method not allowed' }),
  };
}

/**
 * Handle explicit park/resume/archive/unarchive transitions. Parking keeps the
 * stage and the Task counters; archiving pauses the Card with its open Tasks
 * restorable (hidden from default lists and open queues); resuming restores
 * the board from either parked or manually archived. Task-count completion
 * still owns the done Archive.
 */
async function handleParkResume(
  method: string,
  id: string,
  action: 'park' | 'resume' | 'archive' | 'unarchive',
  rawBody: string | null,
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
): Promise<LambdaResponse> {
  if (method !== 'POST') {
    return { statusCode: 405, headers: JSON_HEADERS, body: JSON.stringify({ error: 'Method not allowed' }) };
  }
  const updateActor = await resolveInteractiveActor(client, event, 'work-write');
  if (!updateActor.ok) return updateActor.response;
  const actor = updateActor.actor;
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(rawBody || '');
  } catch {
    return json(400, { error: 'Invalid JSON' });
  }
  if (!Number.isInteger(body.expectedVersion) || (body.expectedVersion as number) < 1) {
    return json(400, { error: 'expectedVersion must be an integer greater than or equal to 1' });
  }
  const existing = await getCardConsistent(client, id);
  if (!existing) return json(404, { error: 'Card not found' });
  if (!mayAdministerCard(actor, existing)) {
    return workAdminForbidden('Administering this Card requires its owner or an admin');
  }
  const card = action === 'park'
    ? await parkCard(client, id, body.expectedVersion as number)
    : action === 'resume'
      ? await resumeCard(client, id, body.expectedVersion as number)
      : action === 'archive'
        ? await archiveCard(client, id, body.expectedVersion as number, actor.id || undefined)
        : await unarchiveCard(client, id, body.expectedVersion as number);
  const templateIdByType = await getTemplateIdByType(client);
  return json(200, { card: await projectCard(new TeamDirectory(client), card, undefined, templateIdByType) });
}

/**
 * Handle /api/cards/:id single resource routes (GET, PUT, DELETE).
 */
async function handleSingle(
  method: string,
  id: string,
  rawBody: string | null,
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
): Promise<LambdaResponse> {
  if (method === 'GET') {
    const readActor = await resolveInteractiveActor(client, event, 'work-read');
    if (!readActor.ok) return readActor.response;
    const card = await getCardConsistent(client, id);
    if (!card) {
      return {
        statusCode: 404,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Card not found' }),
      };
    }
    // Opening a teammate's Card exposes its Task execution actions; it does
    // not grant direct Card administration.
    const templateIdByType = await getTemplateIdByType(client);
    const tasks = await listTasksByCard(client, card.id);
    const projected = await projectCard(new TeamDirectory(client), card, tasks, templateIdByType);
    const linkedFrom = await cardBackReferences(client, card);
    const qnaProjection = await resolveCardQnaProjection(client, card).catch(() => ({
      mode: 'native' as const,
      qna: card.qna?.questionsSavedAt ? card.qna : undefined,
      shared: null,
    }));
    const { qna: _rawQna, ...projectedWithoutRawQna } = projected;
    return json(200, {
      card: {
        ...projectedWithoutRawQna,
        ...(qnaProjection.qna ? { qna: qnaProjection.qna } : {}),
        linkedFrom,
        ...(qnaProjection.shared ? { sharedQna: qnaProjection.shared.room, sharedQnaCourseCardId: qnaProjection.shared.courseCardId } : {}),
      },
    });
  }

  if (method === 'PUT') {
    const updateActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!updateActor.ok) return updateActor.response;
    const actor = updateActor.actor;
    // Parse body
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody!);
    } catch {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Invalid JSON' }),
      };
    }

    if (!body || typeof body !== 'object' || Object.keys(body).length === 0) {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Request body is empty or invalid' }),
      };
    }

    if (Object.hasOwn(body, 'version')) {
      return json(400, { error: 'version is response-only; use expectedVersion' });
    }
    if (!Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
      return json(400, { error: 'expectedVersion must be an integer greater than or equal to 1' });
    }
    const systemOwnedFields = [
      'status', 'taskCount', 'openTaskCount', 'completedAt', 'completedBy',
      'activeStageBeforeCompletion', 'manuallyArchived', 'auditEventRefs', 'selectedOptionalGroups',
      'counts', 'linkedFrom', 'excludedTemplateTasks', 'publicSite', 'livestream', 'dealId',
    ];
    const suppliedSystemField = systemOwnedFields.find((field) => Object.hasOwn(body, field));
    if (suppliedSystemField) {
      return json(400, { error: `${suppliedSystemField} is system-owned and cannot be updated directly` });
    }

    // Check card exists using the same strong snapshot used for its precondition.
    const existing = await getCardConsistent(client, id);
    if (!existing) {
      return {
        statusCode: 404,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'Card not found' }),
      };
    }
    if (!mayAdministerCard(actor, existing)) {
      return workAdminForbidden('Administering this Card requires its owner or an admin');
    }

    const owner = requestedOwner(body);
    if (owner.supplied && 'invalid' in owner) {
      return json(400, { error: 'ownerId must be a user id or null' });
    }
    if (owner.supplied && !('invalid' in owner) && !actor.testBypass) {
      const currentOwnerId = typeof existing.ownerId === 'string' ? existing.ownerId : null;
      if (owner.ownerId !== currentOwnerId) {
        if (!actor.isAdmin) return workAdminForbidden('Changing a Card owner requires an admin');
        const ownerError = await ownerAssignmentError(client, owner.ownerId);
        if (ownerError) return json(400, { error: ownerError });
      }
    }

    // Validate stage if provided
    const VALID_STAGES = ['preparation', 'announced', 'after-event'];
    if (body.stage !== undefined && !VALID_STAGES.includes(body.stage as string)) {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: `Invalid stage value. Must be one of: ${VALID_STAGES.join(', ')}` }),
      };
    }
    if (body.stage !== undefined && existing.status !== 'active' && existing.status !== 'parked') {
      return json(400, { error: 'stage is system-owned while a Card is completed' });
    }

    const refsError = validateCardRefs(body);
    if (refsError) {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: refsError }),
      };
    }
    const peopleError = validateCardPeople(body);
    if (peopleError) {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: peopleError }),
      };
    }
    const eventLinksError = cardEventLinksError(
      { cardLinks: body.cardLinks !== undefined ? normalizeCardLinks(body.cardLinks) : undefined, references: body.references },
      existing,
    );
    if (eventLinksError) return json(400, { error: eventLinksError, code: 'event_link_unsupported' });
    const publicFieldError = publicFieldsError(body, Array.isArray(body.people) ? body.people as string[] : existing.people);
    if (publicFieldError) return json(400, { error: publicFieldError });

    // Only allow updating known fields
    const allowedFields = [
      'title', 'description', 'anchorDate', 'endDate', 'references', 'cardLinks', 'tags', 'stage',
      'sourceDocIds', 'artifactRefs', 'intakeRefs',
      'people', 'sponsor', 'secondarySponsors', 'issueNumber', 'sponsored',
      'publicDescription', 'publicSpeakers',
      'weeklyNewsletterExclusionReason',
    ];
    if (body.sponsored !== undefined && typeof body.sponsored !== 'boolean') {
      return json(400, { error: 'sponsored must be a boolean' });
    }
    if (body.anchorDate !== undefined && body.anchorDate !== null
      && (typeof body.anchorDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(body.anchorDate))) {
      return json(400, { error: 'Invalid anchorDate format, expected YYYY-MM-DD' });
    }
    if (body.endDate !== undefined && body.endDate !== null
      && !/^\d{4}-\d{2}-\d{2}$/.test(body.endDate as string)) {
      return json(400, { error: 'Invalid endDate format, expected YYYY-MM-DD' });
    }
    const weeklyExclusion = body.weeklyNewsletterExclusionReason;
    if (weeklyExclusion !== undefined && weeklyExclusion !== null
      && (typeof weeklyExclusion !== 'string' || !weeklyExclusion.trim() || weeklyExclusion.trim().length > 500)) {
      return json(400, { error: 'weeklyNewsletterExclusionReason must be a non-empty reason of up to 500 characters or null' });
    }
    if (body.sponsored !== undefined && typeof body.sponsored !== 'boolean') {
      return json(400, { error: 'sponsored must be a boolean' });
    }
    const changingAnchorDate =
      body.anchorDate !== undefined &&
      (body.anchorDate ?? undefined) !== existing.anchorDate;
    const changingEventTime = body.eventTime !== undefined;
    if (
      (changingAnchorDate || changingEventTime) &&
      existing.eventTime?.eventKey &&
      existing.eventTime.status !== 'released'
    ) {
      const eventRecord = await getEventRecord(client, existing.eventTime.eventKey);
      const hasLiveInvite =
        (existing.calendarInvites || []).some((invite) => !invite.staleAt) ||
        Object.keys(existing.eventTime.googleEventIds || {}).length > 0;
      if (eventRecord && eventRecord.status !== 'released') {
        const targetDate = typeof body.anchorDate === 'string'
          ? body.anchorDate
          : existing.anchorDate || 'YYYY-MM-DD';
        return json(409, {
          error: `Card date is owned by event hold ${existing.eventTime.eventKey}. Use 'dataops event reschedule ${existing.id} --date ${targetDate}' so the calendar hold and Card move together.`,
          code: 'event_hold_owns_date',
          holdId: existing.eventTime.eventKey,
        });
      }
      if (hasLiveInvite) {
        return json(409, {
          error: `Card date is owned by a live calendar invite (${existing.eventTime.eventKey}). Use 'dataops cards time ${existing.id} --at "YYYY-MM-DD HH:MM"' to move it, or 'dataops cards invite remove ${existing.id} <event-id>' if the invite is gone.`,
          code: 'event_hold_owns_date',
          holdId: existing.eventTime.eventKey,
        });
      }
    }
    const updates: Record<string, unknown> = {};
    for (const field of allowedFields) {
      if (body[field] !== undefined) {
        if (field === 'issueNumber' && body[field] !== null) {
          updates[field] = String(body[field]).trim();
        } else if (field === 'cardLinks') {
          updates[field] = normalizeCardLinks(body[field]);
        } else if (field === 'weeklyNewsletterExclusionReason' && typeof weeklyExclusion === 'string') {
          updates[field] = weeklyExclusion.trim();
        } else {
          updates[field] = body[field];
        }
      }
    }
    if (body.eventTime !== undefined) {
      if (body.eventTime === null) {
        updates.eventTime = null;
      } else if (body.eventTime && typeof body.eventTime === 'object' && !Array.isArray(body.eventTime)) {
        const eventTimeInput = body.eventTime as Record<string, unknown>;
        try {
          const interval = cardEventInterval(
            eventTimeInput.at,
            eventTimeInput.duration ?? existing.eventTime?.durationMinutes ?? 60,
            eventTimeInput.tz ?? existing.eventTime?.timeZone ?? 'Europe/Berlin',
          );
          updates.eventTime = {
            ...interval,
            eventKey: existing.eventTime?.eventKey || `card:${existing.id}`,
            googleEventIds: {},
            sync: 'synced' as const,
            syncStartedAt: new Date().toISOString(),
          };
        } catch (error) {
          return json(400, { error: error instanceof Error ? error.message : 'Invalid eventTime' });
        }
      } else {
        return json(400, { error: 'eventTime must be { at, duration?, tz? } or null' });
      }
    }
    if (owner.supplied && !('invalid' in owner)) {
      updates.ownerId = owner.ownerId;
    }

    if (Object.keys(updates).length === 0) {
      return {
        statusCode: 400,
        headers: JSON_HEADERS,
        body: JSON.stringify({ error: 'No valid fields to update' }),
      };
    }

    const card = await updateCard(client, id, {
      expectedVersion: body.expectedVersion as number,
      patch: updates,
    });
    // Rescheduling the Card moves its dependent Tasks with it: an anchor
    // shift re-dates open Template Tasks to anchorDate + offset and shifts
    // open hand-owned Tasks by the same delta, so no per-Task edits are
    // needed. Cards with a live event hold or invitation reject the anchor
    // write above and move through the Event lifecycle instead.
    // A Q&A link or Event page saved after the invitation was written reaches the host's calendar copy now.
    // Never fails the Card write; the event preflight brings the copy up to date again at T-24h and T-1h.
    let hostCopy: Awaited<ReturnType<typeof refreshHostCopyAfterCardWrite>> | undefined;
    try { hostCopy = await refreshHostCopyAfterCardWrite(client, existing, card); }
    catch (failure) { console.error('Host copy refresh after Card write failed:', failure); }
    let movedTasks = 0;
    if (existing.anchorDate && card.anchorDate && card.anchorDate !== existing.anchorDate) {
      ({ updatedCount: movedTasks } = await redateCardTemplateTasks(client, card, {
        actorId: actor.id,
        previousAnchorDate: existing.anchorDate,
        reason: `Card anchorDate moved ${existing.anchorDate} -> ${card.anchorDate}`,
      }));
    }
    // A `sponsor-written` Card tag means the sponsor supplied the text, so a
    // linked stand-alone issue's Markdown step has nothing to do: skip it so
    // it leaves the today/overdue queue. Never fails the Card write.
    if (isSponsorWrittenCard(card)) {
      try {
        for (const linked of await listNewsletterIssuesByCardId(client, card.id)) {
          await syncStandaloneMarkdownTask(client, linked, actor.id || 'system');
        }
      } catch (failure) {
        console.error('Standalone Markdown step sync after Card tagging failed:', failure);
      }
    }
    const templateIdByType = await getTemplateIdByType(client);
    const projectedUpdated = await projectCard(new TeamDirectory(client), card, undefined, templateIdByType);
    const updatedQna = await resolveCardQnaProjection(client, card).catch(() => ({ mode: 'native' as const, qna: card.qna?.questionsSavedAt ? card.qna : undefined, shared: null }));
    const { qna: _rawUpdatedQna, ...updatedWithoutRawQna } = projectedUpdated;
    return json(200, {
      card: {
        ...updatedWithoutRawQna,
        ...(updatedQna.qna ? { qna: updatedQna.qna } : {}),
      },
      ...(body.title !== undefined ? { titleQuality: checkTitle(body.title, card.people) } : {}),
      ...(movedTasks ? { movedTasks } : {}),
      ...(hostCopy ? { hostCopy } : {}),
    });
  }

  if (method === 'DELETE') {
    // Deleting a Card removes every Task it contains: administration only an
    // admin performs, never the Card owner alone.
    const deleteActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!deleteActor.ok) return deleteActor.response;
    if (!deleteActor.actor.testBypass && !deleteActor.actor.isAdmin) {
      return workAdminForbidden('Deleting a Card requires an admin');
    }
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody || '');
    } catch {
      return json(400, { error: 'Request body with expectedVersion is required' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json(400, { error: 'Request body with expectedVersion is required' });
    }
    if (Object.hasOwn(body, 'version')) {
      return json(400, { error: 'version is response-only; use expectedVersion' });
    }
    if (!Number.isInteger(body.expectedVersion) || Number(body.expectedVersion) < 1) {
      return json(400, { error: 'expectedVersion must be an integer greater than or equal to 1' });
    }
    const deleted = await deleteCardCascade(
      client,
      id,
      body.expectedVersion as number,
      deleteActor.actor.id || 'system',
    );
    return json(200, { deleted });
  }

  // Method not allowed
  return {
    statusCode: 405,
    headers: JSON_HEADERS,
    body: JSON.stringify({ error: 'Method not allowed' }),
  };
}

/**
 * Handle /api/cards/:id/tasks sub-route (GET only).
 */
async function handleCardTasks(
  method: string,
  id: string,
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
): Promise<LambdaResponse> {
  if (method !== 'GET') {
    return {
      statusCode: 405,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Method not allowed' }),
    };
  }

  const readActor = await resolveInteractiveActor(client, event, 'work-read');
  if (!readActor.ok) return readActor.response;

  // Check card exists
  const card = await getCard(client, id);
  if (!card) {
    return {
      statusCode: 404,
      headers: JSON_HEADERS,
      body: JSON.stringify({ error: 'Card not found' }),
    };
  }

  const tasks = await listTasksByCard(client, id);
  const directory = new TeamDirectory(client);
  await directory.loadAll();
  const projected = await projectCard(directory, card, tasks);
  return json(200, {
    tasks: await projectTasks(directory, await attachLinkedCards(client, await attachPrerequisites(client, tasks))),
    owner: projected.owner,
    taskAssignees: projected.taskAssignees,
  });
}

/**
 * Handle /api/cards/:id/calendar-invites. This route lists invitations
 * (`?verify=1` asks Google which are gone and marks those stale), adopts an
 * existing event (POST), or unlinks one (DELETE). Unlinking removes the
 * reference on the Card and never deletes the Google event.
 */
async function handleCardCalendarInvites(
  method: string,
  id: string,
  rawBody: string | null,
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
): Promise<LambdaResponse> {
  if (method === 'PATCH') {
    const actor = await resolveInteractiveActor(client, event, 'work-write');
    if (!actor.ok) return actor.response;
    const card = await getCardConsistent(client, id);
    if (!card) return json(404, { error: 'Card not found' });
    if (!mayAdministerCard(actor.actor, card)) return workAdminForbidden('Administering this Card requires its owner or an admin');
    if (card.eventTime?.sync === 'syncing') return json(409, { error: 'The Card invitation is syncing; retry after it completes.' });
    let guests: string[];
    let dryRun: unknown;
    try { const parsed = JSON.parse(rawBody || '{}'); dryRun = parsed.dryRun; guests = parseCardGuests(parsed.guestEmails); }
    catch (error) { return json(400, { error: error instanceof Error ? error.message : 'Invalid guests' }); }
    if (dryRun !== undefined && typeof dryRun !== 'boolean') return json(400, { error: 'dryRun must be boolean' });
    const eventId = card.eventTime?.googleEventIds?.[HOLD_ORGANIZER];
    if (!eventId || !card.calendarInvites?.some(invite => invite.eventId === eventId && invite.calendar === HOLD_ORGANIZER && !invite.staleAt)) {
      return json(409, { error: 'The Card has no owned private organizer invitation. Create the private invitation before adding guests.' });
    }
    // A --skip-email Card owns a silent proposed hold (no attendees, calendar=none):
    // invite through the calendar-only path, which adds the guest and required
    // attendees and notifies via Google Calendar without the first-contact email.
    const intake = card.guestIntake?.status === 'skipped' && card.guestIntake.skipEmail ? await getGuestIntakeJob(client, card.guestIntake.jobId) : null;
    const silentHold = intake?.holdId ? await getEventRecord(client, intake.holdId) : null;
    if (intake && silentHold?.status === 'proposed' && silentHold.policy.guests.proposal !== true) {
      try {
        const result = await sendCalendarOnlyInvitation(client, card.id, { actor: actor.actor.id, extraGuests: guests, dryRun: dryRun === true });
        if (!result.dryRun) await updateCardAdditive(client, (await getCardConsistent(client, card.id))!, current => ({ guestEmails: [...new Set([...(current.guestEmails || []), ...guests])] }));
        const before = new Set(silentHold.guestEmails || []);
        return json(200, { ...result, added: result.guests.filter(g => !before.has(g)), viaCalendarOnlyInvitation: true });
      } catch (error) {
        if (error instanceof CalendarOnlyInviteError) return json(error.status, { error: error.message });
        throw error;
      }
    }
    if (dryRun === true) return json(200, { dryRun: true, eventId, calendar: HOLD_ORGANIZER, guests, note: 'Guests would be added to the existing private invitation; nothing was changed.' });
    try {
      const result = await addPrivateInviteGuests(card.eventTime!.eventKey, eventId, guests, await calendarInviteDeps({}, client));
      await updateCardAdditive(client, card, current => ({ guestEmails: [...new Set([...(current.guestEmails || []), ...guests])] }));
      return json(200, { eventId, calendar: HOLD_ORGANIZER, ...result });
    } catch (error) {
      return json(502, { error: error instanceof Error ? error.message : 'Private invitation update failed' });
    }
  }
  if (method === 'GET') {
    const readActor = await resolveInteractiveActor(client, event, 'work-read');
    if (!readActor.ok) return readActor.response;
    const card = await getCardConsistent(client, id);
    if (!card) return json(404, { error: 'Card not found' });
    if (!['1', 'true'].includes(String(event.queryStringParameters?.verify || ''))) {
      return json(200, { invites: card.calendarInvites || [] });
    }
    const verified = await verifyCardInvites(client, card, await calendarInviteDeps({}, client));
    return json(200, { invites: verified.card.calendarInvites || [], check: verified.check });
  }

  if (method === 'POST') {
    const writeActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!writeActor.ok) return writeActor.response;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return json(400, { error: 'Invalid JSON' });
    }
    const eventId = typeof body?.eventId === 'string' ? body.eventId.trim() : '';
    const calendar = typeof body?.calendar === 'string' ? body.calendar.trim() : '';
    const label = typeof body?.label === 'string' ? body.label.trim() : '';
    if (!/^[A-Za-z0-9_-]{5,1024}$/.test(eventId)) return json(400, { error: 'eventId must be a Google Calendar event id' });
    if (!calendar) return json(400, { error: 'calendar is required' });
    if (body?.label !== undefined && typeof body.label !== 'string') return json(400, { error: 'label must be a string' });
    if (label.length > 200) return json(400, { error: 'label must be 200 characters or fewer' });
    const existing = await getCardConsistent(client, id);
    if (!existing) return json(404, { error: 'Card not found' });
    if (!mayAdministerCard(writeActor.actor, existing)) {
      return workAdminForbidden('Administering this Card requires its owner or an admin');
    }
    try {
      const adopted = await adoptCardInvite(client, existing, {
        eventId, calendar, ...(label ? { label } : {}),
      }, await calendarInviteDeps({}, client), writeActor.actor.id);
      return json(200, {
        invite: adopted.invite,
        invites: adopted.card.calendarInvites || [],
        taskClosure: adopted.taskClosure,
      });
    } catch (error) {
      if (error instanceof CardInviteInputError) return json(400, { error: error.message, code: 'invalid_invite' });
      if (error instanceof CardInviteConflictError) return json(409, { error: error.message, code: 'invite_conflict' });
      if (error instanceof CardInviteGoogleError) return json(502, { error: error.message, code: 'invite_verification_failed' });
      throw error;
    }
  }

  if (method === 'DELETE') {
    const writeActor = await resolveInteractiveActor(client, event, 'work-write');
    if (!writeActor.ok) return writeActor.response;
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody || '{}');
    } catch {
      return json(400, { error: 'Invalid JSON' });
    }
    const eventId = typeof body?.eventId === 'string' ? body.eventId.trim() : '';
    const calendar = typeof body?.calendar === 'string' ? body.calendar.trim() : '';
    const deleteEvent = body?.deleteEvent === true;
    if (!eventId) return json(400, { error: 'eventId is required' });
    const existing = await getCardConsistent(client, id);
    if (!existing) return json(404, { error: 'Card not found' });
    if (!mayAdministerCard(writeActor.actor, existing)) {
      return workAdminForbidden('Administering this Card requires its owner or an admin');
    }
    try {
      const inviteDeps = deleteEvent ? await calendarInviteDeps({}, client) : undefined;
      const { card, removed } = await unlinkCardInvite(client, existing, eventId, calendar || undefined,
        inviteDeps ? { deleteEvent, deps: inviteDeps } : {});
      // A deleted invitation takes the host's own entry along.
      if (inviteDeps) await removeCardHostEntry(id, inviteDeps).catch((failure) => console.error('Host entry removal failed:', failure));
      return json(200, { removed, invites: card.calendarInvites || [] });
    } catch (error) {
      if (error instanceof CardInviteInputError) return json(404, { error: error.message, code: 'invite_not_linked' });
      if (error instanceof CardInviteConflictError) return json(409, { error: error.message, code: 'invite_conflict' });
      throw error;
    }
  }

  return json(405, { error: 'Method not allowed' });
}

export { handleCardRoutes, resolveCardRoutePath };

/**
 * Handle /api/cards/:id/host-copy: the host's private calendar copy of the
 * Card's event, which carries the Q&A links. GET shows what a sync would
 * change; POST rewrites the copy (`dryRun` only plans).
 */
async function handleCardHostCopy(method: string, id: string, rawBody: string | null, client: DynamoDBDocumentClient, event: LambdaEvent): Promise<LambdaResponse> {
  if (method !== 'GET' && method !== 'POST') return json(405, { error: 'Method not allowed' });
  const resolved = await resolveInteractiveActor(client, event, method === 'POST' ? 'work-write' : 'work-read');
  if (!resolved.ok) return resolved.response;
  const card = await getCardConsistent(client, id);
  if (!card) return json(404, { error: 'Card not found' });
  if (!card.eventTime) return json(409, { error: 'The Card has no event time', code: 'card_has_no_event' });
  let dryRun = false;
  if (method === 'POST') {
    if (!mayAdministerCard(resolved.actor, card)) return workAdminForbidden('Administering this Card requires its owner or an admin');
    let body: { dryRun?: unknown };
    try { body = JSON.parse(rawBody || '{}'); } catch { return json(400, { error: 'Invalid JSON body' }); }
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') return json(400, { error: 'dryRun must be boolean' });
    dryRun = body.dryRun === true;
  }
  const deps = await hostCopyDeps(client);
  return json(200, method === 'POST' && !dryRun ? await syncCardHostCopy(card, deps) : await previewCardHostCopy(card, deps));
}

async function handleCardTime(method: string, id: string, rawBody: string | null, client: DynamoDBDocumentClient, event: LambdaEvent): Promise<LambdaResponse> {
  if (method !== 'POST') return json(405, { error: 'Method not allowed' });
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const card = await getCardConsistent(client, id);
  if (!card) return json(404, { error: 'Card not found' });
  if (!mayAdministerCard(resolved.actor, card)) return workAdminForbidden('Administering this Card requires its owner or an admin');
  let interval;
  let guests: string[];
  let allowBusyDay = false;
  let listingOnly = false;
  let dedicatedZoom = false;
  try {
    const body = JSON.parse(rawBody || '{}');
    if (body.allowBusyDay !== undefined && typeof body.allowBusyDay !== 'boolean') throw new Error('allowBusyDay must be boolean');
    allowBusyDay = body.allowBusyDay === true;
    if (body.listingOnly !== undefined && typeof body.listingOnly !== 'boolean') throw new Error('listingOnly must be boolean');
    listingOnly = body.listingOnly === true;
    if (body.dedicatedZoom !== undefined && typeof body.dedicatedZoom !== 'boolean') throw new Error('dedicatedZoom must be boolean');
    dedicatedZoom = body.dedicatedZoom === true;
    if (dedicatedZoom && listingOnly) throw new Error('dedicatedZoom replaces the guest invite Zoom room and cannot be combined with listingOnly');
    interval = cardEventInterval(body.at, body.duration ?? card.eventTime?.durationMinutes ?? 60, body.tz ?? card.eventTime?.timeZone ?? 'Europe/Berlin');
    const eventLink = await eventLinkForEventCard(client, card);
    const holdLinked = eventLink ? await cardHasHoldInvite(client, card) : false;
    // The same rule syncCardInvite applies: a podcast keeps its guest invitation beside the public entry.
    const silent = isSilentPublicEvent(eventLink, holdLinked, (await getTemplate(client, card.templateId))?.type);
    if (silent && body.guestEmails !== undefined && body.guestEmails !== null
      && (!Array.isArray(body.guestEmails) || body.guestEmails.length > 0)) {
      throw new Error('Public event Cards create silent calendar entries and do not send guest invitations');
    }
    if (body.guestEmails !== undefined && body.guestEmails !== null) {
      guests = parseCardGuests(body.guestEmails);
    } else if (silent) {
      guests = [];
    } else {
      // A Card with a guest invitation keeps its guests even when an Event
      // page or Luma promo link exists, so re-timing never drops a live invite's attendees.
      guests = await cardGuests(client, card);
    }
  } catch (error) {
    return json(400, { error: error instanceof Error ? error.message : 'Invalid event time' });
  }
  // A Card whose first invitation owns an Event record moves through the Event lifecycle, so the event,
  // the Card anchor and the intake job never drift apart (the Card-invite path knows nothing of the Event).
  const linkedEvent = await getEventRecord(client, `hold_${card.id}`);
  // A Card whose listing has silent copies keeps the Card-invite path, which moves those legs with the
  // invitation; a listing that is only the public entry moves beside the Event here.
  const silentListingCopies = Object.keys(card.eventTime?.listing?.googleEventIds || {}).some(calendar => calendar !== PUBLIC_DTC_EVENTS_CALENDAR);
  if (linkedEvent && !silentListingCopies && (linkedEvent.status === 'proposed' || linkedEvent.status === 'approved')) {
    try {
      const sameGuests = !guests.length || [...guests].sort().join(',') === [...linkedEvent.guestEmails].sort().join(',');
      // The same slot and guests is not a reschedule: that would return an approved event to proposed,
      // reset the guests' responses and re-send the invitation. Only the public entry is synced.
      // An explicit --dedicated-zoom migration at the same slot still reschedules in place to replace
      // the legacy shared room with the event's own meeting (same invite identity, same attendees).
      // When the stored Card value is absent, the verified canonical private organizer location decides,
      // so real missing-field Cards are not ignored and dedicated/nonlegacy invites are never altered.
      const storedZoom = linkedEvent.renderValues?.zoomUrl || card.eventTime?.zoomUrl;
      let effectiveZoom = storedZoom;
      if (dedicatedZoom && !effectiveZoom) {
        const readDeps = await calendarInviteDeps({}, client);
        effectiveZoom = await effectiveInviteZoomUrl(card, linkedEvent.googleEventIds || {}, readDeps, linkedEvent.renderValues?.zoomUrl);
      }
      const sharedZoom = effectiveZoom === HOLD_ZOOM_LOCATION;
      const needsDedicatedMigration = dedicatedZoom && sharedZoom;
      const unchanged = linkedEvent.startIso === interval.startIso && linkedEvent.endIso === interval.endIso
        && linkedEvent.timeZone === interval.timeZone && sameGuests && !needsDedicatedMigration;
      let moved: Awaited<ReturnType<typeof rescheduleEvent>> | undefined;
      if (!unchanged) {
        const local = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: interval.timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
          .formatToParts(new Date(interval.startIso)).map(p => [p.type, p.value]));
        const baseDeps = await calendarInviteDeps({}, client);
        moved = await rescheduleEvent(client, card.id, { date: `${local.year}-${local.month}-${local.day}`, time: `${local.hour}:${local.minute}`, timeZone: interval.timeZone,
          durationMinutes: interval.durationMinutes, ...(guests.length ? { guestEmails: guests } : {}), actor: resolved.actor.id,
          ...((allowBusyDay || dedicatedZoom) ? { deps: { ...baseDeps, ...(allowBusyDay ? { allowBusyDay } : {}), ...(dedicatedZoom ? { dedicatedZoom } : {}) } } : {}) });
        const job = card.guestIntake ? await getGuestIntakeJob(client, card.guestIntake.jobId) : null;
        // Keep the intake job on the same slot so retry never replays the superseded date.
        if (job && job.status !== 'sent') {
          await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: guestIntakeItem({ ...job, requestedDate: moved.event.date, requestedTime: moved.event.time,
            timeZone: moved.event.timeZone, startIso: moved.event.startIso, updatedAt: new Date().toISOString() }) }));
        }
      }
      // Every Card with a registration link owns one public DTC events entry at the real event time, beside its invitation.
      const timed = !moved || moved.sync.state === 'synced' ? await getCardConsistent(client, card.id) : null;
      const publicEntry = timed ? await syncCardPublicEntry(client, timed, interval, await calendarInviteDeps({}, client), resolved.actor.id) : null;
      const lifecycleSync: HoldGoogleResult[] = moved ? [moved.sync.state === 'synced' ? { state: 'synced', eventIds: moved.sync.eventIds }
        : { state: 'deferred', reason: moved.sync.reason || 'The invitation did not sync.', eventIds: moved.sync.eventIds }] : [];
      const sync = mergeHoldGoogleResults(...lifecycleSync, ...(publicEntry ? [publicEntry.sync] : []));
      const fresh = await getCardConsistent(client, card.id);
      const overlaps = await collectOverlapFlags(client, {
        startIso: interval.startIso, endIso: interval.endIso, excludeHoldId: `hold_${card.id}`, excludeCardId: card.id,
      });
      return json(sync.state === 'synced' ? 200 : 502, {
        ...(moved || { event: linkedEvent }), sync, movedTasks: moved?.movedTasks ?? 0,
        card: await projectCard(new TeamDirectory(client), fresh || moved?.card || card, undefined, await getTemplateIdByType(client)),
        ...(publicEntry ? { publicEntry: publicEntry.sync } : {}),
        ...(sync.state === 'deferred' ? { error: sync.reason } : {}),
        overlapFlags: overlaps.flags,
        ...(overlaps.ownerUnavailable ? { overlapOwnerUnavailable: overlaps.ownerUnavailable } : {}),
      });
    } catch (error) {
      if (error instanceof EventInputError) return json(422, { error: error.message });
      if (error instanceof EventConflictError || error instanceof CardInviteConflictError) return json(409, { error: error.message });
      if (error instanceof CardVersionConflictError) return json(409, { error: 'Card invitation changed or is syncing; reload and retry' });
      if (error instanceof GuestInviteValidationError) return json(502, { error: error.message, code: 'guest_invite_validation_failed', problems: error.problems });
      throw error;
    }
  }
  const rescheduling = Boolean(
    card.eventTime?.startIso
    && (card.eventTime.startIso !== interval.startIso || card.eventTime.endIso !== interval.endIso),
  );
  let rescheduleChecklist;
  if (rescheduling) {
    try {
      rescheduleChecklist = await loadTaskChecklistDefinition(EVENT_RESCHEDULE_CHECKLIST_ID);
    } catch (error) {
      if (error instanceof TaskChecklistSourceError) return json(error.statusCode, { error: error.message });
      throw error;
    }
  }
  try {
    const deps = { ...(await calendarInviteDeps({}, client)), ...(allowBusyDay ? { allowBusyDay } : {}), ...(listingOnly ? { listingOnly } : {}), ...(dedicatedZoom ? { dedicatedZoom } : {}) };
    const verified = await verifyCardInvites(client, card, deps);
    // A live Card-owned guest invitation at the same slot and guests is not rewritten: that would
    // re-notify its guests and re-check an owner calendar for a slot it already holds. Only its
    // public entry is synced. An explicit --dedicated-zoom migration still rewrites the same slot
    // in place when the live invite still points at the legacy shared room.
    const current = verified.card;
    const sameGuests = guests.length > 0 && [...guests].sort().join(',') === [...(current.guestEmails || [])].sort().join(',');
    const liveInvite = Object.entries(current.eventTime?.googleEventIds || {}).filter(([calendar]) => calendar !== PUBLIC_DTC_EVENTS_CALENDAR);
    // When the stored Card value is absent, the verified canonical private organizer location decides,
    // so real missing-field Cards migrate once while dedicated/nonlegacy invites are never altered.
    let effectiveZoom = current.eventTime?.zoomUrl;
    if (dedicatedZoom && !effectiveZoom) {
      effectiveZoom = await effectiveInviteZoomUrl(current, current.eventTime?.googleEventIds || {}, deps);
    }
    const needsDedicatedMigration = dedicatedZoom && effectiveZoom === HOLD_ZOOM_LOCATION;
    const inviteUnchanged = verified.check.state === 'verified' && !rescheduling && sameGuests && !silentListingCopies
      && current.eventTime?.sync === 'synced' && current.eventTime.eventKey === `card:${card.id}` && current.eventTime.timeZone === interval.timeZone
      && !needsDedicatedMigration
      && liveInvite.length > 0 && liveInvite.every(([calendar, eventId]) => (current.calendarInvites || []).some(invite =>
        invite.calendar === calendar && invite.eventId === eventId && !invite.staleAt));
    const publicEntry = inviteUnchanged ? await syncCardPublicEntry(client, current, interval, deps, resolved.actor.id) : null;
    if (publicEntry) {
      const projected = await projectCard(new TeamDirectory(client), publicEntry.card, undefined, await getTemplateIdByType(client));
      const overlaps = await collectOverlapFlags(client, {
        startIso: interval.startIso, endIso: interval.endIso, excludeCardId: card.id,
      });
      return json(publicEntry.sync.state === 'synced' ? 200 : 502, {
        sync: publicEntry.sync, publicEntry: publicEntry.sync, card: projected, inviteCheck: verified.check, movedTasks: 0,
        ...(publicEntry.sync.state === 'deferred' ? { error: publicEntry.sync.reason } : {}),
        overlapFlags: overlaps.flags,
        ...(overlaps.ownerUnavailable ? { overlapOwnerUnavailable: overlaps.ownerUnavailable } : {}),
      });
    }
    const result = await syncCardInvite(client, verified.card, interval, guests, deps, resolved.actor.id);
    // The host's copy or own entry follows the invitation just written.
    if (result.sync.state === 'synced') await syncHostCopyAfterInviteWrite(client, card.id, deps);
    const rescheduleTask = rescheduleChecklist
      ? await ensureEventRescheduleTask(client, {
        sourceKey: `card-time:${card.id}:${card.eventTime?.startIso}:${card.eventTime?.endIso}:${interval.startIso}:${interval.endIso}`,
        title: String(card.title || 'Event'),
        date: interval.startIso,
        actorId: resolved.actor.id,
        checklist: rescheduleChecklist,
      })
      : null;
    const dated = await adoptEventDate(client, result.card, card.eventTime);
    const projectedDated = await projectCard(new TeamDirectory(client), dated.card, undefined, await getTemplateIdByType(client));
    const datedQna = await resolveCardQnaProjection(client, dated.card).catch(() => ({ mode: 'native' as const, qna: dated.card.qna?.questionsSavedAt ? dated.card.qna : undefined, shared: null }));
    const { qna: _rawDatedQna, ...datedWithoutRawQna } = projectedDated;
    const projected = {
      ...datedWithoutRawQna,
      ...(datedQna.qna ? { qna: datedQna.qna } : {}),
    };
    const overlaps = await collectOverlapFlags(client, {
      startIso: interval.startIso, endIso: interval.endIso, excludeCardId: card.id,
    });
    return json(result.sync.state === 'synced' ? 200 : 502, {
      ...result, card: projected, inviteCheck: verified.check, movedTasks: dated.movedTasks,
      ...(rescheduleTask ? { rescheduleTaskId: rescheduleTask.id } : {}),
      ...(result.sync.state === 'deferred' ? { error: result.sync.reason } : {}),
      overlapFlags: overlaps.flags,
      ...(overlaps.ownerUnavailable ? { overlapOwnerUnavailable: overlaps.ownerUnavailable } : {}),
    });
  } catch (error) {
    if (error instanceof CardVersionConflictError) return json(409, { error: 'Card invitation changed or is syncing; reload and retry' });
    if (error instanceof CardInviteConflictError) return json(409, { error: error.message });
    if (error instanceof CardInviteInputError) return json(422, { error: error.message });
    if (error instanceof CardInviteGoogleError) return json(502, { error: error.message, code: 'zoom_meeting_failed' });
    if (error instanceof GuestInviteValidationError) return json(502, { error: error.message, code: 'guest_invite_validation_failed', problems: error.problems });
    throw error;
  }
}

async function handleCardRedateTasks(
  method: string,
  id: string,
  rawBody: string | null,
  client: DynamoDBDocumentClient,
  event: LambdaEvent,
): Promise<LambdaResponse> {
  if (method !== 'GET' && method !== 'POST') return json(405, { error: 'Method not allowed' });
  const resolved = await resolveInteractiveActor(client, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!resolved.ok) return resolved.response;
  const card = await getCardConsistent(client, id);
  if (!card) return json(404, { error: 'Card not found', code: 'card_not_found' });
  if (!card.anchorDate) return json(400, { error: 'Card has no anchorDate to re-date Tasks from.' });
  if (!/^\d{4}-\d{2}-\d{2}$/.test(card.anchorDate) || Number.isNaN(Date.parse(`${card.anchorDate}T00:00:00Z`))) {
    return json(400, { error: 'Card anchorDate is not a calendar date; fix it before re-dating Tasks.' });
  }

  let dryRun = method === 'GET';
  if (method === 'POST' && rawBody?.trim()) {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return json(400, { error: 'Invalid JSON body' });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return json(400, { error: 'Request body must be a JSON object' });
    }
    if (body.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
      return json(400, { error: 'dryRun must be a boolean' });
    }
    dryRun = body.dryRun === true;
  }

  const result = await redateCardTemplateTasks(client, card, {
    dryRun,
    actorId: resolved.actor.id,
  });
  return json(200, result);
}

/**
 * /api/newsletter-issues/:id/draft — an issue's email, built, reviewed and
 * approved in DataOps, then handed to Relay as a finished payload.
 *
 *   POST   /draft                       start an empty draft (no Relay call)
 *   GET    /draft                       the draft: blocks, subject, approval, delivery
 *   PUT    /draft                       {version, subject?, previewText?}
 *   GET    /draft/render                the rendered email (?mode=editor marks incomplete blocks)
 *   POST   /draft/preview               render unsaved editor state; writes nothing
 *   GET    /draft/types                 block types with fields and defaults
 *   POST   /draft/blocks                {type, data?, position?}: add a block
 *   PUT    /draft/blocks/:blockId       {data, version}: save one block
 *   POST   /draft/blocks/:blockId/move  {direction: up|down} or {to}
 *   DELETE /draft/blocks/:blockId
 *   GET    /draft/revisions             audit history (?block=<id> filters)
 *   POST   /draft/sponsor-sync          {slot}: stage the slot's sponsor doc (local only)
 *   GET    /draft/events/check          the events_list block against DataOps' public events (read-only)
 *   POST   /draft/events/fill           {dryRun?}: write the block from those events (dryRun only shows the diff)
 *   POST   /draft/approve               owner: {version, payloadHash, note?}
 *   POST   /draft/test-send             owner: {requestId}; the test goes to Alexey and dev+orin@dtcdev.click
 *   POST   /draft/test-receipt          owner: {version, payloadHash, testRequestId}: the test email arrived and is right
 *   GET    /draft/sponsor-test          ?slot=primary|secondary: who a sponsor test would reach, and the tests sent (read-only)
 *   POST   /draft/sponsor-test          owner: {slot, recipient, version, payloadHash, requestId}: the approved email to the
 *                                       booked sponsor from Orin, Cc Alexey; never Relay, never the draft's state
 *   POST   /draft/sponsor-test/recipient
 *                                       owner: {slot, messageId, dryRun?}: record the sender of the sponsor's own request (a Gmail
 *                                       message in Orin's mailbox, from a Contact of the booked organization) as the slot's proof
 *                                       recipient; the booking route is kept and nothing is sent
 *   POST   /draft/schedule              owner: {scheduledAt, payloadHash, version, requestId}; needs a current receipt
 *   POST   /draft/cancel                owner: cancel the Relay schedule
 *   GET    /draft/delivery              delivery status (?refresh=1 reads Relay; owner)
 *
 * Only the owner identity routes ever send to Relay, and only an approved, frozen
 * payload (../newsletter/relayTransport.ts). The one other Relay call: an
 * edit of a scheduled draft cancels that schedule first, verified with Relay,
 * and fails without changing anything if Relay cannot confirm it.
 */
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { LambdaEvent, LambdaResponse } from '../types';
import { json, parseJsonObjectEventOrEmpty } from '../http';
import { headerValue } from '../httpHeaders';
import { resolveNewsletterIssue, type NewsletterIssue } from '../db/newsletterIssues';
import { resolveInteractiveActor, type VerifiedActor } from '../identity/actor';
import { isOwnerEmail, OWNER_IDENTITIES_LABEL } from '../identity/operatingIdentities';
import {
  BLOCK_TYPES,
  BlockValidationError,
  FIELD_KINDS,
  FIELD_LABELS,
  blockLabel,
  changedFields,
  type IssueBlockSet,
} from '../newsletter/blocks';
import { BlockSetVersionConflict, listBlockRevisions, requireBlockSet } from '../newsletter/blocksStore';
import {
  addBlock,
  BlocksError,
  createDraft,
  deleteBlock,
  editBlock,
  moveBlock,
  updateDetails,
  type BlockActor,
} from '../newsletter/blocksEdit';
import { byPosition, docOwned, pinnedIndex, sponsorSlotOf, type SponsorDocUrls } from '../newsletter/blocksLayout';
import { approvalState, approveDraft, draftSendTime, LOCKED_DELIVERY, renderDraft, testReceiptState, webViewUrl } from '../newsletter/draftApproval';
import { renderIssueEmail } from '../newsletter/emailRender';
import {
  cancelScheduled,
  recordTestReceipt,
  refreshDelivery,
  RelayError,
  relayAudience,
  scheduleApproved,
  TEST_RECIPIENTS,
  testSendApproved,
} from '../newsletter/relayTransport';
import { escalateRelayFailure } from '../newsletter/sendGateAlerts';
import { recordSponsorProofRecipient } from '../newsletter/sponsorProof';
import { listSponsorTests, sendSponsorTest, sponsorTestTarget } from '../newsletter/sponsorTest';
import { mergeEventsBlock, checkEventsBlock, eventsCheckMessage, eventsWindow, loadNewsletterEvents, type EventsCheck } from '../newsletter/eventsList';
import { docIdFromUrl, syncSponsorSlot } from '../newsletter/sponsorBlocks';
import { syncStandaloneMarkdownTask } from '../newsletter/markdownTask';
import { getSponsorDoc } from '../db/sponsorDocs';
import { sponsorGuidelineWarnings } from '../newsletter/sponsorGuidelines';
import { sponsorDocPortalBaseUrl } from './sponsorDocs';
import { savePublicImage } from '../publicImages';
import { FileStorageError } from '../storage';
import { extractMultipartImageBuffer, publicImagePayload } from './publicImages';

const blockActor = (actor: VerifiedActor): BlockActor => ({ id: actor.id, name: actor.user?.name || actor.user?.email || null });

/**
 * An owner: one of the owner identities (OWNER_IDENTITIES), an admin signed in
 * as a person (browser session or the CLI's personal login), never a scoped
 * API token.
 */
export function isNewsletterOwner(actor: VerifiedActor, event: LambdaEvent): boolean {
  return Boolean(
    actor.isAdmin
      && actor.user
      && isOwnerEmail(String(actor.user.email || ''))
      && !headerValue(event.headers, 'x-api-token-id'),
  );
}

const ownerOnly = () => json(403, {
  error: `Only an owner (${OWNER_IDENTITIES_LABEL}, signed in personally) can approve, test-send, confirm a test or schedule a newsletter.`,
  code: 'newsletter_owner_required',
});

/** Host an uploaded `data:image/...` visual and return its public https URL. */
export function dataImageHost(event: LambdaEvent) {
  return async (dataUrl: string): Promise<string> => {
    const match = /^data:image\/(?:png|jpe?g|gif|webp);base64,(.+)$/is.exec(dataUrl);
    if (!match) throw new Error('The sponsor document graphics is an unsupported data: URL; upload a PNG, JPEG, GIF or WebP.');
    return publicImagePayload(await savePublicImage(Buffer.from(match[1], 'base64')), event).url;
  };
}

export const sponsorDocUrls = (issue: { slots?: Record<string, { documentUrl?: string } | undefined> }): SponsorDocUrls => ({
  primary: issue.slots?.primary?.documentUrl,
  secondary: issue.slots?.secondary?.documentUrl,
});

const fieldSpecs = (type: string, data: Record<string, string>) => {
  const spec = BLOCK_TYPES[type];
  return (spec?.fields || Object.keys(data)).map((name) => ({
    name,
    label: FIELD_LABELS[name] || name,
    kind: FIELD_KINDS[name] || 'text',
    required: Boolean(spec?.required.includes(name)),
    default: spec?.defaults[name] || '',
  }));
};

/** The draft as the API returns it: ordered blocks with field specs and rules, approval and delivery state. */
export function draftView(set: IssueBlockSet, issue: Pick<NewsletterIssue, 'id' | 'kind' | 'slots' | 'publicationDate' | 'publicationTime'>, viewer?: { owner: boolean }) {
  const urls = sponsorDocUrls(issue);
  const ordered = byPosition(set.blocks);
  const pin = pinnedIndex(ordered);
  const render = renderDraft(set, { kind: issue.kind, slots: issue.slots, ...draftSendTime(set, issue) });
  const problemsByBlock = new Map<string, string[]>();
  for (const problem of render.problems) {
    if (problem.blockId) problemsByBlock.set(problem.blockId, [...(problemsByBlock.get(problem.blockId) || []), problem.message]);
  }
  const locked = Boolean(set.delivery && LOCKED_DELIVERY.has(set.delivery.state));
  return {
    issueId: set.issueId,
    subject: set.subject,
    previewText: set.previewText,
    version: set.version,
    createdAt: set.createdAt,
    updatedAt: set.updatedAt,
    locked,
    blocks: ordered.map((block, index) => {
      const sponsor = sponsorSlotOf(block.type);
      const owned = docOwned(block, urls);
      return {
        id: block.id,
        position: block.position,
        type: block.type,
        label: blockLabel(block.type),
        data: block.data,
        version: block.version,
        updatedAt: block.updatedAt,
        updatedByName: block.updatedByName,
        fields: fieldSpecs(block.type, block.data),
        problems: problemsByBlock.get(block.id) || [],
        sponsor,
        // Sponsor copy changes only through its linked doc; a scheduled draft stays
        // editable (the save unschedules it first).
        readOnly: Boolean(sponsor),
        pinned: sponsor === 'primary',
        canMove: sponsor !== 'primary' && !(pin >= 0 && index < pin),
        canDelete: !owned,
        sponsorDocUrl: sponsor ? urls[sponsor] || null : null,
      };
    }),
    sponsorSync: set.sponsorSync || {},
    sponsorSlots: { primary: Boolean(urls.primary), secondary: Boolean(urls.secondary) },
    problems: render.problems,
    payloadHash: render.payloadHash,
    approval: {
      state: approvalState(set, render),
      ...(set.approval || {}),
      approval: approvalState(set, render) === 'current' ? (set.approval?.approval || 'human') : 'none',
    },
    testReceipt: { state: testReceiptState(set, render), ...(set.testReceipt || {}) },
    testRecipients: [...TEST_RECIPIENTS],
    lastTest: set.lastTest || null,
    delivery: set.delivery || null,
    relayAudience: relayAudience(),
    webViewUrl: webViewUrl(set.webViewToken),
    canApprove: Boolean(viewer?.owner),
  };
}

/** Sponsor blocks are listed (for their field specs) but never addable: they come only from a sponsor doc. */
export function blockTypesView() {
  return Object.entries(BLOCK_TYPES).map(([type, spec]) => {
    const slot = sponsorSlotOf(type);
    return {
      type,
      label: spec.label,
      addable: !slot,
      fields: fieldSpecs(type, {}),
    };
  });
}

function failure(error: unknown): LambdaResponse {
  if (error instanceof BlocksError) return json(error.status, { error: error.message, code: error.code, ...error.detail });
  if (error instanceof RelayError) return json(error.status, { error: error.message, code: error.code });
  if (error instanceof BlockValidationError) return json(400, { error: error.message, code: 'block_invalid', fields: error.errors });
  if (error instanceof BlockSetVersionConflict) return json(409, { error: error.message, code: 'draft_version_conflict' });
  throw error;
}

const MAX_PREVIEW_BLOCKS = 60;

/** Unsaved editor state -> render input; tolerant (it is only a preview) but bounded. */
function previewInput(body: Record<string, unknown>, set: IssueBlockSet, kind: NewsletterIssue['kind']) {
  const rawBlocks = Array.isArray(body.blocks) ? body.blocks.slice(0, MAX_PREVIEW_BLOCKS) : byPosition(set.blocks);
  const blocks = rawBlocks
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
    .map((item) => {
      const data: Record<string, string> = {};
      const source = item.data && typeof item.data === 'object' ? (item.data as Record<string, unknown>) : {};
      for (const [name, value] of Object.entries(source)) if (typeof value === 'string' && FIELD_KINDS[name]) data[name] = value.slice(0, 100_000);
      return { id: String(item.id || ''), type: String(item.type || ''), data };
    })
    .filter((item) => BLOCK_TYPES[item.type]);
  return {
    kind,
    subject: typeof body.subject === 'string' ? body.subject.slice(0, 500) : set.subject,
    previewText: typeof body.previewText === 'string' ? body.previewText.slice(0, 500) : set.previewText,
    blocks,
    webViewUrl: webViewUrl(set.webViewToken),
  };
}

/** Compare the issue's events_list block with DataOps' public events (send date to two weeks later). */
async function eventsReadiness(client: DynamoDBDocumentClient, issue: NewsletterIssue, set: IssueBlockSet): Promise<EventsCheck> {
  const window = eventsWindow(issue.publicationDate);
  const block = set.blocks.find((item) => item.type === 'events_list');
  return checkEventsBlock(block ? block.data?.events || '' : null, await loadNewsletterEvents(client, window.from, window.to, issue.kind === 'weekly'), window);
}

/** Approve, test-send and schedule refuse an issue whose Upcoming Events block misses events, unless overridden. */
async function assertEventsReady(client: DynamoDBDocumentClient, issue: NewsletterIssue, body: Record<string, unknown>): Promise<void> {
  if (body.allowMissingEvents === true) return;
  const check = await eventsReadiness(client, issue, await requireBlockSet(client, issue.id));
  if (!check.ok) throw new BlocksError(eventsCheckMessage(check), 422, 'events_list_incomplete', { eventsCheck: check });
}

export async function handleNewsletterDraftRoutes(
  issueRef: string,
  rest: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse> {
  const readOnly = method === 'GET' || (method === 'POST' && rest === '/preview');
  const resolved = await resolveInteractiveActor(client, event, readOnly ? 'work-read' : 'work-write');
  if (!resolved.ok) return resolved.response;
  const issue = await resolveNewsletterIssue(client, issueRef);
  if (!issue) return json(404, { error: 'Newsletter issue not found', code: 'issue_not_found' });
  const actor = blockActor(resolved.actor);
  const owner = isNewsletterOwner(resolved.actor, event);
  const body = method === 'GET' || method === 'DELETE' ? {} : parseJsonObjectEventOrEmpty(event);
  if (!body) return json(400, { error: 'Invalid JSON' });
  const urls = sponsorDocUrls(issue);
  const view = (set: IssueBlockSet) => draftView(set, issue, { owner });

  try {
    if (rest === '' || rest === '/') {
      if (method === 'GET') return json(200, { issueId: issue.id, draft: view(await requireBlockSet(client, issue.id)) });
      if (method === 'POST') {
        let set = await createDraft(client, issue, actor);
        const staged = [];
        for (const slot of ['primary', 'secondary'] as const) {
          const docId = docIdFromUrl(urls[slot]);
          const doc = docId ? await getSponsorDoc(client, docId) : null;
          if (doc) staged.push(await syncSponsorSlot(client, issue, slot, doc, actor, {}, { hostDataImage: dataImageHost(event) }));
        }
        if (staged.length) set = await requireBlockSet(client, issue.id);
        return json(201, { issueId: issue.id, draft: view(set), sponsorStaging: staged });
      }
      if (method === 'PUT') {
        const result = await updateDetails(client, issue.id, { subject: body.subject, previewText: body.previewText, expectedVersion: body.version }, actor, issue.kind);
        return json(200, { issueId: issue.id, changed: result.changed, draft: view(result.set) });
      }
      return json(405, { error: 'Method not allowed' });
    }
    if (rest === '/render') {
      if (method !== 'GET') return json(405, { error: 'Method not allowed' });
      const set = await requireBlockSet(client, issue.id);
      const render = renderDraft(set, { kind: issue.kind, editor: event.queryStringParameters?.mode === 'editor', slots: issue.slots, ...draftSendTime(set, issue) });
      return json(200, {
        issueId: issue.id,
        render,
        approval: {
          state: approvalState(set, render),
          ...(set.approval || {}),
          approval: approvalState(set, render) === 'current' ? (set.approval?.approval || 'human') : 'none',
        },
      });
    }
    if (rest === '/preview') {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      const set = await requireBlockSet(client, issue.id);
      const email = renderIssueEmail(previewInput(body, set, issue.kind));
      return json(200, { issueId: issue.id, preview: email });
    }
    if (rest === '/types') {
      if (method !== 'GET') return json(405, { error: 'Method not allowed' });
      return json(200, { issueId: issue.id, types: blockTypesView() });
    }
    if (rest === '/revisions') {
      if (method !== 'GET') return json(405, { error: 'Method not allowed' });
      await requireBlockSet(client, issue.id);
      const filter = event.queryStringParameters?.block || '';
      const revisions = (await listBlockRevisions(client, issue.id))
        .filter((revision) => !filter || revision.blockId === filter)
        .map((revision) => ({ ...revision, label: revision.blockType === 'draft' || revision.blockType === 'details' ? revision.blockType : blockLabel(revision.blockType), changes: changedFields(revision.before, revision.after) }));
      return json(200, { issueId: issue.id, revisions });
    }
    if (rest === '/sponsor-sync') {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      const slot = String(body.slot || '');
      if (slot !== 'primary' && slot !== 'secondary') return json(400, { error: 'slot must be primary or secondary', code: 'slot_invalid' });
      const docId = docIdFromUrl(urls[slot]);
      if (!docId) return json(422, { error: `The ${slot} slot of this issue has no sponsor document.`, code: 'sponsor_doc_missing' });
      const doc = await getSponsorDoc(client, docId);
      if (!doc) return json(404, { error: `Sponsor document ${docId} was not found.`, code: 'sponsor_doc_not_found' });
      const result = await syncSponsorSlot(client, issue, slot, doc, actor, { dryRun: body.dryRun === true }, { hostDataImage: dataImageHost(event) });
      const current = await requireBlockSet(client, issue.id);
      return json(result.status === 'failed' ? 409 : 200, {
        issueId: issue.id,
        result,
        summary: result.message,
        warnings: await sponsorGuidelineWarnings(doc, sponsorDocPortalBaseUrl(event)),
        ...(result.status === 'failed' ? { error: result.message, code: 'sponsor_sync_failed' } : {}),
        draft: view(current),
      });
    }
    if (rest === '/events/check') {
      if (method !== 'GET') return json(405, { error: 'Method not allowed' });
      const check = await eventsReadiness(client, issue, await requireBlockSet(client, issue.id));
      return json(200, { issueId: issue.id, eventsCheck: check, ...(check.ok ? {} : { warning: eventsCheckMessage(check) }) });
    }
    if (rest === '/events/fill') {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      const window = eventsWindow(issue.publicationDate);
      const events = await loadNewsletterEvents(client, window.from, window.to, issue.kind === 'weekly');
      const set = await requireBlockSet(client, issue.id);
      const block = set.blocks.find((item) => item.type === 'events_list');
      const before = block?.data?.events || '';
      const { lines, kept, removedWeeklyExclusions } = mergeEventsBlock(before, events);
      const after = lines.join('\n');
      const noRegistration = events.filter((item) => item.registrationMissing && !item.excluded).map((item) => ({ date: item.date, title: item.title, link: item.link }));
      const summary = { issueId: issue.id, window, count: lines.length, kept, noRegistration, excluded: events.filter((item) => item.excluded).map((item) => ({ date: item.date, title: item.title, reason: item.excluded })), before, after, changed: before !== after };
      if (body.dryRun === true) return json(200, { ...summary, dryRun: true });
      if (!removedWeeklyExclusions && !events.some((item) => !item.excluded)) return json(422, { error: `No public events between ${window.from} and ${window.to}; the block is left as it is.`, code: 'no_events', ...summary });
      if (summary.changed) {
        if (block) await editBlock(client, issue.id, block.id, { data: { ...block.data, events: after }, expectedVersion: block.version }, actor, urls);
        else await addBlock(client, issue.id, { type: 'events_list', data: { events: after } }, urls, actor);
      }
      return json(200, { ...summary, dryRun: false, draft: view(await requireBlockSet(client, issue.id)) });
    }
    if (rest === '/approve' || rest === '/test-send' || rest === '/test-receipt' || rest === '/schedule' || rest === '/cancel') {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      if (!owner) return ownerOnly();
      if (rest === '/approve' || rest === '/test-send' || rest === '/schedule') await assertEventsReady(client, issue, body);
      if (rest === '/approve') {
        const result = await approveDraft(client, issue.id, { expectedVersion: body.version, payloadHash: body.payloadHash, note: body.note, approvalRef: body.approvalRef }, actor);
        await syncStandaloneMarkdownTask(client, issue, actor.id, { draftApproved: true });
        return json(200, { issueId: issue.id, draft: view(result.set), payloadHash: result.payload.payloadHash });
      }
      if (rest === '/test-send') {
        try {
          const result = await testSendApproved(client, issue, { emails: body.emails, requestId: body.requestId }, actor);
          return json(result.status === 'provider_accepted' || result.replayed ? 200 : 502, {
            issueId: issue.id,
            testSend: result,
            draft: view(await requireBlockSet(client, issue.id)),
          });
        } catch (error) {
          // A Relay auth/transport failure is escalated the same day (urgent
          // Task for Orin, email to Orin Cc Alexey), never parked as HOLD.
          if (error instanceof RelayError) await escalateRelayFailure(client, { issue, operation: 'test-send', error });
          throw error;
        }
      }
      if (rest === '/test-receipt') {
        const result = await recordTestReceipt(client, issue, { version: body.version, payloadHash: body.payloadHash, testRequestId: body.testRequestId }, actor);
        return json(200, { issueId: issue.id, testReceipt: result.receipt, draft: view(result.set) });
      }
      if (rest === '/schedule') {
        try {
          const result = await scheduleApproved(
            client,
            issue,
            { scheduledAt: body.scheduledAt, payloadHash: body.payloadHash, expectedVersion: body.version, requestId: body.requestId },
            actor,
          );
          return json(200, { issueId: issue.id, delivery: result.delivery, adopted: result.adopted, replayed: result.replayed, draft: view(result.set) });
        } catch (error) {
          if (error instanceof RelayError) await escalateRelayFailure(client, { issue, operation: 'schedule', error });
          throw error;
        }
      }
      const result = await cancelScheduled(client, issue, actor);
      return json(200, { issueId: issue.id, delivery: result.delivery, draft: view(result.set) });
    }
    if (rest === '/sponsor-test') {
      if (method === 'GET') {
        const target = await sponsorTestTarget(client, issue, event.queryStringParameters?.slot || 'primary');
        return json(200, { issueId: issue.id, sponsorTest: target, sponsorTests: await listSponsorTests(client, issue.id) });
      }
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      if (!owner) return ownerOnly();
      const result = await sendSponsorTest(
        client,
        issue,
        { slot: body.slot, sponsor: body.sponsor, recipient: body.recipient, version: body.version, payloadHash: body.payloadHash, requestId: body.requestId },
        actor,
      );
      const state = result.record.state;
      const ok = result.replayed || state === 'sent';
      return json(ok ? 200 : state === 'failed' ? 502 : 504, {
        issueId: issue.id,
        ...(ok ? {} : { error: result.record.error || `The sponsor test was ${state}.`, code: state === 'failed' ? 'sponsor_test_failed' : 'sponsor_test_unknown' }),
        sponsorTest: result.record,
        replayed: result.replayed,
        draft: view(await requireBlockSet(client, issue.id)),
      });
    }
    if (rest === '/sponsor-test/recipient') {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      if (!owner) return ownerOnly();
      const result = await recordSponsorProofRecipient(
        client,
        issue,
        { slot: body.slot, messageId: body.messageId, dryRun: body.dryRun === true },
        actor,
      );
      return json(200, {
        issueId: issue.id,
        dryRun: result.dryRun,
        replayed: result.replayed,
        sponsorProofRecipient: result.proof,
        sponsorTest: await sponsorTestTarget(client, issue, body.slot),
      });
    }
    if (rest === '/delivery') {
      if (method !== 'GET') return json(405, { error: 'Method not allowed' });
      if (event.queryStringParameters?.refresh === '1') {
        if (!owner) return ownerOnly();
        return json(200, { issueId: issue.id, delivery: await refreshDelivery(client, issue) });
      }
      return json(200, { issueId: issue.id, delivery: (await requireBlockSet(client, issue.id)).delivery || null });
    }
    if (rest === '/blocks') {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      const added = await addBlock(client, issue.id, { type: body.type, data: body.data, position: body.position }, urls, actor);
      const draft = view(added.set);
      return json(201, { issueId: issue.id, block: draft.blocks.find((item) => item.id === added.block.id), draft });
    }
    const moveMatch = rest.match(/^\/blocks\/([^/]+)\/move$/);
    if (moveMatch) {
      if (method !== 'POST') return json(405, { error: 'Method not allowed' });
      const moved = await moveBlock(client, issue.id, decodeURIComponent(moveMatch[1]), { to: body.to, direction: body.direction }, urls, actor);
      return json(200, { issueId: issue.id, draft: view(moved.set) });
    }
    const blockMatch = rest.match(/^\/blocks\/([^/]+)$/);
    if (blockMatch) {
      const blockId = decodeURIComponent(blockMatch[1]);
      if (method === 'DELETE') {
        const removed = await deleteBlock(client, issue.id, blockId, urls, actor);
        return json(200, { issueId: issue.id, deleted: blockId, draft: view(removed.set) });
      }
      if (method !== 'PUT') return json(405, { error: 'Method not allowed' });
      const result = await editBlock(client, issue.id, blockId, { data: body.data, expectedVersion: body.version }, actor, urls);
      return json(200, { issueId: issue.id, changed: result.changed, draft: view(result.set) });
    }
    return json(404, { error: 'Not found' });
  } catch (error) {
    return failure(error);
  }
}

/** Upload an image for a block (`POST /api/newsletter-issues/:id/images`) to durable public hosting. */
export async function handleNewsletterImageUpload(issueRef: string, event: LambdaEvent, client: DynamoDBDocumentClient): Promise<LambdaResponse> {
  const resolved = await resolveInteractiveActor(client, event, 'work-write');
  if (!resolved.ok) return resolved.response;
  const issue = await resolveNewsletterIssue(client, issueRef);
  if (!issue) return json(404, { error: 'Newsletter issue not found', code: 'issue_not_found' });
  try {
    const saved = await savePublicImage(extractMultipartImageBuffer(event));
    return json(201, { issueId: issue.id, image: publicImagePayload(saved, event) });
  } catch (error) {
    if (error instanceof FileStorageError) return json(error.statusCode, { error: error.message, code: error.code });
    throw error;
  }
}

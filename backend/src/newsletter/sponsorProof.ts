/**
 * A distinct recipient for a slot's sponsor test (docs/newsletter-email.md
 * "Sponsor test copy"), for when the sponsor's production contact is not the
 * address `email-sponsor` used, or the booking has no recorded route.
 *
 * It is recorded from one message in Orin's mailbox: the sponsor's own request,
 * sent to Orin by an address that belongs to a live Contact of the slot's
 * booked organization (inside the booking thread when the slot has a route).
 * No address is typed. The slot's route is never edited: the record is a
 * separate item bound to the current booking (sponsor, organization, route),
 * so rebooking or a new route retires it. Only the owner may record it, and
 * nothing is sent.
 */
import { createHash } from 'crypto';
import { GetCommand, PutCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

import type { NewsletterIssue, NewsletterSlotPosition } from '../db/newsletterIssues';
import { listCrmRecords } from '../db/sponsorCrm';
import { TABLE_ARTIFACTS } from '../db/tableNames';
import { isBlockedRecipient, isOwnOrganization, OWNER_WORK_EMAIL } from '../identity/operatingIdentities';
import { GmailMessageRouteError, readOrinMessageHeaders, type GmailMessageHeaders } from '../sponsorDocs/gmailMessageRoute';
import { SPONSOR_DOC_EMAIL_FROM } from '../sponsorDocs/emailDelivery';
import type { BlockActor } from './blocksEdit';
import { BlocksError } from './blocksErrors';
import { appendBlockRevisions } from './blocksStore';
import { requireSponsorRoute, SponsorRouteError } from './sponsorRoute';

export interface SponsorProofRecipient {
  slot: NewsletterSlotPosition;
  sponsor: string;
  organizationId: string;
  recipient: string;
  contactId: string;
  /** The Gmail message in Orin's mailbox that asked for the proof. */
  messageId: string;
  threadId: string;
  /** The booking this applies to; see `bookingKey`. */
  bookingKey: string;
  /** The recorded route's address when the proof does not go there; null when the slot has no route. */
  routeTo: string | null;
  recordedAt: string;
  recordedBy: string;
  recordedByName?: string | null;
}

let readMessageForTests: ((messageId: string) => Promise<GmailMessageHeaders>) | undefined;

export function setSponsorProofMessageReaderForTests(reader?: (messageId: string) => Promise<GmailMessageHeaders>): void {
  readMessageForTests = reader;
}

const proofKey = (issueId: string, slot: string) => ({ PK: `NL_DELIVERY#${issueId}`, SK: `SPONSOR_PROOF_RECIPIENT#${slot}` });

type Booking = Pick<NewsletterIssue, 'id' | 'kind' | 'slots'>;

function recordedRoute(issue: Booking, slot: NewsletterSlotPosition) {
  try {
    return requireSponsorRoute(issue.slots?.[slot]?.route, `The ${slot} slot of ${issue.id}`);
  } catch (error) {
    if (error instanceof SponsorRouteError) return null;
    throw error;
  }
}

/** What the proof is bound to: the sponsor, its organization and the slot's route. */
export function proofBookingKey(issue: Booking, slot: NewsletterSlotPosition): string {
  const booked = issue.slots?.[slot];
  const route = recordedRoute(issue, slot);
  return createHash('sha256')
    .update(JSON.stringify([String(booked?.sponsor || '').trim(), String(booked?.organizationId || '').trim(), route?.to.toLowerCase() || '', route?.threadRef || '']))
    .digest('hex');
}

/** The slot's proof recipient while it still applies to the current booking, else null. */
export async function currentSponsorProof(client: DynamoDBDocumentClient, issue: Booking, slot: NewsletterSlotPosition): Promise<SponsorProofRecipient | null> {
  const item = (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: proofKey(issue.id, slot), ConsistentRead: true }))).Item;
  if (!item || item.bookingKey !== proofBookingKey(issue, slot)) return null;
  const { PK: _pk, SK: _sk, ...rest } = item;
  return rest as unknown as SponsorProofRecipient;
}

export interface SponsorProofOutcome {
  proof: SponsorProofRecipient;
  dryRun: boolean;
  replayed: boolean;
}

/**
 * Validate (and unless `dryRun`, record) the proof recipient for `slot` from
 * the Gmail request `messageId`. The recipient is the message's sender.
 */
export async function recordSponsorProofRecipient(
  client: DynamoDBDocumentClient,
  issue: Booking,
  input: { slot: unknown; messageId: unknown; dryRun?: boolean },
  actor: BlockActor,
): Promise<SponsorProofOutcome> {
  const slot = String(input.slot || '').trim();
  if (slot !== 'primary' && !(slot === 'secondary' && issue.kind === 'weekly')) {
    throw new BlocksError(`slot must be primary${issue.kind === 'weekly' ? ' or secondary' : ''}.`, 400, 'slot_invalid');
  }
  const position = slot as NewsletterSlotPosition;
  const messageId = String(input.messageId || '').trim();
  if (!/^[A-Za-z0-9]{6,64}$/.test(messageId)) throw new BlocksError('messageId is required: the Gmail message id of the sponsor\'s request.', 400, 'message_id_invalid');

  const booked = issue.slots?.[position];
  const sponsor = String(booked?.sponsor || '').trim();
  const organizationId = String(booked?.organizationId || '').trim();
  if (!sponsor) throw new BlocksError(`The ${position} slot has no booked sponsor.`, 422, 'sponsor_proof_not_ready');
  if (isOwnOrganization({ organizationId, name: sponsor })) throw new BlocksError('The slot is booked for DataTalks.Club itself; use "Send test to me".', 422, 'sponsor_proof_not_ready');
  if (!organizationId) throw new BlocksError(`The ${position} slot's sponsor is not linked to a Sponsors organization, so its contacts cannot be matched.`, 422, 'sponsor_proof_not_ready');

  let message: GmailMessageHeaders;
  try {
    message = await (readMessageForTests || readOrinMessageHeaders)(messageId);
  } catch (error) {
    if (error instanceof GmailMessageRouteError) throw new BlocksError(error.message, 422, 'sponsor_proof_message_unreadable');
    throw error;
  }
  const recipient = message.from;
  if (!recipient || recipient === SPONSOR_DOC_EMAIL_FROM || isBlockedRecipient(recipient) || recipient === OWNER_WORK_EMAIL) {
    throw new BlocksError(`The request was sent by ${recipient || 'an unknown sender'}, which is not a sponsor mailbox.`, 422, 'sponsor_proof_sender_invalid');
  }
  if (![...message.to, ...message.cc].includes(SPONSOR_DOC_EMAIL_FROM) || !message.threadId) {
    throw new BlocksError(`The message is not a request received by ${SPONSOR_DOC_EMAIL_FROM}.`, 422, 'sponsor_proof_not_inbound');
  }
  const route = recordedRoute(issue, position);
  if (route && message.threadId !== route.threadRef) {
    throw new BlocksError('The request is not in the booking\'s email thread; use the sponsor\'s message from that thread.', 422, 'sponsor_proof_wrong_thread');
  }
  if (route && route.to.toLowerCase() === recipient) {
    throw new BlocksError(`${recipient} is already the booking's route; the sponsor test goes there without this.`, 409, 'sponsor_proof_is_route');
  }

  const contact = (await listCrmRecords(client, 'contact')).find((item) =>
    item.organizationId === organizationId
    && !item.archivedAt
    && item.active !== false
    && (Array.isArray(item.emails) ? item.emails : []).some((email: unknown) => String(email || '').trim().toLowerCase() === recipient));
  if (!contact) {
    throw new BlocksError(`${recipient} is not a Contact of ${sponsor}'s organization; add the Contact in Sponsors first.`, 422, 'sponsor_proof_contact_unknown');
  }

  const proof: SponsorProofRecipient = {
    slot: position,
    sponsor,
    organizationId,
    recipient,
    contactId: contact.id,
    messageId,
    threadId: message.threadId,
    bookingKey: proofBookingKey(issue, position),
    routeTo: route ? route.to.toLowerCase() : null,
    recordedAt: new Date().toISOString(),
    recordedBy: actor.id,
    recordedByName: actor.name,
  };
  const existing = await currentSponsorProof(client, issue, position);
  if (existing && existing.recipient === recipient) return { proof: existing, dryRun: Boolean(input.dryRun), replayed: true };
  if (input.dryRun) return { proof, dryRun: true, replayed: false };

  await client.send(new PutCommand({ TableName: TABLE_ARTIFACTS, Item: { ...proofKey(issue.id, position), ...proof } }));
  await appendBlockRevisions(client, issue.id, [{
    blockId: '',
    blockType: 'draft',
    origin: 'sponsor-test',
    createdAt: proof.recordedAt,
    actorUserId: actor.id,
    actorName: actor.name,
    detail: `sponsor test recipient of the ${position} slot set to ${recipient} (Contact ${contact.id}) from Gmail message ${messageId}${route ? `; booking route ${route.to} kept` : '; the slot has no recorded route'}`,
    before: null,
    after: null,
  }]).catch(() => undefined);
  return { proof, dryRun: false, replayed: false };
}

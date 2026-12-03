import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCard, updateCardAdditive } from '../db/cards';
import { getTask } from '../db/tasks';
import { getTemplate } from '../db/templates';
import { parseRepeatInstanceRef } from '../templates/repeatedTasks';
import type { Card, CardQna, CardQnaQuestion } from '../types';
import { createQnaClient, type QnaClient } from './client';

/** Event formats that get an audience Q&A room (sponsorship is only a flag). */
export const QNA_EVENT_TYPES = ['podcast', 'webinar', 'workshop', 'office-hours'] as const;

/** Template type of a course cohort Card: it holds one Q&A room shared by all its streams. */
export const QNA_COURSE_TYPE = 'course';

/**
 * Course `link_card` task refs that are carried out by a course-stream event
 * Card (the pre-course Q&A, the launch stream and office-hours streams).
 * Workshop slots keep their own rooms: promotional workshops stay standalone.
 */
export const COURSE_STREAM_TASK_REFS = ['pre-course-qa', 'launch-stream', 'office-hours'] as const;

/** Card link on a stream Card pointing at its parent cohort Card. */
export const PARENT_COHORT_LINK_NAME = 'Parent cohort Card';

/** Card links on a course Card holding the shared room (backfilled by Mira). */
export const COURSE_QNA_LINK_NAME = 'Course Q&A';
export const COURSE_QNA_HOST_VIEW_LINK_NAME = 'Course Q&A host view';

let client: QnaClient | null = null;
export function setQnaClientForTests(next: QnaClient | null): void {
  client = next;
}
function qna(): QnaClient {
  return client ?? (client = createQnaClient());
}

export function isQnaEventType(type: string | null | undefined): boolean {
  return (QNA_EVENT_TYPES as readonly string[]).includes(String(type || '').toLowerCase());
}

export function isCourseType(type: string | null | undefined): boolean {
  return String(type || '').toLowerCase() === QNA_COURSE_TYPE;
}

/** Cards that may hold a Q&A room: event formats plus the course cohort itself. */
export async function cardHasQnaCardType(db: DynamoDBDocumentClient, card: Card): Promise<boolean> {
  const template = await getTemplate(db, card.templateId);
  return isQnaEventType(template?.type) || isCourseType(template?.type);
}

function slugFor(card: Card): string {
  const base = String(card.title || 'event').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 39).replace(/-+$/g, '');
  return `${base || 'event'}-${card.id.replace(/[^a-z0-9]/gi, '').slice(0, 8).toLowerCase()}`;
}

/** Host account granted admin access on every DataOps-created Q&A room. */
export function hostAdminEmail(): string {
  return (process.env.DATAQNA_HOST_ADMIN_EMAIL || 'alexey@datatalks.club').trim().toLowerCase();
}

function courseQnaLinkUrls(card: Card): { url: string; presentUrl: string } | null {
  const url = (card.cardLinks || []).find((link) => String(link.name || '').trim() === COURSE_QNA_LINK_NAME)?.url?.trim();
  if (!url) return null;
  const presentUrl = (card.cardLinks || []).find((link) => String(link.name || '').trim() === COURSE_QNA_HOST_VIEW_LINK_NAME)?.url?.trim() || '';
  return { url, presentUrl };
}

/** Adopt the already-shared Course Q&A room from the Card's links (Mira's backfill), without calling create. */
export function adoptableCourseQna(card: Card): CardQna | null {
  const links = courseQnaLinkUrls(card);
  if (!links) return null;
  const roomMatch = /\/rooms\/([^/]+)\/present/.exec(links.presentUrl);
  const slugMatch = /\/r\/([^/?#]+)/.exec(links.url);
  if (!roomMatch || !slugMatch) return null;
  const roomId = roomMatch[1].trim();
  const slug = decodeURIComponent(slugMatch[1].trim());
  if (!roomId || !slug) return null;
  return { roomId, slug, url: links.url, presentUrl: links.presentUrl, createdAt: new Date().toISOString() };
}

/** Create the course Card's single shared room once, adopting the backfilled link where supplied. */
export async function ensureCourseQna(db: DynamoDBDocumentClient, courseCard: Card): Promise<Card> {
  if (courseCard.qna) return courseCard;
  const adopted = adoptableCourseQna(courseCard);
  if (adopted) {
    try {
      await qna().addRoomAdmin(adopted.roomId, hostAdminEmail());
    } catch {
      // Best-effort: the room already exists, the admin grant is a convenience.
    }
    return updateCardAdditive(db, courseCard, (current) => ({ qna: current.qna ?? adopted }));
  }
  const room = await qna().createRoom({
    title: `${courseCard.title || 'Course'} — live Q&A`,
    slug: slugFor(courseCard),
    description: 'Ask your questions for the live event. Upvote the ones you want answered.',
    idempotencyKey: `dataops-card-${courseCard.id}`,
  });
  const adminEmail = hostAdminEmail();
  if (adminEmail) await qna().addRoomAdmin(room.roomId, adminEmail);
  const created: CardQna = { roomId: room.roomId, slug: room.slug, url: room.url, presentUrl: room.presentUrl, createdAt: new Date().toISOString() };
  return updateCardAdditive(db, courseCard, (current) => ({ qna: current.qna ?? created }));
}

/** Best-effort variant: a Q&A outage must never block the Card. */
export async function ensureCourseQnaQuietly(db: DynamoDBDocumentClient, courseCard: Card): Promise<Card> {
  try {
    return await ensureCourseQna(db, courseCard);
  } catch (error) {
    console.warn(`Course Q&A room for Card ${courseCard.id} was not created: ${(error as Error).message}`);
    return courseCard;
  }
}

function cardIdFromParentCohortUrl(url: string): string | null {
  const trimmed = String(url || '').trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) return trimmed;
  try {
    const parsed = new URL(trimmed, 'https://ops.dtcdev.click');
    for (const key of ['cardId', 'card_id', 'card']) {
      const value = parsed.searchParams.get(key)?.trim();
      if (value) return value;
    }
  } catch {
    // Fall through to the regex.
  }
  const match = /cardId=([0-9a-f-]{8,})/i.exec(trimmed);
  return match ? match[1] : null;
}

/**
 * The parent course Card when this Card is a course stream: either linked
 * from a course Card's `pre-course-qa`/`launch-stream`/`office-hours` Task (`linkedFrom`
 * confirmed against the live Task), or carrying an explicit `Parent cohort
 * Card` link to a course Card. Creation, dating and linking happen in any
 * order, so this is resolved live at each Q&A operation; scope is never
 * inferred from title keywords, and standalone webinars, podcasts,
 * workshops, office-hours and promotional workshop Cards never match.
 */
export async function resolveParentCourseCard(db: DynamoDBDocumentClient, card: Card): Promise<Card | null> {
  for (const reference of card.linkedFrom || []) {
    const parentId = String((reference as { cardId?: unknown }).cardId || '').trim();
    const taskId = String((reference as { taskId?: unknown }).taskId || '').trim();
    if (!parentId || !taskId) continue;
    try {
      const [parent, task] = await Promise.all([getCard(db, parentId), getTask(db, taskId)]);
      if (!parent || !task) continue;
      if (task.linkedCardId !== card.id) continue;
      if (task.cardId !== parent.id) continue;
      const base = parseRepeatInstanceRef(task.templateTaskRef)?.refId ?? task.templateTaskRef;
      if (!(COURSE_STREAM_TASK_REFS as readonly string[]).includes(String(base || ''))) continue;
      const template = await getTemplate(db, parent.templateId);
      if (!isCourseType(template?.type)) continue;
      return parent;
    } catch {
      continue;
    }
  }
  const parentLink = (card.cardLinks || []).find((link) => String(link.name || '').trim() === PARENT_COHORT_LINK_NAME);
  const parentId = parentLink?.url ? cardIdFromParentCohortUrl(parentLink.url) : null;
  if (!parentId) return null;
  try {
    const parent = await getCard(db, parentId);
    if (!parent) return null;
    const template = await getTemplate(db, parent.templateId);
    if (!isCourseType(template?.type)) return null;
    return parent;
  } catch {
    return null;
  }
}

/**
 * The shared course Q&A room for Card detail display: the parent course
 * Card's room (stored or backfilled Course Q&A link) when this Card is a
 * course stream, otherwise null. Read-only: never creates rooms and never
 * writes onto either Card.
 */
export async function resolveSharedCourseQna(
  db: DynamoDBDocumentClient,
  card: Card,
): Promise<{ room: CardQna; courseCardId: string } | null> {
  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  if (!parent) return null;
  const room = parent.qna ?? adoptableCourseQna(parent);
  if (!room) return null;
  return { room, courseCardId: parent.id };
}

/** Create the Card's Q&A room once; the room's idempotency key is the Card id, so retries return the same room. */
export async function ensureCardQna(db: DynamoDBDocumentClient, card: Card): Promise<Card> {
  const template = await getTemplate(db, card.templateId);
  if (isCourseType(template?.type)) return ensureCourseQna(db, card);
  if (isQnaEventType(template?.type)) {
    const parent = await resolveParentCourseCard(db, card).catch(() => null);
    if (parent) {
      const ensured = await ensureCourseQna(db, parent);
      const room = ensured.qna;
      if (!room) return card;
      // No per-child room ongoing: the child uses the parent's room without writing it onto itself.
      return { ...card, qna: room };
    }
  }
  if (card.qna) return card;
  const room = await qna().createRoom({
    title: `${card.title || 'Event'} — live Q&A`,
    slug: slugFor(card),
    description: 'Ask your questions for the live event. Upvote the ones you want answered.',
    idempotencyKey: `dataops-card-${card.id}`,
  });
  const adminEmail = hostAdminEmail();
  if (adminEmail) await qna().addRoomAdmin(room.roomId, adminEmail);
  const created: CardQna = { roomId: room.roomId, slug: room.slug, url: room.url, presentUrl: room.presentUrl, createdAt: new Date().toISOString() };
  return updateCardAdditive(db, card, (current) => ({ qna: current.qna ?? created }));
}

/** Best-effort variant for card creation: a Q&A outage must never block the Card. */
export async function ensureCardQnaQuietly(db: DynamoDBDocumentClient, card: Card): Promise<Card> {
  try {
    return await ensureCardQna(db, card);
  } catch (error) {
    console.warn(`Q&A room for Card ${card.id} was not created: ${(error as Error).message}`);
    return card;
  }
}

/** Auto-create the Q&A room once a Card has a date (`anchorDate`); never blocks the caller. */
export async function ensureCardQnaForDatedEvent(db: DynamoDBDocumentClient, card: Card): Promise<Card> {
  if (!card.anchorDate || card.status === 'archived' || card.stage === 'done') return card;
  const template = await getTemplate(db, card.templateId);
  if (isCourseType(template?.type)) {
    if (card.qna) return card;
    return ensureCourseQnaQuietly(db, card);
  }
  if (!isQnaEventType(template?.type)) return card;
  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  if (parent) {
    // Course streams share the parent room: no ongoing per-child rooms.
    // The child's own legacy room, if any, is preserved untouched here.
    await ensureCourseQnaQuietly(db, parent);
    return card;
  }
  if (card.qna) return card;
  return ensureCardQnaQuietly(db, card);
}

/** Close the room and keep every audience question on the Card. Idempotent: a saved Card is returned unchanged. */
export async function closeCardQna(db: DynamoDBDocumentClient, card: Card): Promise<Card> {
  const template = await getTemplate(db, card.templateId);
  if (!isCourseType(template?.type)) {
    const parent = await resolveParentCourseCard(db, card).catch(() => null);
    if (parent) {
      // A child close never closes the shared course room. Preserve the
      // child's own legacy room history when it has one.
      if (card.qna && !card.qna.questionsSavedAt) {
        const legacy = card.qna;
        await qna().closeRoom(legacy.roomId);
        const questions = await qna().listQuestions(legacy.roomId);
        const now = new Date().toISOString();
        return updateCardAdditive(db, card, (fresh) => ({
          qna: { ...(fresh.qna ?? legacy), closedAt: now, questionsSavedAt: now, questions },
        }));
      }
      return card;
    }
  }
  const base = card.qna ? card : await ensureCardQna(db, card);
  const current = base.qna!;
  if (current.questionsSavedAt) return base;
  await qna().closeRoom(current.roomId);
  const questions = await qna().listQuestions(current.roomId);
  const now = new Date().toISOString();
  return updateCardAdditive(db, base, (fresh) => ({
    qna: { ...(fresh.qna ?? current), closedAt: now, questionsSavedAt: now, questions },
  }));
}

export interface CardQnaQuestions {
  roomUrl: string;
  presentUrl: string;
  state: 'open' | 'closed';
  /** `live` while the room is open, `saved` once the Card holds the permanent copy. */
  source: 'live' | 'saved';
  savedAt: string | null;
  questions: CardQnaQuestion[];
}

/** The stable read model behind the Card's live-questions preview (course streams read the parent room). */
export async function readCardQnaQuestions(db: DynamoDBDocumentClient, card: Card): Promise<CardQnaQuestions | null> {
  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  const effective = parent ?? card;
  const room = effective.qna;
  if (room) {
    if (room.questionsSavedAt) {
      return { roomUrl: room.url, presentUrl: room.presentUrl, state: 'closed', source: 'saved', savedAt: room.questionsSavedAt, questions: room.questions ?? [] };
    }
    const questions = await qna().listQuestions(room.roomId);
    return { roomUrl: room.url, presentUrl: room.presentUrl, state: 'open', source: 'live', savedAt: null, questions };
  }
  const adopted = adoptableCourseQna(effective);
  if (adopted) {
    const questions = await qna().listQuestions(adopted.roomId);
    return { roomUrl: adopted.url, presentUrl: adopted.presentUrl, state: 'open', source: 'live', savedAt: null, questions };
  }
  // The parent course room does not exist yet: serve the child's own legacy
  // room when it has one, so streams keep working until the parent is ensured.
  if (parent && card.qna) {
    if (card.qna.questionsSavedAt) {
      return { roomUrl: card.qna.url, presentUrl: card.qna.presentUrl, state: 'closed', source: 'saved', savedAt: card.qna.questionsSavedAt, questions: card.qna.questions ?? [] };
    }
    const questions = await qna().listQuestions(card.qna.roomId);
    return { roomUrl: card.qna.url, presentUrl: card.qna.presentUrl, state: 'open', source: 'live', savedAt: null, questions };
  }
  return null;
}

export interface CardQnaAnnouncement {
  qnaUrl: string;
  registrationUrl: string | null;
  text: string;
}

/** Build the announcement snippet with the shared course room link (course streams use the parent URL). */
export async function buildCardAnnouncement(db: DynamoDBDocumentClient, card: Card): Promise<CardQnaAnnouncement | null> {
  const parent = await resolveParentCourseCard(db, card).catch(() => null);
  const effective = parent ?? card;
  const qnaUrl = effective.qna?.url?.trim() || adoptableCourseQna(effective)?.url?.trim()
    // The parent course room does not exist yet: fall back to the child's own
    // legacy room so the stream announcement keeps working until it does.
    || (parent ? card.qna?.url?.trim() : undefined);
  if (!qnaUrl) return null;
  const regLink = (card.cardLinks || []).find((link) => {
    const name = String(link.name || '').trim().toLowerCase();
    return Boolean(link.url?.trim()) && (name === 'luma' || name === 'event page');
  });
  const registrationUrl = regLink?.url?.trim() || null;
  const datePart = card.anchorDate ? ` on ${String(card.anchorDate).slice(0, 10)}` : '';
  const lines = [`Join us for ${card.title || 'our upcoming event'}${datePart}!`];
  if (registrationUrl) lines.push('', `Register here: ${registrationUrl}`);
  lines.push(registrationUrl ? `Ask questions live: ${qnaUrl}` : `\nAsk questions live: ${qnaUrl}`);
  return { qnaUrl, registrationUrl, text: lines.join('\n') };
}

export interface QnaBackfillResult { created: string[]; skipped: number; failed: Array<{ cardId: string; error: string }> }

/** Give every upcoming dated Card a Q&A room (course Cards hold one shared room; streams reuse it). */
export async function backfillCardQna(db: DynamoDBDocumentClient, cards: Card[]): Promise<QnaBackfillResult> {
  const result: QnaBackfillResult = { created: [], skipped: 0, failed: [] };
  for (const card of cards) {
    if (
      card.qna
      || !card.anchorDate
      || card.status === 'archived'
      || card.stage === 'done'
      || card.stage === 'after-event'
    ) {
      result.skipped += 1;
      continue;
    }
    const template = await getTemplate(db, card.templateId);
    if (!isQnaEventType(template?.type) && !isCourseType(template?.type)) {
      result.skipped += 1;
      continue;
    }
    if (isQnaEventType(template?.type)) {
      const parent = await resolveParentCourseCard(db, card).catch(() => null);
      if (parent) {
        try {
          await ensureCourseQna(db, parent);
        } catch (error) {
          result.failed.push({ cardId: card.id, error: (error as Error).message });
          continue;
        }
        result.skipped += 1;
        continue;
      }
    }
    try {
      if (isCourseType(template?.type)) await ensureCourseQna(db, card);
      else await ensureCardQna(db, card);
      result.created.push(card.id);
    } catch (error) {
      result.failed.push({ cardId: card.id, error: (error as Error).message });
    }
  }
  return result;
}

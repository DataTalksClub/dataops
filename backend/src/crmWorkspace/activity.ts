import { QueryCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCrmRecord, listOrganizationDeals } from '../db/sponsorCrm';
import { listOpenSubjectTasks } from '../db/taskSubjects';
import type { Task, TaskSubject } from '../types';
import { berlinToday } from './berlin';
import { pipelineTaskDate, pipelineTaskDeferred } from '../sponsorCrm/pipeline';
import { realDate } from '../sponsorCrm/model';
import { cursorBinding, pageLimit } from './cursor';
import { TABLE_SPONSOR_CRM } from '../db/tableNames';
import { workspaceErrorOf } from './reads';

export const ACTIVITY_TARGETS = ['organization', 'contact', 'deal'] as const;
export type ActivityTarget = (typeof ACTIVITY_TARGETS)[number];
const ACTIVITY_TYPES = ['note', 'touch', 'mail', 'history', 'deal-history'] as const;

type TimelineItem = {
  ts: string;
  source: string;
  id: string;
  actor: string | null;
  text: string;
  detail?: Record<string, unknown>;
  provenance: Record<string, unknown>;
};

type RelatedWork = {
  taskId: string;
  status: string;
  date: string;
  description: string;
  assigneeId?: string;
  /** Effective action date reusing A's queue semantics (waiting/followUp → followUpAt else date). */
  effectiveDate: string;
  eligible: boolean;
  deferred: boolean;
  deferredUntil?: string;
  followUpAt?: string;
  snoozedUntil?: string;
  notBeforeAt?: string;
  waitingFor?: string;
  /** CRM record link (the subject this work is about). Open the task itself via
      openTaskPanel(taskId), the pipeline pattern — no task URL exists. */
  subjectHref: string;
  scope: 'direct' | 'related-company';
};

// Eligibility reuses A's exact queue semantics (imported, never forked):
// waiting/followUp → followUpAt else date; deferred = snoozedUntil>today |
// notBeforeAt>now | waiting-ish with future effective date.
function taskEffectiveDate(task: Task): string {
  return pipelineTaskDate(task);
}

function taskDeferred(task: Task, today: string, now: number): boolean {
  return pipelineTaskDeferred(task, today, now);
}

/** Latest honest wakeup signal present, if any. */
function deferredWakeup(task: Task): string | undefined {
  const signals = [task.followUpAt, task.snoozedUntil, task.notBeforeAt]
    .filter((value): value is string => typeof value === 'string' && !!value)
    .sort();
  return signals.at(-1);
}

/** Same rule as taskSubjects.subjectHref (replicated, not imported: that module is A's neighbor, not ours). */
function subjectHref(type: 'sponsor-company' | 'sponsor-deal', id: string): string {
  const family = type === 'sponsor-deal' ? 'deals' : 'companies';
  return `/sponsors/${family}/${encodeURIComponent(id)}`;
}

function snippet(text: string, max = 280): string {
  return text.length > max ? text.slice(0, max) : text;
}

/** History rows written alongside a message/touch duplicate the message row; the message is canonical. */
const DEDUPED_HISTORY_ACTIONS = new Set(['mail', 'touch']);

function historyText(event: Record<string, unknown>): string {
  const action = String(event.action || '');
  if (event.oldStatus !== undefined || event.newStatus !== undefined) {
    const note = typeof event.note === 'string' && event.note ? `: ${event.note}` : '';
    return `Status ${String(event.oldStatus ?? '—')} → ${String(event.newStatus ?? '—')}${note}`;
  }
  if (action === 'created') return 'Record created';
  if (action === 'archived') return 'Record archived';
  if (action === 'updated') return 'Record updated';
  return action ? `Record ${action}` : 'Record event';
}

export async function readActivity(
  client: DynamoDBDocumentClient,
  target: ActivityTarget,
  id: string,
  query: Record<string, string | undefined>,
): Promise<{ status: number; body: unknown }> {
  const kind = target === 'organization' ? 'organization' : target;
  const record = await getCrmRecord(client, kind, id);
  if (!record) return { status: 404, body: { error: 'Not found' } };

  const types = query.types === undefined
    ? [...ACTIVITY_TYPES]
    : query.types.split(',').map((part) => part.trim()).filter(Boolean);
  if (types.some((type) => !(ACTIVITY_TYPES as readonly string[]).includes(type))) {
    return { status: 400, body: { error: 'types must be a subset of note,touch,mail,history,deal-history' } };
  }
  const wanted = new Set(types);
  const limit = pageLimit(query.limit);
  if ('error' in limit) return { status: 400, body: { error: limit.error } };
  const fetchLimit = limit.limit + 1;
  const binding = cursorBinding(['activity', target, id, [...wanted].sort()]);
  // Resume each source after its consumed storage key, including at 1 MB.
  let positions: Record<string, string | null> = {};
  let seen = 0;
  if (query.cursor !== undefined) {
    try {
      if (query.cursor.length > 64_000) throw new Error();
      const parsed = JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8'));
      if (parsed.h !== binding || !Number.isSafeInteger(parsed.seen) || parsed.seen < 0 ||
        !parsed.positions || typeof parsed.positions !== 'object' || Array.isArray(parsed.positions) ||
        Object.values(parsed.positions).some((key) => key !== null && typeof key !== 'string')) throw new Error();
      positions = parsed.positions;
      seen = parsed.seen;
    } catch {
      return { status: 400, body: { error: 'Invalid cursor or cursor does not match these filters' } };
    }
  }

  const items: TimelineItem[] = [];
  const sources: Record<string, number> = { note: 0, touch: 0, mail: 0, history: 0, 'deal-history': 0 };
  const queries: Array<{ kind: string; scanned: number; matched: number }> = [];
  const historyReads: Array<{ booking: string; itemsRead: number }> = [];
  const relatedWork: RelatedWork[] = [];
  const streams: Array<{ pk: string; rows: Record<string, unknown>[]; more: boolean }> = [];
  const itemKeys = new Map<TimelineItem, { pk: string; sk: string }>();
  const nextPositions: Record<string, string | null> = {};
  type Source = { pk: string; rows: Record<string, unknown>[]; more: boolean };
  async function readSource(pk: string): Promise<Source> {
    if (positions[pk] === null) return { pk, rows: [], more: false };
    const result = await client.send(new QueryCommand({
      TableName: TABLE_SPONSOR_CRM,
      KeyConditionExpression: 'PK = :pk',
      ExpressionAttributeValues: { ':pk': pk },
      ScanIndexForward: false,
      Limit: fetchLimit,
      ...(positions[pk] ? { ExclusiveStartKey: { PK: pk, SK: positions[pk] } } : {}),
    }));
    return { pk, rows: result.Items || [], more: !!result.LastEvaluatedKey };
  }
  // A source joins the merge in the order the timeline lists it, whichever read landed first.
  function take(source: Source) {
    streams.push(source);
    return source.rows;
  }
  function addItem(item: TimelineItem, row: Record<string, unknown>) {
    items.push(item);
    itemKeys.set(item, { pk: String(row.PK), sk: String(row.SK) });
  }

  const todayParam = query.today === undefined ? berlinToday() : query.today;
  if (!realDate(todayParam)) return { status: 400, body: { error: 'Invalid today date' } };
  // The record's open Tasks are those about it; a person shows their company's.
  const orgId = target === 'contact' ? String(record.organizationId || '') : target === 'organization' ? id : '';
  const workSubject: TaskSubject | null = target === 'deal' ? { type: 'sponsor-deal', id }
    : orgId ? { type: 'sponsor-company', id: orgId } : null;

  try {
    // Every source is independent of the others: all are read at once.
    const historyBooking = target === 'deal' ? id : `${target}:${id}`;
    const [noteSource, messageSource, historySource, dealHistories, open] = await Promise.all([
      wanted.has('note') ? readSource(`NOTE#${target}:${id}`) : null,
      wanted.has('touch') || wanted.has('mail') ? readSource(`MESSAGE_TARGET#${target}:${id}`) : null,
      wanted.has('history') ? readSource(`HISTORY#${historyBooking}`) : null,
      // Org-scoped DEAL# read, never the whole-workspace snapshot: the snapshot
      // scan trips the storage bounds on prod-sized sources and fails the whole
      // read with workspace_source_too_large.
      wanted.has('deal-history') && target === 'organization'
        ? listOrganizationDeals(client, id).then((deals) => Promise.all(
          deals.map(async (deal) => ({ deal, source: await readSource(`HISTORY#${deal.id}`) }))))
        : null,
      workSubject ? listOpenSubjectTasks(client, workSubject) : [],
    ]);

    if (noteSource) {
      const notes = take(noteSource);
      queries.push({ kind: 'note', scanned: notes.length, matched: notes.length });
      for (const note of notes) {
        const body = String(note.body || '');
        addItem({
          ts: String(note.createdAt || ''),
          source: 'note',
          id: String(note.id),
          actor: typeof note.authorId === 'string' ? note.authorId : null,
          text: snippet(body),
          ...(body.length > 280 ? { detail: { body } } : {}),
          provenance: { targetType: target, targetId: id },
        }, note);
        sources.note += 1;
      }
    }

    if (messageSource) {
      const messages = take(messageSource);
      queries.push({ kind: 'message', scanned: messages.length, matched: messages.length });
      for (const message of messages) {
        const isTouch = message.sourceType === 'touch';
        if (isTouch && !wanted.has('touch')) continue;
        if (!isTouch && !wanted.has('mail')) continue;
        const text = String(message.snippet || '');
        addItem({
          ts: String(message.sentAt || ''),
          source: isTouch ? 'touch' : 'mail',
          id: String(message.id),
          actor: null,
          text: snippet(text, 280),
          ...(text.length > 280 ? { detail: { snippet: text } } : {}),
          provenance: {
            targetType: target,
            targetId: id,
            direction: message.direction,
            threadId: message.threadId,
            messageId: message.id,
            link: 'direct',
          },
        }, message);
        sources[isTouch ? 'touch' : 'mail'] += 1;
      }
    }

    if (historySource) {
      const events = take(historySource);
      historyReads.push({ booking: historyBooking, itemsRead: events.length });
      for (const event of events) {
        if (DEDUPED_HISTORY_ACTIONS.has(String(event.action || ''))) continue;
        addItem({
          ts: String(event.createdAt || ''),
          source: 'history',
          id: String(event.id),
          actor: typeof event.actorId === 'string' ? event.actorId : null,
          text: snippet(historyText(event)),
          provenance: {
            targetType: target,
            targetId: id,
            action: event.action,
            ...(event.oldStatus !== undefined ? { oldStatus: event.oldStatus } : {}),
            ...(event.newStatus !== undefined ? { newStatus: event.newStatus } : {}),
          },
        }, event);
        sources.history += 1;
      }
    }

    if (dealHistories) {
      for (const { deal, source } of dealHistories) {
        const events = take(source);
        historyReads.push({ booking: deal.id, itemsRead: events.length });
        for (const event of events) {
          if (event.oldStatus === undefined && event.newStatus === undefined) continue;
          addItem({
            ts: String(event.createdAt || ''),
            source: 'deal-history',
            id: String(event.id),
            actor: typeof event.actorId === 'string' ? event.actorId : null,
            text: snippet(historyText(event)),
            provenance: {
              targetType: target,
              targetId: id,
              dealId: deal.id,
              ...(event.oldStatus !== undefined ? { oldStatus: event.oldStatus } : {}),
              ...(event.newStatus !== undefined ? { newStatus: event.newStatus } : {}),
            },
          }, event);
          sources['deal-history'] += 1;
        }
      }
    }

    // Open work is related-work, never a historical event: mutable tasks cannot
    // be completion evidence. Closed work stays in the canonical Tasks API.
    // Eligibility reuses A's queue semantics so relatedWork[0] is the actual next
    // eligible action — never a snoozed/future row masquerading as overdue.
    const now = Date.now();
    const scope: RelatedWork['scope'] = target === 'contact' ? 'related-company' : 'direct';
    for (const task of open) {
      const subject = task.subject as TaskSubject & { type: 'sponsor-company' | 'sponsor-deal' };
      const effectiveDate = taskEffectiveDate(task);
      const deferred = taskDeferred(task, todayParam, now);
      const wakeup = deferredWakeup(task);
      relatedWork.push({
        taskId: task.id,
        status: task.status,
        date: String(task.date || ''),
        description: String(task.description || ''),
        ...(task.assigneeId ? { assigneeId: task.assigneeId } : {}),
        effectiveDate,
        eligible: !deferred,
        deferred,
        ...(wakeup ? { deferredUntil: wakeup } : {}),
        ...(typeof task.followUpAt === 'string' && task.followUpAt ? { followUpAt: task.followUpAt } : {}),
        ...(typeof task.snoozedUntil === 'string' && task.snoozedUntil ? { snoozedUntil: task.snoozedUntil } : {}),
        ...(typeof task.notBeforeAt === 'string' && task.notBeforeAt ? { notBeforeAt: task.notBeforeAt } : {}),
        ...(typeof task.waitingFor === 'string' && task.waitingFor ? { waitingFor: task.waitingFor } : {}),
        subjectHref: subjectHref(subject.type, subject.id),
        scope,
      });
    }
    relatedWork.sort(
      (a, b) =>
        Number(!a.eligible) - Number(!b.eligible) ||
        (a.effectiveDate || '9999').localeCompare(b.effectiveDate || '9999') ||
        a.taskId.localeCompare(b.taskId),
    );
  } catch (error) {
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode) {
      const err = error as { message: string; code?: string; source?: string };
      return { status: statusCode, body: { error: err.message, ...(err.code ? { code: err.code } : {}), ...(err.source ? { source: err.source } : {}) } };
    }
    throw workspaceErrorOf(error, 'activity');
  }

  // Merge heads, consuming a prefix of each source even for tied timestamps.
  const compare = (a: TimelineItem, b: TimelineItem) =>
    b.ts.localeCompare(a.ts) || a.source.localeCompare(b.source) || b.id.localeCompare(a.id);
  const queues = streams.map((stream) => ({
    ...stream,
    pending: items.filter((item) => itemKeys.get(item)!.pk === stream.pk),
  }));
  const pagedItems: TimelineItem[] = [];
  while (pagedItems.length < limit.limit) {
    const available = queues.filter((queue) => queue.pending.length);
    if (!available.length) break;
    available.sort((a, b) => compare(a.pending[0], b.pending[0]));
    pagedItems.push(available[0].pending.shift()!);
  }
  for (const queue of queues) {
    // Advance filtered rows too, but never pass an unreturned event.
    const firstPending = queue.pending[0];
    const stop = firstPending
      ? queue.rows.findIndex((row) => row.SK === itemKeys.get(firstPending)!.sk)
      : queue.rows.length;
    nextPositions[queue.pk] = !firstPending && !queue.more ? null
      : stop > 0 ? String(queue.rows[stop - 1].SK) : positions[queue.pk] ?? '';
  }
  const hasMore = Object.values(nextPositions).some((key) => key !== null);
  const total = seen + pagedItems.length + (hasMore ? 1 : 0);

  return {
    status: 200,
    body: {
      targetType: target,
      targetId: id,
      items: pagedItems,
      total,
      nextCursor: hasMore ? Buffer.from(JSON.stringify({ h: binding, positions: nextPositions, seen: seen + pagedItems.length })).toString('base64url') : null,
      sources,
      relatedWork,
      tasksScope: 'open',
      reads: {
        // What this read actually scanned: keyed queries plus, for organization
        // deal history, one DEAL#-prefix scan scoped to the record. No
        // whole-workspace snapshot scan takes place.
        snapshot: wanted.has('deal-history') && target === 'organization' ? ['DEAL#'] : [],
        queries,
        historyReads,
      },
    },
  };
}

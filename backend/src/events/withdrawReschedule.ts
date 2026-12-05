import { createHash } from 'node:crypto';
import { GetCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_CALENDAR, TABLE_CARDS } from '../db/tableNames';
import { transactWrite } from '../db/transactWrite';
import { getCardConsistent } from '../db/cards';
import { getPodcastEpisode } from '../db/podcastEpisodes';
import { getTaskConsistent, updateTask } from '../db/tasks';
import { makeTaskHistoryEvent } from '../routes/taskValidation';
import { calendarInviteDeps } from '../db/calendarHolds';
import { fetchGoogleEvent, HOLD_ORGANIZER, type HoldGoogleDeps } from '../calendar/holdGoogleSync';
import { eventRescheduleTaskId } from '../taskChecklist';
import { EventConflictError, type EventHistoryEntry, type EventOperation, type EventRecord } from './lifecycle';
import { getEventHistory } from './store';
import { buildEpisodeTransactionWrite, EventInputError, EventNotFoundError, findEpisodeForCard, resolveEventTarget } from './service';

const eventKey = (id: string) => ({ PK: `CALHOLD#${id}`, SK: `CALHOLD#${id}` });
const logKey = (id: string, key: string) => ({ PK: `CALEVENTLOG#${id}`, SK: `OP#${key}` });
const cardKey = (id: string) => ({ PK: `CARD#${id}`, SK: `CARD#${id}` });
const sortedEmails = (values: string[] = []) => [...new Set(values.map(v => v.trim().toLowerCase()))].sort();
const sameIds = (a: Record<string, string> = {}, b: Record<string, string> = {}) =>
  JSON.stringify(Object.entries(a).sort(([x], [y]) => x.localeCompare(y))) === JSON.stringify(Object.entries(b).sort(([x], [y]) => x.localeCompare(y)));
const sameInstant = (a: string | undefined, b: string | undefined) => Boolean(a && b) && Date.parse(a!) === Date.parse(b!);

export interface WithdrawRescheduleInput {
  /** The exact pending reschedule operation to withdraw. */
  operationKey: string;
  expectedVersion: number;
  expectedGeneration: number;
  expectedIdentityGeneration: number;
  reason: string;
  actor: string;
  dryRun?: boolean;
  now?: string;
  deps?: HoldGoogleDeps;
}

export interface WithdrawRescheduleCheck { check: string; ok: boolean; detail: string }

export interface WithdrawRescheduleReport {
  dryRun: boolean;
  /** True only when this call committed the withdrawal. */
  written: boolean;
  /** The withdrawal had already been committed; only the checklist Task was reconciled. */
  alreadyWithdrawn: boolean;
  eventId: string;
  cardId: string;
  withdrawnOperationKey: string;
  withdrawalOperationKey: string;
  baselineOperationKey: string | null;
  restoredGeneration: number;
  checks: WithdrawRescheduleCheck[];
  google: {
    organizerEventId: string | null;
    summary?: string; startIso?: string; endIso?: string;
    dataopsGeneration?: string; dataopsStatus?: string;
    guestResponses: Record<string, string>;
  };
  rescheduleTask: { id: string; before: string | null; after: string | null };
  /** Always zero: this route has no Google Calendar or email write path. */
  externalWrites: { googleCalendar: 0; email: 0 };
}

/**
 * Withdraw a pending reschedule that never left DataOps and moved nothing, and
 * restore the approval it displaced — with no Google Calendar or email write.
 *
 * Every condition is checked against stored receipts and a read-only Google
 * readback before one conditional transaction commits. The withdrawn
 * operation is marked `withdrawn` (never replayable); a new completed
 * operation and history entry record who restored which generation and why.
 * A dry run reports the same checks and writes nothing.
 */
export async function withdrawSameSlotReschedule(
  client: DynamoDBDocumentClient,
  targetId: string,
  input: WithdrawRescheduleInput,
): Promise<WithdrawRescheduleReport> {
  const reason = input.reason?.trim();
  if (!input.operationKey?.trim()) throw new EventInputError('operationKey of the pending reschedule is required');
  if (!reason || reason.length < 10) throw new EventInputError('A reason of at least 10 characters is required for the audit trail');
  for (const [name, value] of Object.entries({ expectedVersion: input.expectedVersion, expectedGeneration: input.expectedGeneration, expectedIdentityGeneration: input.expectedIdentityGeneration })) {
    if (!Number.isInteger(value) || value < 1) throw new EventInputError(`${name} must be a positive integer`);
  }
  if (input.expectedGeneration < 2) throw new EventInputError('Only a reschedule after an approved generation can be withdrawn');
  const now = input.now || new Date().toISOString();
  const pendingKey = input.operationKey.trim();
  const withdrawalKey = `withdraw-${pendingKey}`.slice(0, 128);
  const { card, event: current } = await resolveEventTarget(client, targetId);
  if (!current) throw new EventNotFoundError(`No event exists for '${targetId}'.`);
  const taskId = eventRescheduleTaskId(`${current.id}:${pendingKey}`);
  const restoredGeneration = input.expectedGeneration - 1;
  const report: WithdrawRescheduleReport = {
    dryRun: input.dryRun === true, written: false, alreadyWithdrawn: false,
    eventId: current.id, cardId: card.id, withdrawnOperationKey: pendingKey, withdrawalOperationKey: withdrawalKey,
    baselineOperationKey: null, restoredGeneration, checks: [],
    google: { organizerEventId: current.googleEventIds[HOLD_ORGANIZER] || null, guestResponses: {} },
    rescheduleTask: { id: taskId, before: null, after: null },
    externalWrites: { googleCalendar: 0, email: 0 },
  };
  const check = (name: string, ok: boolean, detail: string) => { report.checks.push({ check: name, ok, detail }); return ok; };

  // Already committed: idempotent rerun only finishes the checklist Task.
  const pendingRow = (await client.send(new GetCommand({ TableName: TABLE_CALENDAR, Key: logKey(current.id, pendingKey), ConsistentRead: true }))).Item;
  const latest = current.operations.at(-1)!;
  if (pendingRow?.operation?.state === 'withdrawn' && pendingRow.withdrawnByOperationKey === withdrawalKey && latest.key === withdrawalKey) {
    report.alreadyWithdrawn = true;
    check('withdrawal-recorded', current.status === 'approved' && current.generation === restoredGeneration,
      `event ${current.id} is ${current.status} at generation ${current.generation}; ${pendingKey} is withdrawn by ${withdrawalKey}`);
    report.baselineOperationKey = String(pendingRow.withdrawal?.baselineOperationKey || '') || null;
    await resolveTask(client, report, reason, input, now);
    return report;
  }

  // 1. The exact event, generation and identity the operator reviewed.
  check('event-identity',
    current.version === input.expectedVersion && current.generation === input.expectedGeneration
      && current.identityGeneration === input.expectedIdentityGeneration && current.status === 'proposed',
    `version ${current.version}/${input.expectedVersion}, generation ${current.generation}/${input.expectedGeneration}, identityGeneration ${current.identityGeneration}/${input.expectedIdentityGeneration}, status ${current.status} (must be proposed)`);

  // 2. The pending reschedule left no receipt: no Google result, no partial ids, no email, no live worker.
  const pending = pendingRow?.operation as EventOperation | undefined;
  const receipts = (pendingRow?.emailReceipts || {}) as Record<string, unknown>;
  const partial = pendingRow?.partialGoogleEventIds as Record<string, string> | undefined;
  const leaseLive = typeof pendingRow?.leaseUntil === 'string' && pendingRow.leaseUntil > now;
  check('pending-operation',
    latest.key === pendingKey && pending?.transition === 'reschedule' && pending.state === 'pending' && !pending.result
      && Object.keys(receipts).length === 0 && !leaseLive && (!partial || sameIds(partial, current.googleEventIds)),
    `latest ${latest.key}; transition ${pending?.transition}; state ${pending?.state}; result ${pending?.result ? 'present' : 'none'}; email receipts ${Object.keys(receipts).length}; worker lease ${leaseLive ? 'live' : 'none'}; partial ids ${partial ? (sameIds(partial, current.googleEventIds) ? 'unchanged' : 'CHANGED') : 'none'}`);

  // 3. History: this reschedule directly follows an approved generation with no later move or release.
  const history = await getEventHistory(client, current.id);
  const last = history.at(-1);
  const previous = history.slice(0, -1).filter(entry => entry.generation === restoredGeneration);
  const lastApprove = previous.map(e => e.transition).lastIndexOf('approve');
  const afterApprove = lastApprove < 0 ? [] : previous.slice(lastApprove + 1);
  const baselineEntry: EventHistoryEntry | undefined = history.at(-2);
  check('history',
    last?.operationKey === pendingKey && last.transition === 'reschedule' && last.generation === input.expectedGeneration
      && baselineEntry?.generation === restoredGeneration && lastApprove >= 0 && afterApprove.every(e => e.transition === 'update'),
    `last ${last?.transition}/${last?.generation}/${last?.operationKey}; generation ${restoredGeneration} entries ${previous.map(e => e.transition).join(',') || 'none'}`);
  report.baselineOperationKey = baselineEntry?.operationKey || null;

  // 4. The operation the live invitation came from: completed, same generation and Google identity.
  const baselineRow = baselineEntry ? (await client.send(new GetCommand({ TableName: TABLE_CALENDAR, Key: logKey(current.id, baselineEntry.operationKey), ConsistentRead: true }))).Item : undefined;
  const baseline = baselineRow?.operation as EventOperation | undefined;
  check('baseline-operation',
    baseline?.state === 'complete' && baselineRow?.generation === restoredGeneration && sameIds(baseline.result?.googleEventIds, current.googleEventIds),
    `${baselineEntry?.operationKey}: state ${baseline?.state}; generation ${baselineRow?.generation}; Google ids ${sameIds(baseline?.result?.googleEventIds, current.googleEventIds) ? 'match' : 'differ'}`);

  // 5. Same slot and guests: the reschedule moved nothing.
  const cardTime = card.eventTime;
  check('same-slot',
    Boolean(pending && baseline)
      && sameInstant(pending!.desired.startIso, baseline!.desired.startIso) && sameInstant(pending!.desired.endIso, baseline!.desired.endIso)
      && pending!.desired.timeZone === baseline!.desired.timeZone
      && JSON.stringify(sortedEmails(pending!.desired.attendees)) === JSON.stringify(sortedEmails(baseline!.desired.attendees))
      && sameInstant(pending!.desired.endIso, current.endIso)
      && cardTime?.eventKey === current.id && cardTime.generation === input.expectedGeneration
      && sameInstant(cardTime.startIso, current.startIso) && sameInstant(cardTime.endIso, current.endIso)
      && sortedEmails(current.guestEmails).every(guest => sortedEmails(baseline!.desired.attendees).includes(guest)),
    `pending ${pending?.desired.startIso}..${pending?.desired.endIso}; baseline ${baseline?.desired.startIso}..${baseline?.desired.endIso}; attendees ${JSON.stringify(sortedEmails(pending?.desired.attendees)) === JSON.stringify(sortedEmails(baseline?.desired.attendees)) ? 'unchanged' : 'differ'}; Card generation ${cardTime?.generation}`);

  // 6. Read-only Google readback: the live invitation is still exactly the approved baseline.
  const organizerEventId = current.googleEventIds[HOLD_ORGANIZER];
  if (organizerEventId && baseline) {
    const deps = input.deps || (await calendarInviteDeps({}, client));
    const fetched = await fetchGoogleEvent(organizerEventId, HOLD_ORGANIZER, deps);
    if (fetched.state !== 'ok') {
      check('google-readback', false, fetched.state === 'gone' ? 'organizer event is cancelled or gone' : `unreadable: ${fetched.reason}`);
    } else {
      const live = fetched.event;
      const priv = live.extendedProperties?.private || {};
      for (const attendee of live.attendees || []) {
        if (attendee.email && attendee.responseStatus) report.google.guestResponses[attendee.email.trim().toLowerCase()] = attendee.responseStatus;
      }
      Object.assign(report.google, {
        summary: live.summary, startIso: live.start?.dateTime, endIso: live.end?.dateTime,
        dataopsGeneration: priv.dataopsGeneration, dataopsStatus: priv.dataopsStatus,
      });
      const problems = [
        live.summary !== baseline.desired.summary && `summary "${live.summary}" != approved "${baseline.desired.summary}"`,
        !sameInstant(live.start?.dateTime, baseline.desired.startIso) && `start ${live.start?.dateTime} != ${baseline.desired.startIso}`,
        !sameInstant(live.end?.dateTime, baseline.desired.endIso) && `end ${live.end?.dateTime} != ${baseline.desired.endIso}`,
        (live.location || '') !== baseline.desired.location && 'location differs',
        JSON.stringify(sortedEmails((live.attendees || []).map(a => a.email || ''))) !== JSON.stringify(sortedEmails(baseline.desired.attendees)) && 'attendees differ',
        priv.dataopsHoldId !== current.id && `hold identity ${priv.dataopsHoldId}`,
        priv.dataopsGeneration !== String(restoredGeneration) && `generation ${priv.dataopsGeneration} != ${restoredGeneration}`,
        priv.dataopsStatus !== 'approved' && `status ${priv.dataopsStatus} != approved`,
      ].filter(Boolean) as string[];
      check('google-readback', problems.length === 0, problems.length ? problems.join('; ') : `organizer ${organizerEventId} is the approved generation ${restoredGeneration} invitation`);

      // 7. No guest has declined; Calendar-acceptance quorum still holds where the policy uses it.
      const guests = sortedEmails(current.guestEmails);
      const responses = report.google.guestResponses;
      const declined = guests.filter(g => responses[g] === 'declined');
      const accepted = guests.filter(g => responses[g] === 'accepted');
      const quorum = !current.policy.calendarAcceptance.enabled ? true
        : current.policy.calendarAcceptance.quorum === 'all' ? guests.length > 0 && accepted.length === guests.length : accepted.length > 0;
      check('guest-responses', declined.length === 0 && quorum,
        `accepted ${accepted.join(',') || 'none'}; declined ${declined.join(',') || 'none'}; quorum ${current.policy.calendarAcceptance.enabled ? current.policy.calendarAcceptance.quorum : 'not required'}`);
    }
  } else {
    check('google-readback', false, organizerEventId ? 'no baseline operation to compare' : 'no organizer Google event id recorded');
  }

  const task = await getTaskConsistent(client, taskId);
  report.rescheduleTask.before = task?.status || null;
  report.rescheduleTask.after = report.rescheduleTask.before;
  if (task) check('reschedule-task', task.source === `event-reschedule:${current.id}:${pendingKey}`, `${taskId} source ${task.source}; status ${task.status}`);

  const failed = report.checks.filter(c => !c.ok);
  if (report.dryRun) return report;
  if (failed.length) {
    throw new EventConflictError(`Withdrawal refused; nothing was written. Failed checks: ${failed.map(c => `${c.check} (${c.detail})`).join(' | ')}`);
  }

  // Commit: one conditional transaction, DynamoDB only.
  const restored: EventRecord = { ...current, status: 'approved', generation: restoredGeneration, version: current.version + 1 };
  const episode = await findEpisodeForCard(client, card.id);
  const freshEpisode = episode ? await getPodcastEpisode(client, episode.id) : null;
  const historyEntry: EventHistoryEntry = {
    transition: 'approve', generation: restoredGeneration, operationKey: withdrawalKey, at: now, actor: input.actor,
    note: `Withdrew same-slot reschedule ${pendingKey} and restored generation ${restoredGeneration} approval (${baselineEntry!.operationKey}); no Google Calendar or email writes. ${reason}`.slice(0, 1000),
  };
  const withdrawal: EventOperation = {
    key: withdrawalKey,
    fingerprint: createHash('sha256').update(JSON.stringify({ withdraw: pendingKey, baseline: baselineEntry!.operationKey, generation: restoredGeneration })).digest('hex'),
    transition: 'approve', state: 'complete', result: { googleEventIds: structuredClone(current.googleEventIds) },
    desired: { ...structuredClone(baseline!.desired), sendUpdates: 'none', emails: [] },
  };
  try {
    await transactWrite(client, [
      { Update: {
        TableName: TABLE_CALENDAR, Key: eventKey(current.id),
        UpdateExpression: 'SET #status = :approved, generation = :restored, latestOperationKey = :withdrawal, googleSync = :synced ADD #version :one',
        ConditionExpression: '#version = :expected AND latestOperationKey = :pending AND generation = :generation AND identityGeneration = :identity AND #status = :proposed',
        ExpressionAttributeNames: { '#status': 'status', '#version': 'version' },
        ExpressionAttributeValues: {
          ':approved': 'approved', ':proposed': 'proposed', ':restored': restoredGeneration, ':withdrawal': withdrawalKey,
          ':synced': { state: 'synced' }, ':one': 1, ':expected': current.version, ':pending': pendingKey,
          ':generation': input.expectedGeneration, ':identity': input.expectedIdentityGeneration,
        },
      } },
      { Update: {
        TableName: TABLE_CALENDAR, Key: logKey(current.id, pendingKey),
        UpdateExpression: 'SET operation.#state = :withdrawn, withdrawnAt = :now, withdrawnBy = :actor, withdrawnByOperationKey = :withdrawal, withdrawReason = :reason',
        ConditionExpression: 'operation.#state = :pending AND attribute_not_exists(operation.#result) AND (attribute_not_exists(emailReceipts) OR size(emailReceipts) = :zero) AND (attribute_not_exists(leaseUntil) OR leaseUntil <= :now)',
        ExpressionAttributeNames: { '#state': 'state', '#result': 'result' },
        ExpressionAttributeValues: { ':withdrawn': 'withdrawn', ':pending': 'pending', ':now': now, ':actor': input.actor, ':withdrawal': withdrawalKey, ':reason': reason, ':zero': 0 },
      } },
      { Put: {
        TableName: TABLE_CALENDAR,
        Item: {
          ...logKey(current.id, withdrawalKey), operation: withdrawal, generation: restoredGeneration, previousGoogleEventIds: [], completedAt: now,
          withdrawal: {
            withdrawnOperationKey: pendingKey, baselineOperationKey: baselineEntry!.operationKey, fromGeneration: input.expectedGeneration,
            reason, actor: input.actor, checks: report.checks, googleReadback: report.google, externalWrites: report.externalWrites,
          },
        },
        ConditionExpression: 'attribute_not_exists(PK)',
      } },
      { Put: {
        TableName: TABLE_CALENDAR,
        Item: { PK: `CALEVENTLOG#${current.id}`, SK: `HISTORY#${String(restored.version).padStart(16, '0')}`, entry: historyEntry },
        ConditionExpression: 'attribute_not_exists(PK)',
      } },
      { Update: {
        TableName: TABLE_CARDS, Key: cardKey(card.id),
        UpdateExpression: 'SET eventTime.generation = :restored, eventTime.#status = :approved, eventTime.#sync = :synced, eventTime.syncStartedAt = :now, updatedAt = :now REMOVE eventTime.reason ADD #version :one',
        ConditionExpression: 'eventTime.eventKey = :event AND eventTime.generation = :generation AND eventTime.startIso = :start AND eventTime.endIso = :end',
        ExpressionAttributeNames: { '#version': 'version', '#status': 'status', '#sync': 'sync' },
        ExpressionAttributeValues: {
          ':restored': restoredGeneration, ':approved': 'approved', ':synced': 'synced', ':now': now, ':one': 1,
          ':event': current.id, ':generation': input.expectedGeneration, ':start': cardTime!.startIso, ':end': cardTime!.endIso,
        },
      } },
      ...buildEpisodeTransactionWrite(freshEpisode, restored, now),
    ], createHash('sha256').update(`withdraw:${current.id}:${pendingKey}`).digest('hex').slice(0, 36));
  } catch (error) {
    const e = error as { name?: string };
    if (e.name === 'TransactionCanceledException' || e.name === 'ConditionalCheckFailedException') {
      throw new EventConflictError(`Event '${current.id}', its Card or the pending operation changed while the withdrawal was checked; nothing was written. Reload and rerun the dry run.`);
    }
    throw error;
  }
  report.written = true;
  await resolveTask(client, report, reason, input, now);
  return report;
}

/** The reschedule checklist Task had nothing to do: skip it with the audit reason. */
async function resolveTask(client: DynamoDBDocumentClient, report: WithdrawRescheduleReport, reason: string, input: WithdrawRescheduleInput, now: string) {
  const task = await getTaskConsistent(client, report.rescheduleTask.id);
  report.rescheduleTask.before = task?.status || null;
  report.rescheduleTask.after = task?.status || null;
  if (!task || !['todo', 'waiting'].includes(task.status)) return;
  const note = `Not needed: reschedule ${report.withdrawnOperationKey} kept the approved slot and was withdrawn without Google Calendar or email changes. ${reason}`.slice(0, 1000);
  const updated = await updateTask(client, task.id, {
    currentTask: task, expectedVersion: task.version,
    patch: { status: 'skipped', skipReason: note, skippedAt: now, skippedBy: input.actor, waitingFor: null, followUpAt: null, followUpChannel: null },
    historyEvents: [makeTaskHistoryEvent('skipped', task, { actorId: input.actor, note, createdAt: now })],
    actorId: input.actor, triggerKind: 'task-skipped',
  });
  report.rescheduleTask.after = updated.status;
}


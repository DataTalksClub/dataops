import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardEventInterval } from '../src/calendar/cardEventTime';
import { buildGuestInvite } from '../src/calendar/guestInvite';

test('Card event time supports arbitrary minutes and Berlin winter/summer; invite is T-5..end', () => {
  for (const [at, start] of [['2026-11-09 14:30', '2026-11-09T13:30:00.000Z'], ['2026-07-09 14:37', '2026-07-09T12:37:00.000Z']]) {
    const interval = cardEventInterval(at);
    assert.equal(interval.startIso, start);
    const invite = buildGuestInvite({ eventKey: 'test', title: 'Podcast', guests: ['guest@example.test'], zoomUrl: 'https://zoom.us/j/81000000001', ...interval });
    assert.equal(Date.parse(invite.startIso), Date.parse(start) - 300000);
    assert.equal(Date.parse(invite.endIso), Date.parse(start) + 3600000);
  }
});
test('IANA time zones and elapsed duration across DST', () => {
  const interval = cardEventInterval('2026-03-29 01:30', 120);
  assert.equal(interval.startIso, '2026-03-29T00:30:00.000Z');
  assert.equal(interval.endIso, '2026-03-29T02:30:00.000Z');
  assert.equal(cardEventInterval('2026-11-09 14:30', 90, 'America/New_York').startIso, '2026-11-09T19:30:00.000Z');
});
test('reject invalid dates, DST gaps/folds, invalid zone and duration', () => {
  for (const at of ['2026-02-30 12:00', '2026-03-29 02:30', '2026-10-25 02:30', '2026-01-01 24:30', 'tomorrow']) {
    assert.throws(() => cardEventInterval(at));
  }
  assert.throws(() => cardEventInterval('2026-11-09 14:30', 0));
  assert.throws(() => cardEventInterval('2026-11-09 14:30', 60, 'invalid'));
});

import { before, after, describe } from 'node:test';
import { invokeHistoricalHoldFixture as handler } from './helpers/historical-card-hold';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { getCardConsistent, updateCard } from '../src/db/cards';
import { setCalendarHoldGoogleDepsForTests } from '../src/routes/calendarHolds';
import { holdGoogleProvider } from './helpers/hold-google';
import { HOLD_ORGANIZER } from '../src/calendar/holdGoogleSync';
import { HOLD_ZOOM_LOCATION } from '../src/calendar/holds';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

async function invoke(method: string, path: string, body?: unknown, queryStringParameters = {}) {
  const res = await handler({ httpMethod: method, path, body: body ? JSON.stringify(body) : null, queryStringParameters }, {});
  return { code: res.statusCode, data: JSON.parse(res.body), raw: res.body };
}
let db: DynamoDBDocumentClient;
let checklistFixture: ReturnType<typeof createTaskChecklistFixture>;
describe('Card-owned invitation lifecycle', () => {
  before(async () => {
    checklistFixture = createTaskChecklistFixture();
    configureTaskChecklistStore(checklistFixture.store);
    db = await getClient(await startLocal());
    await createTables(db);
  });
  after(async () => {
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    checklistFixture.cleanup();
    await stopLocal();
  });
  async function card(type: string) {
    const template = await createTemplate(db, { name: type, type, origin: 'git', triggerType: 'manual', taskDefinitions: [
      { refId: 'create-calendar-invite', description: 'Create a calendar invite for the guests', offsetDays: 0 },
    ] });
    const result = await invoke('POST', '/api/cards', { templateId: template.id, title: `Test ${type}`, anchorDate: '2026-11-09' });
    assert.equal(result.code, 201, result.raw);
    return result.data.card;
  }
  function google() {
    const provider = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ fetchImpl: provider.fetchImpl, credential: 'test', connectionId: 'orin' });
    return provider;
  }
  test('first time creates invite, changing time PATCHes same event with updates; task auto-closes', async () => {
    const provider = google();
    const c = await card('webinar');
    const task = (await invoke('GET', '/api/tasks', undefined, { cardId: c.id })).data.tasks[0];
    assert.equal((await invoke('PUT', `/api/tasks/${task.id}`, { expectedVersion: task.version, status: 'done' })).code, 400);
    const first = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30', guestEmails: ['guest@example.test'] });
    assert.equal(first.code, 200, first.raw);
    assert.equal(provider.zoomCalls.find(call => call.method === 'POST')?.body.settings.auto_recording, 'cloud');
    const id = first.data.card.eventTime.googleEventIds[HOLD_ORGANIZER];
    const event = provider.events.get(HOLD_ORGANIZER)!.get(id);
    assert.equal(event.start.dateTime, '2026-11-09T13:25:00.000Z');
    assert.equal(event.end.dateTime, '2026-11-09T14:30:00.000Z');
    assert.match(event.location, /^https:\/\/zoom\.us\/j\/\d+$/);
    assert.equal(first.data.card.eventTime.zoomUrl, event.location);
    assert.ok(event.attendees.some((a: any) => a.email === 'guest@example.test'));
    assert.ok(first.data.card.calendarInvites.find((i: any) => i.eventId === id).url);
    assert.equal((await invoke('GET', `/api/tasks/${task.id}`)).data.status, 'done');
    const second = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-10 16:47', duration: 90 });
    assert.equal(second.code, 200, second.raw);
    assert.ok(second.data.rescheduleTaskId);
    const rescheduleTask = (await invoke('GET', `/api/tasks/${second.data.rescheduleTaskId}`)).data;
    assert.equal(rescheduleTask.cardId, undefined);
    assert.equal(rescheduleTask.checklistItems.length, 2);
    assert.equal(second.data.card.eventTime.googleEventIds[HOLD_ORGANIZER], id);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.get(id).start.dateTime, '2026-11-10T15:42:00.000Z');
    const patches = provider.calls.filter(call => call.method === 'PATCH' && call.url.pathname.includes(encodeURIComponent(HOLD_ORGANIZER)));
    assert.ok(patches.length >= 2);
    assert.ok(patches.every(call => call.url.searchParams.get('sendUpdates') === 'all'));
  });

  test('a Zoom invite outside the three event formats leaves the recording setting unspecified', async () => {
    const provider = google();
    const c = await card('office-hours');
    const result = await invoke('POST', `/api/cards/${c.id}/time`, {
      at: '2026-11-09 14:30', guestEmails: ['guest@example.test'],
    });
    assert.equal(result.code, 200, result.raw);
    const created = provider.zoomCalls.find(call => call.method === 'POST');
    assert.ok(created);
    assert.equal(Object.hasOwn(created.body.settings, 'auto_recording'), false);
  });
  test('podcast confirm-hold uses same stored event for later Card time changes', async () => {
    const provider = google();
    const c = await card('podcast');
    const proposed = await invoke('POST', '/api/calendar-holds', { date: '2026-11-09', title: 'Test podcast', topic: 'Test', cardId: c.id, guestRef: 'guest@example.test' });
    assert.equal(proposed.code, 201, proposed.raw);
    const confirmed = await invoke('POST', `/api/calendar-holds/${proposed.data.hold.id}/confirm`, {});
    assert.equal(confirmed.code, 200, confirmed.raw);
    const id = confirmed.data.hold.googleEventIds[HOLD_ORGANIZER];
    const moved = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:37' });
    assert.equal(moved.code, 200, moved.raw);
    assert.equal(moved.data.card.eventTime.googleEventIds[HOLD_ORGANIZER], id);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
    const tasks = (await invoke('GET', '/api/tasks', undefined, { cardId: c.id })).data.tasks;
    assert.equal(tasks[0].status, 'done');
  });
  test('Card time adopts its tentative hold so expiry cannot cancel the invite', async () => {
    const provider = google();
    const c = await card('webinar-tentative');
    const proposed = await invoke('POST', '/api/calendar-holds', { date: '2026-11-09', title: 'Test webinar', topic: 'Test', cardId: c.id, guestRef: 'guest@example.test' });
    assert.equal(proposed.code, 201, proposed.raw);
    const moved = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-10 14:30' });
    assert.equal(moved.code, 200, moved.raw);
    assert.equal(moved.data.card.eventTime.googleEventIds[HOLD_ORGANIZER], proposed.data.hold.googleEventIds[HOLD_ORGANIZER]);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
    const holds = await invoke('GET', '/api/calendar-holds');
    const storedHold = holds.data.holds.find((h: any) => h.id === proposed.data.hold.id);
    assert.equal(storedHold.status, 'confirmed');
    assert.equal(storedHold.googleTitle, 'Test webinar');
    assert.equal(storedHold.guestRef, 'guest@example.test');
  });
  test('concurrent Card time requests reserve one writer; missing guests fails before Google', async () => {
    const provider = google();
    const c = await card('webinar-concurrent');
    assert.equal((await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30' })).code, 400);
    assert.equal(provider.events.size, 0);
    const results = await Promise.all([
      invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30', guestEmails: ['guest@example.test'] }),
      invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 16:30', guestEmails: ['guest@example.test'] }),
    ]);
    assert.deepEqual(results.map(r => r.code).sort(), [200, 409]);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
  });
  test('confirm rejects a second hold without moving the first invitation or orphaning proposals', async () => {
    const provider = google();
    const c = await card('webinar-two-holds');
    const proposal = async (date: string) => invoke('POST', '/api/calendar-holds', { date, title: 'Test hold', topic: 'Test', cardId: c.id, guestRef: 'guest@example.test' });
    const first = (await proposal('2026-11-09')).data.hold;
    const second = (await proposal('2026-11-10')).data.hold;
    assert.equal((await invoke('POST', `/api/calendar-holds/${first.id}/confirm`, {})).code, 200);
    const before = provider.calls.length;
    const rejected = await invoke('POST', `/api/calendar-holds/${second.id}/confirm`, {});
    assert.equal(rejected.code, 409, rejected.raw);
    assert.equal(provider.calls.length, before, 'conflict must precede all Google operations');
    const stored = (await invoke('GET', `/api/calendar-holds/${second.id}`)).data.hold;
    assert.equal(stored.status, 'tentative');
    assert.deepEqual(stored.googleEventIds, second.googleEventIds);
    const event = provider.events.get(HOLD_ORGANIZER)!.get(first.googleEventIds[HOLD_ORGANIZER]);
    assert.equal(event.start.dateTime, '2026-11-09T15:55:00.000Z');
  });
  test('deferred confirmation retry writes one monotonic hold version and reports in-flight conflicts as 409', async () => {
    const provider = google();
    const c = await card('podcast-deferred-confirm');
    const proposed = (await invoke('POST', '/api/calendar-holds', { date: '2026-11-09', title: 'Test hold', topic: 'Test', cardId: c.id, guestRef: 'guest@example.test' })).data.hold;
    provider.state.loseInviteResponse = true;
    const first = await invoke('POST', `/api/calendar-holds/${proposed.id}/confirm`, {});
    assert.equal(first.code, 200, first.raw);
    assert.equal(first.data.hold.googleSync.state, 'deferred');
    assert.equal(first.data.hold.version, proposed.version + 1);
    const existing = (await getCardConsistent(db, c.id))!;
    const locked = await updateCard(db, c.id, { expectedVersion: existing.version, patch: { eventTime: { ...existing.eventTime!, sync: 'syncing', syncStartedAt: new Date().toISOString() } } });
    assert.equal((await invoke('POST', `/api/calendar-holds/${proposed.id}/confirm`, {})).code, 409);
    await updateCard(db, c.id, { expectedVersion: locked.version, patch: { eventTime: { ...locked.eventTime!, sync: 'deferred' } } });
    const retry = await invoke('POST', `/api/calendar-holds/${proposed.id}/confirm`, {});
    assert.equal(retry.code, 200, retry.raw);
    assert.equal(retry.data.hold.version, first.data.hold.version + 1);
    assert.equal(retry.data.hold.googleSync.state, 'synced');
    assert.equal((await invoke('GET', `/api/calendar-holds/${proposed.id}`)).data.hold.version, retry.data.hold.version);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
  });
  test('populated fallback guest document is sent; invalid document fails before reservation or Google', async () => {
    const provider = google();
    const c = await card('webinar-guest-document');
    await updateCard(db, c.id, { expectedVersion: c.version, patch: { cardLinks: [
      { name: 'Podcast document', url: '' }, { name: 'Guest materials', url: 'https://example.test/guest' },
    ] } });
    const sent = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30', guestEmails: ['guest@example.test'] });
    assert.equal(sent.code, 200, sent.raw);
    const event = provider.events.get(HOLD_ORGANIZER)!.get(sent.data.card.eventTime.googleEventIds[HOLD_ORGANIZER]);
    assert.match(event.description, /https:\/\/example.test\/guest/);
    const bad = await card('webinar-invalid-document');
    await updateCard(db, bad.id, { expectedVersion: bad.version, patch: { cardLinks: [{ name: 'Guest materials', url: 'http://example.test/guest' }] } });
    const before = provider.calls.length;
    const rejected = await invoke('POST', `/api/cards/${bad.id}/time`, { at: '2026-11-09 14:30', guestEmails: ['guest@example.test'] });
    assert.equal(rejected.code, 422, rejected.raw);
    assert.match(rejected.data.error, /HTTPS/);
    assert.equal(provider.calls.length, before);
    assert.equal((await getCardConsistent(db, bad.id))!.eventTime, undefined);
  });
  test('a deferred attempt is retried with cards time; invite adoption is restricted to configured calendars', async () => {
    const provider = google();
    provider.state.account = 'wrong@example.test';
    const c = await card('webinar-adoption-conflict');
    const first = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30', guestEmails: ['guest@example.test'] });
    assert.equal(first.code, 502, first.raw);
    assert.deepEqual(first.data.card.eventTime.googleEventIds, {});
    assert.ok(first.data.error, 'deferred reason reaches CLI and UI clients');
    const adopted = await invoke('POST', `/api/cards/${c.id}/calendar-invites`, { eventId: 'another-event', calendar: 'legacy@example.test' });
    assert.equal(adopted.code, 400, adopted.raw);
    assert.match(adopted.data.error, /not one of the configured DataOps calendars/);
    provider.state.account = HOLD_ORGANIZER;
    const retried = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30' });
    assert.equal(retried.code, 200, retried.raw);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
  });
  test('retry after uncertain Google response recovers same event and closes task', async () => {
    const provider = google();
    provider.state.loseInviteResponse = true;
    const c = await card('webinar-retry');
    const first = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30', guestEmails: ['guest@example.test'] });
    assert.equal(first.code, 502, first.raw);
    assert.equal(first.data.card.calendarInvites.length, 0);
    assert.equal(first.data.invite.outcome, 'deferred');
    assert.equal(first.data.taskClosure.outcome, 'not_attempted');
    const retry = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-09 14:30' });
    assert.equal(retry.code, 200, retry.raw);
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
    assert.equal(retry.data.invite.outcome, 'sent');
    assert.equal(retry.data.taskClosure.outcome, 'closed');
    assert.equal((await invoke('GET', '/api/tasks', undefined, { cardId: c.id })).data.tasks[0].status, 'done');
  });
  test('cards time returns 200 with invite result and blocked taskClosure when invite Task prerequisites are open, then closes after prerequisites complete', async () => {
    const provider = google();
    const template = await createTemplate(db, {
      name: 'podcast-prereqs',
      type: 'podcast-prereqs',
      origin: 'git',
      triggerType: 'manual',
      taskDefinitions: [
        { refId: 'obtain-email', description: "Obtain speaker's email", offsetDays: -30 },
        { refId: 'propose-invite', description: 'Create a proposed calendar invite', offsetDays: -28, dependsOn: ['obtain-email'] },
        { refId: 'agree-date', description: 'Agree on a date', offsetDays: -27, dependsOn: ['propose-invite'] },
        {
          refId: 'create-calendar-invite',
          description: 'Create a calendar invite for guest speaker',
          offsetDays: -26,
          dependsOn: ['obtain-email', 'propose-invite', 'agree-date'],
        },
      ],
    });
    const created = await invoke('POST', '/api/cards', {
      templateId: template.id,
      title: 'Ian Vanagas podcast',
      anchorDate: '2026-12-01',
    });
    assert.equal(created.code, 201, created.raw);
    const c = created.data.card;

    const first = await invoke('POST', `/api/cards/${c.id}/time`, {
      at: '2026-12-01 12:30',
      duration: 60,
      tz: 'Europe/Berlin',
      guestEmails: ['ian@posthog.com'],
    });
    assert.equal(first.code, 200, first.raw);
    assert.equal(first.data.invite.outcome, 'sent');
    assert.equal(first.data.invite.state, 'synced');
    assert.ok(first.data.card.calendarInvites.length > 0);
    assert.equal(first.data.taskClosure.outcome, 'blocked');
    assert.match(first.data.taskClosure.message, /Create a calendar invite for guest speaker/);
    assert.match(first.data.taskClosure.message, /Obtain speaker's email/);
    assert.equal(first.data.taskClosure.tasks.length, 1);
    assert.equal(first.data.taskClosure.tasks[0].outcome, 'blocked');
    assert.equal(first.data.taskClosure.tasks[0].status, 'todo');
    assert.equal(first.data.taskClosure.tasks[0].code, 'prerequisites-incomplete');
    assert.equal(first.data.taskClosure.tasks[0].unmetPrerequisites.length, 3);

    const tasks = (await invoke('GET', '/api/tasks', undefined, { cardId: c.id })).data.tasks;
    const byRef = new Map<string, any>(tasks.map((t: any) => [t.templateTaskRef, t]));
    assert.equal(byRef.get('create-calendar-invite').status, 'todo');

    for (const ref of ['obtain-email', 'propose-invite', 'agree-date']) {
      const prereq = (await invoke('GET', `/api/tasks/${byRef.get(ref).id}`)).data;
      const done = await invoke('PUT', `/api/tasks/${prereq.id}`, {
        expectedVersion: prereq.version,
        status: 'done',
      });
      assert.equal(done.code, 200, done.raw);
    }

    const second = await invoke('POST', `/api/cards/${c.id}/time`, {
      at: '2026-12-01 12:30',
      duration: 60,
      tz: 'Europe/Berlin',
      guestEmails: ['ian@posthog.com'],
    });
    assert.equal(second.code, 200, second.raw);
    assert.equal(second.data.invite.outcome, 'sent');
    assert.equal(second.data.taskClosure.outcome, 'closed');
    assert.equal(second.data.taskClosure.tasks[0].outcome, 'closed');
    assert.equal(second.data.taskClosure.tasks[0].status, 'done');
    assert.equal(provider.events.get(HOLD_ORGANIZER)!.size, 1);
    assert.equal((await invoke('GET', `/api/tasks/${byRef.get('create-calendar-invite').id}`)).data.status, 'done');

    const third = await invoke('POST', `/api/cards/${c.id}/time`, {
      at: '2026-12-01 12:30',
      duration: 60,
      tz: 'Europe/Berlin',
      guestEmails: ['ian@posthog.com'],
    });
    assert.equal(third.code, 200, third.raw);
    assert.equal(third.data.taskClosure.outcome, 'already_closed');
    assert.equal(third.data.taskClosure.tasks[0].outcome, 'already_closed');
  });

  test('cards time repairs a mismatched anchor when setting and moving a synced invite', async () => {
    google();
    const c = await card('webinar-anchor-repair');
    const assigned = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2026-11-26 12:30', guestEmails: ['guest@example.test'] });
    assert.equal(assigned.code, 200, assigned.raw);
    assert.equal(assigned.data.card.anchorDate, '2026-11-26');
    const moved = await invoke('POST', `/api/cards/${c.id}/time`, { at: '2027-01-11 12:30', guestEmails: ['guest@example.test'] });
    assert.equal(moved.code, 200, moved.raw);
    assert.equal(moved.data.card.anchorDate, '2027-01-11');
    assert.equal(moved.data.card.eventTime.startIso, '2027-01-11T11:30:00.000Z');
  });

  test('allows moving or clearing anchorDate and eventTime when eventTime is phantom (no Event record, no live Google invites) without creating invites', async () => {
    const provider = google();
    const c = await card('aishl-workshop');

    // Seed phantom eventTime (no Event record, empty googleEventIds, no calendarInvites)
    const seeded = await updateCard(db, c.id, {
      expectedVersion: c.version,
      patch: {
        eventTime: {
          ...cardEventInterval('2026-11-16 14:00', 120, 'Europe/Berlin'),
          eventKey: `card:${c.id}`,
          googleEventIds: {},
          sync: 'synced',
          syncStartedAt: new Date().toISOString(),
        },
        calendarInvites: [],
      },
    });

    const eventsBefore = provider.events.get(HOLD_ORGANIZER)?.size || 0;

    // Move anchorDate and eventTime without creating any Google Calendar invite or Event hold
    const moved = await invoke('PUT', `/api/cards/${c.id}`, {
      expectedVersion: seeded.version,
      anchorDate: '2026-11-24',
      eventTime: { at: '2026-11-24 14:00', duration: 120, tz: 'Europe/Berlin' },
    });
    assert.equal(moved.code, 200, moved.raw);
    assert.equal(moved.data.card.anchorDate, '2026-11-24');
    assert.equal(moved.data.card.eventTime.startIso, '2026-11-24T13:00:00.000Z');
    assert.equal(moved.data.card.eventTime.endIso, '2026-11-24T15:00:00.000Z');
    assert.equal(moved.data.card.eventTime.timeZone, 'Europe/Berlin');
    assert.equal(moved.data.card.eventTime.durationMinutes, 120);
    assert.deepEqual(moved.data.card.eventTime.googleEventIds, {});
    assert.equal(provider.events.get(HOLD_ORGANIZER)?.size || 0, eventsBefore);

    // No Event record was created: the Card resolves to no invitation and no listing.
    const eventCheck = await invoke('GET', `/api/events/${c.id}`);
    assert.equal(eventCheck.code, 200, eventCheck.raw);
    assert.equal(eventCheck.data.event, null);
    assert.equal(eventCheck.data.listing, null);

    // Clear anchorDate and eventTime
    const cleared = await invoke('PUT', `/api/cards/${c.id}`, {
      expectedVersion: moved.data.card.version,
      anchorDate: null,
      eventTime: null,
    });
    assert.equal(cleared.code, 200, cleared.raw);
    assert.equal(cleared.data.card.anchorDate, undefined);
    assert.equal(cleared.data.card.eventTime, undefined);
  });

  test('still blocks anchorDate and eventTime changes when a live Google invite is attached', async () => {
    google();
    const c = await card('podcast-episode');

    const timed = await invoke('POST', `/api/cards/${c.id}/time`, {
      at: '2026-12-01 12:30',
      duration: 60,
      tz: 'Europe/Berlin',
      guestEmails: ['guest@example.test'],
    });
    assert.equal(timed.code, 200, timed.raw);

    const blocked = await invoke('PUT', `/api/cards/${c.id}`, {
      expectedVersion: timed.data.card.version,
      anchorDate: '2026-12-05',
    });
    assert.equal(blocked.code, 409);
    assert.equal(blocked.data.code, 'event_hold_owns_date');
  });
});

import { mapCard } from '../src/export/portableMappers';
test('portable Card export retains guest addresses and event identity for recovery', () => {
  const eventTime = { ...cardEventInterval('2026-11-09 14:30'), eventKey: 'card:test', googleEventIds: { organizer: 'event-1' }, sync: 'synced' };
  const exported = mapCard({ id: 'test', guestEmails: ['guest@example.test'], eventTime });
  assert.deepEqual(exported.guest_emails, ['guest@example.test']);
  assert.deepEqual(exported.event_time, eventTime);
});

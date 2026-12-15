import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { after, before, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { invokeHistoricalHoldFixture as handler } from './helpers/historical-card-hold';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { getCardConsistent } from '../src/db/cards';
import { getCalendarHold, putCalendarHold } from '../src/db/calendarHolds';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/routes/calendarHolds';
import { setDapierBrokerClientsForTests, DEFAULT_HOLD_GOOGLE_CALENDARS, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { HOLD_ORGANIZER } from '../src/calendar/holdGoogleSync';
import { HOLD_REQUIRED_ATTENDEES, HOLD_ZOOM_LOCATION, confirmedTitle, holdDocumentLabel } from '../src/calendar/holds';
import type { Template } from '../src/types';
import { EMPTY_TEMPLATE, templateLink } from './helpers/cardTemplate';
import { holdGoogleProvider } from './helpers/hold-google';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';

async function invoke(method: string, path: string, body?: unknown) {
  const response = await handler({ httpMethod: method, path, body: body ? JSON.stringify(body) : null, headers: {} });
  return { status: response.statusCode, ...JSON.parse(response.body) };
}
const input = {
  date: '2026-11-03', window: 'midday', title: 'Guest at DataTalks.Club Podcast',
  topic: 'Topic', guestRef: 'guest@example.com', documentUrl: 'https://example.com/podcast',
};
const offline = () => setDapierBrokerClientsForTests({ readSecret: async () => {
  throw Object.assign(new Error('offline'), { name: 'CredentialsProviderError' });
} });

describe('calendar invite SOP contract', () => {
  let client: DynamoDBDocumentClient;
  let checklistFixture: ReturnType<typeof createTaskChecklistFixture>;
  before(async () => {
    installOwnerAvailabilityFixture();
    checklistFixture = createTaskChecklistFixture();
    configureTaskChecklistStore(checklistFixture.store);
    client = await getClient(await startLocal());
    await createTables(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'orin-selected' }, 'test');
    offline();
  });
  afterEach(() => { setCalendarHoldGoogleDepsForTests({}); offline(); });
  after(async () => {
    configureTaskChecklistStore(null);
    checklistFixture.cleanup();
    await stopLocal();
  });

  it('propose → confirm → release: Orin organizer, personal block, one normal invitation', async () => {
    const google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const created = await invoke('POST', '/api/calendar-holds', { ...input, title: `Proposed - ${input.title}` });
    assert.equal(created.status, 201);
    const hold = created.hold;
    assert.equal(hold.title, input.title);
    assert.equal(hold.googleTitle, `[Proposed] ${input.title}`);
    assert.equal(hold.googleSync.state, 'synced', hold.googleSync.reason);
    assert.deepEqual(Object.keys(hold.googleEventIds).sort(), [HOLD_ORGANIZER, ...DEFAULT_HOLD_GOOGLE_CALENDARS].sort());
    const proposals = [...google.events.values()].flatMap((store) => [...store.values()]);
    assert.equal(proposals.length, 2, 'organizer source plus one personal block');
    assert.equal(new Set(proposals.map((e) => e.iCalUID)).size, 1);
    for (const [calendar, store] of google.events) {
      for (const event of store.values()) {
        assert.equal(event.summary, hold.googleTitle);
        assert.equal(event.description, '');
        assert.equal(event.organizer.email, HOLD_ORGANIZER);
        // Copies keep their own target calendar as the sole attendee (the
        // import constraint); the organizer proposal stays attendee-free.
        assert.deepEqual(event.attendees, calendar === HOLD_ORGANIZER ? [] : [{ email: calendar }]);
        assert.ok(!JSON.stringify(event).includes(hold.id));
        assert.ok(!('conferenceData' in event));
      }
    }
    const confirmed = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.hold.title, input.title);
    assert.equal(confirmed.hold.googleTitle, input.title);
    assert.equal(confirmed.hold.googleSync.state, 'synced');
    assert.equal(google.zoomCalls.find(call => call.method === 'POST')?.body.settings.auto_recording, 'cloud');
    const invites = google.calls.filter((c) => c.method === 'PATCH' && c.url.searchParams.get('sendUpdates') === 'all');
    assert.equal(invites.length, 1);
    assert.ok(decodeURIComponent(invites[0].url.pathname).includes(HOLD_ORGANIZER));
    assert.deepEqual(invites[0].body.attendees, [input.guestRef, ...HOLD_REQUIRED_ATTENDEES].map((email) => ({ email })));
    assert.equal(invites[0].body.guestsCanModify, true);
    for (const store of google.events.values()) for (const event of store.values()) {
      assert.equal(event.summary, input.title);
      assert.match(event.description, /^Zoom link: https:\/\/zoom\.us\/j\/\d+\n\nPodcast document: /);
      assert.ok(event.description.endsWith(`Podcast document: ${input.documentUrl}`));
      assert.doesNotMatch(event.description, /DataOps|hold_|tentative|confirmed/);
      assert.match(event.location, /^https:\/\/zoom\.us\/j\/\d+$/);
      assert.notEqual(event.location, HOLD_ZOOM_LOCATION, 'a new hold never gets the shared room');
      assert.equal(event.start.dateTime, '2026-11-03T11:25:00.000Z');
      assert.equal(event.end.dateTime, hold.endIso);
      assert.equal(event.start.timeZone, 'Europe/Berlin');
    }
    const count = google.calls.length;
    assert.equal((await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`)).status, 409);
    assert.equal(google.calls.length, count);
    await invoke('POST', `/api/calendar-holds/${hold.id}/release`);
    assert.ok([...google.events.values()].every((store) => store.size === 0));
    assert.equal(google.calls.filter((c) => c.method === 'DELETE' && c.url.searchParams.get('sendUpdates') === 'all').length, 1);
    assert.ok(google.calls.filter((c) => c.url.pathname === '/api/agent/token' && c.body.connection_id !== 'zoom-api').every((c) =>
      c.body.connection_id === 'orin-selected' && c.body.agent === 'personal-scheduler'));
  });

  it('rejects the personal Gmail identity before event writes', async () => {
    const google = holdGoogleProvider();
    google.state.account = 'alexey.s.grigoriev@gmail.com';
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const result = await invoke('POST', '/api/calendar-holds', input);
    assert.equal(result.hold.googleSync.state, 'deferred');
    assert.match(result.hold.googleSync.reason, /Orin/);
    assert.equal(google.events.size, 0);
  });

  it('recovers partial copies and a lost invitation response without duplicates', async () => {
    const google = holdGoogleProvider();
    google.state.failCalendar = DEFAULT_HOLD_GOOGLE_CALENDARS[0];
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const { hold } = await invoke('POST', '/api/calendar-holds', {
      ...input, title: 'Guest at DataTalks.Club Workshop', duration: 90,
    });
    assert.equal(hold.googleSync.state, 'deferred');
    assert.equal(Object.keys(hold.googleEventIds).length, 1);
    google.state.failCalendar = '';
    google.state.loseInviteResponse = true;
    const first = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(first.hold.googleSync.state, 'deferred');
    const retried = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(retried.hold.googleSync.state, 'synced', retried.hold.googleSync.reason);
    assert.equal(google.calls.filter((c) => c.method === 'POST' && c.url.pathname.endsWith('/import')).length, 2);
    assert.equal(google.calls.filter((c) => c.method === 'PATCH' && c.url.searchParams.get('sendUpdates') === 'all').length, 1);
    const organizer = [...google.events.get(HOLD_ORGANIZER)!.values()][0];
    assert.match(organizer.description, /Workshop document:/);
    assert.equal(Date.parse(organizer.end.dateTime) - Date.parse(organizer.start.dateTime), 95 * 60000);
  });

  it('confirm recovers a personal copy Google cancelled since the proposal, on the same organizer event', async () => {
    const personal = DEFAULT_HOLD_GOOGLE_CALENDARS[0];
    const google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const { hold } = await invoke('POST', '/api/calendar-holds', {
      ...input, title: 'Guest at DataTalks.Club Workshop', duration: 90, cardId: 'cancelled-copy',
    });
    assert.equal(hold.googleSync.state, 'synced', hold.googleSync.reason);
    const organizerId = hold.googleEventIds[HOLD_ORGANIZER];
    const cancelledId = hold.googleEventIds[personal];
    // Google cancels the personal copy, and the Card's link to it is marked stale.
    google.events.get(personal)!.set(cancelledId, { id: cancelledId, status: 'cancelled' });
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: {
      PK: 'CARD#cancelled-copy', SK: 'CARD#cancelled-copy', id: 'cancelled-copy',
      ...templateLink(), version: 1, status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0,
      calendarInvites: [
        { calendar: HOLD_ORGANIZER, eventId: organizerId, url: 'https://calendar.example/organizer' },
        { calendar: personal, eventId: cancelledId, url: 'https://calendar.example/copy', staleAt: '2026-11-04T00:00:00.000Z' },
      ],
    } }));
    google.calls.length = 0;

    const confirmed = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed));
    assert.equal(confirmed.hold.googleSync.state, 'synced', confirmed.hold.googleSync.reason);
    assert.equal(confirmed.hold.googleEventIds[HOLD_ORGANIZER], organizerId, 'the same organizer event');
    assert.notEqual(confirmed.hold.googleEventIds[personal], cancelledId);
    // One invitation, from the organizer; the dropped stub and the re-import are silent.
    const invitations = google.calls.filter((c) => c.method === 'PATCH' && c.url.searchParams.get('sendUpdates') === 'all');
    assert.equal(invitations.length, 1);
    assert.ok(decodeURIComponent(invitations[0].url.pathname).includes(HOLD_ORGANIZER));
    assert.ok(google.calls.filter((c) => c.method === 'DELETE').every((c) => c.url.searchParams.get('sendUpdates') === 'none'));
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(organizerId)!;
    assert.equal(google.events.get(personal)!.size, 1, 'one live copy, no duplicate');
    const copy = [...google.events.get(personal)!.values()][0];
    assert.deepEqual([copy.iCalUID, copy.summary, copy.start, copy.end, copy.location],
      [organizer.iCalUID, organizer.summary, organizer.start, organizer.end, organizer.location]);

    // The Card links the restored copy and keeps no stale row.
    const card = (await getCardConsistent(client, 'cancelled-copy'))!;
    assert.deepEqual(card.calendarInvites!.map(invite => [invite.calendar, invite.eventId, Boolean(invite.staleAt)]).sort(),
      [[HOLD_ORGANIZER, organizerId, false], [personal, confirmed.hold.googleEventIds[personal], false]].sort());
    assert.equal(card.eventTime?.sync, 'synced');

    const callCount = google.calls.length;
    const repeated = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(repeated.status, 200, JSON.stringify(repeated));
    assert.equal(google.calls.length, callCount, 'a repeated confirm invites nobody again');
  });

  it('uses the team store and the stored connection when propose was deferred', async () => {
    const { hold } = await invoke('POST', '/api/calendar-holds', input);
    assert.equal(hold.googleSync.state, 'deferred');
    const google = holdGoogleProvider();
    let reads = 0;
    setDapierBrokerClientsForTests({ readSecret: async (name: string) => {
      assert.equal(name, 'personal-scheduler.dapier-api-token');
      reads++; return JSON.stringify({ api_token: 'test-machine' });
    } });
    setCalendarHoldGoogleDepsForTests({ fetchImpl: google.fetchImpl });
    const result = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(result.hold.googleSync.state, 'synced');
    assert.ok(reads >= 1); // the write mints a token; the Google read-back validation mints another
    assert.equal(google.calls.find((c) => c.body?.connection_id !== 'zoom-api')!.body.connection_id, 'orin-selected');
    assert.ok(google.calls.some((c) => c.body?.connection_id === 'zoom-api'), 'the meeting is made through the Zoom connection');
    assert.deepEqual(await getCalendarHold(client, hold.id), result.hold);
  });

  it('cannot confirm without a permitted guest or send independent personal-owned events', async () => {
    for (const guestRef of [undefined, 'guest-slug', 'valeriia@datatalks.club']) {
      const { hold } = await invoke('POST', '/api/calendar-holds', { ...input, guestRef });
      assert.equal((await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`)).status, 422);
      assert.equal((await getCalendarHold(client, hold.id))?.status, 'tentative');
    }
    const { hold } = await invoke('POST', '/api/calendar-holds', input);
    await putCalendarHold(client, { ...hold, googleEventIds: { 'alexey.s.grigoriev@gmail.com': 'independent-event' } });
    const google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const result = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(result.hold.googleSync.state, 'deferred');
    assert.match(result.hold.googleSync.reason, /organizer reconciliation/);
    assert.equal(google.calls.filter((c) => c.body?.connection_id !== 'zoom-api').length, 0);
  });

  it('confirmation accepts the guest later and includes only the named guest document from its Card', async () => {
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: {
      PK: 'CARD#invite-document', SK: 'CARD#invite-document', id: 'invite-document',
      ...templateLink(), version: 1, status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0, cardLinks: [
        { name: 'Guest research', url: 'https://example.com/internal-research' },
        { name: 'Guest materials', url: 'https://example.com/guest-document' },
      ],
    } }));
    const { hold } = await invoke('POST', '/api/calendar-holds', { ...input, cardId: 'invite-document', documentUrl: undefined, guestRef: undefined });
    const google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const result = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`, { guestRef: input.guestRef });
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(result.hold.googleSync.state, 'synced');
    const organizer = [...google.events.get(HOLD_ORGANIZER)!.values()][0];
    assert.match(organizer.description, /Podcast document: https:\/\/example.com\/guest-document/);
    assert.doesNotMatch(organizer.description, /research/);
    assert.equal(result.hold.guestRef, input.guestRef);
  });

  it('labels a Card invite by its Template type and links the Card DataOps doc over a supplied Google Doc', async () => {
    const workshop = { ...EMPTY_TEMPLATE, id: 'synthetic-workshop-template', type: 'workshop', name: 'Workshop' } as Template;
    await client.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${workshop.id}`, SK: `TEMPLATE#${workshop.id}`, ...workshop } }));
    const dataopsDoc = 'https://ops.dtcdev.click/webinar-docs/sdoc-synthetic';
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: {
      PK: 'CARD#workshop-invite', SK: 'CARD#workshop-invite', id: 'workshop-invite', title: 'Build a Media Agent',
      ...templateLink(workshop), version: 1, status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0,
      cardLinks: [{ name: 'Speaker materials', url: dataopsDoc }],
    } }));
    const { hold } = await invoke('POST', '/api/calendar-holds', {
      ...input, title: 'Build a Media Agent', duration: 90, cardId: 'workshop-invite',
      documentUrl: 'https://docs.google.com/document/d/old-doc/edit',
    });
    const google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const result = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(result.status, 200, JSON.stringify(result));
    assert.equal(google.zoomCalls.find(call => call.method === 'POST')?.body.settings.auto_recording, 'cloud');
    for (const store of google.events.values()) for (const event of store.values()) {
      assert.match(event.description, /^Zoom link: https:\/\/zoom\.us\/j\/\d+\n\nWorkshop document: /);
      assert.ok(event.description.endsWith(`Workshop document: ${dataopsDoc}`));
    }
  });

  it('falls back to a neutral label for untyped events', () => {
    assert.equal(holdDocumentLabel(undefined, 'Office hours'), 'Event document');
    assert.equal(holdDocumentLabel('webinar', 'Guest at DataTalks.Club Podcast'), 'Webinar document');
    assert.equal(holdDocumentLabel(undefined, 'DataTalks.Club Webinar'), 'Webinar document');
    assert.equal(holdDocumentLabel('course'), 'Event document');
  });

  it("cards time keeps a hold-linked Card's guests even when a Luma link exists", async () => {
    const workshop = { ...EMPTY_TEMPLATE, id: 'synthetic-luma-workshop-template', type: 'workshop', name: 'Workshop' } as Template;
    await client.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${workshop.id}`, SK: `TEMPLATE#${workshop.id}`, ...workshop } }));
    const dataopsDoc = 'https://ops.dtcdev.click/workshop-docs/sdoc-luma-card';
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: {
      PK: 'CARD#luma-hold-invite', SK: 'CARD#luma-hold-invite', id: 'luma-hold-invite', title: 'Build a Media Agent',
      ...templateLink(workshop), version: 1, status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0,
      cardLinks: [
        { name: 'Luma', url: 'https://luma.com/synthetic-clubhouse' },
        { name: 'Workshop document', url: dataopsDoc },
      ],
    } }));
    const google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const { hold } = await invoke('POST', '/api/calendar-holds', {
      ...input, title: 'Build a Media Agent', cardId: 'luma-hold-invite',
    });
    const confirmed = await invoke('POST', `/api/calendar-holds/${hold.id}/confirm`);
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed));
    const organizer = [...google.events.get(HOLD_ORGANIZER)!.values()][0];
    assert.ok(organizer.attendees.some((a: any) => a.email === input.guestRef), 'the confirmed invite carries the guest');

    // Re-timing without explicit guests must not drop the live invite's
    // attendees (the Luma promo link must not silence a hold-linked Card).
    const retimed = await invoke('POST', '/api/cards/luma-hold-invite/time', { at: '2026-11-03 12:45' });
    assert.equal(retimed.status, 200, JSON.stringify(retimed));
    const patches = google.calls.filter((c) => c.method === 'PATCH' && c.url.searchParams.get('sendUpdates') === 'all'
      && decodeURIComponent(c.url.pathname).includes(HOLD_ORGANIZER));
    assert.ok(patches.length >= 1, 'the moved invitation is patched with updates');
    const organizerAfter = google.events.get(HOLD_ORGANIZER)!.get(organizer.id)!;
    assert.deepEqual(organizerAfter.attendees.map((a: any) => a.email).sort(),
      [input.guestRef, ...HOLD_REQUIRED_ATTENDEES].map((email) => email).sort());
    assert.match(organizerAfter.description, new RegExp(`Workshop document: ${dataopsDoc.replace(/[/.]/g, '\\$&')}`));

    // A Luma Card without a hold invitation stays silent and refuses guests.
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: {
      PK: 'CARD#luma-silent', SK: 'CARD#luma-silent', id: 'luma-silent', title: 'Pure Luma event',
      ...templateLink(workshop), version: 1, status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0,
      cardLinks: [{ name: 'Luma', url: 'https://luma.com/synthetic-pure' }],
    } }));
    const refused = await invoke('POST', '/api/cards/luma-silent/time', { at: '2026-11-09 14:30', guestEmails: ['guest@example.test'] });
    assert.equal(refused.status, 400, JSON.stringify(refused));
    assert.match(refused.error, /silent calendar entries/);

    // ...but it is not Zoom-free for Alexey: the host invite owns a Zoom meeting and carries its link (Hub intake 343ae9e9).
    const timed = await invoke('POST', '/api/cards/luma-silent/time', { at: '2026-11-09 14:30' });
    assert.equal(timed.status, 200, JSON.stringify(timed));
    const silentCard = (await client.send(new GetCommand({ TableName: TABLE_CARDS, Key: { PK: 'CARD#luma-silent', SK: 'CARD#luma-silent' } }))).Item!;
    const joinUrl = silentCard.eventTime.zoomUrl as string;
    assert.match(joinUrl, /^https:\/\/zoom\.us\/j\/\d+$/);
    const live = [...google.events.entries()].flatMap(([calendar, store]) => [...store.values()].map((event) => ({ calendar, event })))
      .filter(({ event }) => event.summary === 'Pure Luma event');
    const hostInvite = live.filter(({ event }) => event.location === joinUrl);
    assert.ok(hostInvite.length >= 1, 'a host invite carries the Zoom link as its location');
    for (const { event } of hostInvite) assert.ok(String(event.description).includes(`Zoom link: ${joinUrl}`));
    const organizerInvite = hostInvite.find(({ calendar }) => calendar === HOLD_ORGANIZER)!.event;
    assert.deepEqual(organizerInvite.attendees.map((a: any) => a.email).sort(), [...HOLD_REQUIRED_ATTENDEES].sort());
    // A Card whose earlier silent copies exist (or that kept the shared room) is upgraded in place to its own meeting.
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: {
      PK: 'CARD#luma-legacy', SK: 'CARD#luma-legacy', id: 'luma-legacy', title: 'Legacy silent event',
      ...templateLink(workshop), version: 1, status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0,
      cardLinks: [{ name: 'Luma', url: 'https://luma.com/synthetic-legacy' }],
    } }));
    const legacy = await invoke('POST', '/api/cards/luma-legacy/time', { at: '2026-11-10 14:30', listingOnly: true });
    assert.equal(legacy.status, 200, JSON.stringify(legacy));
    const legacyBefore = (await client.send(new GetCommand({ TableName: TABLE_CARDS, Key: { PK: 'CARD#luma-legacy', SK: 'CARD#luma-legacy' } }))).Item!;
    assert.equal(legacyBefore.eventTime.zoomUrl, undefined, 'the listing-only write made no meeting');
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: { ...legacyBefore, eventTime: { ...legacyBefore.eventTime, zoomUrl: HOLD_ZOOM_LOCATION } } }));
    const upgraded = await invoke('POST', '/api/cards/luma-legacy/time', { at: '2026-11-10 14:30' });
    assert.equal(upgraded.status, 200, JSON.stringify(upgraded));
    const legacyAfter = (await client.send(new GetCommand({ TableName: TABLE_CARDS, Key: { PK: 'CARD#luma-legacy', SK: 'CARD#luma-legacy' } }))).Item!;
    assert.match(legacyAfter.eventTime.zoomUrl, /^https:\/\/zoom\.us\/j\/\d+$/);
    assert.notEqual(legacyAfter.eventTime.zoomUrl, HOLD_ZOOM_LOCATION, 'the shared room is replaced by the event\'s own meeting');
    assert.deepEqual(legacyAfter.eventTime.googleEventIds[HOLD_ORGANIZER], legacyBefore.eventTime.googleEventIds[HOLD_ORGANIZER], 'the existing organizer event is updated in place');
    for (const { calendar, event } of live.filter(({ calendar }) => calendar === PUBLIC_DTC_EVENTS_CALENDAR)) {
      assert.ok(!/zoom\.us/.test(`${event.location}${event.description}`), `${calendar} stays Zoom-free`);
      assert.ok(!event.attendees?.length, `${calendar} stays attendee-free`);
    }
  });

  it('normalizes both SOP proposal spellings and validates document links', async () => {
    for (const prefix of ['(Proposal) ', 'Proposed - ', 'Proposed ']) assert.equal(confirmedTitle(prefix + input.title), input.title);
    const result = await invoke('POST', '/api/calendar-holds', { ...input, documentUrl: 'javascript:alert(1)' });
    assert.equal(result.status, 400);
  });
});

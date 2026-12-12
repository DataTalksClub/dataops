import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { handler } from '../src/handler';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { setCalendarHoldGoogleDepsForTests } from '../src/routes/calendarHolds';
import { setDapierBrokerClientsForTests, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { HOLD_ORGANIZER } from '../src/calendar/holdGoogleSync';
import { buildHold } from '../src/calendar/holds';
import { checkHoldSuperseded, findSupersededHolds } from '../src/calendar/supersededHold';
import { getCalendarHold, putCalendarHold } from '../src/db/calendarHolds';
import { getCardConsistent, updateCard, createCard as createCardRow } from '../src/db/cards';
import { createTemplate } from '../src/db/templates';
import { templateLink } from './helpers/cardTemplate';
import { holdGoogleProvider } from './helpers/hold-google';
import { setEventEmailSenderForTests } from '../src/events/service';
import { policy as eventPolicy } from './helpers/eventPolicy';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { putEmptyTemplate, EMPTY_TEMPLATE_ID } from './helpers/cardTemplate';
import type { LambdaResponse } from '../src/types';

const invoke = (
  method: string,
  pathName: string,
  body?: unknown,
  query: Record<string, string> = {},
): Promise<LambdaResponse> =>
  handler({
    httpMethod: method,
    path: pathName,
    body: body === undefined ? null : JSON.stringify(body),
    headers: {},
    queryStringParameters: query,
  });
const parse = (r: LambdaResponse): any => JSON.parse(r.body);

async function createCard(title = 'Superseded card'): Promise<any> {
  const res = await invoke('POST', '/api/cards', {
    title,
    anchorDate: '2026-12-16',
    templateId: EMPTY_TEMPLATE_ID,
  });
  assert.strictEqual(res.statusCode, 201, res.body);
  return parse(res).card;
}

function seedHold(overrides: Record<string, unknown> = {}) {
  const base = buildHold(
    { date: '2026-12-17', title: 'Database CI/CD', topic: 'Database CI/CD', guestRef: 'harishshenoy552@gmail.com' },
    'test-operator',
  );
  return {
    ...base,
    status: 'confirmed' as const,
    confirmedAt: base.createdAt,
    googleTitle: 'Database CI/CD',
    googleEventIds: { [HOLD_ORGANIZER]: 'evt-stale' },
    googleSync: { state: 'synced' as const },
    ...overrides,
  };
}

async function linkCardInvite(client: DynamoDBDocumentClient, cardId: string, eventKey: string, eventId: string) {
  const current = (await getCardConsistent(client, cardId))!;
  return updateCard(client, cardId, {
    expectedVersion: current.version,
    patch: {
      calendarInvites: [
        {
          calendar: HOLD_ORGANIZER,
          eventId,
          url: `https://calendar.google.com/calendar/event?eid=${eventId}`,
          createdAt: '2026-11-21T00:00:00.000Z',
          createdBy: 'test-operator',
        },
      ],
      eventTime: {
        startIso: '2026-12-16T11:30:00.000Z',
        endIso: '2026-12-16T12:30:00.000Z',
        timeZone: 'Europe/Berlin',
        durationMinutes: 60,
        eventKey,
        googleEventIds: { [HOLD_ORGANIZER]: eventId },
        sync: 'synced',
        syncStartedAt: '2026-11-21T00:00:00.000Z',
      },
      guestEmails: ['harishshenoy552@gmail.com'],
    } as any,
  });
}

describe('superseded holds are never re-synced to Google', () => {
  let client: DynamoDBDocumentClient;
  before(async () => {
    installOwnerAvailabilityFixture();
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    await putEmptyTemplate(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'google-calendar' }, 'test-operator');
    setDapierBrokerClientsForTests({
      readSecret: async () => {
        throw Object.assign(new Error('no aws in unit test'), { name: 'CredentialsProviderError' });
      },
    });
  });
  after(async () => {
    setCalendarHoldGoogleDepsForTests({});
    await stopLocal();
  });

  describe('checkHoldSuperseded', () => {
    const hold = { id: 'hold_stale', cardId: 'card-1', googleEventIds: { [HOLD_ORGANIZER]: 'evt-stale' } };
    it('ignores holds without a Card', () => {
      assert.equal(checkHoldSuperseded({ ...hold, cardId: undefined }, null).superseded, false);
    });
    it('ignores a missing Card', () => {
      assert.equal(checkHoldSuperseded(hold, null).superseded, false);
    });
    it('allows the hold that IS the Card invitation', () => {
      const card = { id: 'card-1', eventTime: { eventKey: 'hold_stale' }, calendarInvites: [] } as any;
      assert.equal(checkHoldSuperseded(hold, card).superseded, false);
    });
    it('flags a Card that owns a different hold invitation', () => {
      const card = { id: 'card-1', eventTime: { eventKey: 'hold_live' }, calendarInvites: [] } as any;
      const verdict = checkHoldSuperseded(hold, card);
      assert.equal(verdict.superseded, true);
      assert.match(verdict.reason || '', /hold_live/);
    });
    it('allows a Card with only its own listing entries', () => {
      const card = { id: 'card-1', eventTime: { eventKey: 'card:card-1' }, calendarInvites: [] } as any;
      assert.equal(checkHoldSuperseded(hold, card).superseded, false);
    });
    it('flags live non-hold invites on a Card without eventTime', () => {
      const card = {
        id: 'card-1',
        calendarInvites: [{ calendar: HOLD_ORGANIZER, eventId: 'evt-live' }],
      } as any;
      assert.equal(checkHoldSuperseded(hold, card).superseded, true);
    });
    it('allows live invites that ARE this hold copies', () => {
      const card = {
        id: 'card-1',
        calendarInvites: [{ calendar: HOLD_ORGANIZER, eventId: 'evt-stale' }],
      } as any;
      assert.equal(checkHoldSuperseded(hold, card).superseded, false);
    });
    it('ignores stale and public-calendar invites', () => {
      const card = {
        id: 'card-1',
        calendarInvites: [
          { calendar: HOLD_ORGANIZER, eventId: 'evt-gone', staleAt: '2026-11-01T00:00:00.000Z' },
          { calendar: PUBLIC_DTC_EVENTS_CALENDAR, eventId: 'evt-public' },
        ],
      } as any;
      assert.equal(checkHoldSuperseded(hold, card).superseded, false);
    });
  });

  describe('findSupersededHolds', () => {
    it('reports only active holds and sorts by id', () => {
      const holds = [
        { id: 'hold_b', cardId: 'card-1', status: 'confirmed', googleEventIds: {} },
        { id: 'hold_a', cardId: 'card-1', status: 'tentative', googleEventIds: {} },
        { id: 'hold_released', cardId: 'card-1', status: 'released', googleEventIds: {} },
        { id: 'hold_nocard', status: 'tentative', googleEventIds: {} },
      ] as any;
      const cards = new Map([['card-1', { id: 'card-1', eventTime: { eventKey: 'hold_live' } } as any]]);
      const found = findSupersededHolds(holds, cards);
      assert.deepEqual(found.map((f) => f.holdId), ['hold_a', 'hold_b']);
    });
  });

  describe('confirm/move/audit routes', () => {
    it('refuses to confirm a hold superseded by the Card invite without touching Google', async () => {
      const card = await createCard('Superseded confirm card');
      await linkCardInvite(client, card.id, 'hold_live', 'evt-live');
      const before = seedHold({ id: 'hold_stale_confirm', cardId: card.id });
      await putCalendarHold(client, before as any);
      let googleCalls = 0;
      setCalendarHoldGoogleDepsForTests({
        credential: 'test-machine',
        fetchImpl: (async () => {
          googleCalls += 1;
          return new Response('{}', { status: 503 });
        }) as typeof fetch,
      });
      try {
        const res = await invoke('POST', '/api/calendar-holds/hold_stale_confirm/confirm', {});
        assert.equal(res.statusCode, 409, res.body);
        assert.match(parse(res).error, /different invitation/);
        assert.equal(parse(res).code, 'hold_superseded');
        assert.equal(googleCalls, 0, 'superseded confirm must not reach Google');
        assert.deepEqual(await getCalendarHold(client, 'hold_stale_confirm'), before);
      } finally {
        setCalendarHoldGoogleDepsForTests({});
      }
    });

    it('refuses to move a hold superseded by the Card invite without rewriting it', async () => {
      const card = await createCard('Superseded move card');
      await linkCardInvite(client, card.id, 'hold_live', 'evt-live');
      const before = seedHold({ id: 'hold_stale_move', cardId: card.id });
      await putCalendarHold(client, before as any);
      let googleCalls = 0;
      setCalendarHoldGoogleDepsForTests({
        credential: 'test-machine',
        fetchImpl: (async () => {
          googleCalls += 1;
          return new Response('{}', { status: 503 });
        }) as typeof fetch,
      });
      try {
        const res = await invoke('POST', '/api/calendar-holds/hold_stale_move/move', { date: '2026-12-17' });
        assert.equal(res.statusCode, 409, res.body);
        assert.equal(parse(res).code, 'hold_superseded');
        assert.equal(googleCalls, 0, 'superseded move must not reach Google');
        const after = await getCalendarHold(client, 'hold_stale_move');
        assert.equal(after?.createdAt, before.createdAt, 'superseded move must not rewrite createdAt');
        assert.equal(after?.date, before.date);
      } finally {
        setCalendarHoldGoogleDepsForTests({});
      }
    });

    it('still releases a superseded hold (cleanup stays allowed)', async () => {
      const card = await createCard('Superseded release card');
      await linkCardInvite(client, card.id, 'hold_live', 'evt-live');
      await putCalendarHold(client, seedHold({ id: 'hold_stale_release', cardId: card.id }) as any);
      const res = await invoke('POST', '/api/calendar-holds/hold_stale_release/release', { reason: 'manual' });
      assert.equal(res.statusCode, 200, res.body);
      assert.equal((await getCalendarHold(client, 'hold_stale_release'))?.status, 'released');
    });

    it('lists superseded holds read-only', async () => {
      const res = await invoke('GET', '/api/calendar-holds/superseded');
      assert.equal(res.statusCode, 200, res.body);
      const ids = (parse(res).superseded || []).map((entry: any) => entry.holdId);
      assert.ok(ids.includes('hold_stale_confirm'), `audit lists the stale confirm hold: ${ids.join(',')}`);
      assert.ok(ids.includes('hold_stale_move'), `audit lists the stale move hold: ${ids.join(',')}`);
      assert.equal(parse(res).googleWrites, 0);
    });

    it('still confirms a standalone hold with no Card', async () => {
      const created = await invoke('POST', '/api/calendar-holds', {
        date: '2026-12-20', title: 'Standalone topic', topic: 'Standalone topic', guestRef: 'guest@example.test',
      });
      assert.equal(created.statusCode, 201, created.body);
      const res = await invoke('POST', `/api/calendar-holds/${parse(created).hold.id}/confirm`, {});
      assert.equal(res.statusCode, 200, res.body);
    });

    it('refuses event reschedule/approve on a stale hold the Card moved past', async () => {
      const template = await createTemplate(client, {
        name: 'Podcast', type: 'podcast', eventPolicy: eventPolicy('podcast'), taskDefinitions: [],
      });
      const cardRow = await createCardRow(client, {
        ...templateLink({ id: template.id, version: 1 } as any),
        title: 'Stale event card', anchorDate: '2026-12-16', people: ['Harish'],
      });
      const google = holdGoogleProvider();
      setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
      setEventEmailSenderForTests(async () => ({ messageId: 'mock-email-1' }));
      // Owner freebusy discovery needs the fixture fetch; the file-level
      // dapier stub (no broker secret) is restored afterwards.
      installOwnerAvailabilityFixture();
      try {
        const proposed = await invoke('POST', `/api/events/${cardRow.id}/propose`, {
          date: '2026-12-16', time: '12:30', guestEmails: ['harishshenoy552@gmail.com'],
          guestNames: 'Harish', topic: 'Database CI/CD', title: 'Harish at DataTalks.Club Podcast',
        });
        assert.equal(proposed.statusCode, 201, proposed.body);
        assert.equal(parse(proposed).event.id, `hold_${cardRow.id}`);
        await putCalendarHold(client, seedHold({ id: 'hold_stale_event', cardId: cardRow.id, date: '2026-12-17' }) as any);
        const start = google.calls.length;
        for (const [path, body] of [
          ['/api/events/hold_stale_event/reschedule', { date: '2026-12-17', time: '17:00' }],
          ['/api/events/hold_stale_event/approve', {}],
        ] as const) {
          const res = await invoke('POST', path, body);
          assert.equal(res.statusCode, 409, res.body);
          assert.match(parse(res).error, /superseded/);
        }
        assert.equal(google.calls.length, start, 'superseded event ops must not reach Google');
        // Release through the event id is refused too: the Card is linked to
        // its own event. Cleanup stays on the legacy hold release route.
        const released = await invoke('POST', '/api/events/hold_stale_event/release', {});
        assert.equal(released.statusCode, 409, released.body);
        assert.equal(google.calls.length, start, 'refused release must not reach Google');
      } finally {
        setCalendarHoldGoogleDepsForTests({});
        setEventEmailSenderForTests(null);
        setDapierBrokerClientsForTests({
          readSecret: async () => {
            throw Object.assign(new Error('no aws in unit test'), { name: 'CredentialsProviderError' });
          },
        });
      }
    });
  });
});

import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { GetCommand, PutCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_ARTIFACTS, TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { invokeHistoricalHoldFixture as handler } from './helpers/historical-card-hold';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import { getCardConsistent, updateCardAdditive } from '../src/db/cards';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/routes/calendarHolds';
import { DEFAULT_HOLD_GOOGLE_CALENDARS, setDapierBrokerClientsForTests, PUBLIC_DTC_EVENTS_CALENDAR } from '../src/calendar/dapierBroker';
import { HOLD_ORGANIZER } from '../src/calendar/holdGoogleSync';
import type { Template } from '../src/types';
import { EMPTY_TEMPLATE, templateLink } from './helpers/cardTemplate';
import { holdGoogleProvider } from './helpers/hold-google';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { dueStages, runEventPreflight } from '../src/livestream/preflight';
import { sanitizeWebsiteLivestream } from '../src/livestream/client';

const offline = () => setDapierBrokerClientsForTests({ readSecret: async () => {
  throw Object.assign(new Error('offline'), { name: 'CredentialsProviderError' });
} });

async function invoke(method: string, path: string, body?: unknown) {
  const response = await handler({ httpMethod: method, path, body: body ? JSON.stringify(body) : null, headers: {} });
  return { status: response.statusCode, ...JSON.parse(response.body) };
}

describe('event preflight', () => {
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

  it('stages open at T-24h and T-1h and never after the start', () => {
    const start = '2026-11-20T17:00:00.000Z';
    assert.deepEqual(dueStages(start, new Date('2026-11-19T16:00:00Z')), []);
    assert.deepEqual(dueStages(start, new Date('2026-11-19T17:00:00Z')), ['24h']);
    assert.deepEqual(dueStages(start, new Date('2026-11-20T16:30:00Z')), ['24h', '1h']);
    assert.deepEqual(dueStages(start, new Date('2026-11-20T17:00:01Z')), []);
  });

  /** A site-event webinar Card with its time set: host invite, Zoom meeting, public entry. */
  async function timedWebinar(id: string, at: string, extra: Record<string, unknown> = {}) {
    const template = { ...EMPTY_TEMPLATE, id: `preflight-${id}-template`, type: 'webinar', name: 'Webinar' } as Template;
    await client.send(new PutCommand({ TableName: TABLE_TEMPLATES, Item: { PK: `TEMPLATE#${template.id}`, SK: `TEMPLATE#${template.id}`, ...template } }));
    await client.send(new PutCommand({ TableName: TABLE_CARDS, Item: {
      PK: `CARD#${id}`, SK: `CARD#${id}`, id, title: `Preflight ${id}`,
      ...templateLink(template), version: 1, status: 'active', stage: 'preparation', taskCount: 0, openTaskCount: 0,
      cardLinks: [{ name: 'Luma', url: `https://luma.com/preflight-${id}` }], ...extra,
    } }));
    const google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ credential: 'test-machine', fetchImpl: google.fetchImpl });
    const timed = await invoke('POST', `/api/cards/${id}/time`, { at, duration: 60, tz: 'Europe/Berlin' });
    assert.equal(timed.status, 200, JSON.stringify(timed));
    return { google, card: (await getCardConsistent(client, id))! };
  }
  const alarms: Array<{ reason: string; subject: string }> = [];
  const pager = (async (alarm: any) => { alarms.push(alarm); return { published: true }; }) as any;
  const row = async (id: string, stage: string) =>
    (await client.send(new GetCommand({ TableName: TABLE_ARTIFACTS, Key: { PK: `PREFLIGHT#${id}`, SK: `PREFLIGHT#${stage}` } }))).Item;

  it('passes a healthy event once per stage and does not alert', async () => {
    const { google, card } = await timedWebinar('pf-ok', '2026-11-20 18:00');
    const calendar = { credential: 'test-machine', fetchImpl: google.fetchImpl, connectionId: 'orin-selected' };
    alarms.length = 0;
    const first = await runEventPreflight(client, { now: new Date('2026-11-19T17:30:00Z'), calendar, pageOperator: pager });
    assert.equal(first.alerted, 0, JSON.stringify(first));
    assert.equal((await row(card.id, '24h'))?.status, 'ok');
    const calls = google.calls.length;
    await runEventPreflight(client, { now: new Date('2026-11-19T17:40:00Z'), calendar, pageOperator: pager });
    assert.equal(google.calls.length, calls, 'a finished stage is not checked again');
    assert.deepEqual(alarms, []);
  });

  it("puts the Card's Q&A links on the host copy at T-24h, without alerting", async () => {
    const { google, card } = await timedWebinar('pf-qna', '2026-11-20 18:00');
    const room = 'https://datatalks.club/events/1/preflight-pf-qna/qna/';
    // The room is opened after the invitation was written.
    await updateCardAdditive(client, card, current => ({ cardLinks: [...(current.cardLinks || []), { name: 'Q&A', url: room }] }));
    const hostEventId = card.eventTime!.googleEventIds[DEFAULT_HOLD_GOOGLE_CALENDARS[0]];
    const hostCopy = () => google.events.get(DEFAULT_HOLD_GOOGLE_CALENDARS[0])!.get(hostEventId)!;
    assert.ok(!String(hostCopy().description).includes(room));
    alarms.length = 0;
    const calendar = { credential: 'test-machine', fetchImpl: google.fetchImpl, connectionId: 'orin-selected' };
    const result = await runEventPreflight(client, { now: new Date('2026-11-19T17:30:00Z'), calendar, pageOperator: pager });
    assert.equal(result.alerted, 0, JSON.stringify(result));
    assert.equal((await row(card.id, '24h'))?.status, 'repaired');
    assert.deepEqual((await row(card.id, '24h'))?.repaired, ['host copy: Q&A links']);
    assert.ok(String(hostCopy().description).includes(`Q&A: ${room}`));
    assert.ok(String(hostCopy().description).includes(`Q&A presentation: ${room}present/`));
    // The organizer invitation and the public entry never carry them.
    for (const [calendarId, store] of google.events) {
      if (calendarId === DEFAULT_HOLD_GOOGLE_CALENDARS[0]) continue;
      for (const event of store.values()) assert.ok(!String(event.description).includes(room), calendarId);
    }
    const writes = () => google.calls.filter(call => call.method !== 'GET' && call.url.pathname.endsWith(`/events/${hostEventId}`)).length;
    const before = writes();
    await runEventPreflight(client, { now: new Date('2026-11-20T16:30:00Z'), calendar, pageOperator: pager });
    assert.equal((await row(card.id, '1h'))?.status, 'ok');
    assert.equal(writes(), before, 'an up-to-date copy is not written again');
    assert.deepEqual(alarms, []);
  });

  it('repairs an invite that lost its Zoom link without alerting', async () => {
    const { google, card } = await timedWebinar('pf-repair', '2026-11-20 18:00');
    const organizerId = card.eventTime!.googleEventIds[HOLD_ORGANIZER];
    const organizer = google.events.get(HOLD_ORGANIZER)!.get(organizerId)!;
    organizer.location = 'https://www.youtube.com/datatalksclub';
    organizer.description = 'Stream: https://www.youtube.com/datatalksclub';
    alarms.length = 0;
    const calendar = { credential: 'test-machine', fetchImpl: google.fetchImpl, connectionId: 'orin-selected' };
    const result = await runEventPreflight(client, { now: new Date('2026-11-19T17:30:00Z'), calendar, pageOperator: pager });
    assert.equal(result.repaired, 1, JSON.stringify(result));
    assert.equal((await row(card.id, '24h'))?.status, 'repaired');
    const fixed = google.events.get(HOLD_ORGANIZER)!.get(organizerId)!;
    assert.equal(fixed.location, card.eventTime!.zoomUrl);
    assert.ok(String(fixed.description).includes(`Zoom link: ${card.eventTime!.zoomUrl}`));
    assert.deepEqual(alarms, []);
  });

  it('alerts when the invite cannot be repaired, and for a Card with no Zoom meeting', async () => {
    const { google, card } = await timedWebinar('pf-alert', '2026-11-20 18:00');
    const calendar = { credential: 'test-machine', fetchImpl: google.fetchImpl, connectionId: 'orin-selected' };
    google.events.get(HOLD_ORGANIZER)!.delete(card.eventTime!.googleEventIds[HOLD_ORGANIZER]);
    alarms.length = 0;
    const result = await runEventPreflight(client, {
      now: new Date('2026-11-19T17:30:00Z'), calendar, pageOperator: pager,
      resync: async () => { throw new Error('Google unavailable'); },
    });
    assert.equal(result.alerted >= 1, true, JSON.stringify(result));
    assert.match(alarms[0].reason, /Preflight pf-alert/);
    assert.match(alarms[0].reason, /repair failed: Google unavailable/);
    assert.equal((await row(card.id, '24h'))?.status, 'alerted');
  });

  it('checks the stream thumbnail at T-1h: waits for the broadcast, repairs through the website, alerts when it stays wrong', async () => {
    const { google, card } = await timedWebinar('pf-thumb', '2026-11-20 18:00', {
      livestream: { mode: 'auto', privacy: 'public' }, publicSite: { siteEventId: '0820eef0-b36d-5ae3-b183-e56e30d540f9' },
    });
    const calendar = { credential: 'test-machine', fetchImpl: google.fetchImpl, connectionId: 'orin-selected' };
    const view = (state: string, set: boolean, error?: string) => sanitizeWebsiteLivestream({
      mode: 'auto', state, thumbnail: { set, error: error ?? null },
    });
    let current = view('waiting', false);
    const retries: string[] = [];
    const website = { get: async () => current, retry: async (id: string) => { retries.push(id); return current; } };
    alarms.length = 0;
    // T-50: not prepared yet, so the stage waits instead of failing.
    await runEventPreflight(client, { now: new Date('2026-11-20T16:10:00Z'), calendar, pageOperator: pager, website });
    assert.equal(await row(card.id, '1h'), undefined);
    assert.deepEqual(alarms, []);
    // Prepared but the poster is not on the broadcast: a re-upload is requested, then the stage reports it.
    current = view('prepared', false, 'provider_error: YouTube thumbnails.set returned HTTP 403.');
    await runEventPreflight(client, { now: new Date('2026-11-20T16:20:00Z'), calendar, pageOperator: pager, website });
    assert.equal(retries.length, 0, 'still early: the website gets time to upload');
    await runEventPreflight(client, { now: new Date('2026-11-20T16:50:00Z'), calendar, pageOperator: pager, website });
    assert.equal(retries.length, 1);
    assert.equal((await row(card.id, '1h'))?.status, 'alerted');
    assert.match(alarms.at(-1)!.reason, /thumbnail/);
  });

  it('passes the stream thumbnail check once the poster is set', async () => {
    const { google, card } = await timedWebinar('pf-thumb-ok', '2026-11-20 18:00', {
      livestream: { mode: 'auto', privacy: 'public' }, publicSite: { siteEventId: '0820eef0-b36d-5ae3-b183-e56e30d540f9' },
    });
    const calendar = { credential: 'test-machine', fetchImpl: google.fetchImpl, connectionId: 'orin-selected' };
    const website = {
      get: async () => sanitizeWebsiteLivestream({ mode: 'auto', state: 'prepared', thumbnail: { set: true, error: null } }),
      retry: async () => { throw new Error('not needed'); },
    };
    alarms.length = 0;
    await runEventPreflight(client, { now: new Date('2026-11-20T16:30:00Z'), calendar, pageOperator: pager, website });
    assert.equal((await row(card.id, '1h'))?.status, 'ok');
    assert.deepEqual(alarms, []);
    assert.ok(PUBLIC_DTC_EVENTS_CALENDAR);
  });
});

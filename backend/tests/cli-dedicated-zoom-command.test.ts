import { installOwnerAvailabilityFixture } from './helpers/owner-availability';
installOwnerAvailabilityFixture();
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DeleteCommand, UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { createTemplate } from '../src/db/templates';
import { createCard, getCardConsistent, updateCard } from '../src/db/cards';
import { saveCalendarOverlaySettings } from '../src/db/calendar';
import { setCalendarHoldGoogleDepsForTests } from '../src/db/calendarHolds';
import { TABLE_CALENDAR } from '../src/db/tableNames';
import { configureTaskChecklistStore } from '../src/taskChecklist';
import { createTaskChecklistFixture } from './helpers/task-checklist-fixture';
import { HOLD_ORGANIZER, type HoldGoogleDeps } from '../src/calendar/holdGoogleSync';
import { HOLD_ZOOM_LOCATION } from '../src/calendar/holds';
import { approveEvent, proposeEvent, setEventEmailSenderForTests } from '../src/events/service';
import { holdGoogleProvider } from './helpers/hold-google';
import { policy } from './helpers/eventPolicy';
import { templateLink } from './helpers/cardTemplate';
import { handler } from '../src/handler';

// Synthetic only: dev address, local DynamoDB, fake Google, counting email sender.
const GUEST = 'dev+dedicated-event-zoom@dtcdev.click';
const DEDICATED = /^https:\/\/zoom\.us\/j\/\d+$/;

let client: DynamoDBDocumentClient;
let google: ReturnType<typeof holdGoogleProvider>;
let templateId: string;
let checklist: ReturnType<typeof createTaskChecklistFixture>;
let originalFetch: typeof fetch;
const portalBodies: Array<{ method: string; path: string; body: any }> = [];

const deps = (): HoldGoogleDeps => ({ credential: 'test-machine', connectionId: 'orin-calendar', fetchImpl: google.fetchImpl });

function installPortalFetch() {
  originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init: any = {}) => {
    const url = new URL(String(input));
    const base = new URL(process.env.DATAOPS_URL || 'https://portal.test');
    if (url.origin !== base.origin) return originalFetch(input, init);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    portalBodies.push({ method, path: url.pathname, body });
    const res = await handler({
      httpMethod: method,
      path: url.pathname,
      body: body === undefined ? null : JSON.stringify(body),
      queryStringParameters: Object.fromEntries(url.searchParams),
      headers: {},
    } as any, {} as any);
    return new Response(res.body, { status: res.statusCode, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
}

/** Exact operator argv shape: dataops cards time <cardId> --at "<slot>" --dedicated-zoom --json */
async function runOperatorCommand(cardId: string, slot: string) {
  const { run } = await import('../../cli/src/cli.mjs');
  const out: string[] = [];
  const errors: string[] = [];
  const io = { log: (line: string) => out.push(String(line)), error: (line: string) => errors.push(String(line)) };
  const code = await run(['cards', 'time', cardId, '--at', slot, '--dedicated-zoom', '--json'], io as any);
  return { code, out, errors, json: JSON.parse(out.join('\n')) };
}

/**
 * An approved Event-record hold downgraded to the legacy prod shape: the
 * shared room on the Event and the organizer invite, no zoomUrl on the Card,
 * no recorded meeting — as DataOps guest hold 469 reads live.
 */
async function legacyApprovedHold(date: string, clock: string) {
  const card = await createCard(client, {
    ...templateLink({ id: templateId, version: 1 } as any),
    title: 'Dedicated event Zoom CLI', anchorDate: date, people: ['Synthetic Guest'], guestEmails: [GUEST],
  });
  await proposeEvent(client, card.id, { date, time: clock, guestEmails: [GUEST], deps: deps(), actor: 'test-operator' });
  const approved = await approveEvent(client, card.id, { deps: deps(), actor: 'test-operator' });
  const { getEventRecord } = await import('../src/events/store');
  const record = (await getEventRecord(client, approved.event.id))!;
  assert.match(record.renderValues.zoomUrl, DEDICATED);
  const before = {
    generation: record.generation, version: record.version,
    googleEventIds: { ...record.googleEventIds }, startIso: record.startIso, endIso: record.endIso,
  };
  const live = google.events.get(HOLD_ORGANIZER)!.get(record.googleEventIds[HOLD_ORGANIZER])!;
  live.location = HOLD_ZOOM_LOCATION;
  live.description = String(live.description).split(record.renderValues.zoomUrl).join(HOLD_ZOOM_LOCATION);
  await client.send(new UpdateCommand({
    TableName: TABLE_CALENDAR, Key: { PK: `CALHOLD#${record.id}`, SK: `CALHOLD#${record.id}` },
    UpdateExpression: 'SET renderValues.zoomUrl = :z', ExpressionAttributeValues: { ':z': HOLD_ZOOM_LOCATION },
  }));
  const fresh = (await getCardConsistent(client, card.id))!;
  const { zoomUrl: _dropped, ...timeWithoutZoom } = fresh.eventTime!;
  await updateCard(client, card.id, { expectedVersion: fresh.version, patch: { eventTime: timeWithoutZoom } });
  await client.send(new DeleteCommand({
    TableName: TABLE_CALENDAR, Key: { PK: `ZOOMMTG#${record.id}`, SK: `ZOOMMTG#${record.id}` },
  }));
  return { cardId: card.id, before };
}

describe('exact operator CLI command migrates the internal approved legacy hold (Hub intake 60b62eaa)', () => {
  before(async () => {
    process.env.DATAOPS_URL = 'https://portal.test';
    process.env.DATAOPS_TOKEN = 'dops_test';
    checklist = createTaskChecklistFixture();
    configureTaskChecklistStore(checklist.store);
    client = await getClient(await startLocal());
    await createTables(client);
    await saveCalendarOverlaySettings(client, { connectionId: 'orin-calendar' }, 'test-operator');
    templateId = (await createTemplate(client, { name: 'Podcast', type: 'podcast', eventPolicy: policy('podcast'), taskDefinitions: [] })).id;
    setEventEmailSenderForTests(async () => ({ messageId: 'synthetic' }));
    installPortalFetch();
  });
  beforeEach(() => {
    portalBodies.length = 0;
    google = holdGoogleProvider();
    setCalendarHoldGoogleDepsForTests({ ...deps() });
  });
  after(async () => {
    globalThis.fetch = originalFetch;
    setEventEmailSenderForTests(null);
    setCalendarHoldGoogleDepsForTests({});
    configureTaskChecklistStore(null);
    checklist.cleanup();
    await stopLocal();
  });

  it("dataops cards time <cardId> --at '2026-12-15 18:00' --dedicated-zoom migrates in place", async () => {
    const { cardId, before } = await legacyApprovedHold('2026-12-15', '18:00');
    const posts = google.zoomCalls.filter((c) => c.method === 'POST').length;

    const { code, json } = await runOperatorCommand(cardId, '2026-12-15 18:00');
    assert.equal(code, 0);

    // The CLI serialized the exact flag into the route body.
    const timeCall = portalBodies.find((c) => c.path === `/api/cards/${cardId}/time`);
    assert.ok(timeCall, 'CLI called POST /api/cards/:id/time');
    assert.deepEqual(timeCall!.body, { at: '2026-12-15 18:00', dedicatedZoom: true });

    // The route migrated the approved hold in place.
    const link: string = json.event.renderValues.zoomUrl;
    assert.match(link, DEDICATED);
    assert.notEqual(link, HOLD_ZOOM_LOCATION);
    assert.equal(json.event.status, 'approved');
    assert.equal(json.event.generation, before.generation);
    assert.equal(json.event.startIso, before.startIso);
    assert.equal(json.event.endIso, before.endIso);
    assert.deepEqual(json.event.googleEventIds, before.googleEventIds);
    assert.equal(json.card.eventTime.zoomUrl, link);
    const live = google.events.get(HOLD_ORGANIZER)!.get(before.googleEventIds[HOLD_ORGANIZER])!;
    assert.equal(live.location, link);
    assert.equal(google.zoomCalls.filter((c) => c.method === 'POST').length, posts + 1, 'exactly one dedicated meeting created');
  });
});

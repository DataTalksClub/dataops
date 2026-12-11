import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { addDays, berlinToday, externalScheduleInput, isIsoInstant, type PromoUnit } from '../src/promotion/model';
import { getUnit, putUnit } from '../src/promotion/store';
import { handlePromotionRoutes } from '../src/routes/promotion';

const today = berlinToday();

describe('isIsoInstant', () => {
  it('accepts ISO-8601 datetimes with Z or an explicit offset', () => {
    for (const value of [
      '2026-12-11T17:00:00Z',
      '2026-12-11T17:00Z',
      '2026-12-11T17:00:00.000Z',
      '2026-12-11T18:00:00+01:00',
      '2026-12-11T12:00:00-05:00',
      '2028-02-29T00:00:00Z',
    ]) assert.equal(isIsoInstant(value), true, value);
  });

  it('rejects locale strings, date-only, offsetless and impossible dates', () => {
    for (const value of [
      '12/11/2026 17:00:00',
      '11.12.2026 17:00',
      'Fri Dec 11 2026 17:00:00 GMT+0000',
      '2026-12-11',
      '2026-12-11T17:00:00',
      '2026-12-11 17:00:00Z',
      '2026-02-30T10:00:00Z',
      '2026-13-01T10:00:00Z',
      '2026-12-11T24:00:00Z',
      '2026-12-11T17:00:00+0100',
      'not-a-date',
    ]) assert.equal(isIsoInstant(value), false, value);
  });
});

describe('externalScheduleInput as a patch', () => {
  const saved = {
    provider: 'maven',
    externalId: 'mb-42',
    url: 'https://maven.com/broadcasts/mb-42',
    scheduledAt: '2026-12-11T17:00:00Z',
    verifiedAt: '2026-12-10T09:00:00Z',
    verifiedBy: 'alexey',
    note: 'Scheduled in Maven',
  };

  it('keeps the saved item when only the note changes', () => {
    assert.deepEqual(externalScheduleInput({ note: 'Verified again' }, saved), { ...saved, note: 'Verified again' });
  });

  it('still requires a provider when nothing is saved', () => {
    assert.throws(() => externalScheduleInput({ note: 'x' }), /provider is required/);
  });

  it('replaces the evidence when a different item is named', () => {
    assert.deepEqual(externalScheduleInput({ provider: 'relay', note: 'Moved' }, saved), { provider: 'relay', note: 'Moved' });
    assert.deepEqual(externalScheduleInput({ provider: 'maven', externalId: 'mb-43' }, saved), { provider: 'maven', externalId: 'mb-43' });
  });

  it('keeps historical non-ISO evidence readable and re-sendable unchanged, but refuses it as a new value', () => {
    const legacy = { ...saved, scheduledAt: '12/11/2026 17:00:00' };
    assert.equal(externalScheduleInput({ note: 'n' }, legacy)!.scheduledAt, '12/11/2026 17:00:00');
    assert.equal(externalScheduleInput({ provider: 'maven', scheduledAt: '12/11/2026 17:00:00' }, legacy)!.scheduledAt, '12/11/2026 17:00:00');
    assert.throws(() => externalScheduleInput({ scheduledAt: '12/12/2026 17:00:00' }, legacy), /ISO-8601/);
  });

  it('clears a field sent as an empty string', () => {
    assert.equal(externalScheduleInput({ url: '' }, saved)!.url, undefined);
    assert.equal(externalScheduleInput({ url: '' }, saved)!.externalId, 'mb-42');
  });
});

describe('Promotion: external schedule evidence over HTTP', () => {
  let client: DynamoDBDocumentClient;
  let savedEndpoint: string | undefined;

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    savedEndpoint = process.env.DYNAMODB_ENDPOINT;
    const port = await startLocal();
    process.env.DYNAMODB_ENDPOINT = `http://127.0.0.1:${port}`;
    client = await getClient(port);
    await createTables(client);
    await client.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: 'TEMPLATE#tpl-ext', SK: 'TEMPLATE#tpl-ext', id: 'tpl-ext', type: 'webinar', name: 'Webinar', version: 1, taskDefinitions: [] },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: 'CARD#evtx', SK: 'CARD#evtx', id: 'evtx', version: 1, title: 'Demo Day', status: 'active', stage: 'preparation',
        anchorDate: addDays(today, 25), taskCount: 0, openTaskCount: 0, templateId: 'tpl-ext', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
  });

  after(async () => {
    if (savedEndpoint === undefined) delete process.env.DYNAMODB_ENDPOINT;
    else process.env.DYNAMODB_ENDPOINT = savedEndpoint;
    await stopLocal();
  });

  async function call(method: string, suffix: string, body?: unknown) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {},
      queryStringParameters: null,
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const evidence = {
    provider: 'maven',
    externalId: 'mb-replay',
    url: 'https://maven.com/broadcasts/mb-replay',
    scheduledAt: '2026-12-11T17:00:00Z',
    verifiedAt: '2026-12-10T09:00:00Z',
    verifiedBy: 'alexey',
    note: 'Scheduled in Maven',
  };

  async function createExternal(title: string) {
    const created = await call('POST', '/units', {
      occasionKey: 'card:evtx', channel: 'maven-broadcast', title, body: 'Replay is up.',
      target: 'Demo Day cohort', plannedDate: addDays(today, 10), scheduleMode: 'external',
      externalSchedule: evidence,
    });
    assert.equal(created.status, 201);
    assert.deepEqual(created.body.unit.externalSchedule, evidence);
    return created.body.unit;
  }

  it('creates with offset timestamps retaining the instant, and refuses locale strings on create', async () => {
    const created = await call('POST', '/units', {
      occasionKey: 'card:evtx', channel: 'maven-broadcast', title: 'Offset', plannedDate: addDays(today, 10),
      scheduleMode: 'external', externalSchedule: { provider: 'maven', scheduledAt: '2026-12-11T18:00:00+01:00' },
    });
    assert.equal(created.status, 201);
    assert.equal(Date.parse(created.body.unit.externalSchedule.scheduledAt), Date.parse('2026-12-11T17:00:00Z'));

    for (const scheduledAt of ['12/11/2026 17:00:00', '2026-12-11', '2026-02-30T10:00:00Z', '2026-12-11T17:00:00']) {
      const refused = await call('POST', '/units', {
        occasionKey: 'card:evtx', channel: 'maven-broadcast', title: 'Bad', plannedDate: addDays(today, 10),
        scheduleMode: 'external', externalSchedule: { provider: 'maven', scheduledAt },
      });
      assert.equal(refused.status, 400, scheduledAt);
      assert.equal(refused.body.code, 'invalid_external_schedule');
    }
  });

  it('updates the note alone and keeps provider, ID, URL and timestamps', async () => {
    const unit = await createExternal('Note only');
    const updated = await call('PATCH', `/units/${unit.id}`, { version: unit.version, externalSchedule: { note: 'Re-verified in Maven' } });
    assert.equal(updated.status, 200);
    assert.deepEqual(updated.body.unit.externalSchedule, { ...evidence, note: 'Re-verified in Maven' });
    assert.equal(updated.body.unit.scheduleMode, 'external');

    const synced = await call('POST', `/units/${unit.id}/sync`, { version: updated.body.unit.version, externalSchedule: { note: 'Sync note' } });
    assert.equal(synced.status, 200);
    assert.deepEqual(synced.body.unit.externalSchedule, { ...evidence, note: 'Sync note' });
  });

  it('refuses an ambiguous replacement timestamp without changing the saved record', async () => {
    const unit = await createExternal('Locale replay');
    const before = await getUnit(client, unit.id);
    for (const path of [`/units/${unit.id}`, `/units/${unit.id}/sync`]) {
      const refused = await call(path.endsWith('/sync') ? 'POST' : 'PATCH', path, {
        version: unit.version,
        externalSchedule: { ...evidence, scheduledAt: '12/11/2026 17:00:00', note: 'PowerShell DateTime' },
      });
      assert.equal(refused.status, 400);
      assert.equal(refused.body.code, 'invalid_external_schedule');
    }
    const afterRefusal = await getUnit(client, unit.id);
    assert.deepEqual(afterRefusal, before);
  });

  it('replaces timestamps given as Z or offset and keeps optimistic concurrency', async () => {
    const unit = await createExternal('Replace');
    const replaced = await call('PATCH', `/units/${unit.id}`, {
      version: unit.version,
      externalSchedule: { scheduledAt: '2026-12-12T10:00:00-05:00', publishedAt: '2026-12-12T15:01:00Z' },
    });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.unit.externalSchedule.scheduledAt, '2026-12-12T10:00:00-05:00');
    assert.equal(Date.parse(replaced.body.unit.externalSchedule.scheduledAt), Date.parse('2026-12-12T15:00:00Z'));
    assert.equal(replaced.body.unit.externalSchedule.publishedAt, '2026-12-12T15:01:00Z');
    assert.equal(replaced.body.unit.externalSchedule.externalId, 'mb-replay');

    const stale = await call('PATCH', `/units/${unit.id}`, { version: unit.version, externalSchedule: { note: 'stale' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'version_conflict');
    const saved = await getUnit(client, unit.id);
    assert.equal(saved!.externalSchedule!.note, 'Scheduled in Maven');

    const other = await call('PATCH', `/units/${unit.id}`, {
      version: replaced.body.unit.version,
      externalSchedule: { provider: 'relay', externalId: 'r-1', scheduledAt: '2026-12-13T09:00:00Z' },
    });
    assert.equal(other.status, 200);
    assert.deepEqual(other.body.unit.externalSchedule, { provider: 'relay', externalId: 'r-1', scheduledAt: '2026-12-13T09:00:00Z' });

    const cleared = await call('PATCH', `/units/${unit.id}`, { version: other.body.unit.version, externalSchedule: null });
    assert.equal(cleared.status, 200);
    assert.equal(cleared.body.unit.externalSchedule, undefined);
  });

  it('reads and note-updates a historical row whose evidence is not ISO, without rewriting it', async () => {
    const unit = await createExternal('Legacy');
    const stored = await getUnit(client, unit.id) as PromoUnit;
    const legacy: PromoUnit = { ...stored, version: stored.version + 1, externalSchedule: { ...stored.externalSchedule!, scheduledAt: '12/11/2026 17:00:00' } };
    await putUnit(client, legacy);

    const listed = await call('GET', `/units/${unit.id}`);
    assert.equal(listed.status, 200);
    assert.equal(listed.body.unit.externalSchedule.scheduledAt, '12/11/2026 17:00:00');

    const noted = await call('PATCH', `/units/${unit.id}`, { version: legacy.version, externalSchedule: { note: 'Legacy note' } });
    assert.equal(noted.status, 200);
    assert.equal(noted.body.unit.externalSchedule.scheduledAt, '12/11/2026 17:00:00');
    assert.equal(noted.body.unit.externalSchedule.note, 'Legacy note');

    const fixed = await call('PATCH', `/units/${unit.id}`, { version: noted.body.unit.version, externalSchedule: { scheduledAt: '2026-12-11T17:00:00Z' } });
    assert.equal(fixed.status, 200);
    assert.equal(fixed.body.unit.externalSchedule.scheduledAt, '2026-12-11T17:00:00Z');
  });
});

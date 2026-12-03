import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_TEMPLATES } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import {
  addDays, berlinToday, coverageGaps, playbookCoverage, playbookIdFor, type PromoPlaybook, type PromoUnit,
} from '../src/promotion/model';

const today = berlinToday();

const steps = [
  { key: 'announcement-alexey-social', offsetDays: -10, channel: 'alexey-social', title: 'Main announcement' },
  { key: 'education-dtc-social', offsetDays: -6, channel: 'dtc-social', title: 'Education post' },
  { key: 'reminder-telegram', offsetDays: -2, channel: 'telegram', title: 'Event reminder' },
  { key: 'recap-alexey-social', offsetDays: 2, channel: 'alexey-social', title: 'Event recap' },
];

describe('Promotion playbook coverage and campaigns', () => {
  let client: DynamoDBDocumentClient;

  async function putCard(id: string, anchorDate: string) {
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: `CARD#${id}`, SK: `CARD#${id}`, id, version: 1, title: `Webinar ${id}`, status: 'active', stage: 'preparation',
        anchorDate, taskCount: 0, openTaskCount: 0, templateId: 'tpl-webinar', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
  }

  async function call(method: string, suffix: string, body?: unknown, query?: Record<string, string>) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      queryStringParameters: query,
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
    await client.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: 'TEMPLATE#tpl-webinar', SK: 'TEMPLATE#tpl-webinar', id: 'tpl-webinar', type: 'webinar', name: 'Webinar', version: 1, taskDefinitions: [] },
    }));
    await putCard('soon', addDays(today, 5));
    await putCard('later', addDays(today, 20));
    await putCard('past', addDays(today, -30));
    assert.equal((await call('PUT', '/playbooks/course-event', { name: 'Course-related event', steps })).status, 201);
    assert.equal((await call('PUT', '/playbooks/general-event', { name: 'General event', steps: steps.slice(0, 1) })).status, 201);
    const post = (fields: Record<string, unknown>) => call('POST', '/units', { title: 'Post', body: 'Copy', ...fields });
    assert.equal((await post({ occasionKey: 'card:soon', channel: 'alexey-x', plannedDate: addDays(today, -4) })).status, 201);
    await post({ occasionKey: 'card:soon', channel: 'telegram', plannedDate: addDays(today, 3) })
      .then(({ body }) => call('POST', `/units/${body.unit.id}/reject`, { version: body.unit.version }));
    await post({ occasionKey: 'card:soon', channel: 'dtc-linkedin', plannedDate: addDays(today, 30), blockedBy: 'Orin: link' });
    await post({ occasionKey: 'card:past', channel: 'alexey-linkedin', plannedDate: addDays(today, -40) });
    await call('PUT', '/occasions/standalone%3Alaunch-general', { title: 'Launch', date: addDays(today, 60), kind: 'launch' });
    await call('PUT', '/occasions/standalone%3Alaunch-course', { title: 'Launch as course', date: addDays(today, 61), kind: 'launch', playbookId: 'course-event' });
  });

  after(async () => {
    await stopLocal();
  });

  it('picks the playbook by kind unless the occasion names one', () => {
    assert.equal(playbookIdFor('webinar'), 'course-event');
    assert.equal(playbookIdFor('maven-ll'), 'course-event');
    assert.equal(playbookIdFor('newsletter-standalone'), null);
    assert.equal(playbookIdFor('podcast-recording'), 'general-event');
    assert.equal(playbookIdFor('newsletter', 'course-event'), 'course-event');
  });

  it('matches each unit to one step on its channel family within three days', () => {
    const playbook = { id: 'p', name: 'P', steps: [
      { key: 'announcement-alexey-social', offsetDays: -3, channel: 'alexey-social', title: 'A' },
      { key: 'reminder-alexey-social', offsetDays: -1, channel: 'alexey-social', title: 'R' },
      { key: 'newsletter-dtc-newsletter', offsetDays: -1, channel: 'dtc-newsletter', title: 'DTC newsletter line' },
    ] } as PromoPlaybook;
    const unit = (id: string, channel: string, plannedDate: string, status = 'draft') => ({ id, channel, plannedDate, status }) as PromoUnit;
    const date = addDays(today, 10);
    const coverage = playbookCoverage(playbook, date, [unit('x', 'alexey-linkedin', addDays(date, -2))], today);
    assert.deepEqual(coverage.steps.map((step) => [step.key, step.unitId, step.state]), [
      ['announcement-alexey-social', 'x', 'planned'],
      ['reminder-alexey-social', null, 'open'],
      ['newsletter-dtc-newsletter', null, 'open'],
    ], 'one unit covers one step');
    assert.equal(coverage.steps[2].stage, 'DTC newsletter line', 'a step without a known stage uses its title');
    assert.deepEqual(coverage.next, { key: 'reminder-alexey-social', stage: 'Reminder', channel: 'alexey-social', date: addDays(date, -1) });
    assert.equal(coverage.dueInDays, 9);
  });

  it('adds the playbook and its coverage to every occasion in the plan', async () => {
    const { body } = await call('GET', '/plan');
    const soon = body.occasions.find((item: { key: string }) => item.key === 'card:soon');
    assert.deepEqual(soon.playbook, { id: 'course-event', name: 'Course-related event' });
    assert.deepEqual(soon.coverage.steps.map((step: { key: string; state: string }) => `${step.key}:${step.state}`), [
      'announcement-alexey-social:planned', 'education-dtc-social:missed', 'reminder-telegram:open', 'recap-alexey-social:open',
    ], 'a rejected unit plans nothing');
    assert.equal(soon.coverage.expected, 4);
    assert.equal(soon.coverage.planned, 1);
    assert.equal(soon.coverage.missed, 1);
    assert.equal(soon.coverage.next.key, 'reminder-telegram');
    assert.equal(soon.coverage.dueInDays, 3);
    const general = body.occasions.find((item: { key: string }) => item.key === 'standalone:launch-general');
    assert.equal(general.playbook.id, 'general-event');
    const named = body.occasions.find((item: { key: string }) => item.key === 'standalone:launch-course');
    assert.equal(named.playbook.id, 'course-event');
  });

  it('lists current campaigns by the next due playbook post, and pages the archive newest first', async () => {
    const current = (await call('GET', '/campaigns')).body;
    assert.deepEqual(current.campaigns.map((item: { key: string }) => item.key), [
      'card:soon', 'card:later', 'standalone:launch-general', 'standalone:launch-course',
    ]);
    assert.deepEqual(current.counts, { current: 4, archive: 1 });
    assert.equal(current.total, 4);
    assert.deepEqual(current.campaigns[0].summary, { posts: 2, toReview: 1, blocked: 1 });
    assert.ok(Array.isArray(current.campaigns[0].units));

    const paged = (await call('GET', '/campaigns', undefined, { scope: 'current', page: '2', pageSize: '1' })).body;
    assert.deepEqual(paged.campaigns.map((item: { key: string }) => item.key), ['card:later']);
    assert.equal(paged.page, 2);
    assert.equal(paged.pageSize, 1);

    const archive = (await call('GET', '/campaigns', undefined, { scope: 'archive' })).body;
    assert.deepEqual(archive.campaigns.map((item: { key: string }) => item.key), ['card:past']);
    assert.equal(archive.campaigns[0].coverage.planned, 1);
    assert.equal(archive.campaigns[0].coverage.missed, 3);
    assert.equal(archive.campaigns[0].coverage.next, null);
    assert.equal((await call('GET', '/campaigns', undefined, { scope: 'old' })).status, 400);
    assert.equal((await call('GET', '/campaigns', undefined, { page: '0' })).status, 400);
  });

  it('reads one campaign by key, whatever its date', async () => {
    const past = await call('GET', '/campaigns/card%3Apast');
    assert.equal(past.status, 200);
    assert.equal(past.body.campaign.key, 'card:past');
    assert.equal(past.body.campaign.units.length, 1);
    assert.equal((await call('GET', '/campaigns/card%3Anope')).status, 404);
  });

  it('keeps a target per unit and gaps Slack, email, newsletter and Telegram posts without one', async () => {
    const created = await call('POST', '/units', {
      occasionKey: 'card:later', channel: 'dtc-slack', title: 'Slack post', body: 'Hi', plannedDate: addDays(today, 12), target: '  #course-mediagen ',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.unit.target, '#course-mediagen');
    assert.equal((await call('POST', '/units', {
      occasionKey: 'card:later', channel: 'email', title: 'Mail', plannedDate: addDays(today, 12), target: 'x'.repeat(201),
    })).status, 400);
    const mail = (await call('POST', '/units', { occasionKey: 'card:later', channel: 'email', title: 'Mail', plannedDate: addDays(today, 12) })).body.unit;
    let later = (await call('GET', '/plan')).body.occasions.find((item: { key: string }) => item.key === 'card:later');
    const gap = later.gaps.find((item: { code: string }) => item.code === 'target-missing');
    assert.equal(gap.severity, 'warning');
    assert.deepEqual(gap.unitIds, [mail.id]);
    const patched = await call('PATCH', `/units/${mail.id}`, { version: mail.version, target: 'MediaGen cohort 1 students' });
    assert.equal(patched.body.unit.target, 'MediaGen cohort 1 students');
    later = (await call('GET', '/plan')).body.occasions.find((item: { key: string }) => item.key === 'card:later');
    assert.ok(!later.gaps.some((item: { code: string }) => item.code === 'target-missing'));
    const cleared = await call('PATCH', `/units/${mail.id}`, { version: patched.body.unit.version, target: '' });
    assert.equal(cleared.body.unit.target, undefined);
  });

  it('asks for a target only on channels that need one, and only for posts still to go out', () => {
    const unit = (id: string, channel: string, fields: Record<string, unknown> = {}) =>
      ({ id, channel, plannedDate: addDays(today, 5), status: 'draft', blockedBy: 'x', ...fields }) as unknown as PromoUnit;
    const gaps = coverageGaps({ date: addDays(today, 20), promotion: 'required', leadDays: 0 }, [
      unit('tg', 'telegram'), unit('news', 'dtc-newsletter'), unit('x', 'alexey-x'), unit('set', 'dtc-slack', { target: '#general' }),
      unit('gone', 'email', { status: 'rejected' }), unit('sent', 'email', { status: 'published' }),
      unit('old', 'email', { plannedDate: addDays(today, -1) }),
    ], today);
    assert.deepEqual(gaps.find((gap) => gap.code === 'target-missing')?.unitIds, ['tg', 'news']);
  });

  it('keeps an optional format per unit from the fixed list, settable on create and PATCH', async () => {
    const created = await call('POST', '/units', {
      occasionKey: 'card:later', channel: 'alexey-linkedin', title: 'Long read', body: 'Hi', plannedDate: addDays(today, 12), format: 'article',
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.unit.format, 'article');
    const bad = await call('POST', '/units', {
      occasionKey: 'card:later', channel: 'alexey-linkedin', title: 'X', plannedDate: addDays(today, 12), format: 'carousel',
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'invalid_format');
    const plain = (await call('POST', '/units', { occasionKey: 'card:later', channel: 'alexey-x', title: 'Thread', plannedDate: addDays(today, 12) })).body.unit;
    assert.equal(plain.format, undefined, 'no format unless given; no default');
    const patched = await call('PATCH', `/units/${plain.id}`, { version: plain.version, format: 'thread' });
    assert.equal(patched.body.unit.format, 'thread');
    assert.equal(patched.body.unit.status, 'draft');
    assert.equal(patched.body.unit.versions.length, 1, 'a format change is not a copy change');
    assert.equal((await call('GET', `/units/${plain.id}`)).body.unit.format, 'thread');
    assert.equal((await call('PATCH', `/units/${plain.id}`, { version: patched.body.unit.version, format: 'reel' })).status, 400);
    const cleared = await call('PATCH', `/units/${plain.id}`, { version: patched.body.unit.version, format: null });
    assert.equal(cleared.body.unit.format, undefined);
  });
});

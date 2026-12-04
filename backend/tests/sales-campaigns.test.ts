import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handleSalesCampaignRoutes } from '../src/salesCampaigns/routes';
import {
  buildTimeline,
  relevantDate,
  subtractCalendarMonths,
} from '../src/salesCampaigns/model';
import { loadPromotion } from '../src/promotion/store';

describe('Sales campaigns', () => {
  let client: DynamoDBDocumentClient;

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
  });

  after(async () => {
    await stopLocal();
  });

  async function call(method: string, suffix: string, body?: unknown, query?: Record<string, string>) {
    const res = await handleSalesCampaignRoutes(`/api/sales-campaigns${suffix}`, method, {
      httpMethod: method,
      path: `/api/sales-campaigns${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      queryStringParameters: query,
      headers: {},
    } as any, client);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  it('subtracts calendar months with month-end clamping (incl leap and year change)', () => {
    assert.equal(subtractCalendarMonths('2026-08-31', 5), '2026-03-31');
    assert.equal(subtractCalendarMonths('2026-03-31', 1), '2026-02-28');
    assert.equal(subtractCalendarMonths('2024-03-31', 1), '2024-02-29');
    assert.equal(subtractCalendarMonths('2026-01-31', 5), '2025-08-31');
    assert.equal(subtractCalendarMonths('2026-03-31', 5), '2025-10-31');
    assert.equal(subtractCalendarMonths('2026-05-31', 5), '2025-12-31');
  });

  it('creates a dated campaign with the default 5-month lead and a dated timeline', async () => {
    const { status, body } = await call('POST', '', {
      kind: 'dated', title: 'LLM Zoomcamp sponsor push', milestoneDate: '2026-10-31', tags: ['course', 'sponsors'],
    });
    assert.equal(status, 201);
    assert.equal(body.campaign.kind, 'dated');
    assert.equal(body.campaign.leadTimeMonths, 5);
    assert.equal(body.campaign.outreachStartDate, '2026-05-31');
    assert.equal(body.campaign.nextActionDate, '2026-05-31');
    assert.ok(body.timeline.some((e: any) => e.key === 'outreach_start' && e.date === '2026-05-31'));
    assert.ok(body.timeline.some((e: any) => e.key === 'milestone' && e.date === '2026-10-31'));
    assert.equal(body.outboxUrl, `/api/email-queue?campaignId=${encodeURIComponent(body.campaign.id)}`);
    assert.deepEqual(body.outbox, []);
  });

  it('moves the schedule when the milestone or lead time changes', async () => {
    const created = (await call('POST', '', { kind: 'dated', title: 'Move me', milestoneDate: '2026-10-31' })).body;
    const id = created.campaign.id;
    const moved = await call('PATCH', `/${id}`, { version: created.campaign.version, milestoneDate: '2026-11-30' });
    assert.equal(moved.status, 200);
    assert.equal(moved.body.campaign.milestoneDate, '2026-11-30');
    assert.equal(moved.body.campaign.outreachStartDate, '2026-06-30');
    assert.equal(moved.body.campaign.nextActionDate, '2026-06-30');
    const lead = await call('PATCH', `/${id}`, { version: moved.body.campaign.version, leadTimeMonths: 3 });
    assert.equal(lead.body.campaign.outreachStartDate, '2026-08-30');
    assert.equal(lead.body.campaign.nextActionDate, '2026-08-30');
  });

  it('advances evergreen cadence idempotently and reschedules without drift', async () => {
    const created = (await call('POST', '', {
      kind: 'evergreen', title: 'Newsletter cadence', cadenceDays: 14, nextActionDate: '2026-12-18',
    })).body;
    const id = created.campaign.id;
    const first = await call('POST', `/${id}/advance`, { version: 1, idempotencyKey: 'run-2026-12-18' });
    assert.equal(first.status, 200);
    assert.equal(first.body.advanced, true);
    assert.equal(first.body.campaign.nextActionDate, '2027-01-01');
    // Repeated key is a no-op even though the version moved on.
    const repeat = await call('POST', `/${id}/advance`, { version: 1, idempotencyKey: 'run-2026-12-18' });
    assert.equal(repeat.body.advanced, false);
    assert.equal(repeat.body.campaign.nextActionDate, '2027-01-01');
    assert.equal(repeat.body.campaign.version, 2);
    // A new key advances again.
    const second = await call('POST', `/${id}/advance`, { version: 2, idempotencyKey: 'run-2027-01-01' });
    assert.equal(second.body.campaign.nextActionDate, '2027-01-15');
    // Rescheduling to the same date is a no-op.
    const same = await call('POST', `/${id}/reschedule`, { version: 3, date: '2027-01-15' });
    assert.equal(same.body.rescheduled, false);
    assert.equal(same.body.campaign.version, 3);
    const moved = await call('POST', `/${id}/reschedule`, { version: 3, date: '2027-01-20' });
    assert.equal(moved.body.campaign.nextActionDate, '2027-01-20');
    assert.equal(moved.body.rescheduled, true);
  });

  it('persists links and filters by tags, company, deal and dates', async () => {
    const dated = (await call('POST', '', {
      kind: 'dated', title: 'Course sponsors', milestoneDate: '2027-03-31', tags: ['course'],
      organizationId: 'org-1', contactIds: ['c-1'], dealId: 'deal-1', emailDraftIds: ['draft-1'],
      nextAction: 'Start outreach',
    })).body.campaign;
    const ever = (await call('POST', '', {
      kind: 'evergreen', title: 'Workshop cadence', cadenceDays: 30, nextActionDate: '2027-01-10',
      tags: ['workshop'], organizationId: 'org-2', dealId: 'deal-2',
    })).body.campaign;
    void ever;

    const detail = (await call('GET', `/${dated.id}`)).body;
    assert.equal(detail.campaign.organizationId, 'org-1');
    assert.deepEqual(detail.campaign.contactIds, ['c-1']);
    assert.equal(detail.campaign.dealId, 'deal-1');
    assert.deepEqual(detail.campaign.emailDraftIds, ['draft-1']);
    assert.equal(detail.campaign.nextAction, 'Start outreach');

    const byTag = (await call('GET', '', undefined, { tag: 'course' })).body;
    assert.ok(byTag.items.some((i: any) => i.campaign.id === dated.id));
    assert.ok(byTag.items.every((i: any) => (i.campaign.tags || []).includes('course')));

    const byCompany = (await call('GET', '', undefined, { organizationId: 'org-1' })).body;
    assert.deepEqual(byCompany.items.map((i: any) => i.campaign.id), [dated.id]);

    const byDeal = (await call('GET', '', undefined, { dealId: 'deal-2' })).body;
    assert.ok(byDeal.items.some((i: any) => i.campaign.id === ever.id));

    // Date filters use milestone for dated, next action for evergreen.
    const window = (await call('GET', '', undefined, { from: '2027-03-01', to: '2027-03-31' })).body;
    assert.ok(window.items.some((i: any) => i.campaign.id === dated.id));
    assert.ok(!window.items.some((i: any) => i.campaign.id === ever.id));

    const q = (await call('GET', '', undefined, { q: 'workshop cadence' })).body;
    assert.ok(q.items.some((i: any) => i.campaign.id === ever.id));
  });

  it('keeps Marketing promotion rows separate', async () => {
    await call('POST', '', { kind: 'dated', title: 'Sales only', milestoneDate: '2027-06-30' });
    const promo = await loadPromotion(client);
    assert.ok(Array.isArray(promo.units));
    assert.ok(!promo.units.some((u) => String(u.id).includes('sales')));
  });

  it('builds timelines and relevant dates without sending mail', async () => {
    const dated = { kind: 'dated', milestoneDate: '2026-10-31', leadTimeMonths: 5, nextActionDate: '2026-05-31' } as any;
    const tl = buildTimeline({ ...dated, outreachStartDate: '2026-05-31' });
    assert.equal(tl[0].date, '2026-05-31');
    assert.equal(tl[tl.length - 1].date, '2026-10-31');
    assert.equal(relevantDate({ kind: 'dated', milestoneDate: '2026-10-31', nextActionDate: '2026-05-31' } as any), '2026-10-31');
    assert.equal(relevantDate({ kind: 'evergreen', nextActionDate: '2027-01-10' } as any), '2027-01-10');
  });

  it('keeps short-lead timelines inside the outreach window', () => {
    for (const leadTimeMonths of [0, 1]) {
      const milestoneDate = '2026-10-31';
      const outreachStartDate = '2026-10-31';
      const tl = buildTimeline({ kind: 'dated', milestoneDate, leadTimeMonths, nextActionDate: outreachStartDate, outreachStartDate } as any);
      const byKey = Object.fromEntries(tl.map((e) => [e.key, e.date]));
      assert.ok(tl.every((e) => e.date >= outreachStartDate && e.date <= milestoneDate));
      assert.ok(byKey.outreach_start <= byKey.first_followup);
      assert.ok(byKey.first_followup <= byKey.milestone);
      assert.ok(byKey.outreach_start <= byKey.final_push);
      assert.ok(byKey.final_push <= byKey.milestone);
    }
  });
});

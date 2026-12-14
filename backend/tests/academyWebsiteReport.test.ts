import assert from 'node:assert/strict';
import test from 'node:test';
import { fetchWebsiteReport, pageviewItems, signupItems, websiteItems } from '../src/academyLeads/websiteReport';
import { listAcademyPageviews } from '../src/academyLeads/pageviews';

const report = {
  pageviews: [
    { date: '2026-12-09', page: '/ai-engineering/', utm_source: '-', utm_medium: '-', utm_campaign: '-', utm_content: '-', count: 7 },
    { date: '2026-12-09', page: '/', utm_source: 'test', utm_medium: '-', utm_campaign: '-', utm_content: '-', count: 1 },
  ],
  signups: [
    { date: '2026-12-09', kind: 'waitlist', program: 'ai-engineering', origin: 'website', is_test: false, signups: 2, confirmed: 1 },
    { date: '2026-12-09', kind: 'waitlist', program: 'ai-engineering', origin: 'website', is_test: true, signups: 1, confirmed: 1 },
    { date: '2026-11-20', kind: 'waitlist', program: 'ai-engineering', origin: 'academy-backend', is_test: false, signups: 5, confirmed: 5 },
  ],
};

test('website report maps onto PV# counters and lead-shaped signups, skipping imported rows', () => {
  assert.deepEqual(pageviewItems(report)[0], { pk: 'PV#2026-12-09', sk: '/ai-engineering/|-|-|-|-', count: 7 });
  const leads = signupItems(report);
  assert.equal(leads.length, 3);
  assert.deepEqual(leads.map((l) => l.confirmed), [true, false, true]);
});

test('no token reads nothing; with a token the report is fetched with a bearer header', async () => {
  assert.equal(await fetchWebsiteReport({ token: '' }), null);
  let seen: RequestInit | undefined;
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    seen = init;
    return new Response(JSON.stringify(report), { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal((await websiteItems('PV#', { token: 't0k', fetchImpl })).length, 2);
  assert.equal((seen?.headers as Record<string, string>).authorization, 'Bearer t0k');
  await assert.rejects(
    fetchWebsiteReport({ token: 'x', fetchImpl: (async () => new Response('', { status: 403 })) as unknown as typeof fetch }),
  );
});

test('website rows feed the pageviews view with conversion', async () => {
  const res = await listAcademyPageviews({
    scanPageviews: async () => pageviewItems(report),
    scanSignups: async () => signupItems(report),
  });
  assert.equal(res.summary.visits, 7);
  assert.equal(res.summary.testVisits, 1);
  assert.equal(res.summary.byTrack['ai-engineering'].signups, 1);
});

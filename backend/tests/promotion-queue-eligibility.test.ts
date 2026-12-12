import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_MARKETING } from '../src/db/tableNames';
import { upsertTextTemplate } from '../src/db/textTemplates';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, copyTextHash, type PromoSlopScore, type PromoUnit } from '../src/promotion/model';
import type { PlanUnit } from '../src/promotion/plan';

const today = berlinToday();
const OCCASION = 'standalone:queue';
const OWNER = { 'x-user-id': 'alexey' };
const AT = '2026-12-02T10:00:00.000Z';
const TEMPLATE_TEXT = 'Reminder text kept in a maintained template.';
const INVENTORY_TEXT = 'Copy imported from a queue sheet.';
const HUMAN = { mode: 'manual', mark: 'human', by: 'alexey', at: AT };
const NEEDS_STANDING = 'Requires a passing Standing slop-detect check on the exact copy';
const NEEDS_PROVENANCE = 'Automatic approval requires provenance matching a maintained template or copy-bank record';

describe('The scheduling queue lists only units whose approval holds under the current rules', () => {
  let client: DynamoDBDocumentClient;
  /** Why each unit the queue leaves out is held; the plan and the campaigns must say the same. */
  const holds = new Map<string, string>();

  async function call(method: string, suffix: string, body?: unknown, query?: Record<string, string>, headers?: Record<string, string>) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      queryStringParameters: query,
      headers,
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const make = async (fields: Record<string, unknown>) => {
    const res = await call('POST', '/units', {
      occasionKey: OCCASION, channel: 'telegram', title: 'Reminder', body: TEMPLATE_TEXT, plannedDate: addDays(today, 10), ...fields,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.unit as PromoUnit;
  };
  const score = async (unit: PromoUnit, fields: Record<string, unknown>) => {
    const res = await call('POST', `/units/${unit.id}/slop-score`, { version: unit.version, ...fields });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.unit as PromoUnit;
  };
  const storedUnit = async (id: string) => (await call('GET', `/units/${id}`)).body.unit as PromoUnit;
  const queueIds = async () => (await call('GET', '/queue')).body.units.map((item: PromoUnit) => item.id);

  /** A stored Standing pass for the copy of a unit with this title and body. */
  const standing = (title: string, body: string, fields: Record<string, unknown> = {}): PromoSlopScore => ({
    score: 0.2, threshold: 0.18, pass: true, scoredAt: AT, scoredBy: 'alexey', textHash: copyTextHash({ title, body }), ...fields,
  });

  /**
   * A unit as an earlier DataOps stored it: approved by default with an
   * automatic mark over an inventory line, a status and an approval nothing
   * checked when they were written.
   */
  async function stored(id: string, fields: Record<string, unknown> = {}): Promise<PromoUnit> {
    const item: Record<string, unknown> = {
      PK: 'PROMO', SK: `UNIT#${id}`, id, occasionKey: OCCASION, channel: 'telegram', title: 'Reminder', body: INVENTORY_TEXT,
      plannedDate: addDays(today, 8), status: 'approved', origin: { type: 'template', ref: 'inventory: queue sheet' },
      approval: { mode: 'auto', by: 'import', at: AT },
      version: 1, createdAt: AT, updatedAt: AT, createdBy: 'import', updatedBy: 'import',
      ...fields,
    };
    item.versions = [{ n: 1, kind: 'draft', at: AT, by: 'import', body: item.body || '' }];
    for (const key of Object.keys(item)) if (item[key] === undefined) delete item[key];
    await client.send(new PutCommand({ TableName: TABLE_MARKETING, Item: item }));
    return storedUnit(id);
  }

  /** The units of the occasion as each plan-shaped view shows them, by view name. */
  async function views(): Promise<Record<'plan' | 'campaign list' | 'campaign', PlanUnit[]>> {
    const plan = (await call('GET', '/plan')).body.occasions.find((item: { key: string }) => item.key === OCCASION).units;
    const campaigns = (await call('GET', '/campaigns', undefined, { scope: 'current', pageSize: '100' })).body.campaigns;
    const listed = campaigns.find((item: { key: string }) => item.key === OCCASION).units;
    const one = (await call('GET', `/campaigns/${encodeURIComponent(OCCASION)}`)).body.campaign.units;
    return { plan, 'campaign list': listed, campaign: one };
  }

  /** The unit is out of the queue for this reason on every view, and the reads left the stored record alone. */
  async function expectHeld(id: string, reason: string, before: PromoUnit) {
    holds.set(id, reason);
    assert.ok(!(await queueIds()).includes(id), `${id} is not ready to schedule`);
    for (const [view, units] of Object.entries(await views())) {
      assert.equal(units.find((item) => item.id === id)?.queueHold, reason, `${id} on the ${view}`);
    }
    assert.deepEqual(await storedUnit(id), before, 'reading the queue and the plan writes nothing');
  }

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
    assert.equal((await call('PUT', `/occasions/${encodeURIComponent(OCCASION)}`, {
      title: 'Queue', date: addDays(today, 20), promotion: 'required',
    })).status, 201);
    await upsertTextTemplate(client, {
      id: 'queue-text', patch: { title: 'Queue text', body: TEMPLATE_TEXT }, expectedVersion: 0, allowCreate: true, actorId: 'alexey',
    });
  });

  after(async () => {
    await stopLocal();
  });

  it('queues an explicit human approval and a governed automatic approval, by planned date', async () => {
    const human = await make({
      plannedDate: addDays(today, 12), title: 'Reviewed by hand', body: 'Written by hand.', approval: 'human', approvedBy: 'alexey',
    });
    assert.equal(human.approvalMark, 'human');
    const governed = await score(await make({ origin: { type: 'template', ref: 'text-template:queue-text' } }), { score: 0.49, threshold: 1 });
    assert.equal(governed.approvalMark, 'automatic');
    const fromReviewed = await score(
      await make({ plannedDate: addDays(today, 11), title: human.title, body: human.body, origin: { type: 'copy-bank', ref: `unit:${human.id}` } }),
      { score: 0.3, threshold: 1 },
    );
    assert.equal(fromReviewed.approvalMark, 'automatic');
    assert.deepEqual(await queueIds(), [governed.id, fromReviewed.id, human.id]);
  });

  it('leaves out approvals written before the rules, and changes nothing about them', async () => {
    const rows: Array<[string, Record<string, unknown>, string]> = [
      ['legacy-automatic', {}, NEEDS_PROVENANCE],
      // A passing score is not enough on its own: the copy has to come from a maintained template or the copy-bank.
      ['legacy-automatic-scored', { slopScore: standing('Reminder', INVENTORY_TEXT) }, NEEDS_PROVENANCE],
      ['legacy-manual-unmarked', { origin: { type: 'custom' }, approval: { mode: 'manual', by: 'alexey', at: AT } }, 'Unrecognized approval state; require explicit review'],
      ['legacy-imported', { approval: { mode: 'imported', by: 'import', at: AT } }, 'Imported approval does not authorize scheduling; require explicit review'],
      ['legacy-no-approval', { approval: undefined }, 'Missing approval evidence; require explicit review'],
      ['legacy-system-reviewer', { origin: { type: 'custom' }, approval: { ...HUMAN, by: 'system' } }, 'Manual approval requires an explicit human reviewer'],
      ['legacy-empty-copy', { body: '   ', origin: { type: 'custom' }, approval: HUMAN }, 'No copy to schedule'],
    ];
    for (const [id, fields, reason] of rows) await expectHeld(id, reason, await stored(id, fields));
    // The stored approval stays what it was: unmarked, not rewritten as a human one.
    assert.deepEqual((await storedUnit('legacy-manual-unmarked')).approval, { mode: 'manual', by: 'alexey', at: AT });
  });

  it('needs the Standing result to be a fresh pass on the exact copy, strictly below 0.50 with no hard tells', async () => {
    const governed = { body: TEMPLATE_TEXT, origin: { type: 'template', ref: 'text-template:queue-text' }, approval: { mode: 'auto', mark: 'automatic', by: 'alexey', at: AT } };
    const failed = 'Standing slop-detect check did not pass (score must be strictly below 0.50)';
    const rows: Array<[string, Record<string, unknown>, string]> = [
      ['score-at-limit', { ...governed, slopScore: standing('Reminder', TEMPLATE_TEXT, { score: 0.5, threshold: 1 }) }, failed],
      ['score-hard-tells', { ...governed, slopScore: standing('Reminder', TEMPLATE_TEXT, { hardTells: { 'em-dash': 2 } }) }, failed],
      ['score-stale', { ...governed, slopScore: standing('Reminder', 'Earlier copy that was replaced.') }, 'Standing slop-detect check is stale for the current copy; re-score the exact copy'],
      // Scored as itself, but the copy is not the maintained template's.
      ['scored-off-template', { ...governed, body: 'Words the template never had.', slopScore: standing('Reminder', 'Words the template never had.') }, NEEDS_PROVENANCE],
    ];
    for (const [id, fields, reason] of rows) await expectHeld(id, reason, await stored(id, fields));
  });

  it('keeps a valid human approval whatever its Standing result, and a short on its video', async () => {
    const failing = await score(
      await make({ title: 'Reviewed, scored late', body: 'Written by hand.', approval: 'human', approvedBy: 'alexey' }), { score: 0.9 },
    );
    assert.equal(failing.slopScore?.pass, false);
    const short = await stored('short-video', {
      channel: 'alexey-shorts', body: '', origin: { type: 'custom' }, approval: HUMAN,
      media: { key: 'promotion-media/short-video/clip.mp4', name: 'clip.mp4', contentType: 'video/mp4', size: 1024, uploadedAt: AT, uploadedBy: 'alexey' },
    });
    const queued = await queueIds();
    assert.ok(queued.includes(failing.id), 'a failed Standing check does not withdraw a human approval');
    assert.ok(queued.includes(short.id), 'the video of a short is its copy');
    assert.deepEqual(queued.filter((id) => holds.has(id)), [], 'nothing held is queued');
    for (const units of Object.values(await views())) {
      assert.equal(units.find((item) => item.id === failing.id)?.queueHold, undefined);
      assert.equal(units.find((item) => item.id === short.id)?.queueHold, undefined);
    }
  });

  it('leaves a blocked unit and scheduled or published records as they are', async () => {
    const draft = await make({ body: 'Still being written.' });
    assert.equal(draft.status, 'draft');
    const rows: Array<[string, Record<string, unknown>]> = [
      ['human-blocked', { origin: { type: 'custom' }, approval: HUMAN, blockedBy: 'Orin: the Luma link' }],
      ['legacy-scheduled', { status: 'scheduled', approval: { mode: 'imported', by: 'import', at: AT } }],
      ['legacy-published', { status: 'published', approval: { mode: 'imported', by: 'import', at: AT }, publishedWithoutApproval: true }],
    ];
    const before = new Map<string, PromoUnit>();
    for (const [id, fields] of rows) before.set(id, await stored(id, fields));
    const queued = await queueIds();
    for (const id of [draft.id, ...before.keys()]) assert.ok(!queued.includes(id), `${id} is not waiting to be scheduled`);
    for (const [id, unit] of before) assert.deepEqual(await storedUnit(id), unit, `${id} keeps its schedule, its receipts and its approval`);
    for (const units of Object.values(await views())) {
      for (const id of [draft.id, ...before.keys()]) {
        assert.equal(units.find((item) => item.id === id)?.queueHold, undefined, `${id} is outside the queue for a reason the plan already shows`);
      }
    }
  });

  it('tells the plan and the campaigns exactly where the queue leaves a unit out', async () => {
    const queued = new Set(await queueIds());
    for (const [view, units] of Object.entries(await views())) {
      assert.equal(new Set(units.map((item) => item.id)).size, units.length, `${view}: a unit on several occasions is listed once`);
      for (const item of units) {
        const approved = item.status === 'approved' && !item.blockedBy;
        assert.equal(approved, queued.has(item.id) || holds.has(item.id), `${view} ${item.id}: approved and unblocked means queued or held`);
        assert.equal(item.queueHold, queued.has(item.id) ? undefined : holds.get(item.id), `${view} ${item.id}: held with its reason, or not held`);
      }
    }
  });

  it('brings a unit back only through a real review, or a governed score on maintained provenance', async () => {
    const unmarked = await storedUnit('legacy-manual-unmarked');
    // An approved unit cannot be approved again: the unmarked approval is not upgraded on inference.
    assert.equal((await call('POST', '/units/legacy-manual-unmarked/approve', { version: unmarked.version, approval: 'human' }, undefined, OWNER)).status, 409);
    const reopened = (await call('POST', '/units/legacy-manual-unmarked/reopen', { version: unmarked.version }, undefined, OWNER)).body.unit as PromoUnit;
    assert.equal(reopened.status, 'draft');
    const reviewed = (await call('POST', '/units/legacy-manual-unmarked/approve', { version: reopened.version }, undefined, OWNER)).body.unit as PromoUnit;
    assert.equal(reviewed.approvalMark, 'human');

    // A score cannot vouch for copy with no maintained source.
    const scored = await score(await storedUnit('legacy-automatic'), { score: 0.05 });
    assert.equal(scored.status, 'approved', 'a score never changes a decision');
    await expectHeld('legacy-automatic', NEEDS_PROVENANCE, scored);

    // The same legacy mark over maintained provenance is governed once its exact copy passes.
    await stored('legacy-automatic-maintained', { body: TEMPLATE_TEXT, origin: { type: 'template', ref: 'text-template:queue-text' } });
    await expectHeld('legacy-automatic-maintained', NEEDS_STANDING, await storedUnit('legacy-automatic-maintained'));
    const governed = await score(await storedUnit('legacy-automatic-maintained'), { score: 0.2, threshold: 1 });
    assert.equal(governed.approvalMark, 'automatic');
    holds.delete('legacy-automatic-maintained');
    holds.delete('legacy-manual-unmarked');
    const queued = await queueIds();
    assert.ok(queued.includes('legacy-manual-unmarked'), 'reviewed by hand, queued');
    assert.ok(queued.includes('legacy-automatic-maintained'), 'maintained provenance and a fresh pass, queued');
    assert.ok(!queued.includes('legacy-automatic'));
    for (const units of Object.values(await views())) {
      assert.equal(units.find((item) => item.id === 'legacy-manual-unmarked')?.queueHold, undefined);
      assert.equal(units.find((item) => item.id === 'legacy-automatic-maintained')?.queueHold, undefined);
      assert.equal(units.find((item) => item.id === 'legacy-automatic')?.queueHold, NEEDS_PROVENANCE);
    }
  });
});

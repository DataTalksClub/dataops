import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { upsertTextTemplate } from '../src/db/textTemplates';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { addDays, berlinToday, copyTextHash, type PromoUnit } from '../src/promotion/model';

const today = berlinToday();

describe('Automatic approval needs a fresh exact-copy Standing pass and source-backed provenance', () => {
  let client: DynamoDBDocumentClient;

  async function call(method: string, suffix: string, body?: unknown, headers?: Record<string, string>) {
    const res = await handlePromotionRoutes(`/api/promotion${suffix}`, method, {
      httpMethod: method,
      path: `/api/promotion${suffix}`,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers,
    }, client, null);
    assert.ok(res);
    return { status: res.statusCode, body: JSON.parse(res.body) };
  }

  const make = async (fields: Record<string, unknown>) => {
    const res = await call('POST', '/units', {
      occasionKey: 'standalone:gate', channel: 'telegram', title: 'Reminder', body: 'Reviewed text.',
      plannedDate: addDays(today, 10), ...fields,
    });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    return res.body.unit as PromoUnit;
  };
  const score = async (unit: PromoUnit, fields: Record<string, unknown>) => {
    const res = await call('POST', `/units/${unit.id}/slop-score`, { version: unit.version, ...fields });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    return res.body.unit as PromoUnit;
  };
  const fetchUnit = async (id: string) => (await call('GET', `/units/${id}`)).body.unit as PromoUnit;
  const template = { type: 'template', ref: 'text-template:gate-text' };
  const playbookStep = { type: 'template', ref: 'playbook:gate#reminder' };

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    client = await getClient(await startLocal());
    await createTables(client);
    await call('PUT', '/occasions/standalone%3Agate', { title: 'Gate', date: addDays(today, 20), promotion: 'required' });
    assert.equal((await call('PUT', '/playbooks/gate', {
      name: 'Gate', steps: [{ key: 'reminder', offsetDays: -2, channel: 'telegram', title: 'Reminder' }],
    })).status, 201);
    await upsertTextTemplate(client, {
      id: 'gate-text', patch: { title: 'Gate text', body: 'Reviewed text.' }, expectedVersion: 0, allowCreate: true, actorId: 'alexey',
    });
  });

  after(async () => {
    await stopLocal();
  });

  it('never approves automatically at creation, even with a real template ref', async () => {
    const unit = await make({ origin: template });
    assert.equal(unit.status, 'draft');
    assert.equal(unit.approval, undefined);
    assert.equal(unit.approvalMark, 'none');
    const refused = await call('POST', '/units', {
      occasionKey: 'standalone:gate', channel: 'telegram', title: 'x', plannedDate: addDays(today, 10), origin: template, approval: 'automatic',
    });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'automatic_approval_blocked');
  });

  it('approves on a fresh exact-copy pass strictly below 0.50, without scheduling anything', async () => {
    const unit = await make({ origin: template });
    const approved = await score(unit, { score: 0.49, threshold: 1 });
    assert.equal(approved.status, 'approved');
    assert.equal(approved.approvalMark, 'automatic');
    assert.equal(approved.slopScore?.textHash, copyTextHash(unit));
    assert.equal(approved.autoDispatch, undefined);
    assert.equal(approved.typefully, undefined);
    assert.equal(approved.externalSchedule, undefined);
  });

  it('keeps the draft at the boundary, on hard tells, on a failed pass and when the score is stale', async () => {
    const boundary = await score(await make({ origin: template }), { score: 0.5, threshold: 1, pass: true });
    assert.equal(boundary.status, 'draft');
    assert.equal(boundary.slopScore?.pass, true);
    const hard = await score(await make({ origin: template }), { score: 0.1, hardTells: { 'em-dash': 2 } });
    assert.equal(hard.status, 'draft');
    const failed = await score(await make({ origin: template }), { score: 0.2, threshold: 1, pass: false });
    assert.equal(failed.status, 'draft');
    const stale = await score(await make({ origin: template }), { score: 0.05, textHash: '0'.repeat(64) });
    assert.equal(stale.status, 'draft');
    assert.equal(stale.slopScore?.stale, true);
    const none = await call('POST', `/units/${stale.id}/approve`, { version: stale.version, approval: 'automatic' });
    assert.equal(none.status, 409);
    assert.equal(none.body.code, 'automatic_approval_blocked');
  });

  it('rejects its own unit as source and an unrelated real ref, and accepts a human-reviewed one', async () => {
    const reviewed = await make({ title: 'Reviewed original', body: 'Written by hand.', approval: 'human', approvedBy: 'alexey' });
    assert.equal(reviewed.status, 'approved');
    const unreviewed = await make({ title: 'Unreviewed draft', body: 'Not yet looked at.' });

    const own = await make({ origin: { type: 'custom' } });
    const patched = await call('PATCH', `/units/${own.id}`, { version: own.version, origin: { type: 'copy-bank', ref: `unit:${own.id}` } });
    assert.equal(patched.status, 200);
    assert.equal((await score(patched.body.unit, { score: 0.01 })).status, 'draft', 'own id is no source');

    const unrelatedUnit = await score(await make({ origin: { type: 'copy-bank', ref: `unit:${unreviewed.id}` } }), { score: 0.01 });
    assert.equal(unrelatedUnit.status, 'draft', 'a real unit nobody approved is no source');
    const stepOnly = await score(await make({ origin: playbookStep }), { score: 0.01 });
    assert.equal(stepOnly.status, 'draft', 'a playbook step carries no copy, so it cannot prove approval');
    const invented = await score(await make({ origin: { type: 'template', ref: 'playbook:gate#nope' } }), { score: 0.01 });
    assert.equal(invented.status, 'draft');

    const fromReviewed = await score(
      await make({ title: reviewed.title, body: reviewed.body, origin: { type: 'copy-bank', ref: `unit:${reviewed.id}` } }), { score: 0.01 },
    );
    assert.equal(fromReviewed.status, 'approved');
    assert.equal(fromReviewed.approvalMark, 'automatic');
    const fromText = await score(await make({ body: 'Reviewed text.', origin: { type: 'copy-bank', ref: 'gate-text' } }), { score: 0.01 });
    assert.equal(fromText.status, 'approved');
  });

  it('refuses a real, same-channel reference whose governed copy is not this copy', async () => {
    const reviewed = await make({ title: 'Reviewed source', body: 'Written by hand.', approval: 'human', approvedBy: 'alexey' });
    // Real playbook step, unchanged title, arbitrary replacement body: metadata cannot vouch for the copy.
    const sameTitleStep = await score(await make({ title: 'Reminder', body: 'Arbitrary replacement body.', origin: playbookStep }), { score: 0.01 });
    assert.equal(sameTitleStep.status, 'draft');
    const sameTitleCopyRef = await score(await make({ title: 'Reminder', body: 'Arbitrary replacement body.', origin: { type: 'copy-bank', ref: 'playbook:gate#reminder' } }), { score: 0.01 });
    assert.equal(sameTitleCopyRef.status, 'draft');
    const playbookBody = await score(await make({ body: 'Arbitrary replacement body.', origin: template }), { score: 0.01 });
    assert.equal(playbookBody.status, 'draft', 'a real text template is not this body');
    // Real reviewed unit, but this body is not its copy.
    const wrongCopy = await score(await make({ origin: { type: 'copy-bank', ref: `unit:${reviewed.id}` } }), { score: 0.01 });
    assert.equal(wrongCopy.status, 'draft');
    // Real text template, but this body does not render it.
    const wrongText = await score(await make({ body: 'Unrelated words.', origin: { type: 'copy-bank', ref: 'gate-text' } }), { score: 0.01 });
    assert.equal(wrongText.status, 'draft');
    const refused = await call('POST', `/units/${wrongText.id}/approve`, { version: wrongText.version, approval: 'automatic' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'automatic_approval_blocked');
  });

  it('accepts a body that fills the placeholders of a text template, and a title edited away loses it', async () => {
    await upsertTextTemplate(client, {
      id: 'gate-filled', patch: { title: 'Filled', body: 'Join us on <DATE> for <TOPIC>.' }, expectedVersion: 1, allowCreate: true, actorId: 'alexey',
    });
    const rendered = await score(
      await make({ body: 'Join us on 12 March for data contracts.', origin: { type: 'template', ref: 'text-template:gate-filled' } }), { score: 0.2, threshold: 1 },
    );
    assert.equal(rendered.status, 'approved');
    const departed = await score(
      await make({ body: 'Come along sometime.', origin: { type: 'template', ref: 'text-template:gate-filled' } }), { score: 0.2, threshold: 1 },
    );
    assert.equal(departed.status, 'draft');
  });

  it('withdraws the approval on an edit and needs a new exact-copy pass', async () => {
    const approved = await score(await make({ origin: template }), { score: 0.05 });
    assert.equal(approved.status, 'approved');

    const edited = (await call('PATCH', `/units/${approved.id}`, { version: approved.version, body: 'Rewritten after approval.' })).body.unit as PromoUnit;
    assert.equal(edited.status, 'draft');
    assert.equal(edited.approval, undefined);
    assert.equal(edited.origin.type, 'custom');
    assert.equal(edited.slopScore?.stale, true);

    // Restoring the template origin together with new copy still waits for a score of that copy.
    const again = (await call('PATCH', `/units/${edited.id}`, { version: edited.version, body: 'Reviewed text.', origin: template })).body.unit as PromoUnit;
    assert.equal(again.status, 'draft');
    assert.equal((await score(again, { score: 0.5 })).status, 'draft');
    const rescored = await score(await fetchUnit(again.id), { score: 0.3, threshold: 1 });
    assert.equal(rescored.status, 'approved');
    assert.equal(rescored.approvalMark, 'automatic');
  });

  it('keeps an explicit human approval working and never turns it into automatic', async () => {
    const unit = await make({ origin: template });
    const human = await call('POST', `/units/${unit.id}/approve`, { version: unit.version, approval: 'human', approvedBy: 'alexey' });
    assert.equal(human.status, 200);
    assert.equal(human.body.unit.approvalMark, 'human');
    const scored = await score(human.body.unit, { score: 0.9 });
    assert.equal(scored.status, 'approved');
    assert.equal(scored.approvalMark, 'human');
  });

  it('does not approve a custom-origin draft or a rejected unit on a passing score', async () => {
    assert.equal((await score(await make({}), { score: 0.01 })).status, 'draft');
    const unit = await make({ origin: template });
    const rejected = (await call('POST', `/units/${unit.id}/reject`, { version: unit.version, note: 'no' })).body.unit as PromoUnit;
    assert.equal((await score(rejected, { score: 0.01 })).status, 'rejected');
  });
});

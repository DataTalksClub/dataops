import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DynamoDBDocumentClient, PutCommand } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { TABLE_CARDS, TABLE_TEMPLATES, TABLE_USERS } from '../src/db/tableNames';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { handlePromotionRoutes } from '../src/routes/promotion';
import { berlinToday, addDays, type PromoUnit } from '../src/promotion/model';
import {
  isNonEnglishText,
  scoreTextForUnit,
  scoreViaService,
  slopScorerConfig,
  SlopScorerError,
} from '../src/promotion/slopScorer';

const today = berlinToday();

describe('Promotion slop recalculate', () => {
  let client: DynamoDBDocumentClient;
  let dir: string;
  const realFetch = globalThis.fetch;
  const realUrl = process.env.SLOP_SCORER_URL;
  const realToken = process.env.SLOP_SCORER_TOKEN;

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

  const unit = (fields: Record<string, unknown>) => call('POST', '/units', {
    occasionKey: 'card:webinar-ok', channel: 'alexey-x', title: 'Announcement', plannedDate: addDays(today, 20),
    origin: { type: 'custom' }, ...fields,
  });

  before(async () => {
    process.env.SKIP_AUTH = 'true';
    process.env.SLOP_SCORER_URL = 'https://scorer.test';
    process.env.SLOP_SCORER_TOKEN = 'test-token';
    client = await getClient(await startLocal());
    await createTables(client);
    dir = await mkdtemp(join(tmpdir(), 'dataops-slop-recalc-'));
    await client.send(new PutCommand({
      TableName: TABLE_TEMPLATES,
      Item: { PK: 'TEMPLATE#tpl-webinar', SK: 'TEMPLATE#tpl-webinar', id: 'tpl-webinar', type: 'webinar', name: 'Webinar', version: 1, taskDefinitions: [] },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_CARDS,
      Item: {
        PK: 'CARD#webinar-ok', SK: 'CARD#webinar-ok', id: 'webinar-ok', version: 1, title: 'Card webinar-ok', status: 'active', stage: 'preparation',
        anchorDate: addDays(today, 20), taskCount: 0, openTaskCount: 0, templateId: 'tpl-webinar', templateVersion: 1,
        templateDefinitionSnapshot: { taskRefs: [] }, selectedOptionalGroups: [],
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      },
    }));
    await client.send(new PutCommand({
      TableName: TABLE_USERS,
      Item: { PK: 'USER#mira', SK: 'USER#mira', id: 'mira', email: 'mira@example.com', role: 'operator', disabled: false },
    }));
  });

  after(async () => {
    globalThis.fetch = realFetch;
    if (realUrl === undefined) delete process.env.SLOP_SCORER_URL;
    else process.env.SLOP_SCORER_URL = realUrl;
    if (realToken === undefined) delete process.env.SLOP_SCORER_TOKEN;
    else process.env.SLOP_SCORER_TOKEN = realToken;
    await stopLocal();
    await rm(dir, { recursive: true, force: true });
  });

  function stubFetch(handler: (url: string, init: RequestInit) => unknown) {
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => handler(String(url), init || {})) as typeof fetch;
  }

  it('scores through the service and stores score plus flagged phrases', async () => {
    const created = await unit({ title: 'Recalc draft', body: 'A plain human note about the launch.' });
    assert.equal(created.status, 201);
    const draft = created.body.unit as PromoUnit;
    let seenAuth = '';
    let seenBody: Record<string, unknown> = {};
    stubFetch(async (url, init) => {
      assert.ok(String(url).startsWith('https://scorer.test/score'));
      seenAuth = String((init.headers as Record<string, string>).authorization || '');
      seenBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({
        score: 0.62, mean_score: 0.6, chunks: 1, band: 'ai-edited', threshold: 0.18,
        hard_tells: { 'em-dash': 1 }, soft_tells: { vocab: 2 }, pass: false,
      }), { status: 200 });
    });
    const res = await call('POST', `/units/${draft.id}/slop-recalculate`, { version: draft.version });
    assert.equal(res.status, 200);
    assert.equal(seenAuth, 'Bearer test-token');
    assert.ok(String(seenBody.text).includes('A plain human note about the launch.'));
    const scored = res.body.unit as PromoUnit;
    assert.equal(scored.slopScore?.score, 0.62);
    assert.equal(scored.slopScore?.pass, false);
    assert.equal(scored.slopScore?.band, 'ai-edited');
    assert.deepEqual(scored.slopScore?.flaggedPhrases, ['em-dash ×1', 'vocab ×2']);
    assert.equal(scored.slopScore?.stale, false);
    assert.ok(scored.slopScore?.scoredAt);
  });

  it('uses subject plus body for email channels', async () => {
    const created = await unit({ channel: 'email', title: 'Subject line', body: 'Body copy here.' });
    const draft = created.body.unit as PromoUnit;
    let seenText = '';
    stubFetch(async (_url, init) => {
      seenText = (JSON.parse(String(init.body)) as { text: string }).text;
      return new Response(JSON.stringify({ score: 0.05, threshold: 0.18, pass: true }), { status: 200 });
    });
    const res = await call('POST', `/units/${draft.id}/slop-recalculate`, { version: draft.version });
    assert.equal(res.status, 200);
    assert.equal(seenText, 'Subject line\n\nBody copy here.');
  });

  it('leaves the stored score alone with 503 when the service is down', async () => {
    const created = await unit({ title: 'Down draft', body: 'Some copy to score.' });
    const draft = created.body.unit as PromoUnit;
    const seeded = await call('POST', `/units/${draft.id}/slop-score`, {
      version: draft.version, score: 0.1, band: 'human', pass: true,
    });
    const version = (seeded.body.unit as PromoUnit).version;
    stubFetch(async () => { throw new Error('connection refused'); });
    const res = await call('POST', `/units/${draft.id}/slop-recalculate`, { version });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'slop_scorer_unavailable');
    assert.match(res.body.error, /Score unavailable/);
    const reread = await call('GET', `/units/${draft.id}`);
    assert.equal((reread.body.unit as PromoUnit).slopScore?.score, 0.1);
    assert.equal((reread.body.unit as PromoUnit).version, version);
  });

  it('returns 503 when the service answers badly', async () => {
    const created = await unit({ title: 'Bad answer', body: 'Some copy to score.' });
    const draft = created.body.unit as PromoUnit;
    stubFetch(async () => new Response('boom', { status: 500 }));
    const res = await call('POST', `/units/${draft.id}/slop-recalculate`, { version: draft.version });
    assert.equal(res.status, 503);
    assert.equal(res.body.code, 'slop_scorer_unavailable');
  });

  it('returns 503 when the scorer is not configured', async () => {
    const created = await unit({ title: 'Unconfigured', body: 'Some copy to score.' });
    const draft = created.body.unit as PromoUnit;
    delete process.env.SLOP_SCORER_URL;
    try {
      const res = await call('POST', `/units/${draft.id}/slop-recalculate`, { version: draft.version });
      assert.equal(res.status, 503);
      assert.equal(res.body.code, 'slop_scorer_unavailable');
    } finally {
      process.env.SLOP_SCORER_URL = 'https://scorer.test';
    }
  });

  it('rejects empty copy and skips non-English copy', async () => {
    const created = await unit({ title: 'No copy', body: '' });
    const draft = created.body.unit as PromoUnit;
    const empty = await call('POST', `/units/${draft.id}/slop-recalculate`, { version: draft.version });
    assert.equal(empty.status, 400);
    const russian = await unit({ title: 'Русский черновик о запуске нового продукта', body: 'Это длинный русский текст который модель не умеет оценивать правильно и честно' });
    const ru = russian.body.unit as PromoUnit;
    const res = await call('POST', `/units/${ru.id}/slop-recalculate`, { version: ru.version });
    assert.equal(res.status, 422);
    assert.equal(res.body.code, 'non_english');
  });

  it('maps service failures to SlopScorerError codes', async () => {
    const config = slopScorerConfig({ SLOP_SCORER_URL: 'https://scorer.test', SLOP_SCORER_TOKEN: 't' });
    assert.ok(config);
    await assert.rejects(
      scoreViaService('hello', config!, { fetchImpl: (async () => { throw new Error('down'); }) as typeof fetch }),
      (error: unknown) => error instanceof SlopScorerError && error.code === 'unavailable',
    );
    await assert.rejects(
      scoreViaService('hello', config!, { fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch }),
      (error: unknown) => error instanceof SlopScorerError && error.code === 'unavailable',
    );
    assert.equal(scoreTextForUnit({ title: 'T', body: 'B', channel: 'email' }), 'T\n\nB');
    assert.equal(scoreTextForUnit({ title: 'T', body: 'B', channel: 'alexey-x' }), 'B');
    assert.equal(isNonEnglishText('Just english'), false);
    assert.equal(isNonEnglishText('Это русский текст для проверки пропуска модели'), true);
  });
});

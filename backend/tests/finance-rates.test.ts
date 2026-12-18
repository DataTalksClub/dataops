import assert from 'node:assert/strict';
import { before, beforeEach, describe, it } from 'node:test';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { GetCommand } from '@aws-sdk/lib-dynamodb';

import { TABLE_BOOKKEEPING } from '../src/db/tableNames';
import { fetchEcbRate, latestPublishableDate, loadEcbRates, parseEcbCsv, refreshEcbRates, resetEcbRetryForTests } from '../src/finance/rates';
import { getAutomationRuns } from '../src/automations/runs';
import { handler } from '../src/handler';
import { truncateTestTables, useTestDatabase } from './helpers/db';

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const shift = (date: string, days: number) => iso(Date.parse(`${date}T00:00:00Z`) + days * DAY);

/** A synthetic ECB: one rate per weekday, none on weekends or the listed holidays. */
function syntheticEcb(options: { from: string; through: string; holidays?: string[]; publishedThrough?: () => string }) {
  const series = new Map<string, Map<string, number>>();
  for (const [currency, base] of [['USD', 1.08], ['GBP', 0.85]] as const) {
    const rates = new Map<string, number>();
    for (let at = Date.parse(`${options.from}T00:00:00Z`), index = 0; iso(at) <= options.through; at += DAY, index += 1) {
      const weekday = new Date(at).getUTCDay();
      if (weekday === 0 || weekday === 6 || options.holidays?.includes(iso(at))) continue;
      rates.set(iso(at), Math.round((base + Math.sin(index / 9) / 20) * 10_000) / 10_000);
    }
    series.set(currency, rates);
  }
  const urls: string[] = [];
  const fetchImpl = async (url: string) => {
    urls.push(url);
    const match = url.match(/\/D\.([A-Z]{3})\.EUR\.SP00\.A\?startPeriod=(\d{4}-\d{2}-\d{2})&endPeriod=(\d{4}-\d{2}-\d{2})&format=csvdata$/);
    assert.ok(match, `unexpected ECB URL ${url}`);
    const [, currency, start, end] = match;
    const limit = options.publishedThrough?.() || options.through;
    const rows = [...(series.get(currency) || [])].filter(([date]) => date >= start && date <= end && date <= limit);
    if (!rows.length) return { ok: false, status: 404, text: async () => '' };
    return {
      ok: true, status: 200,
      text: async () => `KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS\n${rows.map(([date, value]) => `EXR.D.${currency}.EUR.SP00.A,D,${currency},EUR,SP00,A,${date},${value},A`).join('\n')}\n`,
    };
  };
  /** The lookup the summary used before rates were stored: the published series itself, ten days back. */
  const reference = (currency: string, date: string) => {
    for (let back = 0; back <= 10; back += 1) {
      const day = shift(date, -back);
      const rate = series.get(currency)?.get(day);
      if (rate) return { currency, rate, date: day, source: 'ecb' as const };
    }
    return null;
  };
  return { fetchImpl, urls, reference };
}

const stored = async (client: DynamoDBDocumentClient, currency: string) =>
  (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: { PK: `ECB_RATES#${currency}`, SK: `ECB_RATES#${currency}` } }))).Item;

describe('stored ECB rates', () => {
  let client: DynamoDBDocumentClient;
  const now = new Date('2026-11-20T18:00:00Z');
  before(async () => { ({ client } = await useTestDatabase()); });
  beforeEach(async () => { await truncateTestTables(client); resetEcbRetryForTests(); });

  it('parses the csvdata format', () => {
    const csv = 'KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE,OBS_STATUS\nEXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2026-10-22,1.1201,A\nEXR.D.USD.EUR.SP00.A,D,USD,EUR,SP00,A,2026-10-23,1.1188,A\n';
    assert.deepEqual([...parseEcbCsv(csv)], [['2026-10-22', 1.1201], ['2026-10-23', 1.1188]]);
  });

  it('fetches a range once, stores it, and answers every later request from the store', async () => {
    const ecb = syntheticEcb({ from: '2026-01-01', through: '2026-11-20' });
    const needs = [{ currency: 'USD', date: '2026-10-25' }, { currency: 'USD', date: '2026-10-23' }, { currency: 'EUR', date: '2026-10-25' }];
    const first = await loadEcbRates(client, needs, { fetchImpl: ecb.fetchImpl, now });
    assert.deepEqual(first.errors, []);
    assert.equal(ecb.urls.length, 1, 'one request per currency; EUR needs none');
    assert.match(ecb.urls[0], /D\.USD\.EUR\.SP00\.A\?startPeriod=2025-12-22&endPeriod=2026-10-25/);
    // 2026-10-25 is a Sunday: Friday's rate applies and keeps its own date.
    assert.deepEqual(first.lookup('USD', '2026-10-25'), ecb.reference('USD', '2026-10-25'));
    assert.equal(first.lookup('USD', '2026-10-25')!.date, '2026-10-23');

    const failing = async () => { throw new Error('a stored date must not reach the ECB'); };
    const second = await loadEcbRates(client, [...needs, { currency: 'USD', date: '2026-10-19' }], { fetchImpl: failing, now });
    assert.deepEqual(second.errors, []);
    assert.deepEqual(second.lookup('USD', '2026-10-25'), first.lookup('USD', '2026-10-25'));
    assert.deepEqual(second.lookup('USD', '2026-10-19'), ecb.reference('USD', '2026-10-19'));
  });

  it('gives exactly the rate the published series gives, for every day of two years and across range extensions', async () => {
    const ecb = syntheticEcb({ from: '2025-01-01', through: '2026-11-20', holidays: ['2025-12-25', '2025-12-26', '2026-01-01', '2026-04-03', '2026-04-06', '2026-05-01'] });
    // Requests arrive in an arbitrary order and widen the stored range to both sides.
    const batches = [
      [{ currency: 'USD', date: '2026-03-14' }, { currency: 'GBP', date: '2026-03-20' }],
      [{ currency: 'USD', date: '2025-06-01' }, { currency: 'USD', date: '2026-04-07' }],
      [{ currency: 'GBP', date: '2025-02-10' }, { currency: 'USD', date: '2026-11-20' }, { currency: 'GBP', date: '2026-11-19' }],
      [{ currency: 'USD', date: '2025-01-20' }],
    ];
    for (const batch of batches) assert.deepEqual((await loadEcbRates(client, batch, { fetchImpl: ecb.fetchImpl, now })).errors, []);
    const fetches = ecb.urls.length;
    const everyDay: Array<{ currency: string; date: string }> = [];
    for (let date = '2025-01-20'; date <= '2026-11-20'; date = shift(date, 1)) everyDay.push({ currency: 'USD', date });
    for (let date = '2025-02-10'; date <= '2026-11-19'; date = shift(date, 1)) everyDay.push({ currency: 'GBP', date });
    const { lookup, errors } = await loadEcbRates(client, everyDay, { fetchImpl: ecb.fetchImpl, now });
    assert.deepEqual(errors, []);
    assert.equal(ecb.urls.length, fetches, 'every day inside the stored range is answered without a fetch');
    let compared = 0;
    for (const { currency, date } of everyDay) {
      assert.deepEqual(lookup(currency, date), ecb.reference(currency, date), `${currency} ${date}`);
      compared += 1;
    }
    assert.ok(compared > 1200);
  });

  it('does not ask the ECB for a day it cannot have published yet', async () => {
    assert.equal(latestPublishableDate(new Date('2026-11-20T14:59:00Z')), '2026-11-19');
    assert.equal(latestPublishableDate(new Date('2026-11-20T15:00:00Z')), '2026-11-20');
    const ecb = syntheticEcb({ from: '2026-01-01', through: '2026-12-31', publishedThrough: () => '2026-11-19' });
    const morning = new Date('2026-11-20T09:00:00Z');
    const needs = [{ currency: 'USD', date: '2026-11-20' }, { currency: 'USD', date: '2026-12-15' }];
    const first = await loadEcbRates(client, needs, { fetchImpl: ecb.fetchImpl, now: morning });
    assert.equal(ecb.urls.length, 1);
    assert.match(ecb.urls[0], /endPeriod=2026-11-19/);
    // Today's and a future row use the last published rate, like a weekend.
    assert.equal(first.lookup('USD', '2026-11-20')!.date, '2026-11-19');
    assert.equal(first.lookup('USD', '2026-12-15'), null, 'more than ten days past the last rate');
    await loadEcbRates(client, needs, { fetchImpl: ecb.fetchImpl, now: morning });
    assert.equal(ecb.urls.length, 1, 'a future date is never fetched again and again');
  });

  it('reports a failed fetch instead of failing the summary, stores nothing, and retries on the next request', async () => {
    const down = async () => ({ ok: false, status: 503, text: async () => '' });
    const { lookup, errors } = await loadEcbRates(client, [{ currency: 'USD', date: '2026-10-25' }, { currency: 'GBP', date: '2026-10-25' }], { fetchImpl: down, now });
    assert.deepEqual(errors, ['ECB GBP: HTTP 503', 'ECB USD: HTTP 503']);
    assert.equal(lookup('USD', '2026-10-25'), null);
    assert.equal(await stored(client, 'USD'), undefined);
    // A slow ECB is not waited for on every request: this instance pauses before asking again.
    const ecb = syntheticEcb({ from: '2026-01-01', through: '2026-11-20' });
    const paused = await loadEcbRates(client, [{ currency: 'USD', date: '2026-10-25' }], { fetchImpl: ecb.fetchImpl, now: new Date(now.getTime() + 60_000) });
    assert.deepEqual(paused.errors, ['ECB USD: rates are not stored yet']);
    assert.equal(ecb.urls.length, 0);
    const recovered = await loadEcbRates(client, [{ currency: 'USD', date: '2026-10-25' }], { fetchImpl: ecb.fetchImpl, now: new Date(now.getTime() + 6 * 60_000) });
    assert.deepEqual(recovered.errors, []);
    assert.deepEqual(recovered.lookup('USD', '2026-10-25'), ecb.reference('USD', '2026-10-25'));
  });

  it('the scheduled refresh stores what the books need before any request asks, so a request never waits for the ECB', async () => {
    const ecb = syntheticEcb({ from: '2025-01-01', through: '2026-11-20' });
    const needs = [{ currency: 'USD', date: '2025-03-14' }, { currency: 'USD', date: '2026-11-18' }, { currency: 'GBP', date: '2026-02-02' }, { currency: 'EUR', date: '2026-02-02' }];
    const run = await refreshEcbRates(client, { needs, fetchImpl: ecb.fetchImpl, now });
    assert.deepEqual(run.currencies, ['GBP', 'USD']);
    assert.deepEqual(run.errors, []);
    assert.ok(run.added > 400);
    const failing = async () => { throw new Error('the refresh already stored every date the books use'); };
    const { lookup, errors } = await loadEcbRates(client, [...needs, { currency: 'USD', date: '2026-11-20' }, { currency: 'GBP', date: '2026-11-20' }], { fetchImpl: failing, now });
    assert.deepEqual(errors, []);
    for (const { currency, date } of needs.filter((need) => need.currency !== 'EUR')) assert.deepEqual(lookup(currency, date), ecb.reference(currency, date), `${currency} ${date}`);
    assert.deepEqual(lookup('GBP', '2026-11-20'), ecb.reference('GBP', '2026-11-20'));

    // A later run with a wider need fills the earlier year too; a down ECB is reported per currency.
    const wider = await refreshEcbRates(client, { needs: [{ currency: 'USD', date: '2025-01-15' }], fetchImpl: ecb.fetchImpl, now });
    assert.deepEqual(wider.errors, []);
    const down = await refreshEcbRates(client, { fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }), now });
    assert.deepEqual(down.errors, ['ECB GBP: HTTP 503', 'ECB USD: HTTP 503']);
  });

  it('remembers a currency the ECB does not publish, so it is asked once', async () => {
    const ecb = syntheticEcb({ from: '2026-01-01', through: '2026-11-20' });
    const first = await loadEcbRates(client, [{ currency: 'AED', date: '2026-10-25' }], { fetchImpl: ecb.fetchImpl, now });
    assert.deepEqual(first.errors, []);
    assert.equal(first.lookup('AED', '2026-10-25'), null);
    await loadEcbRates(client, [{ currency: 'AED', date: '2026-10-20' }], { fetchImpl: ecb.fetchImpl, now });
    assert.equal(ecb.urls.length, 1);
  });

  it('the scheduled refresh stores each new publication for the currencies already in use', async () => {
    let published = '2026-11-17';
    const ecb = syntheticEcb({ from: '2026-01-01', through: '2026-12-31', publishedThrough: () => published });
    await loadEcbRates(client, [{ currency: 'USD', date: '2026-11-10' }], { fetchImpl: ecb.fetchImpl, now: new Date('2026-11-17T18:00:00Z') });
    assert.equal((await stored(client, 'USD'))!.coveredThrough, '2026-11-10');

    published = '2026-11-20';
    const run = await refreshEcbRates(client, { fetchImpl: ecb.fetchImpl, now });
    assert.deepEqual(run.currencies, ['USD']);
    assert.deepEqual(run.errors, []);
    assert.equal(run.added, 8, 'the weekdays from 11 to 20 November');
    const record = (await stored(client, 'USD'))!;
    assert.equal(record.coveredThrough, '2026-11-20');
    assert.equal(record.coveredFrom, '2025-12-22');

    const failing = async () => { throw new Error('the refresh already stored this day'); };
    const { lookup, errors } = await loadEcbRates(client, [{ currency: 'USD', date: '2026-11-20' }], { fetchImpl: failing, now });
    assert.deepEqual(errors, []);
    assert.deepEqual(lookup('USD', '2026-11-20'), ecb.reference('USD', '2026-11-20'));
    assert.deepEqual(await refreshEcbRates(client, { fetchImpl: ecb.fetchImpl, now }), { currencies: ['USD'], added: 0, errors: [] });
  });

  it('the scheduled ecb-rates-refresh event runs the refresh and records the run', async () => {
    const response = await handler({ source: 'aws.events', 'detail-type': 'Scheduled Event', detail: { dataopsAction: 'ecb-rates-refresh' } }, {});
    assert.equal(response.statusCode, 200);
    // No foreign-currency rows and no stored currency in this database: nothing to fetch.
    assert.deepEqual(JSON.parse(response.body), { currencies: [], added: 0, errors: [] });
    const runs = await getAutomationRuns(client, ['ecb-rates-refresh']);
    assert.equal(runs.get('ecb-rates-refresh')!.ok, true);
    assert.match(runs.get('ecb-rates-refresh')!.summary, /no currencies yet/);
  });

  it('extraction reads one date straight from the ECB without a store', async () => {
    const ecb = syntheticEcb({ from: '2026-01-01', through: '2026-11-20' });
    assert.deepEqual(await fetchEcbRate('USD', '2026-10-25', ecb.fetchImpl), ecb.reference('USD', '2026-10-25'));
    assert.equal(await fetchEcbRate('USD', '2026-10-25', async () => ({ ok: false, status: 503, text: async () => '' })), null);
    assert.equal(await stored(client, 'USD'), undefined);
  });
});

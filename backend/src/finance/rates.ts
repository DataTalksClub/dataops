/**
 * ECB euro reference rates. A rate is units of the currency per 1 EUR. On a
 * weekend or TARGET holiday the last published rate before the date applies,
 * and that rate's own date is kept so the summary can show it.
 *
 * Published rates never change, so they are stored: one ECB_RATES#<currency>
 * item holding every rate fetched so far and the date range it covers. A
 * request reads that item and nothing else. The scheduled `ecb-rates-refresh`
 * run extends the range with each day's publication; a request fetches from
 * the ECB itself only for a date outside the stored range (a currency or a
 * period nobody asked for before), once, and stores what it got.
 */
import { GetCommand, PutCommand, ScanCommand } from '@aws-sdk/lib-dynamodb';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_BOOKKEEPING } from '../db/tableNames';
import { timed } from '../requestTiming';
import type { Rate, RateLookup } from './summary';

export const ECB_DATA_API = 'https://data-api.ecb.europa.eu/service/data/EXR';
export type EcbFetch = (url: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
type RateOptions = { fetchImpl?: EcbFetch; now?: Date };

/** A missing rate is looked for this many days back: the longest run of days without a publication is far shorter. */
const LOOKBACK_DAYS = 10;
/**
 * A request waits this long for the ECB when a date lies outside the stored
 * range. The ECB data API answers a query it has not served lately in 2 to
 * 10 seconds whatever its size (measured 2026-12-18), so this often runs out:
 * the scheduled refresh, which waits much longer, is what fills the store.
 */
const REQUEST_FETCH_TIMEOUT_MS = 4_000;
const REFRESH_FETCH_TIMEOUT_MS = 20_000;
/** After a failed request-time fetch this instance does not ask the ECB again for the currency for this long. */
const REQUEST_RETRY_AFTER_MS = 5 * 60_000;
const failedAt = new Map<string, number>();
/** The refresh reads this many days again, so a rate published late still arrives. */
const REFRESH_OVERLAP_DAYS = 14;
/** The ECB publishes a day's rates around 16:00 CET, which is 14:00 or 15:00 UTC. */
const PUBLICATION_HOUR_UTC = 15;

export type StoredRates = {
  currency: string;
  /** date → units of the currency per 1 EUR, for every published day in the covered range. */
  rates: Record<string, number>;
  coveredFrom: string;
  coveredThrough: string;
  version: number;
  updatedAt: string;
};

const rateKey = (currency: string) => ({ PK: `ECB_RATES#${currency}`, SK: `ECB_RATES#${currency}` });
const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);
const earlier = (a: string, b: string) => (a < b ? a : b);
const later = (a: string, b: string) => (a > b ? a : b);

/** The latest day whose rates the ECB can have published by `now`. */
export function latestPublishableDate(now: Date): string {
  const today = now.toISOString().slice(0, 10);
  return now.getUTCHours() >= PUBLICATION_HOUR_UTC ? today : shift(today, -1);
}

/** Parse the ECB csvdata format: TIME_PERIOD and OBS_VALUE columns. */
export function parseEcbCsv(text: string): Map<string, number> {
  const [header, ...lines] = text.trim().split(/\r?\n/);
  const columns = header.split(',');
  const dateAt = columns.indexOf('TIME_PERIOD');
  const valueAt = columns.indexOf('OBS_VALUE');
  const out = new Map<string, number>();
  if (dateAt < 0 || valueAt < 0) return out;
  for (const line of lines) {
    const cells = line.split(',');
    const value = Number(cells[valueAt]);
    if (/^\d{4}-\d{2}-\d{2}$/.test(cells[dateAt]) && Number.isFinite(value) && value > 0) out.set(cells[dateAt], value);
  }
  return out;
}

async function fetchRates(currency: string, from: string, through: string, fetchImpl: EcbFetch, timeoutMs: number): Promise<Map<string, number>> {
  const url = `${ECB_DATA_API}/D.${currency}.EUR.SP00.A?startPeriod=${from}&endPeriod=${through}&format=csvdata`;
  const response = await timed('ecb', () => fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'text/csv' } }));
  // The ECB answers 404 for a range without observations (a currency it does
  // not publish, or days before the first publication): that is a result.
  if (response.status === 404) return new Map();
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return parseEcbCsv(await response.text());
}

async function readStored(client: DynamoDBDocumentClient, currency: string): Promise<StoredRates | null> {
  const { Item } = await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: rateKey(currency), ConsistentRead: true }));
  if (!Item) return null;
  const { PK: _pk, SK: _sk, ...record } = Item;
  return record as StoredRates;
}

/** Add fetched rates and the range they cover to the stored record; a concurrent writer's rates are kept. */
async function storeRates(client: DynamoDBDocumentClient, currency: string, fetched: Map<string, number>, from: string, through: string, now: Date): Promise<StoredRates> {
  for (let attempt = 0; ; attempt += 1) {
    const current = await readStored(client, currency);
    const next: StoredRates = {
      currency,
      rates: { ...(current?.rates || {}), ...Object.fromEntries(fetched) },
      coveredFrom: current ? earlier(current.coveredFrom, from) : from,
      coveredThrough: current ? later(current.coveredThrough, through) : through,
      version: (current?.version || 0) + 1,
      updatedAt: now.toISOString(),
    };
    try {
      await client.send(new PutCommand({
        TableName: TABLE_BOOKKEEPING,
        Item: { ...rateKey(currency), ...next },
        ConditionExpression: current ? '#v = :v' : 'attribute_not_exists(PK)',
        ...(current ? { ExpressionAttributeNames: { '#v': 'version' }, ExpressionAttributeValues: { ':v': current.version } } : {}),
      }));
      return next;
    } catch (error) {
      if ((error as Error).name !== 'ConditionalCheckFailedException' || attempt >= 4) throw error;
    }
  }
}

/** Whether the stored record already answers `date` exactly as the ECB's own series would. */
function answers(stored: StoredRates | null, date: string): boolean {
  if (!stored || date > stored.coveredThrough) return false;
  return lookup(stored.rates, 'XXX', date) !== null || shift(date, -LOOKBACK_DAYS) >= stored.coveredFrom;
}

/**
 * Fetch and store what `stored` lacks for the dates: later days from a few
 * days before the covered range ends, earlier days back to the start of their
 * year, so a year of bookings costs one fetch however the requests arrive.
 */
async function extend(client: DynamoDBDocumentClient, currency: string, stored: StoredRates | null, dates: string[], fetchImpl: EcbFetch, timeoutMs: number, now: Date): Promise<StoredRates | null> {
  const missing = dates.filter((date) => !answers(stored, date)).sort();
  if (!missing.length) return stored;
  const from = shift(`${missing[0].slice(0, 4)}-01-01`, -LOOKBACK_DAYS);
  const through = missing[missing.length - 1];
  const ranges = !stored
    ? [{ from, through }]
    : [
      ...(missing[0] <= stored.coveredThrough ? [{ from, through: stored.coveredFrom }] : []),
      ...(through > stored.coveredThrough ? [{ from: shift(stored.coveredThrough, -REFRESH_OVERLAP_DAYS), through }] : []),
    ];
  let record = stored;
  for (const range of ranges) {
    record = await storeRates(client, currency, await fetchRates(currency, range.from, range.through, fetchImpl, timeoutMs), range.from, range.through, now);
  }
  return record;
}

/**
 * A synchronous lookup for the given (currency, date) needs, from the stored
 * rates. A currency whose needs fall outside the stored range is fetched once
 * and stored; a failed fetch leaves those rows as unconverted gaps and is
 * reported, rather than failing the whole summary.
 */
export async function loadEcbRates(client: DynamoDBDocumentClient, needs: Array<{ currency: string; date: string }>, options: RateOptions = {}): Promise<{ lookup: RateLookup; errors: string[] }> {
  const fetchImpl = options.fetchImpl || (globalThis.fetch as unknown as EcbFetch);
  const now = options.now || new Date();
  const publishable = latestPublishableDate(now);
  const errors: string[] = [];
  const byCurrency = new Map<string, Set<string>>();
  for (const { currency, date } of needs) {
    if (currency === 'EUR' || !/^[A-Z]{3}$/.test(currency) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    // A rate for a day the ECB has not published yet cannot be fetched: such a
    // date is served by the last rate before it, like a weekend.
    byCurrency.set(currency, (byCurrency.get(currency) || new Set()).add(earlier(date, publishable)));
  }
  const loaded = new Map<string, StoredRates | null>();
  await Promise.all([...byCurrency].map(async ([currency, dates]) => {
    const stored = await readStored(client, currency);
    loaded.set(currency, stored);
    const failed = failedAt.get(currency);
    if (failed !== undefined && now.getTime() - failed < REQUEST_RETRY_AFTER_MS && [...dates].some((date) => !answers(stored, date))) {
      errors.push(`ECB ${currency}: rates are not stored yet`);
      return;
    }
    try {
      loaded.set(currency, await extend(client, currency, stored, [...dates], fetchImpl, REQUEST_FETCH_TIMEOUT_MS, now));
      failedAt.delete(currency);
    } catch (error) {
      failedAt.set(currency, now.getTime());
      errors.push(`ECB ${currency}: ${(error as Error).message}`);
    }
  }));
  return { lookup: (currency, date) => lookup(loaded.get(currency)?.rates, currency, date), errors: errors.sort() };
}

/**
 * One date's rate straight from the ECB, for document extraction: it runs
 * while a document is read, outside any page request, and has no store at hand.
 */
export async function fetchEcbRate(currency: string, date: string, fetchImpl: EcbFetch = globalThis.fetch as unknown as EcbFetch): Promise<Rate | null> {
  if (!/^[A-Z]{3}$/.test(currency) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  try {
    return lookup(Object.fromEntries(await fetchRates(currency, shift(date, -LOOKBACK_DAYS), date, fetchImpl, 8_000)), currency, date);
  } catch {
    return null;
  }
}

function lookup(rates: Record<string, number> | undefined, currency: string, date: string): Rate | null {
  if (!rates) return null;
  for (let back = 0; back <= LOOKBACK_DAYS; back += 1) {
    const day = shift(date, -back);
    const rate = rates[day];
    if (rate) return { currency, rate, date: day, source: 'ecb' };
  }
  return null;
}

/**
 * The scheduled refresh. Every stored currency is read again from a few days
 * before its covered range ends up to the latest day the ECB can have
 * published, so requests find each new day's rate already stored; and every
 * (currency, date) in `needs`, the dates the books use, is fetched when the
 * store does not answer it yet, with a wait no request could afford.
 */
export async function refreshEcbRates(client: DynamoDBDocumentClient, options: RateOptions & { needs?: Array<{ currency: string; date: string }> } = {}): Promise<{ currencies: string[]; added: number; errors: string[] }> {
  const fetchImpl = options.fetchImpl || (globalThis.fetch as unknown as EcbFetch);
  const now = options.now || new Date();
  const through = latestPublishableDate(now);
  const stored = new Map<string, StoredRates | null>();
  let ExclusiveStartKey: Record<string, unknown> | undefined;
  do {
    const page = await client.send(new ScanCommand({
      TableName: TABLE_BOOKKEEPING,
      FilterExpression: 'begins_with(PK, :prefix)',
      ExpressionAttributeValues: { ':prefix': 'ECB_RATES#' },
      ExclusiveStartKey,
    }));
    for (const { PK: _pk, SK: _sk, ...item } of page.Items || []) stored.set(String(item.currency), item as StoredRates);
    ExclusiveStartKey = page.LastEvaluatedKey;
  } while (ExclusiveStartKey);
  const wanted = new Map<string, string[]>();
  for (const { currency, date } of options.needs || []) {
    if (currency === 'EUR' || !/^[A-Z]{3}$/.test(currency) || !/^\d{4}-\d{2}-\d{2}$/.test(date)) continue;
    wanted.set(currency, [...(wanted.get(currency) || []), earlier(date, through)]);
    if (!stored.has(currency)) stored.set(currency, null);
  }
  const errors: string[] = [];
  let added = 0;
  const count = (record: StoredRates | null) => Object.keys(record?.rates || {}).length;
  await Promise.all([...stored].map(async ([currency, record]) => {
    try {
      // Earlier dates the books use first (a new currency: everything), then
      // the last days again, always: a rate published late still arrives.
      const dates = (wanted.get(currency) || []).filter((date) => !record || date <= record.coveredThrough);
      const backfilled = await extend(client, currency, record, dates, fetchImpl, REFRESH_FETCH_TIMEOUT_MS, now);
      const from = shift(earlier(backfilled ? backfilled.coveredThrough : through, through), -REFRESH_OVERLAP_DAYS);
      const filled = await storeRates(client, currency, await fetchRates(currency, from, through, fetchImpl, REFRESH_FETCH_TIMEOUT_MS), from, through, now);
      added += count(filled) - count(record);
      failedAt.delete(currency);
    } catch (error) {
      errors.push(`ECB ${currency}: ${(error as Error).message}`);
    }
  }));
  return { currencies: [...stored.keys()].sort(), added, errors: errors.sort() };
}

/** Forget which request-time fetches failed, for tests. */
export function resetEcbRetryForTests() {
  failedAt.clear();
}

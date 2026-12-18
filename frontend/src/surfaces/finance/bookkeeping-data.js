// The Bookkeeping page's data layer: what the page has read stays in memory
// for the session, so returning to a month shows it at once.
//
// A page mount opens a handle. Its first read of an address answers from
// memory when the address was read before, and asks the server again in the
// background; when an answer differs from what was shown, the page is told
// once and redraws in place. Any later read of the same address by that mount
// goes to the server, so a read after a write is never an old answer.
//
// Writes made by any finance page pass through `observeBookkeepingWrites`: a
// saved transaction, review state or invoice is put into memory from the
// write's own response, and everything else in memory is marked as possibly
// changed. Memory belongs to one signed-in user and is dropped on sign-out.

// The reads of the month page. Downloads, signed links, suggestions and
// generated reports are never kept.
const KEPT = [
  /^\/api\/bookkeeping\/(?:transactions|invoices|documents|links|accounts|reports)$/,
  /^\/api\/bookkeeping\/review\?periods?=[0-9,%C-]+$/,
  /^\/api\/finance\/summary\?year=\d{4}$/,
  /^\/api\/reconcile\/months\/\d{4}-\d{2}$/,
  /^\/api\/reconcile\/statements\/[A-Za-z0-9._:%-]+$/,
];
const WRITES = /^\/api\/(?:bookkeeping|reconcile|finance)(?:\/|$)/;
const TRANSACTIONS = "/api/bookkeeping/transactions";
const INVOICES = "/api/bookkeeping/invoices";
// An answer this recent is not asked for again: the redraw after a background
// refresh reads every address a second time.
const FRESH_MS = 10_000;

let owner = "";
let epoch = 0;
const kept = new Map();
const inFlight = new Map();

/** Drop everything in memory: sign-out, or another user signing in. */
export function forgetBookkeepingData() {
  epoch += 1;
  kept.clear();
  inFlight.clear();
}

/** Memory belongs to one signed-in user. */
export function bindBookkeepingData(userId) {
  const next = String(userId || "");
  // What was read before the identity answered was read by the same session.
  if (owner && next !== owner) forgetBookkeepingData();
  owner = next;
}

function addressOf(url) {
  const text = String(url || "");
  const at = text.indexOf("/api/");
  return at < 0 ? "" : text.slice(at);
}

function keptAddress(url, options) {
  if (options?.method && String(options.method).toUpperCase() !== "GET") return "";
  const address = addressOf(url);
  return KEPT.some((pattern) => pattern.test(address)) ? address : "";
}

function load(request, url, options, address) {
  let loading = inFlight.get(address);
  if (!loading) {
    const startedIn = epoch;
    loading = Promise.resolve()
      .then(() => request(url, options))
      .then((value) => {
        if (startedIn === epoch) kept.set(address, { value, at: Date.now() });
        return value;
      })
      .finally(() => {
        if (inFlight.get(address) === loading) inFlight.delete(address);
      });
    inFlight.set(address, loading);
  }
  return loading;
}

// When an answer was computed is not part of what it says.
const comparable = (value) => JSON.stringify(value, (key, field) => (key === "generatedAt" ? undefined : field));

const itemsOf = (address) => {
  const items = kept.get(address)?.value?.items;
  return Array.isArray(items) ? items : null;
};

function upsert(address, record) {
  const items = itemsOf(address);
  if (!items || !record?.id) return false;
  const at = items.findIndex((item) => item?.id === record.id);
  // The list is a new array: a page holding the old one keeps what it drew.
  kept.get(address).value = {
    ...kept.get(address).value,
    items: at < 0 ? [record, ...items] : items.map((item, index) => (index === at ? record : item)),
  };
  return true;
}

function keepReviewState(state) {
  if (!state?.period) return;
  for (const [address, entry] of kept) {
    if (!address.startsWith("/api/bookkeeping/review?")) continue;
    if (address.endsWith(`?period=${state.period}`)) entry.value = state;
    else if (Array.isArray(entry.value?.items) && entry.value.items.some((item) => item.period === state.period)) {
      entry.value = { ...entry.value, items: entry.value.items.map((item) => (item.period === state.period ? state : item)) };
    }
  }
}

/**
 * A write changed the books. What its response carries goes into memory, the
 * rest may have changed: it is still shown on the next visit, and read again.
 */
function noteWrite(request, address, method, result) {
  for (const entry of kept.values()) entry.at = 0;
  const transaction = address.match(/^\/api\/bookkeeping\/transactions(?:\/([^/?]+)(?:\/classification)?)?$/);
  if (transaction && method !== "DELETE" && result?.id && result.transactionDate) upsert(TRANSACTIONS, result);
  if (/^\/api\/bookkeeping\/review\/(?:mark|undo)$/.test(address)) keepReviewState(result?.state);
  const invoice = address.startsWith(`${INVOICES}/`);
  if (invoice && result?.id && result.status) upsert(INVOICES, result);
  // A verified invoice or a booked statement line becomes a transaction on
  // the server: have the ledger in memory again before the person is back on the month.
  if ((invoice || address.startsWith("/api/reconcile/")) && kept.has(TRANSACTIONS)) load(request, TRANSACTIONS, undefined, TRANSACTIONS).catch(() => {});
}

const OBSERVED = Symbol("bookkeeping writes observed");

/** `request`, with every successful finance write noted in memory. Wrapping twice observes once. */
export function observeBookkeepingWrites(request) {
  if (request[OBSERVED]) return request;
  const observed = async (url, options) => {
    const method = String(options?.method || "GET").toUpperCase();
    const result = await request(url, options);
    const address = addressOf(url);
    if (method !== "GET" && WRITES.test(address)) noteWrite(request, address.split("?")[0], method, result);
    return result;
  };
  observed[OBSERVED] = true;
  return observed;
}

/**
 * One page mount's reads. `request` is the page's ordinary request function;
 * `onRefreshed` is called once after the background reads of this mount have
 * all answered, when any answer differs from what the mount was given.
 */
export function openBookkeepingData(request, { now = () => Date.now(), tick = (run) => setTimeout(run, 0) } = {}) {
  const observed = observeBookkeepingWrites(request);
  const given = new Set();
  let refreshing = 0;
  let differs = false;
  let onRefreshed = null;

  function refreshed() {
    refreshing -= 1;
    if (refreshing || !differs) return;
    differs = false;
    onRefreshed?.();
  }

  function read(url, options) {
    const address = keptAddress(url, options);
    if (!address) return observed(url, options);
    const entry = kept.get(address);
    if (entry && now() - entry.at < FRESH_MS) {
      given.add(address);
      return Promise.resolve(entry.value);
    }
    if (!entry || given.has(address)) {
      given.add(address);
      return load(request, url, options, address);
    }
    given.add(address);
    const shown = comparable(entry.value);
    refreshing += 1;
    load(request, url, options, address)
      .then((value) => { if (comparable(value) !== shown) differs = true; }, () => {})
      .then(refreshed);
    return Promise.resolve(entry.value);
  }

  /**
   * The value of `first` when it and `others` have answered by the end of this
   * turn (they came from memory), else undefined: what is already known is
   * drawn together with the table, and nothing waits for the network.
   */
  function known(first, ...others) {
    const all = Promise.all([first, ...others.filter(Boolean)]).then(([value]) => value);
    all.catch(() => {});
    return Promise.race([all, new Promise((resolve) => tick(() => resolve(undefined)))]);
  }

  return {
    request: read,
    known,
    /** Whether an earlier read of `url` is in memory, so the page can skip its loading state. */
    has: (url) => kept.has(keptAddress(url)),
    onRefreshed(listener) { onRefreshed = listener; },
  };
}

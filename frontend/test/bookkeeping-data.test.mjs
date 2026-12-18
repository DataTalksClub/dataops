import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import {
  bindBookkeepingData,
  forgetBookkeepingData,
  observeBookkeepingWrites,
  openBookkeepingData,
} from "../src/surfaces/finance/bookkeeping-data.js";

const TRANSACTIONS = "/api/bookkeeping/transactions";
const INVOICES = "/api/bookkeeping/invoices";
const REVIEW = "/api/bookkeeping/review?period=2026-11";
const tx = (id, extra = {}) => ({ id, transactionDate: "2026-11-03", counterparty: `Synthetic ${id}`, amount: "10.00", currency: "EUR", ...extra });
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A server whose answers the test sets; `hold` keeps an address unanswered until released. */
function server(initial) {
  const answers = { ...initial };
  const calls = [];
  const held = new Map();
  const request = async (url, options = {}) => {
    const method = String(options.method || "GET").toUpperCase();
    calls.push(`${method} ${url}`);
    if (held.has(url)) await held.get(url).promise;
    const answer = answers[`${method} ${url}`] ?? answers[url];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new Error(`Unexpected request: ${method} ${url}`);
    return structuredClone(typeof answer === "function" ? answer(options) : answer);
  };
  return {
    request, calls, answers,
    hold(url) { let release; const promise = new Promise((resolve) => { release = resolve; }); held.set(url, { promise, release }); },
    release(url) { held.get(url).release(); held.delete(url); },
    count: (line) => calls.filter((call) => call === line).length,
  };
}

/** A clock the test moves, so "recent" is exact. */
function clock() {
  const real = Date.now;
  let offset = 0;
  Date.now = () => real() + offset;
  return { advance(ms) { offset += ms; }, restore() { Date.now = real; } };
}

beforeEach(() => {
  forgetBookkeepingData();
  bindBookkeepingData("");
});

test("a first visit reads from the server; a return visit answers from memory at once and reads again behind it", async () => {
  const time = clock();
  try {
    const api = server({ [TRANSACTIONS]: { items: [tx("a")] } });
    const first = openBookkeepingData(api.request);
    assert.equal(first.has(TRANSACTIONS), false);
    assert.deepEqual((await first.request(TRANSACTIONS)).items.map((item) => item.id), ["a"]);
    assert.equal(api.count(`GET ${TRANSACTIONS}`), 1);

    time.advance(60_000);
    api.answers[TRANSACTIONS] = { items: [tx("a"), tx("b")] };
    api.hold(TRANSACTIONS);
    const back = openBookkeepingData(api.request);
    let refreshed = 0;
    back.onRefreshed(() => { refreshed += 1; });
    assert.equal(back.has(TRANSACTIONS), true);
    // The server has not answered, and the page already has the month.
    const shown = await back.request(TRANSACTIONS);
    assert.deepEqual(shown.items.map((item) => item.id), ["a"]);
    assert.equal(api.count(`GET ${TRANSACTIONS}`), 2, "the background read started");
    assert.equal(refreshed, 0);

    api.release(TRANSACTIONS);
    await settle();
    assert.equal(refreshed, 1, "the answer differs from what was shown: the page is told once");
    // The redraw reads again and gets the new answer without another request.
    assert.deepEqual((await back.request(TRANSACTIONS)).items.map((item) => item.id), ["a", "b"]);
    assert.equal(api.count(`GET ${TRANSACTIONS}`), 2);
  } finally {
    time.restore();
  }
});

test("an unchanged background answer does not redraw the page, and several changed ones redraw it once", async () => {
  const time = clock();
  try {
    const api = server({ [TRANSACTIONS]: { items: [tx("a")] }, [INVOICES]: { items: [] }, [REVIEW]: { period: "2026-11", rows: [] } });
    const first = openBookkeepingData(api.request);
    await Promise.all([first.request(TRANSACTIONS), first.request(INVOICES), first.request(REVIEW)]);

    time.advance(60_000);
    const same = openBookkeepingData(api.request);
    let sameRefreshed = 0;
    same.onRefreshed(() => { sameRefreshed += 1; });
    await Promise.all([same.request(TRANSACTIONS), same.request(INVOICES), same.request(REVIEW)]);
    await settle();
    assert.equal(sameRefreshed, 0);

    time.advance(60_000);
    api.answers[TRANSACTIONS] = { items: [tx("a", { category: "Hosting" })] };
    api.answers[REVIEW] = { period: "2026-11", rows: [{ id: "a", review: "pending" }] };
    const changed = openBookkeepingData(api.request);
    let changedRefreshed = 0;
    changed.onRefreshed(() => { changedRefreshed += 1; });
    await Promise.all([changed.request(TRANSACTIONS), changed.request(INVOICES), changed.request(REVIEW)]);
    await settle();
    assert.equal(changedRefreshed, 1);
  } finally {
    time.restore();
  }
});

test("reads of one address made together share one request", async () => {
  const api = server({ "/api/reconcile/months/2026-11": { period: "2026-11", rows: [] } });
  const data = openBookkeepingData(api.request);
  const [one, two] = await Promise.all([data.request("/api/reconcile/months/2026-11"), data.request("/api/reconcile/months/2026-11")]);
  assert.deepEqual(one, two);
  assert.equal(api.count("GET /api/reconcile/months/2026-11"), 1);
});

test("after a write the same page reads from the server again, never an older answer", async () => {
  const api = server({
    [TRANSACTIONS]: { items: [tx("a")] },
    "/api/bookkeeping/documents": { items: [] },
    "POST /api/bookkeeping/documents/prepare": { document: { id: "doc-1" } },
  });
  const data = openBookkeepingData(api.request);
  await data.request("/api/bookkeeping/documents");
  api.answers["/api/bookkeeping/documents"] = { items: [{ id: "doc-1" }] };
  await data.request("/api/bookkeeping/documents/prepare", { method: "POST", body: "{}" });
  assert.deepEqual((await data.request("/api/bookkeeping/documents")).items, [{ id: "doc-1" }]);
  assert.equal(api.count("GET /api/bookkeeping/documents"), 2);
});

test("a saved transaction is in memory from the write's own response: the month shows it on return without waiting", async () => {
  const time = clock();
  try {
    const api = server({
      [TRANSACTIONS]: { items: [tx("a"), tx("b")] },
      "PUT /api/bookkeeping/transactions/b": tx("b", { description: "Edited on its record page" }),
      "PUT /api/bookkeeping/transactions/a/classification": tx("a", { category: "Hosting" }),
    });
    await openBookkeepingData(api.request).request(TRANSACTIONS);
    // A record page is another surface: its writes pass through the same observer.
    const recordPage = observeBookkeepingWrites(api.request);
    await recordPage("/api/bookkeeping/transactions/b", { method: "PUT", body: "{}" });
    await recordPage("/api/bookkeeping/transactions/a/classification", { method: "PUT", body: "{}" });

    time.advance(60_000);
    api.hold(TRANSACTIONS);
    const back = openBookkeepingData(api.request);
    const shown = await back.request(TRANSACTIONS);
    assert.equal(shown.items.find((item) => item.id === "b").description, "Edited on its record page");
    assert.equal(shown.items.find((item) => item.id === "a").category, "Hosting");
    assert.deepEqual(shown.items.map((item) => item.id), ["a", "b"], "the order of the list is kept");
    api.release(TRANSACTIONS);
  } finally {
    time.restore();
  }
});

test("a new transaction joins the list in memory, and a refused write changes nothing", async () => {
  const api = server({
    [TRANSACTIONS]: { items: [tx("a")] },
    "POST /api/bookkeeping/transactions": tx("new"),
    "PUT /api/bookkeeping/transactions/a": new Error("Transaction is voided or changed; reload and retry"),
  });
  await openBookkeepingData(api.request).request(TRANSACTIONS);
  const write = observeBookkeepingWrites(api.request);
  await assert.rejects(() => write("/api/bookkeeping/transactions/a", { method: "PUT", body: "{}" }));
  await write(TRANSACTIONS, { method: "POST", body: "{}" });
  api.hold(TRANSACTIONS);
  const shown = await openBookkeepingData(api.request).request(TRANSACTIONS);
  assert.deepEqual(shown.items.map((item) => item.id), ["new", "a"]);
  api.release(TRANSACTIONS);
});

test("marking rows reviewed puts the month's new review state in memory", async () => {
  const api = server({
    [REVIEW]: { period: "2026-11", pending: 1, rows: [{ id: "a", review: "pending" }] },
    "/api/bookkeeping/review?periods=2026-10%2C2026-11": { items: [{ period: "2026-10", rows: [] }, { period: "2026-11", pending: 1, rows: [{ id: "a", review: "pending" }] }] },
    "POST /api/bookkeeping/review/mark": { period: "2026-11", changed: 1, state: { period: "2026-11", pending: 0, rows: [{ id: "a", review: "reviewed" }] } },
  });
  const first = openBookkeepingData(api.request);
  await first.request(REVIEW);
  await first.request("/api/bookkeeping/review?periods=2026-10%2C2026-11");
  await first.request("/api/bookkeeping/review/mark", { method: "POST", body: "{}" });

  api.hold(REVIEW);
  api.hold("/api/bookkeeping/review?periods=2026-10%2C2026-11");
  const back = openBookkeepingData(api.request);
  assert.equal((await back.request(REVIEW)).rows[0].review, "reviewed");
  const several = await back.request("/api/bookkeeping/review?periods=2026-10%2C2026-11");
  assert.equal(several.items.find((state) => state.period === "2026-11").rows[0].review, "reviewed");
  api.release(REVIEW);
  api.release("/api/bookkeeping/review?periods=2026-10%2C2026-11");
});

test("verifying an invoice updates the draft in memory and reads the ledger again before the person is back", async () => {
  const id = "a".repeat(64);
  const api = server({
    [TRANSACTIONS]: { items: [tx("a")] },
    [INVOICES]: { items: [{ id, status: "pending", fields: { counterparty: "Synthetic Vendor" } }] },
    [`POST ${INVOICES}/${id}/verify`]: { id, status: "confirmed", fields: { counterparty: "Synthetic Vendor" } },
  });
  const month = openBookkeepingData(api.request);
  await Promise.all([month.request(TRANSACTIONS), month.request(INVOICES)]);

  // The server books the verified invoice as a transaction.
  api.answers[TRANSACTIONS] = { items: [tx("from-invoice", { invoiceId: id }), tx("a")] };
  const invoicePage = observeBookkeepingWrites(api.request);
  await invoicePage(`${INVOICES}/${id}/verify`, { method: "POST", body: "{}" });
  await settle();
  assert.equal(api.count(`GET ${TRANSACTIONS}`), 2, "the ledger was read again right after the write");

  api.hold(TRANSACTIONS);
  api.hold(INVOICES);
  const back = openBookkeepingData(api.request);
  assert.equal((await back.request(INVOICES)).items[0].status, "confirmed");
  assert.deepEqual((await back.request(TRANSACTIONS)).items.map((item) => item.id), ["from-invoice", "a"]);
  api.release(TRANSACTIONS);
  api.release(INVOICES);
});

test("downloads, suggestions, generated reports and writes are never answered from memory", async () => {
  const api = server({
    "/api/bookkeeping/documents/doc-1/download": () => ({ url: `signed-${api.calls.length}` }),
    "/api/bookkeeping/transactions/a/suggestions": { items: [] },
    "/api/bookkeeping/reports/accountant?period=2026-11&format=csv": { content: "csv" },
    "/api/bookkeeping/invoices/readiness": { ready: true },
    "/api/users": { items: [] },
  });
  for (const mount of [1, 2]) {
    const data = openBookkeepingData(api.request);
    for (const url of Object.keys(api.answers)) {
      assert.equal(data.has(url), false);
      await data.request(url);
      assert.equal(api.count(`GET ${url}`), mount, url);
    }
  }
});

test("memory is one user's: sign-out and another user drop it, and an answer still on its way is not kept", async () => {
  const api = server({ [TRANSACTIONS]: { items: [tx("private")] }, [INVOICES]: { items: [] } });
  bindBookkeepingData("user-1");
  await openBookkeepingData(api.request).request(TRANSACTIONS);
  bindBookkeepingData("user-1");
  assert.equal(openBookkeepingData(api.request).has(TRANSACTIONS), true, "the same user keeps the memory");

  bindBookkeepingData("user-2");
  assert.equal(openBookkeepingData(api.request).has(TRANSACTIONS), false);

  api.hold(INVOICES);
  const pending = openBookkeepingData(api.request).request(INVOICES);
  forgetBookkeepingData();
  api.release(INVOICES);
  await pending;
  assert.equal(openBookkeepingData(api.request).has(INVOICES), false, "an answer from before sign-out is not kept after it");
});

test("a failed first read is an error and is not kept; a failed background read keeps what is shown", async () => {
  const time = clock();
  try {
    const api = server({ [TRANSACTIONS]: new Error("HTTP 503") });
    const first = openBookkeepingData(api.request);
    await assert.rejects(() => first.request(TRANSACTIONS), /503/);
    assert.equal(first.has(TRANSACTIONS), false);

    api.answers[TRANSACTIONS] = { items: [tx("a")] };
    await openBookkeepingData(api.request).request(TRANSACTIONS);
    time.advance(60_000);
    api.answers[TRANSACTIONS] = new Error("HTTP 503");
    const back = openBookkeepingData(api.request);
    let refreshed = 0;
    back.onRefreshed(() => { refreshed += 1; });
    assert.deepEqual((await back.request(TRANSACTIONS)).items.map((item) => item.id), ["a"]);
    await settle();
    assert.equal(refreshed, 0);
    assert.equal(back.has(TRANSACTIONS), true);
  } finally {
    time.restore();
  }
});

test("known() gives what memory already answered and never waits for the network", async () => {
  const api = server({ [TRANSACTIONS]: { items: [tx("a")] }, [INVOICES]: { items: [] } });
  const first = openBookkeepingData(api.request);
  api.hold(INVOICES);
  const slow = first.request(INVOICES);
  assert.equal(await first.known(slow), undefined, "an unanswered read is not waited for");
  api.release(INVOICES);
  await slow;
  await first.request(TRANSACTIONS);

  const back = openBookkeepingData(api.request);
  const fromMemory = back.request(TRANSACTIONS);
  assert.deepEqual((await back.known(fromMemory, back.request(INVOICES), null)).items.map((item) => item.id), ["a"]);
  api.hold(INVOICES);
  const other = openBookkeepingData(api.request, { now: () => Date.now() + 60_000 });
  assert.deepEqual((await other.known(other.request(TRANSACTIONS))).items.map((item) => item.id), ["a"]);
  api.release(INVOICES);
});

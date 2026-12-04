import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

const ID = "a".repeat(64);
const item = { id: ID, name: "Synthetic laptop", status: "awaiting-delivery", acquisitionDate: "2026-03-01", amountEur: "2000.00", currency: "EUR" };

test("inventory list filters by status and prints short ids", async () => {
  fakePortal({ "GET /api/bookkeeping/inventory": { items: [item, { ...item, id: "b".repeat(64), status: "in-use", name: "Other" }] } });
  const io = captureIo();
  assert.equal(await run(["inventory", "list", "--status", "awaiting-delivery"], io), 0);
  assert.match(io.text(), /aaaaaaaaaaaa +awaiting-delivery .*Synthetic laptop/);
  assert.doesNotMatch(io.text(), /Other/);
});

test("inventory set previews, then marks an item received on --apply", async () => {
  const portal = fakePortal({
    "GET /api/bookkeeping/inventory": { items: [item] },
    [`PUT /api/bookkeeping/inventory/${ID}`]: (call) => ({ ...item, status: "in-use", receivedDate: call.body.receivedDate }),
  });
  let io = captureIo();
  assert.equal(await run(["inventory", "set", "aaaaaaaaaaaa", "--received", "--received-date", "2026-04-02"], io), 0);
  assert.match(io.text(), /dry-run: would update/);
  assert.equal(portal.some((call) => call.method === "PUT"), false);
  io = captureIo();
  assert.equal(await run(["inventory", "set", "aaaaaaaaaaaa", "--received", "--received-date", "2026-04-02", "--apply", "--json"], io), 0);
  const put = portal.find((call) => call.method === "PUT");
  assert.deepEqual(put.body, { delivery: "received", receivedDate: "2026-04-02" });
  assert.equal(io.json().item.status, "in-use");
});

test("inventory add can record an item as awaiting delivery", async () => {
  const portal = fakePortal({ "POST /api/bookkeeping/inventory/items": (call) => ({ ...item, ...call.body }) });
  const io = captureIo();
  assert.equal(await run(["inventory", "add", "--transaction", "tx-1", "--allocation", "row-1", "--name", "Synthetic laptop", "--type", "computer", "--awaiting-delivery", "--apply"], io), 0);
  assert.deepEqual(portal[0].body, { transactionId: "tx-1", allocationId: "row-1", name: "Synthetic laptop", type: "computer", awaitingDelivery: true });
});

test("inventory set rejects conflicting or empty edits", async () => {
  fakePortal({ "GET /api/bookkeeping/inventory": { items: [item] } });
  for (const argv of [["inventory", "set", "aaaa", "--received", "--awaiting-delivery"], ["inventory", "set", "aaaa"], ["inventory", "set", "aaaa", "--type", "car"]]) {
    const io = captureIo();
    assert.notEqual(await run(argv, io), 0);
  }
});

test("inventory remove deletes only with --apply", async () => {
  const portal = fakePortal({
    "GET /api/bookkeeping/inventory": { items: [item] },
    [`DELETE /api/bookkeeping/inventory/${ID}`]: () => new Response(null, { status: 204 }),
  });
  let io = captureIo();
  assert.equal(await run(["inventory", "remove", "aaaa"], io), 0);
  assert.equal(portal.some((call) => call.method === "DELETE"), false);
  io = captureIo();
  assert.equal(await run(["inventory", "remove", "aaaa", "--apply"], io), 0);
  assert.equal(portal.some((call) => call.method === "DELETE"), true);
});

test("bookkeeping allocations reads, previews and replaces rows with the concurrency guard", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "alloc-"));
  const file = path.join(dir, "rows.json");
  writeFileSync(file, JSON.stringify([{ documentId: "doc-1", counterparty: "Synthetic Shop", description: "Synthetic laptop" }]));
  const route = "/api/bookkeeping/transactions/tx-1/allocations";
  const portal = fakePortal({
    [`GET ${route}`]: { transactionId: "tx-1", updatedAt: "2026-03-01T00:00:00Z", allocations: [{ id: "x" }, { id: "y" }], links: [] },
    [`PUT ${route}`]: { id: "tx-1" },
    [`DELETE ${route}`]: { id: "tx-1" },
  });
  let io = captureIo();
  assert.equal(await run(["bookkeeping", "allocations", "tx-1"], io), 0);
  assert.match(io.text(), /"allocations"/);
  io = captureIo();
  assert.equal(await run(["bookkeeping", "allocations", "tx-1", "--file", file, "--reason", "collapse duplicates"], io), 0);
  assert.match(io.text(), /dry-run: would replace 2 with 1/);
  assert.equal(portal.some((call) => call.method === "PUT"), false);
  io = captureIo();
  assert.notEqual(await run(["bookkeeping", "allocations", "tx-1", "--file", file], io), 0);
  io = captureIo();
  assert.equal(await run(["bookkeeping", "allocations", "tx-1", "--file", file, "--reason", "collapse duplicates", "--apply"], io), 0);
  const put = portal.find((call) => call.method === "PUT");
  assert.equal(put.body.expectedUpdatedAt, "2026-03-01T00:00:00Z");
  assert.equal(put.body.reason, "collapse duplicates");
  io = captureIo();
  assert.equal(await run(["bookkeeping", "allocations", "tx-1", "--clear", "--reason", "wrong rows", "--apply"], io), 0);
  assert.equal(portal.find((call) => call.method === "DELETE").body.reason, "wrong rows");
});

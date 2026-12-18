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

test("inventory list counts only what is in the inventory and numbers the units of one purchase", async () => {
  const unit = (id, unitNo, extra = {}) => ({ ...item, id: id.repeat(64), name: "Synthetic desk lamp", amountEur: "50.00", status: "in-use", unit: unitNo, units: 2, ...extra });
  fakePortal({ "GET /api/bookkeeping/inventory": { items: [
    unit("c", 1),
    unit("d", 2, { status: "cancelled" }),
    { ...item, id: "e".repeat(64), status: "returned", name: "Synthetic chair", credit: { state: "booked" } },
    item,
  ] } });
  const io = captureIo();
  assert.equal(await run(["inventory", "list"], io), 0);
  assert.match(io.text(), /cccccccccccc +in-use .*Synthetic desk lamp \(1 of 2\)/);
  assert.match(io.text(), /dddddddddddd +cancelled .*Synthetic desk lamp \(2 of 2\) \[awaiting credit note\]/);
  assert.match(io.text(), /eeeeeeeeeeee +returned .*Synthetic chair \[credited\]/);
  assert.match(io.text(), /In inventory: 2 items, 2050\.00 EUR/);
});

test("inventory add passes the quantity of a several-unit purchase", async () => {
  const portal = fakePortal({ "POST /api/bookkeeping/inventory/items": () => ({ items: [item, item] }) });
  const io = captureIo();
  assert.equal(await run(["inventory", "add", "--transaction", "tx-1", "--name", "Synthetic laptop", "--quantity", "2", "--apply"], io), 0);
  assert.deepEqual(portal[0].body, { transactionId: "tx-1", name: "Synthetic laptop", quantity: 2 });
  for (const quantity of ["0", "51", "two"])
    assert.notEqual(await run(["inventory", "add", "--transaction", "tx-1", "--quantity", quantity], captureIo()), 0);
});

test("inventory cancel records the cancellation for every named item, only with --apply", async () => {
  const other = { ...item, id: "b".repeat(64) };
  const portal = fakePortal({
    "GET /api/bookkeeping/inventory": { items: [item, other] },
    [`PUT /api/bookkeeping/inventory/${ID}`]: () => ({ ...item, status: "cancelled" }),
    [`PUT /api/bookkeeping/inventory/${other.id}`]: () => ({ ...other, status: "cancelled" }),
  });
  let io = captureIo();
  assert.equal(await run(["inventory", "cancel", "aaaa", "bbbb", "--date", "2026-04-02"], io), 0);
  assert.match(io.text(), /dry-run: would cancel aaaaaaaaaaaa/);
  assert.equal(portal.some((call) => call.method === "PUT"), false);
  io = captureIo();
  assert.equal(await run(["inventory", "cancel", "aaaa", "bbbb", "--date", "2026-04-02", "--apply", "--json"], io), 0);
  const puts = portal.filter((call) => call.method === "PUT");
  assert.equal(puts.length, 2);
  assert.deepEqual(puts[0].body, { disposal: { kind: "cancelled", date: "2026-04-02" } });
  assert.notEqual(await run(["inventory", "cancel", "aaaa", "--date", "soon"], captureIo()), 0);
  assert.notEqual(await run(["inventory", "cancel"], captureIo()), 0);
});

test("inventory credit links and unlinks a credit note, and lists the suggested matches", async () => {
  const portal = fakePortal({
    "GET /api/bookkeeping/inventory": { items: [item] },
    [`PUT /api/bookkeeping/inventory/${ID}`]: (call) => ({ ...item, status: "cancelled", ...call.body }),
    "GET /api/bookkeeping/inventory/credit-note-matches": { matches: [
      { creditNote: { ref: "f".repeat(64), state: "in-review", date: "2026-04-05", amountEur: "2000.00", counterparty: "Synthetic Shop" }, itemIds: [ID] },
    ] },
  });
  let io = captureIo();
  assert.equal(await run(["inventory", "credit-matches"], io), 0);
  assert.match(io.text(), /f{64} +in-review +2026-04-05 +2000\.00 EUR +Synthetic Shop +-> +aaaaaaaaaaaa/);
  io = captureIo();
  assert.equal(await run(["inventory", "credit", "aaaa", "--credit-note", "f".repeat(64), "--apply"], io), 0);
  assert.deepEqual(portal.find((call) => call.method === "PUT").body, { creditNote: "f".repeat(64) });
  io = captureIo();
  assert.equal(await run(["inventory", "credit", "aaaa", "--clear", "--apply"], io), 0);
  assert.deepEqual(portal.filter((call) => call.method === "PUT")[1].body, { creditNote: null });
  assert.notEqual(await run(["inventory", "credit", "aaaa"], captureIo()), 0);
  assert.notEqual(await run(["inventory", "credit", "aaaa", "--credit-note", "x", "--clear"], captureIo()), 0);
});

test("inventory photo stores an image, refuses other files and removes the photo", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "inventory-photo-"));
  const png = path.join(dir, "front.png");
  writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));
  const heic = path.join(dir, "front.heic");
  writeFileSync(heic, "not accepted");
  const portal = fakePortal({
    "GET /api/bookkeeping/inventory": { items: [item] },
    [`PUT /api/bookkeeping/inventory/${ID}/photo`]: () => ({ ...item, photo: { contentType: "image/png" } }),
    [`DELETE /api/bookkeeping/inventory/${ID}/photo`]: () => item,
  });
  let io = captureIo();
  assert.equal(await run(["inventory", "photo", "aaaa", "--file", png], io), 0);
  assert.match(io.text(), /dry-run: would store a image\/png photo \(11 bytes\)/);
  assert.equal(portal.some((call) => call.method === "PUT"), false);
  assert.equal(await run(["inventory", "photo", "aaaa", "--file", png, "--apply"], captureIo()), 0);
  const put = portal.find((call) => call.method === "PUT");
  assert.equal(put.body.contentType, "image/png");
  assert.equal(Buffer.from(put.body.contentBase64, "base64").length, 11);
  assert.notEqual(await run(["inventory", "photo", "aaaa", "--file", heic], captureIo()), 0);
  assert.notEqual(await run(["inventory", "photo", "aaaa"], captureIo()), 0);
  assert.equal(await run(["inventory", "photo", "aaaa", "--remove", "--apply"], captureIo()), 0);
  assert.equal(portal.some((call) => call.method === "DELETE"), true);
});

test("inventory split-units reports counts and applies only with --apply", async () => {
  const portal = fakePortal({ "POST /api/bookkeeping/inventory/split-units": (call) => ({ items: 1, units: 2, applied: call.body.apply }) });
  let io = captureIo();
  assert.equal(await run(["inventory", "split-units"], io), 0);
  assert.match(io.text(), /dry-run: would split 1 item into 2 units/);
  assert.deepEqual(portal[0].body, { apply: false });
  io = captureIo();
  assert.equal(await run(["inventory", "split-units", "--apply"], io), 0);
  assert.match(io.text(), /apply: split 1 item into 2 units/);
});

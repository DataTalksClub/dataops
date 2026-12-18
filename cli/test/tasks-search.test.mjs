import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

afterEach(() => { globalThis.fetch = realFetch; });

const RESULT = {
  tasks: [
    { id: "aaaaaaaa-1111", description: "Invented sponsor follow-up", status: "todo", date: "2043-02-03", cardId: "card-1" },
    { id: "bbbbbbbb-2222", description: "Invented sponsor invoice", status: "done", date: "2043-01-15" },
  ],
  total: 5,
};

test("search joins the query words and prints matches with the total", async () => {
  const calls = fakePortal({ "GET /api/tasks/search": RESULT });
  const io = captureIo();
  assert.equal(await run(["tasks", "search", "invented", "sponsor", "--limit", "2"], io), 0);
  assert.deepEqual(calls[0].query, { q: "invented sponsor", limit: "2" });
  const text = io.text();
  assert.match(text, /aaaaaaaa\s+todo\s+2043-02-03\s+Invented sponsor follow-up/);
  assert.match(text, /bbbbbbbb\s+done\s+2043-01-15\s+Invented sponsor invoice/);
  assert.match(text, /5 matches, first 2 shown\./);
});

test("search --json returns the portal payload; empty and bad input are handled", async () => {
  fakePortal({ "GET /api/tasks/search": { tasks: [], total: 0 } });
  const io = captureIo();
  assert.equal(await run(["tasks", "search", "nothing", "--json"], io), 0);
  assert.deepEqual(io.json(), { tasks: [], total: 0 });
  const empty = captureIo();
  assert.equal(await run(["tasks", "search", "nothing"], empty), 0);
  assert.match(empty.text(), /No Tasks match "nothing"\./);
  assert.equal(await run(["tasks", "search"], captureIo()), 2);
  assert.equal(await run(["tasks", "search", "x", "--limit", "201"], captureIo()), 2);
  assert.equal(await run(["tasks", "search", "x", "--limit", "0"], captureIo()), 2);
});

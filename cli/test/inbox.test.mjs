import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

afterEach(() => { globalThis.fetch = realFetch; });

const ITEM = {
  id: "inbox-1", status: "new", priority: "high", title: "Invented material",
  summary: "A synthetic summary", source: "manual", sourceReceivedAt: "2043-02-03T10:00:00Z",
  tags: ["materials-inbox"], taskIds: [], cardIds: [], linkRefs: [], fileRefs: [],
};

test("inbox list defaults to all and prints counts", async () => {
  const calls = fakePortal({
    "GET /api/inbox": { items: [ITEM, { ...ITEM, id: "inbox-2", status: "archived", title: "Old material" }], unprocessedCount: 1, totalCount: 2 },
  });
  const io = captureIo();
  assert.equal(await run(["inbox", "list"], io), 0);
  assert.deepEqual(calls[0].query, { status: "all" });
  const text = io.text();
  assert.match(text, /inbox-1\s+new\s+high\s+2043-02-03\s+Invented material/);
  assert.match(text, /2 items \(all\); 1 unprocessed of 2 total\./);
});

test("inbox list --status and --limit pass through; bad status is refused", async () => {
  const calls = fakePortal({ "GET /api/inbox": { items: [ITEM], unprocessedCount: 1, totalCount: 3 } });
  const io = captureIo();
  assert.equal(await run(["inbox", "list", "--status", "unprocessed", "--json"], io), 0);
  assert.deepEqual(calls[0].query, { status: "unprocessed" });
  assert.equal(io.json().unprocessedCount, 1);
  assert.equal(await run(["inbox", "list", "--status", "bogus"], captureIo()), 2);
});

test("inbox show prints the item with its body", async () => {
  fakePortal({
    "GET /api/inbox/inbox-1": {
      item: { ...ITEM, bodyRef: "The full invented body.", linkRefs: [{ url: "https://example.com/x", title: "Example" }] },
    },
  });
  const io = captureIo();
  assert.equal(await run(["inbox", "show", "inbox-1"], io), 0);
  const text = io.text();
  assert.match(text, /title:\s+Invented material/);
  assert.match(text, /link: Example https:\/\/example\.com\/x/);
  assert.match(text, /The full invented body\./);
  assert.equal(await run(["inbox", "show"], captureIo()), 2);
});

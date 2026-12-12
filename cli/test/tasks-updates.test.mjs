import assert from "node:assert/strict";
import { test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
delete process.env.DATAOPS_CAPABILITIES;
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

const row = (id, extra = {}) => ({
  id,
  description: `Task ${id}`,
  status: "todo",
  date: "2026-12-12",
  assigneeId: "orin",
  updatedAt: "2026-12-12T14:00:00.000Z",
  ...extra,
});

const feed = (tasks, extra = {}) => ({
  tasks,
  total: tasks.length,
  checkedAt: "2026-12-12T14:00:01.000Z",
  nextSince: tasks.length ? tasks.at(-1).updatedAt : "2026-12-12T10:00:00.000Z",
  ...extra,
});

test("tasks updates polls the feed and prints the chaining command", async () => {
  const calls = fakePortal({
    "GET /api/tasks/updates": feed([row("aaa"), row("bbb")]),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "updates", "--since", "2026-12-12T10:00:00Z", "--owner", "orin"], io), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].route, "/api/tasks/updates");
  assert.equal(calls[0].query.since, "2026-12-12T10:00:00Z");
  assert.equal(calls[0].query.owner, "orin");
  const text = io.text();
  assert.match(text, /Tasks changed after 2026-12-12T10:00:00Z: 2/);
  assert.match(text, /Next poll: dataops tasks updates --since 2026-12-12T14:00:00\.000Z --owner orin/);
  globalThis.fetch = realFetch;
});

test("tasks updates --json returns summaries with nextSince", async () => {
  fakePortal({
    "GET /api/tasks/updates": ({ query }) => {
      assert.equal(query.since, "2026-12-12T10:00:00Z");
      assert.equal(query.status, "todo");
      return feed([row("aaa")]);
    },
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "updates", "--since", "2026-12-12T10:00:00Z", "--status", "todo", "--json"], io), 0);
  const result = JSON.parse(io.text());
  assert.equal(result.view, "updates");
  assert.equal(result.nextSince, "2026-12-12T14:00:00.000Z");
  assert.deepEqual(result.tasks.map((task) => task.id), ["aaa"]);
  globalThis.fetch = realFetch;
});

test("tasks updates requires a valid since instant", async () => {
  const io = captureIo();
  assert.notEqual(await run(["tasks", "updates"], io), 0);
  const bad = captureIo();
  assert.notEqual(await run(["tasks", "updates", "--since", "soon"], bad), 0);
  assert.match(bad.text() + bad.errors.join("\n"), /--since/);
  globalThis.fetch = realFetch;
});

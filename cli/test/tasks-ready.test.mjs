import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
delete process.env.DATAOPS_CAPABILITIES;
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

// A ready row as GET /api/tasks/ready returns it: already selected, filtered and ordered.
const row = (id, extra = {}) => ({
  id,
  description: `Task ${id}`,
  status: "todo",
  version: 2,
  date: "2026-10-20",
  cardId: "card-1",
  assigneeId: "orin",
  assignee: { id: "orin", name: "Orin Vale", role: "admin", active: true },
  mine: true,
  ...extra,
});
const teammateRow = (id, extra = {}) => row(id, {
  assigneeId: "valeria",
  assignee: { id: "valeria", name: "Valeria", role: "operator", active: true },
  mine: false,
  ...extra,
});
const page = (tasks, extra = {}) => ({ tasks, counts: { mine: tasks.filter((t) => t.mine).length, others: tasks.filter((t) => !t.mine).length }, downstream: "complete", ...extra });

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.DATAOPS_TODAY;
});

test("tasks ready makes one scoped read and lists yours first, teammates second", async () => {
  process.env.DATAOPS_TODAY = "2026-10-31";
  const calls = fakePortal({
    "GET /api/tasks/ready": page([
      row("mine-follow-up", { status: "waiting", waitingFor: "Sponsor", followUpAt: "2026-10-30", date: "2026-10-02", downstream: 2 }),
      row("mine-today", { date: "2026-10-31" }),
      teammateRow("theirs-overdue", { date: "2026-10-05" }),
    ]),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready"], io), 0);
  assert.equal(calls.length, 1, "one request: the portal selects, nothing else is fetched");
  assert.equal(calls[0].route, "/api/tasks/ready");

  const text = io.text();
  assert.match(text, /^Ready now: 3 of 3 \(yours 2, teammates 1\)\. Today is 2026-10-31\./);
  assert.ok(text.indexOf("YOURS (2)") < text.indexOf("TEAMMATES (1)"), "yours come first");
  assert.match(text, /follow-up\s+2026-10-30\s+mine-follow-up\s+\+2/);
  assert.match(text, /today\s+2026-10-31\s+mine-today\s{2,}/);
  assert.match(text, /overdue\s+2026-10-05\s+theirs-overdue\s+Valeria/);
  assert.doesNotMatch(text, /blocked/i, "nothing blocked is listed");
});

test("tasks ready forwards owner, capabilities and browser filters as one scoped read", async () => {
  const calls = fakePortal({ "GET /api/tasks/ready": page([]) });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready", "--mine", "--can-do", "gmail,youtube", "--exclude-requires", "luma", "--browser", "headless"], io), 0);
  assert.deepEqual(calls.map((c) => c.route), ["/api/tasks/ready"]);
  assert.deepEqual(calls[0].query, {
    owner: "me", canDo: "gmail,youtube", excludeRequires: "luma", browser: "headless",
  });
});

test("tasks ready follows every page and keeps the whole-list counts", async () => {
  const calls = fakePortal({
    "GET /api/tasks/ready": ({ query }) => (query.cursor
      ? page([teammateRow("theirs-1")], { counts: { mine: 2, others: 1 } })
      : page([row("mine-1"), row("mine-2")], { counts: { mine: 2, others: 1 }, nextCursor: "p2" })),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready", "--all", "--json"], io), 0);
  assert.deepEqual(calls.map((c) => c.query.cursor), [undefined, "p2"]);
  const byDefault = captureIo();
  assert.equal(await run(["tasks", "ready", "--json"], byDefault), 0);
  assert.deepEqual(byDefault.json().tasks.map((t) => t.id), ["mine-1", "mine-2", "theirs-1"], "the default follows every page too");
  const result = io.json();
  assert.deepEqual(result.tasks.map((t) => t.id), ["mine-1", "mine-2", "theirs-1"]);
  assert.deepEqual(result.counts, { mine: 2, others: 1 });
  assert.equal(result.nextCursor, undefined);
});

test("--limit pages by hand: one page, and the next cursor to continue", async () => {
  const calls = fakePortal({
    "GET /api/tasks/ready": page([row("mine-1")], { counts: { mine: 2, others: 0 }, nextCursor: "p2" }),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready", "--limit", "1"], io), 0);
  assert.deepEqual(calls.map((c) => c.query.limit), ["1"]);
  assert.match(io.text(), /More: dataops tasks ready --cursor p2/);
  const json = captureIo();
  assert.equal(await run(["tasks", "ready", "--limit", "1", "--json"], json), 0);
  assert.equal(json.json().nextCursor, "p2");
});

test("tasks ready --json is one compact summary per Task", async () => {
  fakePortal({
    "GET /api/tasks/ready": page([row("a1b2c3d4-0000-4000-8000-000000000001", {
      status: "waiting", waitingFor: "Sponsor", followUpAt: "2026-10-30", date: "2026-10-02",
      requires: ["gmail"], browserRequirement: "headless", downstream: 1,
      prerequisites: [{ id: "p1", description: "Earlier step", status: "done" }],
      checklistItems: [{ id: "i1", text: "one", checked: true }, { id: "i2", text: "two", checked: false }],
      instructionDocId: "sop-7",
      subject: { type: "sponsor-deal", id: "d1", label: "Acme deal", href: "/sponsors/deals/d1" },
      // Detail that the ready list must not carry into an agent's context.
      taskHistory: [{ id: "h1" }], notesLog: [{ id: "n1" }], comment: "long note",
    })]),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready", "--json"], io), 0);
  const result = io.json();
  assert.equal(result.view, "ready");
  assert.deepEqual(Object.keys(result.tasks[0]).sort(), [
    "assignee", "browser", "cardId", "checklist", "description", "downstream", "due", "id", "mine", "prerequisites", "requires", "sop", "status", "subject", "subjectId", "subjectType", "waitingFor", "when",
  ].sort());
  assert.deepEqual(result.tasks[0].prerequisites, [{ id: "p1", status: "done" }]);
  assert.equal(result.tasks[0].checklist, "1/2");
  assert.equal(result.tasks[0].when, "follow-up");
});

test("an empty ready list says so instead of falling back to other work", async () => {
  const calls = fakePortal({ "GET /api/tasks/ready": page([]) });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready"], io), 0);
  assert.match(io.text(), /Ready now: 0 of 0[\s\S]*Nothing can be done right now/);
  assert.match(io.text(), /YOURS \(0\)\nNone\./);
  assert.equal(calls.length, 1);
});

test("a partial UNLOCKS count is said out loud", async () => {
  const calls = fakePortal({
    "GET /api/tasks/ready": ({ query }) => (query.cursor
      ? page([])
      : page([row("a", { downstream: 3 })], { downstream: "partial", nextCursor: "next-1" })),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready"], io), 0);
  assert.equal(calls.length, 2, "the last page is fetched too");
  assert.match(io.text(), /UNLOCKS is left out where the Card was too large to read cheaply\./);
  assert.doesNotMatch(io.text(), /More:/, "nothing is left behind once every page is followed");
});

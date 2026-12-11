import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
delete process.env.DATAOPS_CAPABILITIES;
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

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
const page = (tasks, extra = {}) => ({
  tasks,
  hasMore: Boolean(extra.nextCursor),
  counts: {
    returned: tasks.length,
    mine: tasks.filter((t) => t.mine).length,
    others: tasks.filter((t) => !t.mine).length,
  },
  downstream: "complete",
  ...extra,
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.DATAOPS_TODAY;
});

test("tasks ready makes one bounded read and lists yours first, teammates second", async () => {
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
  assert.equal(calls.length, 1, "one bounded request by default");
  assert.equal(calls[0].route, "/api/tasks/ready");

  const text = io.text();
  assert.match(text, /^Ready now: 3 \(yours 2, teammates 1\)\. Today is 2026-10-31\./);
  assert.ok(text.indexOf("YOURS (2)") < text.indexOf("TEAMMATES (1)"), "yours come first");
  assert.match(text, /follow-up\s+2026-10-30\s+mine-follow-up\s+\+2/);
  assert.match(text, /today\s+2026-10-31\s+mine-today\s{2,}/);
  assert.match(text, /overdue\s+2026-10-05\s+theirs-overdue\s+Valeria/);
  assert.doesNotMatch(text, /blocked/i, "nothing blocked is listed");
});

test("tasks ready stops at the first page by default and --all drains every page", async () => {
  const calls = fakePortal({
    "GET /api/tasks/ready": ({ query }) => (query.cursor
      ? page([teammateRow("theirs-1")])
      : page([row("mine-1"), row("mine-2")], { nextCursor: "p2" })),
  });
  const firstPage = captureIo();
  assert.equal(await run(["tasks", "ready"], firstPage), 0);
  assert.equal(calls.length, 1, "default fetches only the first bounded page");
  assert.match(firstPage.text(), /Ready now: showing 2 \(more available\) \(yours 2, teammates 0\)/);
  assert.doesNotMatch(firstPage.text(), /TEAMMATES \(0\)/, "does not render empty TEAMMATES while more pages follow");
  assert.match(firstPage.text(), /More: dataops tasks ready --cursor p2/);

  calls.length = 0;
  const allJson = captureIo();
  assert.equal(await run(["tasks", "ready", "--all", "--json"], allJson), 0);
  assert.deepEqual(calls.map((c) => c.query.cursor), [undefined, "p2"]);
  const result = allJson.json();
  assert.deepEqual(result.tasks.map((t) => t.id), ["mine-1", "mine-2", "theirs-1"]);
  assert.equal(result.hasMore, false);
  assert.deepEqual(result.counts, { returned: 3, mine: 2, others: 1 });
  assert.equal(result.nextCursor, undefined);
});

test("honest continuation across a zero-row budget-bounded blocked prefix", async () => {
  process.env.DATAOPS_TODAY = "2026-10-31";
  const calls = fakePortal({
    "GET /api/tasks/ready": ({ query }) => {
      if (!query.cursor) return page([], { nextCursor: "after-blocked-prefix" });
      if (query.cursor === "after-blocked-prefix") return page([row("mine-tail")], { nextCursor: "phase-1" });
      return page([teammateRow("theirs-tail")]);
    },
  });

  const firstWindow = captureIo();
  assert.equal(await run(["tasks", "ready", "--mine", "--limit", "5"], firstWindow), 0);
  assert.equal(calls.length, 1);
  assert.doesNotMatch(firstWindow.text(), /Nothing can be done right now/, "never claims nothing is ready while due candidates remain behind cursor");
  assert.match(firstWindow.text(), /No ready Tasks in this bounded read window; more due candidates remain behind --cursor/);
  assert.match(firstWindow.text(), /More: dataops tasks ready --mine --limit 5 --cursor after-blocked-prefix/);

  calls.length = 0;
  const drained = captureIo();
  assert.equal(await run(["tasks", "ready", "--all", "--json"], drained), 0);
  assert.deepEqual(calls.map((c) => c.query.cursor), [undefined, "after-blocked-prefix", "phase-1"]);
  assert.deepEqual(drained.json().tasks.map((t) => t.id), ["mine-tail", "theirs-tail"]);
});

test("--mine --limit N --no-downstream forwards exact query and renders owner-only view", async () => {
  process.env.DATAOPS_TODAY = "2026-10-31";
  const calls = fakePortal({
    "GET /api/tasks/ready": page([row("mine-1")], { downstream: "skipped", nextCursor: "c12" }),
  });
  const io = captureIo();
  assert.equal(
    await run([
      "tasks", "ready", "--mine", "--limit", "12", "--no-downstream",
      "--can-do", "gmail,youtube", "--exclude-requires", "luma", "--browser", "headless",
    ], io),
    0,
  );
  assert.deepEqual(calls.map((c) => c.route), ["/api/tasks/ready"]);
  assert.deepEqual(calls[0].query, {
    owner: "me",
    limit: "12",
    downstream: "false",
    canDo: "gmail,youtube",
    excludeRequires: "luma",
    browser: "headless",
  });
  const text = io.text();
  assert.match(text, /^Ready now: showing 1 \(more available\) \(yours 1\)\. Today is 2026-10-31\./);
  assert.doesNotMatch(text, /TEAMMATES/, "--mine omits the teammates section");
  assert.doesNotMatch(text, /UNLOCKS/, "--no-downstream omits the UNLOCKS column");
  assert.match(text, /More: dataops tasks ready --mine --limit 12 --no-downstream --cursor c12/);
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
      taskHistory: [{ id: "h1" }], notesLog: [{ id: "n1" }], comment: "long note",
    })]),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready", "--json"], io), 0);
  const result = io.json();
  assert.equal(result.view, "ready");
  assert.equal(result.hasMore, false);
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
  assert.match(io.text(), /Ready now: 0 \(yours 0, teammates 0\)[\s\S]*Nothing can be done right now/);
  assert.match(io.text(), /YOURS \(0\)\nNone\./);
  assert.equal(calls.length, 1);
});

test("a partial UNLOCKS count is said out loud", async () => {
  const calls = fakePortal({
    "GET /api/tasks/ready": page([row("a", { downstream: 3 })], { downstream: "partial" }),
  });
  const io = captureIo();
  assert.equal(await run(["tasks", "ready"], io), 0);
  assert.equal(calls.length, 1);
  assert.match(io.text(), /UNLOCKS is left out where the Card was too large to read cheaply\./);
});

test("--status todo and --status waiting forward status and preserve it on continuation; invalid --status fails with usage error", async () => {
  process.env.DATAOPS_TODAY = "2026-10-31";
  const calls = fakePortal({
    "GET /api/tasks/ready": ({ query }) => (
      query.status === "waiting"
        ? page([row("due-check-1", { status: "waiting", waitingFor: "Alexey", followUpAt: "2026-10-30" })])
        : page([row("todo-1", { date: "2026-10-30" }), row("todo-2", { date: "2026-10-31" })], { nextCursor: "todo-p2" })
    ),
  });

  const todoIo = captureIo();
  assert.equal(await run(["tasks", "ready", "--mine", "--status", "todo", "--limit", "8"], todoIo), 0);
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].query, { owner: "me", status: "todo", limit: "8" });
  assert.match(todoIo.text(), /More: dataops tasks ready --mine --status todo --limit 8 --cursor todo-p2/);

  calls.length = 0;
  const waitingJson = captureIo();
  assert.equal(await run(["tasks", "ready", "--mine", "--status", "waiting", "--json"], waitingJson), 0);
  assert.deepEqual(calls[0].query, { owner: "me", status: "waiting" });
  assert.equal(waitingJson.json().status, "waiting");
  assert.deepEqual(waitingJson.json().tasks.map((t) => t.id), ["due-check-1"]);

  const badStatus = captureIo();
  assert.equal(await run(["tasks", "ready", "--status", "done"], badStatus), 2);
  assert.match(badStatus.errors.join("\n"), /--status for tasks ready must be todo or waiting/);
});

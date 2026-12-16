import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
delete process.env.DATAOPS_CAPABILITIES;
process.env.DATAOPS_TODAY = "2026-12-15";
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

const day = "2026-12-15";
const UNDATED = "undated";
const plan = { type: "plan", id: "synthetic-plan", label: "Synthetic plan", href: "/plans/synthetic-plan" };
const step = (id, fields = {}) => ({ id, status: "todo", version: 1, description: `Step ${id}`, subject: plan, ...fields });
const ids = (io) => io.json().tasks.map((task) => task.id);
/** The server's listing order: by date, then id, which puts an undated step last. */
const byDate = (left, right) => String(left.date).localeCompare(String(right.date)) || left.id.localeCompare(right.id);

/**
 * The Task routes the queue reads, over an in-memory list, with the server's
 * rules: a date or a range has to contain `date`, `status` has to match, and a
 * to-do is ready once its day has arrived. `backend/tests/undated-plan-tasks.test.ts`
 * proves the same rules against the API itself.
 */
function taskPortal(tasks) {
  const store = new Map(tasks.map((task) => [task.id, { ...task }]));
  const routes = {
    "GET /api/tasks": ({ query }) => ({
      tasks: [...store.values()]
        .filter((task) =>
          (!query.date || task.date === query.date)
          && (!query.startDate || task.date >= query.startDate)
          && (!query.endDate || task.date <= query.endDate)
          && (!query.status || task.status === query.status))
        .sort(byDate),
    }),
    "GET /api/tasks/ready": () => ({
      tasks: [...store.values()]
        .filter((task) => task.status === "todo" && task.date !== UNDATED && task.date <= day)
        .sort(byDate),
    }),
    "POST /api/tasks": ({ body }) => {
      const created = step("created", { ...body, date: body.date === null ? UNDATED : body.date });
      store.set(created.id, created);
      return { status: 201, body: created };
    },
  };
  for (const id of store.keys()) {
    routes[`GET /api/tasks/${id}`] = () => store.get(id);
    routes[`PUT /api/tasks/${id}`] = ({ body }) => {
      const current = store.get(id);
      if (body.expectedVersion !== current.version) return { status: 409, body: { error: "Task changed" } };
      const next = { ...current, ...body, version: current.version + 1 };
      if (next.date === null) next.date = UNDATED;
      store.set(id, next);
      return next;
    };
  }
  return { store, routes };
}

const list = (args, io) => run(["tasks", "list", ...args, "--json"], io);
const ready = (io) => run(["tasks", "ready", "--json"], io);

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.DATAOPS_TODAY;
});
// A relative date (`+5d`) resolves against the pinned day, never against the real one.
beforeEach(() => {
  process.env.DATAOPS_TODAY = day;
});

describe("undated plan steps", () => {
  test("create --date none sends date: null for a plan step; without --date it still sends today", async () => {
    const calls = fakePortal(taskPortal([]).routes);

    const io = captureIo();
    assert.equal(await run(["tasks", "create", "--description", "Brief", "--subject-type", "plan", "--subject-id", "synthetic-plan", "--date", "none"], io), 0);
    assert.deepEqual(calls.at(-1).body, {
      description: "Brief",
      subject: { type: "plan", id: "synthetic-plan" },
      date: null,
    });
    assert.match(io.text(), /Created Task created - Brief \(undated\)\./);
    assert.match(io.text(), /dataops tasks update created --date D/);

    assert.equal(await run(["tasks", "create", "--description", "Brief", "--json"], captureIo()), 0);
    assert.equal(calls.at(-1).body.date, day);

    assert.equal(await run(["tasks", "create", "--description", "Brief", "--date", "2026-12-17", "--json"], captureIo()), 0);
    assert.equal(calls.at(-1).body.date, "2026-12-17");

    const bad = captureIo();
    assert.equal(await run(["tasks", "create", "--description", "Brief", "--date", "someday", "--json"], bad), 2);
    assert.equal(calls.length, 3);
  });

  test("the API's refusal for any other Task reaches the operator as its message", async () => {
    fakePortal({
      "POST /api/tasks": { status: 400, body: { error: "Only a Task about a plan can be undated. Give a date, or link the Task to its plan (subject.type \"plan\") first." } },
    });
    const io = captureIo();
    assert.equal(await run(["tasks", "create", "--description", "Brief", "--date", "none", "--json"], io), 6);
    assert.ok(io.errors.join("\n").includes("Only a Task about a plan can be undated"), io.errors.join("\n"));
  });

  test("update sends date: null to clear and a date to schedule, each with the current version", async () => {
    const calls = fakePortal(taskPortal([step("d-1", { date: "2026-12-17", version: 4 })]).routes);

    assert.equal(await run(["tasks", "update", "d-1", "--date", "none", "--json"], captureIo()), 0);
    assert.deepEqual(calls.at(-1).body, { date: null, expectedVersion: 4 });

    assert.equal(await run(["tasks", "update", "d-1", "--date", "2026-12-16", "--json"], captureIo()), 0);
    assert.deepEqual(calls.at(-1).body, { date: "2026-12-16", expectedVersion: 5 });
  });

  test("an undated plan step shows on its plan and in no queue until it is scheduled", async () => {
    const { routes } = taskPortal([
      step("u-1", { date: UNDATED }),
      step("d-1", { date: day }),
      step("o-1", { date: "2026-12-10" }),
      step("f-1", { date: "2026-12-20" }),
    ]);
    const calls = fakePortal(routes);
    const onPlan = ["tasks", "list", "--subject-type", "plan", "--subject-id", "synthetic-plan", "--as-of", day, "--json"];

    let io = captureIo();
    assert.equal(await run(onPlan, io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1", "f-1", "u-1"]);
    assert.equal(io.json().tasks.at(-1).date, UNDATED);

    io = captureIo();
    assert.equal(await run(onPlan.filter((arg) => arg !== "--json"), io), 0);
    assert.match(io.text(), /u-1\s+todo\s+undated\s/);

    // Every queue lane asks for a day, a range, or waiting work: none of
    // which an undated to-do can match.
    const lanesFrom = calls.length;
    const views = [
      [["--mine", "--queue"], ["o-1", "d-1"]],
      [["--queue"], ["o-1", "d-1"]],
      [["--overdue"], ["o-1"]],
      [["--today"], ["d-1"]],
    ];
    for (const [args, expected] of views) {
      io = captureIo();
      assert.equal(await list([...args, "--as-of", day], io), 0, args.join(" "));
      assert.deepEqual(ids(io), expected, args.join(" "));
    }
    const lanes = calls.slice(lanesFrom).filter((call) => call.route === "/api/tasks");
    assert.ok(lanes.length >= 3);
    assert.ok(lanes.every((call) => call.query.date
      || (call.query.startDate && call.query.endDate)
      || call.query.status === "waiting"));

    // A status listing is where an unscheduled step waits for its day.
    io = captureIo();
    assert.equal(await list(["--status", "todo", "--as-of", day], io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1", "f-1", "u-1"]);

    io = captureIo();
    assert.equal(await ready(io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1"]);

    io = captureIo();
    assert.equal(await run(["tasks", "show", "u-1"], io), 0);
    assert.match(io.text(), /undated/);

    // Scheduling the step puts it in the queue of its day ...
    assert.equal(await run(["tasks", "update", "u-1", "--date", day], captureIo()), 0);
    io = captureIo();
    assert.equal(await list(["--mine", "--queue", "--as-of", day], io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1", "u-1"]);
    io = captureIo();
    assert.equal(await ready(io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1", "u-1"]);

    // ... an overdue day into overdue ...
    assert.equal(await run(["tasks", "update", "u-1", "--date", "2026-12-10"], captureIo()), 0);
    io = captureIo();
    assert.equal(await list(["--overdue", "--as-of", day], io), 0);
    assert.deepEqual(ids(io), ["o-1", "u-1"]);

    // ... a later day into that day only ...
    assert.equal(await run(["tasks", "update", "u-1", "--date", "+5d"], captureIo()), 0);
    io = captureIo();
    assert.equal(await list(["--mine", "--queue", "--as-of", day], io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1"]);
    io = captureIo();
    assert.equal(await ready(io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1"]);
    io = captureIo();
    assert.equal(await list(["--date", "2026-12-20"], io), 0);
    assert.deepEqual(ids(io), ["f-1", "u-1"]);

    // ... and --date none takes it back out, still on its plan.
    assert.equal(await run(["tasks", "update", "u-1", "--date", "none"], captureIo()), 0);
    io = captureIo();
    assert.equal(await run(onPlan, io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1", "f-1", "u-1"]);
    io = captureIo();
    assert.equal(await ready(io), 0);
    assert.deepEqual(ids(io), ["o-1", "d-1"]);
  });
});

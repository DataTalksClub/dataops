import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

describe("cards redate-tasks and update error exit codes", () => {
  test("redate-tasks previews by default without writing, then applies with --apply", async () => {
    const previewBody = {
      cardId: "card-1",
      anchorDate: "2026-11-24",
      dryRun: true,
      changes: [
        {
          taskId: "t-1",
          description: "Actual stream",
          status: "todo",
          templateOffsetDays: 0,
          from: "2026-11-15",
          to: "2026-11-24",
        },
      ],
      updatedCount: 0,
    };
    const calls = fakePortal({
      "GET /api/cards/card-1/redate-tasks": previewBody,
      "POST /api/cards/card-1/redate-tasks": { ...previewBody, dryRun: false, updatedCount: 1 },
    });

    const previewIo = captureIo();
    assert.equal(await run(["cards", "redate-tasks", "card-1"], previewIo), 0);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.match(previewIo.text(), /Preview: 1 open Template Task\(s\) on card-1 \(anchorDate 2026-11-24\)/);
    assert.match(previewIo.text(), /2026-11-15 -> 2026-11-24/);
    assert.match(previewIo.text(), /--apply/);

    const applyIo = captureIo();
    assert.equal(await run(["cards", "redate-tasks", "card-1", "--apply"], applyIo), 0);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].method, "POST");
    assert.deepEqual(calls[1].body, { dryRun: false });
    assert.match(applyIo.text(), /Re-dated 1 open Template Task\(s\) on card-1/);
  });

  test("cards update exits non-zero (5) when the API rejects with 409 event_hold_owns_date", async () => {
    fakePortal({
      "GET /api/cards/card-1": { card: { id: "card-1", version: 3, anchorDate: "2026-11-24" } },
      "PUT /api/cards/card-1": {
        status: 409,
        body: {
          error: "Card date is owned by event hold hold_card-1. Use 'dataops event reschedule card-1 --date 2026-11-23' so the calendar hold and Card move together.",
          code: "event_hold_owns_date",
          holdId: "hold_card-1",
        },
      },
    });
    const io = captureIo();
    const exitCode = await run(["cards", "update", "card-1", "--date", "2026-11-23"], io);
    assert.equal(exitCode, 5);
    assert.match(io.errors.join("\n"), /error: Card date is owned by event hold hold_card-1/);
  });

  test("cards update supports --date none, --event-time, --duration, --tz, and --event-time none", async () => {
    const calls = fakePortal({
      "GET /api/cards/card-1": { card: { id: "card-1", version: 3, anchorDate: "2026-11-16" } },
      "PUT /api/cards/card-1": ({ body }) => ({ card: { id: "card-1", version: body.expectedVersion + 1, ...body } }),
    });

    const moveIo = captureIo();
    assert.equal(
      await run(["cards", "update", "card-1", "--date", "2026-11-24", "--event-time", "2026-11-24 14:00", "--duration", "120", "--tz", "Europe/Berlin", "--json"], moveIo),
      0,
    );
    assert.deepEqual(calls[1].body, {
      expectedVersion: 3,
      anchorDate: "2026-11-24",
      eventTime: { at: "2026-11-24 14:00", duration: 120, tz: "Europe/Berlin" },
    });

    const clearIo = captureIo();
    assert.equal(
      await run(["cards", "update", "card-1", "--date", "none", "--event-time", "none", "--json"], clearIo),
      0,
    );
    assert.deepEqual(calls[3].body, {
      expectedVersion: 3,
      anchorDate: null,
      eventTime: null,
    });
  });

  test("cards link --remove drops a named link from cardLinks", async () => {    const calls = fakePortal({
      "GET /api/cards/card-1": {
        card: {
          id: "card-1",
          version: 7,
          cardLinks: [
            { name: "Event page", url: "https://aishippinglabs.com/events/69" },
            { name: "Calendar event", url: "https://calendar.google.com/calendar/event?eid=stale" },
          ],
        },
      },
      "PUT /api/cards/card-1": ({ body }) => ({ card: { id: "card-1", version: 8, cardLinks: body.cardLinks } }),
    });

    const io = captureIo();
    assert.equal(await run(["cards", "link", "card-1", "Calendar event", "--remove", "--json"], io), 0);
    const putCall = calls.find((c) => c.method === "PUT");
    assert.deepEqual(putCall.body, {
      expectedVersion: 7,
      cardLinks: [{ name: "Event page", url: "https://aishippinglabs.com/events/69" }],
    });
  });

  test("anchor shift recovery: redate preview, apply, exact task redates, and readback", async () => {
    const openId = "11111111-1111-4111-8111-111111111111";
    const waitingId = "22222222-2222-4222-8222-222222222222";
    const doneId = "33333333-3333-4333-8333-333333333333";
    const previewBody = {
      cardId: "card-1",
      anchorDate: "2026-12-11",
      dryRun: true,
      changes: [
        {
          taskId: openId,
          description: "Open the homework",
          status: "todo",
          templateTaskRef: "open-homework",
          templateOffsetDays: 0,
          from: "2026-12-07",
          to: "2026-12-11",
        },
        {
          taskId: waitingId,
          description: "Support the module",
          status: "waiting",
          templateTaskRef: "support-module",
          templateOffsetDays: 2,
          from: "2026-12-09",
          to: "2026-12-13",
        },
      ],
      updatedCount: 0,
    };
    const openTask = {
      id: openId,
      version: 2,
      status: "todo",
      date: "2026-12-11",
      description: "Open the homework",
      templateTaskRef: "open-homework",
      templateOffsetDays: 0,
    };
    const waitingTask = {
      id: waitingId,
      version: 3,
      status: "waiting",
      date: "2026-12-13",
      description: "Support the module",
      templateTaskRef: "support-module",
      templateOffsetDays: 2,
      waitingFor: "Student questions",
      followUpAt: "2026-12-10",
      followUpChannel: "slack",
    };
    const doneTask = {
      id: doneId,
      version: 2,
      status: "done",
      date: "2026-12-07",
      description: "Announce the module",
      templateTaskRef: "announce-module",
      templateOffsetDays: 0,
      completedAt: "2026-12-07T17:09:24.479Z",
      completedBy: "user-1",
    };
    const calls = fakePortal({
      "GET /api/cards/card-1/redate-tasks": previewBody,
      "POST /api/cards/card-1/redate-tasks": { ...previewBody, dryRun: false, updatedCount: 2 },
      [`GET /api/tasks/${openId}`]: openTask,
      [`PUT /api/tasks/${openId}`]: ({ body }) => ({
        ...openTask,
        version: openTask.version + 1,
        date: body.date,
      }),
      [`GET /api/tasks/${waitingId}`]: waitingTask,
      [`PUT /api/tasks/${waitingId}`]: ({ body }) => ({
        ...waitingTask,
        version: waitingTask.version + 1,
        date: body.date,
      }),
      "GET /api/cards/card-1": {
        card: { id: "card-1", version: 13, title: "Course module 2", anchorDate: "2026-12-11", templateId: "template-1" },
      },
      "GET /api/tasks": {
        tasks: [
          { ...openTask, version: 3, date: "2026-12-12" },
          { ...waitingTask, version: 4, date: "2026-12-14" },
          doneTask,
        ],
      },
    });

    const previewIo = captureIo();
    assert.equal(await run(["cards", "redate-tasks", "card-1"], previewIo), 0);
    assert.match(previewIo.text(), /Preview: 2 open Template Task\(s\) on card-1 \(anchorDate 2026-12-11\)/);
    assert.match(previewIo.text(), /2026-12-07 -> 2026-12-11/);
    assert.match(previewIo.text(), /2026-12-09 -> 2026-12-13/);

    const applyIo = captureIo();
    const applied = await run(["cards", "redate-tasks", "card-1", "--apply", "--json"], applyIo);
    assert.equal(applied, 0);
    assert.deepEqual(applyIo.json(), { ...previewBody, dryRun: false, updatedCount: 2 });
    const applyPost = calls.find((call) => call.method === "POST" && call.route === "/api/cards/card-1/redate-tasks");
    assert.deepEqual(applyPost.body, { dryRun: false });

    const openIo = captureIo();
    assert.equal(
      await run(["tasks", "update", openId, "--date", "2026-12-12", "--expected-version", "2", "--json"], openIo),
      0,
    );
    assert.equal(openIo.json().date, "2026-12-12");
    const openPut = calls.find((call) => call.method === "PUT" && call.route === `/api/tasks/${openId}`);
    assert.deepEqual(openPut.body, { date: "2026-12-12", expectedVersion: 2 });

    const waitingIo = captureIo();
    assert.equal(
      await run(["tasks", "update", waitingId, "--date", "2026-12-14", "--expected-version", "3", "--json"], waitingIo),
      0,
    );
    const waitingPut = calls.find((call) => call.method === "PUT" && call.route === `/api/tasks/${waitingId}`);
    assert.deepEqual(waitingPut.body, { date: "2026-12-14", expectedVersion: 3 });
    assert.equal(waitingIo.json().status, "waiting");
    assert.equal(waitingIo.json().waitingFor, "Student questions");
    assert.equal(waitingIo.json().followUpAt, "2026-12-10");
    assert.equal(waitingIo.json().followUpChannel, "slack");

    const showIo = captureIo();
    assert.equal(await run(["cards", "show", "card-1", "--json"], showIo), 0);
    const readBack = new Map(showIo.json().tasks.map((task) => [task.id, task]));
    assert.equal(readBack.get(openId).date, "2026-12-12");
    assert.equal(readBack.get(waitingId).date, "2026-12-14");
    assert.equal(readBack.get(waitingId).status, "waiting");
    assert.equal(readBack.get(waitingId).waitingFor, "Student questions");
    assert.equal(readBack.get(doneId).status, "done");
    assert.equal(readBack.get(doneId).date, "2026-12-07");
    assert.equal(readBack.get(doneId).completedAt, "2026-12-07T17:09:24.479Z");
  });
});

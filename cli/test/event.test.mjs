import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

afterEach(() => {
  globalThis.fetch = realFetch;
});

function sampleLifecycleResponse(overrides = {}) {
  const status = overrides.status || "proposed";
  const date = overrides.date || "2026-11-18";
  const time = overrides.time || "12:30";
  return {
    event: {
      id: "hold_card-1",
      cardId: "card-1",
      templateId: "podcast-template",
      templateVersion: 1,
      version: 1,
      generation: 1,
      identityGeneration: 1,
      status,
      date,
      time,
      timeZone: "Europe/Berlin",
      startIso: `${date}T11:30:00.000Z`,
      endIso: `${date}T12:30:00.000Z`,
      durationMinutes: 60,
      guestEmails: ["guest@example.invalid"],
      googleEventIds: { "orin@datatalks.club": "gev_1" },
      renderValues: { title: "Agentic Data Stack" },
      ...overrides.event,
    },
    hold: {
      id: "hold_card-1",
      cardId: "card-1",
      status: status === "approved" ? "confirmed" : status === "proposed" ? "tentative" : "released",
      lifecycleStatus: status,
      date,
      time,
      window: "midday",
      durationMinutes: 60,
      title: "Agentic Data Stack",
      googleTitle:
        status === "approved"
          ? "Podcast: Agentic Data Stack"
          : "(Proposal) Podcast: Agentic Data Stack",
      googleSync: { state: "synced" },
      ...overrides.hold,
    },
    history: overrides.history || [
      {
        transition: "propose",
        generation: 1,
        operationKey: "op-1",
        at: "2026-10-30T12:00:00.000Z",
        actor: "test-operator",
      },
    ],
    sync: overrides.sync || { state: "synced", eventIds: { "orin@datatalks.club": "gev_1" } },
    emailReceipts: {},
  };
}

describe("Unified Event Lifecycle CLI (AC2)", () => {
  test("event propose -> approve -> reschedule -> release -> show -> retry -> poll hit unified /api/events endpoints", async () => {
    const calls = fakePortal({
      "POST /api/events/card-1/propose": ({ body }) => ({
        status: 201,
        body: sampleLifecycleResponse({ status: "proposed", date: body.date, time: body.time || "12:30" }),
      }),
      "POST /api/events/card-1/approve": () => ({
        status: 200,
        body: sampleLifecycleResponse({ status: "approved" }),
      }),
      "POST /api/events/card-1/reschedule": ({ body }) => ({
        status: 200,
        body: sampleLifecycleResponse({ status: "proposed", date: body.date, time: body.time || "17:00" }),
      }),
      "POST /api/events/card-1/update": ({ body }) => ({
        status: 200,
        body: sampleLifecycleResponse({
          status: "proposed",
          event: { renderValues: { title: body.title || "Finding a Job in Computer Vision" } },
          hold: {
            title: body.title || "Finding a Job in Computer Vision",
            googleTitle: `[Proposed] ${body.title || "Finding a Job in Computer Vision"}`,
          },
        }),
      }),
      "POST /api/events/card-1/release": () => ({
        status: 200,
        body: sampleLifecycleResponse({ status: "released" }),
      }),
      "GET /api/events/card-1": () => ({
        status: 200,
        body: sampleLifecycleResponse({
          status: "approved",
          history: [
            {
              transition: "approve",
              generation: 1,
              operationKey: "calendar-accept-hold_card-1-gen-1",
              at: "2026-10-30T12:05:00.000Z",
              actor: "calendar-accept:guest@example.invalid",
              note: "approved via calendar accept",
              attendeeEmail: "guest@example.invalid",
            },
          ],
        }),
      }),
      "POST /api/events/card-1/retry": () => ({
        status: 200,
        body: sampleLifecycleResponse({ status: "proposed" }),
      }),
      "POST /api/events/poll": () => ({
        status: 200,
        body: {
          checked: 1,
          outcomes: [
            {
              holdId: "hold_card-1",
              cardId: "card-1",
              status: "approved",
              action: "approved",
              acceptedEmails: ["guest@example.invalid"],
            },
          ],
        },
      }),
    });

    const ioPropose = captureIo();
    assert.equal(
      await run(
        [
          "event",
          "propose",
          "card-1",
          "--date",
          "2026-11-18",
          "--time",
          "12:30",
          "--guest-emails",
          "guest@example.invalid",
        ],
        ioPropose,
      ),
      0,
    );
    assert.match(ioPropose.text(), /Proposed event hold_card-1.*\[proposed\] 2026-11-18 12:30/);
    assert.deepEqual(calls[0].body, {
      date: "2026-11-18",
      time: "12:30",
      guestEmails: ["guest@example.invalid"],
    });

    const ioApprove = captureIo();
    assert.equal(await run(["event", "approve", "card-1"], ioApprove), 0);
    assert.match(ioApprove.text(), /Approved event hold_card-1.*\[approved\]/);

    const ioResched = captureIo();
    assert.equal(
      await run(["event", "reschedule", "card-1", "--date", "2026-11-25", "--window", "evening"], ioResched),
      0,
    );
    assert.match(ioResched.text(), /Rescheduled event hold_card-1.*\[proposed\] 2026-11-25/);
    assert.deepEqual(calls[2].body, { date: "2026-11-25", window: "evening" });

    const ioUpdate = captureIo();
    assert.equal(
      await run(
        [
          "event",
          "update",
          "card-1",
          "--title",
          "Finding a Job in Computer Vision",
          "--topic",
          "Finding a Job in Computer Vision",
        ],
        ioUpdate,
      ),
      0,
    );
    assert.match(
      ioUpdate.text(),
      /Updated event hold_card-1.*\[proposed\].*\[Proposed\] Finding a Job in Computer Vision/,
    );
    assert.deepEqual(calls[3].body, {
      title: "Finding a Job in Computer Vision",
      topic: "Finding a Job in Computer Vision",
    });

    const ioUpdateBad = captureIo();
    assert.equal(
      await run(["event", "update", "card-1", "--date", "2026-11-25"], ioUpdateBad),
      2,
    );
    assert.match(ioUpdateBad.errors.join("\n"), /only reconciles metadata/);

    const ioRelease = captureIo();
    assert.equal(await run(["event", "release", "card-1"], ioRelease), 0);
    assert.match(ioRelease.text(), /Released event hold_card-1.*\[released\]/);

    const ioShow = captureIo();
    assert.equal(await run(["event", "show", "card-1"], ioShow), 0);
    assert.match(ioShow.text(), /approved via calendar accept \(guest@example\.invalid\)/);

    const ioRetry = captureIo();
    assert.equal(await run(["event", "retry", "card-1", "--force-email-retry"], ioRetry), 0);
    assert.deepEqual(calls[6].body, { forceEmailRetry: true });

    const ioPoll = captureIo();
    assert.equal(await run(["event", "poll"], ioPoll), 0);
    assert.match(ioPoll.text(), /hold_card-1.*-> approved accepted: guest@example\.invalid/);
  });

  test("event reschedule reports dependent Tasks shifted with the new date", async () => {
    fakePortal({
      "POST /api/events/card-1/reschedule": () => ({
        status: 200,
        body: {
          ...sampleLifecycleResponse({ status: "proposed", date: "2026-12-02", time: "12:30" }),
          movedTasks: 3,
        },
      }),
    });
    const io = captureIo();
    assert.equal(
      await run(["event", "reschedule", "card-1", "--date", "2026-12-02", "--window", "midday"], io),
      0,
    );
    assert.match(io.text(), /3 open Task\(s\) moved with the new date\./);
  });

  test("podcast reschedule and calendar move-hold delegate to unified reschedule/move endpoints", async () => {
    const calls = fakePortal({
      "POST /api/events/ep-1/reschedule": ({ body }) => ({
        status: 200,
        body: sampleLifecycleResponse({ status: "proposed", date: body.date, time: "12:30" }),
      }),
      "POST /api/calendar-holds/hold_1/move": ({ body }) => ({
        status: 200,
        body: {
          hold: {
            id: "hold_1",
            date: body.date,
            window: body.window || "midday",
            durationMinutes: 60,
            title: "Podcast",
            status: "tentative",
          },
        },
      }),
    });

    const ioPod = captureIo();
    assert.equal(
      await run(["podcast", "reschedule", "ep-1", "--date", "2026-12-02", "--window", "midday"], ioPod),
      0,
    );
    assert.match(ioPod.text(), /Rescheduled event hold_card-1.*2026-12-02/);
    assert.deepEqual(calls[0].body, { date: "2026-12-02", window: "midday" });

    const ioCal = captureIo();
    assert.equal(
      await run(["calendar", "move-hold", "hold_1", "--date", "2026-12-03", "--window", "evening"], ioCal),
      0,
    );
    assert.match(ioCal.text(), /Moved hold hold_1: 2026-12-03/);
    assert.deepEqual(calls[1].body, { date: "2026-12-03", window: "evening" });
  });
});

test("silent reservation flags reach both rescheduling API paths", async () => {
  const calls = fakePortal({
    "POST /api/events/card-1/reschedule": () => ({ status: 200, body: sampleLifecycleResponse() }),
    "POST /api/calendar-holds/hold-1/move": () => ({ status: 200, body: sampleLifecycleResponse() }),
  });
  for (const command of [["event", "reschedule", "card-1"], ["calendar", "move-hold", "hold-1"]]) {
    const io = captureIo();
    assert.equal(await run([...command, "--date", "2026-12-15", "--time", "18:00", "--no-guest-notifications", "--expires-days", "60", "--json"], io), 0);
    assert.equal(calls.at(-1).body.suppressGuestNotifications, true);
    assert.equal(calls.at(-1).body.expiresDays, 60);
    for (const days of ["0", "366", "1.5"]) {
      assert.equal(await run([...command, "--date", "2026-12-15", "--expires-days", days], captureIo()), 2);
    }
    assert.equal(await run([...command, "--date", "2026-12-15", "--no-guest-notifications=false"], captureIo()), 2);
  }
});

test("event withdraw-reschedule sends the exact reviewed identity and prints every check", async () => {
  const calls = fakePortal({
    "POST /api/events/hold_card-1/withdraw-reschedule": (call) => ({
      dryRun: call.body.dryRun, written: !call.body.dryRun, alreadyWithdrawn: false,
      eventId: "hold_card-1", cardId: "card-1", withdrawnOperationKey: call.body.operationKey,
      withdrawalOperationKey: `withdraw-${call.body.operationKey}`, baselineOperationKey: "update-1", restoredGeneration: 2,
      checks: [{ check: "google-readback", ok: true, detail: "organizer is the approved generation 2 invitation" }],
      google: { organizerEventId: "gev_1", guestResponses: {} },
      rescheduleTask: { id: "task-1", before: "todo", after: call.body.dryRun ? "todo" : "skipped" },
      externalWrites: { googleCalendar: 0, email: 0 },
    }),
  });
  const io = captureIo();
  assert.equal(await run(["event", "withdraw-reschedule", "hold_card-1", "--operation-key", "reschedule-1",
    "--expected-version", "9", "--expected-generation", "3", "--expected-identity-generation", "1",
    "--reason", "Same slot; nothing moved", "--dry-run"], io), 0);
  assert.deepEqual(calls[0].body, {
    operationKey: "reschedule-1", reason: "Same slot; nothing moved", dryRun: true,
    expectedVersion: 9, expectedGeneration: 3, expectedIdentityGeneration: 1,
  });
  assert.match(io.text(), /ok {3}google-readback/);
  assert.match(io.text(), /Nothing was written/);
  const missing = captureIo();
  assert.notEqual(await run(["event", "withdraw-reschedule", "hold_card-1", "--operation-key", "k", "--reason", "Same slot"], missing), 0);
});

test("event reconcile-card is preview-first and requires --expected-card-version on --apply", async () => {
  const calls = fakePortal({
    "POST /api/events/card-1/reconcile-card": (call) => ({
      mode: call.body.apply ? "apply" : "dry-run",
      dryRun: !call.body.apply,
      written: Boolean(call.body.apply),
      alreadyReconciled: false,
      cardId: "card-1",
      eventId: "hold_card-1",
      expectedCardVersion: 5,
      title: "Synthetic Episode Title",
      topic: "Synthetic Episode Title",
      guestEmails: ["dev+guest@dtcdev.click"],
      checks: [{ check: "google-readback", ok: true, detail: "verified 2 linked private Google Calendar copies" }],
      historicalRecords: [],
      externalWrites: { googleCalendar: 0, email: 0 },
    }),
  });
  const previewIo = captureIo();
  assert.equal(await run(["event", "reconcile-card", "card-1"], previewIo), 0);
  assert.deepEqual(calls[0].body, { apply: false });
  assert.match(previewIo.text(), /Dry run/);
  assert.match(previewIo.text(), /Nothing was written/);

  const missingVersionIo = captureIo();
  assert.notEqual(await run(["event", "reconcile-card", "card-1", "--apply"], missingVersionIo), 0);

  const applyIo = captureIo();
  assert.equal(await run(["event", "reconcile-card", "card-1", "--apply", "--expected-card-version", "5"], applyIo), 0);
  assert.deepEqual(calls[1].body, { apply: true, expectedCardVersion: 5 });
  assert.match(applyIo.text(), /Committed\. Google Calendar and email were not written/);
});

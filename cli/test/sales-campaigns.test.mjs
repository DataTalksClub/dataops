import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateConfig, fakePortal } from "./helpers.mjs";

isolateConfig();
const sales = await import("../src/commands/sales-campaigns.mjs");
const io = { print() {} };

const campaign = (fields = {}) => ({
  id: "c-1", kind: "dated", title: "Sponsor push", status: "active", tags: ["course"],
  milestoneDate: "2026-10-31", leadTimeMonths: 5, outreachStartDate: "2026-05-31",
  nextActionDate: "2026-05-31", version: 2, ...fields,
});

const detail = (fields = {}) => ({
  campaign: campaign(fields),
  timeline: [{ key: "outreach_start", label: "Outreach starts", date: "2026-05-31" }],
  pipeline: [{ key: "outreach_start", label: "Outreach starts", date: "2026-05-31" }],
  outbox: [],
  outboxUrl: "/api/email-queue?campaignId=c-1",
});

test("sales-campaigns list sends date and link filters", async () => {
  const calls = fakePortal({ "GET /api/sales-campaigns": { items: [], nextCursor: null, complete: true } });
  await sales.list({ _: [], status: "active", from: "2026-12-01", to: "2027-03-31", company: "org-1", deal: "deal-1", tag: "course", json: true }, io);
  assert.deepEqual(calls[0].query, {
    status: "active", from: "2026-12-01", to: "2027-03-31",
    organizationId: "org-1", dealId: "deal-1", tag: "course",
  });
});

test("sales-campaigns create posts dated and evergreen shapes", async () => {
  const calls = fakePortal({
    "POST /api/sales-campaigns": ({ body }) => detail({ ...body, id: "new-1", version: 1 }),
  });
  const dated = await sales.create({
    _: [], kind: "dated", title: "Course push", milestone: "2026-10-31", tags: "course,sponsors", json: true,
  }, io);
  assert.equal(dated.campaign.milestoneDate, "2026-10-31");
  assert.deepEqual(calls[0].body, { kind: "dated", title: "Course push", milestoneDate: "2026-10-31", tags: ["course", "sponsors"] });

  await sales.create({
    _: [], kind: "evergreen", title: "Cadence", cadenceDays: "14", nextActionDate: "2026-12-18", json: true,
  }, io);
  assert.equal(calls[1].body.cadenceDays, 14);
  assert.equal(calls[1].body.nextActionDate, "2026-12-18");
  await assert.rejects(() => sales.create({ _: [], kind: "dated", title: "x", json: true }, io), /--milestone/);
});

test("sales-campaigns advance and reschedule are idempotent-safe", async () => {
  const calls = fakePortal({
    "GET /api/sales-campaigns/c-1": detail(),
    "POST /api/sales-campaigns/c-1/advance": ({ body }) => ({ ...detail({ nextActionDate: "2027-01-01", version: 3 }), advanced: true }),
    "POST /api/sales-campaigns/c-1/reschedule": ({ body }) => ({ ...detail({ nextActionDate: body.date, version: 3 }), rescheduled: true }),
  });
  const advanced = await sales.advance({ _: ["c-1"], key: "run-1", json: true }, io);
  assert.equal(advanced.campaign.nextActionDate, "2027-01-01");
  assert.deepEqual(calls[1].body, { version: 2, idempotencyKey: "run-1" });
  const moved = await sales.reschedule({ _: ["c-1"], date: "2027-01-20", json: true }, io);
  assert.equal(moved.campaign.nextActionDate, "2027-01-20");
});

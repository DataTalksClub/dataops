import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateConfig, fakePortal } from "./helpers.mjs";
import { parseArgs } from "../src/cli.mjs";

isolateConfig();
const outbox = await import("../src/commands/email-queue.mjs");
const io = { print() {} };

const ID = "eq-0123456789abcdef01234567";
/** A fake-portal route key for one item: `GET /api/email-queue/items/<id>[/action]`. */
const route = (method, action = "") => `${method} /api/email-queue/items/${ID}${action ? `/${action}` : ""}`;
const item = (fields = {}) => ({
  id: ID, revision: 2, version: 5, status: "pending-approval", basis: "custom", basisLabel: "Custom email",
  kind: "outreach", from: "orin@datatalks.club", recipients: [{ email: "sam@example.com", name: "Sam" }],
  cc: [], bcc: [], subject: "Hello", text: "A one-off note.", html: "", threadId: "", attachments: [],
  tags: [], links: [], sendDate: "", attempts: 0, createdAt: "2026-12-04T10:00:00.000Z", updatedAt: "2026-12-04T10:00:00.000Z",
  ...fields,
});
const pacing = {
  today: "2026-12-04", dailyLimit: 10, timezone: "Europe/Berlin", sendHourBerlin: 9,
  firstSendDate: "2026-12-05", subsequentSendDates: ["2026-12-06"], days: [], bySender: {},
};

test("email-queue list sends the filters and reads the pacing", async () => {
  const calls = fakePortal({
    "GET /api/email-queue": {
      items: [item()], pacing, counts: {},
      backlogTask: { taskId: "email-outbox-backlog", status: "todo", date: "2026-12-04", description: "3 emails" },
    },
  });
  const result = await outbox.list({ _: [], status: "review", tag: "sponsors", basis: "custom", campaign: "c-1", q: "zoomcamp", json: true }, io);
  assert.deepEqual(calls[0].query, { status: "review", tag: "sponsors", basis: "custom", campaignId: "c-1", q: "zoomcamp" });
  assert.equal(result.pacing.dailyLimit, 10);
});

test("email-queue create posts a custom email, and a governed one without copy of its own", async () => {
  const calls = fakePortal({
    "POST /api/email-queue/items": ({ body }) => ({ item: item(body.content), created: true }),
  });
  await outbox.create({
    _: [], key: "sponsor-ping-1", kind: "transactional", to: "Sam <sam@example.com>, lee@example.com", cc: "copy@example.com",
    bcc: "alexey@datatalks.club", subject: "Hello", text: "A one-off note.", tags: "sponsors,course", campaign: "c-1",
    organization: "org-1", sendAfter: "2026-12-10T09:00:00Z", json: true,
  }, io);
  assert.deepEqual(calls[0].body, {
    idempotencyKey: "sponsor-ping-1", kind: "transactional", campaignId: "c-1", organizationId: "org-1",
    sendAfter: "2026-12-10T09:00:00Z", tags: ["sponsors", "course"], basis: "custom",
    content: {
      cc: ["copy@example.com"], bcc: ["alexey@datatalks.club"],
      recipients: [{ name: "Sam", email: "sam@example.com" }, "lee@example.com"],
      subject: "Hello", text: "A one-off note.",
    },
  });
  await outbox.create({
    _: [], key: "governed-1", template: "sponsor-followup", section: "Template 1: Introduction",
    values: '{"COURSE":"DE Zoomcamp 2027"}', to: "sam@example.com", json: true,
  }, io);
  assert.deepEqual(calls[1].body, {
    idempotencyKey: "governed-1", kind: "outreach", basis: "governed",
    template: { id: "sponsor-followup", sectionHeading: "Template 1: Introduction", values: { COURSE: "DE Zoomcamp 2027" } },
    content: { recipients: ["sam@example.com"] },
  });
  await assert.rejects(() => outbox.create({ _: [], key: "x", subject: "Hi", text: "t", json: true }, io), /--to/);
  await assert.rejects(
    () => outbox.create({ _: [], key: "x", to: "a@b.co", template: "t1", subject: "Hi", text: "written by hand", json: true }, io),
    /drop --subject/,
  );
  await assert.rejects(() => outbox.create({ _: [], key: "x", to: "not an address", subject: "Hi", text: "t", json: true }, io), /not an address/);
});

test("email-queue review and approve carry the token for the revision that was shown", async () => {
  const calls = fakePortal({
    [route("GET", "review")]: {
      id: ID, revision: 2, contentHash: "h", reviewToken: "tok-1", content: { to: [{ email: "sam@example.com" }], subject: "Hello", text: "Body" },
    },
    [route("GET")]: { item: item(), revisions: [] },
    [route("POST", "approve")]: ({ body }) => ({ item: item({ status: "scheduled", revision: body.revision }) }),
  });
  const review = await outbox.review({ _: [ID], json: true }, io);
  assert.equal(review.reviewToken, "tok-1");
  const approved = await outbox.approve({ _: [ID], token: "tok-1", json: true }, io);
  assert.equal(approved.item.status, "scheduled");
  assert.deepEqual(calls[2].body, { revision: 2, reviewToken: "tok-1" }, "the revision is read from the item when --revision is omitted");
  await outbox.approve({ _: [ID], token: "tok-1", revision: "2", json: true }, io);
  assert.deepEqual(calls[3].body, { revision: 2, reviewToken: "tok-1" });
  await assert.rejects(() => outbox.approve({ _: [ID], json: true }, io), /--token/);
});

test("email-queue create --from submits the selected sender and show prints it", async () => {
  const from = "alexey@datatalksclub.com";
  const calls = fakePortal({
    "POST /api/email-queue/items": ({ body }) => ({ item: item(body.content), created: true }),
    [route("GET")]: { item: item({ from }), revisions: [] },
  });
  const args = parseArgs(["--key", "from-sender-1", "--from", from, "--to", "sam@example.com",
    "--subject", "Test sender", "--text", "Test body", "--json"]);
  const created = await outbox.create(args, io);
  assert.equal(calls[0].body.content.from, from);
  assert.equal(created.item.from, from);
  const lines = [];
  await outbox.show({ _: [ID] }, { print: (line) => lines.push(line) });
  assert.match(lines.join("\n"), /^from:\s+alexey@datatalksclub\.com$/m);
});

test("email-queue item actions name the revision they were seen at", async () => {
  const calls = fakePortal({
    [route("GET")]: { item: item(), revisions: [] },
    [route("POST", "reject")]: ({ body }) => ({ item: item({ status: "rejected", ...body }) }),
    [route("POST", "request-changes")]: ({ body }) => ({ item: item({ status: "changes-requested", ...body }) }),
    [route("POST", "hold")]: ({ body }) => ({ item: item({ status: "held", ...body }) }),
    [route("POST", "release")]: ({ body }) => ({ item: item({ status: "scheduled", ...body }) }),
    [route("POST", "retry")]: ({ body }) => ({ item: item({ status: "scheduled", ...body }) }),
    [route("PUT")]: ({ body }) => ({ item: item({ revision: 3, status: "pending-approval", ...body.patch }) }),
  });
  await outbox.commands.reject({ _: [ID], note: "Wrong person", json: true }, io);
  assert.deepEqual(calls[1].body, { revision: 2, note: "Wrong person" });
  await outbox.commands["request-changes"]({ _: [ID], note: "Soften the ask", revision: "2", json: true }, io);
  assert.deepEqual(calls[2].body, { revision: 2, note: "Soften the ask" });
  await assert.rejects(() => outbox.commands["request-changes"]({ _: [ID], revision: "2", json: true }, io), /--note/);
  await outbox.commands.hold({ _: [ID], reason: "Waiting for the contract", revision: "2", json: true }, io);
  assert.deepEqual(calls[3].body, { revision: 2, reason: "Waiting for the contract" });
  await outbox.commands.release({ _: [ID], revision: "2", json: true }, io);
  assert.deepEqual(calls[4].body, { revision: 2 });
  await outbox.commands.retry({ _: [ID], revision: "2", json: true }, io);
  assert.deepEqual(calls[5].body, { revision: 2 });
  const edited = await outbox.edit({ _: [ID], subject: "Hello again", tags: "a,b", revision: "2", json: true }, io);
  assert.equal(edited.item.revision, 3);
  assert.deepEqual(calls[6].body, { revision: 2, patch: { subject: "Hello again", tags: ["a", "b"] } });
  await assert.rejects(() => outbox.edit({ _: [ID], revision: "2", json: true }, io), /Nothing to edit/);
});

test("email-queue batch, import, drain and settings send the documented bodies", async () => {
  const calls = fakePortal({
    "POST /api/email-queue/approve-batch": ({ body }) => ({ approved: body.items, failed: [] }),
    "POST /api/email-queue/import": ({ body }) => ({ items: body.drafts.map(() => item()), created: body.drafts.length, duplicates: 0 }),
    "POST /api/email-queue/drain": ({ body }) => ({
      dryRun: body.dryRun === true, claimed: 0, sent: 0, failed: 0, unknown: 0, blocked: 0, capReached: false, remainingToday: 10, wouldSend: [], backlogTask: null,
    }),
    "GET /api/email-queue/settings": { dailyLimit: 10, senderDailyLimits: { "alexey@datatalksclub.com": 2 }, version: 3, timezone: "Europe/Berlin", sendHourBerlin: 9 },
    "PUT /api/email-queue/settings": ({ body }) => ({ ...body, timezone: "Europe/Berlin", sendHourBerlin: 9 }),
    "GET /api/email-queue/forecast": pacing,
    "GET /api/email-queue/backlog-task": { backlogTask: null },
    [route("GET", "receipt")]: { id: ID, revision: 2, status: "sent", receipt: { messageId: "m1", sentAt: "2026-12-05T09:00:00Z" }, failure: null },
  });
  const batch = { items: [{ id: ID, revision: 2, reviewToken: "tok-1" }] };
  assert.equal((await outbox.commands["approve-batch"]({ _: [], data: JSON.stringify(batch), json: true }, io)).approved.length, 1);
  assert.deepEqual(calls[0].body, batch);
  await assert.rejects(() => outbox.commands["approve-batch"]({ _: [], data: '{"items":"no"}', json: true }, io), /items array/);

  const drafts = [{ idempotencyKey: "d1", content: { recipients: ["a@b.co"], subject: "s", text: "t" } }];
  assert.equal((await outbox.commands.import({ _: [], drafts: JSON.stringify({ drafts }), json: true }, io)).created, 1);
  assert.deepEqual(calls[1].body, { drafts });

  await outbox.commands.drain({ _: [], dryRun: true, limit: "5", json: true }, io);
  assert.deepEqual(calls[2].body, { dryRun: true, limit: 5 });
  await outbox.commands.drain({ _: [], json: true }, io);
  assert.deepEqual(calls[3].body, {});

  assert.equal((await outbox.commands.settings({ _: [], json: true }, io)).dailyLimit, 10);
  assert.equal((await outbox.commands.settings({ _: [], dailyLimit: "12", json: true }, io)).dailyLimit, 12);
  assert.deepEqual(calls[6].body, { dailyLimit: 12, version: 3 }, "the settings version is read when --version is omitted");
  await assert.rejects(() => outbox.commands.settings({ _: [], dailyLimit: "0", json: true }, io), /1 to 100/);
  const senderDailyLimits = { "alexey@datatalksclub.com": 1 };
  await outbox.commands.settings({ _: [], senderDailyLimits: JSON.stringify(senderDailyLimits), json: true }, io);
  assert.deepEqual(calls[8].body, { dailyLimit: 10, version: 3, senderDailyLimits });

  assert.equal((await outbox.commands.forecast({ _: [], json: true }, io)).firstSendDate, "2026-12-05");
  assert.deepEqual((await outbox.commands["backlog-task"]({ _: [], json: true }, io)).backlogTask, null);
  assert.equal((await outbox.commands.receipt({ _: [ID], json: true }, io)).receipt.messageId, "m1");
});

test("email-queue create and edit name attachments by stored file, and review lists them for the owner", async () => {
  const calls = fakePortal({
    "POST /api/email-queue/items": ({ body }) => ({ item: item({ status: "pending-approval", attachments: body.content.attachments }), created: true }),
    [route("GET")]: { item: item({ attachments: [{ fileId: "f-1", name: "INVOICE-42.pdf" }, { fileId: "f-2", name: "W-8BEN.pdf" }] }), revisions: [] },
    [route("PUT")]: ({ body }) => ({ item: item({ revision: 3, attachments: body.patch.attachments || [] }) }),
    [route("GET", "review")]: {
      id: ID, revision: 2, contentHash: "h", reviewToken: "tok-2",
      content: {
        from: "orin@datatalks.club", to: [{ email: "sam@example.com" }], subject: "Hello", text: "Body", threadId: "18c0t1",
        attachments: [
          { fileId: "f-1", name: "INVOICE-42.pdf", contentType: "application/pdf", sizeBytes: 1234, sha256: "c".repeat(64) },
          { fileId: "f-2", name: "W-8BEN.pdf", contentType: "application/pdf", sizeBytes: 5678, sha256: "d".repeat(64) },
        ],
      },
    },
  });
  // Through the real parser: --attach repeats, and takes an optional =NAME.
  const args = parseArgs(["--key", "invoice-42", "--kind", "transactional", "--to", "Sam <sam@example.com>", "--subject", "Re: Invoice", "--text", "Hi", "--html", "<p>Hi</p>", "--thread", "18c0t1", "--attach", "7f3c-file", "--attach=9a1d-file=W-8BEN.pdf", "--json"]);
  const created = await outbox.create(args, io);
  assert.equal(created.item.status, "pending-approval");
  assert.deepEqual(calls[0].body.content, {
    recipients: [{ name: "Sam", email: "sam@example.com" }], subject: "Re: Invoice", text: "Hi", html: "<p>Hi</p>", threadId: "18c0t1",
    attachments: [{ fileId: "7f3c-file" }, { fileId: "9a1d-file", name: "W-8BEN.pdf" }],
  });
  const lines = [];
  await outbox.review({ _: [ID] }, { print: (line) => lines.push(line) });
  assert.match(lines.join("\n"), /Attachments:\n  - INVOICE-42\.pdf \(application\/pdf, 1234 bytes, sha256 cccccccccccc\)\n  - W-8BEN\.pdf \(application\/pdf, 5678 bytes, sha256 dddddddddddd\)/);
  const shown = [];
  await outbox.show({ _: [ID] }, { print: (line) => shown.push(line) });
  assert.ok(shown.includes("attachments: INVOICE-42.pdf, W-8BEN.pdf"), shown.join("\n"));

  await outbox.edit({ _: [ID], revision: "2", attach: ["f-9"], json: true }, io);
  assert.deepEqual(calls[3].body, { revision: 2, patch: { attachments: [{ fileId: "f-9" }] } });
  await outbox.edit({ _: [ID], revision: "2", detach: true, json: true }, io);
  assert.deepEqual(calls[4].body, { revision: 2, patch: { attachments: null } });
  await assert.rejects(() => outbox.edit({ _: [ID], revision: "2", attach: ["f-9"], detach: true, json: true }, io), /not both/);
  await assert.rejects(() => outbox.create({ _: [], key: "x", to: "a@b.co", subject: "Hi", text: "t", attach: ["f-9="], json: true }, io), /needs the name/);
  await assert.rejects(() => outbox.create({ _: [], key: "x", to: "a@b.co", subject: "Hi", text: "t", attach: ["../etc/passwd"], json: true }, io), /stored file id/);
  await assert.rejects(() => outbox.create({ _: [], key: "x", to: "a@b.co", subject: "Hi", text: "t", attach: true, json: true }, io), /stored file id/);
});

test("email-queue show reads the item with its revisions", async () => {
  fakePortal({ [route("GET")]: { item: item(), revisions: [{ revision: 1 }, { revision: 2 }] } });
  const result = await outbox.show({ _: [ID], json: true }, io);
  assert.equal(result.item.id, ID);
  assert.equal(result.revisions.length, 2);
  await assert.rejects(() => outbox.show({ _: [], json: true }, io), /Usage/);
});

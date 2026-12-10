import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

const BASE = "/api/newsletter-issues/900/draft";
const HASH = "a".repeat(64);
const intro = { id: "nb-1", position: 0, type: "intro", label: "Intro", version: 1, data: { summary: "Hello" }, problems: [] };
const draftOf = (blocks = [intro], extra = {}) => ({
  issueId: "iss-900",
  draft: {
    issueId: "iss-900", subject: "Zoomcamp", previewText: "Free", version: 3, payloadHash: HASH,
    approval: { state: "none" }, delivery: null, problems: [], blocks, ...extra,
  },
});

describe("newsletter draft CLI", () => {
  test("permissions checks the authenticated server gate without an issue or mutation", async () => {
    const result = { identity: "orin@datatalks.club", permissions: { approve: true }, testRecipients: ["alexey@datatalks.club", "dev+orin@dtcdev.click"] };
    const calls = fakePortal({ "GET /api/newsletter-issues/permissions": () => result });
    const io = captureIo();
    assert.equal(await run(["newsletter", "permissions", "--json"], io), 0);
    assert.deepEqual(calls.map((c) => `${c.method} ${c.route}`), ["GET /api/newsletter-issues/permissions"]);
  });

  test("events fill --dry-run shows the diff and sends dryRun; check lists what is missing", async () => {
    const fill = { issueId: "iss-900", dryRun: true, window: { from: "2026-12-07", to: "2026-12-21" }, count: 1, noRegistration: [{ date: "2026-12-09", title: "Office hours", link: "https://datatalks.club/events.html" }], excluded: [], before: "", after: "Wed, Dec 9 · 17:00 CET · Office hours | Office hours | https://datatalks.club/events.html", changed: true };
    const check = { eventsCheck: { from: "2026-12-07", to: "2026-12-21", ok: false, expected: 1, hasBlock: true, missing: [{ date: "2026-12-09", typeLabel: "Office hours", title: "Office hours", registrationMissing: true, expectedLine: fill.after }], different: [], noRegistration: [], excluded: [] } };
    const calls = fakePortal({ [`POST ${BASE}/events/fill`]: () => fill, [`GET ${BASE}/events/check`]: () => check });
    const io = captureIo();
    assert.equal(await run(["newsletter", "events", "fill", "900", "--dry-run"], io), 0, io.errors.join("\n"));
    assert.deepEqual(calls[0].body, { dryRun: true });
    assert.match(io.text(), /dry run, nothing written/);
    assert.match(io.text(), /no Event page: 2026-12-09 Office hours/);
    assert.match(io.text(), /\+ Wed, Dec 9/);
    const io2 = captureIo();
    assert.equal(await run(["newsletter", "events", "check", "900"], io2), 0, io2.errors.join("\n"));
    assert.match(io2.text(), /MISSING\s+2026-12-09 Office hours: Office hours \(no Event page\)/);
    assert.match(io2.text(), /NOT READY/);
  });

  test("draft --create starts an empty DataOps draft and prints it", async () => {
    const calls = fakePortal({ [`POST ${BASE}`]: () => ({ status: 201, body: draftOf() }) });
    const io = captureIo();
    assert.equal(await run(["newsletter", "draft", "900", "--create"], io), 0, io.errors.join("\n"));
    assert.deepEqual(calls.map((c) => `${c.method} ${c.route}`), [`POST ${BASE}`]);
    assert.match(io.text(), /draft started in DataOps \(nothing was imported\)/);
    assert.match(io.text(), /nb-1\s+intro\s+1/);
    assert.match(io.text(), new RegExp(`payload sha256: ${HASH}`));
  });

  test("draft --subject sends the loaded version", async () => {
    const calls = fakePortal({
      [`GET ${BASE}`]: () => draftOf(),
      [`PUT ${BASE}`]: () => ({ changed: true, ...draftOf() }),
    });
    const io = captureIo();
    assert.equal(await run(["newsletter", "draft", "900", "--subject", "New subject"], io), 0, io.errors.join("\n"));
    assert.deepEqual(calls[1].body, { version: 3, subject: "New subject" });
  });

  test("block add / edit / move / delete go to the draft routes", async () => {
    const rec = { id: "nb-2", position: 1, type: "recording", label: "Recording", version: 2, data: { title: "dbt" }, problems: [] };
    const calls = fakePortal({
      [`POST ${BASE}/blocks`]: () => ({ status: 201, body: { block: { ...rec, problems: ["Recording: cta_url is required."] }, ...draftOf([intro, rec]) } }),
      [`GET ${BASE}`]: () => draftOf([intro, rec]),
      [`PUT ${BASE}/blocks/nb-2`]: () => ({ changed: true, ...draftOf([intro, rec]) }),
      [`POST ${BASE}/blocks/nb-2/move`]: () => draftOf([rec, intro]),
      [`DELETE ${BASE}/blocks/nb-2`]: () => draftOf([intro]),
    });
    const io = captureIo();
    assert.equal(await run(["newsletter", "block", "add", "900", "--type", "recording", "--field", "title=dbt"], io), 0, io.errors.join("\n"));
    assert.deepEqual(calls[0].body, { type: "recording", data: { title: "dbt" } });
    assert.match(io.text(), /to finish: Recording: cta_url is required\./);
    assert.equal(await run(["newsletter", "block", "edit", "900", "nb-2", "--field", "cta_url=https://y.example"], captureIo()), 0);
    assert.deepEqual(calls.find((c) => c.method === "PUT").body, { version: 2, data: { title: "dbt", cta_url: "https://y.example" } });
    assert.equal(await run(["newsletter", "block", "move", "900", "nb-2", "--up"], captureIo()), 0);
    assert.deepEqual(calls.find((c) => c.route.endsWith("/move")).body, { direction: "up" });
    const refused = captureIo();
    assert.notEqual(await run(["newsletter", "block", "delete", "900", "nb-2"], refused), 0, "delete needs --yes");
    assert.equal(await run(["newsletter", "block", "delete", "900", "nb-2", "--yes"], captureIo()), 0);
    assert.ok(calls.every((c) => c.route.startsWith(BASE)), "the CLI never talks to Relay");
  });

  test("render prints the version and payload hash and writes the exact HTML", async () => {
    fakePortal({ [`GET ${BASE}/render`]: () => ({ render: { subject: "S", previewText: "P", html: "<html>x</html>", text: "t", payloadHash: HASH, draftVersion: 3, problems: [] }, approval: { state: "none" } }) });
    const out = join(mkdtempSync(join(tmpdir(), "nl-")), "email.html");
    const io = captureIo();
    assert.equal(await run(["newsletter", "render", "900", "--out", out], io), 0, io.errors.join("\n"));
    assert.equal(readFileSync(out, "utf8"), "<html>x</html>");
    assert.match(io.text(), /version: 3/);
    assert.match(io.text(), new RegExp(`payload sha256: ${HASH}`));
  });

  test("sponsor-test shows the recipients without sending; --yes sends only with the confirmed --sponsor, --to, --version and --hash", async () => {
    const target = { slot: "primary", sponsor: "Synthetic Cloud", ready: true, recipient: "contact@sponsor.example", cc: ["alexey@datatalks.club"], sender: "orin@datatalks.club", approvedVersion: 4, payloadHash: HASH };
    const calls = fakePortal({
      [`GET ${BASE}/sponsor-test`]: () => ({ sponsorTest: target, sponsorTests: [] }),
      [`POST ${BASE}/sponsor-test`]: (call) => ({ sponsorTest: { ...target, requestId: call.body.requestId, state: "sent", gmailMessageId: "msg-1" }, replayed: false }),
    });
    assert.notEqual(await run(["newsletter", "sponsor-test", "900"], captureIo()), 0, "--slot is required");
    const dry = captureIo();
    assert.equal(await run(["newsletter", "sponsor-test", "900", "--slot", "primary"], dry), 0, dry.errors.join("\n"));
    assert.deepEqual(calls.map((c) => `${c.method} ${c.route}`), [`GET ${BASE}/sponsor-test`], "a dry run only reads");
    assert.deepEqual(calls[0].query, { slot: "primary" });
    assert.match(dry.text(), /from orin@datatalks\.club to contact@sponsor\.example, cc alexey@datatalks\.club, as a new email/);
    assert.match(dry.text(), new RegExp(`nothing sent\\. To send: dataops newsletter sponsor-test 900 --slot primary --sponsor "Synthetic Cloud" --version 4 --hash ${HASH} --to contact@sponsor\\.example --yes`));

    assert.notEqual(await run(["newsletter", "sponsor-test", "900", "--slot", "primary", "--yes", "--sponsor", "Synthetic Cloud", "--version", "4", "--hash", HASH], captureIo()), 0, "--to is required with --yes");
    assert.notEqual(await run(["newsletter", "sponsor-test", "900", "--slot", "primary", "--yes", "--to", "contact@sponsor.example", "--version", "4", "--hash", HASH], captureIo()), 0, "--sponsor is required with --yes");
    assert.ok(calls.every((c) => c.method === "GET"), "nothing posted without --to");
    const io = captureIo();
    assert.equal(await run(["newsletter", "sponsor-test", "900", "--slot", "primary", "--sponsor", "Synthetic Cloud", "--version", "4", "--hash", HASH, "--to", "contact@sponsor.example", "--yes"], io), 0, io.errors.join("\n"));
    const posted = calls.at(-1);
    assert.equal(posted.method, "POST");
    assert.deepEqual({ ...posted.body, requestId: undefined }, { slot: "primary", sponsor: "Synthetic Cloud", recipient: "contact@sponsor.example", version: 4, payloadHash: HASH, requestId: undefined });
    assert.match(posted.body.requestId, /^cli-[0-9a-f-]{36}$/);
    assert.match(io.text(), /sponsor test sent: from orin@datatalks\.club to contact@sponsor\.example, cc alexey@datatalks\.club \(Gmail message msg-1\)/);
  });

  test("sponsor-test-recipient is a dry run without --yes, reads the address from the Gmail request and refuses --to", async () => {
    const proof = { slot: "primary", sponsor: "Synthetic Cloud", recipient: "coordinator@sponsor.example", contactId: "c1", messageId: "reqmsg0001", routeTo: null };
    const calls = fakePortal({
      [`POST ${BASE}/sponsor-test/recipient`]: (call) => ({ dryRun: call.body.dryRun, replayed: false, sponsorProofRecipient: proof }),
    });
    assert.notEqual(await run(["newsletter", "sponsor-test-recipient", "900", "--slot", "primary"], captureIo()), 0, "--message is required");
    assert.notEqual(await run(["newsletter", "sponsor-test-recipient", "900", "--slot", "primary", "--message", "reqmsg0001", "--to", "x@else.example"], captureIo()), 0, "--to is refused");
    assert.equal(calls.length, 0);
    const dry = captureIo();
    assert.equal(await run(["newsletter", "sponsor-test-recipient", "900", "--slot", "primary", "--message", "reqmsg0001"], dry), 0, dry.errors.join("\n"));
    assert.deepEqual(calls[0].body, { slot: "primary", messageId: "reqmsg0001", dryRun: true });
    assert.match(dry.text(), /valid \(dry run, nothing recorded\).*coordinator@sponsor\.example/);
    const io = captureIo();
    assert.equal(await run(["newsletter", "sponsor-test-recipient", "900", "--slot", "primary", "--message", "reqmsg0001", "--yes"], io), 0, io.errors.join("\n"));
    assert.deepEqual(calls[1].body, { slot: "primary", messageId: "reqmsg0001", dryRun: false });
    assert.match(io.text(), /^recorded:/);
  });

  test("approve needs the reviewed version and hash; the test goes to the owner and is confirmed; schedule needs --yes", async () => {
    const calls = fakePortal({
      [`POST ${BASE}/approve`]: () => ({ payloadHash: HASH, ...draftOf([intro], { approval: { state: "current", draftVersion: 4 } }) }),
      [`POST ${BASE}/schedule`]: () => ({ delivery: { campaignKey: "dataops-newsletter-900-iss", scheduledAt: "2027-03-04T08:00:00.000Z" }, adopted: false }),
      [`POST ${BASE}/test-send`]: () => ({
        testSend: { requestId: "cli-req", campaignKey: "dataops-newsletter-900-iss", status: "provider_accepted", emails: ["alexey@datatalks.club"] },
        ...draftOf([intro], { approval: { state: "current", draftVersion: 4, payloadHash: HASH } }),
      }),
      [`POST ${BASE}/test-receipt`]: () => ({ testReceipt: { approvedVersion: 4, payloadHash: HASH } }),
    });
    assert.notEqual(await run(["newsletter", "approve", "900"], captureIo()), 0, "approve without --version/--hash is refused locally");
    const io = captureIo();
    assert.equal(await run(["newsletter", "approve", "900", "--version", "3", "--hash", HASH, "--note", "ok"], io), 0, io.errors.join("\n"));
    assert.deepEqual(calls.at(-1).body, { version: 3, payloadHash: HASH, note: "ok" });

    const before0 = calls.length;
    assert.notEqual(await run(["newsletter", "test-send", "900", "--to", "someone@x.example"], captureIo()), 0, "no recipient choice");
    assert.equal(calls.length, before0);
    const testIo = captureIo();
    assert.equal(await run(["newsletter", "test-send", "900"], testIo), 0, testIo.errors.join("\n"));
    const sent = calls.at(-1).body;
    assert.equal(sent.emails, undefined, "the server picks the owner's mailbox");
    assert.match(sent.requestId, /^cli-[0-9a-f-]{36}$/);
    assert.match(testIo.text(), new RegExp(`test-receipt 900 --test cli-req --version 4 --hash ${HASH}`));

    assert.notEqual(await run(["newsletter", "test-receipt", "900", "--version", "4", "--hash", HASH], captureIo()), 0, "--test is required");
    assert.equal(await run(["newsletter", "test-receipt", "900", "--test", "cli-req", "--version", "4", "--hash", HASH], captureIo()), 0);
    assert.deepEqual(calls.at(-1).body, { testRequestId: "cli-req", version: 4, payloadHash: HASH });

    const before = calls.length;
    assert.notEqual(await run(["newsletter", "schedule", "900", "--at", "2027-03-04T08:00:00Z", "--version", "4", "--hash", HASH], captureIo()), 0);
    assert.equal(calls.length, before, "nothing is sent without --yes");
    assert.equal(await run(["newsletter", "schedule", "900", "--at", "2027-03-04T08:00:00Z", "--version", "4", "--hash", HASH, "--yes"], captureIo()), 0);
    assert.equal(calls.at(-1).body.scheduledAt, "2027-03-04T08:00:00Z");
    assert.equal(calls.at(-1).body.payloadHash, HASH);
  });

  test("help covers the DataOps-owned flow and never mentions Relay import or sync", async () => {
    const io = captureIo();
    assert.equal(await run(["newsletter", "draft", "--help"], io), 0);
    assert.match(io.text(), /Nothing is imported from or written to\s+Relay while the draft is built/);
    assert.doesNotMatch(io.text(), /--import|blocks-sync|relay-sync|final-render/);
  });

  test("delivery --refresh prints the mapped state without duplicating matching relayStatus", async () => {
    const cases = [
      [{ state: "sending", relayStatus: "sending" }, "sending · dataops-newsletter-900-iss · 2027-03-04T08:00:00.000Z"],
      [{ state: "scheduled", relayStatus: "scheduled" }, "scheduled · dataops-newsletter-900-iss · 2027-03-04T08:00:00.000Z"],
      [{ state: "scheduled", relayStatus: "queued" }, "scheduled (queued) · dataops-newsletter-900-iss · 2027-03-04T08:00:00.000Z"],
      [{ state: "sent", relayStatus: "sent" }, "sent · dataops-newsletter-900-iss · 2027-03-04T08:00:00.000Z"],
      [{ state: "paused", relayStatus: "paused" }, "paused · dataops-newsletter-900-iss · 2027-03-04T08:00:00.000Z"],
      [{ state: "failed", relayStatus: "failed" }, "failed · dataops-newsletter-900-iss · 2027-03-04T08:00:00.000Z"],
      [{ state: "cancelled", relayStatus: "cancelled" }, "cancelled · dataops-newsletter-900-iss · 2027-03-04T08:00:00.000Z"],
    ];
    for (const [delivery, expectedLine] of cases) {
      let query;
      fakePortal({
        [`GET ${BASE}/delivery`]: (call) => {
          query = call.query;
          return { delivery: { campaignKey: "dataops-newsletter-900-iss", scheduledAt: "2027-03-04T08:00:00.000Z", ...delivery } };
        },
      });
      const io = captureIo();
      assert.equal(await run(["newsletter", "delivery", "900", "--refresh"], io), 0, io.errors.join("\n"));
      assert.deepEqual(query, { refresh: "1" });
      assert.equal(io.text().trim(), expectedLine);
    }
  });
});

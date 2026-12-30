import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { fakePortal, isolateConfig } from "./helpers.mjs";
import { openStore } from "../src/privacy/case-store.mjs";
import { dtcAdapter, sha } from "../src/privacy/erasure-adapters.mjs";
import { draftMail, mailStatus, uploadExport } from "../src/privacy/erasure-delivery.mjs";
import { removeLiveCaseCopy, scheduleCaseExpiry } from "../src/privacy/erasure-expiry.mjs";
import {
  approvalFor, assertSubjectOnly, openCase, openFlow, syntheticSubject,
} from "../src/privacy/erasure-flow.mjs";
import { templateDigest, templatePreview } from "../src/privacy/erasure-mail.mjs";

const bin = fileURLToPath(new URL("../bin/dataops.mjs", import.meta.url));

function setup(t, flowOptions = {}) {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "case");
  let time = Date.UTC(2026, 0, 1);
  openCase(root, { mode: "synthetic", email: syntheticSubject, retentionSeconds: 60, requestRef: "req-1", verificationRef: "ver-1", now: time });
  return {
    parent, root, key: randomBytes(32), store: openStore(root),
    flow: openFlow(root, { clock: () => time, ...flowOptions }),
    advance: () => { time += 60_000; },
  };
}

function resolveAll(flow) {
  for (const { source } of flow.status().unresolved) flow.retain({ source, reason: "synthetic disposition", evidenceRef: "evidence-1" });
}

test("exports only the subject's allowlisted data before any mutation", (t) => {
  const { flow, store } = setup(t);
  flow.discover();
  const prepared = flow.export();
  const data = store.read("recipient", "data.json");
  const text = JSON.stringify(data);
  assert.equal(data.sources.website.registrations[0].event, "Synthetic Workshop");
  assert.doesNotMatch(text, /another-person|fixture-credential|fixture-secret|fixture-hash|passwordHash|apiToken/);
  assert.match(prepared.approval, /^[a-f0-9]{64}$/);
  // Nothing has been deleted yet.
  const db = store.read("operator", "fixture.json");
  assert.equal(db.website.accounts.length, 2);
  assert.doesNotMatch(JSON.stringify(prepared), /example\.invalid/);
});

test("rejects credential fields and unrelated identifiers in an export", () => {
  assert.throws(() => assertSubjectOnly({ a: [{ passwordHash: "x" }] }, "a@b.test"), { code: "export_contains_credential_field" });
  assert.throws(() => assertSubjectOnly({ a: [{ note: "see other@b.test" }] }, "a@b.test"), { code: "export_contains_unrelated_identifier" });
  assert.doesNotThrow(() => assertSubjectOnly({ a: [{ email: "A@b.test" }] }, "a@b.test"));
});

test("erases with a sealed snapshot first, survives a lost acknowledgement and verifies each source", (t) => {
  let failed = false;
  const { flow, store, key, root } = setup(t, {
    afterErase(id) {
      if (id !== "website" || failed) return;
      failed = true;
      // The snapshot was durable before the mutation that just happened.
      assert.ok(store.exists("restricted", "snapshot.json"));
      throw new Error("acknowledgement lost");
    },
  });
  flow.discover();
  flow.export();
  const approval = approvalFor(root, "erase");
  assert.throws(() => flow.erase({ approval: "0".repeat(64), key }), { code: "erase_not_authorized" });
  const first = flow.erase({ approval, key });
  assert.equal(first.sources.find(({ id }) => id === "website").status, "failed");
  const retry = flow.erase({ approval, key });
  for (const id of ["website", "relay", "slack-moderation"]) assert.equal(retry.sources.find((s) => s.id === id).status, "erased_verified");
  const snapshot = readFileSync(join(root, "restricted", "snapshot.json"), "utf8");
  assert.doesNotMatch(snapshot, /example\.invalid|Synthetic Person/);
  const db = store.read("operator", "fixture.json");
  assert.equal(db.website.accounts.length, 1);
  assert.equal(db.relay.contacts.length, 1);
  assert.equal(db.slackModeration.messages.length, 1);
  // The do-not-readd suppression survives erasure.
  assert.equal(db.relay.suppressions.length, 1);
  assert.deepEqual(retry.sources.find(({ id }) => id === "relay").retained, ["do-not-readd suppression"]);
});

test("refuses blanket confirmation while any source is uncovered, then allows it once each is resolved", (t) => {
  const { flow, key, root, store } = setup(t);
  flow.discover();
  flow.export();
  const done = flow.erase({ approval: approvalFor(root, "erase"), key });
  assert.equal(done.status, "partial");
  assert.equal(done.blanketConfirmation, "refused");
  assert.deepEqual(done.unresolved.map(({ source }) => source).sort(), ["dataops", "external-slack", "legacy-cmp-archive", "slack-moderation-archive"]);
  assert.throws(() => flow.receipt({ confirmComplete: true }), (error) => error.code === "scope_unresolved" && error.details.length === 4);
  assert.match(flow.receipt() && readFileSync(join(root, "recipient", "receipt.md"), "utf8"), /INCOMPLETE/);
  assert.throws(() => flow.retain({ source: "dataops", reason: "x", evidenceRef: "a@b.test" }), { code: "disposition_reason_and_opaque_evidence_ref_required" });
  assert.throws(() => flow.retain({ source: "website", reason: "x", evidenceRef: "e" }), { code: "source_already_resolved" });
  resolveAll(flow);
  const complete = flow.receipt({ confirmComplete: true });
  assert.equal(complete.blanketConfirmation, "allowed");
  const receipt = readFileSync(join(root, "recipient", "receipt.md"), "utf8");
  assert.doesNotMatch(receipt, /INCOMPLETE|example\.invalid/);
  assert.match(receipt, /Mailchimp: excluded/);
  assert.equal(store.read("operator", "case.json").completedAt !== null, true);
});

test("a source that changed after the export is not erased", (t) => {
  const { flow, key, root, store } = setup(t);
  flow.discover();
  flow.export();
  const db = store.read("operator", "fixture.json");
  db.website.registrations.push({ id: "reg-new", accountId: "acct-subject", event: "Later" });
  store.write("operator", "fixture.json", db);
  const result = flow.erase({ approval: approvalFor(root, "erase"), key });
  const website = result.sources.find(({ id }) => id === "website");
  assert.equal(website.status, "failed");
  assert.equal(website.reason, "source_changed");
  assert.equal(store.read("operator", "fixture.json").website.accounts.length, 2);
});

test("replay restores records without reactivating an opt-in and needs its own approval", (t) => {
  const { flow, key, root, store, advance } = setup(t);
  flow.discover();
  flow.export();
  const approval = approvalFor(root, "erase");
  flow.erase({ approval, key });
  resolveAll(flow);
  flow.receipt({ confirmComplete: true });
  flow.authorizeReplay();
  assert.throws(() => flow.replay({ approval, key }), { code: "replay_not_authorized" });
  const replayed = flow.replay({ approval: approvalFor(root, "replay"), key });
  assert.equal(replayed.blanketConfirmation, "refused");
  const db = store.read("operator", "fixture.json");
  const contact = db.relay.contacts.find(({ email }) => email === syntheticSubject);
  assert.equal(contact.deliveryDisabled, true);
  assert.equal(db.relay.subscriptions.some(({ contactId }) => contactId === "contact-subject"), false);
  assert.equal(db.relay.suppressions.length, 1);
  assert.equal(db.website.accounts.length, 2);
  advance();
  assert.equal(flow.expire().restrictedCopy, false);
});

test("replay is refused after expiry, with a wrong key, and once mail was sent", (t) => {
  const { flow, key, root, advance, store } = setup(t);
  flow.discover();
  flow.export();
  flow.erase({ approval: approvalFor(root, "erase"), key });
  flow.authorizeReplay();
  assert.throws(() => flow.replay({ approval: approvalFor(root, "replay"), key: randomBytes(32) }));
  advance();
  assert.throws(() => flow.replay({ approval: approvalFor(root, "replay"), key }), { code: "snapshot_expired_or_missing" });
  assert.throws(() => flow.authorizeReplay(), { code: "replay_approval_unavailable" });
  const state = store.read("operator", "case.json");
  state.mail = { sentAt: "2026-01-01T00:00:00Z" };
  store.write("operator", "case.json", state);
  assert.throws(() => flow.authorizeReplay(), { code: "replay_approval_unavailable" });
});

test("refuses a case directory inside a git checkout and personal identifiers in references", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const checkout = join(parent, "repo");
  spawnSync("git", ["init", "-q", checkout]);
  assert.throws(() => openCase(join(checkout, "case"), { mode: "synthetic", email: syntheticSubject, retentionSeconds: 60, requestRef: "r", verificationRef: "v" }), { code: "case_dir_inside_checkout" });
  assert.throws(() => openCase(join(parent, "case"), { mode: "synthetic", email: syntheticSubject, retentionSeconds: 60, requestRef: "a@b.test", verificationRef: "v" }), { code: "opaque_case_references_required" });
  assert.throws(() => openCase(join(parent, "case"), { mode: "synthetic", email: "real@person.test", retentionSeconds: 60, requestRef: "r", verificationRef: "v" }), { code: "synthetic_subject_only" });
});

/* ---- live adapters against a fake dtc ---- */

function fakeDtc(parent, { exportable = false } = {}) {
  const script = join(parent, "fake-dtc.mjs");
  const log = join(parent, "dtc.log");
  writeFileSync(script, `
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, lines: input.split("\\n").length - 1 }) + "\\n");
const [, group, verb] = args;
if (verb === "preview") console.log(JSON.stringify({ counts: group === "cmp" ? {} : { accounts: 1, registrations: 2 }, preview_token: "tok" }));
else if (verb === "apply") console.log(JSON.stringify({ deleted_counts: { accounts: 1 } }));
else if (verb === "verify") { console.log(JSON.stringify({ verified: ${exportable ? "true" : "false"}, counts: {} })); process.exit(${exportable ? 0 : 1}); }
`);
  return { script, log };
}

test("live website adapter passes the address on stdin only and applies with a backup manifest", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const { script, log } = fakeDtc(parent, { exportable: true });
  const adapter = dtcAdapter({ id: "website", label: "Website", group: "erasure", email: "real@person.test", bin: process.execPath, binPrefix: [script], backupManifest: "m.json" });
  assert.deepEqual(adapter.discover().counts, { accounts: 1, registrations: 2 });
  assert.throws(() => adapter.export(), { code: "export_unavailable" });
  adapter.erase();
  assert.equal(adapter.verify().absent, true);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(calls.every(({ args }) => !args.join(" ").includes("person.test")));
  const apply = calls.find(({ args }) => args.includes("apply"));
  assert.deepEqual(apply.args.slice(-3), ["--confirm", "--backup-manifest", "m.json"]);
  assert.equal(apply.lines, 2);
  assert.throws(() => dtcAdapter({ id: "website", label: "Website", group: "erasure", email: "x@y.test", bin: process.execPath, binPrefix: [script] }).erase(), { code: "backup_manifest_required" });
});

test("a live case tracks sources it cannot export or reach and never erases them", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const { script, log } = fakeDtc(parent);
  const root = join(parent, "case");
  openCase(root, { mode: "live", email: "real@person.test", requestRef: "r", verificationRef: "v" });
  const flow = openFlow(root, { bin: process.execPath, binPrefix: [script], backupManifest: "m.json", scheduleExpiry() {} });
  const found = flow.discover();
  const byId = Object.fromEntries(found.sources.map((entry) => [entry.id, entry]));
  assert.equal(byId.website.status, "found");
  assert.equal(byId.relay.status, "uncovered");
  assert.equal(byId["slack-moderation"].reason, "real_mode_not_enabled_by_owner");
  assert.equal(byId["legacy-cmp"].status, "none_found");
  const prepared = flow.export();
  assert.equal(prepared.sources.find(({ id }) => id === "website").status, "export_blocked");
  assert.equal(prepared.sources.find(({ id }) => id === "website").reason, "export_unavailable");
  const key = randomBytes(32);
  const erased = flow.erase({ approval: prepared.approval, key });
  assert.equal(erased.status, "partial");
  assert.equal(erased.blanketConfirmation, "refused");
  assert.ok(!readFileSync(log, "utf8").includes('"apply"'), "nothing may be applied without an export");
  assert.throws(() => flow.receipt({ confirmComplete: true }), { code: "scope_unresolved" });
  assert.doesNotMatch(JSON.stringify([found, prepared, erased]), /person\.test/);
});

test("live export queues deletion before writing and keeps both local payloads for exactly seven days", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-expiry-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "case");
  const { script } = fakeDtc(parent);
  const now = Date.parse("2026-01-01T10:15:16.123Z");
  const request = { mode: "live", email: "real@person.test", requestRef: "r", verificationRef: "v", now };
  assert.throws(() => openCase(root, { ...request, retentionSeconds: 60 }), { code: "live_retention_fixed" });
  openCase(root, request);
  const store = openStore(root);
  assert.equal(store.read("operator", "case.json").retentionSeconds, 604800);
  const options = { bin: process.execPath, binPrefix: [script], clock: () => now };
  const blocked = openFlow(root, { ...options, scheduleExpiry() { throw new Error("at unavailable"); } });
  blocked.discover();
  assert.throws(() => blocked.export(), /at unavailable/);
  assert.equal(store.exists("recipient", "data.json"), false);
  let scheduled;
  const flow = openFlow(root, {
    ...options,
    scheduleExpiry(...args) {
      assert.equal(store.exists("recipient", "data.json"), false);
      scheduled = args;
    },
  });
  const { approval } = flow.export();
  const state = store.read("operator", "case.json");
  const expiry = "2026-01-08T10:15:16.123Z";
  assert.deepEqual(scheduled, [root, state.caseId, expiry]);
  assert.equal(state.plan.copyExpiresAt, expiry);
  flow.erase({ approval, key: randomBytes(32) });
  assert.equal(store.read("restricted", "snapshot.json").expiresAt, expiry);
  assert.equal(removeLiveCaseCopy(...scheduled, Date.parse(expiry) - 1), false);
  assert.equal(store.exists("recipient", "data.json"), true);
  assert.equal(store.exists("restricted", "snapshot.json"), true);
  assert.equal(removeLiveCaseCopy(...scheduled, Date.parse(expiry)), true);
  assert.equal(removeLiveCaseCopy(...scheduled, Date.parse(expiry)), true);
  assert.equal(store.exists("recipient", "data.json"), false);
  assert.equal(store.exists("restricted", "snapshot.json"), false);
  assert.equal(store.exists("operator", "case.json"), true);
});

test("the scheduler submits the UTC minute and exact deadline without inheriting operator environment", (t) => {
  const { parent } = setup(t);
  const calls = [];
  scheduleCaseExpiry(parent, "fixture", "2026-01-08T10:15:16.123Z", (...call) => {
    calls.push(call);
    return { status: 0 };
  });
  assert.deepEqual(calls[0].slice(0, 2), ["systemctl", ["is-active", "--quiet", "atd"]]);
  assert.deepEqual(calls[1].slice(0, 2), ["at", ["-t", "202601081016"]]);
  assert.deepEqual(calls[1][2].env, { PATH: "/usr/bin:/bin", LANG: "C", TZ: "UTC" });
  assert.match(calls[1][2].input, /erasure-expiry\.mjs'.*'fixture' '2026-01-08T10:15:16\.123Z'/);
});

/* ---- email: original-thread draft and approved send ---- */

function liveCompleteCase(t) {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "case");
  openCase(root, { mode: "live", email: "Real@Person.test", requestRef: "r", verificationRef: "v" });
  const store = openStore(root);
  const state = store.read("operator", "case.json");
  for (const entry of Object.values(state.sources)) Object.assign(entry, { status: "erased_verified" });
  state.sources.relay.retained = [{ name: "do-not-readd suppression", note: "kept so the address is never added again" }];
  state.sources.mailchimp.status = "excluded";
  state.plan = { approval: "a", scope: ["website"], expiresAt: "2026-02-01T00:00:00.000Z" };
  state.completedAt = "2026-01-01T00:00:00.000Z";
  store.write("operator", "case.json", state);
  store.write("recipient", "data.json", { format: 2, sources: { website: { accounts: [{ email: "real@person.test" }] } } });
  store.write("recipient", "receipt.md", "# receipt\n");
  return { root, store, parent };
}

test("the template must be agreed before a live draft, and renders HTML and plain text", async (t) => {
  const { root } = liveCompleteCase(t);
  await assert.rejects(draftMail(root, { api: {}, thread: "thr", originalSubject: "Delete me" }), { code: "template_not_agreed" });
  const preview = templatePreview();
  assert.equal(preview.text, [
    "Hi,",
    "We have deleted all your data from our systems. You can download the data we held about you here: <DOWNLOAD LINK>. The link works for 7 days.",
    "We keep a copy of this file for 7 days, in case you want your data restored. After those 7 days the copy is deleted too, and your data is completely gone from our systems.",
    "If you also want to delete your Slack profile, please do it through Slack Support: https://slack.com/help/contact/delete-profile. We cannot delete it for you.",
    "Best,\nDataTalks.Club",
  ].join("\n\n"));
  assert.match(preview.html, /here: &lt;DOWNLOAD LINK&gt;\. The link works for 7 days\./);
  assert.match(preview.html, /<\/p><p>We keep a copy of this file for 7 days/);
  assert.equal(preview.subject, "Re: {SUBJECT}");
  assert.equal(templateDigest().length, 64);
});

test("queues one threaded draft with the protected export, deduplicates, and records the approved send once", async (t) => {
  isolateConfig();
  const { root, store } = liveCompleteCase(t);
  const exportBytes = readFileSync(join(root, "recipient", "data.json"));
  let created = 0;
  const posts = [];
  const portal = {
    "POST /api/email-queue/items": (call) => {
      posts.push(call.body);
      created += 1;
      return { status: created === 1 ? 201 : 200, body: { created: created === 1, duplicate: created > 1, item: { id: "item-1", status: "pending-approval" } } };
    },
  };
  fakePortal(portal);
  const { apiFor } = await import("../src/session.mjs");
  const api = apiFor({});
  const upload = async () => ({ file: { id: "file-1", checksum: `sha256:${sha(exportBytes)}` } });
  const stored = await uploadExport(root, { api, taskId: "T-1", upload });
  assert.equal(stored.fileId, "file-1");
  assert.equal((await uploadExport(root, { api, taskId: "T-1", upload })).deduplicated, true);

  const first = await draftMail(root, { api, thread: "18c1", originalSubject: "Re: Delete my data", agreed: templateDigest() });
  const again = await draftMail(root, { api, thread: "18c1", originalSubject: "Re: Delete my data", agreed: templateDigest() });
  assert.equal(first.itemId, "item-1");
  assert.equal(again.deduplicated, true);
  assert.equal(posts[0].idempotencyKey, posts[1].idempotencyKey);
  assert.deepEqual(posts[0].content.recipients, ["real@person.test"]);
  assert.equal(posts[0].content.threadId, "18c1");
  assert.equal(posts[0].content.subject, "Re: Delete my data");
  assert.equal(posts[0].content.html, templatePreview().html);
  assert.equal(posts[0].content.text, templatePreview().text);
  assert.doesNotMatch(posts[0].content.text + posts[0].content.html, /Real@Person|real@person/);
  assert.deepEqual(posts[0].content.attachments, [{ fileId: "file-1", name: "your-data.json" }]);

  const queued = () => ({
    id: "item-1", status: "scheduled", revision: 1, recipients: [{ email: "real@person.test" }], cc: [], bcc: [], threadId: "18c1",
    subject: posts[0].content.subject, text: posts[0].content.text, html: posts[0].content.html,
    attachments: [{ fileId: "file-1", sha256: sha(exportBytes) }], approval: { reviewedBy: "owner" },
  });
  let item = queued();
  portal["GET /api/email-queue/items/item-1"] = () => ({ item });
  assert.equal((await mailStatus(root, { api })).status, "scheduled");
  item = { ...queued(), recipients: [{ email: "real@person.test" }, { email: "other@person.test" }] };
  assert.equal((await mailStatus(root, { api })).status, "content_drift");
  item = { ...queued(), text: "edited" };
  assert.equal((await mailStatus(root, { api })).sendAllowed, false);
  item = { ...queued(), status: "sent", receipt: { messageId: "m-1", sentAt: "2026-01-02T00:00:00Z" } };
  assert.equal((await mailStatus(root, { api })).sentAt, "2026-01-02T00:00:00Z");
  assert.equal(store.read("operator", "case.json").mail.messageId, "m-1");
  await assert.rejects(draftMail(root, { api, thread: "18c1", originalSubject: "x", agreed: templateDigest() }), { code: "already_sent" });
});

test("a synthetic draft only renders files and sends nothing", async (t) => {
  const { flow, key, root, store } = setup(t);
  flow.discover();
  flow.export();
  flow.erase({ approval: approvalFor(root, "erase"), key });
  await assert.rejects(draftMail(root, { api: null, thread: "t", originalSubject: "s" }), { code: "scope_unresolved_or_unconfirmed" });
  resolveAll(flow);
  flow.receipt({ confirmComplete: true });
  const result = await draftMail(root, { api: null, thread: "t", originalSubject: "Delete my data" });
  assert.equal(result.queued, false);
  assert.ok(store.exists("operator", "mail-preview.html"));
  assert.match(readFileSync(join(root, "operator", "mail-preview.txt"), "utf8"), /^Re: Delete my data/);
});

/* ---- command line ---- */

test("the command line runs the synthetic phases and exits 7 while the case is partial", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-cli-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const caseDir = join(parent, "case");
  const keyFile = join(parent, "key");
  writeFileSync(keyFile, randomBytes(32), { mode: 0o600 });
  const run = (...args) => spawnSync(process.execPath, [bin, "erasure", ...args, "--json"], { encoding: "utf8", env: { ...process.env, DATAOPS_CONFIG_DIR: parent } });
  assert.equal(run("open", "--synthetic", "--case-dir", caseDir, "--retention-seconds", "60", "--request-ref", "r", "--verification-ref", "v").status, 0);
  assert.equal(run("discover", "--case-dir", caseDir).status, 0);
  const exported = run("export", "--case-dir", caseDir);
  const { approval } = JSON.parse(exported.stdout);
  const erased = run("erase", "--case-dir", caseDir, "--approval", approval, "--key-file", keyFile);
  assert.equal(erased.status, 7);
  assert.equal(JSON.parse(erased.stdout).blanketConfirmation, "refused");
  const refused = run("receipt", "--case-dir", caseDir, "--confirm-complete");
  assert.equal(refused.status, 5);
  assert.match(refused.stderr, /Blanket confirmation refused: 4 source\(s\) unresolved/);
  for (const source of ["dataops", "legacy-cmp-archive", "slack-moderation-archive", "external-slack"]) {
    assert.equal(run("retain", "--case-dir", caseDir, "--source", source, "--reason", "drill", "--evidence-ref", "e").status, 0);
  }
  assert.equal(run("receipt", "--case-dir", caseDir, "--confirm-complete").status, 0);
  assert.equal(readdirSync(join(caseDir, "recipient")).sort().join(), "data.json,inventory.md,receipt.md");
  const template = run("template");
  assert.equal(JSON.parse(template.stdout).agreed, false);
});

test("the synthetic check passes end to end", () => {
  const result = spawnSync(process.execPath, [bin, "erasure", "synthetic-check", "--synthetic", "--retention-seconds", "60", "--json"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.fixtureRoundTrip, "passed");
  assert.equal(report.externalDispatches, 0);
});


import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { fakePortal, isolateConfig } from "./helpers.mjs";
import { dtcRunEnv, resolveMailchimpToken } from "../src/commands/erasure.mjs";
import { createStore, openStore } from "../src/privacy/case-store.mjs";
import { dtcAdapter, sha } from "../src/privacy/erasure-adapters.mjs";
import { executeErasureRun } from "../src/privacy/erasure-run.mjs";
import { mailchimp } from "../src/privacy/erasure-mailchimp.mjs";
import { downloadLinkFromMail, draftMail, mailStatus, readSyntheticDraft, syncDelivery } from "../src/privacy/erasure-delivery.mjs";
import { removeLiveCaseCopy, scheduleCaseExpiry } from "../src/privacy/erasure-expiry.mjs";
import {
  approvalFor, assertSubjectOnly, openCase, openFlow, syntheticSubject,
} from "../src/privacy/erasure-flow.mjs";
import { templateDigest, templatePreview } from "../src/privacy/erasure-mail.mjs";

const bin = fileURLToPath(new URL("../bin/dataops.mjs", import.meta.url));

function temporaryParent(t) {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  return parent;
}

function setup(t, flowOptions = {}) {
  const parent = temporaryParent(t);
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

test("createStore creates a private case directory when the path does not exist", (t) => {
  const root = join(temporaryParent(t), "case");
  createStore(root);
  assert.deepEqual(readdirSync(root).sort(), ["operator", "recipient", "restricted"]);
  if (process.platform !== "win32") {
    for (const directory of [root, join(root, "operator"), join(root, "recipient"), join(root, "restricted")]) {
      assert.equal(statSync(directory).mode & 0o777, 0o700 & ~process.umask());
    }
  }
});

test("createStore initializes a working store in a pre-existing empty directory", (t) => {
  const root = join(temporaryParent(t), "case");
  mkdirSync(root, { mode: 0o700 });
  const store = createStore(root);
  assert.deepEqual(readdirSync(root).sort(), ["operator", "recipient", "restricted"]);
  store.locked(() => store.write("operator", "case.json", { state: "open" }));
  assert.deepEqual(openStore(root).read("operator", "case.json"), { state: "open" });
});

test("createStore rejects a directory containing a file or subdirectory with EEXIST", (t) => {
  const parent = temporaryParent(t);
  const withFile = join(parent, "with-file");
  const withDirectory = join(parent, "with-directory");
  mkdirSync(withFile, { mode: 0o700 });
  mkdirSync(withDirectory, { mode: 0o700 });
  writeFileSync(join(withFile, ".existing"), "untouched");
  mkdirSync(join(withDirectory, "restricted"));

  assert.throws(() => createStore(withFile), { code: "EEXIST" });
  assert.throws(() => createStore(withDirectory), { code: "EEXIST" });
  assert.deepEqual(readdirSync(withFile), [".existing"]);
  assert.deepEqual(readdirSync(withDirectory), ["restricted"]);
  assert.equal(readFileSync(join(withFile, ".existing"), "utf8"), "untouched");
});

test("dtcRunEnv defaults to proxy use and bypasses both loopback hosts", () => {
  assert.deepEqual(dtcRunEnv({}), {
    DTC_URL: "https://datatalks.club",
    DTC_USE_ENV_PROXY: "1",
    no_proxy: "localhost,127.0.0.1",
    NO_PROXY: "localhost,127.0.0.1",
  });
});

test("dtcRunEnv adds missing loopback hosts and carries through a lone proxy bypass list", () => {
  const env = dtcRunEnv({ NO_PROXY: "internal.test,localhost", HTTPS_PROXY: "http://proxy.test" }, "fixture-token");
  assert.equal(env.no_proxy, "internal.test,localhost,127.0.0.1");
  assert.equal(env.NO_PROXY, "internal.test,localhost,127.0.0.1");
  assert.equal(env.HTTPS_PROXY, "http://proxy.test");
  assert.equal(env.DTC_TOKEN, "fixture-token");
});

test("dtcRunEnv preserves explicit proxy settings and avoids duplicate bypass hosts", () => {
  const settings = { DTC_USE_ENV_PROXY: "0", no_proxy: "localhost, 127.0.0.1", NO_PROXY: "other.test,127.0.0.1,localhost" };
  assert.deepEqual(dtcRunEnv(settings), { ...settings, DTC_URL: "https://datatalks.club" });
});

test("resolveMailchimpToken uses an explicitly configured token without reading a secret", async () => {
  const readSecret = test.mock.fn();
  for (const token of ["fixture-configured-us1", ""]) {
    assert.equal(await resolveMailchimpToken({ DATAOPS_ERASURE_MAILCHIMP_TOKEN: token }, readSecret), token);
  }
  assert.equal(readSecret.mock.callCount(), 0);
});

test("resolveMailchimpToken reads the secret value when the environment token is unset", async () => {
  const readSecret = test.mock.fn(async () => ({ value: "fixture-secret-us1" }));
  const io = { print: () => assert.fail("The token must stay out of command output") };
  assert.equal(await resolveMailchimpToken({}, readSecret, io), "fixture-secret-us1");
  assert.deepEqual(readSecret.mock.calls.map(({ arguments: args }) => args), [
    [{ _: ["course-management.mailchimp-token"], field: "value", json: true }, io],
  ]);
});

test("resolveMailchimpToken preserves credential-unavailable when the secret is absent or unreadable", async () => {
  const missingSecret = async () => ({});
  const failedLookup = async () => { throw new Error("fixture lookup failure"); };
  for (const readSecret of [missingSecret, failedLookup]) {
    const token = await resolveMailchimpToken({}, readSecret);
    assert.equal(token, undefined);
    await assert.rejects(mailchimp("preview", { email: syntheticSubject }, { token }), {
      code: "mailchimp_credential_unavailable",
    });
  }
});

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
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, lines: input.split("\\n").length - 1 }) + "\\n");
const [, group, verb] = args;
const erased = ${JSON.stringify(join(parent, "applied"))};
const counts = () => existsSync(erased) ? { accounts: 0, registrations: 0 } : { accounts: 1, registrations: 2 };
if (verb === "preview") console.log(JSON.stringify({ counts: counts(), preview_token: "tok" }));
else if (verb === "export") {
  if (!${exportable}) {
    console.error("Error: permission_denied: refused for real@person.test [request_id=provider-request-1]");
    process.exit(1);
  }
  const data = JSON.stringify({ records: { accounts: [{ email: input.trim() }] } });
  writeFileSync(args[args.indexOf("--output") + 1], data, { mode: 0o600 });
  console.log(JSON.stringify({ sha256: createHash("sha256").update(data).digest("hex"), export_token: "exported" }));
} else if (verb === "apply") {
  if (input.split("\\n").slice(1, 3).join(":") !== "tok:exported") process.exit(2);
  writeFileSync(erased, "applied");
  console.log(JSON.stringify({ deleted_counts: { accounts: 1 } }));
} else if (verb === "verify") {
  console.log(JSON.stringify({ verified: existsSync(erased), counts: counts() }));
  process.exit(existsSync(erased) ? 0 : 1);
}
`);
  return { script, log };
}

test("live website adapter passes the address on stdin only and applies with a backup manifest", (t) => {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const { script, log } = fakeDtc(parent, { exportable: true });
  const root = join(parent, "case");
  openCase(root, { mode: "live", email: "real@person.test", requestRef: "r", verificationRef: "v" });
  const adapter = dtcAdapter({ root, email: "real@person.test", bin: process.execPath, binPrefix: [script], backupManifest: "m.json" });
  const { counts } = adapter.discover();
  assert.deepEqual(counts, { accounts: 1, registrations: 2 });
  const { records } = adapter.export();
  assert.deepEqual(records, { accounts: [{ email: "real@person.test" }] });
  adapter.erase({ records, counts, beforeDispatch() {} });
  assert.equal(adapter.verify().absent, true);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(calls.every(({ args }) => !args.join(" ").includes("person.test")));
  const apply = calls.find(({ args }) => args.includes("apply"));
  assert.deepEqual(apply.args.slice(-3), ["--confirm", "--backup-manifest", "m.json"]);
  assert.equal(apply.lines, 3);
  assert.throws(() => dtcAdapter({ email: "x@y.test" }).erase({}), { code: "backup_manifest_required" });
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
  assert.equal(byId["slack-moderation"].reason, "live_adapter_unavailable");
  assert.equal(byId["legacy-cmp"].reason, "cmp_disposition_required");
  const prepared = flow.export();
  assert.equal(prepared.sources.find(({ id }) => id === "website").status, "export_blocked");
  assert.equal(prepared.sources.find(({ id }) => id === "website").reason, "permission_denied");
  assert.equal(prepared.sources.find(({ id }) => id === "website").requestId, "provider-request-1");
  assert.ok(!readFileSync(log, "utf8").includes('"cmp"'));
  const key = randomBytes(32);
  const erased = flow.erase({ approval: prepared.approval, key });
  assert.equal(erased.status, "partial");
  assert.equal(erased.blanketConfirmation, "refused");
  assert.ok(!readFileSync(log, "utf8").includes('"apply"'), "nothing may be applied without an export");
  assert.throws(() => flow.receipt({ confirmComplete: true }), { code: "scope_unresolved" });
  assert.doesNotMatch(JSON.stringify([found, prepared, erased]), /person\.test/);
});

test("one command records partial outcomes, resumes without replaying website apply, and records verified zero and CMP disposition", async (t) => {
  const parent = mkdtempSync(join(tmpdir(), "dataops-erasure-run-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const { script, log } = fakeDtc(parent, { exportable: true });
  const root = join(parent, "case");
  const zeroAdapter = join(parent, "zero.mjs");
  writeFileSync(zeroAdapter, `#!/usr/bin/env node
if (!["preview", "verify"].includes(process.argv[2])) process.exit(2);
console.log(JSON.stringify({ counts: { matches: 0 }, absent: true, safeguardsPreserved: true, controlUnchanged: true }));`, { mode: 0o700 });
  const task = { id: "case-task", instructionDocId: "sop.internal-admin.privacy.process-personal-data-erasure", version: 1, notesLog: [{ id: "cmp-proof", text: "Decommission recorded." }] };
  const api = {
    get: async () => task,
    post: async (_route, { note, expectedVersion }) => {
      assert.equal(expectedVersion, task.version++);
      assert.ok(note.length <= 500, "Task notes must fit the production API limit");
      task.notesLog.push({ id: `note-${task.version}`, text: note });
      if (task.version === 2) throw new Error("lost note acknowledgement");
    },
  };
  let interrupt = true;
  const run = {
    api, taskId: task.id, email: "real@person.test", verificationRef: "approved-origin", key: randomBytes(32),
    prior: [{ source: "legacy-cmp", status: "decommissioned", evidenceRef: "cmp-proof" }],
    flowOptions: {
      bin: process.execPath, binPrefix: [script], backupManifest: "backup-manifest", scheduleExpiry() {},
      afterErase(id) { if (id === "website" && interrupt) { interrupt = false; throw new Error("lost apply acknowledgement"); } },
    },
    approve: ({ approval }) => approval,
  };
  const partial = await executeErasureRun(root, run);
  assert.equal(partial.status, "partial");
  assert.equal(partial.taskNoteIds[0], "note-2");
  assert.ok(partial.taskNoteIds.length > 1);
  const partialNotes = task.notesLog.filter(({ id }) => partial.taskNoteIds.includes(id)).map(({ text }) => text).join("\n");
  assert.equal(partial.sources.find(({ id }) => id === "website").status, "failed");
  assert.match(partialNotes, /relay uncovered\. Error live_adapter_unavailable\. attempt ID/);
  assert.doesNotMatch(partialNotes, /person\.test/);
  assert.equal(openStore(root).read("recipient", "data.json").sources.website.accounts.length, 1);
  const sourceBins = Object.fromEntries(partial.sources.filter(({ id }) => !["website", "legacy-cmp"].includes(id)).map(({ id }) => [id, zeroAdapter]));
  const complete = await executeErasureRun(root, { ...run, flowOptions: { ...run.flowOptions, sourceBins } });
  assert.equal(complete.blanketConfirmation, "allowed");
  assert.ok(complete.taskNoteIds.length > 1);
  const completeNotes = task.notesLog.filter(({ id }) => complete.taskNoteIds.includes(id)).map(({ text }) => text).join("\n");
  assert.match(completeNotes, /website erased_verified\. Verified .*Readback found zero matches/);
  assert.match(completeNotes, /relay none_found\. Verified .*Readback found zero matches/);
  assert.match(completeNotes, /legacy-cmp decommissioned\. Prior Task evidence cmp-proof/);
  assert.equal(readFileSync(log, "utf8").split('"apply"').length - 1, 1);
});

async function resumePendingTaskNote(t, text) {
  const root = join(temporaryParent(t), "case");
  const task = { id: "fixture-task", version: 1, notesLog: [] };
  openCase(root, { mode: "live", email: syntheticSubject, requestRef: task.id, verificationRef: "fixture-verification" });
  const store = openStore(root);
  store.locked(() => {
    const state = store.read("operator", "case.json");
    state.completedAt = state.createdAt;
    state.pendingTaskNote = text;
    store.write("operator", "case.json", state);
  });
  const api = {
    get: async () => task,
    post: async (_route, { note, expectedVersion }) => {
      assert.equal(expectedVersion, task.version);
      if (note.length > 500) throw Object.assign(new Error("Task note exceeds 500 characters"), { status: 400 });
      task.notesLog.push({ id: `note-${++task.version}`, text: note.trim() });
    },
  };
  const outcome = await executeErasureRun(root, { api, taskId: task.id });
  assert.equal(store.read("operator", "case.json").pendingTaskNote, undefined);
  assert.ok(outcome.taskNoteIds.length > 0);
  return task.notesLog.filter(({ id }) => !outcome.taskNoteIds.includes(id)).map(({ text }) => text);
}

function continuationText(note) {
  assert.match(note, /^Erasure note [0-9a-f]{12}, part \d+\n/);
  return note.slice(note.indexOf("\n") + 1);
}

test("resumes a 3,058-character erasure note with a 104-character header and 455-character line", async (t) => {
  const header = "Erasure run ".padEnd(104, "h");
  const lengths = [455, ...Array(8).fill(277), 273];
  const lines = [header, ...lengths.map((length, index) => `Source ${index}: ${"result ".repeat(length)}`.slice(0, length).replace(/ $/, "."))];
  const text = lines.join("\n");
  assert.equal(lines.length, 11);
  assert.equal(Math.max(...lines.map((line) => line.length)), 455);
  assert.equal(text.length, 3058);

  const [first, ...continuations] = await resumePendingTaskNote(t, text);
  assert.equal(first, header);
  assert.ok(continuations.length > 0);
  assert.equal(first + continuations.map(continuationText).join(""), text);
});

test("splits a single oversized erasure note line at word boundaries", async (t) => {
  const text = `Erasure run ${"verified source ".repeat(90)}complete.`;
  const [first, ...continuations] = await resumePendingTaskNote(t, text);
  assert.ok(continuations.length > 0);
  const chunks = continuations.map(continuationText);
  for (const chunk of chunks) assert.match(chunk, /^ /);
  assert.equal(first + chunks.join(""), text);
});

test("posts a short erasure note once and unchanged", async (t) => {
  const text = "Erasure run complete.\nEvery source verified.";
  assert.deepEqual(await resumePendingTaskNote(t, text), [text]);
});

test("Mailchimp only retries audience members still present and verifies a fresh read of every audience", async () => {
  const email = "person@example.invalid";
  const members = new Set(["one", "two"]);
  const deleted = [];
  const fetchImpl = async (url, { method }) => {
    const [, , route, id] = new URL(url).pathname.split("/");
    assert.equal(route, "lists");
    if (!id) return Response.json({ lists: [{ id: "one" }, { id: "two" }, { id: "three" }], total_items: 3 });
    if (method === "POST") {
      assert.ok(new URL(url).pathname.endsWith("/actions/delete-permanent"));
      assert.ok(members.delete(id));
      deleted.push(id);
      if (id === "one") throw new Error("acknowledgement lost");
      return new Response(null, { status: 204 });
    }
    return members.has(id) ? Response.json({ email_address: email, list_id: id, status: "unsubscribed" }) : new Response(null, { status: 404 });
  };
  const auth = { token: "fixture-us1", fetchImpl };
  const { records } = await mailchimp("export", { email }, auth);
  await assert.rejects(mailchimp("erase", { email, records }, auth), { code: "mailchimp_network_failed" });
  await mailchimp("erase", { email, records }, auth);
  assert.deepEqual(deleted, ["one", "two"]);
  assert.equal((await mailchimp("verify", { email }, auth)).absent, true);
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
  openCase(root, { mode: "live", email: "Real@Person.test", requestRef: "T-1", verificationRef: "v" });
  const store = openStore(root);
  const state = store.read("operator", "case.json");
  for (const entry of Object.values(state.sources)) Object.assign(entry, { status: "erased_verified" });
  state.sources.relay.retained = [{ name: "do-not-readd suppression", note: "kept so the address is never added again" }];
  state.sources.mailchimp.status = "excluded";
  const copyExpiresAt = new Date(Date.now() + 60_000).toISOString();
  const data = { format: 2, sources: { website: { accounts: [{ email: "real@person.test" }] } } };
  state.plan = { approval: "a", scope: ["website"], expiresAt: copyExpiresAt, copyExpiresAt, exportHash: sha(JSON.stringify(data)) };
  state.completedAt = "2026-01-01T00:00:00.000Z";
  store.write("operator", "case.json", state);
  store.write("recipient", "data.json", data);
  store.write("recipient", "receipt.md", "# receipt\n");
  return { root, store, parent };
}

test("the template must be agreed before a live draft, and renders HTML and plain text", async (t) => {
  const { root } = liveCompleteCase(t);
  await assert.rejects(draftMail(root, { api: {}, thread: "thr", originalSubject: "Delete me", agreed: "stale-digest" }), { code: "template_not_agreed" });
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

function fakeWebsite() {
  let file;
  const calls = [];
  return {
    calls,
    linkFor: (token) => "https://datatalks.club/privacy/export/#" + token,
    async admin(operation, caseId, fields) {
      calls.push(operation);
      if (operation === "store") {
        assert.match(fields.token_digest, /^[0-9a-f]{64}$/);
        assert.equal(file?.token_digest ?? fields.token_digest, fields.token_digest);
        file = fields;
        return { file_digest: sha(Buffer.from(fields.sealed_file, "base64")), expires_at: fields.expires_at, ready: true };
      }
      return {
        expires_at: file.expires_at, downloads: ["2026-01-02T00:00:01Z", "2026-01-02T00:00:02Z"],
        restore_requested_at: "2026-01-02T00:00:03Z", deleted_at: operation === "expire" ? file.expires_at : null,
      };
    },
    async verify(link, size) {
      assert.equal(sha(new URL(link).hash.slice(1)), file.token_digest);
      assert.equal(size, Buffer.from(file.sealed_file, "base64").length - 28);
      calls.push("verify");
    },
  };
}

test("retries one verified link without attaching the export, and records the approved send", async (t) => {
  isolateConfig();
  const { root, store } = liveCompleteCase(t);
  const website = fakeWebsite();
  let created = 0;
  let loseAcknowledgement = true;
  const posts = [];
  const portal = {
    "POST /api/email-queue/items": (call) => {
      posts.push(call.body);
      created += 1;
      if (loseAcknowledgement) return { status: 503, body: {} };
      return { status: 200, body: { duplicate: true, item: { id: "item-1", status: "pending-approval" } } };
    },
  };
  fakePortal(portal);
  const { apiFor } = await import("../src/session.mjs");
  const api = apiFor({});
  const options = { api, website, taskId: "T-1", thread: "18c1", originalSubject: "Re: Delete my data", agreed: templateDigest() };

  await assert.rejects(draftMail(root, options), { code: "delivery_queue_unavailable" });
  loseAcknowledgement = false;
  const first = await draftMail(root, options);
  const again = await draftMail(root, options);
  assert.equal(first.itemId, "item-1");
  assert.equal(again.deduplicated, true);
  assert.equal(created, 2);
  assert.deepEqual(posts[0], posts[1]);
  assert.deepEqual(website.calls, ["store", "verify", "store", "verify"]);
  const { content } = posts[0];
  const link = downloadLinkFromMail(content);
  assert.match(link, /^https:\/\/datatalks\.club\/privacy\/export\/#[-_A-Za-z0-9]{43}$/);
  assert.equal(content.text, templatePreview().text.replace("<DOWNLOAD LINK>", link));
  assert.equal(content.html, templatePreview().html.replace("&lt;DOWNLOAD LINK&gt;", `<a href="${link}">${link}</a>`));
  assert.deepEqual(content.recipients, ["real@person.test"]);
  assert.equal(content.threadId, "18c1");
  assert.equal(content.subject, "Re: Delete my data");
  assert.doesNotMatch(content.text + content.html, /Real@Person|real@person/);
  assert.equal("attachments" in content, false);
  assert.equal(store.exists("operator", "pending-download-mail.json"), false);
  assert.equal(store.read("operator", "case.json").delivery.tokenDigest, sha(new URL(link).hash.slice(1)));
  assert.ok(!JSON.stringify(store.read("operator", "case.json")).includes(link));

  const queued = () => ({
    id: "item-1", status: "scheduled", revision: 1, recipients: [{ email: "real@person.test" }], cc: [], bcc: [], threadId: "18c1",
    subject: content.subject, text: content.text, html: content.html, attachments: [], approval: { reviewedBy: "owner" },
  });
  let item = queued();
  portal["GET /api/email-queue/items/item-1"] = () => ({ item });
  assert.equal((await mailStatus(root, { api, website })).status, "scheduled");
  assert.equal(store.read("operator", "case.json").delivery.downloads.length, 2);
  assert.ok(store.read("operator", "case.json").delivery.restoreRequestedAt);
  item = { ...queued(), recipients: [{ email: "real@person.test" }, { email: "other@person.test" }] };
  assert.equal((await mailStatus(root, { api, website })).status, "content_drift");
  item = { ...queued(), attachments: [{ fileId: "unexpected" }] };
  assert.equal((await mailStatus(root, { api, website })).sendAllowed, false);
  item = { ...queued(), text: "edited" };
  assert.equal((await mailStatus(root, { api, website })).sendAllowed, false);
  item = { ...queued(), status: "sent", receipt: { messageId: "m-1", sentAt: "2026-01-02T00:00:00Z" } };
  assert.equal((await mailStatus(root, { api, website })).sentAt, "2026-01-02T00:00:00Z");
  assert.equal(store.read("operator", "case.json").mail.messageId, "m-1");
  await assert.rejects(draftMail(root, options), { code: "already_sent" });
  assert.ok((await syncDelivery(root, { website, expire: true })).deletedAt);
});

test("a synthetic draft prepares a download link and queues nothing", async (t) => {
  const { flow, key, root, store } = setup(t);
  const website = fakeWebsite();
  const options = { api: null, website, thread: "t", originalSubject: "Delete my data", now: Date.UTC(2026, 0, 1) };
  flow.discover();
  flow.export();
  flow.erase({ approval: approvalFor(root, "erase"), key });
  await assert.rejects(draftMail(root, options), { code: "scope_unresolved_or_unconfirmed" });
  resolveAll(flow);
  flow.receipt({ confirmComplete: true });
  const result = await draftMail(root, options);
  assert.equal(result.queued, false);
  assert.match(readSyntheticDraft(root).text, /https:\/\/datatalks\.club\/privacy\/export\/#/);
  assert.equal("attachments" in readSyntheticDraft(root), false);
  assert.ok(store.read("operator", "case.json").delivery.expiresAt);
  assert.throws(() => flow.authorizeReplay(), { code: "replay_approval_unavailable" });
  await syncDelivery(root, { website });
  flow.authorizeReplay();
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
  assert.equal(JSON.parse(template.stdout).agreed, true);
});

test("the synthetic check passes end to end", () => {
  const result = spawnSync(process.execPath, [bin, "erasure", "synthetic-check", "--synthetic", "--retention-seconds", "60", "--json"], { encoding: "utf8" });
  assert.equal(result.status, 0);
  const report = JSON.parse(result.stdout);
  assert.equal(report.fixtureRoundTrip, "passed");
  assert.equal(report.externalDispatches, 0);
});


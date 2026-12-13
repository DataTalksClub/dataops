import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";

import { openStore } from "../src/privacy/case-store.mjs";
import { fixture, reapplyOnRestoredCopy, sources, subject, verifyAbsent } from "../src/privacy/synthetic.mjs";
import { initialize, openWorkflow, syntheticApproval } from "../src/privacy/workflow.mjs";

function setup(t, options = {}) {
  const parent = mkdtempSync(join(tmpdir(), "dataops-privacy-test-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, "case");
  let time = Date.UTC(2026, 0, 1);
  initialize(root, 60, time);
  return {
    key: randomBytes(32),
    root,
    store: openStore(root),
    workflow: openWorkflow(root, { clock: () => time, ...options }),
    advance: () => { time += 60_000; },
  };
}

test("exports verified subject fields before mutation, picks up a lost acknowledgement and verifies fresh absence", (t) => {
  let failed = false;
  let verifiedExportBeforeDelete = false;
  const { root, store, workflow, key } = setup(t, {
    afterErase(source) {
      if (source !== "website" || failed) return;
      const portable = store.read("recipient", "data.json");
      assert.deepEqual(portable.verifiedIdentity, subject);
      assert.equal(portable.sources.website.registrations[0].event, "Synthetic Workshop");
      assert.doesNotMatch(JSON.stringify(portable), /another-person|fixture-credential|secret/);
      assert.match(readFileSync(join(root, "recipient", "inventory.md"), "utf8"), /website \/ registrations/);
      assert.doesNotMatch(readFileSync(join(root, "restricted", "snapshot.json"), "utf8"), /example.invalid|Privacy Drill/);
      verifiedExportBeforeDelete = true;
      failed = true;
      throw new Error("failed ack");
    },
  });
  const result = workflow.run("preview");
  assert.equal(result.coverageStatus, "partial");
  assert.equal(result.coverage.legacyCmp.status, "unverified");
  assert.equal(result.coverage.slackModerationArchive.status, "unverified");
  assert.equal(result.coverage.externalSlack.status, "external");
  assert.equal(result.coverage.mailchimp.status, "excluded");
  assert.deepEqual(store.read("operator", "preview.json").verifiedIdentity, subject);
  const authorization = { approval: syntheticApproval(root, "erase"), key };
  assert.throws(() => workflow.run("erase", { ...authorization, approval: "wrong" }), /erase_not_authorized/);
  const first = workflow.run("erase", authorization);
  assert.equal(first.status, "partial");
  assert.deepEqual(first.verifiedSources, ["relay"]);
  assert.ok(verifiedExportBeforeDelete);
  assert.match(readFileSync(join(root, "recipient", "receipt.md"), "utf8"), /restricted recovery copy still exists/);

  const resumed = openWorkflow(root, { clock: () => Date.UTC(2026, 0, 1) }).run("erase", authorization);
  assert.equal(resumed.status, "ok");
  assert.deepEqual(resumed.verifiedSources, sources);
  const db = store.read("operator", "fixture.json").data;
  for (const source of sources) verifyAbsent(db, source);
  assert.equal(db.website.accounts[0].id, "fixture-other");
  assert.deepEqual(workflow.run("erase", authorization).verifiedSources, sources);
  assert.equal(store.read("operator", "workflow.json").audit.filter(({ event }) => event === "erase_verified").length, 2);
});

test("replay enforces separate authorization, authentication, collision checks and expiration", (t) => {
  const { root, workflow, store, key, advance } = setup(t);
  workflow.run("preview");
  const erase = { approval: syntheticApproval(root, "erase"), key };
  workflow.run("erase", erase);
  assert.throws(() => workflow.run("replay", erase), /replay_not_authorized/);
  workflow.run("authorize-replay");
  const replay = { approval: syntheticApproval(root, "replay"), key };
  assert.throws(() => workflow.run("replay", { ...replay, key: randomBytes(32) }));

  const before = store.read("operator", "fixture.json");
  const conflicting = structuredClone(before);
  conflicting.data.website.registrations.push({ id: "registration-fixture", accountId: "fixture-other" });
  store.write("operator", "fixture.json", conflicting);
  assert.throws(() => workflow.run("replay", replay), /relationship_collision/);
  assert.deepEqual(store.read("operator", "fixture.json"), conflicting);
  store.write("operator", "fixture.json", before);
  assert.equal(workflow.run("replay", replay).replayed, true);
  assert.equal(workflow.run("replay", replay).replayed, true);
  const after = store.read("operator", "fixture.json").data;
  assert.equal(after.website.registrations[0].accountId, subject.id);
  assert.equal(after.relay.contacts.length, 1);
  assert.equal(after.relay.contacts[0].deliveryDisabled, true);
  assert.deepEqual(after.relay.subscriptionHistory, []);
  assert.equal(store.read("operator", "workflow.json").audit.filter(({ event }) => event === "replay_completed").length, 1);

  const restored = reapplyOnRestoredCopy(fixture(), workflow.run("restore-drill").verifiedSources);
  for (const source of sources) verifyAbsent(restored, source);
  assert.equal(restored.website.accounts[0].id, "fixture-other");

  advance();
  assert.equal(workflow.run("expire").restrictedCopy, false);
  assert.equal(workflow.run("expire").restrictedCopy, false);
  assert.match(readFileSync(join(root, "recipient", "receipt.md"), "utf8"), /recovery copy was removed.*authorized synthetic replay|authorized synthetic replay[\s\S]*recovery copy was removed/);
  if (process.platform !== "win32") assert.equal(statSync(join(root, "recipient", "data.json")).mode & 0o777, 0o600);
});

test("preview treats ambiguity as partial and retries refuse drift or expired snapshots", (t) => {
  const { root, workflow, store, key, advance } = setup(t);
  const original = store.read("operator", "fixture.json");
  const changed = structuredClone(original);
  changed.data.website.accounts[0].email = "different@example.invalid";
  store.write("operator", "fixture.json", changed);
  assert.equal(workflow.run("preview").status, "partial");
  assert.equal(syntheticApproval(root, "erase"), null);
  store.write("operator", "fixture.json", original);
  workflow.run("preview");
  const erase = { approval: syntheticApproval(root, "erase"), key };
  changed.data.website.accounts[0].email = subject.email;
  changed.data.website.accounts[0].displayName = "Changed synthetic subject";
  store.write("operator", "fixture.json", changed);
  assert.throws(() => workflow.run("erase", erase), /preview_stale/);
  store.write("operator", "fixture.json", original);
  workflow.run("erase", erase);
  workflow.run("authorize-replay");
  advance();
  assert.throws(() => workflow.run("replay", { approval: syntheticApproval(root, "replay"), key }), /snapshot_expired_or_missing/);
  assert.equal(store.exists("restricted", "snapshot.json"), true);
  workflow.run("expire");
  assert.equal(store.exists("restricted", "snapshot.json"), false);
});

test("CLI has no real-data mode and runs the fixed synthetic round trip without sending", () => {
  const cli = fileURLToPath(new URL("../bin/dataops.mjs", import.meta.url));
  const call = (...args) => spawnSync(process.execPath, [cli, "privacy", ...args], { encoding: "utf8" });
  assert.equal(call("preview").status, 3);
  assert.equal(call("init", "--synthetic", "--case-dir", "/unused").status, 2);
  assert.equal(call("preview", "--synthetic", "--email", subject.email).status, 2);
  const drill = call("synthetic-check", "--synthetic", "--retention-seconds", "60", "--json");
  assert.equal(drill.status, 0, drill.stderr);
  assert.deepEqual(JSON.parse(drill.stdout), {
    mode: "synthetic",
    status: "ok",
    coverageStatus: "partial",
    fixtureRoundTrip: "passed",
    deployedPortalHealth: "unchecked",
    externalDispatches: 0,
  });
  assert.doesNotMatch(drill.stdout + drill.stderr, /example.invalid|fixture-credential/);
});

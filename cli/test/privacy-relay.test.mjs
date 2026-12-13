import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

const cli = fileURLToPath(new URL("../bin/dataops.mjs", import.meta.url));

function launcher(t, body) {
  const temp = mkdtempSync(join(tmpdir(), "relay-privacy-launcher-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const executable = join(temp, "relay");
  writeFileSync(executable, `#!${process.execPath}\n${body}\n`, { mode: 0o700 });
  return executable;
}

function check(executable) {
  return spawnSync(process.execPath, [
    cli, "privacy", "synthetic-check", "--synthetic", "--retention-seconds", "60",
    "--relay-adapter", executable, "--json",
  ], { encoding: "utf8" });
}

test("DataOps writes the Relay export before erasing and verifies the subprocess round trip", (t) => {
  const result = check(launcher(t, `
    const assert = require("node:assert/strict");
    const fs = require("node:fs");
    const path = require("node:path");
    assert.equal(process.argv[2], "--case-dir");
    const directory = process.argv[3];
    const request = JSON.parse(fs.readFileSync(0, "utf8"));
    assert.equal(request.mode, "synthetic");
    assert.equal(request.version, 1);
    const order = ["init", "export", "erase", "erase", "verify", "authorize-restore", "restore"];
    const state = path.join(directory, "state");
    if (request.action === "init") fs.mkdirSync(directory);
    const index = fs.existsSync(state) ? Number(fs.readFileSync(state, "utf8")) : 0;
    assert.equal(request.action, order[index]);
    fs.writeFileSync(state, String(index + 1));
    const eraseApproval = "e".repeat(64);
    const restoreApproval = "a".repeat(64);
    const counts = { "mailing.contact": 1 };
    const recipient = { "mailing.contact": [{ email: "private-fixture@example.test" }] };
    const results = [
      {},
      { coverage: { status: "partial" }, approval: eraseApproval, counts, recipient },
      { restrictedCopy: true, counts },
      { verifiedAbsent: true },
      { verifiedAbsent: true, controlUnchanged: true, counts: { "mailing.contact": 0 } },
      { approval: restoreApproval },
      { restoredExactly: true, isolatedDatabase: true, counts }
    ];
    if (request.action === "erase") {
      const prepared = JSON.parse(fs.readFileSync(path.join(directory, "../case/recipient/relay-data.json"), "utf8"));
      assert.deepEqual(prepared.records, recipient);
      assert.equal(request.approval, eraseApproval);
      assert.equal(Buffer.from(request.key, "base64").length, 32);
    }
    if (request.action === "restore") assert.equal(request.approval, restoreApproval);
    console.log(JSON.stringify({version: 1, mode: request.mode, status: "ok", action: request.action, ...results[index]}));
  `));
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).relayAdapter, {
    status: "passed", coverageStatus: "partial", recordTypes: 1, recordCount: 1, verifiedAbsent: true,
    restoredExactly: true, controlUnchanged: true,
  });
  assert.doesNotMatch(result.stdout + result.stderr, /private-fixture|approval|key/);
});

test("DataOps fails if the Relay adapter fails and suppresses its private output", (t) => {
  const result = check(launcher(t, `
    console.log("private-fixture@example.test");
    console.error("sensitive child error");
    process.exit(1);
  `));
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout + result.stderr, /private-fixture|sensitive child/);
});

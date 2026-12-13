import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";

import { run } from "../src/cli.mjs";
import { slackModeration } from "../src/privacy/slack-moderation.mjs";

function adapter(t, code) {
  const bin = mkdtempSync(join(tmpdir(), "dataops-slack-privacy-test-"));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(bin, { recursive: true, force: true });
  });
  process.env.PATH = [bin, path].join(delimiter);
  const shim = join(bin, "slack-moderation");
  writeFileSync(shim, `#!${process.execPath}\n${code}\n`);
  chmodSync(shim, 0o700);
}

const io = { print() {} };
const request = { _: [], json: true, synthetic: true, operation: "synthetic-check", retentionSeconds: "60" };

test("Slack privacy invokes the synthetic adapter with its fixed protocol and returns sanitized evidence", (t) => {
  adapter(t, `
    if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(
        ["privacy","synthetic-check","--synthetic","--retention-seconds=60"])) process.exit(1);
    console.error("private diagnostic");
    console.log(JSON.stringify({ protocol: 1, source: "slack-moderation-poller", mode: "synthetic",
      status: "ok", eraseVerified: true, retryVerified: true, restoreVerified: true, expired: true,
      exported: { seen: 1, private: "private-message" }, externalDispatches: 0, private: "private-detail" }));
  `);
  const result = slackModeration(request, io);
  assert.equal(result.status, "ok");
  assert.equal(result.coverageStatus, "partial");
  assert.match(result.coverage.slackModerationArchive, /unverified/);
  assert.equal(result.restoreVerified, true);
  assert.deepEqual(result.exported, { seen: 1 });
  assert.doesNotMatch(JSON.stringify(result), /private/);
});

test("Slack privacy blocks real identifiers and sanitizes unexpected adapter output", (t) => {
  assert.throws(() => slackModeration({ ...request, synthetic: false }, io), /requires --synthetic/);
  assert.throws(() => slackModeration({ ...request, subject: "private@example.invalid" }, io), /supported/);
  adapter(t, `console.log(JSON.stringify({error: "private@example.invalid"})); process.exit(7);`);
  const result = slackModeration(request, io);
  assert.equal(result.status, "partial");
  assert.equal(result.error, "slack_moderation_adapter_failed");
  assert.doesNotMatch(JSON.stringify(result), /example.invalid/);
});

test("the DataOps synthetic drill includes the Slack moderation subprocess", async (t) => {
  adapter(t, `
    console.log(JSON.stringify({ protocol: 1, source: "slack-moderation-poller", mode: "synthetic",
      status: "ok", eraseVerified: true, retryVerified: true, restoreVerified: true, expired: true,
      exported: { seen: 1 }, externalDispatches: 0 }));
  `);
  const output = [];
  const capture = { log: (line) => output.push(line), error: (line) => output.push(line) };
  const flags = ["--synthetic", "--retention-seconds", "60", "--json"];
  assert.equal(await run(["privacy", "synthetic-check", "--slack-moderation", ...flags], capture), 0);
  assert.equal(JSON.parse(output.pop()).slackModerationAdapter.restoreVerified, true);
  assert.equal(await run(["privacy", "slack-moderation", "--operation", "synthetic-check", ...flags], capture), 0);
  assert.equal(JSON.parse(output.pop()).restoreVerified, true);
});

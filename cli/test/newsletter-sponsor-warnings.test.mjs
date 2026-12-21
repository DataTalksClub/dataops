import assert from "node:assert/strict";
import { test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

test("newsletter doc update and sponsor-sync print advisories and exit successfully", async () => {
  const warning = "Please carefully reconsider the sponsored block. It is too long.";
  fakePortal({
    "PUT /api/sponsor-docs/sdoc-test": () => ({ doc: { id: "sdoc-test", status: "draft", version: 3, warnings: [warning] } }),
    "POST /api/newsletter-issues/900/draft/sponsor-sync": () => ({ summary: "already staged", warnings: [warning] }),
  });

  for (const command of [
    ["doc", "update", "sdoc-test", "--status", "draft"],
    ["sponsor-sync", "900", "--slot", "primary"],
  ]) {
    const io = captureIo();
    assert.equal(await run(["newsletter", ...command], io), 0, io.errors.join("\n"));
    assert.ok(io.text().includes(`Warning: ${warning}`));
  }
});

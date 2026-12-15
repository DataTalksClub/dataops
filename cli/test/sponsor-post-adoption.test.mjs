import assert from "node:assert/strict";
import { test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");
const deal = "fixture-deal";
const route = `POST /api/sponsor-crm/deals/${deal}/adopt-sponsor-post`;
const token = "b".repeat(64);

test("sponsor-post adoption previews by default and sends only the reviewed token on apply", async () => {
  const calls = fakePortal({ [route]: { outcome: "preview", reviewToken: token } });
  assert.equal(await run(["sponsors", "adopt-post", deal, "--json"], captureIo()), 0);
  assert.deepEqual(calls.at(-1).body, {});
  assert.equal(await run(["sponsors", "adopt-post", deal, "--apply", "--json"], captureIo()), 2);
  assert.equal(await run(["sponsors", "adopt-post", deal, "--review-token", token, "--json"], captureIo()), 2);
  assert.equal(calls.length, 1);
  assert.equal(await run(["sponsors", "adopt-post", deal, "--apply", "--review-token", token, "--json"], captureIo()), 0);
  assert.deepEqual(calls.at(-1).body, { reviewToken: token });
});

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

const template = { id: "tpl-post", type: "sponsor-post", name: "Sponsored social post", revision: "r", version: 1 };
const routes = {
  "GET /api/templates/sponsor-post": { status: 404, body: { error: "Template not found" } },
  "GET /api/templates": { templates: [template] },
};

describe("cards create for a sponsored post", () => {
  test("--deal and --dry-run are sent and the planned Tasks are printed", async () => {
    const calls = fakePortal({
      ...routes,
      "POST /api/cards": {
        dryRun: true,
        card: { title: "Acme - sponsored post", dealId: "deal-1", excludedTemplateTasks: { refs: ["sow-signed"], reason: "Prepaid deal" } },
        tasks: [
          { id: "t1", ref: "payment-confirmation", description: "Confirm the payment", date: "2027-01-17" },
          { id: "t2", ref: "publish-after-payment#1", description: "Publish post 1", date: "2027-01-20", dependsOn: ["t1"] },
          { id: "t3", ref: "publish-after-payment#2", description: "Publish post 2", date: "2027-01-20", dependsOn: ["t1"] },
        ],
      },
    });
    const io = captureIo();
    assert.equal(await run(["cards", "create", "--template", "sponsor-post", "--deal", "deal-1", "--date", "2027-01-20", "--count", "posts=2", "--dry-run"], io), 0);
    assert.deepEqual(calls.at(-1).body, {
      anchorDate: "2027-01-20", templateId: "tpl-post", dealId: "deal-1", counts: { posts: 2 }, dryRun: true,
    });
    const text = io.text();
    assert.match(text, /Dry run: would create Card "Acme - sponsored post" with 3 Tasks for deal deal-1; nothing was written/);
    assert.match(text, /Left out: sow-signed/);
    assert.match(text, /publish-after-payment#2.*\[after: payment-confirmation\]/);
  });
});

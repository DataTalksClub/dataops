import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

afterEach(() => { globalThis.fetch = realFetch; });

// Sanitized fixture in the batch preview's shape: invented Cards and counts.
const PREVIEW = {
  results: [
    {
      cardId: "card-a", status: "ready",
      preview: {
        cardId: "card-a", cardVersion: 3, templateId: "example-template", state: "behind",
        sourceTemplateVersion: 2, targetTemplateVersion: 3, previewToken: "a".repeat(64),
        counts: { cardFields: 1, added: 2, updated: 1, skipped: 0, removed: 1, retainedCompleted: 0, reordered: 0, operatorOverrides: 0 },
      },
    },
    {
      cardId: "card-b", status: "ready",
      preview: {
        cardId: "card-b", cardVersion: 1, templateId: "example-template", state: "current",
        sourceTemplateVersion: 3, targetTemplateVersion: 3, previewToken: "b".repeat(64),
        counts: { cardFields: 0, added: 0, updated: 0, skipped: 0, removed: 0, retainedCompleted: 0, reordered: 0, operatorOverrides: 0 },
      },
    },
    { cardId: "card-c", status: "failed", httpStatus: 404, error: "Card not found" },
  ],
};

test("template-updates-preview posts the ids to the preview route only and summarizes", async () => {
  const calls = fakePortal({
    "POST /api/cards/template-updates/preview": { status: 207, body: PREVIEW },
  });
  const io = captureIo();
  assert.equal(await run(["cards", "template-updates-preview", "card-a", "card-b", "card-c"], io), 0);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.route}`), ["POST /api/cards/template-updates/preview"]);
  assert.deepEqual(calls[0].body, { cardIds: ["card-a", "card-b", "card-c"] });
  const text = io.text();
  assert.match(text, /card-a\s+ready\s+behind\s+example-template v2 -> v3\s+1 card field, 2 added, 1 updated, 1 removed/);
  assert.match(text, /card-b\s+ready\s+current/);
  assert.match(text, /card-c\s+failed.*Card not found/);
  assert.match(text, /2 previewed: 1 current, 1 can update, 1 failed\. Nothing was applied/);
});

test("template-updates-preview --json returns the portal payload", async () => {
  fakePortal({ "POST /api/cards/template-updates/preview": PREVIEW });
  const io = captureIo();
  assert.equal(await run(["cards", "template-updates-preview", "card-a", "--json"], io), 0);
  assert.deepEqual(io.json(), PREVIEW);
});

test("template-updates-preview refuses empty, duplicate and oversized selections before calling", async () => {
  const calls = fakePortal({ "POST /api/cards/template-updates/preview": PREVIEW });
  assert.equal(await run(["cards", "template-updates-preview"], captureIo()), 2);
  assert.equal(await run(["cards", "template-updates-preview", "card-a", "card-a"], captureIo()), 2);
  const many = Array.from({ length: 26 }, (_, index) => `card-${index}`);
  assert.equal(await run(["cards", "template-updates-preview", ...many], captureIo()), 2);
  assert.equal(calls.length, 0);
});

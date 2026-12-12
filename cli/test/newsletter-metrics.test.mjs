import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

const current = {
  id: "issue-1",
  label: "Weekly #303",
  publicationDate: "2026-11-16",
  kind: "weekly",
  version: 3,
  stats: { sent: 131002, opens: 34886 },
  slots: { primary: { sponsor: "Astronomer" }, secondary: {} },
};

function portal(updated = {}) {
  return fakePortal({
    "GET /api/newsletter-issues/issue-1": () => current,
    "PUT /api/newsletter-issues/issue-1": (call) => ({
      ...current,
      version: current.version + 1,
      stats: { ...(current.stats || {}), ...(call.body.stats || {}) },
      ...(updated(call) || {}),
    }),
  });
}

describe("newsletter metrics delivered", () => {
  test("stores Relay delivered separately from sent", async () => {
    const calls = portal(() => ({}));
    const io = captureIo();
    assert.equal(await run(["newsletter", "metrics", "issue-1", "primary", "--sent", "131002", "--delivered", "130936", "--opens", "34886"], io), 0);
    const put = calls.find((call) => call.method === "PUT");
    assert.deepEqual(put.body.stats, { sent: 131002, delivered: 130936, opens: 34886, openRate: 26.63 });
    assert.match(io.text(), /130,936 delivered/);
  });

  test("reports post-date rescheduling", async () => {
    portal(() => ({ statsReschedule: { postDate: "2026-11-23", dueDate: "2026-11-30", moved: 2 } }));
    const io = captureIo();
    assert.equal(await run(["newsletter", "metrics", "issue-1", "primary", "--linkedin-post", "https://www.linkedin.com/posts/x"], io), 0);
    assert.match(io.text(), /Posts live 2026-11-23: moved 2 open stats task\(s\) to 2026-11-30/);
  });

  test("rejects a non-numeric delivered count", async () => {
    portal();
    const io = captureIo();
    assert.notEqual(await run(["newsletter", "metrics", "issue-1", "--delivered", "many"], io), 0);
  });
});

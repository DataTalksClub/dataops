import assert from "node:assert/strict";
import { beforeEach, describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");
const { ApiError } = await import("../src/api.mjs");
const { EXIT, errorPayload, hintFor } = await import("../src/errors.mjs");

const message = "Exclusive CRM reference is already claimed";
const holder = { id: "k1", displayName: "Reserved Co Synthetic", domain: "reserved.example", active: true };
const REFUSAL = {
  error: message,
  code: "domain_claimed",
  domain: "reserved.example",
  claim: { organizationId: "k1", organization: holder, stale: false },
  organizations: [holder],
};

describe("CLI domain claim errors", () => {
  beforeEach(() => {
    isolateConfig();
  });

  function fake(routes) {
    const calls = fakePortal(routes);
    return { calls, restore: () => { delete globalThis.fetch; } };
  }

  test("the error payload keeps only the domain and the company behind it", () => {
    const body = {
      ...REFUSAL,
      claim: { ...REFUSAL.claim, internal: "synthetic-private-detail" },
      organizations: [{ id: "k1", notes: "synthetic-private-note" }],
      token: "synthetic-secret-not-for-cli",
    };
    const result = errorPayload(new ApiError(409, body, "https://portal.test/api/sponsor-crm/organizations"));
    assert.deepEqual(result, {
      error: {
        message, exitCode: EXIT.conflict, status: 409, code: "domain_claimed",
        details: { domain: "reserved.example", claimedBy: { id: "k1", displayName: "Reserved Co Synthetic", stale: false } },
      },
    });
    assert.doesNotMatch(JSON.stringify(result), /synthetic-private|synthetic-secret|internal|token/);
    for (const [status, value] of [
      [500, body],
      [409, { error: "Unrelated conflict", code: "other" }],
      [409, { error: message, code: "domain_claimed" }],
      [409, { ...body, domain: { nested: "hidden" } }],
    ]) {
      assert.equal(errorPayload(new ApiError(status, value, "https://portal.test/api/example")).error.details, undefined);
    }
  });

  test("a stale claim is named as stale", () => {
    const error = new ApiError(409, { ...REFUSAL, claim: { organizationId: "gone-org", organization: null, stale: true } }, "https://portal.test/api/sponsor-crm/organizations");
    assert.deepEqual(errorPayload(error).error.details.claimedBy, { id: "gone-org", stale: true });
    assert.match(hintFor(error), /Domain reserved\.example is claimed by organization gone-org, which no longer exists/);
  });

  test("company create refused on a claimed domain exits 5 and points at the holder", async () => {
    const io = captureIo();
    const { calls, restore } = fake({ "POST /api/sponsor-crm/organizations": { status: 409, body: REFUSAL } });
    const args = ["crm", "company", "create", "--data", '{"displayName":"Second Company","domain":"reserved.example"}'];
    try {
      assert.equal(await run([...args, "--json"], io), EXIT.conflict);
      assert.equal(calls[0].body.domain, "reserved.example");
      assert.deepEqual(JSON.parse(io.errors[0]), errorPayload(new ApiError(409, REFUSAL, "https://portal.test/api/sponsor-crm/organizations")));

      const human = captureIo();
      assert.equal(await run(args, human), EXIT.conflict);
      assert.deepEqual(human.errors, [
        `error: ${message}`,
        "Domain reserved.example belongs to Reserved Co Synthetic. Open it: dataops crm company show k1",
      ]);
    } finally {
      restore();
    }
  });
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { isolateConfig, fakePortal } from "./helpers.mjs";
isolateConfig();
const sponsors = await import("../src/commands/sponsors.mjs");
const lines = [];
const io = { print: (line) => lines.push(String(line)) };

const draft = {
  dryRun: true, dealId: "deal-1", templateRevision: "rev-1",
  signers: [{ email: "pat@example.test", name: "Pat" }], deliverables: ["X post - planned 2027-01-20"], missing: [],
  text: "Synthetic Statement of Work\n- X post - planned 2027-01-20",
};

test("sponsors sow is a dry run that prints the exact text and what is missing", async () => {
  lines.length = 0;
  const calls = fakePortal({ "POST /api/sponsor-crm/contracts/sow": { ...draft, missing: ["INVOICE_NUMBER"] } });
  await sponsors.sow({ _: ["deal-1"], set: ["INVOICE_DUE_DATE=2027-01-16", "SPONSOR_ADDRESS=1 Example Street; City"] }, io);
  assert.deepEqual(calls[0].body, { dealId: "deal-1", overrides: { INVOICE_DUE_DATE: "2027-01-16", SPONSOR_ADDRESS: "1 Example Street; City" } });
  const out = lines.join("\n");
  assert.match(out, /DRY RUN - nothing created, nobody contacted/);
  assert.match(out, /missing fields\W+INVOICE_NUMBER/);
  assert.match(out, /Synthetic Statement of Work/);
  assert.match(out, /Fill the missing fields with --set/);
});

test("sponsors sow --link --owner-approved creates the request and prints one link per signer", async () => {
  lines.length = 0;
  const calls = fakePortal({ "POST /api/sponsor-crm/contracts/sow": { status: 201, body: { id: "c1", status: "sent", linkOnly: true, links: [
    { email: "pat@example.test", link: "https://portal.test/contracts/c1?token=a" }, { email: "sam@example.test", link: "https://portal.test/contracts/c1?token=b" }] } } });
  await sponsors.sow({ _: [], link: "deal-1", ownerApproved: true, signer: "pat@example.test,sam@example.test", expiresDays: "3" }, io);
  assert.deepEqual(calls[0].body, {
    dealId: "deal-1", signers: [{ email: "pat@example.test" }, { email: "sam@example.test" }], linkOnly: true, ownerApproved: true, expiresDays: 3,
  });
  const out = lines.join("\n");
  assert.match(out, /Created Statement of Work signing request c1/);
  assert.match(out, /No email was sent \(link only\)/);
  assert.match(out, /Signing link 2 \(sam@example\.test\)/);
});

test("sponsors sow rejects a malformed --set and --link with --send", async () => {
  await assert.rejects(() => sponsors.sow({ _: ["deal-1"], set: "invoice=1" }, io), /FIELD=VALUE/);
  await assert.rejects(() => sponsors.sow({ _: ["deal-1"], link: true, send: true }, io), /not both/);
});

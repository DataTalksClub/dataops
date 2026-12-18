import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateConfig, fakePortal } from "./helpers.mjs";
isolateConfig();
const esign = await import("../src/commands/esign.mjs");

const dir = mkdtempSync(join(tmpdir(), "esign-"));
const pdfPath = join(dir, "contract.pdf");
writeFileSync(pdfPath, "%PDF-1.4 test");
const lines = [];
const io = { print: (line) => lines.push(String(line)) };

test("esign request is a dry run unless --send is given", async () => {
  lines.length = 0;
  const calls = fakePortal({ "POST /api/contracts/esign": ({ body }) => ({ dryRun: true, status: "not-created", document: { title: "contract", pages: 1, sizeBytes: 13, sha256: "ab", alreadySignedBy: ["Alexey"], signers: body.signers.map((item) => ({ name: item.email, ...item })) } }) });
  const result = await esign.request({ _: [pdfPath], signer: "dev@example.test" }, io);
  assert.equal(result.dryRun, true);
  assert.equal(calls[0].body.send, false);
  assert.deepEqual(calls[0].body.signers, [{ email: "dev@example.test" }]);
  assert.equal(calls[0].body.filename, "contract.pdf");
  assert.equal(Buffer.from(calls[0].body.pdfBase64, "base64").toString(), "%PDF-1.4 test");
  assert.ok(lines.some((line) => line.includes("DRY RUN")));
});

test("esign request --send posts send=true with the record and prints link and status", async () => {
  lines.length = 0;
  const calls = fakePortal({ "POST /api/contracts/esign": { status: 201, body: { id: "e1", status: "sent", link: "https://portal.test/contracts/e1?token=t", links: [{ email: "dev@example.test", link: "https://portal.test/contracts/e1?token=t" }], emailDelivery: { state: "sent", to: "dev@example.test" } } } });
  const result = await esign.request({ _: [pdfPath], signer: "dev@example.test", record: "deal-1", option: "Option B", summaryUrl: "https://example.test/s", send: true }, io);
  assert.equal(calls[0].body.send, true);
  assert.deepEqual(calls[0].body.keyTerms, { option: "Option B", summaryUrl: "https://example.test/s" });
  assert.equal(calls[0].body.recordId, "deal-1");
  assert.equal(result.id, "e1");
  assert.ok(lines.some((line) => line.includes("Signing link 1 (dev@example.test): https://portal.test/contracts/e1?token=t")));
  assert.ok(lines.some((line) => line.includes("status sent")));
});

test("esign request needs --signer; a --send that swallowed the pdf path still works", async () => {
  await assert.rejects(() => esign.request({ _: [pdfPath] }, io), /signer/);
  const calls = fakePortal({ "POST /api/contracts/esign": { status: 201, body: { id: "e2", status: "sent" } } });
  await esign.request({ _: [], send: pdfPath, signer: "dev@example.test" }, io);
  assert.equal(calls[0].body.send, true);
});

test("esign resend refuses without --send; status joins the audit trail", async () => {
  await assert.rejects(() => esign.resend({ _: ["e1"] }, io), /--send/);
  fakePortal({
    "GET /api/contracts/e1": { id: "e1", status: "signed", document: { title: "T" }, signers: [{ name: "S", email: "dev@example.test", signedAt: "2026-12-05T10:00:00Z" }], signedPdf: { sha256: "abc" } },
    "GET /api/contracts/e1/audit": { items: [{ createdAt: "2026-12-05T10:00:00Z", action: "signed" }] },
  });
  const result = await esign.status({ _: ["e1"] }, io);
  assert.equal(result.status, "signed");
  assert.equal(result.audit.length, 1);
});

test("esign request dry-run and status display tuition-agreement record kind and attachment", async () => {
  lines.length = 0;
  const calls = fakePortal({
    "POST /api/contracts/esign": ({ body }) => ({
      dryRun: true,
      status: "not-created",
      document: {
        title: "Tuition Agreement",
        pages: 2,
        sizeBytes: 13,
        sha256: "deadbeef",
        alreadySignedBy: ["Alexey Grigorev (DataTalks.Club)"],
        signers: body.signers,
        recordId: body.recordId,
        recordKind: "tuition-agreement",
      },
    }),
  });
  const dry = await esign.request({ _: [pdfPath], signer: "dev@example.test", record: "tuition-1" }, io);
  assert.equal(dry.dryRun, true);
  assert.equal(calls[0].body.send, false);
  assert.equal(calls[0].body.recordId, "tuition-1");
  assert.ok(lines.some((line) => line.includes("tuition-agreement tuition-1")));

  lines.length = 0;
  fakePortal({
    "GET /api/contracts/e2": {
      id: "e2",
      status: "signed",
      recordId: "tuition-1",
      recordKind: "tuition-agreement",
      recordAttachmentId: "esign-e2",
      document: { title: "Tuition Agreement" },
      signers: [{ name: "Student", email: "dev@example.test", signedAt: "2026-12-10T10:00:00Z" }],
      signedPdf: { sha256: "abc123" },
    },
    "GET /api/contracts/e2/audit": { items: [{ createdAt: "2026-12-10T10:00:00Z", action: "completed" }] },
  });
  const status = await esign.status({ _: ["e2"] }, io);
  assert.equal(status.recordKind, "tuition-agreement");
  assert.equal(status.recordAttachmentId, "esign-e2");
  assert.ok(lines.some((line) => line.includes("tuition-agreement tuition-1")));
  assert.ok(lines.some((line) => line.includes("esign-e2")));
});

test("esign request takes several signers and --link asks for links without any email", async () => {
  lines.length = 0;
  const calls = fakePortal({ "POST /api/contracts/esign": { status: 201, body: { id: "e3", status: "sent", linkOnly: true, links: [
    { email: "a@example.test", link: "https://portal.test/contracts/e3?token=a" }, { email: "b@example.test", link: "https://portal.test/contracts/e3?token=b" }] } } });
  await esign.request({ _: [pdfPath], signer: "a@example.test, b@example.test", name: "Ann,Bo", link: true }, io);
  assert.deepEqual(calls[0].body.signers, [{ email: "a@example.test", name: "Ann" }, { email: "b@example.test", name: "Bo" }]);
  assert.equal(calls[0].body.linkOnly, true);
  assert.equal(calls[0].body.send, false);
  assert.ok(lines.some((line) => line.includes("No email was sent (link only)")));
  assert.ok(lines.some((line) => line.includes("Signing link 2 (b@example.test): https://portal.test/contracts/e3?token=b")));
  await assert.rejects(() => esign.request({ _: [pdfPath], signer: "a@example.test", link: true, send: true }, io), /not both/);
  await assert.rejects(() => esign.request({ _: [pdfPath], signer: "1@x.test,2@x.test,3@x.test,4@x.test,5@x.test,6@x.test" }, io), /one to five/);
});

test("esign trash lists recoverable documents and restores them without a delete", async () => {
  lines.length = 0;
  const contract = {
    id: "e4",
    document: { title: "Test agreement" },
    trashedAt: "2026-12-18T10:00:00Z",
    purgeAfter: "2027-02-16T10:00:00Z",
  };
  const calls = fakePortal({
    "POST /api/contracts/e4/trash": { contract },
    "GET /api/contracts/trash": { items: [contract] },
    "POST /api/contracts/e4/restore": { contract: { id: "e4", document: contract.document } },
  });
  assert.deepEqual(await esign.trash({ _: ["e4"] }, io), { contract });
  assert.deepEqual(await esign.list({ _: [], trash: true }, io), { items: [contract] });
  assert.deepEqual(await esign.restore({ _: ["e4"] }, io), {
    contract: { id: "e4", document: contract.document },
  });
  assert.equal(calls.length, 3);
  assert.ok(lines.some((line) => line.includes("dataops esign restore e4")));
  assert.ok(lines.some((line) => line.includes("Test agreement") && line.includes(contract.purgeAfter)));
  assert.ok(lines.some((line) => line.includes("Restored signing document e4")));
  await assert.rejects(() => esign.list({ _: [] }, io), /list --trash/);
  assert.equal(calls.length, 3);
});

test("template copies can be filled before starting signature collection", async () => {
  const detailsFile = join(dir, "student.json");
  const details = { name: "Test Student", email: "student@example.test", option: "2" };
  writeFileSync(detailsFile, JSON.stringify(details));
  const calls = fakePortal({
    "POST /api/contracts/templates/course/copy": { status: 201, body: { id: "draft-1", status: "draft" } },
    "PATCH /api/contracts/draft-1/draft": { id: "draft-1", status: "draft", studentDetails: { ...details, tuition: "US$799" } },
    "POST /api/contracts/draft-1/send": { contract: { id: "draft-1", status: "sent", linkOnly: true } },
  });
  const draft = await esign.copy({ _: ["course"], record: "tuition-1", json: true }, io);
  const filled = await esign.fill({ _: [draft.id, detailsFile], json: true }, io);
  assert.equal(filled.studentDetails.tuition, "US$799");
  await assert.rejects(() => esign.send({ _: [draft.id], json: true }, io), /--send or --link/);
  const result = await esign.send({ _: [draft.id], link: true, json: true }, io);
  assert.equal(result.contract.status, "sent");
  assert.deepEqual(calls.map(call => call.body), [{ recordId: "tuition-1" }, details, { linkOnly: true }]);
});

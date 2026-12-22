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

test("esign status displays tuition-agreement record kind and attachment", async () => {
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

test("esign template-preview posts the prefill and saves the rendered PDF", async () => {
  lines.length = 0;
  const out = join(dir, "preview.pdf");
  const calls = fakePortal({
    "POST /api/contracts/templates/course/preview": () => new Response(Buffer.from("%PDF-1.4 preview"), { status: 200, headers: { "Content-Type": "application/pdf" } }),
  });
  const result = await esign.templatePreview({ _: ["course"], out }, io);
  assert.equal(result.path, out);
  assert.deepEqual(calls[0].body, {});
  assert.ok(lines.some((line) => line.includes("Nothing was issued.")));
});

test("template copies can be filled before starting signature collection", async () => {
  const detailsFile = join(dir, "student.json");
  const details = { name: "Test Student", email: "student@example.test", option: "Option 2" };
  writeFileSync(detailsFile, JSON.stringify(details));
  const calls = fakePortal({
    "POST /api/contracts/templates/course/copy": { status: 201, body: { id: "draft-1", status: "draft" } },
    "PATCH /api/contracts/draft-1/draft": { id: "draft-1", status: "draft", studentDetails: { ...details, "option.tuition": "US$799" } },
    "POST /api/contracts/draft-1/send": { contract: { id: "draft-1", status: "sent", linkOnly: true } },
  });
  const draft = await esign.copy({ _: ["course"], record: "tuition-1", json: true }, io);
  const filled = await esign.fill({ _: [draft.id, detailsFile], json: true }, io);
  assert.equal(filled.studentDetails["option.tuition"], "US$799");
  await assert.rejects(() => esign.send({ _: [draft.id], json: true }, io), /--send or --link/);
  const result = await esign.send({ _: [draft.id], link: true, json: true }, io);
  assert.equal(result.contract.status, "sent");
  assert.deepEqual(calls.map(call => call.body), [{ recordId: "tuition-1" }, details, { linkOnly: true }]);
});

test("esign issue posts the YAML definition with the details, no template involved", async () => {
  const definitionFile = join(dir, "agreement.yaml");
  const detailsFile = join(dir, "details.json");
  writeFileSync(definitionFile, "title: One-off\nparties:\n  countersigner: {name: A B, email: a@example.test}\n");
  writeFileSync(detailsFile, JSON.stringify({ name: "Test Signer", email: "signer@example.test" }));
  const calls = fakePortal({
    "POST /api/contracts/issue": { id: "oneoff-1", status: "draft", signers: [] },
    "PUT /api/contracts/templates/one-off": { id: "one-off", state: "ready", title: "One-off" },
  });
  const issued = await esign.issue({ _: [definitionFile, detailsFile], record: "deal-1", json: true }, io);
  assert.equal(issued.id, "oneoff-1");
  assert.deepEqual(calls[0].body, {
    name: "Test Signer", email: "signer@example.test", recordId: "deal-1",
    yaml: "title: One-off\nparties:\n  countersigner: {name: A B, email: a@example.test}\n",
  });
  await esign.templateCreate({ _: ["one-off", definitionFile], json: true }, io);
  assert.equal(typeof calls[1].body.yaml, "string");
  assert.deepEqual(Object.keys(calls[1].body), ["yaml"]);
});

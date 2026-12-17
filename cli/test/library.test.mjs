import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

afterEach(() => {
  globalThis.fetch = realFetch;
});

function workDir() {
  return mkdtempSync(path.join(tmpdir(), "dataops-library-"));
}

const DOC = {
  id: "d-1",
  title: "Tax certificate",
  filename: "tax.pdf",
  dossier: "azav",
  docType: "certificate",
  lifecycle: "long-lived",
  sizeBytes: 9,
  sha256: createHash("sha256").update(Buffer.from("tax-bytes")).digest("hex"),
};

describe("library list/show/verify/archive/restore", () => {
  test("list filters by lifecycle and show prints it", async () => {
    const calls = fakePortal({
      "GET /api/document-library": { documents: { items: [DOC] } },
      "GET /api/document-library/d-1": { document: DOC },
    });
    const io = captureIo();
    assert.equal(await run(["library", "list", "--dossier", "azav", "--lifecycle", "long-lived"], io), 0);
    assert.ok(io.text().includes("Tax certificate"));
    assert.ok(io.text().includes("azav"));
    assert.ok(io.text().includes("long-lived"));
    assert.equal(calls[0].query.lifecycle, "long-lived");

    const showIo = captureIo();
    assert.equal(await run(["library", "show", "d-1"], showIo), 0);
    assert.ok(showIo.text().includes("d-1"));
    assert.ok(showIo.text().includes("long-lived"));
  });

  test("set-lifecycle updates only the lifecycle", async () => {
    const calls = fakePortal({
      "PATCH /api/document-library/d-1": { document: { ...DOC, lifecycle: "task-only" } },
    });
    const io = captureIo();
    assert.equal(await run(["library", "set-lifecycle", "d-1", "task-only"], io), 0);
    assert.deepEqual(calls[0].body, { lifecycle: "task-only" });
    assert.ok(io.text().includes("task-only"));
  });

  test("verify reports integrity and archive/restore round-trip", async () => {
    const calls = fakePortal({
      "POST /api/document-library/d-1/verify": { intact: true, expected: DOC.sha256, actual: DOC.sha256 },
      "POST /api/document-library/d-1/archive": { document: { ...DOC, archivedAt: "2026-12-01T00:00:00Z" } },
      "POST /api/document-library/d-1/restore": { document: DOC },
    });
    assert.equal(await run(["library", "verify", "d-1"], captureIo()), 0);
    assert.equal(await run(["library", "archive", "d-1", "--reason", "superseded"], captureIo()), 0);
    assert.equal(await run(["library", "restore", "d-1"], captureIo()), 0);
    assert.deepEqual(calls.map((call) => `${call.method} ${call.route}`), [
      "POST /api/document-library/d-1/verify",
      "POST /api/document-library/d-1/archive",
      "POST /api/document-library/d-1/restore",
    ]);
    assert.equal(calls[1].body.reason, "superseded");
  });
});

describe("library upload/download", () => {
  test("upload posts multipart fields and reports reuse", async () => {
    const dir = workDir();
    const input = path.join(dir, "tax.pdf");
    writeFileSync(input, "tax-bytes");
    const calls = fakePortal({
      "POST /api/document-library": { document: DOC, reused: true },
    });
    const io = captureIo();
    assert.equal(await run(["library", "upload", input, "--dossier", "azav", "--type", "certificate", "--tags", "tax,azav"], io), 0);
    assert.ok(io.text().includes("Already in the library as d-1"));
    const upload = calls.find((call) => call.route === "/api/document-library");
    assert.ok(upload.body.includes('name="dossier"'));
    assert.ok(upload.body.includes("azav"));
  });

  test("download verifies the sha256 before writing", async () => {
    const bytes = Buffer.from("tax-bytes");
    fakePortal({
      "GET /api/document-library/d-1": { document: DOC },
      "GET /api/document-library/d-1/download": { downloadUrl: "https://storage.test/d-1?sig=secret-sig", expiresIn: 300 },
      "GET /d-1": () => new Response(bytes, { status: 200 }),
    });
    const output = path.join(workDir(), "tax.pdf");
    const io = captureIo();
    assert.equal(await run(["library", "download", "d-1", "--output", output], io), 0);
    assert.deepEqual(readFileSync(output), bytes);
  });

  test("a sha256 mismatch writes nothing", async () => {
    const bytes = Buffer.from("lax-bytes");
    fakePortal({
      "GET /api/document-library/d-1": { document: DOC },
      "GET /api/document-library/d-1/download": { downloadUrl: "https://storage.test/d-1?sig=secret-sig", expiresIn: 300 },
      "GET /d-1": () => new Response(bytes, { status: 200 }),
    });
    const output = path.join(workDir(), "wrong.pdf");
    const io = captureIo();
    assert.notEqual(await run(["library", "download", "d-1", "--output", output], io), 0);
    assert.match(io.errors.join("\n"), /sha256/);
  });
});

describe("library filing from tasks and contracts", () => {
  test("file-from-task keeps the request shape", async () => {
    const calls = fakePortal({
      "POST /api/document-library/file-from-task": { document: { ...DOC, sourceTaskId: "t-1", sourceFileId: "f-1" }, reused: false },
    });
    const io = captureIo();
    assert.equal(await run(["library", "file-from-task", "t-1", "f-1", "--dossier", "azav"], io), 0);
    assert.ok(io.text().includes("the original is untouched"));
    assert.deepEqual(calls[0].body, { taskId: "t-1", fileId: "f-1", dossier: "azav" });
  });

  test("file-from-contract reuses without duplicating", async () => {
    const calls = fakePortal({
      "POST /api/document-library/file-from-contract": { document: { ...DOC, sourceContractId: "c-1" }, reused: true },
    });
    const io = captureIo();
    assert.equal(await run(["library", "file-from-contract", "c-1"], io), 0);
    assert.ok(io.text().includes("Already in the library"));
    assert.deepEqual(calls[0].body, { contractId: "c-1" });
  });
});

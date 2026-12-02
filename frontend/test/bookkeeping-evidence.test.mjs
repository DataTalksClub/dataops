import assert from "node:assert/strict";
import { test } from "node:test";

import { createBookkeepingEvidence } from "../src/surfaces/finance/bookkeeping-evidence.js";

test("statement evidence uses its native source download and leaves missing evidence closed", async (t) => {
  const originalOpen = Object.getOwnPropertyDescriptor(globalThis, "open");
  const tab = { location: {}, close() { this.closed = true; } };
  globalThis.open = () => tab;
  t.after(() => {
    if (originalOpen) Object.defineProperty(globalThis, "open", originalOpen);
    else delete globalThis.open;
  });

  const requests = [];
  const evidence = createBookkeepingEvidence({
    api: async (path) => {
      requests.push(path);
      return { downloadUrl: "https://files.example.test/document", url: "https://files.example.test/invoice" };
    },
    request: async (path) => {
      requests.push(path);
      if (path.endsWith("/linked-document")) return { statement: { documentId: "document-id" } };
      if (path.endsWith("/linked-artifact")) return { statement: { artifactId: "artifact-id" } };
      if (path.endsWith("/download")) return { downloadUrl: "https://files.example.test/artifact" };
      return { statement: {} };
    },
    workApiUrl: (path) => path,
  });

  await evidence.viewBankStatement("linked-document");
  assert.equal(tab.location.href, "https://files.example.test/document");
  assert.equal(tab.opener, null);
  await evidence.viewBankStatement("linked-artifact");
  assert.equal(tab.location.href, "https://files.example.test/artifact");
  await evidence.viewDocument("invoice:invoice-id");
  assert.equal(tab.location.href, "https://files.example.test/invoice");
  await assert.rejects(evidence.viewBankStatement("missing-evidence"), /no source file/);
  assert.equal(tab.closed, true);
  assert.deepEqual(requests, [
    "/api/reconcile/statements/linked-document",
    "/documents/document-id/download?disposition=inline",
    "/api/reconcile/statements/linked-artifact",
    "/api/artifacts/artifact-id/download",
    "/invoices/invoice-id/document",
    "/api/reconcile/statements/missing-evidence",
  ]);
});

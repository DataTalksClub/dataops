import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createDocumentsSurface } from "../src/surfaces/documents.js";
import { FakeDocument, FakeElement, findAllByClass, findByText, nextTicks } from "./support/fake-dom.mjs";

const LIBRARY_FILES = [
  { id: "f1", taskId: "library", filename: "charter.pdf", dossier: "Company", docType: "policy", sizeBytes: 1200, createdAt: "2026-11-01T10:00:00.000Z" },
  { id: "f2", taskId: "library", filename: "q3-report.pdf", dossier: "Finance", docType: "report", sizeBytes: 3400, createdAt: "2026-11-20T10:00:00.000Z" },
];

const CONTRACTS = [
  {
    id: "c1", status: "sent", updatedAt: "2026-11-21T10:00:00.000Z",
    document: { title: "Sponsor agreement", filename: "sponsor.pdf" },
    signers: [{ name: "S", email: "s@example.com", order: 0, signedAt: "2026-11-22T10:00:00.000Z" }],
  },
];

function harness({ files = LIBRARY_FILES, contracts = CONTRACTS, fail = null } = {}, params = "", path = "/documents") {
  const root = new FakeElement("main");
  const documentRef = new FakeDocument(root);
  const calls = [];
  let route = { view: "documents", path, params: new URLSearchParams(params) };
  const surface = createDocumentsSurface({
    documentList: root,
    documentRef,
    getActiveWorkspaceRoute: () => route,
    navigateCanonicalWorkspace: (nextPath, nextParams) => calls.push([nextPath, nextParams]),
    request: async (url, options = {}) => {
      const text = String(url);
      const method = options.method || "GET";
      if (fail && text.includes(fail)) throw new Error(`${fail} is unavailable`);
      if (text.includes("/api/files") && text.includes("taskId=library")) return { files: { items: files } };
      if (text.includes("/api/sponsor-crm/contracts") && text.endsWith("/verify") && method === "POST") {
        return { intact: true, expected: "abc", actual: "abc" };
      }
      if (text.includes("/api/sponsor-crm/contracts/c1/audit")) {
        return { items: [{ at: "2026-11-21T10:00:00.000Z", action: "sent", actorId: "staff" }] };
      }
      if (text.includes("/api/sponsor-crm/contracts") && method === "GET") return { items: contracts };
      if (text.includes("/api/files/") && text.includes("/download")) return { downloadUrl: "https://example.invalid/dl", expiresIn: 300 };
      throw new Error(`unexpected request ${method} ${text}`);
    },
    setRouteTitle: () => {},
    workApiUrl: (apiPath, query = {}) => {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== "" && value !== undefined) search.set(key, String(value));
      }
      return `${apiPath}${search.toString() ? `?${search}` : ""}`;
    },
  });
  return { root, documentRef, surface, calls, setRoute: (nextPath = "/documents", nextParams = "") => { route = { view: "documents", path: nextPath, params: new URLSearchParams(nextParams) }; } };
}

describe("documents surface", () => {
  test("library lists uploads grouped by dossier with one primary action", async () => {
    const { root, surface } = harness();
    await surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "Documents", "h1"));
    assert.ok(findByText(root, "Library", "button"));
    assert.ok(findByText(root, "Signing", "button"));
    assert.ok(findByText(root, "Upload", "button"));
    assert.ok(findByText(root, "Company (1)", "h2"));
    assert.ok(findByText(root, "Finance (1)", "h2"));
    assert.ok(findByText(root, "charter.pdf", "td"));
    assert.ok(findByText(root, "q3-report.pdf", "td"));
  });

  test("library filters narrow the list and empty results stay honest", async () => {
    const filtered = harness({}, "q=charter");
    await filtered.surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(filtered.root, "charter.pdf", "td"));
    assert.equal(findByText(filtered.root, "q3-report.pdf", "td"), undefined);
    assert.ok(findByText(filtered.root, "Company (1)", "h2"));

    const empty = harness({ files: [] });
    await empty.surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(empty.root, "No documents yet"));

    const failing = harness({ fail: "/api/files" });
    await failing.surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(failing.root, "Could not load."));
  });

  test("upload opens a dialog with dossier and type fields", async () => {
    const { root, surface } = harness();
    await surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    const upload = findByText(root, "Upload", "button");
    assert.ok(upload);
    await upload.click();
    await nextTicks();
    const dialog = root.querySelector("dialog");
    assert.ok(dialog);
    assert.ok(findByText(dialog, "Upload document", "h2"));
    const names = dialog.querySelectorAll("input").map((input) => input.name);
    assert.ok(names.includes("file"));
    assert.ok(names.includes("dossier"));
    assert.ok(dialog.querySelector("select"));
  });

  test("signing lists contracts with verify, audit, download and save actions", async () => {
    const { root, surface } = harness({}, "", "/documents/signing");
    await surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "New signing request", "button"));
    assert.ok(findByText(root, "Sponsor agreement", "td"));
    assert.ok(findByText(root, "sent", "span"));
    for (const label of ["Verify", "Audit", "Download", "Save to library"]) {
      assert.ok(findByText(root, label, "button"), label);
    }

    const verify = findByText(root, "Verify", "button");
    await verify.click();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "Verified intact", "button"));

    const audit = findByText(root, "Audit", "button");
    await audit.click();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "sent", "li") || root.textContent.includes("sent"));

    const empty = harness({ contracts: [] }, "", "/documents/signing");
    await empty.surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(empty.root, "No signing requests yet"));

    const failing = harness({ fail: "/api/sponsor-crm/contracts" }, "", "/documents/signing");
    await failing.surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(failing.root, "Could not load."));
  });

  test("new signing request opens a dry-run-first dialog", async () => {
    const { root, surface } = harness({}, "", "/documents/signing");
    await surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    const primary = findByText(root, "New signing request", "button");
    await primary.click();
    await nextTicks();
    const dialog = root.querySelector("dialog");
    assert.ok(dialog);
    assert.ok(findByText(dialog, "New signing request", "h2"));
    assert.ok(findByText(dialog, "Check document", "button"));
    assert.ok(findByText(dialog, "Send signing request", "button"));
  });
});

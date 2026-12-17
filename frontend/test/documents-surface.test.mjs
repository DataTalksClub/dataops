import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { canonicalWorkspaceUrl } from "../src/core/workspace.js";
import { createDocumentsSurface } from "../src/surfaces/documents.js";
import { FakeDocument, FakeElement, findByText, nextTicks } from "./support/fake-dom.mjs";

FakeElement.prototype.showModal ??= function showModal() { this.open = true; };
FakeElement.prototype.close ??= function close() { this.open = false; };

function harness({ library = { documents: { items: [] } }, contracts = { items: [] }, params = "", path = "/documents" } = {}) {
  const root = new FakeElement("main");
  const documentRef = new FakeDocument(root);
  const requests = [];
  const navigations = [];
  let route = { view: "documents", path, params: new URLSearchParams(params) };
  const surface = createDocumentsSurface({
    documentList: root,
    documentRef,
    getActiveWorkspaceRoute: () => route,
    navigateCanonicalWorkspace: (path, next = {}) => navigations.push([path, next]),
    request: async (url, options = {}) => {
      requests.push([String(url), options]);
      if (String(url).includes("/api/contracts")) return structuredClone(contracts);
      return structuredClone(library);
    },
    setRouteTitle: () => {},
    workApiUrl: (path) => path,
  });
  return { root, documentRef, surface, requests, navigations, setRoute: (nextPath = "/documents", nextParams = "") => {
    route = { view: "documents", path: nextPath, params: new URLSearchParams(nextParams) };
  } };
}

const LIBRARY = {
  documents: {
    items: [
      { id: "d1", title: "Tax certificate", filename: "tax.pdf", dossier: "azav", docType: "certificate", lifecycle: "long-lived", sizeBytes: 1234, sha256: "a".repeat(64), createdAt: "2026-11-01T00:00:00.000Z", storagePath: "library/x/tax.pdf" },
      { id: "d2", title: "Operating policy", filename: "policy.pdf", dossier: "operations", docType: "policy", lifecycle: "task-only", sizeBytes: 4321, sha256: "b".repeat(64), createdAt: "2026-11-02T00:00:00.000Z", storagePath: "library/x/policy.pdf" },
    ],
  },
};

describe("documents surface", () => {
  test("library groups records by dossier with two route tabs", async () => {
    const { root, surface } = harness({ library: LIBRARY });
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "Documents", "h1"));
    assert.ok(findByText(root, "Library", "a"));
    assert.ok(findByText(root, "Signing", "a"));
    assert.ok(findByText(root, "azav", "h2"));
    assert.ok(findByText(root, "operations", "h2"));
    assert.ok(findByText(root, "Tax certificate", "button"));
    assert.ok(findByText(root, "Operating policy", "button"));
    assert.ok(findByText(root, "Long-lived", "td"));
    assert.ok(findByText(root, "Task-only", "td"));
  });

  test("an empty library stays honest and search navigates canonically", async () => {
    const { root, surface, navigations } = harness();
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "No important records stored yet"));
    const form = root.querySelector("form");
    assert.ok(form);
    const search = form.querySelector("input");
    search.value = "azav";
    await form.dispatch("submit");
    assert.deepEqual(navigations, [["/documents", { q: "azav", dossier: "", type: "", lifecycle: "" }]]);
  });

  test("lifecycle filters the Library through the canonical route", async () => {
    const { root, surface, requests, navigations } = harness({ params: "lifecycle=task-only" });
    surface.renderDocumentsSurface();
    await nextTicks();
    assert.equal(requests[0][0], "/api/document-library?lifecycle=task-only");
    assert.ok(findByText(root, "No documents match"));
    const form = root.querySelector("form");
    const lifecycle = form.querySelector('[aria-label="Lifecycle"]');
    lifecycle.value = "long-lived";
    await form.dispatch("submit");
    assert.equal(navigations[0][1].lifecycle, "long-lived");
    assert.equal(canonicalWorkspaceUrl("/documents", new URLSearchParams("lifecycle=long-lived")), "/documents?lifecycle=long-lived");
  });

  test("library detail opens with verify and archive actions", async () => {
    const { root, documentRef, surface, requests } = harness({ library: LIBRARY });
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    const nameButton = findByText(root, "Tax certificate", "button");
    assert.ok(nameButton);
    await nameButton.click();
    await nextTicks();
    const dialog = documentRef.querySelector("dialog");
    assert.ok(dialog);
    assert.ok(findByText(dialog, "Long-lived", "dd"));
    assert.ok(findByText(dialog, "1.2 KB · sha256 aaaaaaaaaaaa…"));
    const verifyButton = findByText(dialog, "Verify", "button");
    assert.ok(verifyButton);
    await verifyButton.click();
    await nextTicks();
    await nextTicks();
    assert.ok(requests.some(([url, options]) => String(url).endsWith("/d1/verify") && options.method === "POST"));
  });

  test("a fetch failure offers retry without losing the tabs", async () => {
    const root = new FakeElement("main");
    const documentRef = new FakeDocument(root);
    const route = { view: "documents", path: "/documents", params: new URLSearchParams("") };
    const surface = createDocumentsSurface({
      documentList: root,
      documentRef,
      getActiveWorkspaceRoute: () => route,
      navigateCanonicalWorkspace: () => {},
      request: async () => { throw new Error("Library is down"); },
      setRouteTitle: () => {},
      workApiUrl: (path) => path,
    });
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "Library", "a"));
    assert.ok(findByText(root, "Library is down"));
    assert.ok(findByText(root, "Retry", "button"));
  });

  test("signing lists contract status and files signed PDFs without duplication", async () => {
    const contracts = { items: [{ id: "c1", status: "signed", document: { title: "Honorarvertrag" }, signers: [{ name: "T. Signer", email: "t@example.test", signedAt: "2026-11-03T00:00:00Z" }], signedPdf: { sha256: "c".repeat(64) }, updatedAt: "2026-11-03T00:00:00Z" }] };
    const { root, surface, requests } = harness({ path: "/documents/signing", contracts });
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "Honorarvertrag"));
    assert.ok(findByText(root, "Signed"));
    const detailsButton = findByText(root, "Details", "button");
    assert.ok(detailsButton);
    await detailsButton.click();
    await nextTicks();
    await nextTicks();
    const fileButton = findByText(root, "Save to library", "button");
    assert.ok(fileButton);
    await fileButton.click();
    await nextTicks();
    await nextTicks();
    const filing = requests.find(([url, options]) => String(url).endsWith("/file-from-contract") && options.method === "POST");
    assert.ok(filing);
    assert.deepEqual(JSON.parse(filing[1].body), { contractId: "c1" });
  });

  test("ignores other workspace views", () => {
    const root = new FakeElement("main");
    const documentRef = new FakeDocument(root);
    const surface = createDocumentsSurface({
      documentList: root,
      documentRef,
      getActiveWorkspaceRoute: () => ({ view: "tasks", params: new URLSearchParams("") }),
      navigateCanonicalWorkspace: () => { throw new Error("must not navigate"); },
      request: async () => { throw new Error("must not fetch"); },
      setRouteTitle: () => {},
      workApiUrl: (path) => path,
    });
    surface.renderDocumentsSurface();
    assert.equal(root.children.length, 0);
  });
});

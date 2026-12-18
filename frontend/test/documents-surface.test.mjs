import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { canonicalWorkspaceUrl } from "../src/core/workspace.js";
import { createDocumentsSurface } from "../src/surfaces/documents.js";
import { FakeDocument, FakeElement, findByText, nextTicks } from "./support/fake-dom.mjs";

FakeElement.prototype.showModal ??= function showModal() { this.open = true; };
FakeElement.prototype.close ??= function close() { this.open = false; };

function harness({ library = { documents: { items: [] } }, contracts = { items: [] }, params = "", path = "/documents", respond = () => undefined } = {}) {
  const root = new FakeElement("main");
  const documentRef = new FakeDocument(root);
  const requests = [];
  const navigations = [];
  let route = { view: "documents", path, params: new URLSearchParams(params) };
  const surface = createDocumentsSurface({
    documentList: root,
    documentRef,
    getActiveWorkspaceRoute: () => route,
    navigateCanonicalWorkspace: (path, next = {}, options) => {
      navigations.push(options ? [path, String(next), options] : [path, next]);
      // Opening or closing a record moves the address, as the router does.
      if (options) route = { view: "documents", path, params: new URLSearchParams(next) };
    },
    request: async (url, options = {}) => {
      requests.push([String(url), options]);
      const answer = await respond(String(url), options);
      if (answer !== undefined) return structuredClone(answer);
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
    // A record's name is a link to its own address.
    assert.equal(findByText(root, "Tax certificate", "a").href, "/documents?document=d1");
    assert.equal(findByText(root, "Operating policy", "a").href, "/documents?document=d2");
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

  test("a library document opens from the list as a record with its own address", async () => {
    const one = { document: LIBRARY.documents.items[0], source: { kind: "task", id: "t1", name: "File the tax certificate" } };
    const { root, surface, requests, navigations } = harness({
      library: LIBRARY,
      respond: (url, options) => {
        if (url.endsWith("/api/document-library/d1")) return one;
        if (url.endsWith("/d1/verify")) return { intact: true };
        if (url.endsWith("/d1/archive")) return { document: { ...one.document, archivedAt: "2026-11-09T00:00:00.000Z" } };
        return options.method ? {} : undefined;
      },
    });
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    await findByText(root, "Tax certificate", "a").click();
    await nextTicks();
    // The record loaded first; the address then names it without drawing the list again.
    assert.deepEqual(navigations, [["/documents", "document=d1", { render: false }]]);
    const dialog = root.querySelector("dialog");
    assert.equal(dialog.open, true);
    assert.equal(dialog.querySelector("h2").textContent, "Tax certificate");
    assert.equal(dialog.querySelector(".dk-record__context").textContent, "Certificate · Azav dossier");
    assert.deepEqual(dialog.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Download"]);
    assert.ok(findByText(dialog, "File the tax certificate"));
    // Verify reports in the record; Archive asks first, with a danger button.
    await findByText(dialog, "Verify file", "button").click();
    await nextTicks();
    assert.ok(requests.some(([url, options]) => url.endsWith("/d1/verify") && options.method === "POST"));
    assert.equal(dialog.querySelector("[data-record-notice]").textContent, "The stored file matches its fingerprint.");
    await findByText(dialog, "Archive…", "button").click();
    assert.ok(!requests.some(([url]) => url.endsWith("/d1/archive")), "nothing is archived before the confirmation");
    const confirm = root.querySelectorAll("dialog").find((node) => node.dataset.documentsConfirm === "archive");
    const ok = confirm.querySelector(".dk-button--danger");
    assert.equal(ok.textContent, "Archive");
    assert.equal(confirm.querySelectorAll(".dk-button--primary").length, 0);
    await ok.click();
    await nextTicks();
    assert.ok(requests.some(([url, options]) => url.endsWith("/d1/archive") && options.method === "POST"));
    assert.equal(dialog.querySelector(".dk-badge").textContent, "Archived");
    assert.deepEqual(dialog.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Restore"]);
    // A repaint of the list keeps the open record.
    surface.renderDocumentsSurface();
    assert.equal(root.querySelector("dialog").open, true);
  });

  test("a record's address opens it once, and says when it is missing or did not load", async () => {
    let fail = { status: 404, message: "Document not found" };
    const { root, surface, requests, navigations, setRoute } = harness({
      library: LIBRARY,
      params: "document=d9",
      respond: (url) => {
        if (!url.endsWith("/api/document-library/d9")) return undefined;
        if (fail) throw Object.assign(new Error(fail.message), { status: fail.status });
        return { document: { ...LIBRARY.documents.items[0], id: "d9", title: "Reopened record" } };
      },
    });
    surface.renderDocumentsSurface();
    const dialog = root.querySelector("dialog");
    assert.equal(dialog.open, true, "the dialog shows the record's place while it loads");
    assert.match(dialog.querySelector(".dk-dialog__body").innerHTML, /record-skeleton/);
    await nextTicks();
    await nextTicks();
    assert.equal(requests.filter(([url]) => url.endsWith("/d9")).length, 1, "one read, however often the list repaints");
    const missing = dialog.querySelector("[data-record-state]");
    assert.equal(missing.dataset.recordState, "not-found");
    assert.ok(findByText(missing, "This document does not exist"));
    assert.ok(findByText(missing, "Back to Library", "button"));
    assert.equal(findByText(missing, "Retry", "button"), undefined);
    // The way back closes the dialog and clears the address.
    await findByText(missing, "Back to Library", "button").click();
    await dialog.dispatch("close");
    assert.deepEqual(navigations.at(-1), ["/documents", "", { render: false, history: "replace" }]);
    assert.equal(root.querySelectorAll("dialog").length, 0);

    fail = { status: 503, message: "Library is down" };
    setRoute("/documents", "document=d9");
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    const failed = root.querySelector("[data-record-state]");
    assert.equal(failed.dataset.recordState, "failed");
    assert.ok(findByText(failed, "The document did not load"));
    assert.ok(findByText(failed, "Library is down"));
    fail = null;
    await findByText(failed, "Retry", "button").click();
    await nextTicks();
    assert.equal(root.querySelector("dialog").querySelector("h2").textContent, "Reopened record");
    // The address moved on (Back, a filter): the dialog goes with it.
    setRoute("/documents", "");
    surface.renderDocumentsSurface();
    assert.equal(root.querySelectorAll("dialog").length, 0);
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

  test("a signing request opens as a record; its signed copy is filed once", async () => {
    const contract = { id: "c1", status: "signed", signedAt: "2026-11-03T00:00:00Z", document: { title: "Honorarvertrag" }, signers: [{ role: "external", order: 0, name: "T. Signer", email: "t@example.test", signedAt: "2026-11-03T00:00:00Z" }], signedPdf: { sha256: "c".repeat(64) }, updatedAt: "2026-11-03T00:00:00Z" };
    const { root, surface, requests, navigations } = harness({
      path: "/documents/signing",
      contracts: { items: [contract] },
      respond: (url) => {
        if (url.endsWith("/api/contracts/c1")) return { ...contract, parent: { kind: "deal", id: "deal-1", name: "Synthetic deal" } };
        if (url.endsWith("/c1/audit")) return { items: [{ action: "signed", role: "external", createdAt: "2026-11-03T00:00:00Z" }] };
        if (url.endsWith("/file-from-contract")) return { document: { id: "d7" }, reused: false };
        return undefined;
      },
    });
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    assert.equal(findByText(root, "Signed", "span").className, "dk-badge dk-badge--success");
    const link = findByText(root, "Honorarvertrag", "a");
    assert.equal(link.href, "/documents/signing?request=c1");
    assert.equal(findByText(root, "Details", "button"), undefined);
    await link.click();
    await nextTicks();
    assert.deepEqual(navigations, [["/documents/signing", "request=c1", { render: false }]]);
    const dialog = root.querySelector("dialog");
    assert.equal(dialog.querySelector("h2").textContent, "Honorarvertrag");
    // The parent is named; an account that cannot open the CRM reads it as plain text.
    assert.equal(dialog.querySelector(".dk-record__context").textContent, "Signing request · Synthetic deal");
    assert.equal(dialog.querySelector(".dk-record__context").querySelector("a"), null);
    assert.deepEqual(dialog.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Download signed copy"]);
    // History loads when its row is opened, once.
    assert.ok(!requests.some(([url]) => url.endsWith("/c1/audit")));
    const history = dialog.querySelector(".dk-disclosure");
    history.open = true;
    await history.dispatch("toggle");
    await nextTicks();
    assert.equal(history.querySelector(".documents-history__row").children[1].textContent, "Signed by T. Signer");
    await findByText(dialog, "Save to library", "button").click();
    await nextTicks();
    const filing = requests.filter(([url, options]) => url.endsWith("/file-from-contract") && options.method === "POST");
    assert.equal(filing.length, 1);
    assert.deepEqual(JSON.parse(filing[0][1].body), { contractId: "c1" });
    assert.equal(dialog.querySelector("[data-record-notice]").textContent, "Filed in the library.");
    assert.equal(findByText(dialog, "Save to library", "button"), undefined);
    assert.equal(findByText(dialog, "Open library record", "a").getAttribute("href"), "/documents?document=d7");
    assert.equal(requests.filter(([url]) => url.endsWith("/c1/audit")).length, 1);
  });

  test("a reminder says what it did: who was emailed, or the new link to hand over", async () => {
    const signer = { role: "external", order: 0, name: "Jonas Example", email: "jonas@example.test", tokenExpiresAt: "2099-01-01T00:00:00Z" };
    const contract = { id: "c2", status: "sent", sentAt: "2026-11-03T00:00:00Z", document: { title: "Synthetic agreement" }, signers: [{ ...signer, emailDeliveryState: "sent" }] };
    let answer = { contract, emailDeliveries: { external: { state: "sent" } }, signingUrls: {} };
    const { root, surface, requests } = harness({
      path: "/documents/signing",
      params: "request=c2",
      contracts: { items: [contract] },
      respond: (url) => (url.endsWith("/api/contracts/c2") ? contract : url.endsWith("/c2/resend") ? answer : undefined),
    });
    surface.renderDocumentsSurface();
    await nextTicks();
    await nextTicks();
    const dialog = root.querySelector("dialog");
    assert.equal(dialog.querySelector(".dk-next__text").textContent, "Waiting for Jonas Example to sign");
    await findByText(dialog, "Send reminder", "button").click();
    await nextTicks();
    assert.ok(requests.some(([url, options]) => url.endsWith("/c2/resend") && options.method === "POST"));
    assert.equal(dialog.querySelector("[data-record-notice]").textContent, "A new signing link was emailed to Jonas Example. The earlier link no longer works.");
    answer = { contract, emailDeliveries: { external: { state: "deferred", reason: "gmail_unavailable" } }, signingUrls: {} };
    await findByText(dialog, "Send reminder", "button").click();
    await nextTicks();
    assert.equal(dialog.querySelector("[data-record-notice]").dataset.recordNotice, "danger");
    assert.match(dialog.querySelector("[data-record-notice]").textContent, /The email to Jonas Example was not sent \(gmail unavailable\)/);
    // A link-only request hands the new link over with a Copy control, never as text.
    const linkOnly = { ...contract, linkOnly: true };
    answer = { contract: linkOnly, signingUrls: { external: "https://sign.example.test/contracts/c2?token=secret" } };
    await findByText(dialog, "Send reminder", "button").click();
    await nextTicks();
    const notice = dialog.querySelector("[data-record-notice]");
    assert.equal(notice.querySelector("button").textContent, "Copy link");
    assert.doesNotMatch(notice.textContent, /https?:|token/);
    assert.ok(findByText(dialog, "Create new link", "button"));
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

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createContractSignPage } from "../src/surfaces/operations/contract-sign.js";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";

const SIGNER = { role: "external", name: "Test Student", email: "student@example.test", order: 0, tokenExpiresAt: "2026-12-26T10:00:00.000Z" };

function sentContract() {
  return {
    id: "c1", status: "sent",
    document: { title: "Product Shipping with AI: Student Agreement", filename: "student-agreement-test.pdf", sha256: "a".repeat(64), pages: 1 },
    signers: [SIGNER],
  };
}

function signedContract() {
  return {
    ...sentContract(), status: "signed", signedPdf: { sha256: "b".repeat(64) },
    signers: [{ ...SIGNER, signedAt: "2026-12-12T14:00:00.000Z", typedName: "Test Student" }],
  };
}

/**
 * The fake DOM keeps innerHTML as text, so the nodes the page looks up after
 * rendering are handed to it: a fresh document slot per lookup, as in a
 * browser, and the form controls of the sign card.
 */
function harness({ onSign = signedContract } = {}) {
  const state = { contract: sentContract() };
  const root = new FakeElement("article");
  const status = new FakeElement("p");
  const live = new FakeElement("div");
  const documentRef = new FakeDocument(root);
  documentRef.getElementById = (id) => ({ "contract-sign-root": root, "contract-sign-identity": status, "dk-live": live })[id] || null;

  const slots = [];
  const named = {};
  const node = (id, tagName) => (named[id] ||= new FakeElement(tagName));
  const fallback = node("contract-sign-pages-fallback", "template");
  fallback.innerHTML = '<p class="dk-muted">Open the agreement to read it</p>';
  const query = (scope, original) => (selector) => {
    if (selector === "#contract-sign-pages") {
      const slot = new FakeElement("div");
      slot.replacedWith = [];
      slot.replaceWith = (...nodes) => slot.replacedWith.push(...nodes);
      slots.push(slot);
      return slot;
    }
    if (selector === "#contract-sign-pages-fallback") return fallback;
    if (selector.startsWith("#contract-sign-")) return node(selector.slice(1), "div");
    return original.call(scope, selector);
  };
  root.querySelector = query(root, root.querySelector);
  const name = new FakeElement("input");
  name.id = "contract-sign-name";
  name.value = "Test Student";
  const consent = new FakeElement("input");
  consent.id = "contract-sign-consent";
  consent.checked = true;
  const submit = new FakeElement("button");
  submit.id = "contract-sign-accept";
  const form = new FakeElement("form");
  form.append(name, consent, submit);
  named["contract-sign-form"] = form;

  const calls = [];
  const request = async (url, options = {}) => {
    const method = options.method || "GET";
    calls.push(`${method} ${url}`);
    if (method === "POST" && url.endsWith("/sign")) {
      state.contract = onSign();
      return { contract: state.contract };
    }
    if (url.includes("/signing?token=")) {
      return { contract: state.contract, viewer: { role: SIGNER.role, name: SIGNER.name, email: SIGNER.email }, pendingRole: SIGNER.role };
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };
  const page = createContractSignPage({
    documentRef, request,
    locationRef: { pathname: "/contracts/c1", search: "?token=t0k3n" },
    navigatorRef: { pdfViewerEnabled: false },
  });
  const images = () => documentRef.created.filter((element) => element.tagName === "IMG");
  return {
    root, slots, form, calls, images,
    pageRequests: () => images().map((image) => new URL(image.src, "http://example.test").searchParams.get("page")),
    start: async () => { page.start(); await nextTicks(); await nextTicks(); },
  };
}

describe("signing page document frame", () => {
  test("without a built-in PDF viewer the pages load in the page, one after another until the first missing one", async () => {
    const page = harness();
    await page.start();
    assert.match(page.root.innerHTML, /id="contract-sign-pages"[^>]*role="region"/);
    assert.match(page.root.innerHTML, /Open the agreement<\/a>/);
    assert.match(page.root.innerHTML, /Download PDF<\/a>/);
    assert.deepEqual(page.pageRequests(), ["1"]);
    await page.images()[0].dispatch("load");
    assert.deepEqual(page.pageRequests(), ["1", "2"]);
    await page.images()[1].dispatch("error");
    assert.deepEqual(page.pageRequests(), ["1", "2"]);
    assert.equal(page.slots[0].children.length, 1);
    assert.equal(page.slots[0].children[0].alt, "Product Shipping with AI: Student Agreement, page 1");
  });

  test("a document that cannot be rendered falls back to the Open and Download buttons", async () => {
    const page = harness();
    await page.start();
    await page.images()[0].dispatch("error");
    assert.equal(page.slots[0].className, "contract-sign__pdf-fallback");
    assert.equal(page.slots[0].getAttribute("role"), null);
    assert.match(page.slots[0].innerHTML, /Open the agreement to read it/);
    assert.deepEqual(page.pageRequests(), ["1"]);
  });

  test("a re-render that shows the same copy keeps the pages already loaded", async () => {
    const page = harness();
    await page.start();
    await page.images()[0].dispatch("load");
    await page.images()[1].dispatch("error");

    await page.root.querySelector("#contract-sign-decline").click();
    assert.match(page.root.innerHTML, /Decline this agreement\?/);
    await page.root.querySelector("#contract-sign-decline-cancel").click();
    assert.doesNotMatch(page.root.innerHTML, /Decline this agreement\?/);

    assert.deepEqual(page.pageRequests(), ["1", "2"]);
    assert.deepEqual(page.slots.at(-1).replacedWith, [page.slots[0]]);
  });

  test("signing in place shows the signed copy: the pages load again instead of staying the original", async () => {
    const page = harness();
    await page.start();
    assert.match(page.root.innerHTML, /Read the agreement <span[^>]*>1 page</);
    assert.match(page.root.innerHTML, /What happens next:<\/strong> After you sign, we email you the signed copy\./);
    await page.images()[0].dispatch("load");
    await page.images()[1].dispatch("error");

    await page.form.dispatch("submit");
    await nextTicks();
    await nextTicks();

    assert.deepEqual(page.calls.filter((call) => call.startsWith("POST")), ["POST /api/sponsor-crm/contracts/c1/sign"]);
    assert.deepEqual(page.pageRequests(), ["1", "2", "1"]);
    assert.deepEqual(page.slots.at(-1).replacedWith, []);
    // The count describes the upload; the signed copy adds a certificate page.
    assert.match(page.root.innerHTML, /The signed agreement<\/h2>/);
    assert.match(page.root.innerHTML, /We emailed you the signed copy; you can also download it here\./);
    await page.images()[2].dispatch("load");
    await page.images()[3].dispatch("load");
    assert.deepEqual(page.pageRequests(), ["1", "2", "1", "2", "3"]);
  });
});

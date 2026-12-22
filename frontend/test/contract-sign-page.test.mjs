import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";

import { createContractSignPage } from "../src/surfaces/operations/contract-sign.js";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";

const SIGNER = {
  role: "external",
  name: "Test Student",
  email: "student@example.test",
  order: 0,
  tokenExpiresAt: "2026-12-26T10:00:00.000Z",
};

const SAMPLE_BLOCKS = [
  { type: "h3", text: "Student Enrollment, Equity and Advisory Agreement" },
  { type: "blockquote", text: "Synthetic test copy for layout verification." },
  { type: "h4", text: "1. Parties and Scope" },
  { type: "p", text: "1.1. Instructor: Alexey Grigorev, sole proprietor under German law." },
  {
    type: "p",
    text: "1.2. Course reference URL: https://datatalks.club/courses/product-shipping-with-ai/cohort-1/student-agreement-terms-and-faq",
  },
  { type: "ul", items: ["Kickoff session on Monday, 11 January 2027;", "Nine weekly sessions on Tuesdays."] },
  { type: "ol", items: ["Timing: between 11 January 2027 and 21 March 2028.", "Connection: connected to the Course project."] },
  { type: "dl", rows: [["Student name", "Test Student"], ["Selected option", "Option 2"]] },
  {
    type: "table",
    headers: ["Option", "Upfront tuition", "Equity"],
    rows: [["Option 2", "1,000 USD", "2% if Qualifying Company formed"]],
  },
];

function sentContract() {
  return {
    id: "c1",
    status: "sent",
    recordKind: "tuition-agreement",
    document: {
      title: "Product Shipping with AI: Student Agreement",
      filename: "student-agreement-test.pdf",
      sha256: "a".repeat(64),
      pages: 3,
      alreadySignedBy: ["Alexey Grigorev (DataTalks.Club)"],
      keyTerms: {
        option: "Option 2: reduced upfront + conditional equity",
        courseDates: "11 January to 21 March 2027",
        condition: "2% equity only if a Qualifying Company is formed",
        summaryUrl: "https://example.test/summary",
      },
    },
    signers: [SIGNER],
  };
}

function signedContract(signedCopyEmailState = "sent") {
  return {
    ...sentContract(),
    status: "signed",
    signedPdf: { sha256: "b".repeat(64) },
    signers: [{
      ...SIGNER,
      signedAt: "2026-12-12T14:00:00.000Z",
      typedName: "Test Student",
      ...(signedCopyEmailState ? { signedCopyEmailState } : {}),
    }],
  };
}

function harness({
  initialContract = sentContract(),
  blocks = SAMPLE_BLOCKS,
  onSign = signedContract,
  initialError = null,
  hash = "",
  student = null,
  markdown = null,
} = {}) {
  const state = { contract: initialContract, blocks };
  const root = new FakeElement("article");
  const status = new FakeElement("p");
  const live = new FakeElement("div");
  const documentRef = new FakeDocument(root);
  documentRef.getElementById = (id) => ({
    "contract-sign-root": root,
    "contract-sign-identity": status,
    "dk-live": live,
  })[id] || null;

  const named = {};
  const node = (id, tagName) => (named[id] ||= new FakeElement(tagName));
  const originalQuery = root.querySelector;
  root.querySelector = (selector) => {
    if (["#signature-pad", "#clear-ink", "#upload-ink", "#phone-transfer", "#show-qr", "#email-phone"].includes(selector)) {
      return node(selector.slice(1), "div");
    }
    if (selector === "#markdown-details") return node("markdown-details", "form");
    if (selector.startsWith("#contract-sign-")) return node(selector.slice(1), "div");
    return originalQuery.call(root, selector);
  };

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
  const bodies = [];
  const request = async (url, options = {}) => {
    const method = options.method || "GET";
    calls.push(`${method} ${url}`);
    if (initialError && method === "GET") throw initialError;
    if (method === "POST" && url.endsWith("/request-link")) {
      assert.deepEqual(JSON.parse(options.body), {token: "t0k3n"});
      return {};
    }
    if (url.endsWith("/phone-link")) {
      assert.deepEqual(JSON.parse(options.body), {token: "t0k3n", emailLink: false});
      return {qr: "data:image/png;base64,TEST"};
    }
    if (url.endsWith("/phone-status")) return new Promise(() => {});
    if (url.endsWith("/phone-upload")) {
      assert.deepEqual(JSON.parse(options.body), {token: "phone-test", ink: [[[10, 10], [100, 110]]]});
      return {uploaded: true};
    }
    if (method === "POST" && url.endsWith("/markdown-details")) {
      bodies.push({ url, body: JSON.parse(options.body) });
      return { sha256: "review-hash" };
    }
    if (method === "POST" && url.endsWith("/sign")) {
      bodies.push({ url, body: JSON.parse(options.body) });
      state.contract = onSign();
      return { contract: state.contract };
    }
    if (method === "POST" && url.endsWith("/decline")) {
      state.contract = {
        ...state.contract,
        status: "declined",
        signers: [{ ...SIGNER, declinedAt: "2026-12-12T14:05:00.000Z" }],
      };
      return { contract: state.contract };
    }
    if (url.includes("/signing?token=")) {
      return {
        contract: state.contract,
        agreementBlocks: state.blocks,
        student,
        markdown,
        viewer: { role: SIGNER.role, name: SIGNER.name, email: SIGNER.email },
        pendingRole: SIGNER.role,
      };
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };

  const page = createContractSignPage({
    documentRef,
    request,
    locationRef: { hash, pathname: "/contracts/c1", search: "?token=t0k3n" },
  });

  return {
    root,
    form,
    calls,
    bodies,
    documentRef,
    start: async () => { page.start(); await nextTicks(); await nextTicks(); },
  };
}

describe("signing page light document design & agreement rendering", () => {
  test("contract-sign.html enforces light document theme with no dark-mode switcher", () => {
    const htmlPath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../src/contract-sign.html",
    );
    const html = readFileSync(htmlPath, "utf8");
    assert.match(html, /<html lang="en" data-theme="light">/);
    assert.doesNotMatch(html, /prefers-color-scheme:\s*dark/);
    assert.doesNotMatch(html, /dakit-theme/);
    assert.match(html, /DataTalks\.Club/);
  });

  test("renders clear document hierarchy, numbered clauses, key terms and separated signing block", async () => {
    const page = harness();
    await page.start();

    const html = page.root.innerHTML;
    assert.doesNotMatch(html, /<iframe/i);
    assert.doesNotMatch(html, /contract-sign__pdf-page/);
    assert.doesNotMatch(html, /student-agreement-test\.pdf/);
    assert.equal(page.documentRef.created.filter((el) => el.tagName === "IMG").length, 0);

    // Large document title, plain intro (who sent it, what signing means, deadline), key terms
    assert.match(html, /<h1 class="contract-sign__title">Product Shipping with AI: Student Agreement<\/h1>/);
    assert.match(html, /Hi Test Student, please review and sign the agreement from DataTalks\.Club\./);
    assert.doesNotMatch(html, /already signed by/i);
    assert.match(html, /Please sign by 26 December 2026\./);
    assert.match(html, /<dt>Option<\/dt><dd>Option 2: reduced upfront \+ conditional equity<\/dd>/);
    assert.match(html, /Read the plain-language summary<\/a>/);

    // Full HTML agreement prose: headings, visible clause numbers, lists, note, dl, responsive table
    assert.match(html, /<h2 id="contract-sign-doc-title" class="contract-sign__doc-title">Agreement<\/h2>/);
    assert.match(html, /id="contract-sign-download"[^>]*download>Download PDF<\/a>/);
    assert.match(html, /<h3 class="contract-sign__prose-h3">Student Enrollment, Equity and Advisory Agreement<\/h3>/);
    assert.match(html, /<blockquote class="contract-sign__prose-note"><p>Synthetic test copy for layout verification\.<\/p><\/blockquote>/);
    assert.match(html, /<h4 class="contract-sign__prose-h4">1\. Parties and Scope<\/h4>/);
    assert.match(
      html,
      /<p><strong class="contract-sign__clause-num">1\.1\.<\/strong> Instructor: Alexey Grigorev, sole proprietor under German law\.<\/p>/,
    );
    assert.match(html, /<ul class="contract-sign__prose-list"><li>Kickoff session on Monday, 11 January 2027;<\/li><li>Nine weekly sessions on Tuesdays\.<\/li><\/ul>/);
    assert.match(html, /<ol class="contract-sign__prose-list"><li>Timing: between 11 January 2027 and 21 March 2028\.<\/li>/);
    assert.match(html, /<dl class="dk-dl contract-sign__prose-dl"><dt>Student name<\/dt><dd>Test Student<\/dd>/);
    assert.match(html, /<dt>Upfront tuition<\/dt><dd>1,000 USD<\/dd>/);

    // Visually separated signing block at the end: full name, consent, primary button, quiet Decline, next steps, mailto, small print
    assert.match(html, /Sign this agreement<\/h2>/);
    assert.match(html, /id="contract-sign-name"/);
    assert.match(html, /I have read the agreement and I agree to its terms/);
    assert.match(html, /id="contract-sign-accept"[^>]*>Sign agreement<\/button>/);
    assert.match(html, /id="contract-sign-decline"[^>]*>Decline this agreement<\/button>/);
    assert.match(html, /What happens next:<\/strong> After you sign, we email you the signed PDF copy\./);
    assert.match(html, /mailto:alexey@datatalks\.club/);
    assert.match(html, /Document SHA-256: <span class="dk-mono contract-sign__hash">a{64}<\/span>/);
  });

  test("escapes HTML in extracted blocks and falls back honestly when a scanned PDF has no selectable text", async () => {
    const escaped = harness({
      blocks: [{ type: "p", text: "Clause <script>alert(1)</script> & \"terms\"" }],
    });
    await escaped.start();
    assert.doesNotMatch(escaped.root.innerHTML, /<script>alert/);
    assert.match(escaped.root.innerHTML, /&lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; &quot;terms&quot;/);

    const empty = harness({ blocks: [] });
    await empty.start();
    assert.match(
      empty.root.innerHTML,
      /This PDF has no selectable text to display inline\. Download the PDF to read the full agreement before signing\./,
    );
    assert.match(empty.root.innerHTML, /Download PDF<\/a>/);
  });

  test("confirming or cancelling Decline keeps the agreement text and renders clean declined state", async () => {
    const page = harness();
    await page.start();
    assert.equal(page.calls.length, 1);

    await page.root.querySelector("#contract-sign-decline").click();
    assert.match(page.root.innerHTML, /Decline this agreement\?/);
    await page.root.querySelector("#contract-sign-decline-cancel").click();
    assert.doesNotMatch(page.root.innerHTML, /Decline this agreement\?/);
    assert.equal(page.calls.length, 1);
    assert.match(page.root.innerHTML, /1\. Parties and Scope/);

    await page.root.querySelector("#contract-sign-decline").click();
    await page.root.querySelector("#contract-sign-decline-confirm").click();
    await nextTicks();
    await nextTicks();
    assert.match(page.root.innerHTML, /This agreement was declined<\/h2>/);
    assert.match(page.root.innerHTML, /mailto:alexey@datatalks\.club/);
  });

  test("expired or invalid link renders plain human copy with no internal error codes", async () => {
    const err = new Error("invalid_signing_token");
    err.status = 403;
    const page = harness({ initialError: err });
    await page.start();
    assert.doesNotMatch(page.root.innerHTML, /invalid_signing_token/);
    assert.match(page.root.innerHTML, /This signing link is no longer active<\/h1>/);
    assert.match(page.root.innerHTML, /Request new link/);
    const button = page.root.querySelector("#contract-sign-request-link");
    await button.click();
    await nextTicks();
    assert.equal(button.disabled, true);
    assert.match(page.root.querySelector("#contract-sign-recovery").textContent, /If this link is eligible/);
    assert.equal(page.calls.at(-1), "POST /api/contracts/c1/request-link");
  });

  test("signing shows prominent signed PDF download and confirmation above the agreement text", async () => {
    const page = harness();
    await page.start();

    await page.form.dispatch("submit");
    await nextTicks();
    await nextTicks();

    assert.deepEqual(
      page.calls.filter((call) => call.startsWith("POST")),
      ["POST /api/contracts/c1/sign"],
    );
    const html = page.root.innerHTML;
    const bannerIndex = html.indexOf("Signed on ");
    const agreementIndex = html.indexOf("Signed agreement</h2>");
    assert.ok(bannerIndex > 0 && agreementIndex > bannerIndex, "signed confirmation appears above the agreement text");
    assert.match(html, /We emailed you the signed PDF copy, and you can download it below\./);
    assert.match(html, /id="contract-sign-download-top"[^>]*download>Download signed PDF<\/a>/);
    assert.equal(html.match(/<a [^>]* download>/g)?.length, 1);
    assert.doesNotMatch(html, /id="contract-sign-download"/);
    assert.match(html, /Signed document SHA-256: <span class="dk-mono contract-sign__hash">b{64}<\/span>/);
  });

  test("the signed message says the copy was emailed only when the email went out", async () => {
    const failed = harness({ onSign: () => signedContract("not_sent") });
    await failed.start();
    await failed.form.dispatch("submit");
    await nextTicks();
    await nextTicks();
    assert.doesNotMatch(failed.root.innerHTML, /We emailed you/);
    assert.match(
      failed.root.innerHTML,
      /We could not email you the signed copy yet and will try again\./,
    );
    assert.equal(failed.root.innerHTML.match(/Download signed PDF<\/a>/g)?.length, 1);

    const unknown = harness({ onSign: () => signedContract(null) });
    await unknown.start();
    await unknown.form.dispatch("submit");
    await nextTicks();
    await nextTicks();
    assert.doesNotMatch(unknown.root.innerHTML, /We emailed you/);
    assert.match(unknown.root.innerHTML, /Everyone has signed\. You can download your signed PDF copy below\./);
  });
});

test("desktop generates the QR on request and keeps signing optional", async () => {
  const page = harness();
  await page.start();
  assert.match(page.root.innerHTML, /Show QR code/);
  assert.equal(page.calls.length, 1);
  await page.root.querySelector("#show-qr").click();
  assert.match(page.root.querySelector("#phone-transfer").innerHTML, /data:image\/png;base64,TEST/);
  assert.deepEqual(page.calls.slice(-2), [
    "POST /api/contracts/c1/phone-link", "POST /api/contracts/c1/phone-status",
  ]);
});

test("phone fragment bypasses document loading and only posts a drawing", async () => {
  const page = harness({hash: "#signature=phone-test"});
  await page.start();
  assert.equal(page.calls.length, 0);
  assert.doesNotMatch(page.root.innerHTML, /Show QR code|contract-sign-form|Student Enrollment/);
  const pad = page.root.querySelector("#signature-pad");
  pad.getBoundingClientRect = () => ({left: 0, top: 0, width: 300, height: 100});
  pad.setPointerCapture = () => {};
  pad.getContext = () => ({clearRect() {}, beginPath() {}, lineTo() {}, stroke() {}});
  await pad.dispatch("pointerdown", {pointerId: 1, clientX: 5, clientY: 5});
  await pad.dispatch("lostpointercapture");
  await pad.dispatch("pointerdown", {pointerId: 1, clientX: 50, clientY: 55});
  await pad.dispatch("lostpointercapture");
  assert.equal(page.root.querySelector("#upload-ink").disabled, true);
  await page.root.querySelector("#clear-ink").click();
  await pad.dispatch("pointerdown", {pointerId: 1, clientX: 5, clientY: 5});
  await pad.dispatch("pointermove", {pointerId: 1, clientX: 50, clientY: 55});
  assert.equal(page.root.querySelector("#upload-ink").disabled, false);
  await pad.dispatch("lostpointercapture");
  await page.root.querySelector("#upload-ink").click();
  assert.deepEqual(page.calls, ["POST /api/contracts/c1/phone-upload"]);
  assert.match(page.root.innerHTML, /Return to the agreement to review and submit your signature/);
});

test("student form precedes QR and signing controls", async () => {
  const student = {supported: true, choices: [{option: "Option 1", tuition: "US$100"}]};
  const page = harness({student});
  await page.start();
  assert.match(page.root.innerHTML, /Generate filled PDF/);
  assert.match(page.root.innerHTML, /<select required name="option"/);
  assert.doesNotMatch(page.root.innerHTML, /Show QR code|Go to signature|>Download PDF</);
  const ready = harness({student: {...student, hash: "test-hash"}});
  await ready.start();
  assert.match(ready.root.innerHTML, /Open filled PDF/);
  assert.match(ready.root.innerHTML, /href="#contract-sign-sign-title">Go to signature/);
  assert.match(ready.root.innerHTML, /Show QR code/);
});


test("markdown template renders its fields inline inside the agreement text", async () => {
  const blocks = [
    { type: "h3", text: "Student Enrollment, Equity and Advisory Agreement" },
    { type: "h4", text: "Student Details" },
    { type: "p", segments: [{ text: "Full legal name: " }, { element: "name" }] },
    { type: "p", segments: [{ text: "Full address: " }, { element: "address" }] },
    { type: "p", segments: [{ text: "Selected Option: " }, { element: "option" }] },
    { type: "p", segments: [{ text: "Upfront tuition: " }, { element: "option.tuition" }] },
    { type: "p", segments: [{ text: "Payment deadline: " }, { element: "deadline" }] },
    { type: "p", segments: [{ text: "Signature: " }, { signature: "signer" }] },
  ];
  const markdown = {
    elements: [
      { id: "name", type: "text", filledBy: "signer", required: true },
      { id: "email", type: "text", filledBy: "sender", required: true },
      { id: "address", type: "text", filledBy: "signer", required: true },
      { id: "deadline", type: "date", filledBy: "sender", required: true },
      { id: "option", type: "dropdown", filledBy: "signer", required: true, items: [
        { value: "Option 1", data: { tuition: "US$1,599" } }, { value: "Option 2", data: { tuition: "US$799" } }] },
    ],
    details: {
      name: "Test Student", address: "", email: SIGNER.email,
      option: "Option 2", "option.tuition": "US$799", deadline: "2027-01-05",
    },
  };
  const page = harness({ blocks, markdown });
  await page.start();
  const html = page.root.innerHTML;
  // The form is the document itself: inputs sit inside the agreement text,
  // after the document container opens — never in a panel above it.
  assert.match(html, /<form id="markdown-details"/);
  assert.doesNotMatch(html, /Your details/);
  const docIndex = html.indexOf('id="contract-sign-text"');
  assert.ok(docIndex > 0);
  assert.ok(html.indexOf('name="address"') > docIndex, "address input inside the document flow");
  assert.ok(html.indexOf('name="name"') > docIndex, "name input inside the document flow");
  assert.ok(html.indexOf('name="option"') > docIndex, "option select inside the document flow");
  assert.match(html, /<select class="contract-sign__md-input" name="option" required>/);
  // Data an item of the dropdown carries follows the selection as text.
  assert.match(html, /data-derive-from="option" data-derive-key="tuition">US\$799</);
  // The payment deadline is static text in the flow, never an input.
  assert.doesNotMatch(html, /name="deadline"/);
  assert.doesNotMatch(html, /type="date"/);
  assert.ok(html.indexOf("2027-01-05") > docIndex, "deadline value shown as text inside the document flow");
  assert.match(html, /Generate filled PDF/);
  // The signature block stands under the document from the start, as on the
  // freelancer agreement page: typed name, consent, phone QR — signing does
  // not wait for the filled-PDF preview.
  assert.match(html, /Sign this agreement<\/h2>/);
  assert.match(html, /Sign agreement<\/button>/);
  assert.match(html, /id="contract-sign-name"/);
  assert.match(html, /id="contract-sign-consent"/);
  assert.match(html, /Show QR code/);

  const reviewed = harness({ blocks, markdown: { ...markdown, hash: "review-hash" } });
  await reviewed.start();
  const reviewHtml = reviewed.root.innerHTML;
  assert.doesNotMatch(reviewHtml, /name="address"/);
  assert.match(reviewHtml, /Open filled PDF/);
  assert.match(reviewHtml, /id="edit-details"/);
  assert.match(reviewHtml, /Sign agreement<\/button>/);
});

test("markdown signing saves the details first, then signs against their hash", async () => {
  const blocks = [
    { type: "h3", text: "Student Enrollment, Equity and Advisory Agreement" },
    { type: "p", segments: [{ text: "Full legal name: " }, { element: "name" }] },
    { type: "p", segments: [{ text: "Full address: " }, { element: "address" }] },
    { type: "p", segments: [{ text: "Selected Option: " }, { element: "option" }] },
  ];
  const markdown = {
    elements: [
      { id: "name", type: "text", filledBy: "signer", required: true },
      { id: "email", type: "text", filledBy: "sender", required: true },
      { id: "address", type: "text", filledBy: "signer", required: true },
      { id: "deadline", type: "date", filledBy: "sender", required: true },
      { id: "option", type: "dropdown", filledBy: "signer", required: true, items: [
        { value: "Option 1", data: { tuition: "US$1,599" } }, { value: "Option 2", data: { tuition: "US$799" } }] },
    ],
    details: {
      name: "Test Student", address: "", email: SIGNER.email,
      option: "Option 2", "option.tuition": "US$799", deadline: "2027-01-05",
    },
  };
  const page = harness({ blocks, markdown });
  await page.start();
  const submitted = {
    name: "Test Student", address: "1 Sample Street", email: SIGNER.email,
    option: "Option 2",
  };
  const RealFormData = globalThis.FormData;
  globalThis.FormData = class {
    entries() { return Object.entries(submitted)[Symbol.iterator](); }
    [Symbol.iterator]() { return this.entries(); }
  };
  try {
    await page.form.dispatch("submit", {});
    await nextTicks(); await nextTicks(); await nextTicks();
  } finally {
    globalThis.FormData = RealFormData;
  }
  const detailsCall = page.calls.findIndex((call) => call.endsWith("/markdown-details"));
  const signCall = page.calls.findIndex((call) => call.endsWith("/sign"));
  assert.ok(detailsCall >= 0, "details saved before signing");
  assert.ok(signCall > detailsCall, "sign posted after the details save");
  const signBody = page.bodies.find((entry) => entry.url.endsWith("/sign"))?.body;
  assert.equal(signBody?.reviewHash, "review-hash");
  assert.equal(signBody?.typedName, "Test Student");
  assert.equal(signBody?.consent, true);
});

test("reopening a signed agreement keeps one download, even without signer metadata", async () => {
  for (const signers of [signedContract().signers, []]) {
    const page = harness({initialContract: {...signedContract(), signers}});
    await page.start();
    assert.equal(page.root.innerHTML.match(/<a [^>]* download>/g)?.length, 1);
    assert.match(page.root.innerHTML, /id="contract-sign-download-top"[^>]*download>Download signed PDF/);
  }
});

test("paired rows render side by side, a signer-completed element is an input and a sender-filled one is text", async () => {
  const { markdownBlockHtml, markdownBlockText, markdownRowHtml } = await import("../src/surfaces/operations/contract-sign-markdown.js");
  const row = { type: "row", gap: false, cells: [
    [{ type: "p", gap: false, segments: [{ text: "Steuernummer: " }, { element: "signer.tax_id" }, { text: " ", bold: true }, { element: "rate" }] }],
    [{ type: "li", marker: "- ", gap: false, segments: [{ text: "English" }] }],
  ] };
  const elements = [
    { id: "signer.tax_id", type: "text", filledBy: "signer", required: false },
    { id: "rate", type: "text", filledBy: "sender", required: true },
  ];
  const context = { details: { "signer.tax_id": "", rate: "75 EUR" }, elements, editable: true, signers: [], longDate: String };
  const html = markdownRowHtml(row, (block) => block.segments ? markdownBlockHtml(block, context) : "<p>" + block.text + "</p>");
  assert.match(html, /^<div class="contract-sign__md-row"><div class="contract-sign__md-cell">.*<\/div><div class="contract-sign__md-cell"><p class="contract-sign__md-li">- English<\/p><\/div><\/div>$/);
  // Optional (required: false) means no required attribute.
  assert.match(html, /<input type="text" class="contract-sign__md-input" name="signer.tax_id" maxlength="400" value="">/);
  assert.doesNotMatch(html, /name="rate"/);
  assert.match(html, /<strong> <\/strong>/);
  assert.match(html, /<span class="contract-sign__md-value">75 EUR<\/span>/);
  assert.equal(markdownBlockText(row, { details: { "signer.tax_id": "123", rate: "75 EUR" }, signers: [], longDate: String }),
    "Steuernummer: 123** **75 EUR\n\n---\n\n- English");
});

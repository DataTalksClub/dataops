import assert from "node:assert/strict";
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
  const request = async (url, options = {}) => {
    const method = options.method || "GET";
    calls.push(`${method} ${url}`);
    if (method === "POST" && url.endsWith("/sign")) {
      state.contract = onSign();
      return { contract: state.contract };
    }
    if (method === "POST" && url.endsWith("/decline")) {
      state.contract = { ...state.contract, status: "declined", signers: [{ ...SIGNER, declinedAt: "2026-12-12T14:05:00.000Z" }] };
      return { contract: state.contract };
    }
    if (url.includes("/signing?token=")) {
      return {
        contract: state.contract,
        agreementBlocks: state.blocks,
        viewer: { role: SIGNER.role, name: SIGNER.name, email: SIGNER.email },
        pendingRole: SIGNER.role,
      };
    }
    throw new Error(`unexpected request ${method} ${url}`);
  };

  const page = createContractSignPage({
    documentRef,
    request,
    locationRef: { pathname: "/contracts/c1", search: "?token=t0k3n" },
  });

  return {
    root,
    form,
    calls,
    documentRef,
    start: async () => { page.start(); await nextTicks(); await nextTicks(); },
  };
}

describe("signing page agreement text rendering", () => {
  test("renders the full agreement as semantic HTML text with no embedded PDF iframe or page images", async () => {
    const page = harness();
    await page.start();

    const html = page.root.innerHTML;
    assert.doesNotMatch(html, /<iframe/i);
    assert.doesNotMatch(html, /contract-sign__pdf-page/);
    assert.equal(page.documentRef.created.filter((el) => el.tagName === "IMG").length, 0);

    // Human title, intro, key terms
    assert.match(html, /Student agreement<\/p>/);
    assert.match(html, /<h1 class="contract-sign__title">Product Shipping with AI: Student Agreement<\/h1>/);
    assert.match(html, /Hi Test Student, please read and sign this agreement with DataTalks\.Club\./);
    assert.match(html, /It is already signed by Alexey Grigorev \(DataTalks\.Club\)\./);
    assert.match(html, /<dt>Option<\/dt><dd>Option 2: reduced upfront \+ conditional equity<\/dd>/);
    assert.match(html, /Read the plain-language summary<\/a>/);

    // Full HTML agreement prose: headings, paragraphs, lists, note, dl, responsive table
    assert.match(html, /<h2 id="contract-sign-doc-title" class="contract-sign__card-title">Read the agreement<\/h2>/);
    assert.match(html, /id="contract-sign-download"[^>]*download>Download PDF<\/a>/);
    assert.match(html, /<h3 class="contract-sign__prose-h3">Student Enrollment, Equity and Advisory Agreement<\/h3>/);
    assert.match(html, /<blockquote class="contract-sign__prose-note"><p>Synthetic test copy for layout verification\.<\/p><\/blockquote>/);
    assert.match(html, /<h4 class="contract-sign__prose-h4">1\. Parties and Scope<\/h4>/);
    assert.match(html, /<p>1\.1\. Instructor: Alexey Grigorev, sole proprietor under German law\.<\/p>/);
    assert.match(html, /<ul class="contract-sign__prose-list"><li>Kickoff session on Monday, 11 January 2027;<\/li><li>Nine weekly sessions on Tuesdays\.<\/li><\/ul>/);
    assert.match(html, /<ol class="contract-sign__prose-list"><li>Timing: between 11 January 2027 and 21 March 2028\.<\/li>/);
    assert.match(html, /<dl class="dk-dl contract-sign__prose-dl"><dt>Student name<\/dt><dd>Test Student<\/dd>/);
    assert.match(html, /<td data-label="Upfront tuition">1,000 USD<\/td>/);

    // Sign form, Decline link, next steps, mailto, legal small print
    assert.match(html, /id="contract-sign-name"/);
    assert.match(html, /I have read the agreement and I agree/);
    assert.match(html, /id="contract-sign-accept"[^>]*>Sign agreement<\/button>/);
    assert.match(html, /id="contract-sign-decline"[^>]*>Decline<\/button>/);
    assert.match(html, /What happens next:<\/strong> After you sign, we email you the signed copy\./);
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
    assert.match(empty.root.innerHTML, /This PDF has no selectable text to display inline\. Download the PDF to read the full agreement before signing\./);
    assert.match(empty.root.innerHTML, /Download PDF<\/a>/);
  });

  test("confirming or cancelling Decline keeps the agreement text and never reloads", async () => {
    const page = harness();
    await page.start();
    assert.equal(page.calls.length, 1);

    await page.root.querySelector("#contract-sign-decline").click();
    assert.match(page.root.innerHTML, /Decline this agreement\?/);
    await page.root.querySelector("#contract-sign-decline-cancel").click();
    assert.doesNotMatch(page.root.innerHTML, /Decline this agreement\?/);
    assert.equal(page.calls.length, 1);
    assert.match(page.root.innerHTML, /1\. Parties and Scope/);
  });

  test("signing shows the signed confirmation and signed PDF download above the agreement text", async () => {
    const page = harness();
    await page.start();

    await page.form.dispatch("submit");
    await nextTicks();
    await nextTicks();

    assert.deepEqual(
      page.calls.filter((call) => call.startsWith("POST")),
      ["POST /api/sponsor-crm/contracts/c1/sign"],
    );
    const html = page.root.innerHTML;
    const calloutIndex = html.indexOf("You signed this agreement on");
    const agreementIndex = html.indexOf("The signed agreement</h2>");
    assert.ok(calloutIndex > 0 && agreementIndex > calloutIndex, "signed confirmation appears above the agreement text");
    assert.match(html, /We emailed you the signed copy; you can also download it here\./);
    assert.match(html, /Download the signed copy<\/a>/);
    assert.match(html, /Download signed PDF<\/a>/);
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
      /We could not email you the signed copy yet and will try again\. Please download it here; if you need it by email, write to <a href="mailto:alexey@datatalks\.club">/,
    );
    assert.match(failed.root.innerHTML, /Download the signed copy<\/a>/);

    const unknown = harness({ onSign: () => signedContract(null) });
    await unknown.start();
    await unknown.form.dispatch("submit");
    await nextTicks();
    await nextTicks();
    assert.doesNotMatch(unknown.root.innerHTML, /We emailed you/);
    assert.match(unknown.root.innerHTML, /Everyone has signed\. You can download the signed copy here\./);
  });
});

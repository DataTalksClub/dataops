import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { renderCardQna } from "../src/surfaces/work-detail/card-qna.js";
import { FakeDocument, FakeElement } from "./support/fake-dom.mjs";
const savedDocument = globalThis.document;
afterEach(() => { globalThis.document = savedDocument; });

test("a Card without a Q&A room renders nothing", () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  assert.equal(renderCardQna({ request: async () => ({}), workApiUrl: (p) => p }, { id: "c1" }), null);
});

test("a Card with a room shows its link and loads questions on one click", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  const card = {
    id: "c1",
    title: "Live Data Podcast",
    anchorDate: "2026-12-01",
    cardLinks: [{ name: "Luma", url: "https://luma.com/abc" }],
    qna: { url: "https://qna.dtcdev.click/r/x", presentUrl: "https://qna.dtcdev.click/admin/rooms/1/present" },
  };
  const section = renderCardQna({
    request: async (url) => { calls.push(url); return { questions: [{ text: "Why?", authorName: null, score: 3, status: "visible" }] }; },
    workApiUrl: (p) => p,
  }, card);
  assert.ok(section.textContent.includes("https://qna.dtcdev.click/r/x"));
  assert.ok(section.textContent.includes("Register here: https://luma.com/abc"));
  assert.ok(section.textContent.includes("Ask questions live: https://qna.dtcdev.click/r/x"));
  await section.querySelector("button").click();
  assert.deepEqual(calls, ["/api/cards/c1/qna/questions"]);
  assert.ok(section.textContent.includes("Why? by Anonymous (+3)"));
});

test("a native datatalks.club Q&A room renders the link and announcement without the legacy live-questions button", () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  const card = {
    id: "c-native",
    title: "Giving AI Agents Reliable Access to the Web",
    anchorDate: "2026-12-15",
    cardLinks: [{ name: "Event page", url: "https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web" }],
    qna: {
      url: "https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/",
      presentUrl: "",
    },
  };
  const section = renderCardQna({
    request: async (url) => { calls.push(url); return { questions: [] }; },
    workApiUrl: (p) => p,
  }, card);
  assert.ok(section.textContent.includes("https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/"));
  assert.ok(section.textContent.includes("Register here: https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web"));
  assert.ok(section.textContent.includes("Ask questions live: https://datatalks.club/events/469/giving-ai-agents-reliable-access-to-the-web/qna/"));
  assert.equal(section.querySelector("[data-card-qna-questions]"), null);
  assert.equal(section.querySelector("button").textContent, "Copy announcement");
  assert.deepEqual(calls, []);
});

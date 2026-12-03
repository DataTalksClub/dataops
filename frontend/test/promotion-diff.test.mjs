import test from "node:test";
import assert from "node:assert/strict";
import { alignParagraphs, createVersionDiff, diffWords } from "../src/surfaces/promotion-diff.js";
import { FakeDocument } from "./support/fake-dom.mjs";

const join = (segments, ops) => segments.filter((s) => ops.includes(s.op)).map((s) => s.text).join("");

test("diffWords marks a replaced word and keeps whitespace", () => {
  assert.deepEqual(diffWords("Join us tomorrow for a session", "Join us today for a session"), [
    { op: "same", text: "Join us " },
    { op: "del", text: "tomorrow " },
    { op: "add", text: "today " },
    { op: "same", text: "for a session" },
  ]);
});

test("diffWords round-trips both versions, newlines included", () => {
  const before = "  Hello world\n\nSee you there.\nBye";
  const after = "  Hello brave world\n\nSee you.\nBye now";
  const segments = diffWords(before, after);
  assert.equal(join(segments, ["same", "add"]), after);
  assert.equal(join(segments, ["same", "del"]).replace(/\s+/g, " ").trim(), before.replace(/\s+/g, " ").trim());
});

test("diffWords handles empty sides", () => {
  assert.deepEqual(diffWords("", ""), []);
  assert.deepEqual(diffWords("", "New copy"), [{ op: "add", text: "New copy" }]);
  assert.deepEqual(diffWords("Old copy", undefined), [{ op: "del", text: "Old copy" }]);
});

test("alignParagraphs anchors unchanged paragraphs and pairs the rest in order", () => {
  const before = "Intro.\n\nOld middle.\n\nSame end.";
  const after = "New intro.\n\nIntro.\n\nNew middle.\n\nExtra.\n\nSame end.";
  assert.deepEqual(alignParagraphs(before, after), [
    { left: null, right: "New intro.", same: false },
    { left: "Intro.", right: "Intro.", same: true },
    { left: "Old middle.", right: "New middle.", same: false },
    { left: null, right: "Extra.", same: false },
    { left: "Same end.", right: "Same end.", same: true },
  ]);
});

test("createVersionDiff shows both versions side by side with word marks and a summary", () => {
  const doc = new FakeDocument();
  const older = { n: 2, body: "Join us tomorrow.\n\nBring a laptop.\n\nGone paragraph." };
  const newer = { n: 3, body: "Join us today.\n\nBring a laptop." };
  const view = createVersionDiff(doc, older, newer, (v) => (v.n === 2 ? "Edit" : "Mira rewrite after your note"));
  const heads = view.querySelectorAll(".promo-diff__head").map((node) => node.textContent);
  assert.deepEqual(heads, ["v2 · Edit", "v3 · Mira rewrite after your note"]);
  assert.equal(view.querySelector(".promo-diff__summary").textContent, "1 paragraph rewritten, 1 removed, 1 unchanged · 3 words out, 1 in");
  assert.equal(view.querySelector(".promo-diff__p--old del").textContent, "tomorrow.");
  assert.equal(view.querySelector(".promo-diff__p--new ins").textContent, "today.");
  // Unchanged paragraphs appear in full on both sides.
  assert.deepEqual(view.querySelectorAll(".promo-diff__p--same").map((node) => node.textContent), ["Bring a laptop.", "Bring a laptop."]);
  assert.equal(view.querySelectorAll(".promo-diff__p--old")[1].dataset.v, "v2");
});

test("createVersionDiff says when nothing changed", () => {
  const view = createVersionDiff(new FakeDocument(), { n: 1, body: "Same." }, { n: 2, body: "Same." });
  assert.equal(view.querySelector(".promo-diff__summary").textContent, "1 unchanged");
});

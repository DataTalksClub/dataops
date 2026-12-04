import test from "node:test";
import assert from "node:assert/strict";
import { applyEdit } from "../src/surfaces/promotion-propagate.js";

const before = "Workshop on Tuesday at 10:00.\n\nRegister now: https://example.com/w";
const after = "Workshop on Tuesday at 11:00.\n\nRegister now: https://example.com/w\n\nBring a laptop.";

test("each changed passage is replaced where the related post has it, even inside a longer line", () => {
  const slack = "*Workshop* on Tuesday at 10:00.\n\nRegister now: https://example.com/w";
  assert.deepEqual(applyEdit(before, after, slack), {
    text: "*Workshop* on Tuesday at 11:00.\n\nRegister now: https://example.com/w\n\nBring a laptop.",
    applied: 2,
    missed: 0,
  });
});

test("a passage the related post does not have exactly once is left alone and counted", () => {
  const email = "Subject: Workshop\n\nSee you soon.";
  assert.deepEqual(applyEdit(before, after, email), { text: email, applied: 0, missed: 2 });
  const twice = "10:00. 10:00.";
  assert.equal(applyEdit("At 10:00.", "At 11:00.", twice).missed, 1);
});

test("an unchanged post changes nothing", () => {
  assert.deepEqual(applyEdit(before, before, "Anything"), { text: "Anything", applied: 0, missed: 0 });
});

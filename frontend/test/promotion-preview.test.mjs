import test from "node:test";
import assert from "node:assert/strict";
import {
  linkedInFoldIndex,
  isVariantHeading,
  splitSocialBody,
  tokenizeBody,
  xCharacterCount,
} from "../src/surfaces/promotion-preview.js";

const BODY = [
  "Join the Hireable With AI sessions: https://datatalks.club/hwa (free).",
  "",
  "Use code [CODE] at checkout, {{name}}! Details (see https://en.wikipedia.org/wiki/Foo_(bar)).",
  "A".repeat(150) + " " + "word ".repeat(30),
].join("\n");

test("variant headings follow the Typefully set convention, qualifiers included", () => {
  for (const line of ["LinkedIn", "X", "Twitter:", "Threads", "Substack", "X thread 1", "X 1/3", "X reminder 2/2", "LinkedIn (day-of reminder)"]) {
    assert.ok(isVariantHeading(line), line);
  }
  for (const line of ["X is changing", "1/4", "LinkedIn post about GPUs went viral", ""]) assert.ok(!isVariantHeading(line), line);
});

test("tokens reproduce the body and wrap URLs and placeholders", () => {
  const tokens = tokenizeBody(BODY);
  assert.equal(tokens.map((t) => t.text).join(""), BODY);
  assert.deepEqual(
    tokens.filter((t) => t.type === "link").map((t) => t.text),
    ["https://datatalks.club/hwa", "https://en.wikipedia.org/wiki/Foo_(bar)"],
  );
  assert.deepEqual(tokens.filter((t) => t.type === "placeholder").map((t) => t.text), ["[CODE]", "{{name}}"]);
  assert.deepEqual(tokenizeBody("See [link text] and [LINK].").filter((t) => t.type === "placeholder").map((t) => t.text), ["[LINK]"]);
});


test("a Typefully set splits into LinkedIn text and X posts", () => {
  const parts = splitSocialBody(["LinkedIn", "Long LinkedIn copy", "", "X 1/2", "First tweet", "", "X 2/2", "Second tweet"].join("\n"));
  assert.equal(parts.linkedin, "Long LinkedIn copy");
  assert.deepEqual(parts.xPosts, ["First tweet", "Second tweet"]);
  assert.equal(parts.hasVariants, true);
  assert.deepEqual(splitSocialBody("Plain"), { xPosts: ["Plain"], linkedin: "Plain", hasVariants: false });
});

test("X counts a URL as 23 characters; LinkedIn folds only long posts", () => {
  assert.equal(xCharacterCount("Hi https://example.com/a/very/long/path/that/x/shortens"), 3 + 23);
  assert.equal(linkedInFoldIndex("Short"), null);
  const at = linkedInFoldIndex("word ".repeat(80));
  assert.ok(at > 0 && at <= 210);
});

import test from "node:test";
import assert from "node:assert/strict";
import { describeUnit, linkedInFoldIndex, platformsFor, tokenizeBody, xCharacterCount } from "../src/surfaces/promotion-preview.js";
import {
  adaptShared,
  composeCopy,
  headingPlatform,
  ownPlatforms,
  parseCopy,
  platformChoices,
  platformPosts,
} from "../src/surfaces/promotion-platform-copy.js";

const BODY = [
  "Join the Hireable With AI sessions: https://datatalks.club/hwa (free).",
  "",
  "Use code [CODE] at checkout, {{name}}! Details (see https://en.wikipedia.org/wiki/Foo_(bar)).",
  "A".repeat(150) + " " + "word ".repeat(30),
].join("\n");

test("variant headings follow the Typefully set convention, qualifiers included", () => {
  for (const line of ["LinkedIn", "X", "Twitter:", "Threads", "Substack", "X thread 1", "X 1/3", "X reminder 2/2", "LinkedIn (day-of reminder)"]) {
    assert.ok(headingPlatform(line), line);
  }
  for (const line of ["X is changing", "1/4", "LinkedIn post about GPUs went viral", ""]) assert.equal(headingPlatform(line), null, line);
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


test("a Typefully body is the shared text plus each platform's own posts", () => {
  const parts = parseCopy(["LinkedIn", "Long LinkedIn copy", "", "X 1/2", "First tweet", "", "X 2/2", "Second tweet"].join("\n"));
  assert.deepEqual(parts, { shared: "Long LinkedIn copy", own: { x: ["First tweet", "Second tweet"] } });
  assert.deepEqual(parseCopy("Plain"), { shared: "Plain", own: {} });
});

test("every platform without its own text gets the shared text, adapted and cut into a thread where it must be", () => {
  const post = { channel: "alexey-social", platforms: ["linkedin", "x", "threads", "substack"] };
  const body = "LinkedIn\nHi @[DataTalksClub](urn:li:organization:1) https://a.io/?utm_source=linkedin\n\nX\nShort X";
  assert.deepEqual(platformPosts(post, "x", body), ["Short X"]);
  assert.deepEqual(platformPosts(post, "substack", body), ["Hi DataTalksClub https://a.io/?utm_source=substack"]);
  assert.equal(adaptShared("@[DataTalksClub](urn:li:organization:1)", "x"), "@DataTalksClub");
  assert.deepEqual(ownPlatforms({ ...post, body }), ["x"]);
  const long = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} ${"word ".repeat(18).trim()}.`).join("\n\n");
  const thread = platformPosts(post, "threads", long);
  assert.ok(thread.length > 1 && thread.every((item) => item.length <= 500));
  // Preserve X copy boundaries so the preview matches what the backend validates.
  assert.deepEqual(platformPosts({ channel: "dtc-social" }, "x", long), [long.trim()]);
  assert.equal(platformPosts(post, "x", long).length, 1);
  assert.equal(composeCopy({ shared: "S", own: { threads: ["T"] }, platforms: ["linkedin", "x", "threads"] }), "LinkedIn\nS\n\nThreads\nT");
});

test("a Typefully post shows a tab per platform it goes to, and offers its channel's platforms", () => {
  const post = { channel: "alexey-social", platforms: ["linkedin", "x", "threads", "substack"], body: "Hi" };
  assert.deepEqual(platformsFor(post), [["li", "LinkedIn"], ["x", "X"], ["threads", "Threads"], ["substack", "Substack Notes"]]);
  assert.deepEqual(describeUnit(post)[0], { text: "Post on LinkedIn + X + Threads + Substack Notes" });
  // Threads and Substack Notes are always on for Alexey: no toggle for them.
  assert.deepEqual(platformChoices({ channel: "alexey-social", platforms: ["linkedin", "x"] }), ["linkedin", "x"]);
  assert.deepEqual(platformChoices({ channel: "dtc-social", platforms: ["linkedin", "x"] }), ["linkedin", "x"]);
  assert.deepEqual(platformsFor({ channel: "alexey-social" }), [["li", "LinkedIn"], ["x", "X"], ["threads", "Threads"], ["substack", "Substack Notes"]], "the default: all four");
});

test("X counts a URL as 23 characters; LinkedIn folds only long posts", () => {
  assert.equal(xCharacterCount("Hi https://example.com/a/very/long/path/that/x/shortens"), 3 + 23);
  assert.equal(linkedInFoldIndex("Short"), null);
  const at = linkedInFoldIndex("word ".repeat(80));
  assert.ok(at > 0 && at <= 210);
});

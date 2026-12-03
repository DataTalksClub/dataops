import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument } from "./support/fake-dom.mjs";
import { detectMarkdown, markdownSummary, onlySoft, splitByMarkdown } from "../src/surfaces/promotion-markdown.js";
import { countIssues, createPostCard } from "../src/surfaces/promotion-preview.js";

const kinds = (text) => detectMarkdown(text).map((span) => [span.kind, text.slice(span.start, span.end)]);

test("finds markdown links, bold, clear italic, headings, code and star list markers", () => {
  const text = [
    "# Eight topics",
    "* Course: [AI Engineering Buildcamp: From RAG to Agents](https://maven.com/x/y)",
    "This is **really** good and __also this__, *truly*.",
    "Run `uv sync` first.",
    "```",
    "code",
    "```",
  ].join("\n");
  assert.deepEqual(kinds(text), [
    ["heading", "# "],
    ["list", "* "],
    ["link", "[AI Engineering Buildcamp: From RAG to Agents](https://maven.com/x/y)"],
    ["bold", "**really**"],
    ["bold", "__also this__"],
    ["italic", "*truly*"],
    ["code", "`uv sync`"],
    ["code", "```"],
    ["code", "```"],
  ]);
  assert.equal(markdownSummary(detectMarkdown(text)), "1 link, 2 bold, 1 italic, 1 heading, 3 code, 1 list marker");
});

test("plain post text is not flagged", () => {
  const text = [
    "I'm running an early bird discount: use [CODE] at checkout.",
    "- one dash list",
    "- another line",
    "5 * 3 * 2 = 30, snake_case_name and __init__ stay plain.",
    "#buildinpublic #ai",
    "Link: https://example.com/a_b_c (see it)",
    "2*3*4 is math",
  ].join("\n");
  assert.deepEqual(kinds(text), []);
  assert.equal(markdownSummary([]), "");
});

test("list markers alone are a soft finding", () => {
  const spans = detectMarkdown("* one\n* two");
  assert.equal(onlySoft(spans), true);
  assert.equal(markdownSummary(spans), "2 list markers");
  assert.equal(onlySoft(detectMarkdown("**x**")), false);
});

test("splitting by spans covers the text exactly", () => {
  const text = "a **b** c";
  const pieces = splitByMarkdown(text, detectMarkdown(text));
  assert.equal(pieces.map((piece) => piece.text).join(""), text);
  assert.deepEqual(pieces.map((piece) => piece.span?.kind || null), [null, "bold", null]);
});

const unit = (channel, body) => ({ id: "u", channel, title: "Post", body, plannedDate: "2026-12-08", status: "draft" });
const BODY = "Join us:\n* Course: [Buildcamp](https://maven.com/x)\nIt is **free**.";

test("the LinkedIn and X cards mark markdown; email and Slack do not", () => {
  const doc = new FakeDocument();
  const li = createPostCard(doc, unit("alexey-social", BODY), { platform: "li" });
  const marks = li.querySelectorAll(".promo-post__md");
  assert.deepEqual(marks.map((mark) => mark.textContent), ["* ", "[Buildcamp](https://maven.com/x)", "**free**"]);
  assert.equal(marks[1].getAttribute("title"), "Markdown does not render on LinkedIn; it will show as typed");
  assert.ok(marks[0].className.includes("promo-post__md--soft"));
  const x = createPostCard(doc, unit("alexey-social", BODY), { platform: "x" });
  assert.equal(x.querySelectorAll(".promo-post__md")[1].getAttribute("title"), "Markdown does not render on X; it will show as typed");
  assert.equal(createPostCard(doc, unit("dtc-newsletter", BODY), { platform: "mail" }).querySelectorAll(".promo-post__md").length, 0);
  assert.equal(createPostCard(doc, unit("dtc-slack", BODY), { platform: "chat" }).querySelectorAll(".promo-post__md").length, 0);
});

test("the bottom note counts the markdown, only where it shows as typed", () => {
  const doc = new FakeDocument();
  assert.match(countIssues(doc, unit("alexey-social", BODY), "li").textContent, /Markdown will show as typed: 1 link, 1 bold, 1 list marker/);
  assert.equal(countIssues(doc, unit("dtc-slack", BODY), "chat"), null);
  assert.equal(countIssues(doc, unit("alexey-social", "Plain words only."), "li"), null);
});

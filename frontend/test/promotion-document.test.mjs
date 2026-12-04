import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument } from "./support/fake-dom.mjs";
import { markdownBody } from "../src/surfaces/promotion-document.js";
import { contentFormat, countIssues, createPostCard, describeUnit, platformsFor, unitTarget } from "../src/surfaces/promotion-preview.js";
import { composeBody, createDraft, createEditor } from "../src/surfaces/promotion-composer.js";

const unit = (extra = {}) => ({ id: "u", channel: "alexey-social", title: "Post", body: "Hello", plannedDate: "2026-12-08", status: "draft", ...extra });
const ARTICLE = unit({
  title: "LinkedIn article: Eight topics I speak about",
  body: "Intro line.\n\n## AI Engineering\n\n* Post: [Trends](https://example.com/t)\n* Talk: **live** demo\n\nThe end.",
});
const describe = (u) => describeUnit(u).map((part) => (part.warn ? `!${part.text}` : part.text)).join(" · ");

test("long-form pieces are recognised by format, title prefix or a long body with headings", () => {
  assert.deepEqual(contentFormat(ARTICLE), { kind: "article", label: "LinkedIn article", title: "Eight topics I speak about" });
  assert.equal(contentFormat(unit({ title: "Blog post: How I ship" })).label, "Blog post");
  assert.equal(contentFormat(unit({ title: "Substack post: Weekly" })).label, "Substack post");
  assert.equal(contentFormat(unit({ format: "post", title: "Article: still a post" })), null);
  assert.deepEqual(contentFormat(unit({ format: "article", title: "Eight topics" })), { kind: "article", label: "LinkedIn article", title: "Eight topics" });
  assert.equal(contentFormat(unit({ format: "article", channel: "alexey-substack", title: "Substack post: Weekly" })).label, "Substack post");
  assert.equal(contentFormat(unit({ format: "article", channel: "alexey-substack", title: "Weekly" })).label, "Article");
  for (const format of ["thread", "email", "message", "video"]) {
    assert.equal(contentFormat(unit({ format, title: "LinkedIn article: not one" })), null, `${format} is the channel's replica`);
  }
  assert.equal(contentFormat(unit({ format: "post", body: `# Heading\n\n${"word ".repeat(700)}` })), null, "format beats the long-body guess");
  assert.deepEqual(platformsFor(unit({ format: "article" })), [["doc", "LinkedIn article"]]);
  assert.deepEqual(platformsFor(unit({ format: "post" })), [["li", "LinkedIn"], ["x", "X"], ["threads", "Threads"], ["substack", "Substack Notes"]]);
  assert.equal(contentFormat(unit({ body: `# Heading\n\n${"word ".repeat(700)}` })).label, "Article");
  assert.equal(contentFormat(unit({ body: "word ".repeat(700) })), null);
  assert.equal(contentFormat(unit({ title: "Teaser: the article" })), null);
  assert.deepEqual(platformsFor(ARTICLE), [["doc", "LinkedIn article"]]);
});

test("an article gets the generic document card with rendered markdown and no markdown warnings", () => {
  const doc = new FakeDocument();
  const card = createPostCard(doc, ARTICLE, {});
  assert.equal(card.dataset.platform, "doc");
  assert.equal(card.querySelector(".promo-doc__title").textContent, "Eight topics I speak about");
  const body = card.querySelector(".promo-doc__body");
  assert.equal(body.querySelector("h4").textContent, "AI Engineering");
  assert.deepEqual(body.querySelectorAll("li").map((li) => li.textContent), ["Post: Trends", "Talk: live demo"]);
  assert.equal(body.querySelector("a").href ?? body.querySelector("a").getAttribute("href"), "https://example.com/t");
  assert.equal(body.querySelector("strong").textContent, "live");
  assert.equal(card.querySelectorAll(".promo-post__md").length, 0);
  assert.equal(countIssues(doc, ARTICLE, "doc"), null);
});

test("markdown body: paragraphs, numbered lists and fences", () => {
  const body = markdownBody(new FakeDocument(), "One\ntwo\n\n1. first\n2. second\n\n```\nx = 1\n```\n# Top");
  assert.deepEqual(body.children.map((child) => child.tagName), ["P", "OL", "PRE", "H3"]);
  assert.equal(body.querySelector("p").textContent, "One\ntwo");
  assert.equal(body.querySelector("pre").textContent, "x = 1");
});

test("an article edits as one text and saves the body unchanged in shape", () => {
  const draft = createDraft(ARTICLE);
  assert.equal(draft.li, ARTICLE.body);
  assert.equal(composeBody(ARTICLE, { ...draft, li: "New body" }), "New body");
  const editor = createEditor(new FakeDocument(), ARTICLE, { platform: "doc", draft });
  assert.ok(editor.element.querySelector(".promo-doc textarea"));
});

test("every post says what it is and where it goes", () => {
  assert.equal(describe(ARTICLE), "LinkedIn article · Alexey");
  assert.equal(describe(unit()), "Post on LinkedIn + X + Threads + Substack Notes · Alexey");
  assert.equal(describe(unit({ channel: "dtc-x" })), "Post on X · DTC");
  assert.equal(describe(unit({ channel: "aishl-newsletter" })), "Email · AISHL newsletter");
  assert.equal(describe(unit({ channel: "aishl-newsletter", target: "Workshop attendees" })), "Email · AISHL · Workshop attendees");
  assert.equal(describe(unit({ channel: "dtc-newsletter" })), "Email · DataTalks.Club newsletter");
  assert.equal(describe(unit({ channel: "maven-broadcast", target: "Product Shipping with AI cohort 1" })), "Email · Maven · Product Shipping with AI cohort 1");
  assert.equal(describe(unit({ channel: "maven-broadcast" })), "Email · Maven · !audience not set");
  assert.equal(describe(unit({ channel: "email", target: "MediaGen cohort 1 students" })), "Email · MediaGen cohort 1 students");
  assert.equal(describe(unit({ channel: "dtc-slack", target: "announcements" })), "Slack · #announcements");
  assert.equal(describe(unit({ channel: "dtc-slack" })), "Slack · !channel not set");
  assert.equal(describe(unit({ channel: "email" })), "Email · !audience not set");
  assert.equal(describe(unit({ channel: "telegram" })), "Telegram · !chat not set");
  assert.equal(unitTarget(unit()), null);
});

test("the Slack and Gmail replicas show the target, or the warning when it is missing", () => {
  const doc = new FakeDocument();
  const slack = createPostCard(doc, unit({ channel: "dtc-slack", target: "#course-mediagen" }), {});
  assert.equal(slack.querySelector(".promo-chat__room").textContent, "#course-mediagen");
  const bare = createPostCard(doc, unit({ channel: "dtc-slack" }), {});
  assert.equal(bare.querySelector(".promo-chat__room").textContent, "channel not set");
  assert.ok(bare.querySelector(".promo-chat__room").className.includes("is-missing"));
  const mail = createPostCard(doc, unit({ channel: "email", target: "MediaGen cohort 1 students" }), {});
  assert.equal(mail.querySelector(".promo-mail__to").textContent, "to MediaGen cohort 1 students ▾");
  const maven = createPostCard(doc, unit({ channel: "maven-broadcast" }), {});
  assert.equal(maven.querySelector(".promo-mail__to").textContent, "to: audience not set");
  assert.ok(maven.querySelector(".promo-mail__to").className.includes("is-missing"));
  const aishl = createPostCard(doc, unit({ channel: "aishl-newsletter" }), {});
  assert.equal(aishl.querySelector(".promo-mail__to").textContent, "to AISHL members ▾");
});

test("the Gmail sender row shows the sender name only, never an invented address", () => {
  const doc = new FakeDocument();
  const senders = {
    email: "Alexey Grigorev",
    "maven-broadcast": "Alexey Grigorev via Maven",
    "aishl-newsletter": "AI Shipping Labs",
    "dtc-newsletter": "DataTalks.Club",
    "alexey-substack": "Alexey Grigorev",
  };
  for (const [channel, name] of Object.entries(senders)) {
    const row = createPostCard(doc, unit({ channel }), {}).querySelector(".promo-mail__from");
    const who = row.querySelector(".promo-mail__who");
    assert.equal(who.querySelector("b").textContent, name, channel);
    assert.doesNotMatch(row.textContent, /@/, channel);
  }
});

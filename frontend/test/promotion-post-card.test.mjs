import test from "node:test";
import assert from "node:assert/strict";
import {
  countIssues,
  createPostCard,
  feedFoldIndex,
  foldsAt,
  platformLogo,
  platformsFor,
  postSections,
  tokenizeBody,
  xCharacterCount,
} from "../src/surfaces/promotion-preview.js";

class FakeNode {
  constructor(tag, ns = null) {
    this.tagName = tag.toUpperCase();
    this.namespaceURI = ns;
    this.className = "";
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this._text = "";
    this.value = "";
    this.style = {};
  }
  set textContent(v) {
    this._text = String(v ?? "");
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((c) => c.textContent || "").join("");
  }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === "string") this.children.push({ textContent: node });
      else if (node) this.children.push(node);
    }
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
    if (k === "class") this.className = String(v);
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    const evt = { preventDefault() {}, stopPropagation() { evt.stopped = true; }, ...event };
    for (const fn of this.listeners.get(type) || []) fn(evt);
    return evt;
  }
  focus() {}
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }
  querySelectorAll(selector) {
    const out = [];
    const visit = (node) => {
      if (!node || !node.tagName) return;
      if (matches(node, selector)) out.push(node);
      for (const child of node.children || []) visit(child);
    };
    for (const child of this.children) visit(child);
    return out;
  }
}

function matches(node, selector) {
  if (selector.startsWith(".")) return String(node.className).split(/\s+/).includes(selector.slice(1));
  return node.tagName.toLowerCase() === selector.toLowerCase();
}

const doc = {
  createElement: (tag) => new FakeNode(tag),
  createElementNS: (ns, tag) => new FakeNode(tag, ns),
  createTextNode: (text) => ({ textContent: String(text) }),
};

const LONG = `${"Tomorrow I attack my own agent live. ".repeat(8)}Details: https://example.com/workshop?utm_source=linkedin`;
const SET = ["LinkedIn", "LinkedIn copy with [CODE].", "", "X thread 1", "First tweet.", "", "X thread 2", "Second tweet https://example.com/x"].join("\n");
const unit = (channel, body, extra = {}) => ({ id: "u1", channel, body, title: "Email: Early bird", plannedDate: "2026-12-08", plannedTime: "15:00", ...extra });

test("platformsFor maps channels to tabs in order", () => {
  assert.deepEqual(platformsFor(unit("alexey-social", "")), [["li", "LinkedIn"], ["x", "X"], ["threads", "Threads"], ["substack", "Substack Notes"]]);
  assert.deepEqual(platformsFor(unit("dtc-social", "")), [["li", "LinkedIn"], ["x", "X"]]);
  assert.deepEqual(platformsFor(unit("dtc-linkedin", "")), [["li", "LinkedIn"]]);
  assert.deepEqual(platformsFor(unit("alexey-x", "")), [["x", "X"]]);
  assert.deepEqual(platformsFor(unit("maven-broadcast", "")), [["mail", "Email"]]);
  assert.deepEqual(platformsFor(unit("dtc-slack", "")), [["chat", "Slack"]]);
  assert.deepEqual(platformsFor(unit("telegram", "")), [["chat", "Telegram"]]);
  assert.deepEqual(platformsFor(unit("not-a-channel", "")), [["chat", "Other"]]);
});

test("LinkedIn card folds like the feed and the …more button expands in place", () => {
  const stage = createPostCard(doc, unit("alexey-linkedin", LONG), { platform: "li" });
  assert.equal(stage.getAttribute("data-platform"), "li");
  assert.match(stage.className, /promo-stage--li/);
  const text = stage.querySelector(".promo-post__text");
  const more = text.querySelector(".promo-post__more");
  assert.equal(more.textContent, "…more");
  assert.ok(text.textContent.length < LONG.length);
  more.dispatch("click");
  assert.equal(text.querySelector(".promo-post__more"), null);
  assert.equal(text.textContent, LONG);
  assert.match(stage.textContent, /Alexey Grigorev • You/);
  assert.match(stage.textContent, /Like.*Comment.*Repost.*Send/);
});

test("collapsed: false shows the full text; foldsAt says whether anything hides", () => {
  const u = unit("alexey-linkedin", LONG);
  const text = createPostCard(doc, u, { platform: "li", collapsed: false }).querySelector(".promo-post__text");
  assert.equal(text.textContent, LONG);
  assert.equal(foldsAt(u, "li"), true);
  assert.equal(foldsAt(unit("alexey-linkedin", "Short."), "li"), false);
  assert.equal(foldsAt(u, "li", { body: "Short version." }), false);
  // Three lines fold LinkedIn even when short in characters.
  assert.equal(feedFoldIndex("a\nb\nc\n" + "d".repeat(40), "li"), 5);
  assert.equal(feedFoldIndex("x".repeat(281), "x"), 280);
  assert.equal(feedFoldIndex("x".repeat(280), "x"), null);
});

test("a version body renders instead of the unit body", () => {
  const stage = createPostCard(doc, unit("alexey-linkedin", "Current."), { platform: "li", version: { body: "Older." } });
  assert.equal(stage.querySelector(".promo-post__text").textContent, "Older.");
});

test("a social set shows its X thread as stacked tweets joined by the connector line", () => {
  const stage = createPostCard(doc, unit("alexey-social", SET), { platform: "x" });
  const tweets = stage.querySelectorAll(".promo-x__tweet");
  assert.equal(tweets.length, 2);
  assert.ok(tweets[0].querySelector(".promo-x__line"));
  assert.equal(tweets[1].querySelector(".promo-x__line"), null);
  assert.equal(tweets[0].querySelector(".promo-post__text").textContent, "First tweet.");
  // X shows links short, and keeps the href whole.
  const link = tweets[1].querySelector("a");
  assert.equal(link.getAttribute("href"), "https://example.com/x");
  assert.equal(link.textContent, "example.com/x");
  assert.match(stage.textContent, /@Al_Grigor · Dec 8/);
});

test("Threads and Substack Notes get their own replicas, with the shared text or their own section", () => {
  const post = unit("alexey-social", SET, { platforms: ["linkedin", "x", "threads", "substack"] });
  const threads = createPostCard(doc, post, { platform: "threads" });
  assert.equal(threads.getAttribute("data-platform"), "threads");
  assert.equal(threads.querySelector(".promo-threads").getAttribute("aria-label"), "Threads post");
  assert.equal(threads.querySelector(".promo-post__text").textContent, "LinkedIn copy with [CODE].");
  assert.match(threads.textContent, /al_grigor/);
  const long = unit("alexey-social", `Threads\n${"Paragraph with some words in it. ".repeat(12)}\n\n${"More words follow here. ".repeat(12)}`,
    { platforms: ["linkedin", "threads"] });
  assert.equal(createPostCard(doc, { ...long, body: `LinkedIn\nShared\n\n${long.body}` }, { platform: "threads" })
    .querySelectorAll(".promo-threads__post").length, 2, "own text over 500 characters is cut too");
  const shared = unit("alexey-social", `${"Paragraph with some words in it. ".repeat(12)}\n\n${"More words follow here. ".repeat(12)}`, { platforms: ["linkedin", "threads"] });
  const thread = createPostCard(doc, shared, { platform: "threads" });
  assert.equal(thread.querySelectorAll(".promo-threads__post").length, 2, "the shared text is cut at 500 characters");
  assert.ok(thread.querySelector(".promo-threads__line"));
  const substack = createPostCard(doc, post, { platform: "substack" });
  assert.equal(substack.querySelector(".promo-substack").getAttribute("aria-label"), "Substack note");
  assert.match(substack.textContent, /Alexey Grigorev/);
  assert.match(substack.textContent, /LinkedIn copy with \[CODE\]\./);
  assert.ok(platformLogo(doc, "threads"));
  assert.ok(platformLogo(doc, "substack"));
});

test("a long single X post folds at 280 behind Show more", () => {
  const stage = createPostCard(doc, unit("alexey-x", "word ".repeat(80)), { platform: "x" });
  const more = stage.querySelector(".promo-post__more");
  assert.equal(more.textContent, "Show more");
});

test("email renders as a Gmail reading view with the subject line lifted out", () => {
  const body = "Subject: Early bird ends Monday\n\nHey there,\n\nUse [CODE].";
  const stage = createPostCard(doc, unit("maven-broadcast", body), {});
  assert.equal(stage.getAttribute("data-platform"), "mail");
  assert.equal(stage.querySelector("h4").textContent, "Early bird ends Monday");
  assert.equal(stage.querySelector(".promo-post__text").textContent, "Hey there,\n\nUse [CODE].");
  assert.match(stage.textContent, /Alexey Grigorev via Mavento: audience not set/);
  assert.match(stage.textContent, /Reply.*Forward/);
  const noSubject = createPostCard(doc, unit("email", "Hi"), {});
  assert.equal(noSubject.querySelector("h4").textContent, "Early bird");
});

test("Slack renders as a message in its channel", () => {
  const stage = createPostCard(doc, unit("dtc-slack", "Hi everyone"), {});
  assert.match(stage.textContent, /channel not set/);
  assert.match(stage.textContent, /Alexey Grigorev15:00Hi everyone/);
});

test("body text never becomes markup", () => {
  const stage = createPostCard(doc, unit("dtc-slack", "<img src=x onerror=alert(1)>"), {});
  assert.equal(stage.querySelectorAll("img").length, 1); // the avatar only
  assert.match(stage.textContent, /<img src=x onerror=alert\(1\)>/);
});

test("LinkedIn mentions show the name and count as @name on X", () => {
  const body = "Thanks @[DataTalksClub](urn:li:organization:1) for hosting";
  const tokens = tokenizeBody(body);
  assert.equal(tokens.map((t) => t.text).join(""), body);
  assert.equal(tokens[1].type, "mention");
  assert.equal(tokens[1].name, "DataTalksClub");
  assert.equal(xCharacterCount(body), "Thanks @DataTalksClub for hosting".length);
  const stage = createPostCard(doc, unit("alexey-linkedin", body), { platform: "li" });
  assert.equal(stage.querySelector(".promo-post__text").textContent, "Thanks DataTalks.Club for hosting");
});

test("countIssues stays quiet unless something is over or unfilled", () => {
  assert.equal(countIssues(doc, unit("alexey-x", "Fine."), "x"), null);
  const over = countIssues(doc, unit("alexey-x", "a".repeat(333)), "x");
  assert.equal(over.textContent, "333 / 280 · long post, needs Premium");
  const placeholder = countIssues(doc, unit("alexey-social", SET), "li");
  assert.match(placeholder.textContent, /Fill before it goes out: \[CODE\]/);
  assert.equal(countIssues(doc, unit("alexey-social", SET), "x"), null);
});

test("platformLogo builds an SVG for each kind", () => {
  for (const kind of ["li", "x", "mail", "chat"]) {
    const logo = platformLogo(doc, kind, { small: kind === "x" });
    assert.equal(logo.tagName, "SVG");
    assert.equal(logo.namespaceURI, "http://www.w3.org/2000/svg");
    assert.ok(logo.children.length >= 1);
  }
  assert.match(platformLogo(doc, "x", { small: true }).getAttribute("class"), /promo-plogo--sm/);
});

import test from "node:test";
import assert from "node:assert/strict";
import {
  channelPreviewKind,
  createPostPreview,
  linkedInFoldIndex,
  isVariantHeading,
  splitSocialBody,
  tokenizeBody,
  xCharacterCount,
} from "../src/surfaces/promotion-preview.js";

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.children = [];
    this.attributes = new Map();
    this.listeners = new Map();
    this._text = "";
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
      if (typeof node === "string") this.children.push({ textContent: node, children: [] });
      else if (node) this.children.push(node);
    }
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    const evt = { preventDefault() {}, stopPropagation() {}, ...event };
    for (const fn of this.listeners.get(type) || []) fn(evt);
  }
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
  if (selector.startsWith(".")) return node.className.split(/\s+/).includes(selector.slice(1));
  const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attr) return attr[2] === undefined ? node.attributes.has(attr[1]) : node.attributes.get(attr[1]) === attr[2];
  return node.tagName.toLowerCase() === selector.toLowerCase();
}

const doc = {
  createElement: (tag) => new FakeElement(tag),
  createTextNode: (text) => ({ textContent: String(text), children: [] }),
};

const CHANNELS = {
  "alexey-x": "x",
  "dtc-x": "x",
  "alexey-linkedin": "linkedin",
  "dtc-linkedin": "linkedin",
  "alexey-social": "social",
  "dtc-social": "social",
  "alexey-substack": "email",
  "dtc-newsletter": "email",
  "maven-broadcast": "email",
  "aishl-newsletter": "email",
  email: "email",
  telegram: "message",
  "dtc-slack": "message",
  "youtube-community": "message",
  other: "plain",
};

const BODY = [
  "Join the Hireable With AI sessions: https://datatalks.club/hwa (free).",
  "",
  "Use code [CODE] at checkout, {{name}}! Details (see https://en.wikipedia.org/wiki/Foo_(bar)).",
  "A".repeat(150) + " " + "word ".repeat(30),
].join("\n");

function unit(body = BODY) {
  return { title: "Hireable With AI", body, channel: "alexey-x", plannedDate: "2026-12-02", plannedTime: "09:30" };
}

test("channelPreviewKind maps every promo channel and falls back to plain", () => {
  for (const [channel, kind] of Object.entries(CHANNELS)) assert.equal(channelPreviewKind(channel), kind, channel);
  assert.equal(channelPreviewKind("unknown"), "plain");
  assert.equal(channelPreviewKind(undefined), "plain");
});

test("every kind keeps its copy text; social splits per-platform variants", () => {
  for (const [channelId, kind] of Object.entries(CHANNELS)) {
    const preview = createPostPreview(doc, unit(), { channelId, channelLabel: channelId });
    const classes = preview.className.split(/\s+/);
    assert.ok(classes.includes("promo-preview"), channelId);
    assert.ok(classes.includes(`promo-preview--${kind}`), channelId);
    const copies = preview.querySelectorAll(".promo-unit__copy");
    if (kind === "social") {
      // One copy per platform tab; a body without variant headings shows the
      // whole body in both tabs.
      assert.equal(copies.length, 2, `${channelId} renders one copy per platform`);
      assert.equal(copies[0].textContent, BODY, `${channelId} X copy is the body`);
      assert.equal(copies[1].textContent, BODY, `${channelId} LinkedIn copy is the body`);
      continue;
    }
    assert.equal(copies.length, 1, `${channelId} renders one copy element`);
    assert.equal(copies[0].textContent, BODY, `${channelId} copy text is the body`);
  }
});

test("social preview splits X and LinkedIn variants so each tab shows its outgoing text", () => {
  const body = ["LinkedIn", "LinkedIn-only line with https://example.com/a", "", "X", "X-only line"].join("\n");
  const split = splitSocialBody(body);
  assert.equal(split.hasVariants, true);
  assert.equal(split.linkedin, "LinkedIn-only line with https://example.com/a");
  assert.deepEqual(split.xPosts, ["X-only line"]);

  const preview = createPostPreview(doc, unit(body), { channelId: "alexey-social", channelLabel: "Typefully set" });
  const copies = preview.querySelectorAll(".promo-unit__copy");
  assert.equal(copies.length, 2);
  assert.equal(copies[0].textContent, "X-only line");
  assert.equal(copies[1].textContent, "LinkedIn-only line with https://example.com/a");
  // The X counter counts only X's outgoing text, not the combined draft.
  assert.equal(preview.querySelector(".promo-preview__counter").textContent, `${"X-only line".length} / 280`);

  const plain = splitSocialBody(BODY);
  assert.equal(plain.hasVariants, false);
  assert.deepEqual(plain.xPosts, [BODY]);
  assert.equal(plain.linkedin, BODY);
});

test("variant headings follow the Typefully set convention, qualifiers included", () => {
  for (const line of ["LinkedIn", "X", "Twitter:", "Threads", "Substack", "X thread 1", "X 1/3", "X reminder 2/2", "LinkedIn (day-of reminder)"]) {
    assert.ok(isVariantHeading(line), line);
  }
  for (const line of ["X is changing", "1/4", "LinkedIn post about GPUs went viral", ""]) assert.ok(!isVariantHeading(line), line);
});

test("an X thread renders one bubble per tweet with its own counter", () => {
  // Per-tweet headings ("X 1/2") and a single X heading whose tweets end in
  // "n/m" counter lines both split into tweets; other platforms drop out.
  const headed = ["LinkedIn", "Long LinkedIn post", "", "X 1/2", "First tweet", "", "1/2", "", "X 2/2", "Second tweet", "", "2/2"].join("\n");
  assert.deepEqual(splitSocialBody(headed).xPosts, ["First tweet\n\n1/2", "Second tweet\n\n2/2"]);
  const counted = ["LinkedIn", "Post", "", "X", "One", "", "1/3", "", "Two", "", "2/3", "", "Three", "", "3/3", "", "Threads", "Threads copy", "", "Substack", "Note"].join("\n");
  const split = splitSocialBody(counted);
  assert.deepEqual(split.xPosts, ["One\n\n1/3", "Two\n\n2/3", "Three\n\n3/3"]);
  assert.equal(split.linkedin, "Post");

  const preview = createPostPreview(doc, unit(counted), { channelId: "dtc-social", channelLabel: "Typefully set" });
  const tweets = preview.querySelector(".promo-preview__pane--x").querySelectorAll(".promo-preview__post--x");
  assert.equal(tweets.length, 3);
  assert.deepEqual(
    tweets.map((tweet) => tweet.querySelector(".promo-unit__copy").textContent),
    split.xPosts,
  );
  assert.deepEqual(
    tweets.map((tweet) => tweet.querySelector(".promo-preview__counter").textContent),
    split.xPosts.map((post) => `${post.length} / 280`),
  );
  assert.equal(preview.querySelector(".promo-preview__pane--linkedin").querySelector(".promo-unit__copy").textContent, "Post");
});

test("a set without one platform says so instead of showing the other's copy", () => {
  const preview = createPostPreview(doc, unit(["X", "Only X"].join("\n")), { channelId: "alexey-social" });
  assert.equal(preview.querySelector(".promo-preview__pane--x").querySelector(".promo-unit__copy").textContent, "Only X");
  assert.equal(preview.querySelector(".promo-preview__pane--linkedin").querySelector(".promo-unit__copy"), null);
  assert.match(preview.querySelector(".promo-preview__missing").textContent, /no LinkedIn variant/);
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

test("links open in a new tab and placeholders are marked, as text not HTML", () => {
  const preview = createPostPreview(doc, unit(), { channelId: "other", channelLabel: "Other" });
  const links = preview.querySelectorAll("a");
  assert.equal(links.length, 2);
  assert.equal(links[0].getAttribute("href"), "https://datatalks.club/hwa");
  assert.equal(links[0].getAttribute("target"), "_blank");
  assert.equal(links[0].getAttribute("rel"), "noopener");
  assert.equal(links[0].textContent, "https://datatalks.club/hwa");
  const marks = preview.querySelectorAll(".promo-preview__placeholder");
  assert.deepEqual(marks.map((m) => m.textContent), ["[CODE]", "{{name}}"]);
  assert.equal(marks[0].tagName, "MARK");
  assert.match(marks[0].getAttribute("title"), /fill before approving/);

  const hostile = "<img src=x onerror=alert(1)> https://x.com/a";
  const safe = createPostPreview(doc, unit(hostile), { channelId: "alexey-x" });
  assert.equal(safe.querySelector(".promo-unit__copy").textContent, hostile);
  assert.equal(safe.querySelectorAll("img").length, 0);
});

test("X preview shows identity, counter, and a danger tone over 280", () => {
  const short = createPostPreview(doc, unit("Short post https://example.com/a/very/long/path/that/x/shortens"), {
    channelId: "dtc-x",
    channelLabel: "DTC X",
  });
  assert.equal(short.querySelector(".promo-preview__avatar").textContent, "DTC");
  assert.equal(short.querySelector(".promo-preview__name").textContent, "DataTalks.Club");
  assert.match(short.querySelector(".promo-preview__meta").textContent, /^@DataTalksClub · Dec 2$/);
  const counter = short.querySelector(".promo-preview__counter");
  assert.equal(counter.textContent, `${11 + 23} / 280`);
  assert.ok(!counter.className.includes("promo-preview__counter--over"));

  const exact = createPostPreview(doc, unit("x".repeat(280)), { channelId: "alexey-x" });
  assert.ok(!exact.querySelector(".promo-preview__counter").className.includes("--over"));
  const long = createPostPreview(doc, unit("x".repeat(281)), { channelId: "alexey-x" });
  const over = long.querySelector(".promo-preview__counter");
  assert.equal(over.textContent, "281 / 280");
  assert.ok(over.className.split(" ").includes("promo-preview__counter--over"));
  assert.equal(long.querySelector(".promo-preview__avatar").textContent, "AG");
  assert.equal(xCharacterCount("hi 👋"), 4);
});

test("LinkedIn fold sits after the last whitespace before 210 characters and adds no text", () => {
  assert.equal(linkedInFoldIndex("short post"), null);
  const body = `${"a".repeat(200)} ${"b".repeat(20)} tail`;
  assert.equal(linkedInFoldIndex(body), 201);
  assert.equal(linkedInFoldIndex("z".repeat(300)), 210);

  const preview = createPostPreview(doc, unit(body), { channelId: "alexey-linkedin", channelLabel: "LinkedIn" });
  assert.equal(preview.querySelector(".promo-preview__headline").textContent, "Founder, DataTalks.Club");
  const copy = preview.querySelector(".promo-unit__copy");
  assert.equal(copy.textContent, body);
  const folds = copy.querySelectorAll(".promo-preview__fold");
  assert.equal(folds.length, 1);
  assert.equal(folds[0].textContent, "");
  assert.equal(folds[0].getAttribute("aria-label"), "LinkedIn see more fold");
  const before = copy.children.slice(0, copy.children.indexOf(folds[0])).map((c) => c.textContent).join("");
  assert.equal(before, body.slice(0, 201));

  const shortPreview = createPostPreview(doc, unit("Short"), { channelId: "dtc-linkedin" });
  assert.equal(shortPreview.querySelectorAll(".promo-preview__fold").length, 0);
  assert.equal(shortPreview.querySelector(".promo-preview__headline").textContent, "Company page");
});

test("LinkedIn fold never splits a placeholder that spans it", () => {
  const body = `${"a".repeat(205)} [X Y PROMO] rest of the post`;
  const preview = createPostPreview(doc, unit(body), { channelId: "alexey-linkedin" });
  const copy = preview.querySelector(".promo-unit__copy");
  assert.equal(copy.textContent, body);
  assert.equal(copy.querySelector(".promo-preview__placeholder").textContent, "[X Y PROMO]");
  assert.equal(linkedInFoldIndex(body), 209);
  const fold = copy.querySelector(".promo-preview__fold");
  const mark = copy.querySelector(".promo-preview__placeholder");
  assert.equal(copy.children.indexOf(fold) + 1, copy.children.indexOf(mark), "fold moves before the placeholder");
});

test("social preview renders X and LinkedIn panes with a toggle that switches by class", () => {
  const preview = createPostPreview(doc, unit(), { channelId: "alexey-social", channelLabel: "Typefully set" });
  assert.ok(preview.querySelector(".promo-preview__pane--x .promo-preview__post--x") || preview.querySelector(".promo-preview__post--x"));
  assert.ok(preview.querySelector(".promo-preview__post--linkedin"));
  assert.equal(preview.querySelectorAll(".promo-preview__text").length, 2);
  assert.equal(preview.querySelectorAll(".promo-unit__copy").length, 2);
  assert.ok(preview.className.includes("promo-preview--show-x"));

  const [xButton, linkedInButton] = preview.querySelectorAll("button");
  assert.equal(xButton.textContent, "X");
  assert.equal(linkedInButton.textContent, "LinkedIn");
  assert.equal(xButton.getAttribute("aria-pressed"), "true");
  assert.equal(linkedInButton.getAttribute("aria-pressed"), "false");

  linkedInButton.dispatch("click");
  assert.ok(preview.className.split(" ").includes("promo-preview--show-linkedin"));
  assert.ok(preview.className.split(" ").includes("promo-preview--social"));
  assert.ok(!preview.className.includes("promo-preview--show-x"));
  assert.equal(xButton.getAttribute("aria-pressed"), "false");
  assert.equal(linkedInButton.getAttribute("aria-pressed"), "true");

  xButton.dispatch("click");
  assert.ok(preview.className.includes("promo-preview--show-x"));
  assert.equal(xButton.getAttribute("aria-pressed"), "true");
});

test("email preview shows sender and subject; message preview shows sender and time", () => {
  const mail = createPostPreview(doc, unit(), { channelId: "aishl-newsletter", channelLabel: "AISHL newsletter" });
  const values = mail.querySelectorAll(".promo-preview__mail-value").map((v) => v.textContent);
  assert.deepEqual(values, ["AI Shipping Labs", "Hireable With AI"]);
  assert.equal(
    createPostPreview(doc, unit(), { channelId: "maven-broadcast" }).querySelector(".promo-preview__mail-value").textContent,
    "Maven",
  );

  const chat = createPostPreview(doc, unit(), { channelId: "telegram", channelLabel: "Telegram" });
  assert.equal(chat.querySelector(".promo-preview__name").textContent, "Alexey Grigorev");
  assert.equal(chat.querySelector(".promo-preview__time").textContent, "09:30");
  assert.equal(chat.querySelector(".promo-preview__platform").textContent, "Telegram");
});

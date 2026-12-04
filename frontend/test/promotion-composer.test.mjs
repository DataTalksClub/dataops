import test from "node:test";
import assert from "node:assert/strict";
import { postSections } from "../src/surfaces/promotion-preview.js";
import { composeBody, createDraft, createEditor, draftPosts, resetOwn } from "../src/surfaces/promotion-composer.js";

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

const SET = ["LinkedIn", "LinkedIn copy with [CODE].", "", "X thread 1", "First tweet.", "", "X thread 2", "Second tweet https://example.com/x"].join("\n");
const unit = (channel, body, extra = {}) => ({ id: "u1", channel, body, title: "Email: Early bird", plannedDate: "2026-12-08", plannedTime: "15:00", ...extra });

test("composeBody: the shared text goes everywhere; a platform typed into gets its own section", () => {
  const social = unit("alexey-social", "Same text", { platforms: ["linkedin", "x", "threads"] });
  const draft = createDraft(social);
  // Editing brings back the platforms every Alexey post keeps: Threads and Substack Notes.
  assert.deepEqual(draft, { li: "Same text", own: {}, platforms: ["linkedin", "x", "threads", "substack"] });
  assert.equal(composeBody(social, draft), "Same text");
  // Editing the LinkedIn text propagates: X and Threads have no text of their own.
  draft.li = "LinkedIn version";
  assert.equal(composeBody(social, draft), "LinkedIn version");
  assert.deepEqual(draftPosts(social, draft, "threads"), ["LinkedIn version"]);
  draft.own.x = ["Short X", "Second"];
  assert.equal(composeBody(social, draft), "LinkedIn\nLinkedIn version\n\nX thread 1\nShort X\n\nX thread 2\nSecond");
  // Round trip: the recomposed body splits back into the same posts.
  assert.deepEqual(postSections(composeBody(social, draft), social), { li: "LinkedIn version", x: ["Short X", "Second"] });
  // Own text that came back to the shared text, or a platform taken off the post, leaves no section.
  draft.own.threads = ["LinkedIn version"];
  draft.platforms = ["linkedin", "threads"];
  assert.equal(composeBody(social, draft), "LinkedIn version");
  resetOwn(draft, "x");
  assert.deepEqual(draft.own, { threads: ["LinkedIn version"] });
  const x = unit("alexey-x", "One", { platforms: ["x"] });
  assert.equal(composeBody(x, { li: "", own: { x: ["One", "Two", " "] }, platforms: ["x"] }), "X thread 1\nOne\n\nX thread 2\nTwo");
  assert.equal(composeBody(x, { li: "Old", own: { x: ["Only one"] }, platforms: ["x"] }), "Only one");
  const mail = unit("email", "Subject: Hi\n\nBody");
  const mailDraft = createDraft(mail);
  assert.deepEqual(mailDraft, { li: "Body", x: [], subject: "Hi" });
  mailDraft.li = "New body";
  assert.equal(composeBody(mail, mailDraft), "Subject: Hi\n\nNew body");
});

test("LinkedIn editor puts a textarea in place of the text with the 3,000 count", () => {
  const u = unit("alexey-social", SET);
  const draft = createDraft(u);
  const editor = createEditor(doc, u, { platform: "li", draft });
  assert.match(editor.element.className, /is-editing/);
  const field = editor.element.querySelector("textarea");
  assert.equal(field.value, "LinkedIn copy with [CODE].");
  assert.match(editor.element.querySelector(".promo-li__count").textContent, /^26 \/ 3,000$/);
  field.value = "Edited";
  field.dispatch("input");
  assert.equal(draft.li, "Edited");
  assert.equal(editor.element.querySelector(".promo-li__count").textContent, "6 / 3,000");
  assert.equal(editor.getBody(), "LinkedIn\nEdited\n\nX thread 1\nFirst tweet.\n\nX thread 2\nSecond tweet https://example.com/x");
});

test("X editor is a thread composer sharing the draft; add and remove posts", () => {
  const u = unit("alexey-social", SET);
  const draft = createDraft(u);
  const editor = createEditor(doc, u, { platform: "x", draft });
  let fields = editor.element.querySelectorAll("textarea");
  assert.equal(fields.length, 2);
  assert.equal(fields[0].getAttribute("aria-label"), "Post 1 of 2");
  fields[0].value = "a".repeat(275);
  fields[0].dispatch("input");
  assert.equal(draft.own.x[0], "a".repeat(275));
  const ring = editor.element.querySelector(".promo-x__ring");
  assert.equal(ring.querySelector("b").textContent, "5");
  assert.match(ring.querySelector("svg").children[1].getAttribute("class"), /is-warn/);
  const add = editor.element.querySelector(".promo-x__add").querySelector("button");
  add.dispatch("click");
  assert.equal(draft.own.x.length, 3);
  fields = editor.element.querySelectorAll("textarea");
  assert.equal(fields.length, 3);
  editor.element.querySelectorAll(".promo-x__remove")[2].dispatch("click");
  assert.equal(draft.own.x.length, 2);
  assert.equal(editor.element.querySelectorAll("textarea").length, 2);
});

test("X shows the shared text until typed into; Threads and Substack edit in their replicas", () => {
  const u = unit("alexey-social", "Shared copy", { platforms: ["linkedin", "x", "threads", "substack"] });
  const draft = createDraft(u);
  const x = createEditor(doc, u, { platform: "x", draft });
  assert.equal(x.element.querySelector("textarea").value, "Shared copy");
  assert.equal(draft.own.x, undefined, "only showing the shared text gives X nothing of its own");
  const threads = createEditor(doc, u, { platform: "threads", draft });
  assert.ok(threads.element.querySelector(".promo-threads"));
  const field = threads.element.querySelector("textarea");
  assert.equal(field.value, "Shared copy");
  field.value = "Threads only";
  field.dispatch("input");
  assert.deepEqual(draft.own.threads, ["Threads only"]);
  const substack = createEditor(doc, u, { platform: "substack", draft });
  assert.ok(substack.element.querySelector(".promo-substack"));
  assert.equal(substack.getBody(), "LinkedIn\nShared copy\n\nThreads\nThreads only");
});

test("editor keys: Escape cancels, Cmd/Ctrl+Enter submits the body, and keys stay inside", () => {
  const u = unit("dtc-slack", "Hello");
  const draft = createDraft(u);
  const calls = [];
  const editor = createEditor(doc, u, { platform: "chat", draft, onCancel: () => calls.push("cancel"), onSubmit: (body) => calls.push(body) });
  const field = editor.element.querySelector("textarea");
  field.value = "Hello all";
  field.dispatch("input");
  assert.equal(field.dispatch("keydown", { key: "a" }).stopped, true);
  field.dispatch("keydown", { key: "Escape" });
  field.dispatch("keydown", { key: "Enter", ctrlKey: true });
  assert.deepEqual(calls, ["cancel", "Hello all"]);
});

test("mail editor keeps the Gmail chrome and edits the body under the subject", () => {
  const u = unit("maven-broadcast", "Subject: Hi there\n\nBody text");
  const draft = createDraft(u);
  const editor = createEditor(doc, u, { platform: "mail", draft });
  assert.equal(editor.element.querySelector("h4").textContent, "Hi there");
  assert.equal(editor.element.querySelector("textarea").value, "Body text");
});

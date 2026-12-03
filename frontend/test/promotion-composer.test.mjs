import test from "node:test";
import assert from "node:assert/strict";
import { postSections } from "../src/surfaces/promotion-preview.js";
import { composeBody, createDraft, createEditor } from "../src/surfaces/promotion-composer.js";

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

test("composeBody keeps one text while LinkedIn and X agree, else writes sections", () => {
  const social = unit("alexey-social", "Same text");
  const draft = createDraft(social);
  assert.deepEqual(draft, { li: "Same text", x: ["Same text"] });
  assert.equal(composeBody(social, draft), "Same text");
  draft.li = "LinkedIn version";
  assert.equal(composeBody(social, draft), "LinkedIn\nLinkedIn version\n\nX\nSame text");
  draft.x.push("Second");
  assert.equal(composeBody(social, draft), "LinkedIn\nLinkedIn version\n\nX thread 1\nSame text\n\nX thread 2\nSecond");
  // Round trip: the recomposed body splits back into the same draft.
  assert.deepEqual(postSections(composeBody(social, draft)), { li: "LinkedIn version", x: ["Same text", "Second"] });
  const x = unit("alexey-x", "One");
  assert.equal(composeBody(x, { li: "", x: ["One", "Two", " "] }), "X thread 1\nOne\n\nX thread 2\nTwo");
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
  assert.equal(draft.x[0], "a".repeat(275));
  const ring = editor.element.querySelector(".promo-x__ring");
  assert.equal(ring.querySelector("b").textContent, "5");
  assert.match(ring.querySelector("svg").children[1].getAttribute("class"), /is-warn/);
  const add = editor.element.querySelector(".promo-x__add").querySelector("button");
  add.dispatch("click");
  assert.equal(draft.x.length, 3);
  fields = editor.element.querySelectorAll("textarea");
  assert.equal(fields.length, 3);
  editor.element.querySelectorAll(".promo-x__remove")[2].dispatch("click");
  assert.equal(draft.x.length, 2);
  assert.equal(editor.element.querySelectorAll("textarea").length, 2);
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

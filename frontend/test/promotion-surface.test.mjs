import test from "node:test";
import assert from "node:assert/strict";
import { createPromotionSurface, hasUnitCopy, isReadyForApproval } from "../src/surfaces/promotion.js";

test("isReadyForApproval excludes blocked units and units without copy", () => {
  assert.equal(isReadyForApproval({ status: "draft", body: "Hello world" }), true);
  assert.equal(isReadyForApproval({ status: "draft", body: "   " }), false);
  assert.equal(isReadyForApproval({ status: "draft" }), false);
  assert.equal(isReadyForApproval({ status: "draft", body: "Hello", blockedBy: "Orin" }), false);
  assert.equal(isReadyForApproval({ status: "approved", body: "Hello" }), false);
  assert.equal(hasUnitCopy({ body: "Post text" }), true);
  assert.equal(hasUnitCopy({ notes: "Inventory note only" }), false);
});

class FakeElement {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.children = [];
    this.attributes = new Map();
    this.dataset = {};
    this.listeners = new Map();
    this.open = false;
    this.hidden = false;
    this.value = "";
    this.type = "";
    this.checked = false;
    this.selected = false;
    this._text = "";
  }
  set textContent(v) {
    this._text = String(v ?? "");
    this.children = [];
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent || "").join("");
  }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === "string") this.children.push({ textContent: node, children: [] });
      else if (node) this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this._text = "";
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  removeAttribute(k) {
    this.attributes.delete(k);
  }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    const evt = { preventDefault() {}, ...event };
    for (const fn of this.listeners.get(type) || []) fn(evt);
  }
  querySelector(selector) {
    const all = this.querySelectorAll(selector);
    return all[0] || null;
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
  get lastChild() {
    return this.children[this.children.length - 1] || null;
  }
}

function matches(node, selector) {
  if (selector.startsWith(".")) return (node.className || "").split(/\s+/).includes(selector.slice(1));
  if (selector.startsWith("#")) return node.id === selector.slice(1);
  const attr = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(selector);
  if (attr) {
    const key = attr[1];
    if (key.startsWith("data-")) {
      const camel = key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase());
      return attr[2] === undefined ? node.dataset[camel] !== undefined : node.dataset[camel] === attr[2];
    }
    return attr[2] === undefined ? node.attributes.has(key) : node.attributes.get(key) === attr[2];
  }
  return node.tagName.toLowerCase() === selector.toLowerCase();
}

function fakeDocument() {
  const doc = {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text), children: [] }),
    querySelector: () => null,
  };
  return doc;
}

test("promotion surface shows full copy in Needs approval, hides metadata in collapsed details, and supports inline edit and comment", async () => {
  const doc = fakeDocument();
  const root = doc.createElement("div");
  const requests = [];
  const longBody = "Line 1: Real post text for Alexey.\n\n" + "A".repeat(260);
  const plan = {
    window: { from: "2026-11-18", to: "2027-03-02", today: "2026-12-02", leadDays: 10 },
    viewer: { owner: true },
    channels: [{ id: "alexey-social", label: "Alexey's X + LinkedIn (Typefully set)" }],
    gaps: [{ code: "late-start", severity: "danger", occasionKey: "standalone:1", title: "Hireable With AI", date: "2026-12-02", message: "Late start" }],
    occasions: [
      {
        key: "standalone:1",
        title: "Hireable With AI sessions",
        date: "2026-12-02",
        daysToGo: 0,
        kind: "launch",
        kindLabel: "Launch",
        promotion: "required",
        gaps: [],
        counts: { draft: 2, approved: 0, rejected: 0, scheduled: 0, published: 0 },
        units: [
          {
            id: "u-ready",
            occasionKey: "standalone:1",
            channel: "alexey-social",
            title: "Post: Hireable With AI sessions",
            body: longBody,
            notes: "Inventory HWA-01: internal note",
            plannedDate: "2026-12-02",
            status: "draft",
            origin: { type: "custom" },
            comments: [{ id: "c1", by: "alexey", at: "2026-12-02T16:00:00Z", body: "Tighten CTA" }],
            version: 1,
          },
          {
            id: "u-empty",
            occasionKey: "standalone:1",
            channel: "alexey-social",
            title: "Follow-up without copy",
            notes: "Inventory HWA-02: Posts file not found",
            plannedDate: "2026-12-03",
            status: "draft",
            origin: { type: "custom" },
            version: 1,
          },
        ],
      },
    ],
  };

  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    request: async (url, options = {}) => {
      requests.push({ url, method: options.method || "GET", body: options.body ? JSON.parse(options.body) : undefined });
      if (url === "/api/promotion/plan") return plan;
      return { unit: plan.occasions[0].units[0] };
    },
  });

  await surface.renderPromotionSurface();

  // Needs approval view only shows u-ready (not u-empty)
  const cards = root.querySelectorAll(".promo-unit");
  assert.equal(cards.length, 1);
  assert.equal(cards[0].dataset.unitId, "u-ready");

  // Full body is shown without 220-char truncation
  const copy = cards[0].querySelector(".promo-unit__copy");
  assert.equal(copy.textContent, longBody);

  // Internal metadata is inside collapsed <details>
  const details = cards[0].querySelector(".promo-unit__details");
  assert.equal(details.open, false);
  assert.match(details.textContent, /Inventory HWA-01: internal note/);

  // Existing comment is visible
  assert.match(cards[0].querySelector(".promo-unit__comments").textContent, /Tighten CTA/);

  // Inline Edit submits PATCH and demotes Approve to secondary while open
  const approveBefore = cards[0].querySelectorAll("button").find((b) => b.textContent === "Approve");
  assert.match(approveBefore.className, /dk-button--primary/);
  const editBtn = cards[0].querySelectorAll("button").find((b) => b.textContent === "Edit");
  editBtn.dispatch("click");
  const approveWhileEditing = root.querySelector(".promo-unit").querySelectorAll("button").find((b) => b.textContent === "Approve");
  assert.match(approveWhileEditing.className, /dk-button--secondary/);
  const editorForm = root.querySelector(".promo-unit__inline-form");
  const textarea = editorForm.querySelector("textarea");
  textarea.value = "Updated post copy";
  editorForm.dispatch("submit");
  await new Promise((r) => setTimeout(r, 0));
  const patchReq = requests.find((r) => r.method === "PATCH");
  assert.equal(patchReq.url, "/api/promotion/units/u-ready");
  assert.equal(patchReq.body.body, "Updated post copy");

  // Inline Comment submits POST /comments
  const commentBtn = root.querySelector(".promo-unit").querySelectorAll("button").find((b) => b.textContent === "Comment");
  commentBtn.dispatch("click");
  const commentForm = root.querySelector(".promo-unit__inline-form");
  commentForm.querySelector("textarea").value = "Looks good after edit";
  commentForm.dispatch("submit");
  await new Promise((r) => setTimeout(r, 0));
  const commentReq = requests.find((r) => r.url === "/api/promotion/units/u-ready/comments");
  assert.equal(commentReq.method, "POST");
  assert.equal(commentReq.body.body, "Looks good after edit");

  // Switching to By occasion shows both units and u-empty shows "No text yet"
  const tabs = root.querySelectorAll(".dk-tab");
  tabs[1].dispatch("click");
  const occasionDetails = root.querySelector(".promo-occasion");
  occasionDetails.open = true;
  const occCards = root.querySelectorAll(".promo-unit");
  assert.equal(occCards.length, 2);
  assert.match(occCards[1].querySelector(".promo-unit__empty").textContent, /No text yet/);
});

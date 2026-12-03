import test from "node:test";
import assert from "node:assert/strict";
import { createTypefullySync } from "../src/surfaces/promotion-typefully-sync.js";

class Node {
  constructor(tag) {
    this.tagName = tag.toUpperCase();
    this.className = "";
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.open = false;
    this.checked = false;
    this.value = "";
    this._text = "";
  }
  set textContent(value) {
    this._text = String(value ?? "");
    this.children = [];
  }
  get textContent() {
    return this._text + this.children.map((child) => child.textContent).join("");
  }
  append(...nodes) {
    this.children.push(...nodes.filter(Boolean));
  }
  replaceChildren(...nodes) {
    this._text = "";
    this.children = [];
    this.append(...nodes);
  }
  setAttribute(key, value) {
    this.attributes.set(key, String(value));
  }
  getAttribute(key) {
    return this.attributes.get(key) ?? null;
  }
  removeAttribute(key) {
    this.attributes.delete(key);
  }
  addEventListener(type, fn) {
    this.listeners.set(type, [...(this.listeners.get(type) || []), fn]);
  }
  dispatch(type) {
    for (const fn of this.listeners.get(type) || []) fn({ preventDefault() {} });
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    this.dispatch("close");
  }
  all(predicate, out = []) {
    for (const child of this.children) {
      if (predicate(child)) out.push(child);
      child.all?.(predicate, out);
    }
    return out;
  }
  byClass(name) {
    return this.all((node) => String(node.className).split(" ").includes(name));
  }
}

const documentRef = { createElement: (tag) => new Node(tag) };
const flush = () => new Promise((resolve) => setImmediate(resolve));

const option = (unitId, title, extra = {}) => ({
  unitId, title, channel: "alexey-x", plannedDate: "2026-12-10", status: "draft", occasionKey: "card:c", occasionTitle: "Evals in CI", ...extra,
});

function syncResult() {
  return {
    dryRun: false,
    socialSetIds: ["188312", "182343"],
    counts: { linked: 1, alreadyLinked: 42, toPick: 2, suggested: 1, conflicts: 0, missing: 0, skipped: 0 },
    linked: [{ socialSetId: "182343", draftId: "41", unitId: "u-1", unitTitle: "Clear post", draftTitle: "Clear draft", applied: true }],
    picks: [
      {
        socialSetId: "188312", draftId: "42", draftTitle: "AISHL event: Evals in CI", draftStatus: "draft", scheduledDate: null,
        preview: "Tomorrow: evals in CI", reason: "no_matching_unit", candidates: [{ ...option("u-7", "Evals reminder"), score: 0.8 }],
      },
      { socialSetId: "188312", draftId: "43", draftTitle: "Orphan", draftStatus: "draft", scheduledDate: null, preview: "", reason: "no_matching_unit", candidates: [] },
    ],
    conflicts: [],
    missing: [],
    skipped: [],
    options: { 188312: [option("u-7", "Evals reminder"), option("u-8", "Another post")], 182343: [] },
  };
}

test("Sync Typefully is owner-only, links clear matches, and quick-picks the rest with link-only calls", async () => {
  const calls = [];
  let reloads = 0;
  const api = async (path, options) => {
    calls.push({ path, body: JSON.parse(options.body) });
    if (path === "/typefully/sync") return syncResult();
    return { unit: { id: JSON.parse(options.body).unitId, title: "Evals reminder" }, alreadyLinked: false };
  };
  const sync = createTypefullySync({ documentRef, api, onLinked: async () => { reloads += 1; } });
  assert.equal(sync.button.hidden, true, "hidden until the plan says the viewer is an owner");
  sync.setOwner(true);
  assert.equal(sync.button.hidden, false);
  assert.equal(sync.button.textContent, "Sync Typefully");

  sync.button.dispatch("click");
  assert.equal(sync.button.disabled, true);
  assert.equal(sync.button.textContent, "Syncing…");
  await flush();
  assert.equal(sync.button.disabled, false);
  assert.equal(sync.dialog.open, true);
  assert.deepEqual(calls[0], { path: "/typefully/sync", body: {} });

  const text = sync.dialog.textContent;
  assert.match(text, /1 linked/);
  assert.match(text, /42 already linked/);
  assert.match(text, /2 to pick/);
  assert.match(text, /never publishes, moves or edits anything in Typefully/);
  assert.match(text, /Clear draft → Clear post/);
  assert.match(text, /Pick a post · 1/);
  assert.match(text, /No likely post · 1/);

  const [suggested, orphan] = sync.dialog.byClass("promo-sync-pick");
  assert.equal(suggested.dataset.draftId, "42");
  assert.match(suggested.textContent, /Alexey's Typefully · Draft 42 · Unscheduled/);
  assert.match(suggested.textContent, /Evals reminder/);
  assert.match(suggested.textContent, /alexey-x · .* · Evals in CI/);
  const linkButton = suggested.byClass("promo-sync-pick__link")[0];
  assert.equal(linkButton.disabled, true, "Link waits for a choice");
  const select = suggested.all((node) => node.tagName === "SELECT")[0];
  assert.deepEqual(select.children.map((item) => item.value), ["", "u-8"], "the select offers posts the radios do not");
  assert.equal(orphan.all((node) => node.tagName === "INPUT").length, 0);
  assert.equal(orphan.all((node) => node.tagName === "SELECT")[0].children.length, 3);

  const radio = suggested.all((node) => node.tagName === "INPUT")[0];
  radio.checked = true;
  radio.dispatch("change");
  assert.equal(linkButton.disabled, false);
  linkButton.dispatch("click");
  await flush();
  assert.deepEqual(calls[1], { path: "/typefully/link", body: { unitId: "u-7", draftId: "42", socialSetId: "188312" } });
  const linked = sync.dialog.byClass("promo-sync-pick")[0];
  assert.equal(linked.dataset.state, "linked");
  assert.match(linked.textContent, /Linked to “Evals reminder”/);
  assert.match(sync.dialog.textContent, /2 linked/);
  assert.match(sync.dialog.textContent, /1 to pick/);
  const orphanSelect = sync.dialog.byClass("promo-sync-pick")[1].all((node) => node.tagName === "SELECT")[0];
  assert.deepEqual(orphanSelect.children.map((item) => item.value), ["", "u-8"], "a linked post drops out of other picks");

  sync.dialog.close();
  await flush();
  assert.equal(reloads, 1, "closing after a link reloads the plan");
});

test("Sync Typefully shows a failed sync and a refused link without closing", async () => {
  let fail = true;
  const api = async (path) => {
    if (path === "/typefully/sync") {
      if (fail) throw new Error("Typefully GET failed (HTTP 503)");
      return { ...syncResult(), linked: [], counts: { linked: 0, alreadyLinked: 0 } };
    }
    throw new Error("Typefully draft 42 is already linked to “Other”");
  };
  const sync = createTypefullySync({ documentRef, api, onLinked: async () => {} });
  await sync.run();
  assert.match(sync.dialog.textContent, /Typefully GET failed \(HTTP 503\)/);
  fail = false;
  const again = sync.dialog.all((node) => node.textContent === "Sync again")[0];
  again.dispatch("click");
  await flush();
  const pick = sync.dialog.byClass("promo-sync-pick")[0];
  const radio = pick.all((node) => node.tagName === "INPUT")[0];
  radio.dispatch("change");
  pick.byClass("promo-sync-pick__link")[0].dispatch("click");
  await flush();
  assert.match(sync.dialog.byClass("promo-sync-pick")[0].textContent, /already linked to “Other”/);
  assert.equal(sync.dialog.open, true);
});

test("Sync Typefully says when everything is linked", async () => {
  const sync = createTypefullySync({
    documentRef,
    api: async () => ({ ...syncResult(), linked: [], picks: [], counts: { linked: 0, alreadyLinked: 44 } }),
    onLinked: async () => {},
  });
  await sync.run();
  assert.match(sync.dialog.textContent, /Everything is linked/);
  assert.match(sync.dialog.textContent, /0 to pick/);
});

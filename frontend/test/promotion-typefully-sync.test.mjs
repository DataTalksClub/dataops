import test from "node:test";
import assert from "node:assert/strict";
import { berlinSchedule, comparableTexts, createTypefullySync, SYNC_SENTENCE } from "../src/surfaces/promotion-typefully-sync.js";

class Node {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.className = "";
    this.children = [];
    this.dataset = {};
    this.attributes = new Map();
    this.listeners = new Map();
    this.hidden = false;
    this.disabled = false;
    this.open = false;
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
  dispatch(type, event = {}) {
    for (const fn of this.listeners.get(type) || []) fn({ preventDefault() {}, target: this, ...event });
  }
  showModal() {
    this.open = true;
  }
  close() {
    this.open = false;
    this.dispatch("close");
  }
  querySelector() {
    return null;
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

const keyListeners = [];
const documentRef = {
  addEventListener: (type, fn) => type === "keydown" && keyListeners.push(fn),
  createElement: (tag) => new Node(tag),
  createElementNS: (_ns, tag) => new Node(tag),
  createTextNode: (text) => {
    const node = new Node("#text");
    node.textContent = text;
    return node;
  },
};
const flush = () => new Promise((resolve) => setImmediate(resolve));
// A key press reaches every sync instance; only the one with an open dialog acts on it.
const press = (key) => {
  let stopped = false;
  for (const fn of keyListeners) fn({ key, target: { tagName: "BODY" }, preventDefault() {}, stopPropagation() { stopped = true; } });
  return stopped;
};

const unit = (unitId, title, extra = {}) => ({
  unitId, socialSetId: "188312", title, channel: "alexey-linkedin", plannedDate: "2026-12-10", status: "draft",
  occasionKey: "card:c", occasionTitle: "Product Shipping with AI", body: "", linkable: true, ...extra,
});
const draft = (draftId, extra = {}) => ({
  socialSetId: "188312", draftId, status: "draft", title: "", scheduledAt: null, posts: { linkedin: ["Cohort 1 opens next week."] },
  state: "review", unitId: null, score: null, alternatives: [], ...extra,
});

function syncResult() {
  return {
    applied: true,
    socialSetIds: ["188312", "182343"],
    counts: { autoLinked: 38, alreadyLinked: 45, toReview: 3, ignored: 1, missing: 0 },
    drafts: [
      draft("41", { state: "auto", unitId: "u-1", score: 0.98 }),
      draft("50", { state: "linked", unitId: "u-2" }),
      // A weak guess sorts after a strong one.
      draft("43", { unitId: "u-8", score: 0.3, posts: { linkedin: ["Shipping with AI: the recap"] } }),
      draft("42", {
        unitId: "u-7", score: 0.8, alternatives: [{ unitId: "u-8", score: 0.3 }], scheduledAt: "2026-12-12T14:00:00Z",
        posts: { linkedin: ["Cohort 1 opens next week. Reply for the syllabus."] },
      }),
      draft("44", { posts: { x: ["A zebra and a quokka"] } }),
    ],
    units: [
      unit("u-1", "Clear", { linkable: false }),
      unit("u-7", "Post: Product Shipping with AI, Cohort 1", { body: "Cohort 1 opens next week. Reply if you want the syllabus." }),
      unit("u-8", "Post: Product Shipping with AI, recap", { body: "Recap", plannedDate: "2026-12-20" }),
      unit("u-9", "Office hours", { channel: "alexey-x", occasionTitle: "Office hours" }),
      unit("u-dtc", "DTC post", { socialSetId: "182343" }),
    ],
    missing: [],
    skipped: [],
  };
}

function harness() {
  const calls = [];
  let reloads = 0;
  const api = async (path, options = {}) => {
    calls.push({ path, method: options.method, body: options.body ? JSON.parse(options.body) : undefined });
    if (path === "/typefully/sync") return syncResult();
    if (path === "/typefully/link") return { unit: { id: JSON.parse(options.body).unitId, title: "Linked post" }, alreadyLinked: false };
    return { ignored: options.method === "PUT" };
  };
  const sync = createTypefullySync({ documentRef, api, onLinked: async () => { reloads += 1; } });
  return { sync, calls, reloads: () => reloads };
}

const position = (dialog) => dialog.all((node) => "position" in node.dataset)[0]?.textContent;
const actionButton = (dialog, key) => dialog.all((node) => node.dataset.action === key)[0];

test("the button syncs once on load, links confident pairs, and only reports a quiet count", async () => {
  const { sync, calls, reloads } = harness();
  assert.equal(sync.button.hidden, true, "hidden until the plan says the viewer is an owner");
  sync.setOwner(true);
  assert.equal(sync.button.hidden, false);
  assert.equal(sync.button.textContent, "Typefully…");
  await flush();
  assert.deepEqual(calls, [{ path: "/typefully/sync", method: "POST", body: {} }]);
  assert.equal(reloads(), 1, "auto-linked drafts reload the queue");
  assert.equal(sync.button.textContent, "Typefully · 3 to match");
  assert.equal(sync.dialog.open, false, "the sync on load never opens the dialog");
  sync.setOwner(true);
  await flush();
  assert.equal(calls.length, 1, "repainting does not sync again");
});

test("the review step asks one draft at a time: best guess first, L links, I ignores (undoable), P picks another", async () => {
  const { sync, calls } = harness();
  sync.setOwner(true);
  await flush();
  sync.button.dispatch("click");
  const { dialog } = sync;
  assert.equal(dialog.open, true);
  assert.match(dialog.textContent, new RegExp(SYNC_SENTENCE.slice(0, 40)));
  assert.match(dialog.textContent, /Linked 38 drafts automatically\. 3 need you\./);
  assert.equal(position(dialog), "1 of 3");
  // Draft 42 has the strongest guess; the differing words are marked on both sides.
  assert.match(dialog.byClass("promo-tfs-side--unit")[0].textContent, /Post: Product Shipping with AI, Cohort 1/);
  assert.match(dialog.byClass("promo-tfs-side--draft")[0].textContent, /Sat 12 Dec, 15:00/);
  assert.match(dialog.byClass("promo-tfs-side--unit")[0].textContent, /2 days apart/);
  assert.ok(dialog.all((node) => node.tagName === "DEL").some((node) => /for/.test(node.textContent)));
  assert.ok(dialog.all((node) => node.tagName === "INS").some((node) => /if you want/.test(node.textContent)));
  assert.match(dialog.textContent, /Mostly the same text/);

  press("l");
  await flush();
  assert.deepEqual(calls.at(-1), { path: "/typefully/link", method: "POST", body: { unitId: "u-7", draftId: "42", socialSetId: "188312" } });
  assert.equal(position(dialog), "1 of 2");
  assert.equal(sync.button.textContent, "Typefully · 2 to match");

  // Draft 43's guess is u-8. Ignore it instead, then undo.
  actionButton(dialog, "i").dispatch("click");
  await flush();
  assert.deepEqual(calls.at(-1), { path: "/typefully/ignored/188312/43", method: "PUT", body: undefined });
  assert.equal(position(dialog), "1 of 1");
  dialog.byClass("promo-tfs-undo")[0].dispatch("click");
  await flush();
  assert.deepEqual(calls.at(-1), { path: "/typefully/ignored/188312/43", method: "DELETE", body: undefined });
  assert.equal(position(dialog), "1 of 2");

  // Skip to draft 44: no guess, so link is disabled and P opens the type-ahead.
  press("j");
  assert.match(dialog.textContent, /No likely post here/);
  assert.equal(actionButton(dialog, "l").disabled, true);
  press("p");
  const input = dialog.byClass("promo-tfs-picker")[0].all((node) => node.tagName === "INPUT")[0];
  const options = () => dialog.byClass("promo-tfs-option").map((node) => node.dataset.unitId);
  assert.deepEqual(options(), ["u-9", "u-8"], "unlinked posts on the same account only, by date, without the one just linked");
  input.value = "office";
  input.dispatch("input");
  assert.deepEqual(options(), ["u-9"]);
  press("Enter");
  await flush();
  assert.deepEqual(calls.at(-1).body, { unitId: "u-9", draftId: "44", socialSetId: "188312" });
  assert.equal(position(dialog), "1 of 1");
  assert.equal(press("a"), true, "keys stop at the open dialog: the queue behind never sees them");
  dialog.close();
  assert.equal(press("a"), false, "a closed dialog lets keys through");
});

test("when nothing is left it says Typefully is in sync, and closing reloads after links", async () => {
  const { sync, reloads } = harness();
  sync.setOwner(true);
  await flush();
  sync.button.dispatch("click");
  for (let i = 0; i < 3; i += 1) {
    press("i");
    await flush();
  }
  assert.match(sync.dialog.textContent, /Typefully is in sync/);
  assert.match(sync.dialog.textContent, /Linked 38 drafts automatically · 3 ignored · 45 drafts already linked · 1 ignored before/);
  assert.equal(sync.button.textContent, "Typefully in sync");
  const before = reloads();
  sync.dialog.close();
  assert.equal(reloads(), before, "ignoring alone changes no post");
});

test("a failed sync says so on the button and offers a retry", async () => {
  const sync = createTypefullySync({ documentRef, api: async () => { throw new Error("Typefully is down"); }, onLinked: async () => {} });
  sync.setOwner(true);
  await flush();
  assert.equal(sync.button.textContent, "Typefully · try again");
  sync.button.dispatch("click");
  await flush();
  assert.equal(sync.dialog.open, true, "the retry opens the dialog with the error");
  assert.match(sync.dialog.textContent, /Typefully is down/);
});

test("comparableTexts compares like with like and berlinSchedule reads Berlin time", () => {
  const both = { posts: { x: ["Short X"], linkedin: ["Long LinkedIn"] } };
  assert.deepEqual(comparableTexts(both, { body: "LinkedIn\nLong LinkedIn copy\n\nX\nShort X copy" }), {
    platform: "linkedin", draftText: "Long LinkedIn", unitText: "Long LinkedIn copy",
  });
  assert.equal(comparableTexts({ posts: { x: ["a", "b"] } }, { body: "X thread 1\na\n\nX thread 2\nb" }).unitText, "a\n\nb");
  assert.deepEqual(berlinSchedule("2026-07-01T10:30:00Z"), { date: "2026-07-01", time: "12:30" });
  assert.equal(berlinSchedule(null), null);
});

test("drafts with no likely post are one question: ignore all (undoable) or go through them; a leftover copy says so", async () => {
  const calls = [];
  const result = syncResult();
  result.drafts.push(
    draft("45", { posts: { x: ["An old idea"] } }),
    draft("46", { posts: { linkedin: ["Cohort 1 opens next week. Reply for the syllabus."] }, duplicateOf: "u-1" }),
  );
  result.counts.toReview = 5;
  const api = async (path, options = {}) => {
    calls.push({ path, method: options.method });
    return path === "/typefully/sync" ? result : {};
  };
  const sync = createTypefullySync({ documentRef, api, onLinked: async () => {} });
  sync.setOwner(true);
  await flush();
  // One question for the three drafts without a guess, then the two with one.
  assert.equal(sync.button.textContent, "Typefully · 3 to match");
  sync.button.dispatch("click");
  const { dialog } = sync;
  assert.equal(position(dialog), "1 of 3");
  assert.match(dialog.textContent, /3 drafts have no matching post here/);
  assert.match(dialog.textContent, /leftover copy/);
  press("i");
  await flush();
  assert.deepEqual(calls.filter((c) => c.method === "PUT").map((c) => c.path).sort(), [
    "/typefully/ignored/188312/44", "/typefully/ignored/188312/45", "/typefully/ignored/188312/46",
  ]);
  assert.equal(sync.button.textContent, "Typefully · 2 to match");
  const undo = dialog.byClass("promo-tfs-undo")[0];
  assert.equal(undo.textContent, "Undo ignore (3)");
  undo.dispatch("click");
  await flush();
  assert.equal(calls.filter((c) => c.method === "DELETE").length, 3);
  assert.equal(position(dialog), "1 of 3");

  // One by one: the leftover copy names the post that already has a draft.
  press("o");
  assert.equal(position(dialog), "1 of 5");
  press("j");
  press("j");
  assert.match(dialog.textContent, /A leftover copy/);
  assert.match(dialog.textContent, /same text as “Clear”/);
  assert.equal(actionButton(dialog, "i").className.includes("dk-button--primary"), true);
  dialog.close();
});

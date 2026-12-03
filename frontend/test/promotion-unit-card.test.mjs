import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument, findByText } from "./support/fake-dom.mjs";
import { createUnitCardRenderer, nudgeMessage } from "../src/surfaces/promotion-unit-card.js";

const plan = {
  channels: [{ id: "alexey-social", label: "Alexey LinkedIn" }],
  occasions: [{ key: "standalone:1", title: "Hireable With AI", date: "2026-12-02" }],
};
const occasion = plan.occasions[0];
// The incident's shape: a Typefully channel with a planned time, where Approve
// reads as a scheduling action.
const typefullyPlan = { ...plan, channels: [{ id: "alexey-social", label: "Alexey's X + LinkedIn (Typefully set)", typefully: true }] };

function baseUnit(extra = {}) {
  return {
    id: "u-1",
    occasionKey: "standalone:1",
    channel: "alexey-social",
    title: "Post: Hireable",
    body: "Tomorrow we open the doors to the sessions",
    plannedDate: "2026-12-02",
    plannedTime: "09:00",
    status: "draft",
    version: 3,
    ...extra,
  };
}

function setup({ owner = true, plan: withPlan = plan } = {}) {
  const doc = new FakeDocument();
  const calls = [];
  const state = { editingUnitId: null, requestingUnitId: null, rejectingUnitId: null };
  let repaints = 0;
  const record = (name) => async (...args) => {
    calls.push([name, ...args]);
  };
  const actions = {
    approve: record("approve"),
    requestChanges: record("requestChanges"),
    reject: record("reject"),
    saveEdit: record("saveEdit"),
    saveAndApprove: record("saveAndApprove"),
    clearBlocker: record("clearBlocker"),
    submitComment: record("submitComment"),
    openCopyDialog: record("openCopyDialog"),
    navigateToCampaign: record("navigateToCampaign"),
    notify: (message) => calls.push(["notify", message]),
    repaint: () => {
      repaints += 1;
    },
  };
  const render = createUnitCardRenderer({ documentRef: doc, plan: withPlan, viewer: { owner }, actions, state });
  return { doc, calls, state, render, repaints: () => repaints };
}

const railButtons = (card) => card.querySelector(".promo-unit__actions").querySelectorAll("button").map((b) => b.textContent);
const menuItems = (card) => card.querySelector(".promo-unit__more-menu").querySelectorAll("button").map((b) => b.textContent);

async function withClipboard(fn) {
  const copied = [];
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { clipboard: { writeText: async (text) => copied.push(text) } },
  });
  try {
    await fn();
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
    else delete globalThis.navigator;
  }
  return copied;
}

test("a draft's rail offers Approve, Request changes, Edit; rare actions sit in the ⋯ menu", () => {
  const { render } = setup();
  const card = render(baseUnit(), occasion, { showOccasion: true });
  assert.deepEqual(railButtons(card), ["Approve", "Request changes", "Edit", "Copy link"]);
  assert.match(card.querySelector(".promo-unit__approve").className, /dk-button--primary/);
  assert.deepEqual(menuItems(card), ["Reject", "Copy to…", "Copy unit ID"]);
  // No Comment button: the note input is always there instead.
  assert.equal(findByText(card, "Comment", "button"), undefined);
  const note = card.querySelector(".promo-unit__add-note-input");
  assert.equal(note.placeholder, "Add a note…");
});

test("non-owners only get Edit in the rail and no Reject in the menu", () => {
  const { render } = setup({ owner: false });
  const card = render(baseUnit(), occasion);
  assert.deepEqual(railButtons(card), ["Edit", "Copy link"]);
  assert.deepEqual(menuItems(card), ["Copy to…", "Copy unit ID"]);
});

test("the note input submits a comment without opening a form", async () => {
  const { render, calls } = setup();
  const card = render(baseUnit(), occasion);
  const form = card.querySelector(".promo-unit__add-note");
  const input = form.querySelector("input");
  await form.dispatch("submit");
  assert.deepEqual(calls, []);
  input.value = "  Nice hook  ";
  await form.dispatch("submit");
  assert.equal(calls.length, 1);
  const [name, unit, body] = calls[0];
  assert.deepEqual([name, unit.id, body], ["submitComment", "u-1", "Nice hook"]);
});

test("Request changes opens an inline form that sends the request to Mira", async () => {
  const { render, calls, state } = setup();
  const unit = baseUnit();
  await findByText(render(unit, occasion), "Request changes", "button").dispatch("click");
  assert.equal(state.requestingUnitId, "u-1");

  const card = render(unit, occasion);
  // Approve steps back while a form is open.
  assert.match(card.querySelector(".promo-unit__approve").className, /dk-button--secondary/);
  const form = card.querySelector(".promo-unit__inline-form--request");
  assert.match(form.textContent, /What should change\?/);
  assert.ok(findByText(form, "Send to Mira", "button"));
  form.querySelector("textarea").value = "Shorter hook";
  await form.dispatch("submit");
  assert.deepEqual(calls.at(-1), ["requestChanges", unit, "Shorter hook"]);

  await findByText(form, "Cancel", "button").dispatch("click");
  assert.equal(state.requestingUnitId, null);
});

test("changes requested: waiting badge, quoted request, hint and Copy nudge", async () => {
  const { render, calls } = setup();
  const unit = baseUnit({
    status: "changes-requested",
    changeRequest: { by: "alexey", at: "2026-12-02T09:00:00Z", body: "Shorter\nhook please", previous: { title: "Post: Hireable", body: "Old" } },
  });
  const card = render(unit, occasion);
  assert.match(card.querySelector(".promo-unit__badges").textContent, /Changes requested · waiting on Mira/);
  const request = card.querySelector(".promo-unit__request");
  assert.equal(request.querySelector("blockquote").textContent, "Shorter\nhook please");
  assert.match(request.textContent, /Mira picks this up on her next run\./);
  // Approve still works from here; Request changes does not (already requested).
  assert.deepEqual(railButtons(card), ["Approve", "Edit", "Copy link"]);
  assert.equal(card.querySelector(".promo-unit__diff-toggle"), null);
  assert.deepEqual(menuItems(card), ["Reject", "Copy to…", "Copy nudge", "Copy unit ID"]);

  const copied = await withClipboard(() => findByText(card, "Copy nudge", "button").dispatch("click"));
  assert.equal(copied.length, 1);
  assert.equal(copied[0], nudgeMessage(unit));
  assert.match(copied[0], /u-1/);
  assert.match(copied[0], /Shorter hook please/);
  assert.doesNotMatch(copied[0], /\n/);
  assert.deepEqual(calls.at(-1), ["notify", "Nudge for Mira copied"]);
});

test("revised: badge, quoted request and a Show changes word diff", async () => {
  const { render } = setup();
  const unit = baseUnit({
    body: "Tomorrow we open the doors to the sessions",
    changeRequest: {
      by: "alexey",
      at: "2026-12-01T09:00:00Z",
      body: "Shorter hook",
      previous: { title: "Post: Hireable", body: "Join us. Tomorrow we open the doors to the sessions" },
      revisedAt: "2026-12-02T08:00:00Z",
      revisedBy: "mira",
    },
  });
  const card = render(unit, occasion, { showOccasion: true });
  assert.match(card.className, /promo-unit--revised/);
  const badges = card.querySelector(".promo-unit__badges").querySelectorAll(".dk-badge").map((b) => b.textContent);
  assert.equal(badges[0], "Revised");
  assert.match(card.querySelector(".promo-unit__request").textContent, /Shorter hook/);
  assert.match(card.querySelector(".promo-unit__request").textContent, /Revised by mira/);
  assert.deepEqual(railButtons(card), ["Approve", "Request changes", "Edit", "Copy link"]);

  const toggle = card.querySelector(".promo-unit__diff-toggle");
  assert.equal(toggle.textContent, "Show changes");
  assert.equal(card.querySelector(".promo-unit__diff"), null);
  await toggle.dispatch("click");
  const diff = card.querySelector(".promo-unit__diff");
  assert.equal(diff.hidden, false);
  assert.equal(toggle.textContent, "Hide changes");
  assert.deepEqual(diff.querySelectorAll(".promo-diff--del").map((n) => n.textContent), ["Join us. "]);
  assert.equal(diff.querySelectorAll(".promo-diff--add").length, 0);
  assert.equal(diff.querySelector(".promo-diff--del").tagName, "DEL");
  await toggle.dispatch("click");
  assert.equal(diff.hidden, true);
});

test("a rewrite shows before and after side by side", async () => {
  const { render } = setup();
  const unit = baseUnit({
    body: "Completely different words here now",
    changeRequest: { by: "alexey", at: "x", body: "Rewrite", previous: { body: "Old copy that was bad" }, revisedAt: "2026-12-02T08:00:00Z" },
  });
  const card = render(unit, occasion);
  await card.querySelector(".promo-unit__diff-toggle").dispatch("click");
  const diff = card.querySelector(".promo-unit__diff");
  assert.match(diff.className, /promo-unit__diff--split/);
  assert.equal(diff.querySelector(".promo-diff--del").textContent, "Old copy that was bad");
  assert.equal(diff.querySelector(".promo-diff--add").textContent, "Completely different words here now");
});

test("the edit form offers Save and approve to the owner", async () => {
  const { render, calls, state } = setup();
  const unit = baseUnit();
  state.editingUnitId = "u-1";
  const card = render(unit, occasion);
  const form = card.querySelector(".promo-unit__inline-form--edit");
  assert.deepEqual(form.querySelectorAll("button").map((b) => b.textContent), ["Save and approve", "Save", "Cancel"]);
  form.querySelector("textarea").value = "New copy";
  await findByText(form, "Save and approve", "button").dispatch("click");
  assert.deepEqual(calls.at(-1), ["saveAndApprove", unit, "Post: Hireable", "New copy"]);
  await form.dispatch("submit");
  assert.deepEqual(calls.at(-1), ["saveEdit", unit, "Post: Hireable", "New copy"]);

  // Not on a published unit, and not for non-owners.
  const published = render(baseUnit({ status: "published" }), occasion);
  assert.equal(findByText(published, "Save and approve", "button"), undefined);
  const viewer = setup({ owner: false });
  viewer.state.editingUnitId = "u-1";
  assert.equal(findByText(viewer.render(unit, occasion), "Save and approve", "button"), undefined);
});

test("Reject in the ⋯ menu opens the reject form", async () => {
  const { render, calls, state } = setup();
  const unit = baseUnit({ status: "approved" });
  const card = render(unit, occasion);
  await card.querySelector(".promo-unit__more-trigger").dispatch("click");
  await findByText(card, "Reject", "button").dispatch("click");
  assert.equal(state.rejectingUnitId, "u-1");
  const open = render(unit, occasion);
  const form = findByText(open, "Confirm reject", "button").closest("form");
  form.querySelector("input").value = "Off brand";
  await form.dispatch("submit");
  assert.deepEqual(calls.at(-1), ["reject", unit, "Off brand"]);
});

test("a blocked draft is labelled blocked (never awaiting Alexey), keeps Approve, and explains the blocker with a way to clear it", async () => {
  const { render, calls } = setup({ plan: typefullyPlan });
  const unit = baseUnit({ blockedBy: "Superseded by the combined AISHL post: one post covers both" });
  const card = render(unit, occasion, { showOccasion: true });
  assert.match(card.querySelector(".promo-unit__badges").textContent, /Draft · blocked/);
  assert.doesNotMatch(card.querySelector(".promo-unit__badges").textContent, /awaiting Alexey/);
  // A stale blocker must not hide Approve or Request changes.
  assert.deepEqual(railButtons(card), ["Approve and schedule in Typefully", "Request changes", "Edit", "Copy link"]);

  // The reason is a callout, not a badge: what is blocking, what it means, and the way out.
  const blocker = card.querySelector(".promo-unit__blocker");
  assert.match(blocker.className, /dk-callout--warning/);
  assert.equal(card.querySelector(".promo-unit__rail").children[1], blocker);
  assert.match(blocker.textContent, /Blocked/);
  assert.equal(blocker.querySelector(".promo-unit__blocker-reason").textContent, "Superseded by the combined AISHL post: one post covers both");
  assert.equal(blocker.querySelector(".promo-unit__blocker-hint").textContent, "Not in Review until the blocker is cleared. Approving clears it too.");
  const clear = findByText(blocker, "Clear blocker", "button");
  assert.ok(clear);
  await clear.dispatch("click");
  assert.deepEqual(calls, [["clearBlocker", unit]]);

  // Without a blocker there is no callout.
  assert.equal(render(baseUnit(), occasion).querySelector(".promo-unit__blocker"), null);
});

test("a non-owner sees the blocker and its way out, without the owner's Approve sentence", () => {
  const { render } = setup({ owner: false });
  const card = render(baseUnit({ blockedBy: "waiting on Orin" }), occasion);
  assert.deepEqual(railButtons(card), ["Edit", "Copy link"]);
  assert.equal(card.querySelector(".promo-unit__blocker-hint").textContent, "Not in Review until the blocker is cleared.");
  assert.ok(findByText(card, "Clear blocker", "button"));
});

test("the blocker hint says what each status is held out of, and nothing where that is none of it", () => {
  const held = "Superseded by the combined AISHL post";
  const hintFor = (owner, unit) => setup({ owner }).render(unit, occasion).querySelector(".promo-unit__blocker-hint")?.textContent;
  // Approved: the unit has its approval and only waits on the queue.
  assert.equal(hintFor(true, baseUnit({ status: "approved", blockedBy: held })), "Out of the queue until the blocker is cleared.");
  // Rejected: nothing to be held out of, but an owner can still approve through the blocker.
  assert.equal(hintFor(true, baseUnit({ status: "rejected", blockedBy: held })), "Approving clears it too.");
  // The same rejected unit offers a non-owner no sentence: the reason and the way out say it.
  const seen = setup({ owner: false });
  const rejected = seen.render(baseUnit({ status: "rejected", blockedBy: held }), occasion);
  assert.equal(rejected.querySelector(".promo-unit__blocker-hint"), null);
  assert.equal(rejected.querySelector(".promo-unit__blocker-reason").textContent, held);
  assert.ok(findByText(rejected, "Clear blocker", "button"));
});

test("the blocker callout drops the Approve sentence where there is nothing to approve", () => {
  const { render } = setup();
  const approved = render(baseUnit({ status: "approved", blockedBy: "Superseded by the combined AISHL post" }), occasion);
  assert.match(approved.querySelector(".promo-unit__badges").textContent, /^Approved$/);
  assert.doesNotMatch(approved.querySelector(".promo-unit__blocker").textContent, /Approving/);
  assert.ok(findByText(approved, "Clear blocker", "button"));
  assert.deepEqual(railButtons(approved), ["Request changes", "Edit", "Copy link"]);
});

test("a blocked draft's edit form offers Save and approve", () => {
  const { render, calls, state } = setup();
  const unit = baseUnit({ blockedBy: "no copy yet" });
  state.editingUnitId = "u-1";
  const card = render(unit, occasion);
  const save = findByText(card, "Save and approve", "button");
  assert.ok(save);
  save.dispatch("click");
  assert.deepEqual(calls.at(-1), ["saveAndApprove", unit, "Post: Hireable", "Tomorrow we open the doors to the sessions"]);
  assert.ok(findByText(card, "Save", "button"));
});

test("internal notes show as a clamped Note with more/less, never a Details disclosure", () => {
  const { render } = setup();
  const card = render(baseUnit({ notes: "Inventory HWA-01: Posts file not found\nSource file: not under /workspace/content\nTemplate: P" }), occasion);
  assert.equal(card.querySelector(".promo-unit__details"), null);
  const note = card.querySelector(".promo-unit__note");
  assert.equal(note.querySelector(".promo-unit__note-label").textContent, "Note");
  const body = note.querySelector(".promo-unit__note-body");
  assert.match(body.textContent, /Inventory HWA-01/);
  assert.match(body.className, /promo-unit__note-body--clamped/);
  const toggle = note.querySelector(".promo-unit__note-toggle");
  assert.equal(toggle.getAttribute("aria-expanded"), "false");
  toggle.dispatch("click");
  assert.equal(toggle.textContent, "less");
  assert.doesNotMatch(body.className, /--clamped/);

  const short = render(baseUnit({ notes: "Template: P" }), occasion);
  assert.equal(short.querySelector(".promo-unit__note-toggle"), null);
});

test("a revised unit that is still blocked keeps its Approve path", () => {
  const { render } = setup({ plan: typefullyPlan });
  const card = render(
    baseUnit({
      blockedBy: "waiting on Orin",
      changeRequest: { by: "alexey", at: "2026-12-01T09:00:00Z", body: "Shorter hook", previous: { title: "t", body: "Old" }, revisedAt: "2026-12-02T08:00:00Z" },
    }),
    occasion,
  );
  assert.match(card.querySelector(".promo-unit__badges").textContent, /Revised/);
  assert.deepEqual(railButtons(card), ["Approve and schedule in Typefully", "Request changes", "Edit", "Copy link"]);
  assert.match(card.querySelector(".promo-unit__blocker-reason").textContent, /waiting on Orin/);
});

test("slop score: unscored draft shows empty state (never 0), scored shows score/time/flagged, stale shows warning badge, no Recalculate button", () => {
  const { render } = setup();

  const unscored = render(baseUnit(), occasion);
  const empty = unscored.querySelector(".promo-unit__slop--empty");
  assert.ok(empty);
  assert.match(empty.textContent, /not scored yet/i);
  assert.doesNotMatch(empty.textContent, /\b0(\.0+)?\b/);
  assert.equal(unscored.querySelectorAll("button").find((b) => /recalculate/i.test(b.textContent)), undefined);

  const publishedUnscored = render(baseUnit({ status: "published" }), occasion);
  assert.equal(publishedUnscored.querySelector(".promo-unit__slop"), null);

  const scored = render(baseUnit({
    slopScore: {
      score: 0.41,
      band: "ai-edited",
      threshold: 0.18,
      pass: false,
      flaggedPhrases: ["em-dash ×2", "vocab ×1"],
      scoredAt: "2026-12-02T19:30:00Z",
      textHash: "abc",
      stale: false,
    },
  }), occasion);
  const slop = scored.querySelector(".promo-unit__slop");
  assert.ok(slop);
  assert.match(slop.querySelector(".promo-unit__slop-head").textContent, /Slop 0\.41/);
  assert.doesNotMatch(slop.textContent, /stale/i);
  assert.match(slop.querySelector(".promo-unit__slop-meta").textContent, /Scored .*2 Dec.*ai-edited/);
  assert.match(slop.querySelector(".promo-unit__slop-flagged").textContent, /Flagged: em-dash ×2, vocab ×1/);
  assert.equal(scored.querySelectorAll("button").find((b) => /recalculate/i.test(b.textContent)), undefined);

  const stale = render(baseUnit({
    slopScore: {
      score: 0.12,
      band: "human",
      threshold: 0.18,
      pass: true,
      scoredAt: "2026-12-02T19:30:00Z",
      textHash: "abc",
      stale: true,
    },
  }), occasion);
  assert.match(stale.querySelector(".promo-unit__slop").className, /promo-unit__slop--stale/);
  assert.match(stale.querySelector(".promo-unit__slop-head").textContent, /Stale, edited since scoring/);
  assert.equal(stale.querySelector(".promo-unit__slop-flagged"), null);
});

test("edit form exposes planned date and time and forwards changes to saveEdit and saveAndApprove", () => {
  const { render, calls, state } = setup();
  const unit = baseUnit({ plannedDate: "2026-12-10", plannedTime: "09:00", status: "draft" });
  state.editingUnitId = unit.id;
  const card = render(unit, occasion);
  const form = card.querySelector(".promo-unit__inline-form--edit");
  const dateInput = form.querySelectorAll("input").find((i) => i.type === "date");
  const timeInput = form.querySelectorAll("input").find((i) => i.type === "time");
  assert.equal(dateInput.value, "2026-12-10");
  assert.equal(timeInput.value, "09:00");

  dateInput.value = "2026-12-12";
  timeInput.value = "14:30";
  timeInput.dispatch("input");
  const saveApprove = form.querySelector(".promo-unit__save-approve");
  assert.ok(saveApprove);

  saveApprove.dispatch("click");
  assert.deepEqual(calls.at(-1), ["saveAndApprove", unit, "Post: Hireable", "Tomorrow we open the doors to the sessions", { plannedDate: "2026-12-12", plannedTime: "14:30" }]);

  form.dispatch("submit");
  assert.deepEqual(calls.at(-1), ["saveEdit", unit, "Post: Hireable", "Tomorrow we open the doors to the sessions", { plannedDate: "2026-12-12", plannedTime: "14:30" }]);
});

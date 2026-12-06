import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument } from "./support/fake-dom.mjs";
import { createUnitDetail, isRevised, needsReview, shortDate, unitVersions, versionLabel } from "../src/surfaces/promotion-unit-card.js";

const unit = (extra = {}) => ({
  id: "u-1",
  occasionKey: "card:1",
  channel: "alexey-linkedin",
  title: "Post",
  body: "Hello there",
  plannedDate: "2026-12-08",
  status: "draft",
  version: 4,
  versions: [],
  createdAt: "2026-12-01T10:00:00Z",
  createdBy: "u",
  ...extra,
});

const ui = () => ({ platform: {}, version: {}, diff: {}, collapsed: true, editing: null, draft: null, requesting: null, requestText: "" });

function detail(u, { owner = true } = {}) {
  const calls = [];
  const actions = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  const doc = new FakeDocument();
  const out = createUnitDetail(doc, { unit: u, viewer: { owner }, ui: ui(), actions });
  return { ...out, calls };
}

test("an empty history is one v1 holding the current body", () => {
  assert.deepEqual(unitVersions(unit()), [{ n: 1, kind: "draft", at: "2026-12-01T10:00:00Z", by: "u", body: "Hello there" }]);
  const versions = [{ n: 1, kind: "draft", body: "a" }, { n: 2, kind: "restore", from: 1, body: "a" }];
  assert.equal(unitVersions(unit({ versions })), versions);
  assert.equal(versionLabel(versions[1]), "Restored v1");
  assert.equal(versionLabel({ kind: "rewrite" }), "Mira rewrite after your note");
  assert.equal(versionLabel({ kind: "draft" }), "Mira draft");
  assert.equal(versionLabel({ kind: "edit" }), "Edit");
});

test("review state: ready drafts need review, a revision is marked", () => {
  assert.equal(needsReview(unit()), true);
  assert.equal(needsReview(unit({ blockedBy: "Orin" })), false);
  assert.equal(needsReview(unit({ body: " " })), false);
  assert.equal(isRevised(unit({ changeRequest: { revisedAt: "2026-12-03T07:00:00Z" } })), true);
  assert.equal(shortDate("2026-12-08"), "Tue 8 Dec");
});

test("platform tabs go to the header, not above the card; a single-platform post has none", () => {
  const { body, tabs } = detail(unit());
  assert.equal(body.querySelector(".promo-desk__tools"), null);
  assert.equal(tabs.querySelector(".promo-desk__tab"), null);
});

test("a blocked draft says why, keeps Approve for the owner and offers Clear blocker", async () => {
  const { body, foot, calls } = detail(unit({ blockedBy: "Waiting on the event link" }));
  assert.match(body.querySelector(".promo-desk__state").textContent, /Blocked: Waiting on the event link/);
  assert.ok(foot.querySelector('[data-act="approve"]'));
  await body.querySelector('[data-act="clear-blocker"]').click();
  assert.ok(calls.some((call) => call[0] === "clearBlocker"));
});

test("an approved post offers Request changes, Edit and Move back to review, not Approve or Reject", () => {
  const { foot } = detail(unit({ status: "approved" }));
  assert.deepEqual(foot.querySelectorAll("button").map((b) => b.dataset.act), ["back", "request", "edit", "reopen", "skip", "more"]);
});

test("Move back to review: owner only, on approved, rejected and changes-requested posts", async () => {
  for (const status of ["approved", "rejected", "changes-requested"]) {
    const { foot, calls } = detail(unit({ status }));
    const reopen = foot.querySelector('[data-act="reopen"]');
    assert.equal(reopen?.textContent, "Move back to review", status);
    await reopen.click();
    assert.deepEqual(calls.filter((call) => call[0] === "reopen").map((call) => call[1].id), ["u-1"]);
    assert.equal(detail(unit({ status }), { owner: false }).foot.querySelector('[data-act="reopen"]'), null, `${status}: not for non-owners`);
  }
  assert.match(detail(unit({ status: "changes-requested" })).foot.querySelector('[data-act="reopen"]').title, /change request is withdrawn/);
  for (const status of ["draft", "scheduled", "published"]) {
    assert.equal(detail(unit({ status })).foot.querySelector('[data-act="reopen"]'), null, status);
  }
});

test("a published post links to the post and cannot be edited", () => {
  const { foot } = detail(unit({ status: "published", externalUrl: "https://example.com/p/1" }));
  assert.deepEqual(foot.querySelectorAll("button").map((b) => b.dataset.act), ["back", "skip", "more"]);
  assert.equal(foot.querySelector("a").href, "https://example.com/p/1");
});

test("a post with no text yet says so and can only be rejected", () => {
  const { body, foot } = detail(unit({ body: "" }));
  assert.match(body.textContent, /No text yet/);
  assert.deepEqual(foot.querySelectorAll("button").map((b) => b.dataset.act), ["back", "reject", "skip", "more"]);
});

test("shows human, automatic, and unmarked approval badges with by and ref metadata", () => {
  const human = detail(unit({
    status: "approved",
    approvalMark: "human",
    approvedBy: "alexey",
    approvalRef: "t168u",
  }));
  const humanBadge = human.body.querySelector("[data-approval-mark]");
  assert.equal(humanBadge.dataset.approvalMark, "human");
  assert.match(humanBadge.textContent, /Human-approved/);
  assert.match(human.body.textContent, /by alexey · ref t168u/);

  const auto = detail(unit({
    status: "approved",
    approval: { mode: "auto", by: "orin", at: "2026-12-06T12:00:00Z" },
  }));
  assert.equal(auto.body.querySelector("[data-approval-mark]").dataset.approvalMark, "automatic");
  assert.match(auto.body.textContent, /Approved automatically/);

  const unmarked = detail(unit({ status: "approved" }));
  assert.equal(unmarked.body.querySelector("[data-approval-mark]").dataset.approvalMark, "none");
  assert.match(unmarked.body.textContent, /Approval: none/);
  assert.ok(unmarked.body.querySelector(".promo-desk__statetext .dk-dot"));
});

import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument } from "./support/fake-dom.mjs";
import { createUnitDetail, isRevised, needsReview, shortDate, unitVersions, versionLabel } from "../src/surfaces/promotion-unit-card.js";
import { scheduleModeInfo, syncAttention } from "../src/surfaces/promotion-queue.js";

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

function detail(u, { owner = true, campaignOptions = [], slop } = {}) {
  const calls = [];
  const actions = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  const doc = new FakeDocument();
  const out = createUnitDetail(doc, { unit: u, viewer: { owner }, ui: { ...ui(), ...(slop ? { slop } : {}) }, actions, campaignOptions });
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

test("renders copy-bank corrections section and supports add/edit/delete callbacks", () => {
  const saved = [];
  const deleted = [];
  let repainted = 0;
  const ui = { platform: {}, version: {}, diff: {}, collapsed: true, editing: null, requesting: null, correctionForm: null };
  const actions = {
    saveCorrection: (u, payload) => saved.push({ unitId: u.id, payload }),
    deleteCorrection: (u, id) => deleted.push({ unitId: u.id, id }),
    repaint: () => { repainted += 1; },
  };
  const post = unit({
    id: "u-corr",
    status: "approved",
    body: "Final approved copy without clock times.",
    versions: [
      { n: 1, kind: "draft", at: "2026-12-06T10:00:00Z", by: "mira", body: "Earlier draft with 17:00 CET." },
      { n: 2, kind: "rewrite", at: "2026-12-06T11:00:00Z", by: "mira", body: "Final approved copy without clock times." },
    ],
    corrections: [
      {
        id: "c-1",
        rejectedCopy: "Earlier draft with 17:00 CET.",
        comment: "Do not include clock times.",
        approvedCopy: "Final approved copy without clock times.",
        createdAt: "2026-12-06T12:00:00Z",
        createdBy: "alexey",
        updatedAt: "2026-12-06T12:00:00Z",
        updatedBy: "alexey",
      },
    ],
  });

  const first = createUnitDetail(new FakeDocument(), { unit: post, viewer: { owner: true }, ui, actions });
  const section = first.body.querySelector(".promo-corrections");
  assert.ok(section);
  assert.equal(section.dataset.correctionsCount, "1");
  assert.match(section.textContent, /Do not include clock times\./);
  assert.match(section.textContent, /Earlier draft with 17:00 CET\./);

  section.querySelector('[data-act="delete-correction"]').click();
  assert.deepEqual(deleted, [{ unitId: "u-corr", id: "c-1" }]);

  section.querySelector('[data-act="add-correction"]').click();
  assert.equal(repainted, 1);
  assert.equal(ui.correctionForm.unitId, "u-corr");
  assert.equal(ui.correctionForm.rejectedCopy, "Earlier draft with 17:00 CET.");
  assert.equal(ui.correctionForm.approvedCopy, "Final approved copy without clock times.");

  ui.correctionForm.comment = "Too wordy in the intro.";
  const second = createUnitDetail(new FakeDocument(), { unit: post, viewer: { owner: true }, ui, actions });
  const form = second.body.querySelector("[data-correction-form]");
  assert.ok(form);
  form.dispatch("submit");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].payload.comment, "Too wordy in the intro.");
  assert.equal(saved[0].payload.rejectedCopy, "Earlier draft with 17:00 CET.");
});

test("scheduleModeInfo and syncAttention classify all four schedule modes and sync states", () => {
  assert.deepEqual(
    scheduleModeInfo({ channel: "alexey-social", scheduleMode: "typefully", typefully: { url: "https://typefully.com/d/1" } }),
    { mode: "typefully", label: "Typefully", shortLabel: "Typefully", detail: "", url: "https://typefully.com/d/1" },
  );
  assert.deepEqual(
    scheduleModeInfo({
      channel: "maven-broadcast",
      scheduleMode: "external",
      externalSchedule: { provider: "maven", url: "https://maven.com/broadcasts/9", note: "Scheduled in Maven" },
    }),
    { mode: "external", label: "External · Maven", shortLabel: "Maven", detail: "Scheduled in Maven", url: "https://maven.com/broadcasts/9" },
  );
  assert.equal(scheduleModeInfo({ channel: "email", scheduleMode: "dataops-auto", status: "scheduled" }).label, "DataOps auto");
  assert.equal(scheduleModeInfo({ channel: "email", scheduleMode: "dataops-auto", status: "scheduled" }).shortLabel, "Auto");
  assert.equal(scheduleModeInfo({ channel: "dtc-slack", scheduleMode: "manual", taskId: "task-42" }).label, "Manual");
  // Legacy fallback without scheduleMode:
  assert.equal(scheduleModeInfo({ channel: "alexey-linkedin" }).mode, "typefully");
  assert.equal(scheduleModeInfo({ channel: "alexey-linkedin", typefully: { draftId: "99", managed: false } }).mode, "external");
  assert.equal(scheduleModeInfo({ channel: "dtc-slack" }).mode, "manual");

  assert.deepEqual(syncAttention({ typefully: { syncState: "conflict" } }), { kind: "conflict", tone: "warning", label: "Sync conflict" });
  assert.deepEqual(syncAttention({ typefully: { syncState: "missing" } }), { kind: "missing", tone: "warning", label: "Draft missing" });
  assert.deepEqual(syncAttention({ needsOccasion: true }), { kind: "unassigned", tone: "info", label: "Needs campaign" });
  assert.equal(syncAttention({ status: "scheduled" }), null);
});

test("detail pane renders schedule authority evidence, attach-to-occasion, and conflict/missing callouts", () => {
  const maven = detail(unit({
    channel: "maven-broadcast",
    scheduleMode: "external",
    status: "scheduled",
    externalSchedule: {
      provider: "maven",
      externalId: "mvn-901",
      url: "https://maven.com/broadcasts/901",
      scheduledAt: "2026-12-12T14:00:00Z",
    },
  }));
  const auth = maven.body.querySelector(".promo-desk__authority");
  assert.ok(auth);
  assert.match(auth.textContent, /External · Maven/);
  assert.match(auth.textContent, /Open in Maven/);
  assert.doesNotMatch(auth.textContent, /mvn-901/, "raw provider ID stays in tooltip, not inline");
  assert.match(auth.querySelector("a").title, /mvn-901/);
  assert.match(auth.textContent, /Scheduled 12 Dec/);

  const autoMail = detail(unit({ channel: "email", scheduleMode: "dataops-auto", status: "scheduled" }));
  assert.match(autoMail.body.querySelector(".promo-desk__authority").textContent, /DataOps auto · Queued in email outbox/);

  const manualTask = detail(unit({ channel: "dtc-slack", scheduleMode: "manual", taskId: "t-77" }));
  const taskLink = manualTask.body.querySelector(".promo-desk__authority a");
  assert.equal(taskLink.textContent, "Owning task");
  assert.equal(taskLink.href, "/tasks?taskId=t-77");

  const imported = detail(unit({
    scheduleMode: "typefully",
    needsOccasion: true,
    typefully: { draftId: "tf-44", url: "https://typefully.com/d/tf-44" },
  }), {
    campaignOptions: [
      { key: "card:webinar-1", name: "AI Agents Webinar", date: "2026-12-15" },
      { key: "standalone:launch", name: "Cohort Launch", date: "2026-12-20" },
    ],
  });
  const attachBox = imported.body.querySelector("[data-promo-attach-occasion]");
  assert.ok(attachBox);
  assert.match(attachBox.textContent, /Imported from Typefully\. Attach to a campaign:/);
  const select = attachBox.querySelector('[data-act="attach-occasion-select"]');
  const attachBtn = attachBox.querySelector('[data-act="attach-occasion"]');
  assert.equal(attachBtn.disabled, true);
  select.value = "card:webinar-1";
  select.dispatch("change");
  assert.equal(attachBtn.disabled, false);
  attachBtn.click();
  assert.deepEqual(imported.calls.filter((c) => c[0] === "attachOccasion").map((c) => [c[1].id, c[2]]), [["u-1", "card:webinar-1"]]);

  const conflict = detail(unit({
    scheduleMode: "typefully",
    typefully: { syncState: "conflict", conflictDetail: "Schedule time differs from Typefully (15:00 vs 17:00)." },
  }));
  const conflictBox = conflict.body.querySelector("[data-promo-typefully-conflict]");
  assert.ok(conflictBox);
  assert.match(conflictBox.textContent, /15:00 vs 17:00/);
  conflictBox.querySelector('[data-act="resolve-keep-dataops"]').click();
  conflictBox.querySelector('[data-act="resolve-take-typefully"]').click();
  assert.deepEqual(
    conflict.calls.filter((c) => c[0] === "resolveTypefully").map((c) => c[2]),
    ["keep-dataops", "take-typefully"],
  );
  assert.equal(detail(unit({ typefully: { syncState: "conflict" } }), { owner: false }).body.querySelector("[data-promo-typefully-conflict]"), null);

  const missing = detail(unit({ scheduleMode: "typefully", typefully: { syncState: "missing" } }));
  const missingBox = missing.body.querySelector("[data-promo-typefully-missing]");
  assert.ok(missingBox);
  assert.match(missingBox.textContent, /Typefully draft not found\. Not assumed cancelled\./);
  missingBox.querySelector('[data-act="resolve-unlink"]').click();
  assert.deepEqual(missing.calls.filter((c) => c[0] === "resolveTypefully").map((c) => c[2]), ["unlink"]);

  const partial = detail(unit({
    scheduleMode: "typefully",
    typefully: {
      syncState: "partial",
      remoteStatus: "error",
      partialDelivery: true,
      failedPlatforms: ["threads"],
      publishedUrls: {
        linkedin: "https://linkedin.com/posts/11978069",
        x: "https://x.com/alexey/status/11978069",
        substack: "https://substack.com/note/11978069",
      },
    },
  }));
  const partialBox = partial.body.querySelector("[data-promo-typefully-partial]");
  assert.ok(partialBox);
  assert.match(partialBox.textContent, /threads unresolved/);
  const receiptLinks = partialBox.querySelectorAll("a").map((a) => a.href);
  assert.deepEqual(receiptLinks, [
    "https://linkedin.com/posts/11978069",
    "https://x.com/alexey/status/11978069",
    "https://substack.com/note/11978069",
  ]);
});

test("the slop section shows the stored score, stale state and a Recalculate button", async () => {
  const scored = unit({
    slopScore: {
      score: 0.2456, band: "ai-edited", threshold: 0.18, pass: false,
      flaggedPhrases: ["em-dash ×2", "vocab ×1"],
      scoredAt: "2026-12-02T21:00:00Z", textHash: "abc", stale: false,
    },
  });
  const { body, calls } = detail(scored);
  const section = body.querySelector("[data-slop-section]");
  assert.ok(section);
  assert.match(section.textContent, /Slop 0\.25/);
  assert.match(section.textContent, /ai-edited/);
  assert.match(section.textContent, /Flagged: em-dash ×2, vocab ×1/);
  assert.equal(section.querySelector(".dk-badge--danger")?.textContent, "Slop 0.25");
  const retry = section.querySelector('[data-act="recalculate"]');
  assert.equal(retry.textContent, "Recalculate");
  await retry.click();
  assert.deepEqual(calls.filter((call) => call[0] === "recalculate").map((call) => call[1].id), ["u-1"]);

  const stale = detail(unit({ slopScore: { score: 0.06, pass: true, stale: true, scoredAt: "2026-12-02T21:00:00Z" } }));
  assert.match(stale.body.querySelector("[data-slop-section]").textContent, /Stale, edited since scoring/);

  const fresh = detail(unit());
  assert.match(fresh.body.querySelector("[data-slop-section]").textContent, /not scored yet/);
  assert.ok(fresh.body.querySelector('[data-act="recalculate"]'), "owner gets Recalculate");
  assert.equal(detail(unit(), { owner: false }).body.querySelector('[data-act="recalculate"]'), null, "no button for non-owners");
});

test("the slop section reports scoring and unavailable states without crashing", () => {
  const scoring = detail(unit(), { slop: { "u-1": { status: "scoring" } } });
  const scoringBtn = scoring.body.querySelector('[data-act="recalculate"]');
  assert.equal(scoringBtn.disabled, true);
  assert.equal(scoringBtn.textContent, "Scoring…");

  const down = detail(unit({
    slopScore: { score: 0.1, pass: true, stale: false, scoredAt: "2026-12-02T21:00:00Z" },
  }), { slop: { "u-1": { status: "unavailable" } } });
  const note = down.body.querySelector("[data-slop-section]");
  assert.match(note.textContent, /Score unavailable/);
  assert.match(note.textContent, /Slop 0\.10/, "the stored score stays visible");

  const nonEnglish = detail(unit(), { slop: { "u-1": { status: "non-english" } } });
  assert.match(nonEnglish.body.querySelector("[data-slop-section]").textContent, /not English/);

  const downFresh = detail(unit(), { slop: { "u-1": { status: "unavailable" } } });
  assert.match(downFresh.body.querySelector("[data-slop-section]").textContent, /Score unavailable: the scorer is down\. Nothing was saved/);
});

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

function detail(u, { owner = true, campaignOptions = [], slop, occasion = null, today = "" } = {}) {
  const calls = [];
  const actions = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
  const doc = new FakeDocument();
  const out = createUnitDetail(doc, { unit: u, occasion, today, viewer: { owner }, ui: { ...ui(), ...(slop ? { slop } : {}) }, actions, campaignOptions });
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

const acts = (node) => (node ? node.querySelectorAll("[data-act]").map((b) => b.dataset.act) : []);
const next = (body) => body.querySelector(".dk-next");
const menu = (body) => acts(body.querySelector(".dk-record__more .dk-menu"));
const buttons = (body) => body.querySelectorAll(".dk-record__actions .dk-button--secondary").map((b) => b.dataset.act).filter(Boolean);
const details = (body) => body.querySelector('[data-section="details"]');

test("the post is a record: no foot until a form opens, a single-platform post has no tabs", () => {
  const { body, foot } = detail(unit());
  assert.ok(body.classList.contains("dk-record"));
  assert.equal(body.dataset.unitId, "u-1");
  assert.equal(foot, null);
  assert.equal(body.querySelector(".promo-desk__tab"), null);
  assert.equal(body.querySelector(".dk-record__title"), null, "the pane head carries the title");
  assert.deepEqual(body.querySelectorAll(".dk-button--primary").map((b) => b.dataset.act), ["approve"]);
});

test("a blocked draft says why in the Next band, keeps Approve for the owner and offers Clear blocker in the menu", async () => {
  const { body, calls } = detail(unit({ blockedBy: "Waiting on the event link" }));
  assert.match(next(body).textContent, /Blocked: Waiting on the event link/);
  assert.deepEqual(acts(next(body)), ["approve"]);
  await body.querySelector('.dk-record__more [data-act="clear-blocker"]').click();
  assert.ok(calls.some((call) => call[0] === "clearBlocker"));
  // Approved and blocked: clearing the blocker is the step.
  assert.deepEqual(acts(next(detail(unit({ status: "approved", blockedBy: "Orin" })).body)), ["clear-blocker"]);
});

test("an approved post offers Request changes and Edit, Move back to review in the menu, not Approve or Reject", () => {
  const { body } = detail(unit({ status: "approved" }));
  assert.deepEqual(buttons(body), ["request", "edit"]);
  // The rest in the menu (the test's actions always report a post to go back to).
  assert.deepEqual(menu(body), ["reopen", "recalculate", "add-correction", "back"]);
  assert.equal(body.querySelector(".dk-button--primary"), null);
  assert.ok(next(body).classList.contains("dk-next--idle"));
  assert.equal(body.querySelector('[data-act="approve"]'), null);
  assert.equal(body.querySelector('[data-act="reject"]'), null);
});

test("Move back to review: owner only, once, on approved, rejected and changes-requested posts", async () => {
  for (const status of ["approved", "rejected", "changes-requested"]) {
    const { body, calls } = detail(unit({ status }));
    const reopen = body.querySelectorAll('[data-act="reopen"]');
    assert.equal(reopen.length, 1, status);
    assert.equal(reopen[0].textContent, "Move back to review", status);
    await reopen[0].click();
    assert.deepEqual(calls.filter((call) => call[0] === "reopen").map((call) => call[1].id), ["u-1"]);
    assert.equal(detail(unit({ status }), { owner: false }).body.querySelector('[data-act="reopen"]'), null, `${status}: not for non-owners`);
  }
  assert.match(detail(unit({ status: "changes-requested" })).body.querySelector('[data-act="reopen"]').title, /change request is withdrawn/);
  // A rejected or returned post can still be approved, but that is no longer the filled button.
  const rejected = detail(unit({ status: "rejected" })).body;
  assert.deepEqual(buttons(rejected), ["approve", "edit"]);
  assert.equal(rejected.querySelector(".dk-button--primary"), null);
  assert.deepEqual(rejected.querySelectorAll(".dk-record__state .dk-badge").map((n) => n.className), ["dk-badge dk-badge--danger"]);
  for (const status of ["draft", "scheduled", "published"]) {
    assert.equal(detail(unit({ status })).body.querySelector('[data-act="reopen"]'), null, status);
  }
});

test("a change request in flight says what was asked", () => {
  const { body } = detail(unit({ status: "changes-requested", changeRequest: { body: "Shorter hook" } }));
  assert.match(next(body).textContent, /Mira rewrites it on her next run/);
  assert.match(next(body).querySelector(".dk-next__meta").textContent, /You asked: Shorter hook/);
});

test("a published post links to the post from the Next band and cannot be edited", () => {
  const { body } = detail(unit({ status: "published", externalUrl: "https://example.com/p/1" }));
  assert.deepEqual(buttons(body), []);
  const open = next(body).querySelector("a");
  assert.equal(open.textContent, "Open the published post");
  assert.equal(open.getAttribute("href"), "https://example.com/p/1");
  assert.equal(body.querySelector('[data-act="edit"]'), null);
});

test("a post with no text yet says so and can only be rejected, after a confirmation", async () => {
  const state = { ...ui() };
  const calls = [];
  const actions = { canGoBack: () => false, repaint: () => calls.push(["repaint"]), reject: (...args) => calls.push(["reject", ...args]) };
  const build = () => createUnitDetail(new FakeDocument(), { unit: unit({ body: "" }), viewer: { owner: true }, ui: state, actions });
  let { body } = build();
  assert.match(body.textContent, /No text yet/);
  assert.match(next(body).textContent, /Mira hasn't written this yet/);
  assert.deepEqual(acts(body), ["reject"]);
  await body.querySelector('[data-act="reject"]').click();
  assert.equal(state.rejecting, "u-1");
  assert.deepEqual(calls.map((call) => call[0]), ["repaint"], "nothing is rejected yet");
  ({ body } = build());
  const form = body.querySelector('.dk-next[data-form="reject"]');
  assert.match(form.textContent, /Reject this post\? It will not go out\./);
  assert.ok(form.querySelector('[data-act="reject-confirm"]').classList.contains("dk-button--danger"));
  assert.equal(body.querySelector(".dk-button--primary"), null, "the confirming button is the danger one");
  await form.querySelector('[data-act="reject-confirm"]').click();
  assert.equal(calls.at(-1)[0], "reject");
  assert.equal(state.rejecting, null);
});

test("the record's head: what it is, the campaign as a link, one state badge, the planned time, and late as the exception", () => {
  const occasion = { key: "card:ws", kind: "webinar", title: "Prompt Injection", date: "2026-12-10" };
  const { body } = detail(unit({ plannedTime: "09:00" }), { occasion, today: "2026-12-09" });
  const context = body.querySelector(".dk-record__context");
  assert.match(context.textContent, /LinkedIn.*Alexey.*Prompt Injection/);
  assert.equal(context.querySelector("a").href, "/campaigns/card%3Aws");
  assert.deepEqual(body.querySelectorAll(".dk-record__state .dk-badge").map((n) => n.textContent), ["Needs you", "1 day late"]);
  assert.deepEqual(body.querySelectorAll(".dk-record__fact").map((n) => n.textContent), ["Tue 8 Dec, 09:00", "2 days before the webinar"]);
  // An occasion of kind "other" is no campaign: no link.
  assert.equal(detail(unit(), { occasion: { key: "standalone:x", kind: "other", title: "Misc" } }).body.querySelector(".dk-record__context a"), null);
});

test("how it was approved is a fact in Details, with by and ref", () => {
  const human = detail(unit({
    status: "approved",
    approvalMark: "human",
    approvedBy: "alexey",
    approvalRef: "t168u",
  }));
  const humanMark = details(human.body).querySelector("[data-approval-mark]");
  assert.equal(humanMark.dataset.approvalMark, "human");
  assert.equal(humanMark.textContent, "Human-approved, by alexey, ref t168u");
  assert.match(details(human.body).querySelector(".dk-disclosure__meta").textContent, /Typefully · Human-approved/);
  assert.equal(details(human.body).open, false, "closed until asked for");
  assert.equal(human.body.querySelectorAll(".dk-record__state .dk-badge").length, 1, "one state badge");

  const auto = detail(unit({
    status: "approved",
    approval: { mode: "auto", by: "orin", at: "2026-12-06T12:00:00Z" },
  }));
  assert.equal(details(auto.body).querySelector("[data-approval-mark]").dataset.approvalMark, "automatic");
  assert.match(details(auto.body).textContent, /Approved automatically, by orin/);

  const unmarked = detail(unit({ status: "approved" }));
  assert.equal(details(unmarked.body).querySelector("[data-approval-mark]").dataset.approvalMark, "none");
  assert.match(details(unmarked.body).textContent, /None recorded/);
  // A draft nobody approved has no approval fact, and no Details row that would only repeat its name.
  assert.equal(details(detail(unit()).body), null);
  const linked = details(detail(unit({ typefully: { draftId: "d-1", url: "https://typefully.example.invalid/d-1" } })).body);
  assert.equal(linked.querySelector("[data-approval-mark]"), null);
  assert.equal(linked.querySelector("a").textContent, "Open in Typefully");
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
  const auth = details(maven.body);
  assert.ok(auth);
  assert.match(auth.querySelector("[data-schedule-mode]").textContent, /External · Maven · Open in Maven/);
  assert.doesNotMatch(auth.textContent, /mvn-901/, "raw provider ID stays in tooltip, not inline");
  assert.match(auth.querySelector("a").title, /mvn-901/);
  assert.match(auth.querySelector(".dk-disclosure__meta").textContent, /External · Maven · .*Scheduled 12 Dec/);
  assert.deepEqual(auth.querySelectorAll("dt").map((n) => n.textContent), ["Scheduling", "Scheduled for", "Approval"]);

  const autoMail = detail(unit({ channel: "email", scheduleMode: "dataops-auto", status: "scheduled" }));
  assert.match(details(autoMail.body).textContent, /DataOps auto.*Queued in the email outbox/);

  const manualTask = detail(unit({ channel: "dtc-slack", scheduleMode: "manual", taskId: "t-77" }));
  const taskLink = details(manualTask.body).querySelector("a");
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

const slopRow = (body) => body.querySelector('[data-section="slop"]');

test("the Slop score row says the score while closed and opens to the details and Recalculate", async () => {
  const scored = unit({
    slopScore: {
      score: 0.2456, band: "ai-edited", threshold: 0.18, pass: false,
      flaggedPhrases: ["em-dash ×2", "vocab ×1"],
      scoredAt: "2026-12-02T21:00:00Z", textHash: "abc", stale: false,
    },
  });
  const { body, calls } = detail(scored);
  const row = slopRow(body);
  assert.equal(row.querySelector(".dk-disclosure__meta").textContent, "0.25 · over the limit");
  assert.equal(row.open, true, "a score over the limit opens the row");
  const section = body.querySelector("[data-slop-section]");
  assert.match(section.textContent, /ai-edited/);
  assert.match(section.textContent, /Flagged: em-dash ×2, vocab ×1/);
  assert.doesNotMatch(section.textContent, /0\.25/, "the score is said once, on the row");
  const retry = section.querySelector('[data-act="recalculate"]');
  assert.equal(retry.textContent, "Recalculate");
  await retry.click();
  assert.deepEqual(calls.filter((call) => call[0] === "recalculate").map((call) => call[1].id), ["u-1"]);

  const stale = detail(unit({ slopScore: { score: 0.06, pass: true, stale: true, scoredAt: "2026-12-02T21:00:00Z" } }));
  assert.equal(slopRow(stale.body).querySelector(".dk-disclosure__meta").textContent, "0.06 · stale, edited since scoring");
  assert.equal(slopRow(stale.body).open, false);
  assert.equal(slopRow(detail(unit({ slopScore: { score: 0.1, pass: true } })).body).querySelector(".dk-disclosure__meta").textContent, "0.10 · passes");

  // Never scored: no row that would open to one button; the owner's menu offers the score.
  const fresh = detail(unit());
  assert.equal(slopRow(fresh.body), null);
  assert.equal(fresh.body.querySelector('.dk-record__more [data-act="recalculate"]').textContent, "Calculate slop score");
  assert.equal(detail(unit(), { owner: false }).body.querySelector('[data-act="recalculate"]'), null, "not for non-owners");
});

test("the Slop score row reports scoring and unavailable states without crashing", () => {
  const scoring = detail(unit(), { slop: { "u-1": { status: "scoring" } } });
  const scoringBtn = scoring.body.querySelector('[data-act="recalculate"]');
  assert.equal(scoringBtn.disabled, true);
  assert.equal(scoringBtn.getAttribute("aria-busy"), "true");
  assert.equal(scoringBtn.textContent, "Recalculate", "a busy button keeps its label");
  assert.equal(slopRow(scoring.body).open, true);

  const down = detail(unit({
    slopScore: { score: 0.1, pass: true, stale: false, scoredAt: "2026-12-02T21:00:00Z" },
  }), { slop: { "u-1": { status: "unavailable" } } });
  assert.match(down.body.querySelector("[data-slop-section]").textContent, /Score unavailable/);
  assert.match(slopRow(down.body).querySelector(".dk-disclosure__meta").textContent, /0\.10/, "the stored score stays visible");

  const nonEnglish = detail(unit(), { slop: { "u-1": { status: "non-english" } } });
  assert.match(nonEnglish.body.querySelector("[data-slop-section]").textContent, /not English/);

  const downFresh = detail(unit(), { slop: { "u-1": { status: "unavailable" } } });
  assert.match(downFresh.body.querySelector("[data-slop-section]").textContent, /Score unavailable: the scorer is down\. Nothing was saved/);
  assert.equal(slopRow(downFresh.body).querySelector(".dk-disclosure__meta").textContent, "Not scored yet");
});

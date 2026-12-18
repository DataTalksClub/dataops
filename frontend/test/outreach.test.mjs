import { setAccessRole } from "../src/core/access.js";
import test from "node:test";
import assert from "node:assert/strict";
import {
  approvePayload, batchNotice, batchOutcome, canApprove, canDecide, chunks, clockText, dayLabel, dayOfTimestamp, filterItems, groupByDay,
  hasEnvelope, nextSend, normalizeItem, normalizeQueue, pruneSelection, recipientsLine, relatedLinks, revisionOf, sendHourText, statusInfo,
  subtitleText, toOf,
} from "../src/surfaces/email-queue-model.js";
import {
  campaignBadges, campaignDrafts, cadenceText, createPayload, crmLinks, filterCampaigns, formOf, monthDay, movesDates, nextLine, nextStep,
  normalizeDetail, patchPayload, pipelineRows, relativeDay, statusCounts, validateCampaign,
} from "../src/surfaces/sales-campaigns-model.js";
import { detailsSummary, emailActions, emailStep, historyLabel, historySummary, otherLinks } from "../src/surfaces/email-queue-record.js";
import { apiFailure } from "../src/surfaces/api-failure.js";
import { parseWorkspaceLocation } from "../src/core/workspace.js";
import { SELF_LOADING_VIEWS } from "../src/shell/startup-orchestration.js";

const TODAY = "2026-12-04";
const mk = (id, extra = {}) => normalizeItem({
  id, revision: 2, from: "Team <team@example.test>", recipients: [{ email: "ada@example.test", name: "Ada" }, { email: "bo@example.test" }, { email: "cy@example.test" }],
  subject: `Subject ${id}`, basis: "custom", status: "pending-approval", sendDate: "2026-12-05", tags: ["sponsors"], ...extra,
});
const pacing = {
  today: TODAY, dailyLimit: 10, sendHourBerlin: 9, firstSendDate: "2026-12-07", subsequentSendDates: ["2026-12-08"],
  days: [{ date: TODAY, limit: 10, used: 10, remaining: 0 }, { date: "2026-12-05", limit: 10, used: 3, remaining: 7 }],
};

// These tests run as an admin account, which is offered links into the
// admin-only areas; the cases that say otherwise switch the role themselves.
setAccessRole("admin");

test("an email waiting on a person is approvable, whatever its basis; a scheduled one is not", () => {
  assert.equal(canApprove(mk("a")), true);
  assert.equal(canApprove(mk("b", { basis: "governed" })), true);
  assert.equal(canApprove(mk("c", { status: "changes-requested" })), true);
  assert.equal(canApprove(mk("d", { status: "scheduled" })), false);
  assert.equal(mk("d", { basis: "governed" }).basisLabel, "Governed template");
  assert.equal(mk("e").basisLabel, "Custom email");
});

test("a revision is a whole number from 1, or none: an email without one waits, however its status reads", () => {
  for (const [value, expected] of [[3, 3], [1, 1], [undefined, null], [null, null], [0, null], [-2, null], [2.5, null], ["3", null], ["final", null]]) {
    assert.equal(normalizeItem({ id: "a", revision: value }).revision, expected, `revision ${String(value)}`);
  }
  assert.equal(revisionOf(7), 7);
  // The status may still ask for a person; every decision waits for the revision.
  const unnumbered = normalizeItem({ id: "a", revision: "final", status: "pending-approval" });
  assert.equal(canApprove(unnumbered), true);
  assert.equal(canDecide(unnumbered), false);
  assert.equal(canDecide(mk("a")), true);
  // So its row cannot be ticked for a batch.
  assert.deepEqual([...pruneSelection(new Map([["a", 1], ["b", 2]]), [unnumbered, mk("b")])], [["b", 2]]);
});

test("a review is a copy to approve only once it carries the envelope: who it goes out from and to", () => {
  const copy = { from: "Team <team@example.test>", to: [{ email: "ada@example.test" }], cc: ["c@example.test"], bcc: [] };
  assert.equal(hasEnvelope({ content: copy, reviewToken: "tok" }), true);
  // The To list comes as a list, or as one string of addresses.
  assert.equal(hasEnvelope({ content: { ...copy, to: "ada@example.test, bo@example.test" } }), true);
  assert.deepEqual(toOf({ to: "ada@example.test; bo@example.test" }).map((r) => r.email), ["ada@example.test", "bo@example.test"]);
  for (const none of [null, {}, { content: null }, { content: {} }, { content: { ...copy, to: [] } }, { content: { ...copy, from: "" } }]) {
    assert.equal(hasEnvelope(none), false);
  }
  // The three lists stay apart, as the backend keeps them.
  const item = normalizeItem({ id: "a", revision: 1, recipients: copy.to, cc: copy.cc, bcc: ["archive@example.test"] });
  assert.deepEqual([item.recipients, item.cc, item.bcc], [[{ email: "ada@example.test", name: "" }], ["c@example.test"], ["archive@example.test"]]);
});

test("the outbox statuses fall into the four filter tabs", () => {
  assert.equal(statusInfo("failed").tone, "danger");
  assert.equal(statusInfo("unknown").label, "Unconfirmed");
  assert.equal(statusInfo("held").group, "scheduled");
  assert.equal(statusInfo("replied").group, "sent");
  assert.equal(statusInfo("rejected").group, "problem");
  assert.equal(statusInfo("something-new").label, "something-new");
  const items = [mk("a"), mk("b", { status: "sent", tags: [] }), mk("c", { status: "failed" }), mk("d", { status: "scheduled", basis: "governed" }), mk("e", { status: "rejected" })];
  // The server's own grouping, which decides what a tab is sent.
  assert.deepEqual(items.map((i) => statusInfo(i.status).group), ["review", "sent", "problem", "scheduled", "problem"]);
  assert.deepEqual(filterItems(items, { status: "all", tag: "sponsors" }).map((i) => i.id), ["a", "c", "d", "e"]);
  assert.deepEqual(filterItems(items, { status: "all", basis: "governed" }).map((i) => i.id), ["d"]);
  assert.deepEqual(filterItems(items, { status: "all", query: " subject C " }).map((i) => i.id), ["c"]);
  assert.deepEqual(filterItems(items, { status: "all", campaign: "c1" }).map((i) => i.id), []);
  assert.deepEqual(filterItems([mk("f", { campaignId: "c1" })], { status: "all", campaign: "c1" }).map((i) => i.id), ["f"]);
});

test("normalizeQueue keeps pacing, the backlog task and item details", () => {
  const queue = normalizeQueue({
    items: [{
      id: "x", revision: 3, status: "scheduled", basis: "governed", recipients: [{ email: "a@example.test", name: "Ada" }, "b@example.test"], cc: ["c@example.test"],
      template: { id: "sponsor-offer", revision: "9f2a7c", sectionHeading: "Sponsor offer" }, links: [{ label: "Card", href: "/cards/1" }, { bad: true }],
      hold: { by: "u1", at: "2026-12-03T10:00:00Z", reason: "Wait for the invoice" }, attempts: 3,
    }],
    pacing: { ...pacing, firstSendDate: null, subsequentSendDates: ["2026-12-08", 7] },
    backlogTask: { taskId: "task-1", status: "open", date: "2026-12-05", description: "Send the queue" },
    counts: { review: 1, scheduled: 1, sent: 0, problem: 0, all: 2 },
  });
  assert.equal(queue.pacing.subsequentSendDates.length, 1);
  assert.equal(queue.pacing.firstSendDate, "");
  assert.deepEqual(queue.pacing.days[1], { date: "2026-12-05", limit: 10, used: 3, remaining: 7 });
  assert.equal(queue.backlogTask.taskId, "task-1");
  // The counts are the server's, for the whole queue whatever the list was filtered to.
  assert.deepEqual(queue.counts, { review: 1, scheduled: 1, sent: 0, problem: 0, all: 2 });
  assert.equal(normalizeQueue(null).counts, null);
  assert.equal(queue.items[0].hold.reason, "Wait for the invoice");
  assert.equal(queue.items[0].attempts, 3);
  assert.equal(queue.items[0].rejection, null);
  assert.deepEqual(queue.items[0].recipients, [{ email: "a@example.test", name: "Ada" }, { email: "b@example.test" }]);
  assert.deepEqual(queue.items[0].cc, ["c@example.test"]);
  assert.deepEqual(queue.items[0].template, { id: "sponsor-offer", revision: "9f2a7c", sectionHeading: "Sponsor offer" });
  assert.deepEqual(queue.items[0].links, [{ label: "Card", href: "/cards/1" }]);
  assert.equal(normalizeItem(null).status, "unknown");
});

test("rows group by Berlin send date: what waits first, then the days ahead with their slots, then the past", () => {
  const items = [
    mk("sent", { status: "sent", sendDate: "", receipt: { sentAt: "2026-12-02T10:00:00Z" } }),
    mk("fri", { status: "scheduled", sendDate: "2026-12-05" }),
    mk("mon", { status: "scheduled", sendDate: "2026-12-07" }),
    mk("today", { status: "scheduled", sendDate: TODAY }),
    mk("wait", { sendDate: "" }),
  ];
  const groups = groupByDay(items, pacing);
  assert.deepEqual(groups.map((g) => [g.label, g.slots]), [
    ["Not scheduled yet", "next send Mon 7 Dec · 10 of 10 slots left"],
    ["Today", "0 of 10 slots left"],
    ["Tomorrow", "7 of 10 slots left"],
    ["Mon 7 Dec", "10 of 10 slots left"],
    ["Wed 2 Dec", ""],
  ]);
  assert.deepEqual(groups[0].items.map((i) => i.id), ["wait"]);
  assert.equal(dayLabel("2027-01-05", TODAY), "Tue 5 Jan 2027");
  assert.equal(dayLabel("", TODAY), "No date");
  assert.equal(recipientsLine(mk("a")), "Ada, bo@example.test +1");
});

test("the headline names what waits, the pace and the next send", () => {
  assert.equal(nextSend(pacing).text, "10 of 10 slots left");
  assert.equal(nextSend(pacing).date, "2026-12-07");
  assert.equal(subtitleText({ review: 1 }, pacing), "1 to review · up to 10 a day · next send Mon 7 Dec · 10 of 10 slots left");
  assert.equal(subtitleText(null, { today: TODAY }).split(" ·")[0], "0 to review");
  assert.equal(nextSend({ today: TODAY, dailyLimit: 0 }), null);
  assert.equal(sendHourText(9), "09:00 Berlin");
  assert.equal(sendHourText("08:30"), "08:30 Berlin");
  assert.equal(sendHourText(undefined), "");
});

test("times land on the Berlin calendar day", () => {
  // 23:30Z is already the next day in Berlin.
  assert.equal(dayOfTimestamp("2026-12-04T23:30:00Z"), "2026-12-05");
  assert.equal(dayOfTimestamp("2026-12-04T12:00:00Z"), "2026-12-04");
  assert.equal(dayOfTimestamp(""), "");
  assert.match(clockText("2026-12-04T16:02:00Z"), /^4 Dec, 17:02/);
  assert.equal(clockText("not a date"), "");
});

test("batch selection is version checked, and every entry carries the token that presented its revision", () => {
  const items = [mk("a"), mk("b", { revision: 3 })];
  const pruned = pruneSelection(new Map([["a", 2], ["b", 2], ["gone", 1]]), items);
  assert.deepEqual([...pruned], [["a", 2]]);
  // A ticked revision that moved on, or an email that no longer waits, drops out.
  assert.deepEqual([...pruneSelection(new Map([["a", 2], ["c", 2]]), [mk("a", { revision: 3 }), mk("c", { status: "scheduled" })])], []);
  assert.deepEqual(approvePayload([{ id: "a", revision: 2, reviewToken: "tok-a" }]), { items: [{ id: "a", revision: 2, reviewToken: "tok-a" }] });
  assert.deepEqual(chunks([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
  assert.equal(chunks([]).length, 0);
});

test("batch answers, clean or not, become one sentence: in the desk's words where it has them, else the server's", () => {
  const items = [mk("hello"), mk("other")];
  assert.equal(batchNotice(batchOutcome({ approved: [{ id: "a", revision: 2 }], failed: [] }), items).text, "Approved 1 email.");
  assert.equal(batchNotice(batchOutcome({ approved: [{ id: "a" }, { id: "b" }, { id: "c" }], failed: [] }), items).text, "Approved 3 emails.");
  const edited = { code: "revision_conflict", message: "The item was edited; review the current revision" };
  const mixed = batchNotice(batchOutcome({ approved: [{ id: "a" }, { id: "b" }], failed: [{ id: "hello", ...edited }, { id: "other", ...edited }] }), items);
  assert.equal(mixed.tone, "warning");
  assert.equal(mixed.text, "Approved 2 emails. 2 emails were not approved: 2 changed since it was selected (Subject hello; Subject other).");
  // Several requests' answers merge, and a refusal only the server has words for is quoted.
  const quiet = { id: "hello", code: "suppressed_recipient", message: "ada@example.test is on the suppression list." };
  assert.equal(batchNotice(batchOutcome([{ approved: [{ id: "a" }], failed: [] }, { approved: [], failed: [quiet] }]), items).text,
    "Approved 1 email. 1 email was not approved: ada@example.test is on the suppression list. (Subject hello).");
  const refused = batchNotice(batchOutcome({ approved: [], failed: [{ id: "hello", code: "approver_forbidden", message: "Only owner@example.test approves custom email" }] }), items);
  assert.equal(refused.tone, "danger");
  assert.equal(refused.text, "1 email was not approved: Only owner@example.test approves custom email (Subject hello).");
  assert.equal(batchNotice(batchOutcome({ approved: [], failed: [] }), items), null);
  assert.equal(batchNotice(batchOutcome(), items), null);
});

test("an email links on to its campaign, its CRM record and its task, once each", () => {
  const item = mk("a", { campaignId: "c 1", organizationId: "org-1", dealId: "deal-1", taskId: "task-1", links: [{ label: "Deal", href: "/sponsors/deals/deal-1" }] });
  assert.deepEqual(relatedLinks(item), [
    { label: "Deal", href: "/sponsors/deals/deal-1" },
    { label: "Sales campaign", href: "/sales-campaigns/c%201" },
    { label: "Company in CRM", href: "/sponsors/companies/org-1" },
    { label: "Task", href: "/tasks?taskId=task-1" },
  ]);
  assert.deepEqual(relatedLinks(mk("b")), []);
});

test("an account without the admin-only areas keeps only the links it can open", () => {
  const item = mk("a", {
    campaignId: "c 1", organizationId: "org-1", dealId: "deal-1", contactId: "p-1", taskId: "task-1",
    links: [{ label: "Deal", href: "/sponsors/deals/deal-1" }, { label: "Brief", href: "https://docs.example.invalid/finance" }],
  });
  setAccessRole("operator");
  try {
    assert.deepEqual(relatedLinks(item), [
      { label: "Brief", href: "https://docs.example.invalid/finance" },
      { label: "Task", href: "/tasks?taskId=task-1" },
    ]);
  } finally {
    setAccessRole("admin");
  }
});

test("the open email says its history in plain words and keeps no account id", () => {
  const item = mk("a", { history: [
    { at: "2026-12-04T09:00:00Z", action: "created", by: "u-1", note: "Waiting for review" },
    { at: "2026-12-04T10:00:00Z", action: "approved", by: "u-1", revision: 2 },
    { at: "", action: "edited" },
    { at: "2026-12-04T11:00:00Z", action: "some-new_step", by: "system:email-outbox" },
  ] });
  assert.deepEqual(item.history, [
    { at: "2026-12-04T09:00:00Z", action: "created", note: "Waiting for review" },
    { at: "2026-12-04T10:00:00Z", action: "approved", note: "" },
    { at: "2026-12-04T11:00:00Z", action: "some-new_step", note: "" },
  ]);
  assert.deepEqual(item.history.map(historyLabel), ["Queued", "Approved", "Some new step"]);
  assert.equal(historySummary(item.history), "Last: Some new step, 4 Dec, 12:00");
  assert.equal(historySummary([]), "");
  assert.deepEqual(mk("b").history, []);
});

test("the open email's links leave out what its context line carries, and its closed row says what is inside", () => {
  const item = mk("a", { campaignId: "c1", organizationId: "org-1", dealId: "deal-1", status: "scheduled", dailyRemaining: 7,
    approval: { basis: "governed", reviewedBy: "system:email-outbox-governed", reviewedAt: "2026-12-04T09:00:00Z", revision: 2 } });
  assert.deepEqual(otherLinks(item), [{ label: "Deal in CRM", href: "/sponsors/deals/deal-1" }]);
  assert.equal(detailsSummary(item, pacing), "Approved automatically · 7 of 10 slots left that day · sponsors · Deal in CRM");
  assert.equal(detailsSummary(mk("b", { tags: [] }), pacing), "");
});

test("every status has one step, and only what it allows beside it", () => {
  const cases = {
    "pending-approval": ["approve", true, ["request-changes"], ["reject"]],
    "changes-requested": ["approve", false, [], ["reject"]],
    scheduled: ["", false, ["hold"], ["reject"]],
    sending: ["", false, [], []],
    held: ["release", true, [], ["reject"]],
    failed: ["retry", true, [], ["reject"]],
    blocked: ["retry", true, [], ["reject"]],
    unknown: ["", false, [], []],
    sent: ["", false, [], []],
    replied: ["", false, [], []],
    rejected: ["", false, [], []],
    bounced: ["", false, [], []],
  };
  for (const [status, [act, filled, secondary, more]] of Object.entries(cases)) {
    const item = mk("a", { status });
    const step = emailStep(item, pacing);
    assert.deepEqual([step.act, step.filled], [act, filled], status);
    assert.ok(step.text, `${status} says something`);
    assert.deepEqual(emailActions(item), { secondary, more }, status);
  }
  // No revision, no decision: only the reload is offered.
  const unnumbered = mk("a", { revision: null });
  assert.equal(emailStep(unnumbered, pacing).act, "reload");
  assert.deepEqual(emailActions(unnumbered), { secondary: [], more: [] });
  // The day is full today, so a waiting email names the next open day.
  assert.equal(emailStep(mk("a"), pacing).meta, "Goes out on the next open day: Mon 7 Dec · 10 of 10 slots left");
});

// ── Sales campaigns ───────────────────────────────────────────────────────
const dated = normalizeDetail({
  campaign: { id: "c1", kind: "dated", title: "Course sponsors", status: "active", tags: ["course"], milestoneDate: "2027-05-20", leadTimeMonths: 5, outreachStartDate: "2026-12-20", nextActionDate: "2026-12-20", organizationId: "org-1", dealId: "deal-1", emailDraftIds: ["draft-1", "draft-gone"], version: 3 },
  pipeline: [
    { key: "outreach_start", label: "Outreach starts", date: "2026-12-20" },
    { key: "first_followup", label: "First follow-up", date: "2027-01-10" },
    { key: "final_push", label: "Final push", date: "2027-04-20" },
    { key: "milestone", label: "Course/event milestone", date: "2027-05-20" },
  ],
  relevantDate: "2027-05-20",
});
const evergreen = normalizeDetail({
  campaign: { id: "e1", kind: "evergreen", title: "Newsletter nudge", status: "active", tags: [], cadenceDays: 30, nextActionDate: "2026-12-01", nextAction: "Send the newsletter offer", version: 1 },
  pipeline: [{ key: "cadence_action", label: "Send the newsletter offer", date: "2026-12-01" }],
});

test("the pipeline reads its state off the campaign's next action date", () => {
  const rows = pipelineRows({ ...dated, campaign: { ...dated.campaign, nextActionDate: "2027-01-10" } }, TODAY);
  assert.deepEqual(rows.map((r) => [r.key, r.step, r.late]), [
    ["outreach_start", "done", false],
    ["first_followup", "next", false],
    ["final_push", "later", false],
    ["milestone", "later", false],
  ]);
  assert.deepEqual(rows.map((r) => r.email), [true, true, true, false]);
  assert.equal(pipelineRows(evergreen, TODAY)[0].late, true);
  assert.equal(pipelineRows({ ...evergreen, campaign: { ...evergreen.campaign, status: "paused" } }, TODAY)[0].late, false);
});

test("the list row says what is next and how urgent it is", () => {
  assert.deepEqual(nextLine({ ...dated, campaign: { ...dated.campaign, nextActionDate: "2027-01-10" } }, TODAY), { tone: "neutral", text: "First follow-up · Sun 10 Jan 2027, in 5 weeks" });
  assert.equal(nextLine(evergreen, TODAY).tone, "danger");
  assert.equal(nextLine(evergreen, TODAY).text, "Send the newsletter offer overdue · 3 days ago");
  const soon = { campaign: { ...evergreen.campaign, nextActionDate: "2026-12-08" }, pipeline: [{ key: "cadence_action", label: "Send the newsletter offer", date: "2026-12-08" }] };
  assert.equal(nextLine(soon, TODAY).tone, "warning");
  // A pointer moved by hand between steps names its own date.
  assert.deepEqual(nextLine({ ...dated, campaign: { ...dated.campaign, nextActionDate: "2026-12-28" } }, TODAY), { tone: "neutral", text: "Next step · Mon 28 Dec, in 3 weeks" });
  assert.deepEqual(nextLine({ ...evergreen, campaign: { ...evergreen.campaign, status: "paused" } }, TODAY), { tone: "", text: "Paused · Send the newsletter offer 1 Dec" });
  assert.deepEqual(nextLine({ ...evergreen, campaign: { ...evergreen.campaign, status: "closed" } }, TODAY), { tone: "", text: "Closed" });
  assert.deepEqual(nextLine({ campaign: { ...evergreen.campaign, nextActionDate: "" }, pipeline: [] }, TODAY), { tone: "", text: "Nothing planned" });
});

test("dates read as a person says them", () => {
  assert.equal(monthDay("2026-12-05", TODAY), "5 Dec");
  assert.equal(monthDay("2027-01-10", TODAY), "10 Jan 2027");
  assert.equal(monthDay("2026-12-05", TODAY, { weekday: true }), "Sat 5 Dec");
  assert.equal(monthDay("", TODAY), "No date");
  assert.equal(relativeDay(TODAY, TODAY), "today");
  assert.equal(relativeDay("2026-12-05", TODAY), "tomorrow");
  assert.equal(relativeDay("2026-12-03", TODAY), "yesterday");
  assert.equal(relativeDay("2026-12-11", TODAY), "in 1 week");
  assert.equal(relativeDay("2026-12-18", TODAY), "in 2 weeks");
  assert.equal(relativeDay("2026-11-30", TODAY), "4 days ago");
  assert.equal(relativeDay("2027-02-01", TODAY), "in 8 weeks");
  assert.equal(relativeDay("2027-01-03", TODAY), "in 4 weeks");
  assert.equal(relativeDay("2027-02-02", TODAY), "in 2 months");
  assert.equal(relativeDay("2027-03-05", TODAY), "in 3 months");
  assert.equal(relativeDay("2026-09-01", TODAY), "3 months ago");
  assert.equal(cadenceText(1), "Daily");
  assert.equal(cadenceText(7), "Weekly");
  assert.equal(cadenceText(30), "Monthly");
  assert.equal(cadenceText(90), "Every 3 months");
  assert.equal(cadenceText(21), "Every 3 weeks");
  assert.equal(cadenceText(45), "Every 45 days");
  assert.equal(cadenceText(0), "No cadence set");
});

test("the campaign page says one state and one next step, with the control that goes with it", () => {
  const at = (campaign) => ({ ...dated, campaign: { ...dated.campaign, ...campaign } });
  // A dated step is done by moving on to the step after it; the last step has no control.
  const first = nextStep(dated, TODAY);
  assert.equal(first.text, dated.pipeline[0].label);
  assert.equal(first.action, "step-done");
  assert.equal(first.to, dated.pipeline[1].date);
  assert.equal(nextStep(at({ nextActionDate: dated.pipeline.at(-1).date }), TODAY).action, null);
  // An evergreen round is named by what the campaign says happens on it.
  const round = nextStep(evergreen, TODAY);
  assert.deepEqual([round.text, round.meta, round.action], ["Send the newsletter offer", "Due Tue 1 Dec, 3 days ago", "advance"]);
  assert.deepEqual(campaignBadges(evergreen, TODAY), [{ label: "Active", tone: "success" }, { label: "Overdue", tone: "danger" }]);
  // Paused and closed campaigns are idle, never overdue, and offer the way back to work.
  const paused = { ...evergreen, campaign: { ...evergreen.campaign, status: "paused" } };
  assert.deepEqual([nextStep(paused, TODAY).idle, nextStep(paused, TODAY).action], [true, "resume"]);
  assert.deepEqual(campaignBadges(paused, TODAY), [{ label: "Paused", tone: "warning" }]);
  const closed = { ...evergreen, campaign: { ...evergreen.campaign, status: "closed" } };
  assert.deepEqual([nextStep(closed, TODAY).idle, nextStep(closed, TODAY).action], [true, "reopen"]);
  assert.deepEqual(campaignBadges(closed, TODAY), [{ label: "Closed", tone: "" }]);
  assert.deepEqual(nextStep({ campaign: { ...evergreen.campaign, nextActionDate: "" }, pipeline: [] }, TODAY), { idle: true, text: "Nothing planned", meta: "", action: null });
  // Several contacts are told apart, since the campaign holds no names.
  assert.deepEqual(crmLinks({ ...evergreen.campaign, contactIds: ["p-1", "p-2"] }).map((l) => l.label), ["Contact 1 in CRM", "Contact 2 in CRM"]);
});

test("a campaign leads to its CRM records and to its drafts", () => {
  assert.deepEqual(crmLinks(dated.campaign), [
    { label: "Company in CRM", href: "/sponsors/companies/org-1" },
    { label: "Deal in CRM", href: "/sponsors/deals/deal-1" },
  ]);
  assert.deepEqual(crmLinks({ ...evergreen.campaign, contactIds: ["p-1"] }), [{ label: "Contact in CRM", href: "/sponsors/people/p-1" }]);
  const queue = [mk("draft-1", { campaignId: "c1", subject: "Offer" }), mk("side", { campaignId: "c1" }), mk("unrelated", { campaignId: "c2" })];
  assert.deepEqual(campaignDrafts(dated.campaign, queue).map((d) => d.id), ["draft-1", "side", "draft-gone"]);
  assert.equal(campaignDrafts(dated.campaign, queue).at(-1).missing, true);
});

test("the list filters by status, kind and words, with a count per tab", () => {
  const all = [dated, evergreen, { ...evergreen, campaign: { ...evergreen.campaign, id: "e2", status: "closed", title: "Old push" } }];
  assert.deepEqual(statusCounts(all), { all: 3, active: 2, paused: 0, closed: 1 });
  assert.deepEqual(filterCampaigns(all, { status: "active" }).map((d) => d.campaign.id), ["c1", "e1"]);
  assert.deepEqual(filterCampaigns(all, { status: "all", kind: "dated" }).map((d) => d.campaign.id), ["c1"]);
  assert.deepEqual(filterCampaigns(all, { status: "all", query: "nudge" }).map((d) => d.campaign.id), ["e1"]);
  // The words look at the next step and the notes too, as the API's search does.
  assert.deepEqual(filterCampaigns(all, { status: "all", query: "newsletter" }).map((d) => d.campaign.id), ["e1", "e2"]);
  assert.deepEqual(filterCampaigns(all, { status: "paused" }), []);
});

test("New sends what the backend needs for each kind", () => {
  const base = { title: " Sponsors ", kind: "dated", status: "active", tags: "course, sponsors,course", description: "", nextAction: "", organizationId: "org-1", milestoneDate: "2027-05-20", leadTimeMonths: "5", cadenceDays: "", nextActionDate: "" };
  assert.deepEqual(createPayload(base), { kind: "dated", title: "Sponsors", status: "active", tags: ["course", "sponsors"], organizationId: "org-1", milestoneDate: "2027-05-20", leadTimeMonths: 5 });
  assert.deepEqual(createPayload({ ...base, kind: "evergreen", cadenceDays: "30", nextActionDate: "2027-01-01", nextAction: "Send offer", organizationId: "" }),
    { kind: "evergreen", title: "Sponsors", status: "active", tags: ["course", "sponsors"], nextAction: "Send offer", cadenceDays: 30, nextActionDate: "2027-01-01" });
});

test("Edit sends the version and only what changed", () => {
  const campaign = dated.campaign;
  const untouched = patchPayload(campaign, formOf(campaign));
  assert.deepEqual(untouched, { version: 3 });
  assert.deepEqual(patchPayload(campaign, { ...formOf(campaign), title: "New name" }), { version: 3, title: "New name" });
  assert.deepEqual(patchPayload(campaign, { ...formOf(campaign), tags: "course, course" }), { version: 3 });
  assert.deepEqual(patchPayload(campaign, { ...formOf(campaign), tags: "sponsors, course" }), { version: 3, tags: ["sponsors", "course"] });
  assert.deepEqual(patchPayload(campaign, { ...formOf(campaign), organizationId: "" }), { version: 3, organizationId: undefined });
  // A moved date goes with the lead time it was moved by, and nothing else.
  const moved = patchPayload(campaign, { ...formOf(campaign), milestoneDate: "2027-06-01", title: "Course sponsors" });
  assert.deepEqual(moved, { version: 3, milestoneDate: "2027-06-01" });
  assert.equal(movesDates(campaign, { ...formOf(campaign), milestoneDate: "2027-06-01" }), true);
  assert.equal(movesDates(campaign, { ...formOf(campaign), title: "x" }), false);
  assert.deepEqual(patchPayload(evergreen.campaign, { ...formOf(evergreen.campaign), cadenceDays: "45", nextActionDate: "2026-12-08" }), { version: 1, cadenceDays: 45, nextActionDate: "2026-12-08" });
});

test("the form says what is missing", () => {
  const ok = { title: "T", kind: "dated", milestoneDate: "2027-05-20", leadTimeMonths: "5", cadenceDays: "", nextActionDate: "" };
  assert.equal(validateCampaign(ok), "");
  assert.match(validateCampaign({ ...ok, title: " " }), /title/);
  assert.match(validateCampaign({ ...ok, milestoneDate: "2027-02-30" }), /counts back/);
  assert.match(validateCampaign({ ...ok, leadTimeMonths: "13" }), /lead time/);
  const green = { title: "T", kind: "evergreen", milestoneDate: "", leadTimeMonths: "", cadenceDays: "30", nextActionDate: "2027-01-01" };
  assert.equal(validateCampaign(green), "");
  assert.match(validateCampaign({ ...green, cadenceDays: "0" }), /cadence/);
  assert.match(validateCampaign({ ...green, nextActionDate: "" }), /next round/);
});

test("both error shapes read as one failure", () => {
  const router = Object.assign(new Error("Sales campaign x is at version 4; reload and try again"), { status: 409, code: "version_conflict" });
  assert.deepEqual(apiFailure(router, "x"), { status: 409, code: "version_conflict", message: "Sales campaign x is at version 4; reload and try again" });
  const outbox = Object.assign(new Error("[object Object]"), { status: 409, payload: { error: { code: "revision_conflict", message: "revision 3 is not the current one" } } });
  assert.deepEqual(apiFailure(outbox, "x"), { status: 409, code: "revision_conflict", message: "revision 3 is not the current one" });
  assert.deepEqual(apiFailure(new Error("HTTP 502"), "The queue did not load."), { status: undefined, code: "", message: "HTTP 502" });
  assert.equal(apiFailure(null, "The queue did not load.").message, "The queue did not load.");
});

test("routes", () => {
  const q = parseWorkspaceLocation("/email-queue?item=e1&status=sent&tag=x&q=ada");
  assert.equal(q.view, "email-queue");
  assert.deepEqual([...q.params.entries()], [["item", "e1"], ["status", "sent"], ["tag", "x"], ["q", "ada"]]);
  const d = parseWorkspaceLocation("/sales-campaigns/c1");
  assert.equal(d.view, "sales-campaigns");
  assert.equal(d.params.get("campaignId"), "c1");
  const l = parseWorkspaceLocation("/sales-campaigns?status=closed&kind=dated&q=x");
  assert.equal(l.view, "sales-campaigns");
  assert.equal(l.params.get("status"), "closed");
  assert.ok(SELF_LOADING_VIEWS.has("email-queue") && SELF_LOADING_VIEWS.has("sales-campaigns"));
});

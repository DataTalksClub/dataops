import test from "node:test";
import assert from "node:assert/strict";
import {
  approvePayload, batchNotice, batchOutcome, canApprove, chunks, clockText, dayLabel, dayOfTimestamp, filterItems, groupByDay,
  nextSend, normalizeItem, normalizeQueue, pruneSelection, recipientsLine, relatedLinks, sendHourText, statusInfo, subtitleText,
} from "../src/surfaces/email-queue-model.js";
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

test("an email waiting on a person is approvable, whatever its basis; a scheduled one is not", () => {
  assert.equal(canApprove(mk("a")), true);
  assert.equal(canApprove(mk("b", { basis: "governed" })), true);
  assert.equal(canApprove(mk("c", { status: "changes-requested" })), true);
  assert.equal(canApprove(mk("d", { status: "scheduled" })), false);
  assert.equal(mk("d", { basis: "governed" }).basisLabel, "Governed template");
  assert.equal(mk("e").basisLabel, "Custom email");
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

test("an API failure reads as one failure, whatever shape it came in", () => {
  const outbox = Object.assign(new Error("[object Object]"), { status: 409, payload: { error: { code: "revision_conflict", message: "revision 3 is not the current one" } } });
  assert.deepEqual(apiFailure(outbox, "x"), { status: 409, code: "revision_conflict", message: "revision 3 is not the current one" });
  assert.deepEqual(apiFailure(new Error("HTTP 502"), "The queue did not load."), { status: undefined, code: "", message: "HTTP 502" });
  assert.equal(apiFailure(null, "The queue did not load.").message, "The queue did not load.");
});

test("routes", () => {
  const q = parseWorkspaceLocation("/email-queue?item=e1&status=sent&tag=x&q=ada");
  assert.equal(q.view, "email-queue");
  assert.deepEqual([...q.params.entries()], [["item", "e1"], ["status", "sent"], ["tag", "x"], ["q", "ada"]]);
  assert.ok(SELF_LOADING_VIEWS.has("email-queue"));
});

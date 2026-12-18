import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { escapeHtml } from "../src/core/html.js";
import { createDisclosureMemory, hasRoomForAside, namedLink, recordLayout, recordSkeletonMarkup } from "../src/core/record.js";
import { composeCardRecord, linksSummary, materialsSummary, tasksSummary } from "../src/surfaces/work-detail/card-layout.js";
import { completionStepText, composeTaskRecord, historySummary, taskStatusBadges } from "../src/surfaces/work-detail/task-layout.js";
import { createSponsorNewsletters } from "../src/surfaces/finance/sponsor-newsletters.js";
import { composeEmailRecord } from "../src/surfaces/email-queue-record.js";
import { normalizeItem } from "../src/surfaces/email-queue-model.js";
import { setAccessRole } from "../src/core/access.js";

import { renderEpisodePage } from "../src/surfaces/podcast/detail.js";
import { episodeNextStep } from "../src/surfaces/podcast/model.js";
import { composeLibraryRecord, composeSigningRecord, historyLabel, signingState } from "../src/surfaces/documents-record.js";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";
import { createUnitDetail } from "../src/surfaces/promotion-unit-card.js";
import { postStep } from "../src/surfaces/promotion-record.js";
import { tuitionRecordMarkup } from "../src/surfaces/finance/tuition-record.js";
import { invoiceRecordMarkup } from "../src/surfaces/finance/invoice-record.js";

const savedDocument = globalThis.document;
const savedMatchMedia = globalThis.matchMedia;
afterEach(() => {
  globalThis.document = savedDocument;
  globalThis.matchMedia = savedMatchMedia;
});

const block = (className, text = "") => {
  const node = document.createElement("div");
  node.className = className;
  node.textContent = text;
  return node;
};

test("the shared layout is dakit's record builder, and its rules hold for every screen", () => {
  assert.equal(recordLayout, globalThis.dakitRecord);
  // One primary, at most two secondary buttons; a destructive or a third
  // secondary action moves into the More menu, danger last.
  const slots = recordLayout.arrange({
    primary: { label: "Open" },
    secondary: [{ label: "Edit" }, { label: "Delete", danger: true }, { label: "Log" }, { label: "Export" }],
    more: [{ label: "Archive" }],
  });
  assert.equal(slots.primary.label, "Open");
  assert.deepEqual(slots.secondary.map((action) => action.label), ["Edit", "Log"]);
  assert.deepEqual(slots.more.map((action) => action.label), ["Export", "Archive", "Delete"]);

  const head = recordLayout.headMarkup({
    back: { label: "Pipeline", attributes: "data-record-back" },
    context: "Deal",
    title: "Synthetic <deal>",
    status: [{ label: "Running", tone: "info" }],
    facts: [{ text: "€2,400", data: true }, "One-off", "third", "fourth"],
    secondary: [{ label: "Edit deal" }],
    more: [{ label: "Delete deal…", danger: true }],
  });
  assert.match(head, /^<header class="dk-record__head">/);
  assert.ok(head.indexOf("dk-record__back") < head.indexOf("dk-record__title"), "the way back comes first");
  assert.match(head, /Synthetic &lt;deal&gt;/);
  assert.equal(head.match(/class="dk-badge/g).length, 1, "one state badge");
  assert.equal(head.match(/class="dk-record__fact/g).length, 3);
  assert.doesNotMatch(head, /fourth/, "the state line holds at most three facts");
  assert.doesNotMatch(head, /dk-button--danger/);
  assert.match(head, /dk-menu__item dk-menu__item--danger" role="menuitem">Delete deal…/);
  // An empty fact is dropped rather than shown as a blank cell.
  assert.equal(recordLayout.factsMarkup([["Invoice", ""], ["Contract", null]]), "");
  assert.match(recordLayout.factsMarkup([["Invoice", "Sent"], ["Contract", ""]]), /^<dl class="dk-dl"><dt>Invoice<\/dt><dd>Sent<\/dd><\/dl>$/);
});

test("named links show a name, never the address", () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const link = namedLink("Audience room", "https://qna.example.test/r/synthetic");
  assert.equal(link.href, "https://qna.example.test/r/synthetic");
  assert.doesNotMatch(link.textContent, /https?:/);
  assert.match(recordSkeletonMarkup("Loading deal"), /role="status" aria-label="Loading deal"/);
});

test("a disclosure keeps a person's choice per record and falls back otherwise", () => {
  const memory = createDisclosureMemory();
  assert.equal(memory.isOpen("card-1", "links", true), true);
  assert.equal(memory.isOpen("card-1", "links", false), false);
  memory.set("card-1", "links", false);
  assert.equal(memory.isOpen("card-1", "links", true), false);
  assert.equal(memory.isOpen("card-2", "links", true), true, "another record is untouched");
  globalThis.matchMedia = undefined;
  assert.equal(hasRoomForAside(), false);
  globalThis.matchMedia = () => ({ matches: true });
  assert.equal(hasRoomForAside(), true);
});

test("closed Card rows say what is inside", () => {
  assert.equal(linksSummary({ cardLinks: [] }), "");
  assert.equal(linksSummary({ cardLinks: [{ name: "Zoom", url: "https://zoom.example.test/j/1" }, { name: "Luma", url: "" }] }), "1 of 2 added");
  assert.equal(linksSummary({ cardLinks: [{ name: "Zoom", url: "https://zoom.example.test/j/1" }] }), "1 link");
  assert.equal(materialsSummary([]), "Staff-only documents");
  assert.equal(materialsSummary([{ title: "Guest materials", status: "draft" }, { title: "Slides", status: "submitted" }]), "Guest materials: draft, 1 more");
  assert.equal(tasksSummary({ total: 0 }), "");
  assert.equal(tasksSummary({ total: 14, done: 3, missingProof: 2, waiting: 0, overdue: 4 }), "3 of 14 done · 2 missing proof");
});

test("the Card record leads with its state, next step and Tasks; details are named and closed", () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  globalThis.matchMedia = () => ({ matches: false });
  const memory = createDisclosureMemory();
  const card = { id: "card-1", cardLinks: [{ name: "Zoom", url: "https://zoom.example.test/j/1" }, { name: "Recording", url: "" }] };
  const parts = {
    head: recordLayout.head({ context: ["Podcast"], facts: ["24 Mar"], more: [{ label: "Park card" }] }),
    next: recordLayout.next({ text: "Record the interview", action: { label: "Open task", variant: "primary" } }),
    about: block("about", "Synthetic description"),
    invitation: { node: block("invitation"), label: "Sent" },
    materials: { nodes: [block("docs")], docs: [{ title: "Guest materials", status: "draft" }] },
    links: { nodes: [block("links")] },
    event: { nodes: [block("event")], label: "Not published" },
    issue: block("issue"),
    tasks: recordLayout.section({ title: "Tasks", body: block("tasks") }),
    artifacts: { node: block("artifacts"), count: 0 },
    references: block("references"),
  };
  const record = composeCardRecord(memory, card, parts);
  assert.match(record.className, /dk-record dk-record--aside card-record/);
  assert.deepEqual(record.children.map((child) => child.className.split(" ")[0]), ["dk-record__head", "dk-next", "dk-record__body"]);
  // Exactly one filled button on the whole record: the next step's.
  assert.equal(record.querySelectorAll(".dk-button--primary").length, 1);
  assert.equal(record.querySelector(".dk-next .dk-button--primary").textContent, "Open task");
  const rows = record.querySelectorAll(".dk-record__aside .dk-disclosure");
  assert.deepEqual(rows.map((row) => row.dataset.cardSection), ["about", "invitation", "materials", "event", "links"]);
  assert.deepEqual(
    rows.map((row) => row.querySelector(".dk-disclosure__meta")?.textContent || ""),
    ["", "Sent", "Guest materials: draft", "Not published", "1 of 2 added"],
  );
  assert.equal(rows.some((row) => row.open), false, "closed until opened on a narrow window");
  const bare = composeCardRecord(memory, card, { ...parts, head: null, next: null, event: { nodes: [null], label: "" } });
  assert.equal(bare.querySelector('[data-card-section="event"]'), null, "an empty section leaves no row");
  const main = record.querySelector(".dk-record__main");
  assert.equal(main.children[0].querySelector(".dk-record__section-title").textContent, "Tasks");
  assert.equal(main.querySelector('[data-card-section="artifacts"] .dk-disclosure__meta').textContent, "None yet");

  // With room for the second column, About and Links start open; a person's
  // own choice wins on the next render.
  globalThis.matchMedia = () => ({ matches: true });
  memory.set("card-1", "links", false);
  const wide = composeCardRecord(memory, card, { ...parts, head: null, next: null });
  assert.equal(Boolean(wide.querySelector('[data-card-section="about"]').open), true);
  assert.equal(Boolean(wide.querySelector('[data-card-section="links"]').open), false);

  // A materials form still to be created starts open and says so, at any width.
  globalThis.matchMedia = () => ({ matches: false });
  const setup = composeCardRecord(createDisclosureMemory(), card, {
    ...parts, head: null, next: null, materials: { nodes: [block("create-form")], docs: [], setup: true },
  });
  const materials = setup.querySelector('[data-card-section="materials"]');
  assert.equal(Boolean(materials.open), true);
  assert.equal(materials.querySelector(".dk-disclosure__meta").textContent, "Form not created yet");

  // A Card without Tasks keeps one column: no empty second column.
  const plain = composeCardRecord(memory, card, { ...parts, head: null, next: null, tasks: null });
  assert.doesNotMatch(plain.className, /dk-record--aside/);
  assert.equal(plain.querySelector(".dk-record__aside"), null);
  assert.ok(plain.querySelector('.dk-record__main [data-card-section="links"]'));
});

test("a Task says its state in one badge, with a second only for Blocked or Overdue", () => {
  const labels = (task, flags) => taskStatusBadges(task, flags).map((badge) => [badge.label, badge.tone || ""]);
  assert.deepEqual(labels({ status: "todo" }), [["To do", "info"]]);
  assert.deepEqual(labels({ status: "todo" }, { overdue: true }), [["To do", "info"], ["Overdue", "danger"]]);
  assert.deepEqual(labels({ status: "todo" }, { overdue: true, blocked: true }), [["To do", "info"], ["Blocked", "warning"]]);
  assert.deepEqual(labels({ status: "waiting" }, { overdue: true }), [["Waiting", "warning"]]);
  assert.deepEqual(labels({ status: "done" }, { blocked: true }), [["Done", "success"]]);
  assert.deepEqual(labels({ status: "skipped" }), [["Skipped", ""]]);
  assert.equal(completionStepText([]), "Ready to mark done");
  assert.equal(completionStepText(["Fill in Recording"]), "Fill in Recording");
  assert.equal(completionStepText(["Fill in Recording", "Upload required file"]), "Fill in Recording, then upload required file");
  const summary = { label: (event) => event.action, formatDate: (value) => value.slice(0, 10) };
  assert.equal(historySummary([], summary), "");
  assert.equal(historySummary([{ action: "Reopened" }, { action: "Completed", createdAt: "2026-08-01T10:00:00Z" }], summary), "Last: Completed, 2026-08-01");
});

test("the Task record leads with its state and step, then proof and contents; details are named and closed", () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const memory = createDisclosureMemory();
  const task = { id: "task-1", status: "todo" };
  const parts = {
    head: recordLayout.head({
      context: ["Podcast card · ", namedLink("Synthetic episode", "/cards?cardId=card-1", { newTab: false })],
      status: taskStatusBadges(task),
      facts: ["Due 21 Dec", "Grace"],
      secondary: [{ label: "Mark waiting" }],
      more: [{ label: "Skip…" }],
    }),
    next: recordLayout.next({ text: "Fill in Recording", action: { label: "Mark done", variant: "primary" } }),
    proof: [block("required-link")],
    contents: [block("checklist"), block("instructions")],
    followUp: null,
    setup: { nodes: [block("requires"), block("browser")], meta: "Nothing outside DataOps" },
    documents: { nodes: [block("documents")], meta: "None yet" },
    attachments: { nodes: [block("attachments")], meta: "Files and artifacts" },
    prerequisites: { nodes: [null] },
    linkedCard: { nodes: [null] },
    comment: null,
    history: { nodes: [block("history")], meta: "Last: Reopened, 1 Aug" },
    process: { nodes: [] },
    routeContext: null,
  };
  const record = composeTaskRecord(memory, task, parts);
  assert.match(record.className, /^dk-record task-record$/);
  assert.equal(record.dataset.taskRecord, "task-1");
  assert.deepEqual(record.children.map((child) => child.className.split(" ")[0]), ["dk-record__head", "dk-next", "dk-record__body"]);
  // One filled button, the step's; one other button and the More menu in the head.
  assert.deepEqual(record.querySelectorAll(".dk-button--primary").map((button) => button.textContent), ["Mark done"]);
  assert.deepEqual(record.querySelectorAll(".dk-menu__item").map((item) => item.textContent), ["Skip…"]);
  const main = record.querySelector(".dk-record__main");
  assert.deepEqual(
    main.children.map((child) => child.className.split(" ").at(-1)),
    ["task-record-proof", "checklist", "instructions", "task-record-details"],
  );
  assert.equal(main.children[0].querySelector(".dk-record__section-title").textContent, "Proof");
  const rows = record.querySelectorAll(".dk-disclosure");
  assert.deepEqual(rows.map((row) => row.dataset.taskSection), ["setup", "documents", "attachments", "history"]);
  assert.deepEqual(
    rows.map((row) => row.querySelector(".dk-disclosure__meta").textContent),
    ["Nothing outside DataOps", "None yet", "Files and artifacts", "Last: Reopened, 1 Aug"],
  );
  assert.equal(rows.some((row) => row.open), false);

  // A person's choice survives the next render; an editor asked for from the
  // menu gets its own row.
  memory.set("task-1", "history", true);
  const again = composeTaskRecord(memory, task, {
    ...parts, head: null, next: null, proof: [], prerequisites: { nodes: [block("editor")] },
    followUp: { nodes: [block("follow-up")] }, comment: { nodes: [block("comment")], meta: "Asked in the thread" },
  });
  assert.equal(again.querySelector(".task-record-proof"), null, "no proof asked for, no Proof section");
  assert.deepEqual(
    again.querySelectorAll(".dk-disclosure").map((row) => [row.dataset.taskSection, Boolean(row.open)]),
    [["follow-up", false], ["setup", false], ["documents", false], ["attachments", false], ["prerequisites", false], ["comment", false], ["history", true]],
  );
});

test("the sponsor newsletter record owns the canvas: one health badge, Edit, facts once and named links", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const part = (selector) => {
    const node = new FakeElement("div");
    node.matchSelector = selector;
    return node;
  };
  const parts = {
    "[data-crm-newsletter-detail]": part("detail"),
    "[data-crm-newsletters]": part("list"),
    "[data-crm-newsletters-toolbar]": part("toolbar"),
  };
  const classes = new Set();
  const surface = {
    classList: { toggle: (name, on) => (on ? classes.add(name) : classes.delete(name)) },
    querySelector: (selector) => parts[selector] || null,
  };
  const newsletter = {
    id: "nl-1", version: 3, name: "Synthetic <Weekly>", health: "overdue", cadence: "Weekly", expectedIntervalDays: 7,
    url: "https://weekly.example.test/archive", senders: ["hello@weekly.example.test"], subscriptionStatus: "subscribed",
    issues: { issueCount: 2, issuesWithoutSponsors: 1, sponsorSightings: 1, lastIssueAt: "2026-10-05" },
  };
  const issues = [
    { id: "i-2", title: "Synthetic Weekly #2", publishedAt: "2026-10-05", url: "https://weekly.example.test/p/2", source: "public-archive",
      sponsors: [{ name: "Example Orchestrator", leadId: "lead-1", organizationId: "org-1", status: "new" }] },
    { id: "i-1", title: "Synthetic Weekly #1", publishedAt: "2026-09-28", url: "", source: "inbox", sponsors: [] },
  ];
  const view = createSponsorNewsletters({
    api: async (path) => (path.endsWith("/issues") ? { items: issues } : newsletter),
    escapeHtml,
    humanizeOptionLabel: (value) => String(value || "").replace(/^./, (c) => c.toUpperCase()),
    message: {}, surface, openDialog() {}, navigate() {}, renderEntityLoadState() {},
    newsletterPath: (id) => `/sponsors/newsletters/${id}`,
    recordPath: (kind, id) => `/sponsors/${kind}/${id}`,
    listPath: () => "/sponsors/newsletters",
  });
  assert.equal(await view.showNewsletter("nl-1"), true);
  assert.ok(classes.has("has-newsletter-record"), "the CRM heading and tabs step aside");
  const markup = parts["[data-crm-newsletter-detail]"].innerHTML;
  assert.match(markup, /^<article class="dk-record dk-record--aside crm-newsletter-detail"/);
  assert.ok(markup.indexOf("dk-record__back") < markup.indexOf("dk-record__title"));
  assert.match(markup, /<a class="dk-record__back" href="\/sponsors\/newsletters" data-close-newsletter>/);
  assert.match(markup, /<h1 class="dk-record__title" tabindex="-1">Synthetic &lt;Weekly&gt;<\/h1>/);
  assert.equal(markup.match(/class="dk-badge/g).length, 1, "one state badge");
  assert.match(markup, /dk-badge dk-badge--danger" data-health="overdue">Overdue</);
  // No filled button and nothing destructive; Edit is the one action. No next step band.
  assert.doesNotMatch(markup, /dk-button--primary|dk-button--danger|dk-next/);
  assert.equal(markup.match(/<button/g).length, 1);
  assert.match(markup, /dk-button--secondary" data-edit-open-newsletter>Edit</);
  // Each fact once: the last issue date is on the state line only, the counts in the facts only.
  assert.equal(markup.match(/5 Oct 2026/g).length, 2, "state line and the issue's own row");
  assert.equal(markup.match(/<dt>Issues<\/dt>/g).length, 1);
  assert.doesNotMatch(markup, /<dt>Last issue<\/dt>|<dt>Notes<\/dt>/, "a repeated or empty fact is dropped");
  // The website is a named link; no address is shown as text.
  assert.match(markup, /<a href="https:\/\/weekly.example.test\/archive" target="_blank" rel="noopener">Newsletter website<\/a>/);
  assert.doesNotMatch(markup.replace(/href="[^"]*"/g, ""), /https?:\/\//);
  assert.match(markup, /<a href="\/sponsors\/lead\/lead-1" data-open-route>Example Orchestrator<\/a>/);
  assert.match(markup, /No sponsor found/);

  view.showList();
  assert.equal(classes.has("has-newsletter-record"), false);
});

// ── Email queue item: a record in the queue's detail pane ──────────────────
const queuedEmail = (extra = {}) => normalizeItem({
  id: "eq-1", revision: 2, status: "pending-approval", basis: "custom", from: "Team <team@example.test>",
  recipients: [{ email: "ada@example.test", name: "Ada Synthetic" }], subject: "Synthetic <hello>", text: "Hi Ada",
  campaignId: "camp-1", organizationId: "org-1", contactId: "p-1", taskId: "task-1", tags: ["sponsors"],
  createdAt: "2026-12-04T09:00:00Z", updatedAt: "2026-12-04T09:00:00Z",
  history: [{ at: "2026-12-04T09:00:00Z", action: "created", by: "u-1", note: "Waiting for review" }],
  ...extra,
});
const emailPacing = { today: "2026-12-04", dailyLimit: 10, sendHourBerlin: 9, days: [{ date: "2026-12-04", limit: 10, used: 3, remaining: 7 }] };
function emailRecord(item, extra = {}) {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const calls = [];
  const on = Object.fromEntries(["approve", "release", "retry", "reload", "hold", "askChanges", "askReject", "sendChanges", "reject", "closeForm"]
    .map((name) => [name, (...args) => calls.push([name, ...args])]));
  const record = composeEmailRecord({
    item, pacing: emailPacing, documentRef: globalThis.document, memory: extra.memory || createDisclosureMemory(), canApproveNow: true,
    message: [block("mail")], on, linkNode: (target) => namedLink(target.label, target.href, { newTab: false }), ...extra,
  });
  return { record, calls };
}
const labels = (nodes) => nodes.map((node) => node.textContent);

test("a queued email leads with its state and the one step; Reject is in the menu; the message comes before the closed rows", async () => {
  setAccessRole("admin");
  const { record, calls } = emailRecord(queuedEmail());
  assert.match(record.className, /^dk-record eq-record$/);
  assert.deepEqual(record.children.map((child) => child.className.split(" ")[0]), ["dk-record__head", "dk-next", "dk-record__body"]);
  // The pane's head is the way back and the subject, so the record starts at its context.
  assert.equal(record.querySelector(".dk-record__back"), null);
  assert.equal(record.querySelector(".dk-record__context").textContent, "Custom email · Sales campaign · Company");
  assert.deepEqual(record.querySelectorAll(".dk-record__context a").map((a) => a.href), ["/sales-campaigns/camp-1", "/sponsors/companies/org-1"]);
  assert.equal(record.querySelector(".dk-record__title"), null, "the pane's head carries the subject");
  assert.deepEqual(labels(record.querySelectorAll(".dk-record__state .dk-badge")), ["Needs approval"]);
  // One filled button, the step's; one secondary; the destructive action only in the More menu.
  assert.deepEqual(labels(record.querySelectorAll(".dk-button--primary")), ["Approve revision 2"]);
  assert.deepEqual(labels(record.querySelectorAll(".dk-record__actions .dk-button--secondary")).filter(Boolean), ["Request changes"]);
  assert.deepEqual(labels(record.querySelectorAll(".dk-menu__item")), ["Reject…"]);
  assert.match(record.querySelector(".dk-menu__item").className, /dk-menu__item--danger/);
  assert.equal(record.querySelector(".dk-button--danger"), null);
  assert.equal(record.querySelector(".dk-next__text").textContent, "Approve it, or ask for changes");
  assert.equal(record.querySelector(".dk-next__meta").textContent, "Goes out on the next open day: Today · 7 of 10 slots left");
  // Each control once.
  const controls = labels(record.querySelectorAll("button")).filter(Boolean);
  assert.equal(new Set(controls).size, controls.length);
  // The message, then two closed rows that say what is inside.
  const main = record.querySelector(".dk-record__main");
  assert.deepEqual(main.children.map((child) => child.className.split(" ").at(-1)), ["eq-message", "dk-disclosures"]);
  const rows = record.querySelectorAll(".dk-disclosure");
  assert.deepEqual(rows.map((row) => row.getAttribute("data-section")), ["details", "history"]);
  assert.deepEqual(labels(rows.map((row) => row.querySelector(".dk-disclosure__meta"))), ["sponsors · 2 links", "Last: Queued, 4 Dec, 10:00"]);
  assert.equal(rows.some((row) => row.open), false);
  // The campaign and the company are in the context line only; the other links are named, never an address.
  assert.deepEqual(rows[0].querySelectorAll("a").map((a) => [a.textContent, a.href]), [["Contact in CRM", "/sponsors/people/p-1"], ["Task", "/tasks?taskId=task-1"]]);
  assert.deepEqual(labels(rows[0].querySelectorAll("dt")), ["Tags", "Links"]);

  await record.querySelector("[data-action=approve]").dispatch("click");
  await record.querySelector("[data-action=reject]").dispatch("click");
  assert.deepEqual(calls.map(([name]) => name), ["approve", "askReject"]);
});

test("a queued email's step follows its state, and a state that allows nothing offers nothing", () => {
  setAccessRole("admin");
  const read = (extra, options) => {
    const { record } = emailRecord(queuedEmail(extra), options);
    return {
      badge: labels(record.querySelectorAll(".dk-record__state .dk-badge")),
      fact: labels(record.querySelectorAll(".dk-record__fact")),
      step: record.querySelector(".dk-next__text").textContent,
      idle: /dk-next--idle/.test(record.querySelector(".dk-next").className),
      filled: labels(record.querySelectorAll(".dk-button--primary")),
      other: labels(record.querySelectorAll(".dk-record__actions .dk-button--secondary, .dk-next .dk-button--secondary")).filter(Boolean),
      menu: labels(record.querySelectorAll(".dk-menu__item")),
      record,
    };
  };
  const approved = { approval: { basis: "alexey", reviewedBy: "u-1", reviewedAt: "2026-12-04T09:30:00Z", revision: 2 } };

  const scheduled = read({ status: "scheduled", sendDate: "2026-12-04", dailyRemaining: 7, ...approved });
  assert.deepEqual([scheduled.badge, scheduled.fact, scheduled.idle, scheduled.filled, scheduled.other, scheduled.menu],
    [["Scheduled"], ["Today, 09:00 Berlin"], true, [], ["Hold"], ["Reject…"]]);
  assert.equal(scheduled.record.querySelector(".dk-record__fact time").getAttribute("datetime"), "2026-12-04");
  // How it was approved is said in words; the account id never shows.
  const details = scheduled.record.querySelector("[data-section=details]");
  assert.equal(details.querySelector(".dk-disclosure__meta").textContent, "Approved by hand · 7 of 10 slots left that day · sponsors · 2 links");
  assert.doesNotMatch(details.textContent, /u-1/);

  const held = read({ status: "held", hold: { by: "u-1", at: "2026-12-04T09:40:00Z", reason: "Waiting for the price list" } });
  assert.deepEqual([held.badge, held.filled, held.other, held.menu], [["On hold"], ["Release"], [], ["Reject…"]]);
  assert.equal(held.record.querySelector(".dk-next__meta").textContent, "Waiting for the price list · Held 4 Dec, 10:40");

  const failed = read({ status: "failed", attempts: 2, failure: { at: "2026-12-04T09:40:00Z", reason: "provider_error", message: "The provider refused it" } });
  assert.deepEqual([failed.badge, failed.step, failed.filled, failed.menu], [["Failed"], "The provider refused it", ["Try again"], ["Reject…"]]);
  assert.equal(failed.record.querySelector(".dk-next__meta").textContent, "Tried twice · last try 4 Dec, 10:40");

  // Changes were asked for: the note is the step, and approving as it stands is no longer the filled button.
  const changes = read({ status: "changes-requested", changeRequest: { by: "u-1", at: "2026-12-04T09:40:00Z", note: "Mention the dates" } });
  assert.deepEqual([changes.step, changes.filled, changes.other, changes.menu], ["Mention the dates", [], ["Approve revision 2"], ["Reject…"]]);

  for (const [status, extra, badge, step] of [
    ["sent", { receipt: { messageId: "<18c2f0a9d4e7b315@mail.example.test>", sentAt: "2026-12-04T09:50:00Z" } }, "Sent", "Nothing left to do"],
    ["rejected", { rejection: { by: "u-1", at: "2026-12-04T09:40:00Z", note: "Answered elsewhere" } }, "Rejected", "Nothing left to do: it will not be sent"],
    ["bounced", {}, "Bounced", "Nothing left to do: the address did not take it"],
  ]) {
    const done = read({ status, ...extra });
    assert.deepEqual([done.badge, done.step, done.idle, done.filled, done.other, done.menu], [[badge], step, true, [], [], []], status);
    assert.equal(done.record.querySelector(".dk-record__actions"), null, `${status}: no empty action row`);
  }
  const sent = read({ status: "sent", receipt: { messageId: "<18c2f0a9d4e7b315@mail.example.test>", sentAt: "2026-12-04T09:50:00Z" } });
  assert.deepEqual(sent.fact, ["4 Dec, 10:50"]);
  assert.match(sent.record.querySelector("[data-section=details]").textContent, /Provider message18c2f0a9/);
  assert.doesNotMatch(sent.record.textContent, /mail\.example\.test/);

  const replied = read({ status: "replied", receipt: { sentAt: "2026-12-04T09:50:00Z" }, reply: { at: "2026-12-04T11:00:00Z", snippet: "Thursday works" } });
  assert.deepEqual([replied.badge, replied.fact, replied.step, replied.idle], [["Replied"], ["Sent 4 Dec, 10:50"], "Thursday works", false]);
  assert.equal(replied.record.querySelector(".dk-next__label").textContent, "Reply");

  // Without a revision no decision can be made: the step says so and offers the reload.
  const unnumbered = read({ revision: null });
  assert.deepEqual([unnumbered.filled, unnumbered.other, unnumbered.menu], [[], ["Reload the queue"], []]);

  // Approve waits for the exact copy; every control waits while an action is in flight.
  assert.equal(read({}, { canApproveNow: false }).record.querySelector("[data-action=approve]").disabled, true);
  assert.equal(read({}, { busy: true }).record.querySelectorAll("button").every((button) => button.disabled), true);
});

test("a queued email's forms take the step's place, and the confirming button is the danger one", async () => {
  setAccessRole("admin");
  const rejecting = emailRecord(queuedEmail(), { form: "reject" });
  const band = rejecting.record.querySelector(".dk-next");
  assert.equal(band.getAttribute("data-form"), "reject");
  assert.equal(band.querySelector(".dk-next__text").textContent, "Reject this email? It will not be sent.");
  assert.deepEqual(band.querySelectorAll("button").map((button) => [button.textContent, button.className]),
    [["Reject email", "dk-button dk-button--danger"], ["Keep", "dk-button dk-button--secondary"]]);
  assert.equal(rejecting.record.querySelector(".dk-button--primary"), null);
  await band.querySelector("[data-action=reject-confirm]").dispatch("click");
  await band.querySelector("[data-action=keep]").dispatch("click");
  assert.deepEqual(rejecting.calls.map(([name]) => name), ["reject", "closeForm"]);

  const asking = emailRecord(queuedEmail(), { form: "changes", error: "The action failed." });
  const form = asking.record.querySelector(".dk-next");
  assert.deepEqual(labels(asking.record.querySelectorAll(".dk-button--primary")), ["Send request"]);
  const note = form.querySelector("textarea");
  note.focus = () => asking.calls.push(["focus"]);
  note.value = "  ";
  await form.querySelector("[data-action=send-changes]").dispatch("click");
  assert.equal(note.getAttribute("aria-invalid"), "true", "an empty request is not sent");
  note.value = " Mention the dates ";
  await form.querySelector("[data-action=send-changes]").dispatch("click");
  assert.deepEqual(asking.calls, [["focus"], ["sendChanges", "Mention the dates"]]);
  // Why the last action failed is said once, above the message.
  const alerts = asking.record.querySelectorAll("[role=alert]");
  assert.deepEqual(labels(alerts), ["The action failed."]);
  assert.equal(asking.record.querySelector(".dk-record__main").children[0], alerts[0]);
});

test("a queued email keeps opened rows open, and an account without the admin-only areas gets no link into them", () => {
  setAccessRole("admin");
  const memory = createDisclosureMemory();
  memory.set("eq-1", "history", true);
  const { record } = emailRecord(queuedEmail(), { memory });
  assert.deepEqual(record.querySelectorAll(".dk-disclosure").map((row) => Boolean(row.open)), [false, true]);
  assert.deepEqual(labels(record.querySelectorAll(".eq-history dd")), ["QueuedWaiting for review"]);

  setAccessRole("operator");
  try {
    const plain = emailRecord(queuedEmail()).record;
    assert.equal(plain.querySelector(".dk-record__context").textContent, "Custom email · Sales campaign");
    assert.deepEqual(plain.querySelectorAll(".dk-record__context a"), []);
    assert.deepEqual(plain.querySelectorAll("a").map((a) => a.href), ["/tasks?taskId=task-1"]);
    // An email with nothing to add has no Details row at all.
    const bare = emailRecord(queuedEmail({ campaignId: "", organizationId: "", contactId: "", taskId: "", tags: [], history: [] })).record;
    assert.equal(bare.querySelector(".dk-disclosures"), null);
    assert.equal(bare.querySelector(".dk-record__context").textContent, "Custom email");
  } finally {
    setAccessRole("admin");
  }
});

test("the newsletter issue page leads with its state and one step; slots and the email come before closed rows", async () => {
  const { historySummary, issueNextStep, issueRecordMarkup, technicalRows } = await import("../src/surfaces/planning-newsletter-issue-layout.js");
  const issue = {
    id: "issue-1", kind: "weekly", label: "Weekly #42", issueNumber: 42, status: "drafting", publicationDate: "2027-03-05", publicationTime: "14:00",
    slots: { primary: { sponsor: "Synthetic Sponsor", documentUrl: "https://docs.example.test/placement" }, secondary: {} },
    links: [{ name: "Planning doc", url: "https://docs.example.test/plan" }],
    planningNote: "Lead with the workshop recap.",
    card: { id: "card-1", title: "Weekly #42", stage: "preparation", taskCount: 5, openTaskCount: 3, anchorDate: "2027-03-05" },
  };
  const draft = (overrides = {}) => ({ version: 7, problems: [], approval: { state: "none" }, delivery: null, canApprove: true, blocks: [], ...overrides });
  const html = issueRecordMarkup(issue, { draft: draft() }, { today: "2027-03-01" });

  // Order: back, name, state, next step, facts, slots, email, closed rows.
  const order = ["dk-record__back", "dk-record__title", "dk-record__state", "dk-next", "data-issue-facts", "data-issue-slots", "data-issue-email-section", "dk-disclosures"]
    .map((mark) => html.indexOf(mark));
  assert.ok(order.every((at, index) => at > -1 && (index === 0 || at > order[index - 1])), `order ${order}`);
  // One state badge, one filled button (the next step's), one secondary in the head, nothing destructive in a row.
  assert.equal(html.match(/class="dk-badge/g).length, 1);
  assert.equal(html.match(/dk-button--primary/g).length, 1);
  assert.match(html, /class="dk-button dk-button--primary" href="\/newsletter-issues\/issue-1\/preview" data-full-email-link[^>]*>Review email<\/a>/);
  assert.equal(html.match(/<header[\s\S]*<\/header>/)[0].match(/dk-button--secondary/g).length, 1);
  assert.doesNotMatch(html, /dk-button--danger/);
  // Each fact once: kind and number live in the heading, the date in the state line.
  const seen = html.replace(/aria-label="[^"]*"/g, "");
  assert.equal(seen.match(/#42/g).length, 1);
  assert.equal(seen.match(/5 Mar 2027/g).length, 1);
  assert.doesNotMatch(html, /<dt>(Kind|Number|Date|Status)<\/dt>/);
  assert.equal(html.match(/data-full-email-link/g).length, 1, "one control opens the full email");
  assert.equal(html.match(/Review and approve the email/g).length, 1, "the next step is said once");
  // Links are named; no address is shown as text.
  assert.doesNotMatch(html.replace(/<[^>]*>/g, " "), /https?:\/\/|\/cards\?|issue-1/);
  assert.match(html, /<dt>Card<\/dt><dd><a href="\/cards\?cardId=card-1" data-issue-card-link>Open card<\/a><span class="dk-dl__note">Preparation, 3 of 5 tasks open<\/span><\/dd>/);
  assert.match(html, /<dt>Note<\/dt><dd>Lead with the workshop recap\.<\/dd>/);
  // An open slot is booked from its row; a held one is changed or freed there.
  assert.match(html, /data-slot-book="primary"[^>]*>Change<\/button>/);
  assert.match(html, /data-slot-release="primary"[^>]*>Remove<\/button>/);
  assert.match(html, /data-slot-book="secondary"[^>]*>Book a sponsor<\/button>/);

  // The step follows the issue and its email.
  const step = (item, state) => issueNextStep({ ...issue, ...item }, state);
  assert.equal(step({}, { missing: true }).action.attributes, "data-start-draft");
  assert.equal(step({}, { missing: true }).action.variant, "primary");
  assert.deepEqual(
    [step({}, { draft: draft({ problems: [{ message: "a" }, { message: "b" }] }) })].map((next) => [next.text, next.action.variant]),
    [["Finish the email: 2 things left before it can be approved", "secondary"]],
  );
  assert.equal(step({}, { draft: draft({ canApprove: false }) }).text, "The email is ready for the owner's approval");
  assert.equal(step({}, { draft: draft({ canApprove: false }) }).action.variant, "secondary", "nobody but the owner gets a filled review button");
  assert.match(step({}, { draft: draft({ approval: { state: "stale" } }) }).text, /approve it again/);
  const approved = { state: "current", approvedByName: "Grace", approvedAt: "2027-03-02T10:00:00.000Z", draftVersion: 7 };
  assert.equal(step({}, { draft: draft({ approval: approved }) }).text, "Send yourself a test of the approved email");
  assert.equal(step({}, { draft: draft({ approval: approved, testReceipt: { state: "current" } }) }).text, "Schedule the approved email");
  const scheduled = step({}, { draft: draft({ approval: approved, locked: true, delivery: { state: "scheduled", scheduledAt: "2027-03-05T13:00:00.000Z" } }) });
  assert.equal(scheduled.idle, true);
  assert.equal(scheduled.text, "Scheduled to send Fri 5 Mar, 14:00 Berlin.");
  for (const status of ["sent", "cancelled"]) {
    const done = step({ status }, { missing: true });
    assert.equal(done.idle, true);
    assert.ok(!done.action, `a ${status} issue offers no draft to start`);
  }
  assert.equal(step({}, { error: new Error("down") }).idle, true);

  // Closed rows say what is inside; the technical record keeps machine values out of the page.
  assert.equal(historySummary(draft({ blocks: [{ updatedAt: "2027-03-01T09:05:00.000Z" }, { updatedAt: "2027-03-02T11:30:00.000Z" }] })), "Last change 2027-03-02 11:30");
  const rows = technicalRows(draft({ approval: approved, payloadHash: "f".repeat(64), delivery: { state: "scheduled", scheduledAt: "2027-03-05T13:00:00.000Z", campaignKey: "k-1" } }));
  assert.deepEqual(rows.map(([label]) => label), ["Approved", "Relay", "Relay campaign", "Payload fingerprint"]);
  assert.equal(rows[0][1], "Grace · 2027-03-02 10:00 · version 7");
  assert.equal(rows[1][1], "Scheduled · 2027-03-05 13:00");
});

test("the podcast episode page leads with its state and one step; nothing is said twice", () => {
  const body = new FakeElement("body");
  const document = new FakeDocument(new FakeElement("main"), body);
  document.body = body;
  globalThis.document = document;
  const episode = {
    id: "ep-1", version: 2, season: 25, episode: 4, title: "Synthetic <episode>", guests: [{ name: "Ada Example" }],
    status: "edited", recordingDate: "2026-11-04", releaseDate: "2026-11-20", releaseAssignmentStatus: "provisional",
    websiteSlug: "s25e04-synthetic", notes: "Trim the intro.", links: { youtube: "https://video.example.test/watch?v=1" },
    cardId: "card-1",
    card: { id: "card-1", title: "Synthetic card", stage: "after-event", taskCount: 9, openTaskCount: 2, podcastDocUrl: "/podcast-docs/doc-1" },
    release: { fullyScheduled: false, warnings: [{ code: "slot-not-final", message: "Recorded, but the release slot is still provisional: confirm the final slot" }] },
    readiness: { spotify: "scheduled", transcript: "reviewed", website: "not-recorded", scheduledLocalDate: "2026-11-20" },
    publication: { transcript: { reviewedAt: "2026-11-10T10:00:00.000Z", proofUrl: "https://review.example.test/1" } },
  };
  const root = document.createElement("div");
  renderEpisodePage(root, { documentRef: document, episode, editing: false, notice: null, actions: {}, listHref: "/podcast", today: "2026-11-12" });
  const record = root.querySelector(".dk-record");
  assert.ok(record.classList.contains("dk-record--aside"));
  // Order: the way back, the head, the next step, the facts, then the sections.
  assert.deepEqual(record.children.map((child) => child.className.split(" ")[0]), ["dk-record__head", "podcast-episode__lead", "dk-record__body"]);
  const head = record.querySelector(".dk-record__head");
  assert.equal(head.children[0].className, "dk-record__back");
  assert.equal(head.children[0].getAttribute("href"), "/podcast");
  assert.equal(head.children[0].textContent, "Podcast");
  assert.equal(head.querySelector("h1.dk-record__title").textContent, "Synthetic <episode>");
  assert.equal(head.querySelector(".dk-record__context").textContent, "Episode · Season 25");
  assert.deepEqual(head.querySelectorAll(".dk-badge").map((badge) => badge.className), ["dk-badge dk-badge--info"]);
  assert.deepEqual(head.querySelectorAll(".dk-record__fact").map((fact) => fact.textContent), ["S25E4", "Release 20 Nov 2026", "with Ada Example"]);
  // One filled button, the next step's; Edit is the one secondary; the rest is in More, destructive last.
  const primary = record.querySelectorAll(".dk-button--primary");
  assert.deepEqual(primary.map((control) => control.textContent), ["Open Card"]);
  assert.ok(primary[0].closest(".dk-next"));
  assert.deepEqual(head.querySelectorAll(".dk-record__actions .dk-button--secondary").map((control) => control.textContent || control.getAttribute("aria-label")), ["Edit", "More actions"]);
  assert.deepEqual(head.querySelectorAll(".dk-menu__item").map((item) => item.textContent), ["Mark booked", "Mark recorded", "Mark scheduled", "Mark published", "Cancel episode…"]);
  assert.deepEqual(head.querySelectorAll(".dk-menu__item--danger").map((item) => item.textContent), ["Cancel episode…"]);
  assert.equal(record.querySelectorAll(".dk-button--danger").length, 0);
  assert.equal(record.querySelectorAll("select").length, 0);
  // The step is said once, with the Card's progress as its meta.
  const text = record.textContent;
  assert.equal(text.split("Schedule the release").length - 1, 1);
  assert.equal(record.querySelector(".dk-next__meta").textContent, "Card in After event, 2 of 9 Tasks open. The status follows its Tasks.");
  // No fact, id or date twice; no address as text.
  for (const once of ["S25E4", "20 Nov 2026", "4 Nov 2026", "Ada Example", "Provisional", "s25e04-synthetic", "Edited"]) {
    assert.equal(text.split(once).length - 1, 1, `${once} appears once`);
  }
  assert.doesNotMatch(text, /https?:\/\/|podcast-docs|card-1|ep-1/);
  // Facts in the aside, contents in the main column; nothing is an empty row.
  const aside = record.querySelector(".dk-record__aside");
  assert.deepEqual(aside.querySelectorAll("dt").map((term) => term.textContent), ["Recording", "Website slug", "Guest"]);
  assert.deepEqual(record.querySelector(".dk-record__main").querySelectorAll(".dk-record__section-title").map((title) => title.textContent), ["Publication", "Notes"]);
  assert.deepEqual(record.querySelector(".podcast-publication").querySelectorAll("dt").map((term) => term.textContent), ["Release slot", "Spotify schedule", "Spotify", "Transcript", "Website"]);
  assert.ok(record.querySelectorAll("dd").every((value) => value.textContent.trim()), "no blank fact");

  // What the step is at each point of an episode's life.
  assert.deepEqual(
    ["booked", "recorded", "edited", "scheduled"].map((status) => episodeNextStep({ ...episode, status }).text),
    ["Record the episode", "Edit the recording", "Schedule the release", "Publish the episode page"],
  );
  assert.deepEqual(episodeNextStep({ status: "booked", recordingDate: "2026-11-04" }), {
    idle: false, text: "Create the Card that runs this episode", meta: "From the podcast template, anchored on the recording date.", action: "create-card",
  });
  assert.equal(episodeNextStep({ status: "booked" }).action, "edit");
  assert.deepEqual(episodeNextStep({ ...episode, status: "published", card: { ...episode.card, openTaskCount: 0 } }), {
    idle: true, text: "Published. Nothing is due.", meta: "Card in After event, all 9 Tasks done.", action: "open-card",
  });
  assert.deepEqual(episodeNextStep({ status: "cancelled" }), { idle: true, text: "Cancelled. Nothing is due.", meta: "", action: "" });
});

test("a plan is a record page: the way back to Plans, one state, the next open Task, contents, then closed rows", async () => {
  const { planDetailMarkup } = await import("../src/surfaces/plans/plans.js");
  const plan = {
    id: "synthetic-plan", version: 4, title: "Synthetic <visibility> plan", status: "active", ownerId: "u-1",
    objective: "Synthetic objective.", tags: ["alpha", "beta"], startDate: "2026-11-02", endDate: "2026-12-20",
    createdAt: "2026-11-01T09:00:00Z", updatedAt: "2026-11-20T09:00:00Z",
    goals: [
      { ref: "clicks", title: "Synthetic clicks", status: "on-track", value: 30, target: { value: 90, date: "2026-12-20" }, snapshots: [] },
      { ref: "links", title: "Synthetic links", status: "at-risk", value: 2, target: { value: 9, date: "2026-12-20" }, snapshots: [] },
    ],
    notesLog: [{ createdAt: "2026-11-10T10:00:00Z", authorId: "u-1", text: "Synthetic note", ref: "https://notes.example.test/a" }],
    sources: [{ name: "Synthetic research", url: "https://research.example.test/doc" }],
  };
  const work = {
    cards: [{ id: "c-1", title: "Synthetic Card", anchorDate: "2026-12-01", stage: "Draft the outline" }],
    campaigns: [{ key: "standalone:synthetic", title: "Synthetic campaign", date: "2026-12-05", counts: { draft: 1, approved: 2 } }],
    tasks: [
      { id: "t-2", description: "Later synthetic task", date: "2026-12-10", status: "todo", assigneeId: null },
      { id: "t-1", description: "First synthetic task", date: "2026-11-18", status: "todo", assigneeId: "u-1" },
      { id: "t-0", description: "Finished synthetic task", date: "2026-11-05", status: "done", assigneeId: "u-1" },
    ],
  };
  const names = new Map([["u-1", "Synthetic Owner"]]);
  const markup = planDetailMarkup(plan, work, new Map(), names, "", "2026-11-25");

  assert.match(markup, /^<article class="dk-record dk-record--aside mkt-record"/);
  assert.match(markup, /<a class="dk-record__back" href="\/plans" data-mkt-nav>/);
  assert.match(markup, /<p class="dk-record__context">Plan<\/p><h1 class="dk-record__title">Synthetic &lt;visibility&gt; plan<\/h1>/);
  // One state badge with three plain facts: horizon, owner and goal progress, each said once.
  const head = markup.slice(0, markup.indexOf("</header>"));
  assert.equal(head.match(/class="dk-badge/g).length, 1);
  assert.match(head, /dk-badge--success">Active<\/span><span class="dk-record__fact">2 Nov–20 Dec<\/span><span class="dk-record__fact">Synthetic Owner<\/span>/);
  assert.equal(markup.match(/2 goals: 1 on track, 1 at risk/g).length, 1);
  assert.equal(markup.match(/2 Nov–20 Dec/g).length, 1);
  assert.doesNotMatch(head, /<button|dk-button/, "a plan's head has no action of its own");
  // The next step is the earliest open Task, with the page's one filled button.
  assert.match(markup, /dk-next__text">First synthetic task<\/p><p class="dk-next__meta">Overdue since 18 Nov · Synthetic Owner</);
  assert.equal(markup.match(/dk-button--primary/g).length, 1);
  assert.match(markup, /<a class="dk-button dk-button--primary" href="\/tasks\?taskId=t-1">Open task<\/a>/);
  assert.doesNotMatch(markup, /dk-button--danger|dk-menu__item/, "nothing destructive, so no More menu");
  // Contents in order, before the closed rows; Card and Task links open as dialogs (no frame navigation).
  const order = ['aria-label="Goals"', 'aria-label="Cards"', 'aria-label="Campaigns"', 'aria-label="Tasks"', "dk-disclosures"].map((part) => markup.indexOf(part));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.ok(order.every((at) => at > 0));
  assert.match(markup, /href="\/cards\?cardId=c-1">Synthetic Card</);
  assert.doesNotMatch(markup, /href="\/(cards|tasks)\?[^"]*" data-mkt-nav/);
  assert.equal(markup.match(/href="\/content\?campaign=standalone%3Asynthetic"/g).length, 1, "one link per campaign");
  // Closed, named rows that say what is inside; nothing open until the reader opens it.
  assert.doesNotMatch(markup, /<details[^>]* open/);
  assert.match(markup, /dk-disclosure__title">Closed tasks<\/span><span class="dk-disclosure__meta">1</);
  assert.match(markup, /dk-disclosure__title">Notes<\/span><span class="dk-disclosure__meta">1 note · last 10 Nov</);
  assert.match(markup, /dk-disclosure__title">Sources<\/span><span class="dk-disclosure__meta">1 link</);
  // Facts as a label/value list; the owner and horizon are not repeated there.
  assert.match(markup, /<dl class="dk-dl"><dt>Tags<\/dt><dd>alpha, beta<\/dd><dt>Created<\/dt><dd>1 Nov<\/dd><dt>Last change<\/dt><dd>20 Nov<\/dd><\/dl>/);
  // Links are named: no address is shown as text.
  assert.doesNotMatch(markup.replace(/href="[^"]*"/g, ""), /https?:\/\//);
  // A reader's choice survives a rerender; a plan with no open Task says so in the same place.
  assert.match(planDetailMarkup(plan, work, new Map(), names, "", "2026-11-25", (key) => key === "notes"), /<details class="dk-disclosure" open data-mkt-disclosure="notes">/);
  const idle = planDetailMarkup(plan, { ...work, tasks: [] }, new Map(), names, "", "2026-11-25");
  assert.match(idle, /class="dk-next dk-next--idle"[\s\S]*No open task/);
  assert.doesNotMatch(idle, /dk-button--primary/);
  // Work that failed to load says so in its section and claims no next step.
  const failed = planDetailMarkup(plan, {}, new Map(), names, "Work unavailable", "2026-11-25");
  assert.match(failed, /aria-label="Work"[\s\S]*Work unavailable[\s\S]*data-mkt-retry/);
  assert.doesNotMatch(failed, /dk-next/);
});

test("a goal is a record page: the way back to its plan, one state with value and target, the trend, then measurements", async () => {
  const { goalDetailMarkup } = await import("../src/surfaces/plans/goal.js");
  const snapshots = [
    { period: "2026-W46", value: 25, unit: "count", pushedBy: "u-1", pushedAt: "2026-11-16T08:00:00Z" },
    { period: "2026-W47", value: 33, unit: "count", provisional: true, note: "Synthetic note", artifactId: "artifact-1", pushedBy: "u-1", pushedAt: "2026-11-23T08:00:00Z" },
  ];
  const goal = {
    ref: "clicks", title: "Synthetic clicks", metricKey: "gsc_nonbrand_clicks", scope: "prefix:/synthetic/", source: "gsc", window: "week",
    status: "at-risk", value: 33, expected: 41.26, baseline: { value: 20, date: "2026-11-01", note: "Synthetic baseline" },
    target: { value: 100, date: "2027-02-28" },
  };
  const plan = { id: "synthetic-plan", title: "Synthetic plan" };
  const markup = goalDetailMarkup(plan, goal, snapshots, new Map([["u-1", "Synthetic Owner"]]), "2026-11-25");

  assert.match(markup, /^<article class="dk-record dk-record--aside mkt-record"/);
  assert.match(markup, /<a class="dk-record__back" href="\/plans\/synthetic-plan" data-mkt-nav>[\s\S]*?<span>Synthetic plan<\/span><\/a>/);
  assert.equal(markup.match(/Synthetic plan/g).length, 1, "the plan is named once, as the way back");
  assert.match(markup, /<p class="dk-record__context">Goal<\/p><h1 class="dk-record__title">Synthetic clicks<\/h1>/);
  const head = markup.slice(0, markup.indexOf("</header>"));
  assert.equal(head.match(/class="dk-badge/g).length, 1);
  assert.match(head, /dk-badge--warning">At risk<\/span><span class="dk-record__fact">33 now<\/span><span class="dk-record__fact">Target 100 by 28 Feb 2027<\/span>/);
  // No filled button and nothing destructive: Open Metrics is the one action; no next step unless one exists.
  assert.doesNotMatch(markup, /dk-button--primary|dk-button--danger|dk-menu__item|dk-next/);
  assert.equal(head.match(/dk-button /g).length, 1);
  assert.match(head, /<a class="dk-button dk-button--secondary" href="\/metrics" data-mkt-nav>Open Metrics<\/a>/);
  // Facts in words: no metric key, scope prefix or source code, and the target is not repeated.
  assert.match(markup, /<dt>Metric<\/dt><dd>Gsc nonbrand clicks<\/dd><dt>Measured on<\/dt><dd>Pages under \/synthetic\/<\/dd><dt>Source<\/dt><dd>Google Search Console<\/dd>/);
  assert.match(markup, /<dt>Counted<\/dt><dd>Each week<\/dd><dt>Baseline<\/dt><dd>20 on 1 Nov: Synthetic baseline<\/dd><dt>Expected by now<\/dt><dd>41.3<\/dd>/);
  assert.doesNotMatch(markup, /gsc_nonbrand_clicks|prefix:|<dt>Target<\/dt>/);
  // The trend first, then the measurements as a closed row that says what is inside.
  assert.ok(markup.indexOf('aria-label="Trend"') < markup.indexOf("dk-disclosures"));
  assert.match(markup, /<details class="dk-disclosure" data-mkt-disclosure="measurements">[\s\S]*dk-disclosure__title">Measurements<\/span><span class="dk-disclosure__meta">2 recorded · latest 16–22 Nov</);
  assert.match(markup, /href="\/api\/artifacts\/artifact-1" target="_blank" rel="noopener">Open artifact<\/a>/);
  assert.match(markup, /23 Nov · Synthetic Owner/);
  assert.doesNotMatch(markup, />u-1<|>artifact-1</, "no raw ids as text");

  // A goal measured before its baseline and target are set has that as its next step, said once.
  const uncalibrated = goalDetailMarkup(plan, { ...goal, status: "no-data", baseline: null, target: null, expected: null, calibrationRequired: true }, snapshots);
  assert.equal(uncalibrated.match(/Set the baseline and the target/g).length, 1);
  assert.match(uncalibrated, /dk-badge">No data<\/span><span class="dk-record__fact">33 now<\/span><span class="dk-record__fact">No target yet</);
  assert.doesNotMatch(uncalibrated, /<dt>Baseline<\/dt>|<dt>Expected by now<\/dt>/, "an empty fact is dropped");
});

// ── Sales campaign page ────────────────────────────────────────────────────
const salesDetail = (campaign = {}) => ({
  campaign: {
    id: "sc-1", kind: "dated", title: "Synthetic course sponsors", status: "active", tags: ["sponsors", "course"],
    milestoneDate: "2027-05-20", leadTimeMonths: 5, outreachStartDate: "2026-11-20", nextActionDate: "2026-11-20",
    organizationId: "org-1", dealId: "deal-1", description: "Three slots.", version: 3, ...campaign,
  },
  pipeline: [
    { key: "outreach_start", label: "Outreach starts", date: "2026-11-20" },
    { key: "first_follow_up", label: "First follow-up", date: "2026-12-11" },
    { key: "milestone", label: "Course/event milestone", date: "2027-05-20" },
  ],
});

async function salesCampaignPage(detail, { queue = { items: [] }, respond } = {}) {
  const { createSalesCampaignsSurface } = await import("../src/surfaces/sales-campaigns.js");
  const doc = new FakeDocument();
  const create = doc.createElement.bind(doc);
  // A dialog opens and closes; closing tells its listeners.
  doc.createElement = (tag) => Object.assign(create(tag), tag !== "dialog" ? {} : {
    showModal() { this.open = true; },
    close() { this.open = false; void this.dispatch("close"); },
  });
  const root = doc.createElement("div");
  Object.defineProperty(root, "firstElementChild", { get() { return this.children[0] || null; } });
  const requests = [];
  const surface = createSalesCampaignsSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => ({ params: new URLSearchParams({ campaignId: "sc-1" }) }),
    navigateCanonicalWorkspace() {},
    request: async (url, options) => {
      requests.push([url, options]);
      if (respond) return respond(url, options);
      if (options?.method === "PATCH") return { ...detail, campaign: { ...detail.campaign, ...JSON.parse(options.body) } };
      return url.startsWith("/api/email-queue") ? queue : detail;
    },
    setRouteTitle() {},
    todayIsoDate: () => "2026-12-05",
    workApiUrl: (path, params = {}) => `${path}${Object.keys(params).length ? `?${new URLSearchParams(params)}` : ""}`,
  });
  const rendering = surface.renderSalesCampaignsSurface();
  const loading = root.textContent;
  await rendering;
  return { root, requests, loading, record: root.querySelector(".dk-record") };
}

test("a sales campaign reads like a marketing campaign: way back, state, the one step, pipeline and drafts, facts once", async () => {
  setAccessRole("admin");
  const { record, loading, requests } = await salesCampaignPage(salesDetail(), {
    queue: { items: [{ id: "draft-1", campaignId: "sc-1", status: "pending-approval", subject: "Synthetic offer", recipients: [] }] },
  });
  // One loading state with the way back, and both reads made together.
  assert.equal(loading.match(/Loading campaign/g).length, 1);
  assert.deepEqual(requests.map(([url]) => url).sort(), ["/api/email-queue?campaignId=sc-1", "/api/sales-campaigns/sc-1"]);

  const back = record.querySelector(".dk-record__back");
  assert.equal(back.textContent, "Sales campaigns");
  assert.equal(back.getAttribute("href"), "/sales-campaigns");
  assert.equal(record.querySelector(".dk-record__context").textContent, "Dated campaign · Company in CRM");
  assert.equal(record.querySelector(".dk-record__context a").href, "/sponsors/companies/org-1");
  assert.equal(record.querySelector(".dk-record__title").textContent, "Synthetic course sponsors");
  // One state badge; Overdue is the one exception beside it.
  assert.deepEqual(labels(record.querySelectorAll(".dk-record__state .dk-badge")), ["Active", "Overdue"]);
  assert.deepEqual(labels(record.querySelectorAll(".dk-record__fact")), ["Milestone Thu 20 May 2027", "in 6 months"]);

  // Actions: the step's button is the only filled one; Edit is secondary; Pause and Close are menu items, Close last and in danger.
  assert.deepEqual(labels(record.querySelectorAll(".dk-button--primary")), ["Step done, next"]);
  assert.deepEqual(labels(record.querySelectorAll(".dk-record__actions .dk-button--secondary")).filter(Boolean), ["Edit"]);
  assert.deepEqual(labels(record.querySelectorAll(".dk-menu__item")), ["Pause campaign", "Close campaign"]);
  assert.match(record.querySelectorAll(".dk-menu__item")[1].className, /dk-menu__item--danger/);
  assert.equal(record.querySelectorAll(".dk-button--danger").length, 0);

  // The next step once: in the band, not again as a fact.
  const next = record.querySelector(".dk-next");
  assert.equal(next.querySelector(".dk-next__text").textContent, "Outreach starts");
  assert.equal(next.querySelector(".dk-next__meta").textContent, "Due Fri 20 Nov, 2 weeks ago");
  const text = record.textContent;
  assert.equal(text.split("Overdue").length, 2, "Overdue is said once");
  assert.equal(text.split("Active").length, 2, "the state is said once");
  assert.doesNotMatch(text, /Next step|Status/);
  assert.deepEqual(labels(record.querySelectorAll(".dk-dl dt")), ["Lead time", "CRM", "Tags", "Notes"]);
  assert.deepEqual(record.querySelectorAll(".dk-dl a").map((a) => [a.textContent, a.href]), [["Deal in CRM", "/sponsors/deals/deal-1"]]);
  assert.doesNotMatch(text, /org-1|deal-1|sc-1/, "no raw ids");

  // Contents before reference: the pipeline, then the drafts, each draft by its subject.
  assert.deepEqual(labels(record.querySelectorAll(".dk-record__section-title")), ["Details", "Pipeline", "Email drafts"]);
  assert.equal(record.querySelector(".dk-record__section-meta").textContent, "0 of 3 done");
  const steps = record.querySelectorAll(".sc-step");
  assert.deepEqual(steps.map((step) => labels(step.querySelectorAll(".dk-button"))), [[], [], ["Start here"]],
    "the step after the next one is reached with the band's button, not a second control");
  assert.deepEqual(record.querySelectorAll(".sc-draft").map((a) => [a.querySelector(".sc-draft__subject").textContent, a.href]),
    [["Synthetic offer", "/email-queue?item=draft-1"]]);
  assert.deepEqual(record.querySelectorAll("a").filter((a) => a.textContent === "Open in the Email queue").map((a) => a.href),
    ["/email-queue?campaign=sc-1"]);
});

test("a sales campaign's step follows its state; closing asks first with a danger button", async () => {
  setAccessRole("admin");
  // Evergreen: closing the round is the step's button, and the lone pipeline row is not repeated under it.
  const evergreen = await salesCampaignPage({
    campaign: { id: "sc-1", kind: "evergreen", title: "Synthetic nudge", status: "active", cadenceDays: 30, nextActionDate: "2026-12-10", nextAction: "Send the offer", version: 1 },
    pipeline: [{ key: "cadence_action", label: "Send the offer", date: "2026-12-10" }],
  });
  assert.deepEqual(labels(evergreen.record.querySelectorAll(".dk-button--primary")), ["Round done, next"]);
  assert.deepEqual(labels(evergreen.record.querySelectorAll(".dk-record__state .dk-badge")), ["Active"]);
  assert.deepEqual(labels(evergreen.record.querySelectorAll(".dk-record__fact")), ["Monthly"]);
  assert.deepEqual(labels(evergreen.record.querySelectorAll(".dk-record__section-title")), ["Email drafts"]);
  assert.equal(evergreen.record.textContent.split("Send the offer").length, 2);

  // Paused and closed: the band is idle and offers the way back to work; no filled button.
  const paused = await salesCampaignPage(salesDetail({ status: "paused" }));
  assert.match(paused.record.querySelector(".dk-next").className, /dk-next--idle/);
  assert.deepEqual(labels(paused.record.querySelectorAll(".dk-next .dk-button")), ["Resume"]);
  assert.equal(paused.record.querySelectorAll(".dk-button--primary").length, 0);
  assert.deepEqual(labels(paused.record.querySelectorAll(".dk-menu__item")), ["Close campaign"]);
  assert.equal(paused.record.textContent.split("Paused").length, 3, "the badge and the band's sentence, nothing else");
  const closed = await salesCampaignPage(salesDetail({ status: "closed" }));
  assert.deepEqual(labels(closed.record.querySelectorAll(".dk-next .dk-button")), ["Reopen"]);
  assert.equal(closed.record.querySelectorAll(".dk-menu__item").length, 0);
  assert.equal(closed.record.querySelectorAll(".sc-step .dk-button").length, 0);

  // Close campaign opens a confirmation whose confirming button is the danger one, then saves the state.
  const page = await salesCampaignPage(salesDetail());
  page.record.querySelectorAll(".dk-menu__item")[1].click();
  const dialog = page.root.querySelectorAll("dialog").at(-1);
  assert.match(dialog.textContent, /Close this campaign\?/);
  const confirm = dialog.querySelector(".dk-button--danger");
  assert.equal(confirm.textContent, "Close campaign");
  assert.equal(dialog.querySelectorAll(".dk-button--primary").length, 0);
  confirm.click();
  await nextTicks(6);
  const patch = page.requests.find(([, options]) => options?.method === "PATCH");
  assert.equal(patch[0], "/api/sales-campaigns/sc-1");
  assert.deepEqual(JSON.parse(patch[1].body), { version: 3, status: "closed" });
  assert.match(page.root.textContent, /Campaign closed\./);
});

test("a sales campaign that is missing or failed says so with the way back; links into closed areas are plain text", async () => {
  setAccessRole("admin");
  const missing = await salesCampaignPage(null, { respond: (url) => { if (url.startsWith("/api/email-queue")) return { items: [] }; throw Object.assign(new Error("not found"), { status: 404 }); } });
  assert.equal(missing.record.querySelector(".dk-record__title").textContent, "Campaign not found");
  assert.equal(missing.record.querySelector(".dk-record__back").getAttribute("href"), "/sales-campaigns");
  assert.equal(missing.record.querySelectorAll(".dk-button").length, 0);
  const failed = await salesCampaignPage(null, { respond: (url) => { if (url.startsWith("/api/email-queue")) return { items: [] }; throw new Error("Synthetic outage"); } });
  assert.match(failed.record.textContent, /Campaign did not load/);
  assert.match(failed.record.textContent, /Synthetic outage/);
  assert.deepEqual(labels(failed.record.querySelectorAll(".dk-button")), ["Retry"]);

  setAccessRole("operator");
  try {
    const plain = (await salesCampaignPage(salesDetail())).record;
    assert.equal(plain.querySelector(".dk-record__context").textContent, "Dated campaign · Company in CRM");
    assert.deepEqual(plain.querySelectorAll(".dk-record__context a"), []);
    assert.deepEqual(plain.querySelectorAll(".dk-dl a"), []);
    assert.equal(plain.querySelectorAll("a").filter((a) => a.textContent === "Open in the Email queue").length, 0);
  } finally {
    setAccessRole("admin");
  }
});

// A synthetic content queue post: a rewritten draft for two platforms, with a score and one correction note.
function contentPost(extra = {}) {
  return {
    id: "post-1", occasionKey: "standalone:workshop", channel: "dtc-social", platforms: ["linkedin", "x"], title: "Workshop announcement",
    body: "Evaluation sets drift three weeks after launch.\n\nFree workshop on Thursday.", plannedDate: "2026-12-08", plannedTime: "10:30",
    status: "draft", version: 3, createdAt: "2026-12-01T10:00:00Z", createdBy: "writer",
    versions: [
      { n: 1, kind: "draft", at: "2026-12-01T10:00:00Z", by: "writer", body: "Join our amazing workshop!" },
      { n: 2, kind: "rewrite", at: "2026-12-02T10:00:00Z", by: "writer", body: "Evaluation sets drift three weeks after launch.\n\nFree workshop on Thursday.", note: "Less salesy" },
    ],
    changeRequest: { body: "Less salesy", revisedAt: "2026-12-02T10:00:00Z" },
    slopScore: { score: 0.12, pass: true, stale: false, band: "human-like", scoredAt: "2026-12-02T11:00:00Z" },
    typefully: { draftId: "d-1", url: "https://typefully.example.invalid/d-1" },
    corrections: [{ id: "c-1", rejectedCopy: "Join our amazing workshop!", comment: "No hype words.", createdAt: "2026-12-02T12:00:00Z", updatedAt: "2026-12-02T12:00:00Z" }],
    ...extra,
  };
}

function contentPostDetail(unit, { owner = true, ui = {} } = {}) {
  const state = { platform: {}, version: {}, diff: {}, collapsed: true, editing: null, draft: null, requesting: null, requestText: "", ...ui };
  const calls = [];
  const actions = {
    canGoBack: () => false, repaint: () => calls.push("repaint"), approve: () => calls.push("approve"), reject: () => calls.push("reject"),
    saveCorrection: () => {}, deleteCorrection: () => {}, recalculate: () => {}, setCollapsed: () => {},
  };
  const build = () => createUnitDetail(new FakeDocument(), {
    unit, occasion: { key: "standalone:workshop", kind: "event", title: "Evaluation workshop", date: "2026-12-10" }, today: "2026-12-05",
    viewer: { owner }, ui: state, actions,
  });
  return { ...build(), build, state, calls };
}

test("a content queue post leads with its state and the one decision; Reject is in the menu; the preview comes before the closed rows", async () => {
  const { body, foot } = contentPostDetail(contentPost());
  assert.equal(foot, null, "no pinned bar with a second copy of the actions");
  const order = body.children.map((node) => node.className.split(" ")[0]);
  assert.deepEqual(order, ["dk-record__head", "dk-next", "dk-record__body"]);
  assert.equal(body.querySelector(".dk-record__title"), null, "the pane head carries the post's name");
  assert.match(body.querySelector(".dk-record__context").textContent, /^Post on LinkedIn \+ X · DTC · Evaluation workshop$/);
  assert.equal(body.querySelector(".dk-record__context a").href, "/campaigns/standalone%3Aworkshop");
  assert.deepEqual(body.querySelectorAll(".dk-record__state .dk-badge").map((n) => n.textContent), ["Rewritten"]);
  assert.deepEqual(body.querySelectorAll(".dk-record__fact").map((n) => n.textContent), ["Tue 8 Dec, 10:30", "2 days before the event"]);

  // One filled button, the step's; at most two secondary; the destructive one in the menu, last.
  const filled = body.querySelectorAll(".dk-button--primary");
  assert.deepEqual(filled.map((n) => n.textContent), ["Approve"]);
  assert.ok(body.querySelector(".dk-next").contains(filled[0]));
  assert.match(body.querySelector(".dk-next__text").textContent, /Mira rewrote it: approve it, or ask again/);
  assert.equal(body.querySelector(".dk-next__meta").textContent, "You asked: Less salesy");
  assert.deepEqual(body.querySelectorAll(".dk-record__actions .dk-button--secondary").map((n) => n.textContent).filter(Boolean), ["Request changes", "Edit"]);
  const items = body.querySelectorAll(".dk-record__more .dk-menu__item");
  assert.equal(items.at(-1).textContent, "Reject…");
  assert.ok(items.at(-1).classList.contains("dk-menu__item--danger"));
  assert.equal(body.querySelector(".dk-record__actions .dk-button--danger"), null);

  // No control twice.
  const acts = body.querySelectorAll("[data-act]").map((n) => n.dataset.act);
  assert.equal(new Set(acts).size, acts.length, `each control once: ${acts.join(", ")}`);
  for (const gone of ["skip", "more"]) assert.ok(!acts.includes(gone), gone);

  // The preview first (versions and platform tabs in its head), then closed rows that say what is inside.
  const main = body.querySelector(".dk-record__main");
  assert.deepEqual(main.children.map((node) => node.className.split(" ")[0]), ["dk-record__section", "dk-disclosures"]);
  const head = main.querySelector(".dk-record__section-head");
  assert.equal(head.querySelector(".dk-record__section-title").textContent, "Preview");
  assert.deepEqual(head.querySelectorAll(".promo-vrail__n").map((n) => n.textContent), ["2", "1"]);
  assert.deepEqual(head.querySelectorAll(".promo-desk__tab").map((n) => n.getAttribute("aria-label")), ["LinkedIn", "X"]);
  assert.ok(main.querySelector(".dk-record__section .promo-stage"));
  const rows = main.querySelectorAll(".dk-disclosure");
  assert.deepEqual(rows.map((row) => [row.querySelector(".dk-disclosure__title").textContent, row.querySelector(".dk-disclosure__meta").textContent, row.open]), [
    ["Slop score", "0.12 · passes", false],
    ["Corrections", "1 note on rejected copy", false],
    ["Details", "Typefully", false],
  ]);
  // The state word and the planned time are said once.
  assert.equal(body.textContent.split("Rewritten").length - 1, 1);
  assert.equal(body.textContent.split("10:30").length - 1, 1);
});

test("a content queue post's step follows its state", () => {
  const step = (extra, options) => postStep(contentPost({ changeRequest: undefined, ...extra }), { owner: true, ...options });
  assert.deepEqual(step({}), { text: "Approve it, or ask for changes", meta: "", idle: false, act: "approve", filled: true });
  assert.equal(step({}, { group: [1, 2, 3] }).text, "Approve all 3 posts, or ask for changes");
  assert.deepEqual(step({}, { owner: false }), { text: "Waiting for the owner's review", meta: "", idle: true, act: "", filled: false });
  assert.equal(step({ body: "" }).text, "Mira hasn't written this yet");
  assert.deepEqual(step({ blockedBy: "Editor" }), { text: "Blocked: Editor", meta: "Approving it clears the blocker", idle: false, act: "approve", filled: true });
  assert.deepEqual(step({ status: "changes-requested", changeRequest: { body: "Shorter" } }), {
    text: "Mira rewrites it on her next run", meta: "You asked: Shorter", idle: false, act: "reopen", filled: false,
  });
  assert.equal(step({ status: "approved" }).idle, true);
  assert.equal(step({ status: "approved", queueHold: "approval not verified" }).text, "Not in the scheduling queue: approval not verified");
  assert.equal(step({ status: "scheduled" }).meta, "Changing it withdraws the approval");
  assert.deepEqual(step({ status: "rejected" }), { text: "Nothing left to do: it will not go out", meta: "", idle: true, act: "reopen", filled: false });
  assert.equal(step({ status: "published" }, { published: "https://example.invalid/p/1" }).act, "open");
  assert.equal(step({ status: "published" }).act, "");
  assert.equal(step({}, { video: true, media: false }).text, "Attach the video, then approve it");
});

test("a content queue post's forms take the step's place: Reject confirms with the danger button, a composer or editor leaves one filled button", async () => {
  const rejecting = contentPostDetail(contentPost());
  await rejecting.body.querySelector('[data-act="reject"]').click();
  assert.deepEqual(rejecting.calls, ["repaint"]);
  const asked = rejecting.build().body;
  const form = asked.querySelector('.dk-next[data-form="reject"]');
  assert.deepEqual(form.querySelectorAll("button").map((n) => [n.textContent, n.className]), [
    ["Reject post", "dk-button dk-button--danger"],
    ["Keep", "dk-button dk-button--secondary"],
  ]);
  assert.equal(asked.querySelector(".dk-button--primary"), null);
  await form.querySelector('[data-act="keep"]').click();
  assert.equal(rejecting.state.rejecting, null);

  for (const ui of [{ requesting: "post-1" }, { editing: "post-1" }]) {
    const open = contentPostDetail(contentPost(), { ui });
    assert.equal(open.body.querySelector(".dk-next"), null);
    assert.equal(open.body.querySelector(".dk-record__actions"), null);
    assert.equal(open.body.querySelectorAll(".dk-button--primary").length + open.foot.querySelectorAll(".dk-button--primary").length, 1);
  }
  // While editing, the closed rows step aside too: the form is the screen.
  assert.equal(contentPostDetail(contentPost(), { ui: { editing: "post-1" } }).body.querySelector(".dk-disclosures"), null);
});

test("the Template record in the detail pane: one filled button, the cards to update as the step, steps before closed rows", async () => {
  globalThis.document = new FakeDocument(new FakeElement("main"));
  const { createTemplateRecord, templateStatus } = await import("../src/surfaces/tasks/template-record.js");
  const template = {
    id: "tpl-1", name: "Podcast episode", type: "podcast-episode", triggerType: "manual", origin: "git", pinned: true,
    version: 3, updatedAt: "2026-12-12T09:00:00Z", ownerRole: "community-manager", tags: ["podcast"],
    sourcePath: "workflow-templates/podcast-episode.yaml", sourceRevision: "0123456789abcdef0123",
    cardLinkDefinitions: [{ name: "Recording" }], references: [{ name: "Guest playbook", url: "https://example.test/playbook" }],
    taskDefinitions: [{ refId: "record", description: "Record the conversation", offsetDays: 0 }],
  };
  const cards = [
    { id: "card-1", title: "Agents for ad-hoc analysis", openTaskCount: 2 },
    { id: "card-2", title: "Data contracts two years in", openTaskCount: 4 },
  ];
  const calls = [];
  let view = {};
  const { renderRecord } = createTemplateRecord({
    actions: new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) }),
    countLabel: (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`,
    getView: () => view,
    humanize: (value) => String(value || "").replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()),
    relativeDayLabel: () => "yesterday",
    renderHonestState: (title) => block("empty", title),
    renderTemplateStep: (_, step) => block("step", step.description),
    templateFacts: () => ({ steps: 1, cards, behind: 1, lastUsed: "2026-12-17", isBehind: (card) => card.id === "card-1" }),
    triggerLabel: () => "Manual",
  });

  const record = renderRecord(template);
  const head = record.querySelector(".dk-record__head");
  // The pane head carries the name: the record starts at its context line.
  assert.equal(head.querySelector(".dk-record__title"), null);
  assert.equal(head.querySelector(".dk-record__context").textContent, "Manual template · Authored in Git");
  assert.deepEqual(head.querySelectorAll(".dk-badge").map((badge) => badge.textContent), ["Edited in DataOps"]);
  assert.deepEqual(head.querySelectorAll(".dk-record__fact").map((fact) => fact.textContent), ["1 step", "2 live cards", "Changed 12 Dec"]);
  // One filled button; Edit is the one secondary; Reset is destructive, in More.
  assert.deepEqual(record.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Start card"]);
  assert.deepEqual(
    head.querySelectorAll(".dk-record__actions .dk-button--secondary").map((control) => control.textContent || control.getAttribute("aria-label")),
    ["Edit definition", "More actions"],
  );
  assert.deepEqual(head.querySelectorAll(".dk-menu__item--danger").map((item) => item.textContent), ["Reset to the Git version…"]);
  assert.equal(record.querySelectorAll(".dk-button--danger").length, 0);
  // The step is said once and its control is secondary.
  const next = record.querySelector(".dk-next");
  assert.equal(next.querySelector(".dk-next__text").textContent, "1 card is behind this template");
  assert.deepEqual(next.querySelectorAll(".dk-button").map((control) => control.className), ["dk-button dk-button--secondary"]);
  assert.equal(record.textContent.split("behind this template").length - 1, 1);
  // Contents before reference material; the live cards are links by name.
  assert.deepEqual(record.querySelectorAll(".dk-record__section-title").map((title) => title.textContent), ["Steps", "Live cards"]);
  assert.deepEqual(record.querySelectorAll(".runtime-template-live-cards a").map((link) => [link.textContent, link.href]), [
    ["Agents for ad-hoc analysis", "/cards?cardId=card-1"], ["Data contracts two years in", "/cards?cardId=card-2"],
  ]);
  // Closed rows say what is inside; nothing is an empty row; no id as text.
  const rows = record.querySelectorAll(".dk-disclosure");
  assert.ok(rows.every((row) => !row.open));
  assert.deepEqual(
    rows.map((row) => [row.querySelector(".dk-disclosure__title").textContent, row.querySelector(".dk-disclosure__meta").textContent]),
    [["Process documents", "1 document"], ["Details", "Podcast episode · 1 card link"], ["Source", "Git, edited in DataOps"]],
  );
  assert.ok(record.querySelectorAll("dd").every((value) => value.textContent.trim()), "no blank fact");
  assert.doesNotMatch(record.textContent, /tpl-1|card-1|https?:\/\/|community-manager/);
  for (const once of ["Authored in Git", "2 live cards", "Changed 12 Dec", "Edited in DataOps"]) {
    assert.equal(record.textContent.split(once).length - 1, 1, `${once} appears once`);
  }

  // Editing takes the step's place and holds the screen's one filled button.
  view = { editing: true };
  const editing = renderRecord(template);
  assert.equal(editing.querySelector(".dk-next"), null);
  assert.deepEqual(editing.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Save definition"]);
  assert.equal(editing.querySelector(".dk-record__actions"), null);
  assert.doesNotMatch(editing.querySelector("textarea").value, /"version"|"pinned"|"sourcePath"/);

  // A started review happens in the band; Apply stays secondary beside Start card.
  view = { batchReview: { templateId: "tpl-1", selectedIds: ["card-1"], results: [
    { cardId: "card-1", status: "ready", preview: { state: "update-available", targetTemplateVersion: 3, counts: { added: 1 } } },
    { cardId: "card-2", status: "ready", preview: { state: "current" } },
  ] } };
  const reviewing = renderRecord(template);
  assert.deepEqual(reviewing.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Start card"]);
  assert.deepEqual(reviewing.querySelector(".dk-next").querySelectorAll(".dk-button").map((control) => control.textContent), ["Apply 1 selected card", "Cancel batch review"]);
  assert.deepEqual(reviewing.querySelectorAll("input").map((input) => [input.checked, input.disabled]), [[true, false], [false, true]]);

  // A template nobody edited and nobody uses: no badge, nothing to reset, an idle band.
  view = {};
  assert.equal(templateStatus({ status: "active" }), null);
  assert.deepEqual(templateStatus({ status: "review-due" }), { label: "Review due", tone: "warning" });
});

test("a library document and a signing request are sibling records in their dialogs", () => {
  const doc = new FakeDocument(new FakeElement("main"));
  const offered = () => true;
  const item = {
    id: "d1", title: "Synthetic certificate", filename: "certificate.pdf", contentType: "application/pdf", dossier: "azav", docType: "certificate",
    lifecycle: "long-lived", sizeBytes: 2048, sha256: "a".repeat(64), createdAt: "2026-11-01T10:00:00.000Z", tags: ["audit"],
    storagePath: "library/x/certificate.pdf", sourceTaskId: "task-1",
  };
  const library = composeLibraryRecord(item, { documentRef: doc, canOffer: offered, source: { kind: "task", id: "task-1", name: "File the certificate" } });
  // The dialog head carries the name: the record starts at its context line.
  assert.equal(library.querySelector(".dk-record__title"), null);
  assert.equal(library.querySelector(".dk-record__back"), null);
  assert.equal(library.querySelector(".dk-record__context").textContent, "Certificate · Azav dossier");
  assert.equal(library.querySelector(".dk-record__context").querySelector("a").href, "/documents?dossier=azav");
  assert.deepEqual(library.querySelectorAll(".dk-badge").map((badge) => [badge.className, badge.textContent]), [["dk-badge dk-badge--success", "Filed"]]);
  assert.deepEqual(library.querySelectorAll(".dk-record__fact").map((fact) => fact.textContent), ["Stored 1 Nov 2026", "Long-lived", "2 KB"]);
  // One filled button, two secondary, the rest in More with the destructive one last.
  assert.deepEqual(library.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Download"]);
  const libraryActions = library.querySelector(".dk-record__actions");
  assert.deepEqual(libraryActions.querySelectorAll(".dk-button--secondary").map((control) => control.textContent || control.getAttribute("aria-label")), ["Preview", "Edit", "More actions"]);
  assert.deepEqual(library.querySelectorAll(".dk-menu__item").map((entry) => entry.textContent), ["Verify file", "Archive…"]);
  assert.deepEqual(library.querySelectorAll(".dk-menu__item--danger").map((entry) => entry.textContent), ["Archive…"]);
  assert.equal(library.querySelectorAll(".dk-button--danger").length, 0);
  assert.equal(library.querySelector(".dk-next"), null, "a filed document has no next step");
  assert.deepEqual(library.querySelectorAll("dt").map((term) => term.textContent), ["File", "Tags", "Filed from", "Fingerprint"]);
  assert.equal(findLink(library, "File the certificate").href, "/tasks?taskId=task-1");
  // The fingerprint is shortened, with a Copy control; no storage key, id or enum value shows.
  assert.equal(library.querySelector(".documents-copy").querySelector(".dk-mono").textContent, "aaaaaaaaaaaa…");
  assert.equal(library.querySelector(".documents-copy").querySelector("button").textContent, "Copy");
  assert.doesNotMatch(library.textContent, /library\/x|task-1|long-lived|sha256|d1/);
  for (const once of ["Certificate", "1 Nov 2026", "Long-lived", "2 KB", "certificate.pdf", "Download", "Preview"]) {
    assert.equal(library.textContent.split(once).length - 1, 1, `${once} appears once`);
  }

  // An archived document: Restore is the step and the one filled button.
  const archived = composeLibraryRecord({ ...item, archivedAt: "2026-11-05T10:00:00.000Z", archivedReason: "Replaced" }, { documentRef: doc, canOffer: offered });
  assert.deepEqual(archived.querySelectorAll(".dk-badge").map((badge) => [badge.className, badge.textContent]), [["dk-badge", "Archived"]]);
  assert.deepEqual(archived.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Restore"]);
  assert.ok(archived.querySelector(".dk-button--primary").closest(".dk-next"));
  assert.equal(archived.querySelector(".dk-next__meta").textContent, "Taken out 5 Nov 2026 · Replaced");
  assert.deepEqual(archived.querySelectorAll(".dk-menu__item").map((entry) => entry.textContent), ["Edit", "Verify file"]);
  assert.equal(archived.textContent.split("Archived").length - 1, 1);

  // A signing request waiting on its second signer.
  const now = Date.parse("2026-11-10T00:00:00.000Z");
  const contract = {
    id: "c1", status: "viewed", sentAt: "2026-11-02T09:00:00.000Z", viewedAt: "2026-11-03T09:00:00.000Z", createdAt: "2026-11-02T08:00:00.000Z",
    parent: { kind: "organization", id: "org-1", name: "Northwind Labs" },
    document: { title: "Synthetic release form", filename: "release.pdf", pages: 2, sizeBytes: 4096, sha256: "b".repeat(64) },
    signers: [
      { role: "external-2", name: "Tomas Example", email: "tomas@example.test", order: 1, tokenExpiresAt: "2026-11-16T09:00:00.000Z", emailDeliveryState: "sent", emailSentAt: "2026-11-03T10:00:00.000Z" },
      { role: "external", name: "Priya Example", email: "priya@example.test", order: 0, signedAt: "2026-11-03T09:30:00.000Z" },
    ],
  };
  const historyBody = doc.createElement("div");
  const waiting = composeSigningRecord(contract, { documentRef: doc, canOffer: offered, now, history: { body: historyBody } });
  assert.equal(waiting.querySelector(".dk-record__context").textContent, "Signing request · Northwind Labs");
  assert.equal(waiting.querySelector(".dk-record__context").querySelector("a").href, "/sponsors/companies/org-1");
  assert.deepEqual(waiting.querySelectorAll(".dk-badge").map((badge) => [badge.className, badge.textContent]), [["dk-badge dk-badge--info", "Awaiting signature"]]);
  assert.deepEqual(waiting.querySelectorAll(".dk-record__fact").map((fact) => fact.textContent), ["Sent 2 Nov 2026", "1 of 2 signed"]);
  // The step is said once, with the screen's one filled button.
  assert.equal(waiting.querySelector(".dk-next__text").textContent, "Waiting for Tomas Example to sign");
  assert.equal(waiting.querySelector(".dk-next__meta").textContent, "Link expires 16 Nov 2026");
  assert.deepEqual(waiting.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Send reminder"]);
  assert.ok(waiting.querySelector(".dk-button--primary").closest(".dk-next"));
  assert.deepEqual(waiting.querySelector(".dk-record__actions").querySelectorAll(".dk-button").map((control) => control.textContent), ["Open PDF"]);
  assert.equal(waiting.textContent.split("Waiting for").length - 1, 1);
  assert.equal(waiting.textContent.split("1 of 2 signed").length - 1, 1);
  // Signers in signing order, before the reference material: name, role, state, day in mono.
  assert.deepEqual(waiting.querySelectorAll(".documents-signers__row").map((row) => row.children.map((cell) => cell.textContent)), [
    ["Priya Examplepriya@example.test", "Signer 1", "Signed", "3 Nov 2026"],
    ["Tomas Exampletomas@example.test", "Signer 2", "Link emailed", "3 Nov 2026"],
  ]);
  assert.ok(waiting.querySelectorAll(".documents-signers__date").every((cell) => cell.classList.contains("dk-mono")));
  assert.deepEqual(waiting.querySelectorAll(".dk-record__section-title").map((title) => title.textContent), ["Signers", "Details"]);
  assert.deepEqual(waiting.querySelectorAll("dt").map((term) => term.textContent), ["File"]);
  assert.equal(waiting.querySelector("dd").textContent, "release.pdf · 2 pages · 4 KB");
  // History is the one closed row and says what is inside.
  const rows = waiting.querySelectorAll(".dk-disclosure");
  assert.equal(rows.length, 1);
  assert.ok(!rows[0].open);
  assert.equal(rows[0].querySelector(".dk-disclosure__title").textContent, "History");
  assert.equal(rows[0].querySelector(".dk-disclosure__meta").textContent, "Last: opened, 3 Nov 2026");
  assert.doesNotMatch(waiting.textContent, /external|org-1|c1\b|viewed|sha256|bbbb/);

  // The same request once its link ran out, and before it was sent.
  assert.equal(signingState(contract, Date.parse("2026-12-01T00:00:00.000Z")), "expired");
  const expired = composeSigningRecord(contract, { documentRef: doc, canOffer: offered, now: Date.parse("2026-12-01T00:00:00.000Z"), history: { body: doc.createElement("div") } });
  assert.equal(expired.querySelector(".dk-badge").textContent, "Link expired");
  assert.equal(expired.querySelector(".dk-next__text").textContent, "Tomas Example’s signing link expired");
  assert.deepEqual(expired.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Send a new link"]);
  const draft = composeSigningRecord({ ...contract, status: "draft", sentAt: undefined, signers: contract.signers.map((signer) => ({ ...signer, signedAt: undefined })) }, { documentRef: doc, canOffer: offered, now, history: { body: doc.createElement("div") } });
  assert.equal(draft.querySelector(".dk-badge").textContent, "Draft");
  assert.deepEqual(draft.querySelectorAll(".dk-button--primary").map((control) => control.textContent), ["Send for signature"]);

  // Signed: the signed copy is the one filled button; filing it is the step, a secondary control.
  const signedContract = { ...contract, status: "signed", signedAt: "2026-11-04T09:00:00.000Z", signedPdf: { sha256: "c".repeat(64) }, signers: contract.signers.map((signer) => ({ ...signer, signedAt: "2026-11-04T09:00:00.000Z" })) };
  const signed = composeSigningRecord(signedContract, { documentRef: doc, canOffer: offered, now, history: { body: doc.createElement("div") } });
  assert.deepEqual(signed.querySelectorAll(".dk-badge").map((badge) => [badge.className, badge.textContent]), [["dk-badge dk-badge--success", "Signed"]]);
  assert.deepEqual(signed.querySelectorAll(".dk-record__fact").map((fact) => fact.textContent), ["4 Nov 2026"]);
  const download = signed.querySelectorAll(".dk-button--primary");
  assert.deepEqual(download.map((control) => control.textContent), ["Download signed copy"]);
  assert.equal(download[0].getAttribute("href"), "/api/contracts/c1/pdf?which=signed");
  assert.equal(download[0].getAttribute("target"), "_blank");
  assert.deepEqual(signed.querySelector(".dk-next").querySelectorAll(".dk-button").map((control) => control.className), ["dk-button dk-button--secondary"]);
  assert.equal(signed.querySelector(".dk-next").querySelector(".dk-button").textContent, "Save to library");
  assert.deepEqual(signed.querySelectorAll(".dk-menu__item").map((entry) => entry.textContent), ["Verify signed copy", "Open the original PDF"]);
  assert.deepEqual(signed.querySelectorAll("dt").map((term) => term.textContent), ["File", "Signed copy fingerprint"]);
  // Once filed, the band is idle and names the library record as a link.
  const filed = composeSigningRecord(signedContract, { documentRef: doc, canOffer: offered, now, filed: { id: "d9" }, history: { body: doc.createElement("div") } });
  assert.ok(filed.querySelector(".dk-next").classList.contains("dk-next--idle"));
  assert.equal(filed.querySelector(".dk-next").querySelector("a").getAttribute("href"), "/documents?document=d9");
  assert.equal(filed.querySelector(".dk-next").querySelector("a").textContent, "Open library record");

  // Declined: nothing is due, and the record says so in the same place.
  const declined = composeSigningRecord({ ...contract, status: "declined", declinedAt: "2026-11-05T09:00:00.000Z", signers: [{ ...contract.signers[1], signedAt: undefined, declinedAt: "2026-11-05T09:00:00.000Z" }] }, { documentRef: doc, canOffer: offered, now, history: { body: doc.createElement("div") } });
  assert.deepEqual(declined.querySelectorAll(".dk-badge").map((badge) => [badge.className, badge.textContent]), [["dk-badge dk-badge--danger", "Declined"]]);
  assert.ok(declined.querySelector(".dk-next").classList.contains("dk-next--idle"));
  assert.equal(declined.querySelector(".dk-next__text").textContent, "Nothing is due: this request is closed");
  assert.deepEqual(declined.querySelectorAll(".documents-signers__row").map((row) => row.children[2].textContent), ["Declined"]);
  assert.equal(declined.querySelectorAll(".dk-button--primary").length, 0);

  // An account that cannot open the parent's area reads its name as plain text.
  const closed = composeSigningRecord(contract, { documentRef: doc, canOffer: () => false, now, history: { body: doc.createElement("div") } });
  assert.equal(closed.querySelector(".dk-record__context").textContent, "Signing request · Northwind Labs");
  assert.equal(closed.querySelector(".dk-record__context").querySelector("a"), null);

  // History speaks in plain words, never in action names.
  assert.equal(historyLabel({ action: "link-reminted", role: "external-2" }, contract), "New signing link created for Tomas Example");
  assert.equal(historyLabel({ action: "signed", recipient: "priya@example.test" }, contract), "Signed by Priya Example");
  assert.equal(historyLabel({ action: "tamper-detected" }, contract), "Signed copy checked: it no longer matches");
  assert.equal(historyLabel({ action: "some_new-step" }, contract), "Some new step");
});

function findLink(root, text) {
  return root.querySelectorAll("a").find((link) => link.textContent === text);
}

test("the bookkeeping transaction dialog is a record: one state, the amount once, one filled button, closed rows with meta", async () => {
  const { bookkeepingTransactionDialogMarkup, bookkeepingTransactionSummaryMarkup } =
    await import("../src/surfaces/finance/bookkeeping-transaction-dialog.js");
  const count = (markup, pattern) => (markup.match(pattern) || []).length;
  const transaction = {
    id: "tx-1", entryType: "expense", counterparty: "Example Hosting", description: "Managed database", amount: "18.50",
    currency: "EUR", transactionDate: "2024-08-12", category: "Software",
  };
  const suggestions = { documents: [{ id: "doc-2", documentType: "receipt", reasons: ["same amount"] }, { id: "doc-3", documentType: "invoice" }] };
  const options = { transaction, suggestions, accountName: "Finom", editableWhat: true, escape: escapeHtml, formatAmount: (value) => `€${Number(value).toFixed(2)}` };
  const statementLink = { accountLabel: "Finom", statementPeriod: "2024-08", line: { date: "2024-08-12", amount: "-18.50", currency: "EUR" } };

  // Done: nothing filled, the statement line and further suggestions closed and named.
  const done = bookkeepingTransactionSummaryMarkup({ ...options, invoices: [{ id: "doc-1", originalFilename: "hosting.pdf" }], statementLink });
  assert.equal(count(done, /class="dk-badge/g), 1);
  assert.equal(count(done, /class="dk-record__fact/g), 3);
  assert.equal(count(done, /dk-button--primary/g), 0);
  assert.equal(count(done, /class="dk-next[ "]/g), 1);
  assert.equal(count(done, /<details class="dk-disclosure"/g), 2);
  assert.equal(count(done, /<details[^>]* open/g), 0);
  assert.equal(count(done, /class="dk-disclosure__meta"/g), 2);
  assert.ok(done.indexOf("data-tx-invoices") < done.indexOf("Details") && done.indexOf("Details") < done.indexOf("dk-disclosures"),
    "what the record contains comes before its facts, and closed rows last");
  assert.doesNotMatch(done, /Reject|Delete|Void|dk-record__more/, "the dialog has no destructive action to place");

  // To do: the one filled button is the first suggestion's Attach; the statement match stays secondary.
  const todo = bookkeepingTransactionSummaryMarkup({
    ...options, invoices: [],
    statementCandidates: [{ bankKey: "k1", line: { date: "2024-08-12", amount: "-18.50", currency: "EUR" } }],
  });
  assert.equal(count(todo, /dk-button--primary/g), 1);
  assert.equal(count(todo, /18\.50/g), 2, "the transaction's amount once, and the candidate line's own");
  assert.equal(count(todo, /data-tx-amount/g), 1);

  // The dialog head carries the title; the record has none.
  const dialog = bookkeepingTransactionDialogMarkup({ title: "Example Hosting", content: done, escape: escapeHtml });
  assert.equal(count(dialog, /Example Hosting/g), 1);
});

// What every string-built record on the shared layout must hold.
function assertRecordRules(markup, { primary, secondary, menu, sections, closed }) {
  const head = markup.slice(0, markup.indexOf("</header>"));
  const labels = (text, pattern) => [...text.matchAll(pattern)].map((match) => match[1].trim());
  assert.deepEqual(labels(markup, /dk-button--primary"[^>]*>([^<]+)</g), primary, "one filled button");
  assert.deepEqual(labels(head, /class="dk-button dk-button--secondary"[^>]*>([^<]+)</g), secondary, "at most two secondary buttons");
  assert.ok(secondary.length <= 2);
  assert.deepEqual(labels(head, /role="menuitem"[^>]*>([^<]+)</g), menu);
  // Destructive actions sit in the More menu only, last.
  const danger = labels(markup, /dk-menu__item--danger"[^>]*>([^<]+)</g);
  assert.deepEqual(danger, menu.filter((label) => label.endsWith("…")));
  assert.ok(!/dk-button[^"]*--danger/.test(markup));
  assert.deepEqual(labels(markup, /dk-record__section-title">([^<]+)</g), sections);
  // Secondary material is closed and each closed row says what is inside.
  assert.deepEqual(labels(markup, /dk-disclosure__title">([^<]+)</g), closed);
  assert.equal(markup.split("dk-disclosure__meta").length - 1, closed.length);
  assert.ok(!/<details[^>]* open/.test(markup));
  assert.equal(markup.split('class="dk-next').length - 1 >= 1, true);
  assert.ok(markup.indexOf("dk-next") < markup.indexOf("dk-record__body"), "the step comes before the contents");
}

test("a tuition agreement is a page record: the step's button is the one filled button, Cancel is in the menu", () => {
  const markup = tuitionRecordMarkup({
    id: "t-1", version: 1, studentName: "Ada Example", title: "Bootcamp: instalment 1 of 3", trigger: "Due on enrolment",
    status: "invoiced", amount: "1200.00", currency: "EUR", dueOn: "2026-12-27", notes: "Pays by transfer.",
    createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-02T10:00:00Z",
    evidence: [{ sourceKind: "HISTORY", record: { note: "Imported from the earlier billing sheet" } }],
  }, { escapeHtml, today: "2026-12-18", tasks: [{ id: "task-1", description: "Send the invoice", status: "todo", date: "2026-12-20" }] });
  assertRecordRules(markup, {
    primary: ["Mark settled"],
    secondary: ["Edit"],
    menu: ["Mark conditional", "Mark due", "Cancel agreement…"],
    sections: ["Details", "Notes", "Tasks"],
    closed: ["Original records"],
  });
  assert.match(markup, /class="dk-record__back" href="\/bookkeeping\?view=tuition"/);
  for (const once of ["1,200.00 EUR", "27 Dec 2026", "Ada Example", "Invoiced<"]) assert.equal(markup.split(once).length - 1, 1, once);
  assert.doesNotMatch(markup, /t-1"?<|HISTORY/);
});

test("a forwarded invoice is a page record: Verify in the Next band, Open PDF beside it, Reject in the menu", () => {
  const markup = invoiceRecordMarkup({
    id: "a".repeat(64), revision: 1, status: "pending", missingEvidence: [], duplicateInvoiceIds: [], publicationStatus: "not-confirmed",
    fields: {
      counterparty: "Example Hosting", description: "Cloud hosting", invoiceNumber: "INV-1", transactionDate: "2026-12-01", amount: "1190.00",
      currency: "EUR", paidDate: "2026-12-03", amountEur: "1190.00", paymentEvidence: "Bank line", accountContext: "Business account", archiveRequired: true,
    },
    extraction: { method: "deterministic-text", evidence: ["Total on page 1"], issues: [] },
    source: { intakeItemIds: ["intake-1"], artifactId: "artifact-1", checksum: "f".repeat(64) },
    destinations: { dropbox: { state: "pending", operationId: "op-1" }, sheets: { state: "pending", operationId: "op-2" } },
    audit: [{ action: "staged", actor: "email-intake", at: "2026-12-01T08:00:00Z", revision: 1 }],
  }, escapeHtml);
  assertRecordRules(markup, {
    primary: ["Verify and publish"],
    secondary: ["Open PDF"],
    menu: ["Re-read values from the PDF", "Reject invoice…"],
    sections: ["Invoice", "Payment"],
    closed: ["Tax and EUR estimate", "Classification and archive", "Publication", "What was read from the PDF", "History"],
  });
  // A page: the way back names where it goes, and the provider is the title.
  assert.match(markup, /<a class="dk-record__back" href="\/bookkeeping" data-invoice-back>[\s\S]*?<span>Bookkeeping<\/span>/);
  assert.match(markup, /<h1 class="dk-record__title"[^>]*>Example Hosting<\/h1>/);
  assert.equal(markup.split("1,190.00 EUR").length - 1, 1);
  assert.doesNotMatch(markup, /intake-1|artifact-1|op-1|f{64}/);
});

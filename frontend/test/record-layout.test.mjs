import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { createDisclosureMemory, hasRoomForAside, namedLink, recordLayout, recordSkeletonMarkup } from "../src/core/record.js";
import { composeCardRecord, linksSummary, materialsSummary, tasksSummary } from "../src/surfaces/work-detail/card-layout.js";
import { completionStepText, composeTaskRecord, historySummary, taskStatusBadges } from "../src/surfaces/work-detail/task-layout.js";
import { createSponsorNewsletters } from "../src/surfaces/finance/sponsor-newsletters.js";
import { FakeDocument, FakeElement } from "./support/fake-dom.mjs";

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
    escapeHtml: (value) => String(value).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])),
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

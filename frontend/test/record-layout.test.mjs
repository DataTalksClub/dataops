import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import { createDisclosureMemory, hasRoomForAside, namedLink, recordLayout, recordSkeletonMarkup } from "../src/core/record.js";
import { composeCardRecord, linksSummary, materialsSummary, tasksSummary } from "../src/surfaces/work-detail/card-layout.js";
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

import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument } from "./support/fake-dom.mjs";
import { formatRequestBody, quoteChipText } from "../src/surfaces/promotion-comments.js";
import { createUnitDetail } from "../src/surfaces/promotion-unit-card.js";

test("the request body quotes each selection with its note under it, then the general note", () => {
  const body = formatRequestBody(
    [
      { text: "My first prompt for a new project", note: "Too casual for the opener" },
      { text: "Line one\n\nline two", note: "" },
    ],
    "  Also shorter overall.  ",
  );
  assert.equal(body, "> My first prompt for a new project\nToo casual for the opener\n\n> Line one\n>\n> line two\n\nAlso shorter overall.");
  assert.equal(formatRequestBody([], "Just a note"), "Just a note");
  assert.equal(formatRequestBody([{ text: "  ", note: "x" }], ""), "");
});

test("a quote chip shows the start of the quote in curly quotes", () => {
  assert.equal(quoteChipText("short"), "“short”");
  assert.equal(quoteChipText("My first prompt for a new project is always the same thing", 30), "“My first prompt for a new…”");
  assert.equal(quoteChipText("a\n  b"), "“a b”");
});

const unit = (extra = {}) => ({
  id: "u-1",
  channel: "alexey-social",
  title: "Post",
  body: "My first prompt for a new project is always the same.",
  plannedDate: "2026-12-08",
  status: "draft",
  version: 4,
  versions: [],
  ...extra,
});

function setup(state = {}) {
  const calls = [];
  const ui = { platform: {}, version: {}, diff: {}, collapsed: true, editing: null, draft: null, requesting: null, requestText: "", ...state };
  const render = (u = unit()) => {
    const actions = new Proxy({}, { get: (_, name) => (...args) => calls.push([name, ...args]) });
    return createUnitDetail(new FakeDocument(), { unit: u, viewer: { owner: true }, ui, actions });
  };
  return { ui, calls, render };
}

test("quotes sit in the composer as removable chips, each with its own note, and send as one body", async () => {
  const { ui, calls, render } = setup();
  render(); // binds the quotes to this post, platform and version
  ui.quotes.push({ block: 0, start: 0, end: 15, text: "My first prompt", note: "" });
  ui.quotes.push({ block: 0, start: 32, end: 39, text: "is always", note: "" });
  ui.requesting = "u-1";
  ui.focusQuote = true;
  const { foot } = render();
  const chips = foot.querySelectorAll(".promo-desk__qchip");
  assert.deepEqual(chips.map((chip) => chip.querySelector(".promo-desk__qtext").textContent), ["“My first prompt”", "“is always”"]);
  assert.equal(foot.querySelector(".promo-desk__ask").placeholder, "Anything else for Mira?");

  // Nothing to send yet: no note anywhere.
  await foot.querySelector('[data-act="send-request"]').click();
  assert.equal(calls.filter((call) => call[0] === "requestChanges").length, 0);

  const notes = foot.querySelectorAll(".promo-desk__qnote");
  notes[0].value = "Start with the result instead";
  await notes[0].dispatch("input");
  await foot.querySelector('[data-act="send-request"]').click();
  assert.equal(calls.at(-1)[0], "requestChanges");
  assert.equal(calls.at(-1)[2], "> My first prompt\nStart with the result instead\n\n> is always");

  // × removes that quote only.
  await chips[1].querySelector('[data-act="remove-quote"]').click();
  assert.deepEqual(ui.quotes.map((quote) => quote.text), ["My first prompt"]);
  assert.equal(calls.at(-1)[0], "repaint");
});

test("switching platform or version drops the pending quotes; Esc cancels the composer", async () => {
  const { ui, render } = setup();
  render();
  ui.quotes.push({ block: 0, start: 0, end: 2, text: "My", note: "n" });
  ui.requesting = "u-1";
  render();
  assert.equal(ui.quotes.length, 1);
  ui.platform["u-1"] = "x";
  render();
  assert.equal(ui.quotes.length, 0);

  const versions = [{ n: 1, kind: "draft", body: "My old copy" }, { n: 2, kind: "rewrite", body: unit().body }];
  render(unit({ versions }));
  ui.quotes.push({ block: 0, start: 0, end: 2, text: "My", note: "n" });
  render(unit({ versions }));
  assert.equal(ui.quotes.length, 1);
  ui.version["u-1"] = 1;
  render(unit({ versions }));
  assert.equal(ui.quotes.length, 0);

  ui.quotes.push({ block: 0, start: 0, end: 2, text: "My", note: "n" });
  const { foot } = render(unit({ versions }));
  await foot.querySelector(".promo-desk__ask").dispatch("keydown", { key: "Escape" });
  assert.equal(ui.requesting, null);
  assert.deepEqual(ui.quotes, []);
});

test("Enter sends the request chat style; Shift+Enter is a new line", async () => {
  const { ui, calls, render } = setup({ requesting: "u-1" });
  let { foot } = render();
  const text = foot.querySelector(".promo-desk__ask");
  assert.equal(text.title, "Enter to send, Shift+Enter for a new line");
  text.value = "Shorter, please";
  await text.dispatch("keydown", { key: "Enter", shiftKey: true });
  assert.equal(calls.filter((call) => call[0] === "requestChanges").length, 0);
  await text.dispatch("keydown", { key: "Enter" });
  assert.deepEqual(calls.at(-1).slice(0, 1).concat(calls.at(-1).slice(2)), ["requestChanges", "Shorter, please"]);

  ui.quotes.push({ block: 0, start: 0, end: 2, text: "My", note: "" });
  ({ foot } = render());
  const note = foot.querySelector(".promo-desk__qnote");
  note.value = "Cut it";
  await note.dispatch("input");
  await note.dispatch("keydown", { key: "Enter" });
  assert.equal(calls.at(-1)[2], "> My\nCut it");
});

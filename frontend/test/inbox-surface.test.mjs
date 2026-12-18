import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { createInboxSurface, inboxDate, inboxStatusBadges, provenanceFacts } from "../src/surfaces/inbox.js";
import { FakeDocument, FakeElement, findByText, nextTicks } from "./support/fake-dom.mjs";

function harness(request, params = "") {
  const root = new FakeElement("main");
  const documentRef = new FakeDocument(root);
  const badge = new FakeElement("span");
  badge.id = "inbox-nav-count";
  documentRef.elementsById = { "inbox-nav-count": badge };
  const originalQuery = documentRef.querySelector.bind(documentRef);
  documentRef.querySelector = (selector) => (selector === "#inbox-nav-count" ? badge : originalQuery(selector));
  let route = { view: "inbox", params: new URLSearchParams(params) };
  const navigations = [];
  const surface = createInboxSurface({
    apiUrl: (path) => path,
    documentList: root,
    documentRef,
    getActiveWorkspaceRoute: () => route,
    navigateCanonicalWorkspace: (path, next) => navigations.push([path, next]),
    request,
    setRouteTitle: () => {},
    workApiUrl: (path, query = {}) => {
      const search = new URLSearchParams();
      for (const [key, value] of Object.entries(query)) {
        if (value !== "" && value !== undefined) search.set(key, String(value));
      }
      return `${path}${search.toString() ? `?${search}` : ""}`;
    },
  });
  return { root, badge, documentRef, surface, navigations, setRoute: (next = "") => { route = { view: "inbox", params: new URLSearchParams(next) }; } };
}

describe("inbox surface", () => {
  test("shows the unprocessed count and keeps it visible on the nav badge", async () => {
    const { root, badge, surface } = harness(async (url) => {
      if (String(url).startsWith("/api/inbox/")) return { item: { id: "a", title: "T", status: "new", bodyRef: "body" } };
      return { items: [{ id: "a", title: "T", summary: "S", status: "new", sourceReceivedAt: "2026-11-11T00:00:00.000Z" }], unprocessedCount: 1, totalCount: 1 };
    });
    surface.renderInbox();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "Inbox", "h1"));
    assert.ok(findByText(root, "Materials saved so they are not lost. 1 unprocessed."));
    assert.equal(badge.hidden, false);
    assert.equal(badge.textContent, "1");
  });

  test("an empty inbox stays honest and a fetch failure offers retry", async () => {
    const { root, surface } = harness(async () => ({ items: [], unprocessedCount: 0, totalCount: 0 }));
    surface.renderInbox();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(root, "Materials saved so they are not lost. nothing unprocessed."));

    const failing = harness(async () => { throw new Error("Inbox is unavailable"); });
    failing.surface.renderInbox();
    await nextTicks();
    await nextTicks();
    assert.ok(findByText(failing.root, "Inbox is unavailable"));
  });

  test("marking an item processed asks for confirmation-free archive and reloads", async () => {
    const calls = [];
    const { root, surface } = harness(async (url, options) => {
      calls.push([String(url), options?.method || "GET"]);
      if ((options?.method || "GET") === "PUT") return { item: { id: "a", title: "T", status: "archived", bodyRef: "body" } };
      if (String(url).startsWith("/api/inbox/a")) return { item: { id: "a", title: "T", status: "new", summary: "S", bodyRef: "body text" } };
      return { items: [{ id: "a", title: "T", summary: "S", status: "new", sourceReceivedAt: "2026-11-11T00:00:00.000Z" }], unprocessedCount: 1, totalCount: 1 };
    }, "item=a");
    surface.renderInbox();
    await nextTicks();
    await nextTicks();
    await nextTicks();
    const action = findByText(root, "Mark processed", "button");
    assert.ok(action);
    await action.click();
    await nextTicks();
    await nextTicks();
    assert.ok(calls.some(([url, method]) => url === "/api/inbox/a" && method === "PUT"));
  });
  test("the inbox is a list and a detail pane; a material is a record with one decision", async () => {
    const item = {
      id: "a", title: "Synthetic outline", status: "new", summary: "S", bodyRef: "body text", sourceReceivedAt: "2026-11-11T00:00:00.000Z",
      tags: ["materials-inbox", "webinar"], metadata: { provenance: { channel: "Telegram", sentBy: "Mara", message_id: "m-1", empty: "" } },
    };
    const { root, surface, navigations, setRoute } = harness(async (url) => {
      if (String(url).startsWith("/api/inbox/")) return { item };
      if (String(url).startsWith("/api/queue")) return { items: [] };
      return { items: [item, { id: "b", title: "Done one", status: "archived", summary: "", createdAt: "2026-11-10T00:00:00.000Z" }], unprocessedCount: 1, totalCount: 2 };
    });
    surface.renderInbox();
    await nextTicks();
    await nextTicks();
    // Nothing selected: the list, and a detail pane that says what to do.
    let split = root.querySelector(".dk-split");
    assert.equal(split.getAttribute("data-view"), "list");
    assert.ok(findByText(root, "Select a material to read it"));
    const rows = root.querySelectorAll(".dk-split__item");
    assert.deepEqual(rows.map((row) => [row.tagName, row.href, row.querySelector(".dk-split__name").textContent]), [
      ["A", "/inbox?item=a", "Synthetic outline"],
      ["A", "/inbox?item=b", "Done one"],
    ]);
    assert.deepEqual(rows[0].querySelectorAll(".dk-badge").map((badge) => badge.textContent), ["New"]);
    assert.equal(rows[1].querySelectorAll(".dk-badge").length, 0, "a processed row carries no badge");
    // The filter is a view switch (tabs), not a filled button.
    assert.deepEqual(
      root.querySelectorAll(".dk-tab").map((tab) => [tab.textContent, tab.getAttribute("aria-checked")]),
      [["All", "true"], ["Unprocessed", "false"], ["Processed", "false"]],
    );
    assert.equal(root.querySelectorAll(".dk-button--primary").length, 0);
    await rows[0].dispatch("click", { button: 0, preventDefault() {} });
    assert.deepEqual(navigations.at(-1), ["/inbox", { status: "", item: "a" }]);

    setRoute("item=a");
    surface.renderInbox();
    await nextTicks();
    await nextTicks();
    await nextTicks();
    split = root.querySelector(".dk-split");
    assert.equal(split.getAttribute("data-view"), "detail");
    assert.equal(root.querySelector('.dk-split__item[aria-current="true"]').dataset.inboxItem, "a");
    const pane = root.querySelector(".dk-split__detail");
    assert.equal(pane.querySelector(".dk-split__back").href, "/inbox");
    assert.equal(pane.querySelector(".dk-split__title").textContent, "Synthetic outline");
    const record = pane.querySelector(".dk-record");
    assert.equal(record.querySelectorAll(".dk-record__title").length, 0, "the pane head carries the title");
    assert.deepEqual(record.querySelectorAll(".dk-record__state .dk-badge").map((badge) => badge.textContent), ["Unprocessed"]);
    assert.deepEqual(record.querySelectorAll(".dk-record__fact").map((fact) => fact.textContent), ["Saved 11 Nov 2026", "webinar"]);
    assert.deepEqual(record.querySelectorAll(".dk-button--primary").map((button) => button.textContent), ["Mark processed"]);
    assert.equal(record.querySelectorAll(".dk-record__actions button").length, 1);
    assert.equal(record.querySelector(".dk-record__section-title").textContent, "Content");
    assert.equal(record.querySelector(".inbox-detail__body").textContent, "body text");
    const provenance = record.querySelector(".dk-disclosure");
    assert.equal(Boolean(provenance.open), false);
    assert.equal(provenance.querySelector(".dk-disclosure__meta").textContent, "Telegram");
    assert.deepEqual(provenance.querySelectorAll("dt").map((term) => term.textContent), ["Channel", "Sent by", "Message id"]);
    assert.doesNotMatch(provenance.textContent, /[{}"]/, "no raw JSON");
  });

  test("status badges, dates and provenance read as words", () => {
    assert.deepEqual(inboxStatusBadges("triaged").map((badge) => badge.label), ["Unprocessed"]);
    assert.deepEqual(inboxStatusBadges("blocked").map((badge) => [badge.label, badge.tone]), [["Unprocessed", "info"], ["Blocked", "warning"]]);
    assert.deepEqual(inboxStatusBadges("archived"), [{ label: "Processed", tone: "success" }]);
    assert.deepEqual(inboxStatusBadges("ignored"), [{ label: "Ignored", tone: undefined }]);
    assert.equal(inboxDate("2026-11-11T09:00:00.000Z"), "11 Nov 2026");
    assert.equal(inboxDate(""), "");
    assert.deepEqual(provenanceFacts({ forwardedFrom: "Guest thread", nested: { a: 1 }, none: null }), [["Forwarded from", "Guest thread"], ["Nested", '{"a":1}']]);
    assert.deepEqual(provenanceFacts(undefined), []);
  });
});

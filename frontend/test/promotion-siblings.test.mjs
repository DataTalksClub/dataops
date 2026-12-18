import test from "node:test";
import assert from "node:assert/strict";
import { FakeDocument, FakeElement } from "./support/fake-dom.mjs";
import { bundleSiblings, destinationParts, similarCopy } from "../src/surfaces/promotion-siblings.js";
import { createPromotionSurface } from "../src/surfaces/promotion.js";

const TEXT = "Homework 1 is due in three days. Submit your work on the course platform before Monday.";
const unit = (id, channel, extra = {}) => ({
  id,
  channel,
  occasionKey: "card:mg",
  title: `Post ${id}`,
  body: TEXT,
  plannedDate: "2026-12-07",
  plannedTime: "09:00",
  status: "draft",
  version: 1,
  versions: [],
  ...extra,
});
const rows = (units) => bundleSiblings(units.map((u) => ({ unit: u, occasion: { key: "card:mg", kind: "course" } })));
const ids = (list) => list.map((row) => row.siblings.map((u) => u.id));

test("one announcement on Slack, email and Telegram is one row, in destination order", () => {
  const list = rows([
    unit("tg", "telegram", { body: `${TEXT} See you there!` }),
    unit("slack", "dtc-slack"),
    unit("mail", "email", { body: `Subject: Homework 1\n\nHi,\n\n${TEXT}\n\nAlexey` }),
  ]);
  assert.deepEqual(ids(list), [["slack", "mail", "tg"]]);
  assert.equal(list[0].unit.id, "slack");
});

test("siblings need the same campaign, day and similar text, one per channel; social posts never bundle", () => {
  const list = rows([
    unit("slack", "dtc-slack"),
    unit("slack2", "dtc-slack"),
    unit("otherday", "email", { plannedDate: "2026-12-08" }),
    unit("othercamp", "telegram", { occasionKey: "card:x" }),
    unit("different", "email", { body: "A completely unrelated note about the newsletter schedule and sponsors." }),
    unit("social", "alexey-social"),
  ]);
  assert.deepEqual(ids(list), [["slack"], ["slack2"], ["otherday"], ["othercamp"], ["different"], ["social"]]);
  assert.equal(similarCopy(unit("a", "email", { body: "x", origin: { ref: "bank/mg-1" } }), unit("b", "telegram", { body: "y", origin: { ref: "bank/mg-1" } })), true);
});

test("the destination line names each place and its target", () => {
  const parts = destinationParts([
    unit("slack", "dtc-slack", { target: "#course-mediagen" }),
    unit("mail", "email", { target: "MediaGen cohort 1" }),
    unit("tg", "telegram"),
  ]);
  const text = parts.map((p) => `${p.sep || (parts.indexOf(p) ? " · " : "")}${p.warn ? "!" : ""}${p.text}`).join("");
  assert.equal(text, "Slack · #course-mediagen + Email · MediaGen cohort 1 + Telegram · !chat not set");
});

function mount(units) {
  const plan = {
    window: { today: "2026-12-03" },
    viewer: { owner: true },
    occasions: [{ key: "card:mg", kind: "course", title: "MediaGen", date: "2026-12-10", units }],
  };
  const root = new FakeElement("div");
  const doc = new FakeDocument(root);
  const requests = [];
  const surface = createPromotionSurface({
    documentList: root,
    documentRef: doc,
    getActiveWorkspaceRoute: () => ({ path: "/content", params: new URLSearchParams() }),
    setRouteTitle: () => {},
    workApiUrl: (p) => p,
    undoMs: 20,
    request: async (url, options = {}) => {
      requests.push({ url, method: options.method || "GET" });
      return url === "/api/promotion/plan" ? plan : { unit: {} };
    },
  });
  return { root, doc, surface, requests };
}

test("the queue shows siblings as one row with destination tabs; Approve approves them all", async () => {
  const { root, doc, surface, requests } = mount([unit("slack", "dtc-slack"), unit("tg", "telegram")]);
  await surface.renderPromotionSurface();
  assert.equal(root.querySelectorAll(".promo-queue__item").length, 1);
  const tabs = root.querySelectorAll(".promo-desk__tab");
  assert.deepEqual(tabs.map((t) => t.getAttribute("aria-label")), ["Slack", "Telegram"]);
  await tabs[1].click();
  assert.equal(root.querySelector(".promo-desk").dataset.unitId, "tg");
  assert.match(root.querySelector(".dk-record__context").textContent, /Slack · channel not set \+ Telegram · chat not set/);
  assert.equal(root.querySelector('.dk-next [data-act="approve"]').textContent, "Approve all 2");
  assert.equal(root.querySelector('.dk-record__more [data-act="reject"]').textContent, "Reject all 2…");
  await doc.dispatch("keydown", { key: "a", target: { tagName: "BODY" } });
  // The Typefully sync runs on load for owners; it is not one of the post actions under test.
  const sent = requests.filter((r) => r.method === "POST" && r.url !== "/api/promotion/typefully/sync").map((r) => r.url).sort();
  assert.deepEqual(sent, ["/api/promotion/units/slack/approve", "/api/promotion/units/tg/approve"]);
});

import test from "node:test";
import assert from "node:assert/strict";
import { changeRatio, diffWords, isRevised, reviewSections } from "../src/surfaces/promotion-diff.js";

const join = (segments, ops) => segments.filter((s) => ops.includes(s.op)).map((s) => s.text).join("");

test("diffWords marks a replaced word and keeps whitespace", () => {
  const segments = diffWords("Join us tomorrow for a session", "Join us today for a session");
  assert.deepEqual(segments, [
    { op: "same", text: "Join us " },
    { op: "del", text: "tomorrow " },
    { op: "add", text: "today " },
    { op: "same", text: "for a session" },
  ]);
});

test("diffWords round-trips both versions, newlines included", () => {
  const before = "  Hello world\n\nSee you there.\nBye";
  const after = "  Hello brave world\n\nSee you.\nBye now";
  const segments = diffWords(before, after);
  assert.equal(join(segments, ["same", "add"]), after);
  assert.equal(join(segments, ["same", "del"]).replace(/\s+/g, " ").trim(), before.replace(/\s+/g, " ").trim());
  assert.ok(segments.some((s) => s.op === "add" && s.text.includes("brave")));
  assert.ok(segments.some((s) => s.op === "del" && s.text.includes("there.")));
});

test("diffWords handles empty sides", () => {
  assert.deepEqual(diffWords("", ""), []);
  assert.deepEqual(diffWords("", "New copy"), [{ op: "add", text: "New copy" }]);
  assert.deepEqual(diffWords("Old copy", undefined), [{ op: "del", text: "Old copy" }]);
});

test("changeRatio is the share of words added or deleted", () => {
  assert.equal(changeRatio(diffWords("a b c d", "a b c d")), 0);
  assert.equal(changeRatio(diffWords("a b c d", "a b c x")), 2 / 8);
  assert.ok(changeRatio(diffWords("one two three four", "five six seven four")) > 0.5);
  assert.equal(changeRatio([]), 0);
});

test("reviewSections splits revised, fresh and waiting, dedupes and filters by channel", () => {
  const unit = (id, extra) => ({ id, channel: "x", body: "Copy", plannedDate: "2026-12-05", status: "draft", ...extra });
  const shared = unit("f-shared", { plannedDate: "2026-12-03" });
  const plan = {
    occasions: [
      {
        key: "a",
        units: [
          unit("r-old", { changeRequest: { at: "2026-12-01T08:00:00Z", body: "x", revisedAt: "2026-12-01T10:00:00Z" } }),
          unit("f-late", { plannedTime: "15:00" }),
          unit("f-early", { plannedTime: "09:00" }),
          shared,
          unit("w-2", { status: "changes-requested", changeRequest: { at: "2026-12-02T09:00:00Z", body: "b" } }),
          unit("blocked", { blockedBy: "Orin" }),
          // A revision does not lift a block: blocked or empty revised
          // drafts stay out of the review feed entirely.
          unit("blocked-revised", { blockedBy: "waiting on Orin", changeRequest: { at: "2026-12-01T08:00:00Z", body: "x", revisedAt: "2026-12-02T11:00:00Z" } }),
          unit("empty-revised", { body: "  ", changeRequest: { at: "2026-12-01T08:00:00Z", body: "x", revisedAt: "2026-12-02T11:00:00Z" } }),
          unit("empty", { body: "  " }),
          unit("approved", { status: "approved" }),
        ],
      },
      {
        key: "b",
        units: [
          shared,
          unit("r-new", { changeRequest: { at: "2026-12-01T08:00:00Z", body: "y", revisedAt: "2026-12-02T10:00:00Z" } }),
          unit("w-1", { status: "changes-requested", changeRequest: { at: "2026-12-01T09:00:00Z", body: "a" } }),
          unit("other-channel", { channel: "y" }),
        ],
      },
    ],
  };
  const ids = (items) => items.map((item) => item.unit.id);
  const sections = reviewSections(plan, { channel: "x" });
  assert.deepEqual(ids(sections.revised), ["r-new", "r-old"]);
  assert.deepEqual(ids(sections.fresh), ["f-shared", "f-early", "f-late"]);
  assert.deepEqual(ids(sections.waiting), ["w-1", "w-2"]);
  for (const group of Object.values(sections)) {
    assert.ok(!ids(group).includes("blocked-revised"), "blocked revised stays out of review");
    assert.ok(!ids(group).includes("empty-revised"), "empty revised stays out of review");
  }
  assert.equal(sections.fresh[0].occasion.key, "a");
  assert.ok(ids(reviewSections(plan).fresh).includes("other-channel"));
  assert.deepEqual(reviewSections(null), { revised: [], fresh: [], waiting: [] });
  assert.equal(isRevised(plan.occasions[0].units[0]), true);
  assert.equal(isRevised({ status: "changes-requested", changeRequest: { revisedAt: "x" } }), false);
});

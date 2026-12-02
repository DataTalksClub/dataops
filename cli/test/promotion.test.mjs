import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolateConfig, fakePortal } from "./helpers.mjs";

isolateConfig();
const promotion = await import("../src/commands/promotion.mjs");
const io = { print() {} };

const unit = (fields = {}) => ({
  id: "u-1", occasionKey: "card:c-1", channel: "alexey-x", title: "Announcement", plannedDate: "2026-12-10",
  status: "draft", origin: { type: "custom" }, version: 3, ...fields,
});

test("promotion create, approve and sync send the API shapes Mira relies on", async () => {
  const calls = fakePortal({
    "POST /api/promotion/units": ({ body }) => ({ unit: unit({ ...body, status: body.origin?.type === "copy-bank" ? "approved" : "draft", version: 1 }) }),
    "GET /api/promotion/units/u-1": { unit: unit() },
    "POST /api/promotion/units/u-1/approve": ({ body }) => ({ unit: unit({ status: "approved", version: body.version + 1 }) }),
    "POST /api/promotion/units/u-1/sync": ({ body }) => ({ unit: unit({ status: body.status, typefully: body.typefully, version: 5 }) }),
  });

  const created = await promotion.create({
    _: [], occasion: "card:c-1", channel: "telegram", title: "Reminder", date: "2026-12-18",
    origin: "copy-bank", ref: "bots-management:copy-bank/telegram.md#r", covers: "card:c-2, card:c-3", json: true,
  }, io);
  assert.equal(created.unit.status, "approved");
  assert.deepEqual(calls[0].body, {
    occasionKey: "card:c-1", channel: "telegram", title: "Reminder", plannedDate: "2026-12-18",
    origin: { type: "copy-bank", ref: "bots-management:copy-bank/telegram.md#r" },
    covers: ["card:c-2", "card:c-3"],
  });

  await promotion.commands.approve({ _: ["u-1"], note: "ok", json: true }, io);
  assert.equal(calls[1].method, "GET", "approve reads the current version first");
  assert.deepEqual(calls[2].body, { version: 3, note: "ok" });

  const synced = await promotion.sync({
    _: ["u-1"], typefullyDraft: "tf-9", scheduledAt: "2026-12-10T09:00:00Z", status: "scheduled", json: true,
  }, io);
  assert.equal(synced.unit.status, "scheduled");
  assert.deepEqual(calls[3].body, { typefully: { draftId: "tf-9", scheduledAt: "2026-12-10T09:00:00Z" }, status: "scheduled" });

  await assert.rejects(() => promotion.create({ _: [], channel: "telegram", title: "x", date: "2026-12-18" }, io), /--occasion is required/);
  await assert.rejects(() => promotion.sync({ _: ["u-1"] }, io), /Nothing to sync/);
});

test("promotion copy and gaps", async () => {
  const calls = fakePortal({
    "POST /api/promotion/units/copy": ({ body }) => ({ created: [unit({ occasionKey: body.toOccasion })] }),
    "GET /api/promotion/plan": { window: { today: "2026-12-02" }, gaps: [{ code: "no-plan", severity: "danger", occasionKey: "card:ll", title: "LL", date: "2026-12-02", message: "No promo plan" }], occasions: [] },
  });
  await promotion.copy({ _: [], from: "card:c-1", to: "card:c-2", json: true }, io);
  assert.deepEqual(calls[0].body, { toOccasion: "card:c-2", fromOccasion: "card:c-1" });
  await promotion.copy({ _: [], units: "u-1, u-2", to: "card:c-2", keepDates: true, json: true }, io);
  assert.deepEqual(calls[1].body, { toOccasion: "card:c-2", unitIds: ["u-1", "u-2"], keepDates: true });
  await assert.rejects(() => promotion.copy({ _: [], to: "card:c-2" }, io), /--units ID,ID or --from KEY/);
  const result = await promotion.gaps({ _: [], json: true }, io);
  assert.equal(result.gaps[0].code, "no-plan");
});

test("promotion import reads Mira's Markdown inventory table", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "dataops-promotion-test-"));
  const file = path.join(dir, "inventory-and-spec.md");
  writeFileSync(file, [
    "# Promotion inventory",
    "",
    "Some spec text.",
    "",
    "| Occasion | Occasion date | Date | Channel | Title | Status | Typefully draft | URL | Scheduled at | Covers |",
    "|---|---|---|---|---|---|---|---|---|---|",
    "| card:abc | | 2026-12-01 | alexey-x | Announcement | published | 77 | https://x.com/a/1 | 2026-12-01T10:00:00Z | card:xyz |",
    "| AI Dev Tools launch | 2026-12-20 | 2026-12-08 | telegram | Launch post | draft | - | | | |",
    "| AI Dev Tools launch | 2026-12-20 | 2026-12-12 | dtc-newsletter | Newsletter slot | approved | | https://relay.example/1 | | |",
    "",
  ].join("\n"));
  try {
    const parsed = promotion.inventoryFromMarkdown(await import("node:fs").then((fs) => fs.readFileSync(file, "utf8")));
    assert.deepEqual(parsed.occasions, [{ ref: "AI Dev Tools launch", title: "AI Dev Tools launch", kind: "launch", date: "2026-12-20" }]);
    assert.equal(parsed.units.length, 3);
    assert.deepEqual(parsed.units[0], {
      channel: "alexey-x", title: "Announcement", plannedDate: "2026-12-01", status: "published",
      typefully: { draftId: "77", url: "https://x.com/a/1" }, occasionKey: "card:abc",
      scheduledAt: "2026-12-01T10:00:00Z", covers: ["card:xyz"],
    });
    assert.equal(parsed.units[1].occasionRef, "AI Dev Tools launch");
    assert.equal(parsed.units[2].externalUrl, "https://relay.example/1");

    const calls = fakePortal({ "POST /api/promotion/import": ({ body }) => ({
      dryRun: body.dryRun, occasions: body.occasions.length, units: body.units.length,
      preview: {
        occasions: [{ ...body.occasions[0], key: "standalone:launch", action: "create" }],
        units: body.units.map((unit) => ({
          ...unit, occasionKey: unit.occasionKey || "standalone:launch",
          typefully: unit.typefully && { ...unit.typefully, scheduledAt: unit.scheduledAt },
        })),
      },
    }) });
    const output = [];
    const result = await promotion.importInventory({ _: [], file, dryRun: true }, { print: (line) => output.push(line) });
    assert.equal(result.dryRun, true);
    assert.equal(calls[0].body.units.length, 3);
    assert.match(output.join("\n"), /Occasion 1: create standalone:launch.*AI Dev Tools launch/);
    assert.match(output.join("\n"), /Unit 1: .*published Announcement \(card:abc\)/);
    assert.ok(output.includes("  Scheduled at: 2026-12-01T10:00:00Z"));
    assert.match(output.join("\n"), /Unit 3: .*approved Newsletter slot/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("promotion show prints body and comments, and comment/comments call the comment endpoints", async () => {
  const sample = unit({
    body: "Full post text for X.\nSecond line.",
    notes: "Inventory note",
    blockedBy: "Orin",
    comments: [{ id: "c-1", by: "alexey", at: "2026-12-02T17:10:00Z", body: "Shorten the intro" }],
  });
  const calls = fakePortal({
    "GET /api/promotion/units/u-1": { unit: sample },
    "POST /api/promotion/units/u-1/comments": ({ body }) => ({
      unit: { ...sample, comments: [...sample.comments, { id: "c-2", by: "mira", at: "2026-12-02T17:15:00Z", body: body.body }] },
      comment: { id: "c-2", by: "mira", at: "2026-12-02T17:15:00Z", body: body.body },
    }),
    "GET /api/promotion/comments": {
      comments: [{ unitId: "u-1", unitTitle: "Announcement", occasionKey: "card:c-1", channel: "alexey-x", comment: sample.comments[0] }],
    },
  });

  const shown = [];
  await promotion.show({ _: ["u-1"] }, { print: (line) => shown.push(line) });
  const shownText = shown.join("\n");
  assert.match(shownText, /Full post text for X\./);
  assert.match(shownText, /Shorten the intro/);

  await promotion.comment({ _: ["u-1"], body: "Updated per feedback", json: true }, io);
  assert.deepEqual(calls[1].body, { body: "Updated per feedback" });

  const listed = [];
  await promotion.comments({ _: [], occasion: "card:c-1" }, { print: (line) => listed.push(line) });
  assert.match(listed.join("\n"), /Shorten the intro/);
  assert.equal(calls[2].query.occasion, "card:c-1");
});

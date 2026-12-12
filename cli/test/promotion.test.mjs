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
    "GET /api/promotion/plan": { window: { today: "2026-12-02" }, gaps: [{ code: "no-posts", severity: "danger", occasionKey: "card:ll", title: "LL", date: "2026-12-02", message: "No posts" }], occasions: [] },
  });
  await promotion.copy({ _: [], from: "card:c-1", to: "card:c-2", json: true }, io);
  assert.deepEqual(calls[0].body, { toOccasion: "card:c-2", fromOccasion: "card:c-1" });
  await promotion.copy({ _: [], units: "u-1, u-2", to: "card:c-2", keepDates: true, json: true }, io);
  assert.deepEqual(calls[1].body, { toOccasion: "card:c-2", unitIds: ["u-1", "u-2"], keepDates: true });
  await assert.rejects(() => promotion.copy({ _: [], to: "card:c-2" }, io), /--units ID,ID or --from KEY/);
  const result = await promotion.gaps({ _: [], json: true }, io);
  assert.equal(result.gaps[0].code, "no-posts");
});

test("attach-image sends an existing DataOps image ID and shows its provenance", async () => {
  const publicImageId = "e0519201-49dc-4e8d-a733-c17966122d8e.png";
  const image = { publicImageId, sha256: "a".repeat(64) };
  const calls = fakePortal({
    "PUT /api/promotion/units/u-1/image": { unit: unit({ image }) },
    "GET /api/promotion/units/u-1": { unit: unit({ image }) },
  });
  const attached = await promotion.commands["attach-image"]({ _: ["u-1", publicImageId], version: "3", json: true }, io);
  assert.deepEqual(calls[0].body, { publicImageId, version: 3 });
  assert.equal(attached.unit.status, "draft");
  const display = [];
  await promotion.show({ _: ["u-1"] }, { print: (line) => display.push(line) });
  assert.ok(display.some((line) => line.includes(publicImageId)));
  assert.ok(display.some((line) => line.includes(image.sha256)));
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

test("promotion reopen sends the current version and prints the withdrawn request", async () => {
  const request = { by: "alexey", at: "2026-12-02T10:00:00Z", body: "Cut the hook", previous: { title: "Announcement" } };
  const calls = fakePortal({
    "GET /api/promotion/units/u-1": { unit: unit({ status: "changes-requested", changeRequest: request, version: 7 }) },
    "POST /api/promotion/units/u-1/reopen": ({ body }) => ({
      unit: unit({ status: "draft", changeRequest: { ...request, withdrawnAt: "2026-12-03T09:00:00Z" }, version: body.version + 1 }),
    }),
  });
  const output = [];
  const result = await promotion.commands.reopen({ _: ["u-1"] }, { print: (line) => output.push(line) });
  assert.equal(calls[0].method, "GET", "reopen reads the current version first");
  assert.deepEqual(calls[1].body, { version: 7 });
  assert.equal(result.unit.status, "draft");
  assert.match(output.join("\n"), /withdrawn 2026-12-03T09:00:00Z/);
  await assert.rejects(() => promotion.commands.reopen({ _: [] }, io), /reopen <unit-id>/);
});

test("promotion request-changes, requests and revise drive the change-request round trip", async () => {
  const request = { by: "alexey", at: "2026-12-02T10:00:00Z", body: "Cut the hook", previous: { title: "Announcement", body: "Old copy" } };
  const requested = unit({ status: "changes-requested", body: "Old copy", changeRequest: request, version: 4 });
  const calls = fakePortal({
    "GET /api/promotion/units/u-1": { unit: requested },
    "POST /api/promotion/units/u-1/request-changes": ({ body }) => ({ unit: { ...requested, version: body.version + 1 } }),
    "GET /api/promotion/requests": { units: [requested] },
    "PATCH /api/promotion/units/u-1": ({ body }) => ({
      unit: { ...requested, ...body, status: "draft", changeRequest: { ...request, revisedAt: "2026-12-02T11:00:00Z", revisedBy: "mira" }, version: 5 },
    }),
    "POST /api/promotion/units/u-1/comments": ({ body }) => ({
      unit: { ...requested, status: "draft", version: 6 },
      comment: { id: "c-9", by: "mira", at: "2026-12-02T11:00:01Z", body: body.body },
    }),
  });

  await promotion.commands["request-changes"]({ _: ["u-1"], body: "Cut the hook", json: true }, io);
  assert.equal(calls[0].method, "GET", "request-changes reads the current version first");
  assert.deepEqual(calls[1].body, { version: 4, body: "Cut the hook" });
  await assert.rejects(() => promotion.commands["request-changes"]({ _: ["u-1"] }, io), /--body TEXT is required/);

  const output = [];
  const listed = await promotion.commands.requests({ _: [] }, { print: (line) => output.push(line) });
  assert.equal(listed.units[0].id, "u-1");
  assert.match(output.join("\n"), /Cut the hook/);

  const dir = mkdtempSync(path.join(tmpdir(), "dataops-promotion-revise-"));
  const file = path.join(dir, "new.md");
  writeFileSync(file, "New copy\n");
  try {
    const before = calls.length;
    const revised = await promotion.commands.revise({ _: ["u-1"], bodyFile: file, title: "Shorter", note: "Cut to nine words", json: true }, io);
    const [read, patch, reply] = calls.slice(before);
    assert.equal(read.method, "GET");
    assert.deepEqual(patch.body, { body: "New copy\n", title: "Shorter", version: 4 });
    assert.deepEqual(reply.body, { body: "Cut to nine words", version: 5 });
    assert.equal(revised.comment.body, "Cut to nine words");
    assert.equal(revised.unit.version, 6);

    const noNote = calls.length;
    await promotion.commands.revise({ _: ["u-1"], bodyFile: file, json: true }, io);
    assert.equal(calls.length - noNote, 2, "no reply without --note");
    await assert.rejects(() => promotion.commands.revise({ _: ["u-1"], json: true }, io), /--body-file PATH is required/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("promotion revise refuses a unit that has no open change request", async () => {
  const calls = fakePortal({ "GET /api/promotion/units/u-1": { unit: unit({ status: "approved" }) } });
  const dir = mkdtempSync(path.join(tmpdir(), "dataops-promotion-revise-"));
  const file = path.join(dir, "new.md");
  writeFileSync(file, "New copy\n");
  try {
    await assert.rejects(() => promotion.commands.revise({ _: ["u-1"], bodyFile: file, json: true }, io), /approved, not changes-requested/);
    assert.equal(calls.length, 1, "nothing is patched");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The fake detector is a shebang script, which Windows cannot spawn; the real-process test below covers Windows.
test("promotion score runs slop-detect for one unit or --pending and skips non-English/empty drafts", { skip: process.platform === "win32" }, async () => {
  const { chmodSync } = await import("node:fs");
  const dir = mkdtempSync(path.join(tmpdir(), "dataops-slop-test-"));
  const fakeBin = path.join(dir, "fake-slop-detect");
  writeFileSync(fakeBin, [
    "#!/usr/bin/env node",
    "const fs = require('node:fs');",
    "const args = process.argv.slice(2);",
    "let threshold = 0.18;",
    "const files = [];",
    "for (let i = 0; i < args.length; i++) {",
    "  if (args[i] === '--json') continue;",
    "  if (args[i] === '--threshold') { threshold = Number(args[++i]); continue; }",
    "  files.push(args[i]);",
    "}",
    "const out = files.map((f) => {",
    "  const text = fs.readFileSync(f, 'utf8');",
    "  const hasDash = text.includes('—');",
    "  const score = hasDash ? 0.42 : 0.08;",
    "  const hard_tells = hasDash ? { 'em-dash': 1 } : {};",
    "  const soft_tells = text.includes('delve') ? { vocab: 1 } : {};",
    "  const pass = score < threshold && Object.keys(hard_tells).length === 0;",
    "  return { name: f, score, mean_score: score, chunks: 1, band: score < 0.18 ? 'human' : 'ai-edited', threshold, hard_tells, soft_tells, pass, reasons: pass ? [] : ['failed'] };",
    "});",
    "process.stdout.write(JSON.stringify(out.length === 1 ? out[0] : out));",
    "process.exit(out.every((r) => r.pass) ? 0 : 1);",
  ].join("\n"));
  chmodSync(fakeBin, 0o755);

  const enUnit = unit({ id: "u-en", title: "Launch post", body: "We are launching a new course — delve into ML.", version: 2 });
  const okUnit = unit({ id: "u-ok", title: "Simple post", body: "Join us live on Thursday at 17:00 CET.", version: 1 });
  const ruUnit = unit({ id: "u-ru", title: "Пост", body: "Привет! Приходите на наш вебинар по машинному обучению в четверг.", version: 1 });
  const emptyUnit = unit({ id: "u-empty", title: "Empty", body: "", version: 1 });

  const calls = fakePortal({
    "GET /api/promotion/units/u-en": { unit: enUnit },
    "GET /api/promotion/units": { units: [enUnit, okUnit, ruUnit, emptyUnit] },
    "POST /api/promotion/units/u-en/slop-score": ({ body }) => ({
      unit: { ...enUnit, version: enUnit.version + 1, slopScore: { ...body, scoredAt: "2026-12-02T21:00:00Z", stale: false } },
    }),
    "POST /api/promotion/units/u-ok/slop-score": ({ body }) => ({
      unit: { ...okUnit, version: okUnit.version + 1, slopScore: { ...body, scoredAt: "2026-12-02T21:00:00Z", stale: false } },
    }),
  });

  try {
    await assert.rejects(() => promotion.score({ _: [] }, io), /Give either <unit-id> or --pending/);
    await assert.rejects(() => promotion.score({ _: ["u-en"], pending: true }, io), /Give either <unit-id> or --pending/);

    const single = await promotion.score({ _: ["u-en"], slopDetect: fakeBin, json: true }, io);
    assert.equal(single.unitId, "u-en");
    assert.equal(single.slopScore.score, 0.42);
    assert.equal(single.slopScore.pass, false);
    assert.deepEqual(single.slopScore.flaggedPhrases, ["em-dash ×1", "vocab ×1"]);
    assert.equal(calls[1].body.textHash, promotion.copyTextHash(enUnit));

    const batch = await promotion.score({ _: [], pending: true, slopDetect: fakeBin, json: true }, io);
    assert.equal(batch.scored, 2);
    assert.equal(batch.skipped, 2);
    assert.equal(batch.results.find((r) => r.unitId === "u-ru").reason, "non-english");
    assert.equal(batch.results.find((r) => r.unitId === "u-empty").reason, "no-copy");
    assert.equal(batch.results.find((r) => r.unitId === "u-ok").slopScore.pass, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("slop-detect launcher: explicit and env overrides win, Windows uses the venv python, others the wrapper", () => {
  const home = "C:\\Users\\Jane Doe";
  const root = "C:\\Users\\Jane Doe\\.local\\share\\slop-detect";
  const python = `${root}\\venv\\Scripts\\python.exe`;
  const script = `${root}\\slop_detect.py`;
  const installed = (...files) => (file) => files.includes(file);

  const win = promotion.resolveSlopDetectLauncher(undefined, { platform: "win32", home, env: {}, exists: installed(python, script) });
  assert.deepEqual(win, { command: python, args: [script], env: { SLOP_DETECT_MODEL_DIR: `${root}\\model` } });

  assert.deepEqual(
    promotion.resolveSlopDetectLauncher("D:\\mine\\sd.exe", { platform: "win32", home, env: { SLOP_DETECT_BIN: "x" }, exists: installed(python, script) }),
    { command: "D:\\mine\\sd.exe", args: [], env: {} },
  );
  assert.deepEqual(
    promotion.resolveSlopDetectLauncher(undefined, { platform: "win32", home, env: { SLOP_DETECT_BIN: "E:\\env\\sd.exe" }, exists: installed(python, script) }),
    { command: "E:\\env\\sd.exe", args: [], env: {} },
  );

  const linuxWrapper = path.join("/home/jane", ".local", "bin", "slop-detect");
  assert.deepEqual(
    promotion.resolveSlopDetectLauncher(undefined, { platform: "linux", home: "/home/jane", env: {}, exists: installed(linuxWrapper) }),
    { command: linuxWrapper, args: [], env: {} },
  );
  assert.deepEqual(
    promotion.resolveSlopDetectLauncher(undefined, { platform: "linux", home: "/home/jane", env: {}, exists: installed() }),
    { command: "slop-detect", args: [], env: {} },
  );
  // A Windows machine without the venv falls through to the wrapper lookup rather than failing.
  assert.equal(
    promotion.resolveSlopDetectLauncher(undefined, { platform: "win32", home, env: {}, exists: installed() }).command,
    "slop-detect",
  );
});

test("slop-detect launcher on Windows follows the installed wrapper to a script outside the share dir", () => {
  const home = "C:\\Users\\User";
  const wrapperPath = path.join(home, ".local", "bin", "slop-detect");
  const wrapper = [
    "#!/usr/bin/env bash",
    'export SLOP_DETECT_MODEL_DIR="C:/Users/User/.local/share/slop-detect/model"',
    'exec "C:/Users/User/.local/share/slop-detect/venv/bin/python" "C:/Users/User/git/bots-management/tools/slop-detect/slop_detect.py" "$@"',
    "",
  ].join("\n");
  const present = new Set([
    wrapperPath,
    "C:/Users/User/.local/share/slop-detect/venv/Scripts/python.exe",
    "C:/Users/User/git/bots-management/tools/slop-detect/slop_detect.py",
  ]);
  const launcher = promotion.resolveSlopDetectLauncher(undefined, {
    platform: "win32", home, env: {}, exists: (f) => present.has(f), read: () => wrapper,
  });
  assert.deepEqual(launcher, {
    command: "C:/Users/User/.local/share/slop-detect/venv/Scripts/python.exe",
    args: ["C:/Users/User/git/bots-management/tools/slop-detect/slop_detect.py"],
    env: { SLOP_DETECT_MODEL_DIR: "C:/Users/User/.local/share/slop-detect/model" },
  });
  // An unreadable or unparsable wrapper with no share-dir layout falls back to the wrapper path, not a crash.
  assert.equal(
    promotion.resolveSlopDetectLauncher(undefined, { platform: "win32", home, env: {}, exists: (f) => f === wrapperPath, read: () => "garbage" }).command,
    wrapperPath,
  );
});

test("promotion score --dry-run launches the installed detector in a home with spaces (real process)", async () => {
  const { copyFileSync, mkdirSync: mk } = await import("node:fs");
  const base = mkdtempSync(path.join(tmpdir(), "dataops slop home-"));
  const home = path.join(base, "Jane Doe");
  const isWin = process.platform === "win32";
  const root = path.join(home, ".local", "share", "slop-detect");
  const scriptBody = [
    "const fs = require('node:fs');",
    "const files = process.argv.slice(2).filter((a) => a.endsWith('.txt'));",
    "if (!process.env.SLOP_DETECT_MODEL_DIR || !fs.existsSync(process.env.SLOP_DETECT_MODEL_DIR)) { console.error('model dir missing'); process.exit(2); }",
    "const out = files.map((f) => ({ name: f, score: 0.08, mean_score: 0.08, chunks: 1, band: 'human', threshold: 0.18, hard_tells: {}, soft_tells: {}, pass: true, reasons: [] }));",
    "process.stdout.write(JSON.stringify(out.length === 1 ? out[0] : out));",
  ].join("\n");
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SLOP_DETECT_BIN: process.env.SLOP_DETECT_BIN };
  try {
    mk(path.join(root, "model"), { recursive: true });
    if (isWin) {
      // The Windows layout: venv/Scripts/python.exe running slop_detect.py. A node.exe copy stands in for
      // the interpreter so the test needs no Python, yet the spawn is a real native process launch.
      mk(path.join(root, "venv", "Scripts"), { recursive: true });
      copyFileSync(process.execPath, path.join(root, "venv", "Scripts", "python.exe"));
      writeFileSync(path.join(root, "slop_detect.py"), scriptBody);
    } else {
      // Linux keeps the Bash wrapper in ~/.local/bin.
      mk(path.join(home, ".local", "bin"), { recursive: true });
      const impl = path.join(root, "slop_detect.js");
      writeFileSync(impl, scriptBody);
      const wrapper = path.join(home, ".local", "bin", "slop-detect");
      writeFileSync(wrapper, `#!/usr/bin/env bash\nexport SLOP_DETECT_MODEL_DIR="${path.join(root, "model")}"\nexec "${process.execPath}" "${impl}" "$@"\n`, { mode: 0o755 });
    }
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    delete process.env.SLOP_DETECT_BIN;

    const okUnit = unit({ id: "u-ok", title: "Simple post", body: "Join us live on Thursday at 17:00 CET.", version: 1 });
    const calls = fakePortal({ "GET /api/promotion/units/u-ok": { unit: okUnit } });
    const result = await promotion.score({ _: ["u-ok"], dryRun: true, json: true }, io);
    assert.equal(result.slopScore.score, 0.08);
    assert.equal(result.slopScore.pass, true);
    assert.equal(calls.length, 1, "dry run only reads; nothing is written");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(base, { recursive: true, force: true });
  }
});

test("promotion update --date/--time, retro-link, and updated help text", async () => {
  assert.doesNotMatch(promotion.help, /DataOps never calls Typefully/);
  assert.match(promotion.help, /retro-link/);

  const calls = fakePortal({
    "GET /api/promotion/units/u-1": { unit: unit({ status: "scheduled", plannedTime: "09:00" }) },
    "PATCH /api/promotion/units/u-1": ({ body }) => ({ unit: unit({ ...body, status: "scheduled", version: body.version + 1 }) }),
    "POST /api/promotion/typefully/retro-link": ({ body }) => ({
      dryRun: body.dryRun,
      socialSetIds: body.socialSetIds || ["188312", "182343"],
      counts: { matched: 1, alreadyManaged: 0, ambiguous: 0, unmatched: 0, applied: body.dryRun ? 0 : 1 },
      matched: [{ socialSetId: "188312", draftId: "55", unitId: "u-1", channel: "alexey-x", reason: "existing_draft_id", unitTitle: "Announcement" }],
      alreadyManaged: [],
      ambiguous: [],
      unmatched: [],
    }),
  });

  const updated = await promotion.update({ _: ["u-1"], date: "2026-12-15", time: "11:30", json: true }, io);
  assert.equal(updated.unit.plannedDate, "2026-12-15");
  assert.deepEqual(calls[1].body, { plannedDate: "2026-12-15", plannedTime: "11:30", version: 3 });

  const dry = await promotion.retroLink({ _: [], json: true }, io);
  assert.equal(dry.dryRun, true);
  assert.deepEqual(calls[2].body, { dryRun: true });

  const applied = await promotion.retroLink({ _: [], apply: true, set: "188312,182343", json: true }, io);
  assert.equal(applied.dryRun, false);
  assert.deepEqual(calls[3].body, { dryRun: false, socialSetIds: ["188312", "182343"] });
});

test("promotion typefully-sync links confident pairs, lists the rest one at a time, and ignores a draft", async () => {
  assert.match(promotion.help, /typefully-sync/);
  const view = (unitId, title) => ({ unitId, socialSetId: "188312", title, channel: "alexey-x", plannedDate: "2026-11-16", status: "draft", occasionKey: "card:c-7", occasionTitle: "Evals in CI", body: "", linkable: true });
  const response = (applied) => ({
    applied,
    socialSetIds: ["188312", "182343"],
    counts: { autoLinked: 1, alreadyLinked: 42, toReview: 2, ignored: 3, missing: 0 },
    drafts: [
      { socialSetId: "182343", draftId: "41", state: "auto", unitId: "u-1", score: 0.97, alternatives: [], title: "", scheduledAt: null, status: "draft", posts: { x: ["Clear"] } },
      { socialSetId: "188312", draftId: "42", state: "review", unitId: "u-7", score: 0.4, alternatives: [{ unitId: "u-8", score: 0.3 }], title: "AISHL event: Evals in CI", scheduledAt: null, status: "draft", posts: { x: ["Evals"] }, reason: "close_alternative" },
      { socialSetId: "188312", draftId: "43", state: "review", unitId: null, score: null, alternatives: [], title: "Orphan", scheduledAt: null, status: "draft", posts: {}, reason: "no_text" },
      { socialSetId: "188312", draftId: "44", state: "linked", unitId: "u-1", score: null, alternatives: [], title: "", scheduledAt: null, status: "draft",
        posts: { linkedin: ["Clear"], threads: ["Clear"] }, drift: { state: "typefully_edited", platforms: ["threads"] } },
    ],
    units: [{ ...view("u-1", "Clear"), linkable: false }, view("u-7", "Evals reminder"), view("u-8", "Evals recap")],
    missing: [],
    skipped: [],
    reasons: { close_alternative: "Another post is nearly as similar", no_text: "The draft has no text on any enabled platform" },
  });
  const calls = fakePortal({
    "POST /api/promotion/typefully/sync": () => response(true),
    "GET /api/promotion/typefully/sync": () => response(false),
    "POST /api/promotion/typefully/link": ({ body }) => ({ unit: unit({ id: body.unitId, title: "Evals reminder" }), alreadyLinked: false }),
    "PUT /api/promotion/typefully/ignored/188312/43": { socialSetId: "188312", draftId: "43", ignored: true },
    "DELETE /api/promotion/typefully/ignored/188312/43": { socialSetId: "188312", draftId: "43", ignored: false },
  });

  const output = [];
  const synced = await promotion.typefullySync({ _: [] }, { print: (line) => output.push(line) });
  assert.deepEqual(calls[0].body, {});
  assert.equal(synced.counts.autoLinked, 1);
  const text = output.join("\n");
  assert.match(text, /linked 1 draft automatically · 42 already linked · 2 to review · 3 ignored/);
  assert.match(text, /41 → u-1 {2}alexey-x {2}2026-11-16 {2}Clear · Evals in CI {2}\(97% same\)/);
  assert.match(text, /1 of 1 {2}\[188312\] draft 42/);
  assert.match(text, /2\) u-8 /);
  assert.match(text, /dataops promotion typefully-sync --link 42:u-7/);
  assert.match(text, /draft 42 · not scheduled · x · AISHL event: Evals in CI · why: Another post is nearly as similar/);
  assert.match(text, /1 draft without a likely post here:\n  \[188312\] draft 43 · not scheduled · no platforms · Orphan · why: The draft has no text/);
  assert.match(text, /Linked drafts that changed in Typefully:\n  44 → u-1 .* · threads brought in/);
  assert.match(text, /ignore all: dataops promotion typefully-sync --ignore 188312:43/);

  const dry = await promotion.typefullySync({ _: [], dryRun: true, set: "188312", json: true }, io);
  assert.equal(dry.applied, false);
  assert.equal(calls[1].method, "GET");
  assert.deepEqual(calls[1].query, { set: "188312" });

  // --pick: "2" links the alternative, "y" ignores every draft with no matching post.
  const answers = ["2", "y"];
  const picked = await promotion.typefullySync({ _: [], pick: true }, { print() {}, ask: async () => answers.shift() });
  assert.equal(picked.picked.length, 1);
  assert.deepEqual(calls[3].body, { draftId: "42", unitId: "u-8", socialSetId: "188312" });
  assert.equal(`${calls[4].method} ${calls[4].route}`, "PUT /api/promotion/typefully/ignored/188312/43");

  const linked = await promotion.typefullySync({ _: [], link: "42:u-7,43:u-8", json: true }, io);
  assert.equal(linked.links.length, 2);
  assert.deepEqual(calls[6].body, { draftId: "43", unitId: "u-8" });
  await assert.rejects(promotion.typefullySync({ _: [], link: "nope" }, io), /DRAFT:UNIT/);

  await promotion.typefullySync({ _: [], unignore: "188312:43", json: true }, io);
  assert.equal(`${calls[7].method} ${calls[7].route}`, "DELETE /api/promotion/typefully/ignored/188312/43");
  await assert.rejects(promotion.typefullySync({ _: [], ignore: "43" }, io), /SET:DRAFT/);
});

test("promotion restore posts the version number and show lists the versions", async () => {
  const versions = [
    { n: 1, kind: "draft", at: "2026-12-01T10:00:00Z", by: "mira", body: "First" },
    { n: 2, kind: "rewrite", at: "2026-12-02T10:00:00Z", by: "mira", body: "Second", note: "Shorter hook" },
    { n: 3, kind: "restore", at: "2026-12-03T10:00:00Z", by: "alexey", body: "First", from: 1 },
  ];
  const calls = fakePortal({
    "GET /api/promotion/units/u-1": { unit: unit({ versions }) },
    "POST /api/promotion/units/u-1/restore": () => ({ unit: unit({ versions, body: "First" }) }),
  });
  const printed = [];
  await promotion.show({ _: ["u-1"] }, { print: (line) => printed.push(line) });
  const out = printed.join("\n");
  assert.match(out, /rewrite/);
  assert.match(out, /Shorter hook/);
  assert.match(out, /from v1/);

  const lines = [];
  await promotion.commands.restore({ _: ["u-1", "1"] }, { print: (line) => lines.push(line) });
  assert.deepEqual(calls[1].body, { n: 1 });
  assert.match(lines.join("\n"), /Restored v1 of u-1 as v3/);
  await promotion.restore({ _: ["u-1", "2"], version: "7", json: true }, io);
  assert.deepEqual(calls[2].body, { n: 2, version: 7 });
  await assert.rejects(() => promotion.restore({ _: ["u-1", "x"] }, io), /version number/);
});

test("promotion create and update send --target, and show prints it", async () => {
  const calls = fakePortal({
    "POST /api/promotion/units": ({ body }) => ({ unit: unit({ ...body, version: 1 }) }),
    "GET /api/promotion/units/u-1": { unit: unit({ channel: "dtc-slack", target: "#course-mediagen" }) },
    "PATCH /api/promotion/units/u-1": ({ body }) => ({ unit: unit({ ...body }) }),
  });
  await promotion.create({ _: [], occasion: "card:c-1", channel: "dtc-slack", title: "Post", date: "2026-12-18", target: "#course-mediagen", json: true }, io);
  assert.equal(calls[0].body.target, "#course-mediagen");
  await promotion.update({ _: ["u-1"], target: "AISHL members", version: "3", json: true }, io);
  assert.deepEqual(calls[1].body, { target: "AISHL members", version: 3 });
  const printed = [];
  await promotion.show({ _: ["u-1"] }, { print: (line) => printed.push(line) });
  assert.match(printed.join("\n"), /#course-mediagen/);
});

test("promotion create and update send --format, and show prints it", async () => {
  const calls = fakePortal({
    "POST /api/promotion/units": ({ body }) => ({ unit: unit({ ...body, version: 1 }) }),
    "GET /api/promotion/units/u-1": { unit: unit({ channel: "alexey-linkedin", format: "article" }) },
    "PATCH /api/promotion/units/u-1": ({ body }) => ({ unit: unit({ ...body }) }),
  });
  await promotion.create({ _: [], occasion: "card:c-1", channel: "alexey-linkedin", title: "Long read", date: "2026-12-18", format: "article", json: true }, io);
  assert.equal(calls[0].body.format, "article");
  await promotion.update({ _: ["u-1"], format: "", version: "3", json: true }, io);
  assert.deepEqual(calls[1].body, { format: "", version: 3 }, "--format= clears it");
  const printed = [];
  await promotion.show({ _: ["u-1"] }, { print: (line) => printed.push(line) });
  assert.match(printed.join("\n"), /format:\s+article/);
});

test("promotion create and update send --platforms, and show prints them", async () => {
  const calls = fakePortal({
    "POST /api/promotion/units": ({ body }) => ({ unit: unit({ ...body, version: 1 }) }),
    "GET /api/promotion/units/u-1": { unit: unit({ channel: "alexey-social", platforms: ["linkedin", "x", "threads"] }) },
    "PATCH /api/promotion/units/u-1": ({ body }) => ({ unit: unit({ ...body }) }),
  });
  await promotion.create({ _: [], occasion: "card:c-1", channel: "alexey-social", title: "Post", date: "2026-12-18", platforms: "linkedin,x,threads", json: true }, io);
  assert.deepEqual(calls[0].body.platforms, ["linkedin", "x", "threads"]);
  await promotion.update({ _: ["u-1"], platforms: "linkedin,x,substack", version: "3", json: true }, io);
  assert.deepEqual(calls[1].body, { platforms: ["linkedin", "x", "substack"], version: 3 });
  const printed = [];
  await promotion.show({ _: ["u-1"] }, { print: (line) => printed.push(line) });
  assert.match(printed.join("\n"), /platforms:\s+linkedin, x, threads/);
});

test("promotion feedback follows the cursor and prints JSONL", async () => {
  const entry = (id, kind) => ({ id, kind, at: `2026-12-0${id}T10:00:00.000Z`, by: "alexey", channel: "alexey-x", campaign: "Evals", note: "n" });
  const calls = fakePortal({
    "GET /api/promotion/feedback": ({ query }) => (query.cursor
      ? { entries: [entry(3, "edit")], nextCursor: null }
      : { entries: [entry(1, "change-request"), entry(2, "comment")], nextCursor: "FEEDBACK#2" }),
  });
  const lines = [];
  const result = await promotion.feedback({ _: [], since: "2026-12-01", kind: "change-request,edit", channel: "alexey-x", jsonl: true }, {
    print: (line) => lines.push(line),
  });
  assert.deepEqual(calls.map((call) => call.query), [
    { since: "2026-12-01", kind: "change-request,edit", channel: "alexey-x", limit: "500" },
    { since: "2026-12-01", kind: "change-request,edit", channel: "alexey-x", limit: "500", cursor: "FEEDBACK#2" },
  ]);
  assert.deepEqual(lines.map((line) => JSON.parse(line).id), [1, 2, 3]);
  assert.equal(result.entries.length, 3);

  const limited = await promotion.feedback({ _: [], limit: "2", json: true }, io);
  assert.equal(limited.entries.length, 2);
  assert.equal(calls.at(-1).query.limit, "2");
  await assert.rejects(() => promotion.feedback({ _: [], limit: "0" }, io), /--limit must be a positive integer/);
  assert.match(promotion.help, /dataops promotion feedback \[--since DATE\]/);
});

test("promotion create, update, units filter, and show support approval marks", async () => {
  const marked = unit({
    id: "f1530960",
    status: "approved",
    approval: { mode: "manual", by: "alexey", at: "2026-12-06T12:00:00Z", mark: "human", ref: "t168u" },
    approvalMark: "human",
    approvedBy: "alexey",
    approvedAt: "2026-12-06T12:00:00Z",
    approvalRef: "t168u",
  });
  const calls = fakePortal({
    "POST /api/promotion/units": ({ body }) => ({ unit: { ...marked, ...body, approvalMark: body.approval || "none" } }),
    "GET /api/promotion/units/f1530960": { unit: marked },
    "PATCH /api/promotion/units/f1530960": ({ body }) => ({ unit: { ...marked, ...body, version: 2 } }),
    "GET /api/promotion/units": { units: [marked] },
  });

  await promotion.create({
    _: [], occasion: "card:c-1", channel: "alexey-x", title: "Post", date: "2026-12-10",
    approval: "human", approvalRef: "t168u", json: true,
  }, io);
  assert.equal(calls[0].body.approval, "human");
  assert.equal(calls[0].body.approvalRef, "t168u");

  await promotion.update({ _: ["f1530960"], approval: "automatic", approvalRef: "t3447u", json: true }, io);
  assert.equal(calls[2].body.approval, "automatic");
  assert.equal(calls[2].body.approvalRef, "t3447u");

  await promotion.units({ _: [], approval: "human", json: true }, io);
  assert.equal(calls[3].query.approval, "human");

  const shown = [];
  await promotion.show({ _: ["f1530960"] }, { print: (line) => shown.push(line) });
  const text = shown.join("\n");
  assert.match(text, /approval:\s+human/);
  assert.match(text, /approved by:\s+alexey/);
  assert.match(text, /approval ref:\s+t168u/);

  await assert.rejects(() => promotion.units({ _: [], approval: "bad" }, io), /--approval must be one of/);
});

test("promotion corrections CRUD, show output, and copy-bank-sync", async () => {
  const corr = {
    id: "11111111-2222-3333-4444-555555555555",
    rejectedCopy: "Old draft with 17:00 CET clock times.",
    comment: "No clock times in event lists.",
    approvedCopy: "Clean final post without clock times.",
    createdAt: "2026-12-06T20:00:00Z",
    createdBy: "alexey",
    updatedAt: "2026-12-06T20:05:00Z",
    updatedBy: "alexey",
  };
  const withCorr = unit({
    id: "e955a2f5-10ec-45e1-8ee1-d1dc340311ac",
    title: "Modern Data Engineering live sessions",
    body: "Clean final post without clock times.",
    status: "approved",
    approvalMark: "human",
    approvedBy: "alexey",
    corrections: [corr],
  });
  const calls = fakePortal({
    "POST /api/promotion/units/e955a2f5/corrections": ({ body }) => ({
      unit: withCorr,
      correction: { ...corr, ...body },
    }),
    "PATCH /api/promotion/units/e955a2f5/corrections/11111111": ({ body }) => ({
      unit: withCorr,
      correction: { ...corr, ...body },
    }),
    "DELETE /api/promotion/units/e955a2f5/corrections/11111111": () => ({
      unit: { ...withCorr, corrections: undefined },
      deleted: corr.id,
    }),
    "GET /api/promotion/units/e955a2f5": { unit: withCorr },
    "GET /api/promotion/corrections": {
      corrections: [{
        unitId: withCorr.id,
        unitTitle: withCorr.title,
        occasionKey: withCorr.occasionKey,
        channel: withCorr.channel,
        plannedDate: withCorr.plannedDate,
        status: withCorr.status,
        approvalMark: withCorr.approvalMark,
        approvedBy: withCorr.approvedBy,
        origin: withCorr.origin,
        unitBody: withCorr.body,
        correction: corr,
      }],
    },
  });

  const added = await promotion.correctionAdd({
    _: ["e955a2f5"],
    rejected: corr.rejectedCopy,
    comment: corr.comment,
    approved: corr.approvedCopy,
    json: true,
  }, io);
  assert.equal(added.correction.comment, corr.comment);
  assert.equal(calls[0].body.rejectedCopy, corr.rejectedCopy);

  const edited = await promotion.correctionEdit({
    _: ["e955a2f5", "11111111"],
    comment: "Updated comment",
    json: true,
  }, io);
  assert.equal(edited.correction.comment, "Updated comment");

  const shown = [];
  await promotion.show({ _: ["e955a2f5"] }, { print: (line) => shown.push(line) });
  const shownText = shown.join("\n");
  assert.match(shownText, /Corrections \(1\):/);
  assert.match(shownText, /No clock times in event lists\./);
  assert.match(shownText, /Old draft with 17:00 CET clock times\./);

  const dir = mkdtempSync(path.join(tmpdir(), "dataops-copy-bank-sync-"));
  try {
    const postFile = path.join(dir, "mde.md");
    writeFileSync(postFile, "# MDE\n\n## Reuse\n\n- DataOps unit: e955a2f5-10ec-45e1-8ee1-d1dc340311ac\n", "utf8");
    const syncRes = await promotion.copyBankSync({ _: [], dir, json: true }, io);
    assert.equal(syncRes.totalCorrections, 1);
    assert.equal(syncRes.updatedFiles.length, 1);
    assert.equal(syncRes.indexFile.changed, true);

    const { readFileSync } = await import("node:fs");
    const updatedMd = readFileSync(postFile, "utf8");
    assert.match(updatedMd, /## Corrections \/ Rejected versions/);
    assert.match(updatedMd, /What Alexey didn't like:\*\* No clock times in event lists\./);
    assert.match(updatedMd, /Old draft with 17:00 CET clock times\./);
    assert.match(updatedMd, /Clean final post without clock times\./);

    const indexMd = readFileSync(path.join(dir, "corrections.md"), "utf8");
    assert.match(indexMd, /# Copy bank corrections/);
    assert.match(indexMd, /Modern Data Engineering live sessions/);

    // Re-running sync is idempotent
    const syncAgain = await promotion.copyBankSync({ _: [], dir, json: true }, io);
    assert.equal(syncAgain.updatedFiles.length, 0);
    assert.equal(syncAgain.indexFile.changed, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const deleted = await promotion.correctionDelete({ _: ["e955a2f5", "11111111"], json: true }, io);
  assert.equal(deleted.deleted, corr.id);
});

test("promotion create, update, and sync support --schedule-mode and externalSchedule (Maven example)", async () => {
  const mavenUnit = unit({
    id: "u-maven",
    channel: "maven-broadcast",
    title: "Cohort reminder",
    plannedDate: "2026-12-15",
    status: "scheduled",
    scheduleMode: "external",
    externalSchedule: {
      provider: "maven",
      externalId: "mb-42",
      url: "https://maven.com/broadcasts/42",
      scheduledAt: "2026-12-15T14:00:00Z",
      note: "Scheduled in Maven UI",
    },
    version: 2,
  });
  const calls = fakePortal({
    "POST /api/promotion/units": ({ body }) => ({ unit: { ...mavenUnit, ...body, version: 1 } }),
    "GET /api/promotion/units/u-maven": { unit: mavenUnit },
    "PATCH /api/promotion/units/u-maven": ({ body }) => ({ unit: { ...mavenUnit, ...body, version: body.version + 1 } }),
    "POST /api/promotion/units/u-maven/sync": ({ body }) => ({ unit: { ...mavenUnit, ...body, version: 3 } }),
  });

  await promotion.create({
    _: [],
    occasion: "card:c-1",
    channel: "maven-broadcast",
    title: "Cohort reminder",
    date: "2026-12-15",
    scheduleMode: "external",
    provider: "maven",
    externalId: "mb-42",
    externalUrl: "https://maven.com/broadcasts/42",
    externalScheduledAt: "2026-12-15T14:00:00Z",
    externalNote: "Scheduled in Maven UI",
    json: true,
  }, io);
  assert.equal(calls[0].body.scheduleMode, "external");
  assert.deepEqual(calls[0].body.externalSchedule, {
    provider: "maven",
    externalId: "mb-42",
    url: "https://maven.com/broadcasts/42",
    scheduledAt: "2026-12-15T14:00:00Z",
    note: "Scheduled in Maven UI",
  });

  await promotion.update({
    _: ["u-maven"],
    mode: "external",
    provider: "maven",
    publishedAt: "2026-12-15T14:05:00Z",
    version: "2",
    json: true,
  }, io);
  assert.deepEqual(calls[1].body, {
    scheduleMode: "external",
    externalSchedule: { provider: "maven", publishedAt: "2026-12-15T14:05:00Z" },
    version: 2,
  });

  await promotion.sync({
    _: ["u-maven"],
    scheduleMode: "external",
    provider: "maven",
    externalId: "mb-42",
    externalUrl: "https://maven.com/broadcasts/42",
    scheduledAt: "2026-12-15T14:00:00Z",
    url: "https://maven.com/public/42",
    status: "scheduled",
    json: true,
  }, io);
  assert.deepEqual(calls[2].body, {
    scheduleMode: "external",
    externalSchedule: {
      provider: "maven",
      externalId: "mb-42",
      url: "https://maven.com/broadcasts/42",
      scheduledAt: "2026-12-15T14:00:00Z",
    },
    status: "scheduled",
    externalUrl: "https://maven.com/public/42",
  });

  await assert.rejects(
    () => promotion.create({ _: [], occasion: "card:c-1", channel: "email", title: "x", date: "2026-12-15", scheduleMode: "bogus" }, io),
    /--schedule-mode must be one of/,
  );
  await assert.rejects(
    () => promotion.update({ _: ["u-maven"], scheduleMode: "manual", mode: "external" }, io),
    /Use --schedule-mode or --mode, not both/,
  );
});

test("promotion attach, resolve, and typefully-status hit the new endpoints and format output", async () => {
  const attachedUnit = unit({ id: "u-imp", occasionKey: "card:c-9", scheduleMode: "typefully", needsOccasion: false, version: 2 });
  const resolvedUnit = unit({
    id: "u-conf",
    scheduleMode: "typefully",
    typefully: { socialSetId: "188312", draftId: "99", syncState: "in_sync", remoteUpdatedAt: "2026-12-11T09:00:00Z" },
    version: 5,
  });
  const calls = fakePortal({
    "POST /api/promotion/units/u-imp/attach-occasion": ({ body }) => ({ unit: { ...attachedUnit, occasionKey: body.occasionKey } }),
    "POST /api/promotion/units/u-conf/typefully/resolve": ({ body }) => ({ unit: resolvedUnit, resolution: body.resolution }),
    "GET /api/promotion/typefully/status": {
      sets: [
        {
          socialSetId: "188312",
          lastSuccessAt: "2026-12-11T09:30:00Z",
          cursorUpdatedAt: "2026-12-11T09:29:00Z",
          consecutiveFailures: 0,
          lastError: null,
          nextRetryAt: null,
        },
        {
          socialSetId: "182343",
          lastSuccessAt: "2026-12-11T08:00:00Z",
          cursorUpdatedAt: "2026-12-11T07:55:00Z",
          consecutiveFailures: 2,
          lastError: "429 rate limited",
          nextRetryAt: "2026-12-11T09:45:00Z",
        },
      ],
      conflicts: [
        { id: "u-conf", plannedDate: "2026-12-14", channel: "alexey-social", title: "Launch thread", typefully: { draftId: "99", syncState: "conflict" } },
      ],
      unassigned: [
        { id: "u-imp", plannedDate: "2026-12-16", channel: "alexey-social", status: "scheduled", title: "Native draft", typefully: { draftId: "101" } },
      ],
    },
  });

  await promotion.commands.attach({ _: ["u-imp"], occasion: "card:c-9", version: "1", json: true }, io);
  assert.deepEqual(calls[0].body, { occasionKey: "card:c-9", version: 1 });
  await assert.rejects(() => promotion.commands.attach({ _: ["u-imp"] }, io), /--occasion KEY is required/);

  await promotion.commands.resolve({ _: ["u-conf"], resolution: "take-typefully", version: "4", json: true }, io);
  assert.deepEqual(calls[1].body, { resolution: "take-typefully", version: 4 });
  await assert.rejects(() => promotion.commands.resolve({ _: ["u-conf"], resolution: "nope" }, io), /--resolution must be one of/);

  const statusOut = [];
  await promotion.commands["typefully-status"]({ _: [] }, { print: (line) => statusOut.push(line) });
  const text = statusOut.join("\n");
  assert.match(text, /188312/);
  assert.match(text, /2026-12-11T09:30:00Z/);
  assert.match(text, /429 rate limited/);
  assert.match(text, /2026-12-11T09:45:00Z/);
  assert.match(text, /Conflicts \(1\):/);
  assert.match(text, /u-conf/);
  assert.match(text, /Unassigned Typefully units \(1\):/);
  assert.match(text, /u-imp/);
  assert.match(text, /dataops promotion attach <unit-id> --occasion <key>/);
});

test("promotion typefully-sync prints imported, published, conflicts, and syncState freshness", async () => {
  fakePortal({
    "POST /api/promotion/typefully/sync": {
      applied: true,
      socialSetIds: ["188312"],
      counts: { autoLinked: 0, alreadyLinked: 5, toReview: 0, ignored: 0, imported: 1, published: 1, conflicts: 1 },
      drafts: [],
      units: [],
      imported: [{ socialSetId: "188312", draftId: "201", unitId: "u-new", title: "Native post", needsOccasion: true }],
      published: [{ draftId: "202", unitId: "u-pub", publishedAt: "2026-12-11T08:00:00Z", url: "https://x.com/a/202" }],
      conflicts: [{ draftId: "203", unitId: "u-c", message: "linkedin edited on both sides" }],
      syncState: [{ socialSetId: "188312", lastSuccessAt: "2026-12-11T09:35:00Z", cursorUpdatedAt: "2026-12-11T09:34:00Z", consecutiveFailures: 0 }],
    },
  });

  const out = [];
  await promotion.typefullySync({ _: [] }, { print: (line) => out.push(line) });
  const text = out.join("\n");
  assert.match(text, /1 imported · 1 published · 1 conflict/);
  assert.match(text, /Imported native Typefully drafts \(1\):/);
  assert.match(text, /draft 201 → u-new · Native post \(needs occasion\)/);
  assert.match(text, /Marked published from Typefully \(1\):/);
  assert.match(text, /202 → u-pub · published 2026-12-11T08:00:00Z/);
  assert.match(text, /Conflicts \(1\):/);
  assert.match(text, /u-c \(draft 203\) · linkedin edited on both sides/);
  assert.match(text, /Typefully sync freshness:/);
  assert.match(text, /\[188312\] last ok 2026-12-11T09:35:00Z · cursor 2026-12-11T09:34:00Z/);
});

test("promotion show, units, queue, and plan display scheduleMode and provider evidence", async () => {
  const tfUnit = unit({
    id: "u-tf",
    channel: "alexey-social",
    scheduleMode: "typefully",
    typefully: { socialSetId: "188312", draftId: "77", syncState: "conflict", remoteUpdatedAt: "2026-12-11T09:00:00Z", scheduledAt: "2026-12-12T10:00:00Z" },
  });
  const extUnit = unit({
    id: "u-ext",
    channel: "maven-broadcast",
    scheduleMode: "external",
    externalSchedule: { provider: "maven", externalId: "mb-9", url: "https://maven.com/b/9", scheduledAt: "2026-12-13T12:00:00Z", note: "Maven UI" },
  });
  const autoUnit = unit({
    id: "u-auto",
    channel: "email",
    scheduleMode: "dataops-auto",
    autoDispatch: { status: "queued", queueId: "eq-1", messageId: "msg-5", scheduledAt: "2026-12-14T09:00:00Z" },
  });
  const manualUnit = unit({
    id: "u-man",
    channel: "dtc-slack",
    scheduleMode: "manual",
    taskId: "t-42",
    externalUrl: "https://slack.example/p1",
    needsOccasion: true,
  });

  const calls = fakePortal({
    "GET /api/promotion/units/u-tf": { unit: tfUnit },
    "GET /api/promotion/units/u-ext": { unit: extUnit },
    "GET /api/promotion/units/u-auto": { unit: autoUnit },
    "GET /api/promotion/units/u-man": { unit: manualUnit },
    "GET /api/promotion/units": { units: [tfUnit, extUnit, autoUnit, manualUnit] },
    "GET /api/promotion/queue": { units: [autoUnit, extUnit] },
    "GET /api/promotion/plan": {
      occasions: [{
        key: "card:c-1", kind: "webinar", date: "2026-12-20", title: "Webinar",
        units: [tfUnit, extUnit], counts: { draft: 2 }, gaps: [],
      }],
      unassignedUnits: [manualUnit],
    },
  });

  const showTf = [];
  await promotion.show({ _: ["u-tf"] }, { print: (line) => showTf.push(line) });
  assert.match(showTf.join("\n"), /schedule mode:\s+typefully/);
  assert.match(showTf.join("\n"), /set 188312, draft 77, sync:conflict, remote 2026-12-11T09:00:00Z/);

  const showExt = [];
  await promotion.show({ _: ["u-ext"] }, { print: (line) => showExt.push(line) });
  assert.match(showExt.join("\n"), /schedule mode:\s+external/);
  assert.match(showExt.join("\n"), /maven · id mb-9 · scheduled 2026-12-13T12:00:00Z · https:\/\/maven\.com\/b\/9 · \(Maven UI\)/);

  const showAuto = [];
  await promotion.show({ _: ["u-auto"] }, { print: (line) => showAuto.push(line) });
  assert.match(showAuto.join("\n"), /schedule mode:\s+dataops-auto/);
  assert.match(showAuto.join("\n"), /queued · queue eq-1 · msg msg-5 · at 2026-12-14T09:00:00Z/);

  const showMan = [];
  await promotion.show({ _: ["u-man"] }, { print: (line) => showMan.push(line) });
  assert.match(showMan.join("\n"), /schedule mode:\s+manual/);
  assert.match(showMan.join("\n"), /task:\s+t-42/);
  assert.match(showMan.join("\n"), /external url:\s+https:\/\/slack\.example\/p1/);

  const unitsOut = [];
  await promotion.units({ _: [], scheduleMode: "external", unassigned: true }, { print: (line) => unitsOut.push(line) });
  assert.deepEqual(calls[4].query, { scheduleMode: "external", unassigned: "true" });
  const unitsText = unitsOut.join("\n");
  assert.match(unitsText, /SCHEDULE/);
  assert.match(unitsText, /typefully \(draft:77, conflict\)/);
  assert.match(unitsText, /external \(maven:mb-9\)/);
  assert.match(unitsText, /dataops-auto \(queued, q:eq-1\)/);
  assert.match(unitsText, /manual \(task:t-42, url\)/);
  assert.match(unitsText, /\(unassigned\)/);

  const planOut = [];
  await promotion.plan({ _: [] }, { print: (line) => planOut.push(line) });
  assert.match(planOut.join("\n"), /typefully:1,external:1/);
  assert.match(planOut.join("\n"), /Unassigned Typefully units: 1/);
});

test("promotion typefully-push posts unit ids and dry-run, and lists stuck units", async () => {
  assert.match(promotion.help, /typefully-push/);
  const calls = fakePortal({
    "POST /api/promotion/typefully/push": ({ body }) => ({
      dryRun: body.dryRun === true,
      pushed: [{ unitId: "u-1", channel: "alexey-social", plannedDate: "2026-12-17", draftId: "900" }],
      stuck: [{ unitId: "u-2", channel: "alexey-social", plannedDate: "2026-12-04", reason: "planned time is in the past" }],
      skipped: [],
    }),
  });
  const result = await promotion.typefullyPush({ _: ["u-1", "u-2"], dryRun: true, json: true }, io);
  assert.deepEqual(calls[0].body, { dryRun: true, unitIds: ["u-1", "u-2"] });
  assert.equal(result.stuck.length, 1);
  await promotion.typefullyPush({ _: [] }, io);
  assert.deepEqual(calls[1].body, { dryRun: false });
});

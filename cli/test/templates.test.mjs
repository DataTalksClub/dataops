import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";

import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const { run } = await import("../src/cli.mjs");

const template = {
  id: "tpl-1",
  type: "course-launch",
  name: "Course launch",
  origin: "custom",
  pinned: false,
  revision: "rev-1",
  version: 3,
  triggerType: "manual",
  taskDefinitions: [
    { refId: "a", description: "Task A", offsetDays: 0 },
    { refId: "b", description: "Task B", offsetDays: 7, dependsOn: ["a"] },
  ],
};

const findRoutes = {
  "GET /api/templates/tpl-1": { template },
  "GET /api/templates": { templates: [template] },
};

describe("templates read commands", () => {
  test("list shows origin and pin state", async () => {
    fakePortal({ "GET /api/templates": { templates: [{ ...template, pinned: true }] } });
    const io = captureIo();
    assert.equal(await run(["templates", "list"], io), 0);
    assert.match(io.text(), /tpl-1\s+course-launch\s+custom\s+yes/);
  });

  test("show resolves by type and prints revision metadata", async () => {
    fakePortal({
      "GET /api/templates/course-launch": { status: 404, body: { error: "Template not found" } },
      ...findRoutes,
    });
    const io = captureIo();
    assert.equal(await run(["templates", "show", "course-launch"], io), 0);
    assert.match(io.text(), /rev-1/);
  });

  test("show resolves a unique id prefix (AC7)", async () => {
    const full = {
      ...template,
      id: "f25c4abf-1234-5678-9abc-def012345678",
      type: "prefixed-type",
      name: "Prefixed",
      sourceRevision: "dad2d88302bc0b4ab0cada1e3dcf622ababd1c00a10580401e4eb5f9b3ecf1b2",
      sourceBlobSha: "ad64be810dbff91a733474d5dfbbc48202901a9f",
    };
    fakePortal({
      "GET /api/templates/f25c4abf": { status: 404, body: { error: "Template not found" } },
      "GET /api/templates": { templates: [full] },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "show", "f25c4abf"], io), 0);
    assert.match(io.text(), /f25c4abf-1234/);
  });

  test("an ambiguous id prefix is a usage error", async () => {
    const first = { ...template, id: "f25c4abf-1111-1111-1111-111111111111", type: "alpha" };
    const second = { ...template, id: "f25c4abf-2222-2222-2222-222222222222", type: "beta" };
    fakePortal({
      "GET /api/templates/f25c4abf": { status: 404, body: { error: "Template not found" } },
      "GET /api/templates": { templates: [first, second] },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "show", "f25c4abf"], io), 2);
    assert.match(io.errors.join("\n"), /More than one Template id starts with/);
  });

  test("an ambiguous type match is a usage error before any write", async () => {
    fakePortal({
      "GET /api/templates/dup": { status: 404, body: { error: "Template not found" } },
      "GET /api/templates": { templates: [template, { ...template, id: "tpl-2", name: "Course Launch" }] },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "course launch", "--task", "a", "--offset-days", "1"], io), 2);
  });
});

describe("template sync", () => {
  test("reports Git templates removed because their source files disappeared", async () => {
    fakePortal({
      "POST /api/templates/sync": {
        templates: { total: 24, created: 0, updated: 0, unchanged: 24, deleted: 13 },
        pinnedTypes: [],
      },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "sync"], io), 0);
    assert.match(io.text(), /24 Templates from Git: 0 created, 0 updated, 24 unchanged, 13 deleted/);
  });
});

describe("templates write commands", () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "dataops-templates-"));
  });

  test("updates the exact course clone type with its own cutoff and revision", async () => {
    const cutoff = { refId: "registration-cutoff", description: "Close registration" };
    const base = { ...template, type: "course", name: "Course", taskDefinitions: [{ ...cutoff, offsetDays: 0 }] };
    const ml = { ...base, id: "tpl-ml", type: "course-ml-zoomcamp", name: "ML", revision: "rev-ml", taskDefinitions: [{ ...cutoff, offsetDays: -3 }] };
    const de = { ...base, id: "tpl-de", type: "course-de-zoomcamp", name: "DE", revision: "rev-de", taskDefinitions: [{ ...cutoff, offsetDays: -7 }] };
    const calls = fakePortal({
      "GET /api/templates": { templates: [base, ml, de] },
      "PUT /api/templates/tpl-ml": { template: { ...ml, version: 4 } },
    });
    assert.equal(await run(["templates", "update", ml.type, "--task", cutoff.refId, "--offset-days", "-5"], captureIo()), 0);
    const writes = calls.filter((entry) => entry.method === "PUT");
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0].body, {
      expectedVersion: 3,
      revision: ml.revision,
      definition: {
        type: ml.type,
        name: ml.name,
        triggerType: ml.triggerType,
        taskDefinitions: [{ ...cutoff, offsetDays: -5 }],
      },
    });
  });

  test("create posts a YAML file and prints the new id", async () => {
    const file = path.join(dir, "def.yaml");
    writeFileSync(file, "name: Fresh\ntype: fresh-type\ntrigger:\n  mode: manual\ntasks:\n  - id: a\n    name: A\n    schedule:\n      offset_days: 0\n");
    const calls = fakePortal({ "POST /api/templates": { template: { ...template, id: "tpl-9", type: "fresh-type" } } });
    const io = captureIo();
    assert.equal(await run(["templates", "create", "--from-file", file], io), 0);
    assert.equal(calls.at(-1).method, "POST");
    assert.equal(calls.at(-1).body.type, "fresh-type");
    assert.match(io.text(), /Created tpl-9/);
  });

  test("create with --dry-run sends nothing persistent and reports validity", async () => {
    const file = path.join(dir, "def.json");
    writeFileSync(file, JSON.stringify({ name: "Dry", type: "dry-type", tasks: [{ id: "a", name: "A", schedule: { offset_days: 0 } }] }));
    const calls = fakePortal({ "POST /api/templates": { dryRun: true, effective: { type: "dry-type" } } });
    const io = captureIo();
    assert.equal(await run(["templates", "create", "--from-file", file, "--dry-run"], io), 0);
    assert.equal(calls.at(-1).query.dryRun, "true");
    assert.match(io.text(), /Dry run/);
  });

  test("create rejects an unreadable file before sending", async () => {
    fakePortal({});
    const io = captureIo();
    assert.equal(await run(["templates", "create", "--from-file", path.join(dir, "missing.json")], io), 2);
  });

  test("create rejects the removed --file option", async () => {
    const file = path.join(dir, "def.json");
    writeFileSync(file, JSON.stringify({ name: "Fresh", type: "fresh-type", tasks: [] }));
    fakePortal({});
    const io = captureIo();
    assert.equal(await run(["templates", "create", "--file", file], io), 2);
    assert.match(io.errors.join("\n"), /--from-file/);
  });

  test("update --task patches the offset client-side and pins with fetched pair", async () => {
    const calls = fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": { template: { ...template, version: 4 } },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "tpl-1", "--task", "b", "--offset-days", "-3"], io), 0);
    const put = calls.at(-1);
    assert.deepEqual({ expectedVersion: put.body.expectedVersion, revision: put.body.revision }, { expectedVersion: 3, revision: "rev-1" });
    const patched = put.body.definition.taskDefinitions.find((task) => task.refId === "b");
    assert.equal(patched.offsetDays, -3);
    assert.match(io.text(), /version 4/);
  });

  test("add-task-refs appends only new refIds in order and never edits or removes", async () => {
    const calls = fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": { template: { ...template, version: 4 } },
    });
    const file = path.join(dir, "tasks.json");
    writeFileSync(file, JSON.stringify([
      { refId: "b", description: "Changed B", offsetDays: 99 },
      { refId: "c", description: "Task C", offsetDays: 9 },
      { refId: "d", description: "Task D", offsetDays: 10 },
      { refId: "c", description: "Duplicate C", offsetDays: 1 },
    ]));
    const io = captureIo();
    assert.equal(await run(["templates", "add-task-refs", "tpl-1", "--from-file", file], io), 0);
    const put = calls.at(-1);
    assert.deepEqual(put.body.definition.taskDefinitions, [
      ...template.taskDefinitions,
      { refId: "c", description: "Task C", offsetDays: 9 },
      { refId: "d", description: "Task D", offsetDays: 10 },
    ]);
    assert.deepEqual({ expectedVersion: put.body.expectedVersion, revision: put.body.revision }, { expectedVersion: 3, revision: "rev-1" });
    assert.match(io.text(), /Added c, d .*already present: b/);
  });

  test("add-task-refs with only known refIds writes nothing", async () => {
    const calls = fakePortal(findRoutes);
    const file = path.join(dir, "tasks.json");
    writeFileSync(file, JSON.stringify({ taskDefinitions: [{ refId: "a", description: "again", offsetDays: 5 }] }));
    const io = captureIo();
    assert.equal(await run(["templates", "add-task-refs", "tpl-1", "--from-file", file], io), 0);
    assert.ok(calls.every((call) => call.method === "GET"));
    assert.match(io.text(), /Nothing to add/);
  });

  test("explicit --expected-version/--revision win over a fresh fetch", async () => {
    const calls = fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": { template: { ...template, version: 9 } },
    });
    assert.equal(
      await run(["templates", "update", "tpl-1", "--task", "a", "--offset-days", "1", "--expected-version", "7", "--revision", "rev-exported"], captureIo()),
      0,
    );
    assert.deepEqual(
      { expectedVersion: calls.at(-1).body.expectedVersion, revision: calls.at(-1).body.revision },
      { expectedVersion: 7, revision: "rev-exported" },
    );
  });

  test("update --task-name alone renames and --task-name combines with --offset-days", async () => {
    const calls = fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": { template: { ...template, version: 4 } },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "tpl-1", "--task", "a", "--task-name", "Renamed A"], io), 0);
    const renamed = calls.at(-1).body.definition.taskDefinitions.find((task) => task.refId === "a");
    assert.equal(renamed.description, "Renamed A");
    assert.equal(renamed.offsetDays, 0);
    const both = captureIo();
    assert.equal(await run(["templates", "update", "tpl-1", "--task", "b", "--offset-days", "3", "--task-name", "Renamed B"], both), 0);
    const patched = calls.at(-1).body.definition.taskDefinitions.find((task) => task.refId === "b");
    assert.deepEqual([patched.offsetDays, patched.description], [3, "Renamed B"]);
  });

  test("update --anchor end pins the END anchor and --anchor start clears it", async () => {
    const calls = fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": { template: { ...template, version: 4 } },
    });
    assert.equal(await run(["templates", "update", "tpl-1", "--task", "a", "--anchor", "end"], captureIo()), 0);
    const pinned = calls.at(-1).body.definition.taskDefinitions.find((task) => task.refId === "a");
    assert.equal(pinned.anchor, "end");
    assert.equal(await run(["templates", "update", "tpl-1", "--task", "a", "--anchor", "start"], captureIo()), 0);
    assert.ok(!Object.hasOwn(calls.at(-1).body.definition.taskDefinitions.find((task) => task.refId === "a"), "anchor"));
  });

  test("update rejects an anchor outside start and end", async () => {
    fakePortal(findRoutes);
    assert.equal(await run(["templates", "update", "tpl-1", "--task", "a", "--anchor", "middle"], captureIo()), 2);
  });

  test("show renders the END anchor on the offset", async () => {
    fakePortal({
      "GET /api/templates/end-anchored": { status: 404, body: { error: "Template not found" } },
      "GET /api/templates": {
        templates: [{
          ...template,
          type: "end-anchored",
          taskDefinitions: [
            { refId: "a", description: "Task A", offsetDays: -42 },
            { refId: "b", description: "Task B", offsetDays: 7, anchor: "end" },
          ],
        }],
      },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "show", "end-anchored"], io), 0);
    assert.match(io.text(), /-42d/);
    assert.match(io.text(), /END\+7d/);
  });

  test("update without any usable revision fails before sending", async () => {
    const calls = fakePortal({
      "GET /api/templates/norev-type": { status: 404, body: { error: "Template not found" } },
      "GET /api/templates": { templates: [{ ...template, id: "tpl-norev", type: "norev-type", revision: undefined }] },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "norev-type", "--task", "a", "--offset-days", "1"], io), 2);
    assert.match(io.errors.join("\n"), /--revision/);
    assert.equal(calls.some(({ method }) => method === "PUT"), false);
  });
  test("update --from-file pins the file and prefers its embedded pair over a fresh fetch", async () => {
    const file = path.join(dir, "saved.json");
    const saved = {
      ...template,
      version: 2,
      revision: "rev-saved",
      taskDefinitions: [{ refId: "a", description: "Saved A", offsetDays: 4 }],
    };
    writeFileSync(file, JSON.stringify(saved));
    const calls = fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": { template: { ...template, version: 3 } },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "tpl-1", "--from-file", file], io), 0);
    const put = calls.at(-1);
    assert.deepEqual({ expectedVersion: put.body.expectedVersion, revision: put.body.revision }, { expectedVersion: 2, revision: "rev-saved" });
    assert.equal(put.body.definition.id, undefined);
    assert.equal(put.body.definition.version, undefined);
    assert.equal(put.body.definition.revision, undefined);
    assert.deepEqual(put.body.definition.taskDefinitions, [{ refId: "a", description: "Saved A", offsetDays: 4 }]);
  });

  test("update rejects the removed --file option", async () => {
    const calls = fakePortal({ ...findRoutes });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "tpl-1", "--file", "a.json"], io), 2);
    assert.equal(calls.some((call) => call.method === "PUT"), false);
    assert.match(io.errors.join("\n"), /--from-file/);
  });

  test("a 409 surfaces the current pair as a conflict", async () => {
    fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": { status: 409, body: { error: "Template changed", code: "template_version_conflict", currentVersion: 9, currentTemplate: { ...template, version: 9, revision: "rev-9" } } },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "tpl-1", "--task", "a", "--offset-days", "1"], io), 5);
    assert.match(io.errors.join("\n"), /Current version is 9 \(revision rev-9\)/);
  });

  test("a 422 reports template lint issues as invalid input", async () => {
    const file = path.join(dir, "invalid-title.json");
    writeFileSync(file, JSON.stringify({
      ...template,
      taskDefinitions: [{ refId: "a", description: "x".repeat(81), offsetDays: 0 }],
    }));
    fakePortal({
      ...findRoutes,
      "PUT /api/templates/tpl-1": {
        status: 422,
        body: { error: "Template definition is invalid", code: "invalid-template", issues: ["task 'a' title must be at most 80 characters"] },
      },
    });
    const io = captureIo();
    assert.equal(await run(["templates", "update", "tpl-1", "--from-file", file], io), 6);
    assert.match(io.errors.join("\n"), /task 'a' title must be at most 80 characters/);
  });

  test("reset and delete confirm, version, and refuse Git templates in words", async () => {
    const git = { ...template, id: "tpl-git", type: "git-type", origin: "git", pinned: true };
    const calls = fakePortal({
      "GET /api/templates/tpl-git": { template: git },
      "GET /api/templates": { templates: [git] },
      "POST /api/templates/tpl-git/reset": { template: { ...git, pinned: false }, applied: true },
      "DELETE /api/templates/tpl-git": { status: 409, body: { error: "Only custom Templates can be deleted", code: "cannot-delete-git-template" } },
    });
    const confirm = captureIo();
    assert.equal(await run(["templates", "delete", "tpl-git"], confirm), 2);
    assert.match(confirm.errors.join("\n"), /--yes/);
    assert.equal(calls.some(({ method }) => method === "DELETE"), false);
    const io = captureIo();
    assert.equal(await run(["templates", "reset", "tpl-git"], io), 0);
    assert.deepEqual(calls.at(-1).body, { expectedVersion: 3, revision: "rev-1" });
    const refused = captureIo();
    assert.equal(await run(["templates", "delete", "tpl-git", "--yes"], refused), 5);
    assert.match(refused.errors.join("\n"), /Only custom Templates can be deleted/);
  });
});

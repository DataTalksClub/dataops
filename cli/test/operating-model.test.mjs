import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { captureIo, fakePortal, isolateConfig } from "./helpers.mjs";

isolateConfig();
const realFetch = globalThis.fetch;
const { run } = await import("../src/cli.mjs");

afterEach(() => { globalThis.fetch = realFetch; });

// Sanitized fixture in the loader's shape: invented units and functions.
const MODEL = {
  model: {
    revision: "invented-revision",
    loadedAt: "2043-02-03T10:00:00Z",
    freshness: "current",
    overviewDocumentId: "system.start-here.operating-model",
    businessUnits: [
      { id: "unit-a", tag: "A", name: "Example Unit", role: "Runs the example", revenueModel: "Sponsorship", priority: "high", separationRule: "" },
    ],
    functions: [
      { id: "fn-a", slug: "example", name: "Example Function", managerRoleId: "lead", managerTitle: "Example Lead", outcome: "Examples ship", currentCoverage: "covered", documentationCoverage: "full", documentId: "reference.start-here.function.example" },
    ],
    systems: [],
    gaps: [
      { id: "gap-a", priority: "P1", functionId: "fn-a", title: "Example Gap", outcome: "Gap closed", reason: "Missing", businessUnits: ["unit-a"], proposedSystemId: "", systemDocumentId: null, schedule: { kind: "deferred", label: "later" }, definitionStatus: "open" },
    ],
    assets: [],
    dependencies: [],
    lifecycles: [{ id: "reference.example.lifecycle", title: "Example Lifecycle", path: "example.md" }],
    roadmap: { id: "2043-q1", sessions: [{ id: "W1", title: "Example Week", proposedDate: "2043-01-05", goal: "Ship the example", documentId: "reference.example.week" }] },
    downloads: [],
  },
};

test("operating-model show prints the section counts", async () => {
  const calls = fakePortal({ "GET /api/operating-model": MODEL });
  const io = captureIo();
  assert.equal(await run(["operating-model", "show"], io), 0);
  assert.equal(calls.length, 1);
  const text = io.text();
  assert.match(text, /Operating Model/);
  assert.match(text, /business-units\s+1/);
  assert.match(text, /functions\s+1/);
  assert.match(text, /systems\s+0/);
  assert.match(text, /roadmap\s+1/);
});

test("operating-model show --section lists that section; --json returns its rows", async () => {
  fakePortal({ "GET /api/operating-model": MODEL });
  const io = captureIo();
  assert.equal(await run(["operating-model", "show", "--section", "functions"], io), 0);
  assert.match(io.text(), /fn-a\s+Example Function\s+Examples ship\s+Example Lead · covered/);
  assert.match(io.text(), /1 row \(functions\)\./);

  const jsonIo = captureIo();
  assert.equal(await run(["operating-model", "show", "--section", "roadmap", "--json"], jsonIo), 0);
  assert.deepEqual(jsonIo.json(), { section: "roadmap", items: MODEL.model.roadmap.sessions });

  const fullIo = captureIo();
  assert.equal(await run(["operating-model", "show", "--json"], fullIo), 0);
  assert.deepEqual(fullIo.json(), MODEL);
});

test("operating-model show refuses an unknown section before calling the portal", async () => {
  const calls = fakePortal({ "GET /api/operating-model": MODEL });
  assert.equal(await run(["operating-model", "show", "--section", "bogus"], captureIo()), 2);
  assert.equal(calls.length, 0);
});

test("help finds operating-model by topic", async () => {
  const io = captureIo();
  assert.equal(await run(["help", "operating"], io), 0);
  assert.match(io.text(), /operating-model/);
});

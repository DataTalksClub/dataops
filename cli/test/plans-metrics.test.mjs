import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolateConfig, fakePortal } from "./helpers.mjs";
isolateConfig();
const plans = await import("../src/commands/plans.mjs");
const metrics = await import("../src/commands/metrics.mjs");
const { FAMILIES } = await import("../src/cli.mjs");
const io = { print() {} };

test("the CLI has plans and metrics families and no marketing family", () => {
  assert.equal(FAMILIES.marketing, undefined);
  assert.deepEqual(Object.keys(FAMILIES.plans.commands).sort(), ["create", "goals", "list", "note", "show", "update"]);
  assert.deepEqual(Object.keys(FAMILIES.metrics.commands).sort(), ["keys", "list", "overview", "push"]);
});

test("plans CLI explicitly defers and later calibrates goals through the API", async () => {
  fakePortal({
    "POST /api/plans/deferred-plan/goals": ({ body }) => body,
    "PATCH /api/plans/deferred-plan/goals/search-clicks": ({ body }) => body,
  });
  const deferred = await plans.goals({
    _: ["add", "deferred-plan"], version: "1", ref: "search-clicks",
    baseline: "deferred", target: "deferred", json: true,
  }, io);
  assert.equal(deferred.baseline, null);
  assert.equal(deferred.target, null);
  assert.equal(deferred.window, "week");
  const measured = await plans.goals({
    _: ["update", "deferred-plan", "search-clicks"], version: "2",
    baseline: "5@2026-11-25", baselineNote: "First measurement",
    target: "10@2027-01-01", json: true,
  }, io);
  assert.deepEqual(measured.baseline, { value: 5, date: "2026-11-25", note: "First measurement" });
  assert.deepEqual(measured.target, { value: 10, date: "2027-01-01" });
});

test("plans CLI calls /api/plans with explicit versions and canonical fields", async () => {
  const calls = fakePortal({
    "GET /api/plans": ({ query }) => ({ items: [], query }),
    "POST /api/plans": ({ body }) => ({ ...body, version: 1 }),
    "PATCH /api/plans/cli-plan": ({ body }) => body,
    "POST /api/plans/cli-plan/notes": ({ body }) => body,
    "DELETE /api/plans/cli-plan/goals/clicks": ({ body }) => body,
  });
  const listed = await plans.listPlans({ _: [], status: "active", json: true }, io);
  assert.equal(listed.query.status, "active");
  const plan = await plans.create({
    _: [], id: "cli-plan", title: "CLI plan", owner: "operator", tags: "one,two",
    start: "2026-11-25", source: "Research=https://example.com/r", json: true,
  }, io);
  assert.equal(plan.ownerId, "operator");
  assert.deepEqual(plan.tags, ["one", "two"]);
  assert.equal(plan.startDate, "2026-11-25");
  assert.deepEqual(plan.sources, [{ name: "Research", url: "https://example.com/r" }]);
  await plans.update({ _: ["cli-plan"], version: "2", status: "active", json: true }, io);
  assert.equal(calls.at(-1).body.version, 2);
  assert.equal(calls.at(-1).body.status, "active");
  await assert.rejects(() => plans.update({ _: ["cli-plan"], title: "Unsafe", json: true }, io), /--version is required/);
  const note = await plans.note({ _: ["cli-plan"], version: "3", text: "Decided", ref: "t1", json: true }, io);
  assert.deepEqual(note, { text: "Decided", ref: "t1", version: 3 });
  await plans.goals({ _: ["remove", "cli-plan", "clicks"], version: "4", json: true }, io);
  assert.equal(calls.at(-1).body.version, 4);
});

test("metrics CLI pushes one snapshot or a batch file, lists series and reads keys", async () => {
  const calls = fakePortal({
    "GET /api/metrics/vocabulary": () => ({ metrics: [] }),
    "POST /api/metrics": ({ body }) => body,
    "POST /api/metrics/batch": ({ body }) => body,
    "GET /api/metrics": ({ query }) => ({ items: [], query }),
  });
  assert.deepEqual(await metrics.keys({ _: [], json: true }, io), { metrics: [] });
  const one = await metrics.push({
    _: [], metric: "gsc_nonbrand_clicks", scope: "site", source: "gsc",
    period: "2026-W48", value: "12", json: true,
  }, io);
  assert.equal(one.value, 12);
  assert.equal(one.metricKey, "gsc_nonbrand_clicks");
  assert.equal(one.replace, false);
  await assert.rejects(() => metrics.push({ _: [], metric: "gsc_nonbrand_clicks", value: "1", json: true }, io), /--scope/);
  const folder = mkdtempSync(path.join(tmpdir(), "dataops-metrics-cli-"));
  const file = path.join(folder, "metrics.json");
  writeFileSync(file, JSON.stringify({ snapshots: [{ metricKey: "aeo_named", scope: "panel:academy:chatgpt", source: "aeo-panel", period: "2026-W48", value: 0.35 }] }));
  const batch = await metrics.push({ _: [], file, replace: true, json: true }, io);
  assert.equal(batch.snapshots[0].value, 0.35);
  assert.equal(batch.replace, true);
  const listed = await metrics.list({ _: [], metric: "aeo_named", from: "2026-11-01", json: true }, io);
  assert.equal(listed.query.metricKey, "aeo_named");
  assert.equal(calls.at(-1).query.from, "2026-11-01");
});

test("metrics overview reads /api/metrics/overview and prints areas, the AI grid and watched queries", async () => {
  const metric = (over) => ({
    metricKey: "gsc_nonbrand_clicks", scope: "site", source: "gsc", label: "Google clicks, non-brand", unit: "count",
    direction: "up", form: "line", headline: true, window: "week", group: null,
    feed: { kind: "push", owner: "bots-management Search Console cron", cadence: "weekly", command: "dataops metrics push --file snapshots.json --replace" },
    status: "ok", statusReason: null, latest: { period: "2026-W48", periodEnd: "2026-11-29", value: 250 },
    previous: { period: "2026-W47", periodEnd: "2026-11-22", value: 200 }, delta: 50, deltaPct: 25,
    target: { value: 400, date: "2027-02-27", planId: "search-plan", planTitle: "Search", goalRef: "clicks" }, series: [], ...over,
  });
  const body = {
    week: "2026-W49", weeks: 8, from: "2026-10-05", to: "2026-11-29",
    areas: [{ key: "search", label: "Search and AI visibility", metrics: [
      metric(),
      metric({ label: "Academy non-brand impressions, 28 days", headline: false, status: "no-data", statusReason: "No data yet. Fed by the cron.", latest: null, previous: null, delta: null, deltaPct: null, target: null }),
    ] }],
    tables: {
      aiVisibility: { label: "Named in AI answers", status: "ok", engines: [{ key: "chatgpt", label: "ChatGPT" }], rows: [{ panel: "academy", label: "Academy", cells: [{ engine: "chatgpt", value: 0.4, delta: 0.1 }] }] },
      watchedQueries: { label: "Watched Google queries", status: "no-data", rows: [] },
    },
  };
  const calls = fakePortal({ "GET /api/metrics/overview": () => body });
  const lines = [];
  const result = await metrics.overview({ _: [], weeks: "8" }, { print: (l) => lines.push(l) });
  assert.equal(calls[0].query.weeks, "8");
  assert.equal(result.week, "2026-W49");
  const text = lines.join("\n");
  assert.match(text, /\* Google clicks, non-brand +250 \(2026-W48\) +\+50 \+25% +400 by 2027-02-27 \(search-plan\)/);
  assert.match(text, /Academy +40% \+10%/);
  assert.match(text, /No watched queries pushed yet\./);
  assert.match(text, /Academy non-brand impressions, 28 days: No data yet\. Fed by the cron\./);
  const quiet = [];
  await metrics.overview({ _: [], json: true }, { print: (l) => quiet.push(l) });
  assert.deepEqual(quiet, [], "--json output is printed by the CLI runner");
  await assert.rejects(() => metrics.overview({ _: [], weeks: "0" }, io), /--weeks/);
});

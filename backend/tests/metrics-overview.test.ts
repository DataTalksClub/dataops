import { before, after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { PutCommand } from "@aws-sdk/lib-dynamodb";
import { CreateTableCommand } from "@aws-sdk/client-dynamodb";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";
import { getClient } from "../src/db/client";
import { handleMetricsRoutes } from "../src/routes/metrics";
import { handlePlanRoutes } from "../src/routes/plans";
import {
  STALE_AFTER_DAYS,
  buildOverview,
  overviewWindow,
  resolveTarget,
  rolling28,
  statusReason,
  summarize,
  type Feed,
  type Point,
} from "../src/metrics/overview";
import { derivedSeries, memoizedSources, type FeedSources } from "../src/metrics/feeds";
import { isoWeek, periodRange, vocabulary } from "../src/metrics/model";
import type { Plan } from "../src/plans/model";
import { berlinToday } from "../src/calendar/ownerCalendarOverlay";

const fake = (c: unknown = {}) => c as DynamoDBDocumentClient;
const point = (period: string, value: number): Point => ({
  period,
  periodEnd: periodRange(period).to,
  value,
});
const push: Feed = { kind: "push", owner: "test cron", cadence: "weekly", command: "dataops metrics push --file f" };
const derived: Feed = { kind: "derived", owner: "DataOps", cadence: "computed on read", command: "x", basis: "Academy leads" };
const series = { metricKey: "gsc_nonbrand_clicks", scope: "site", source: "gsc" };

describe("overview window, status, staleness and delta", () => {
  it("shows complete weeks ending last week and names the current week", () => {
    const w = overviewWindow("2026-12-02", 26);
    assert.equal(w.week, "2026-W49");
    assert.equal(w.lastWeek, "2026-W48");
    assert.equal(w.to, "2026-11-29");
    assert.equal(w.from, periodRange("2026-W23").from);
  });
  it("computes latest, previous, delta and deltaPct", () => {
    const s = summarize([point("2026-W47", 80), point("2026-W48", 100)], "2026-12-02");
    assert.equal(s.status, "ok");
    assert.deepEqual(s.latest, point("2026-W48", 100));
    assert.deepEqual(s.previous, point("2026-W47", 80));
    assert.equal(s.delta, 20);
    assert.equal(s.deltaPct, 25);
  });
  it("has no deltaPct from a zero previous value and no delta from one point", () => {
    assert.equal(summarize([point("2026-W47", 0), point("2026-W48", 3)], "2026-12-02").deltaPct, null);
    const one = summarize([point("2026-W48", 3)], "2026-12-02");
    assert.equal(one.previous, null);
    assert.equal(one.delta, null);
    assert.equal(one.deltaPct, null);
  });
  it("keeps share deltas free of float noise", () => {
    assert.equal(summarize([point("2026-W47", 0.4), point("2026-W48", 0.55)], "2026-12-02").delta, 0.15);
  });
  it("is stale once the latest week ended more than eight days ago, no-data without points", () => {
    const end = periodRange("2026-W47").to; // Sunday 2026-11-22
    const day = (n: number) => new Date(+new Date(end) + n * 86400000).toISOString().slice(0, 10);
    assert.equal(summarize([point("2026-W47", 1)], day(STALE_AFTER_DAYS)).status, "ok");
    assert.equal(summarize([point("2026-W47", 1)], day(STALE_AFTER_DAYS + 1)).status, "stale");
    assert.equal(summarize([], "2026-12-02").status, "no-data");
  });
  it("explains stale and missing feeds with the owner and the exact fix", () => {
    assert.equal(statusReason("ok", point("2026-W48", 1), push, series, "2026-12-02", "2026-W48"), null);
    assert.equal(
      statusReason("stale", point("2026-W45", 1), push, series, "2026-12-02", "2026-W48"),
      "Last value 2026-W45, 3 weeks old. Feed: test cron, weekly.",
    );
    assert.equal(
      statusReason("no-data", null, push, series, "2026-12-02", "2026-W48"),
      "No data yet. Fed by the test cron (weekly). Push by hand: dataops metrics push --metric gsc_nonbrand_clicks --scope site --source gsc --period 2026-W48 --value N",
    );
    assert.equal(
      statusReason("no-data", null, derived, series, "2026-12-02", "2026-W48"),
      "No data yet. Computed from Academy leads; none recorded in this range.",
    );
  });
  it("turns weekly values into rolling 28-day totals only where four weeks exist", () => {
    const rolled = rolling28([
      point("2026-W44", 1),
      point("2026-W45", 2),
      point("2026-W46", 3),
      point("2026-W47", 4),
      point("2026-W48", 5),
    ]);
    assert.deepEqual(rolled.map((p) => [p.period, p.value]), [["2026-W47", 10], ["2026-W48", 14]]);
    assert.deepEqual(rolling28([point("2026-W44", 1), point("2026-W46", 3), point("2026-W47", 4), point("2026-W48", 5)]).map((p) => p.period), []);
  });
});

describe("target resolution from plan goals", () => {
  const goal = (ref: string, target: { value: number; date: string } | null, extra: Record<string, unknown> = {}) => ({
    ref,
    title: ref,
    ...series,
    baseline: target ? { value: 0, date: "2026-01-01", note: "n" } : null,
    target,
    window: "week",
    ...extra,
  });
  const plan = (id: string, status: string, goals: unknown[]) =>
    ({ id, title: `Plan ${id}`, status, goals }) as unknown as Plan;
  it("reads the target of an active plan's goal on the same series", () => {
    assert.deepEqual(
      resolveTarget([plan("p1", "active", [goal("clicks", { value: 300, date: "2027-02-27" })])], series, "2026-12-02"),
      { value: 300, date: "2027-02-27", planId: "p1", planTitle: "Plan p1", goalRef: "clicks" },
    );
  });
  it("ignores draft, paused and done plans, deferred targets and other series", () => {
    const plans = [
      plan("draft", "draft", [goal("a", { value: 1, date: "2027-01-01" })]),
      plan("done", "done", [goal("b", { value: 2, date: "2027-01-01" })]),
      plan("act", "active", [
        goal("deferred", null),
        goal("other-scope", { value: 3, date: "2027-01-01" }, { scope: "prefix:https://example.com/" }),
        goal("other-source", { value: 4, date: "2027-01-01" }, { source: "manual" }),
      ]),
    ];
    assert.equal(resolveTarget(plans, series, "2026-12-02"), null);
  });
  it("prefers the nearest upcoming target date across plans, else the latest past one", () => {
    const plans = [
      plan("late", "active", [goal("x", { value: 900, date: "2027-06-30" })]),
      plan("soon", "active", [goal("y", { value: 500, date: "2027-02-27" })]),
      plan("past", "active", [goal("z", { value: 100, date: "2026-10-01" })]),
    ];
    assert.equal(resolveTarget(plans, series, "2026-12-02")!.planId, "soon");
    assert.equal(resolveTarget(plans, series, "2027-03-01")!.planId, "late");
    assert.equal(resolveTarget(plans, series, "2027-07-01")!.planId, "late");
    assert.equal(resolveTarget([plans[2]], series, "2026-12-02")!.planId, "past");
  });
});

describe("derived series with fake sources", () => {
  const sources = (over: Partial<FeedSources>): FeedSources => ({
    academyPageviews: async () => [],
    academyLeads: async () => [],
    deals: async () => [],
    newsletterIssues: async () => [],
    ...over,
  });
  const range = (scope: string) => ({ scope, from: "2026-11-16", to: "2026-11-29", today: "2026-12-02" });
  const pv = (date: string, page: string, count: number, source = "newsletter") => ({
    pk: `PV#${date}`,
    sk: `https://example.com/academy/${page}|${source}|email|c|s`,
    count,
  });
  const lead = (created: string, track: string, extra: Record<string, unknown> = {}) => ({
    pk: `SIGNUP#${created}${track}`,
    sk: "SOURCE#shortlist",
    created_at: `${created}T10:00:00Z`,
    track,
    email: `${created}-${track}@example.com`,
    ...extra,
  });

  it("academy_signups counts non-test leads per week with visits, confirmed and conversion", async () => {
    const registry = derivedSeries(
      sources({
        academyPageviews: async () => [
          pv("2026-11-17", "ai-engineering", 100),
          pv("2026-11-18", "agentic-engineering", 100),
          pv("2026-11-18", "ai-engineering", 50, "test"),
          pv("2026-11-24", "ai-engineering", 0),
        ],
        academyLeads: async () => [
          lead("2026-11-17", "ai-engineering"),
          lead("2026-11-18", "agentic-engineering", { status: "pending" }),
          lead("2026-11-18", "ai-engineering", { is_test: true }),
          lead("2026-11-30", "ai-engineering"),
        ],
      }),
    );
    const site = await registry.academy_signups(fake(), range("site"));
    assert.deepEqual(site.map((s) => [s.period, s.value, s.details]), [
      ["2026-W47", 2, { visits: 200, confirmed: 1, conversion: 0.01 }],
      ["2026-W48", 0, { visits: 0, confirmed: 0, conversion: null }],
    ]);
    assert.equal(site[0].source, "dataops");
    assert.equal(site[0].unit, "count");
    const track = await registry.academy_signups(fake(), range("track:ai-engineering"));
    assert.deepEqual(track[0].details, { visits: 100, confirmed: 1, conversion: 0.01 });
    assert.equal(track[0].value, 1);
  });

  it("sponsor_inquiries counts deals opened per week by createdAt, without imported deals", async () => {
    const registry = derivedSeries(
      sources({
        deals: async () => [
          { id: "1", createdAt: "2026-11-17T09:00:00Z", sourceType: "portal" },
          { id: "2", createdAt: "2026-11-19T09:00:00Z", sourceType: "email" },
          { id: "3", createdAt: "2026-11-18T09:00:00Z", sourceType: "import" },
          { id: "4", createdAt: "2026-12-01T09:00:00Z", sourceType: "portal" },
        ],
      }),
    );
    const rows = await registry.sponsor_inquiries(fake(), range("site"));
    assert.deepEqual(rows.map((s) => [s.period, s.value]), [["2026-W47", 2], ["2026-W48", 0]]);
    // The current week is never a final observation.
    const current = await registry.sponsor_inquiries(fake(), { scope: "site", from: "2026-11-30", to: "2026-12-06", today: "2026-12-02" });
    assert.deepEqual(current, []);
  });

  it("academy_visits and newsletter_clicks keep their derivation behind the registry", async () => {
    const registry = derivedSeries(
      sources({
        academyPageviews: async () => [pv("2026-11-17", "ai-engineering", 7), pv("2026-11-25", "ai-engineering", 3)],
        newsletterIssues: async () => [
          { id: "a", cardId: "c1", publicationDate: "2026-11-17", stats: { clicks: 541 } },
          { id: "b", cardId: "c2", publicationDate: "2026-11-24" },
        ],
      }),
    );
    assert.deepEqual((await registry.academy_visits(fake(), range("site"))).map((s) => [s.period, s.value]), [
      ["2026-W47", 7],
      ["2026-W48", 3],
    ]);
    // A week with an issue lacking statistics is unknown, not zero.
    assert.deepEqual((await registry.newsletter_clicks(fake(), range("site"))).map((s) => [s.period, s.value]), [["2026-W47", 541]]);
    assert.deepEqual((await registry.newsletter_clicks(fake(), range("issue:a"))).map((s) => [s.period, s.value]), [["2026-W47", 541]]);
  });

  it("memoized sources read each table once per overview", async () => {
    let reads = 0;
    const memo = memoizedSources(sources({ academyPageviews: async () => (reads++, []) }));
    const registry = derivedSeries(memo);
    await registry.academy_visits(fake(), range("site"));
    await registry.academy_signups(fake(), range("site"));
    assert.equal(reads, 1);
  });
});

describe("GET /api/metrics/overview", () => {
  let c: DynamoDBDocumentClient;
  const academyTable = "test-academy-signups";
  const saved: Record<string, string | undefined> = {};
  before(async () => {
    const port = await startLocal();
    c = await getClient(port);
    await createTables(c);
    // The Academy table lives in another account in production; here it is a
    // throwaway local table reached through the SDK's endpoint override.
    for (const k of ["ACADEMY_SIGNUPS_TABLE", "ACADEMY_SIGNUPS_REGION", "ACADEMY_SIGNUPS_READER_ROLE_ARN", "AWS_ENDPOINT_URL_DYNAMODB", "AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"])
      saved[k] = process.env[k];
    Object.assign(process.env, {
      ACADEMY_SIGNUPS_TABLE: academyTable,
      ACADEMY_SIGNUPS_REGION: "us-east-1",
      ACADEMY_SIGNUPS_READER_ROLE_ARN: "",
      AWS_ENDPOINT_URL_DYNAMODB: `http://127.0.0.1:${port}`,
      AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID || "local",
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY || "local",
    });
    await c.send(
      new CreateTableCommand({
        TableName: academyTable,
        BillingMode: "PAY_PER_REQUEST",
        AttributeDefinitions: [
          { AttributeName: "pk", AttributeType: "S" },
          { AttributeName: "sk", AttributeType: "S" },
        ],
        KeySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "sk", KeyType: "RANGE" },
        ],
      }),
    );
  });
  after(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await stopLocal();
  });
  async function call(handler: typeof handleMetricsRoutes, method: string, path: string, body?: unknown, q: Record<string, string> = {}) {
    const result = await handler(
      path,
      method,
      { httpMethod: method, path, headers: { "x-user-id": "test-actor" }, queryStringParameters: q, body: body === undefined ? null : JSON.stringify(body) },
      c,
    );
    return { status: result.statusCode, body: JSON.parse(result.body) };
  }
  const weekAgo = (n: number) => isoWeek(new Date(+new Date(berlinToday()) - n * 7 * 86400000).toISOString());

  it("rejects an invalid weeks parameter", async () => {
    assert.equal((await call(handleMetricsRoutes, "GET", "/api/metrics/overview", undefined, { weeks: "0" })).status, 400);
    assert.equal((await call(handleMetricsRoutes, "GET", "/api/metrics/overview", undefined, { weeks: "x" })).status, 400);
  });

  it("returns every adopted metric with feed, status, change, goal target, series and the two tables", async () => {
    const lastWeek = weekAgo(1);
    const visitDay = periodRange(lastWeek).from;
    await c.send(new PutCommand({ TableName: academyTable, Item: { pk: `PV#${visitDay}`, sk: "https://example.com/academy/ai-engineering|newsletter|email|c|s", count: 40 } }));
    await c.send(new PutCommand({ TableName: academyTable, Item: { pk: "SIGNUP#one", sk: "SOURCE#shortlist", created_at: `${visitDay}T09:00:00Z`, track: "ai-engineering", email: "one@example.com" } }));
    const snap = (metricKey: string, scope: string, source: string, period: string, value: number) => ({ metricKey, scope, source, period, value });
    const pushed = await call(handleMetricsRoutes, "POST", "/api/metrics/batch", {
      snapshots: [
        snap("gsc_nonbrand_clicks", "site", "gsc", weekAgo(2), 200),
        snap("gsc_nonbrand_clicks", "site", "gsc", lastWeek, 250),
        snap("gsc_nonbrand_clicks", "queryset:de-courses", "gsc", weekAgo(5), 9),
        snap("aeo_named", "panel:academy:chatgpt", "aeo-panel", weekAgo(2), 0.3),
        snap("aeo_named", "panel:academy:chatgpt", "aeo-panel", lastWeek, 0.4),
        snap("aeo_named", "panel:zoomcamp:perplexity", "aeo-panel", lastWeek, 0.8),
        snap("gsc_avg_position", "query:mlops zoomcamp", "gsc", weekAgo(2), 9.5),
        snap("gsc_avg_position", "query:mlops zoomcamp", "gsc", lastWeek, 8.5),
        snap("gsc_clicks", "query:mlops zoomcamp", "gsc", lastWeek, 31),
      ],
    });
    assert.equal(pushed.status, 200, JSON.stringify(pushed));
    assert.equal(
      (await call(handleMetricsRoutes, "POST", "/api/metrics", snap("aeo_named", "panel:academy:chatgpt", "aeo-panel", weekAgo(3), 7))).status,
      400,
      "a share is 0-1",
    );
    const plan = (body: unknown, path = "/api/plans", method = "POST") =>
      call(handlePlanRoutes as typeof handleMetricsRoutes, method, path, body);
    assert.equal((await plan({ id: "search-plan", title: "Search plan", status: "active" })).status, 201);
    assert.equal(
      (await plan({ version: 1, ref: "clicks", title: "Clicks", ...{ metricKey: "gsc_nonbrand_clicks", scope: "site", source: "gsc" }, window: "week", baseline: { value: 200, date: "2026-11-01", note: "seed" }, target: { value: 400, date: "2099-02-27" } }, "/api/plans/search-plan/goals")).status,
      201,
    );

    const res = await call(handleMetricsRoutes, "GET", "/api/metrics/overview", undefined, { weeks: "4" });
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const o = res.body;
    assert.equal(o.weeks, 4);
    assert.equal(o.week, isoWeek(berlinToday()));
    assert.equal(o.to, periodRange(lastWeek).to);
    assert.deepEqual(o.areas.map((a: any) => a.key), ["funnel", "audience", "search", "revenue"]);
    const all = o.areas.flatMap((a: any) => a.metrics);
    assert.equal(all.length, vocabulary.overview.metrics.length);
    const find = (k: string, scope = "site") => all.find((m: any) => m.metricKey === k && m.scope === scope);

    const clicks = find("gsc_nonbrand_clicks");
    assert.equal(clicks.status, "ok");
    assert.equal(clicks.statusReason, null);
    assert.equal(clicks.headline, true);
    assert.equal(clicks.form, "line");
    assert.deepEqual(clicks.feed, { kind: "push", owner: "bots-management Search Console cron", cadence: "weekly, Monday 09:00 Berlin", command: "dataops metrics push --file snapshots.json --replace" });
    assert.deepEqual(clicks.latest, { period: lastWeek, periodEnd: periodRange(lastWeek).to, value: 250 });
    assert.equal(clicks.previous.value, 200);
    assert.equal(clicks.delta, 50);
    assert.equal(clicks.deltaPct, 25);
    assert.deepEqual(clicks.target, { value: 400, date: "2099-02-27", planId: "search-plan", planTitle: "Search plan", goalRef: "clicks" });
    assert.deepEqual(clicks.series.map((p: any) => p.value), [200, 250]);

    assert.equal(find("gsc_nonbrand_clicks", "queryset:de-courses").status, "stale");
    const impressions = find("gsc_nonbrand_impressions", "prefix:https://datatalks.club/academy/");
    assert.equal(impressions.status, "no-data");
    assert.match(impressions.statusReason, /^No data yet\. Fed by the bots-management Search Console cron .*--metric gsc_nonbrand_impressions --scope prefix:https:\/\/datatalks\.club\/academy\/ --source gsc --period /);
    assert.equal(impressions.target, null);

    const signups = find("academy_signups");
    assert.equal(signups.form, "funnel");
    assert.equal(signups.status, "ok");
    assert.deepEqual(signups.latest.details, { visits: 40, confirmed: 1, conversion: 0.025 });
    assert.equal(signups.series.length, 4);
    assert.equal(find("academy_visits").latest.value, 40);
    const sponsors = find("sponsor_inquiries");
    assert.equal(sponsors.window, "rolling28");
    assert.equal(sponsors.status, "ok");
    assert.equal(sponsors.latest.value, 0);

    const gpt = find("aeo_named", "panel:academy:chatgpt");
    assert.equal(gpt.group, "aeo-named");
    assert.equal(gpt.unit, "share");
    assert.equal(gpt.delta, 0.1);

    const grid = o.tables.aiVisibility;
    assert.equal(grid.status, "ok");
    assert.deepEqual(grid.engines.map((e: any) => e.key), ["chatgpt", "perplexity", "google-aio"]);
    const academy = grid.rows.find((r: any) => r.panel === "academy");
    assert.deepEqual(academy.cells[0], { engine: "chatgpt", scope: "panel:academy:chatgpt", period: lastWeek, value: 0.4, previous: 0.3, delta: 0.1, evidenceUrl: null });
    assert.equal(academy.cells[2].value, null);
    assert.equal(grid.rows.find((r: any) => r.panel === "zoomcamp").cells[1].value, 0.8);

    const queries = o.tables.watchedQueries;
    assert.equal(queries.status, "ok");
    assert.deepEqual(queries.rows, [
      { query: "mlops zoomcamp", scope: "query:mlops zoomcamp", period: lastWeek, position: { value: 8.5, previous: 9.5, delta: -1 }, clicks: { value: 31, previous: null, delta: null } },
    ]);
  });

  it("reports a failing derived feed on its metric instead of failing the page", async () => {
    const o = await buildOverview(c, {
      weeks: 2,
      plans: [],
      registry: { ...derivedSeries(), academy_signups: async () => { throw new Error("reader role denied"); } },
    });
    const signups = o.areas.flatMap((a) => a.metrics).find((m) => m.metricKey === "academy_signups")!;
    assert.equal(signups.status, "no-data");
    assert.equal(signups.statusReason, "Could not read the feed: reader role denied");
  });
});

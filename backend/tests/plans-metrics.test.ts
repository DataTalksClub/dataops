import { before, after, describe, it } from "node:test";
import assert from "node:assert/strict";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { QueryCommand, TransactWriteCommand } from "@aws-sdk/lib-dynamodb";
import { createTables, startLocal, stopLocal } from "../scripts/local-dynamodb";
import { getClient } from "../src/db/client";
import { handleTaskRoutes } from "../src/routes/tasks";
import { handlePlanRoutes } from "../src/routes/plans";
import { handleMetricsRoutes } from "../src/routes/metrics";
import { TABLE_MARKETING } from "../src/db/tableNames";
import {
  pushSnapshots,
  seriesKey,
  snapshotKey,
  getMetricsRow,
} from "../src/metrics/store";
import { periodRange, isoWeek, type Snapshot } from "../src/metrics/model";
import { goalProgress, validateGoal, type Goal } from "../src/plans/model";
import { seriesSnapshots, accumulateAcademyVisits } from "../src/metrics/series";
import { isScopedTokenRequestAllowed } from "../src/auth/tokenScopes";
import { berlinToday } from "../src/calendar/ownerCalendarOverlay";

const snapshot = {
  metricKey: "gsc_nonbrand_clicks",
  scope: "page:https://example.com/a#fragment",
  source: "gsc",
  period: "2026-W47",
  value: 10,
  unit: "count",
} as Snapshot;
const goal = {
  ref: "search-clicks",
  title: "Search clicks",
  metricKey: "gsc_nonbrand_clicks",
  scope: "site",
  source: "gsc",
  baseline: { value: 0, date: "2026-11-01", note: "Synthetic test" },
  target: { value: 100, date: "2027-01-01" },
  window: "week",
} as Goal;

describe("plans and metrics contract", () => {
  let c: DynamoDBDocumentClient;
  before(async () => {
    c = await getClient(await startLocal());
    await createTables(c);
  });
  after(stopLocal);
  async function call(
    handler: typeof handlePlanRoutes,
    method: string,
    path: string,
    body?: any,
    q: Record<string, string> = {},
  ) {
    const result = await handler(
      path,
      method,
      {
        httpMethod: method,
        path,
        headers: { "x-user-id": "test-actor" },
        queryStringParameters: q,
        body: body === undefined ? null : JSON.stringify(body),
      },
      c,
    );
    return { status: result.statusCode, body: JSON.parse(result.body) };
  }
  const request = (method: string, path: string, body?: any, q: Record<string, string> = {}) =>
    call(handlePlanRoutes, method, `/api${path}`, body, q);
  const metricsRequest = (method: string, path: string, body?: any, q: Record<string, string> = {}) =>
    call(handleMetricsRoutes, method, `/api/metrics${path}`, body, q);
  it("creates a registry-backed plan, protects goal edits with plan version and appends attributed notes", async () => {
    const made = await request("POST", "/plans", {
      id: "test-plan",
      title: "Synthetic plan",
    });
    assert.equal(made.status, 201, JSON.stringify(made));
    assert.equal(
      (await request("GET", "/plans")).body.items[0].id,
      "test-plan",
    );
    assert.equal(
      (
        await request("POST", "/plans/test-plan/goals", {
          ...goal,
          version: 99,
        })
      ).status,
      409,
    );
    const added = await request("POST", "/plans/test-plan/goals", {
      ...goal,
      version: 1,
    });
    assert.equal(added.status, 201, JSON.stringify(added));
    assert.equal(
      (await request("GET", "/plans/test-plan/goals/search-clicks")).body
        .status,
      "no-data",
    );
    assert.equal(
      (
        await request("POST", "/plans/test-plan/notes", {
          version: 2,
          text: "Synthetic note",
          ref: "test",
        })
      ).status,
      200,
    );
    assert.equal(
      (await request("PATCH", "/plans/test-plan", { version: 3, goals: [] }))
        .status,
      400,
      "embedded goals cannot bypass goal validation",
    );
    const list = await c.send(
      new QueryCommand({
        TableName: TABLE_MARKETING,
        KeyConditionExpression: "PK=:pk",
        ExpressionAttributeValues: { ":pk": "PLANS" },
      }),
    );
    assert.equal(list.Items?.[0].id, "test-plan");
  });
  it("validates all snapshots before writing, uses safe keys, deduplicates, replaces with history and keeps latest on older pushes", async () => {
    assert.ok(!seriesKey(snapshot).includes("#"));
    assert.ok(!snapshotKey(snapshot).SK.includes("#"));
    const invalid = {
      ...snapshot,
      scope: "site",
      metricKey: "waitlist_signups",
    };
    await assert.rejects(
      () => pushSnapshots(c, [snapshot, invalid], {}, "test"),
      /Unknown metricKey/,
    );
    assert.equal(await getMetricsRow(c, snapshotKey(snapshot)), undefined);
    const pushed = await pushSnapshots(c, [snapshot], {}, "test");
    assert.equal(pushed.inserted, 1);
    assert.equal((await pushSnapshots(c, [snapshot], {}, "test")).unchanged, 1);
    await assert.rejects(
      () => pushSnapshots(c, [{ ...snapshot, value: 11 }], {}, "test"),
      /different value/,
    );
    const replaced = await pushSnapshots(
      c,
      [{ ...snapshot, value: 11 }],
      { replace: true },
      "test",
    );
    assert.equal(replaced.items[0].history[0].value, 10);
    await pushSnapshots(
      c,
      [{ ...snapshot, period: "2026-W46", value: 100 }],
      {},
      "test",
    );
    const latest = await getMetricsRow(c, {
      PK: "METRICS",
      SK: seriesKey(snapshot),
    });
    assert.equal(latest?.period, "2026-W47");
    assert.equal(latest?.value, 11);
    const provisional = { ...snapshot, scope: "site", provisional: true };
    await pushSnapshots(c, [provisional], {}, "test");
    assert.equal(
      (
        await pushSnapshots(
          c,
          [{ ...provisional, value: 30, provisional: false }],
          {},
          "test",
        )
      ).items[0].value,
      30,
    );
  });
  it("concurrent identical pushes converge and a conflicting batch never partially writes", async () => {
    const same = { ...snapshot, scope: "page:https://example.com/concurrent" };
    const results = await Promise.all([
      pushSnapshots(c, [same], {}, "one"),
      pushSnapshots(c, [same], {}, "two"),
    ]);
    assert.equal(
      results.reduce((n, r) => n + r.inserted, 0),
      1,
    );
    assert.equal(
      results.reduce((n, r) => n + r.unchanged, 0),
      1,
    );
    const fresh = { ...same, period: "2026-W48" };
    await assert.rejects(
      () => pushSnapshots(c, [fresh, { ...same, value: 99 }], {}, "test"),
      /different value/,
    );
    assert.equal(await getMetricsRow(c, snapshotKey(fresh)), undefined);
  });
  it("uses an atomic DynamoDB transaction for snapshots and latest series index with version guards", async () => {
    const seen: any[] = [];
    const fake = {
      send: async (command: any) => {
        seen.push(command);
        return {};
      },
    } as unknown as DynamoDBDocumentClient;
    // Use the production branch of transactWrite; restore emulation after inspecting the command.
    const {
      disableLocalTransactionEmulation,
      enableLocalTransactionEmulation,
    } = await import("../src/db/client");
    disableLocalTransactionEmulation();
    try {
      await pushSnapshots(fake, [snapshot], {}, "test");
    } finally {
      enableLocalTransactionEmulation();
    }
    const tx = seen.find((v) => v instanceof TransactWriteCommand);
    assert.ok(tx);
    assert.equal(tx.input.TransactItems.length, 2);
    assert.equal(tx.input.TransactItems[1].Put.Item.PK, "METRICS");
    assert.equal(
      tx.input.TransactItems[0].Put.ConditionExpression,
      "attribute_not_exists(PK)",
    );
  });
  it("rolls back the entire snapshot batch and index on an injected transaction failure", async () => {
    const one = { ...snapshot, scope: "page:https://example.com/rollback" };
    const two = { ...one, period: "2026-W48" };
    process.env.LOCAL_TRANSACTION_TEST_FAIL_AFTER = "2";
    try {
      await assert.rejects(
        () => pushSnapshots(c, [one, two], {}, "test"),
        /Injected/,
      );
    } finally {
      delete process.env.LOCAL_TRANSACTION_TEST_FAIL_AFTER;
    }
    assert.equal(await getMetricsRow(c, snapshotKey(one)), undefined);
    assert.equal(await getMetricsRow(c, snapshotKey(two)), undefined);
    assert.equal(
      await getMetricsRow(c, { PK: "METRICS", SK: seriesKey(one) }),
      undefined,
    );
  });
  it("reads newsletter_clicks from existing newsletter statistics with source dataops", async () => {
    const { createNewsletterIssue, buildNewsletterIssue } = await import(
      "../src/db/newsletterIssues"
    );
    await createNewsletterIssue(
      c,
      buildNewsletterIssue(
        {
          kind: "weekly",
          publicationDate: "2020-11-24",
          title: "Synthetic newsletter",
          stats: { clicks: 42, recordedAt: "2020-11-25" },
          slots: [],
        } as any,
        "test-newsletter",
      ),
    );
    const rows = await seriesSnapshots(
      c,
      {
        metricKey: "newsletter_clicks",
        scope: "issue:test-newsletter",
        source: "dataops",
      },
      "2020-11-23",
      "2020-11-29",
    );
    assert.equal(rows.find((s) => s.period === "2020-W48")?.value, 42);
  });
  it("does not turn missing newsletter statistics or partial weeks into final observations", async () => {
    const { createNewsletterIssue, buildNewsletterIssue } = await import(
      "../src/db/newsletterIssues"
    );
    const make = async (id: string, date: string, clicks?: number) => {
      await createNewsletterIssue(c, buildNewsletterIssue({
        kind: "weekly",
        publicationDate: date,
        title: "Synthetic metric completeness test",
        stats: clicks === undefined ? undefined : { clicks, recordedAt: date },
        slots: [],
      } as any, id));
    };
    const series = { metricKey: "newsletter_clicks", scope: "site", source: "dataops" };
    await make("metrics-known-clicks", "2020-10-06", 12);
    await make("metrics-unknown-clicks", "2020-10-07");
    await make("metrics-zero-clicks", "2020-10-13", 0);
    // One missing issue makes the site's whole weekly sum unknown, even when
    // another issue has measured clicks. Explicit measured zero remains data.
    const rows = await seriesSnapshots(c, series, "2020-10-05", "2020-10-18");
    assert.deepEqual(rows.map((s) => [s.period, s.value]), [["2020-W42", 0]]);
    assert.deepEqual(await seriesSnapshots(c, {
      ...series, scope: "issue:metrics-unknown-clicks",
    }, "2020-10-05", "2020-10-11"), []);
    assert.deepEqual(await seriesSnapshots(c, {
      ...series, scope: "issue:metrics-nonexistent",
    }, "2020-10-05", "2020-10-11"), []);
    assert.deepEqual(await seriesSnapshots(c, series, "2020-10-14", "2020-10-18"), []);
    assert.deepEqual(await seriesSnapshots(c, series, "2020-10-12", "2020-10-16"), []);

    const today = berlinToday();
    await make("metrics-current-week", today, 9);
    // Even explicitly requesting the entire current week cannot make its
    // in-progress counters a final weekly measurement.
    const currentWeek = periodRange(isoWeek(today));
    assert.deepEqual(await seriesSnapshots(c, {
      ...series, scope: "issue:metrics-current-week",
    }, currentWeek.from, currentWeek.to), []);
  });
  it("serves the trimmed vocabulary and pushes and lists snapshots over /api/metrics", async () => {
    const vocabulary = (await metricsRequest("GET", "/vocabulary")).body;
    const keys = vocabulary.metrics.map((m: any) => m.key);
    assert.ok(keys.includes("gsc_nonbrand_clicks"));
    for (const removed of ["domain_rating", "referring_domains", "serp_position", "bing_clicks", "aeo_cited"])
      assert.ok(!keys.includes(removed), removed);
    assert.equal(vocabulary.weeklyLimit, undefined);
    assert.equal(vocabulary.prompts, undefined);
    const series = { metricKey: "gsc_nonbrand_impressions", scope: "site", source: "gsc" };
    const pushed = await metricsRequest("POST", "", { ...series, period: "2026-W40", value: 5 });
    assert.equal(pushed.status, 200, JSON.stringify(pushed));
    assert.equal(pushed.body.inserted, 1);
    const batch = await metricsRequest("POST", "/batch", {
      snapshots: [{ ...series, period: "2026-W41", value: 6 }],
    });
    assert.equal(batch.status, 200, JSON.stringify(batch));
    const listed = await metricsRequest("GET", "", undefined, series);
    assert.deepEqual(listed.body.items.map((s: any) => s.value), [5, 6]);
    assert.equal(
      (await metricsRequest("POST", "", { metricKey: "domain_rating", scope: "domain:example.com", source: "manual", period: "2026-11", value: 5 })).status,
      400,
    );
    assert.equal((await metricsRequest("GET", "/missing")).status, 404);
  });
  it("lists and links ad-hoc Tasks whose subject is a plan", async () => {
    const tasks = (method: string, path: string, body?: any, q: Record<string, string> = {}) =>
      call(handleTaskRoutes as any, method, path, body, q);
    const missing = await tasks("POST", "/api/tasks", {
      description: "Orphan", date: "2026-12-10", subject: { type: "plan", id: "no-such-plan" },
    });
    assert.equal(missing.status, 404, JSON.stringify(missing));
    const legacy = await tasks("POST", "/api/tasks", {
      description: "Old subject", date: "2026-12-10", subject: { type: "marketing-step", id: "test-plan:s-1" },
    });
    assert.equal(legacy.status, 400);
    const made = await tasks("POST", "/api/tasks", {
      description: "Write the vs article", date: "2026-12-10", subject: { type: "plan", id: "test-plan" },
    });
    assert.equal(made.status, 201, JSON.stringify(made));
    await tasks("POST", "/api/tasks", { description: "Unrelated", date: "2026-12-10" });
    const listed = await tasks("GET", "/api/tasks", undefined, { subjectType: "plan", subjectId: "test-plan" });
    assert.equal(listed.status, 200, JSON.stringify(listed));
    assert.deepEqual(listed.body.tasks.map((t: any) => t.id), [made.body.id]);
    assert.deepEqual(
      { label: listed.body.tasks[0].subject.label, href: listed.body.tasks[0].subject.href },
      { label: "Synthetic plan", href: "/plans/test-plan" },
    );
    assert.equal((await tasks("GET", "/api/tasks", undefined, { subjectType: "plan" })).status, 400);
  });

  it("accepts weekly Academy linking domains and Moz Domain Authority goals", async () => {
    const made = await request("POST", "/plans", {
      id: "authority-test-plan",
      title: "Synthetic authority plan",
    });
    assert.equal(made.status, 201, JSON.stringify(made));

    const vocabulary = await metricsRequest("GET", "/vocabulary");
    assert.equal(vocabulary.status, 200);
    const cases = [
      {
        metricKey: "linking_domains_academy",
        source: "treg-seranking",
        scope: "prefix:/academy/",
        unit: "count",
        baseline: 0,
        target: 30,
      },
      {
        metricKey: "moz_da",
        source: "treg-moz",
        scope: "domain:datatalks.club",
        unit: "DA score",
        baseline: 34,
        target: 36,
      },
    ];
    let version = made.body.version;
    for (const [index, { metricKey, scope, source, unit, baseline, target }] of cases.entries()) {
      const definition = vocabulary.body.metrics.find((m: { key: string }) => m.key === metricKey);
      assert.equal(definition?.unit, unit);
      assert.equal(definition?.period, "week");

      const body = {
        ref: `authority-${index + 1}`,
        title: definition.label,
        metricKey,
        scope,
        source,
        baseline: { value: baseline, date: "2026-11-25", note: "Synthetic baseline" },
        target: { value: target, date: "2027-03-31" },
        window: "week",
        version,
      };
      const path = "/plans/authority-test-plan/goals";
      const wrongSource = await request("POST", path, { ...body, source: "gsc" });
      assert.equal(wrongSource.status, 400, JSON.stringify(wrongSource));
      const wrongScope = await request("POST", path, { ...body, scope: "site" });
      assert.equal(wrongScope.status, 400, JSON.stringify(wrongScope));

      const added = await request("POST", path, body);
      assert.equal(added.status, 201, JSON.stringify(added));
      const saved = added.body.goals.find((g: Goal) => g.ref === body.ref);
      assert.deepEqual(saved.baseline, body.baseline);
      assert.deepEqual(saved.target, body.target);
      version = added.body.version;
    }
  });
});

it("defers unmeasured goals without inventing a baseline, target or progress", () => {
  const deferred = { ...goal, baseline: null, target: null };
  validateGoal(deferred);
  assert.equal(goalProgress(deferred, []).calibrationRequired, true);
  const progress = goalProgress(
    deferred, [{ ...snapshot, period: "2026-W48" }], new Date("2026-11-25"),
  );
  assert.equal(progress.status, "no-data");
  assert.equal(progress.value, 10);
  assert.equal(progress.expected, null);
  assert.equal(progress.calibrationRequired, true);
  assert.throws(() => validateGoal({ ...goal, baseline: null }), /Defer both/);
  assert.throws(
    () => validateGoal({ ...goal, baseline: undefined } as any), /Invalid baseline/,
  );
  validateGoal(goal);
  assert.notEqual(
    goalProgress(goal, [{ ...snapshot, period: "2026-W48" }], new Date("2026-11-25")).status,
    "no-data",
  );
});

it("uses weekly staleness, supports rolling values and rejects invalid weeks", () => {
  const weekly = { ...snapshot, scope: "site", period: "2026-W45" };
  assert.equal(
    goalProgress(goal, [weekly], new Date("2026-11-25")).status,
    "no-data",
  );
  assert.equal(
    goalProgress(
      { ...goal, window: "rolling28" },
      [
        { ...snapshot, period: "2026-W47" },
        { ...snapshot, period: "2026-W48", value: 20 },
      ],
      new Date("2026-11-25"),
    ).value,
    30,
  );
  assert.throws(() => periodRange("2026-W54"), /Invalid ISO week/);
});
it("cards:write grants plans, metrics and the existing task/card/file paths while unrelated scopes do not", () => {
  for (const path of [
    "/api/plans",
    "/api/metrics/batch",
    "/api/tasks",
    "/api/cards",
    "/api/files",
  ])
    assert.equal(
      isScopedTokenRequestAllowed(["cards:write"], "POST", path),
      true,
      path,
    );
  assert.equal(
    isScopedTokenRequestAllowed(
      ["newsletter:write"],
      "POST",
      "/api/plans",
    ),
    false,
  );
});

it("derives Academy visits from existing PV counters, excluding test traffic and respecting date/UTM scopes", () => {
  const rows = [
    {
      pk: "PV#2026-11-24",
      sk: "https://example.com/academy/ai-engineering|newsletter|email|plan-one|s-one",
      count: 7,
    },
    {
      pk: "PV#2026-11-25",
      sk: "https://example.com/academy/ai-engineering|test|email|plan-one|s-one",
      count: 99,
    },
    {
      pk: "PV#2026-11-24",
      sk: "https://example.com/academy/ai-engineering|linkedin|social|plan-two|s-two",
      count: 3,
    },
    {
      pk: "PV#2026-10-01",
      sk: "https://example.com/academy/ai-engineering|newsletter|email|plan-one|s-one",
      count: 100,
    },
    { pk: "SIGNUP#redacted", sk: "not a pageview", count: 99 },
  ];
  assert.equal(
    accumulateAcademyVisits(rows, "track:all", "2026-11-23", "2026-11-29").get(
      "2026-W48",
    ),
    10,
  );
  assert.equal(
    accumulateAcademyVisits(rows, "site", "2026-11-23", "2026-11-29").get(
      "2026-W48",
    ),
    10,
  );
  assert.equal(
    accumulateAcademyVisits(
      rows,
      "utm_content:s-one",
      "2026-11-23",
      "2026-11-29",
    ).get("2026-W48"),
    7,
  );
  assert.equal(
    accumulateAcademyVisits(
      rows,
      "prefix:https://example.com/academy/",
      "2026-11-23",
      "2026-11-29",
    ).get("2026-W48"),
    10,
  );
});

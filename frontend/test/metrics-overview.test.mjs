import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { barChartMarkup, chartCardMarkup, chartForm, fromFirstValue, lineChartMarkup } from "../src/surfaces/metrics/area-charts.js";
import { feedNoticeMarkup, feedsTableMarkup, targetLineMarkup } from "../src/surfaces/metrics/feeds.js";
import { createMetricsSurface } from "../src/surfaces/metrics/metrics-surface.js";
import { overviewMarkup, overviewUnavailableMarkup } from "../src/surfaces/metrics/overview.js";
import { headlineTilesMarkup } from "../src/surfaces/metrics/tiles.js";
import { aiVisibilityGridMarkup, engineOf, watchedQueriesMarkup } from "../src/surfaces/metrics/visibility.js";
import { FakeDocument, FakeElement } from "./support/fake-dom.mjs";
import { overviewFixture } from "./support/metrics-overview-fixture.mjs";

function find(overview, metricKey, scope) {
  for (const area of overview.areas) {
    const hit = area.metrics.find((m) => m.metricKey === metricKey && (scope === undefined || m.scope === scope));
    if (hit) return hit;
  }
  throw new Error(`no ${metricKey} ${scope}`);
}

function harness(request) {
  const root = new FakeElement("main");
  const titles = [];
  const surface = createMetricsSurface({
    documentList: root,
    documentRef: new FakeDocument(root),
    navigateCanonicalWorkspace() {},
    request,
    setRouteTitle: (t) => titles.push(t),
    workApiUrl: (p, query = {}) => {
      const search = new URLSearchParams(query).toString();
      return `${p}${search ? `?${search}` : ""}`;
    },
  });
  return { root, titles, surface, page: () => root.children[0].children[0].innerHTML };
}

function httpError(status, message = "boom") {
  const error = new Error(message);
  error.status = status;
  return error;
}

describe("metrics surface loading", () => {
  test("reads the 26-week overview and renders the page without tabs", async () => {
    const calls = [];
    const h = harness(async (url) => {
      calls.push(url);
      return overviewFixture();
    });
    await h.surface.renderMetricsSurface();
    assert.deepEqual(calls, ["/api/metrics/overview?weeks=26"]);
    assert.deepEqual(h.titles, ["Metrics"]);
    const markup = h.page();
    assert.match(markup, /Week 49 · 30 Nov–6 Dec/);
    assert.match(markup, /Headline numbers/);
    for (const label of ["Funnel", "Audience", "Search and AI visibility", "Feeds"]) {
      assert.match(markup, new RegExp(`dk-section-header__title">${label}<`));
    }
    assert.doesNotMatch(markup, /dk-tabs|role="tab"/, "the page has no tabs");
    assert.doesNotMatch(markup, />Revenue</, "an area with only headline tiles gets no section");
    assert.match(markup, /Academy discovery →/);
  });

  test("a 404 from the overview endpoint shows the endpoint-missing state with retry", async () => {
    const h = harness(async () => { throw httpError(404, "Not Found"); });
    await h.surface.renderMetricsSurface();
    const markup = h.page();
    assert.match(markup, /data-mtr-state="endpoint-missing"/);
    assert.match(markup, /GET \/api\/metrics\/overview returned 404/);
    assert.match(markup, /data-mkt-retry/);
  });

  test("an unreachable API names the failure", async () => {
    const down = harness(async () => { throw httpError(503, "Service Unavailable"); });
    await down.surface.renderMetricsSurface();
    assert.match(down.page(), /data-mtr-state="unavailable"/);
    assert.match(down.page(), /failed \(503\): Service Unavailable/);
  });

  test("network errors without a status still render the unavailable state", () => {
    const markup = overviewUnavailableMarkup(new Error("Failed to fetch"));
    assert.match(markup, /Could not load metrics/);
    assert.match(markup, /failed: Failed to fetch/);
  });
});

describe("headline tiles", () => {
  test("show value, week-over-week delta, conversion, sparkline and target", () => {
    const markup = headlineTilesMarkup(overviewFixture());
    assert.match(markup, /Academy signups/);
    assert.match(markup, />62<span class="mtr-tile__rate"> · 4.5% of visits/);
    assert.match(markup, /mtr-delta--good"><span aria-hidden="true">▲<\/span> \+14 \(\+29%\)/);
    assert.match(markup, /class="mkt-sparkline"/);
    assert.match(markup, /Sponsor inquiries, 4 weeks/);
    assert.doesNotMatch(markup, /No target/);
  });

  test("collapse a headline group into one tile, one row per engine", () => {
    const markup = headlineTilesMarkup(overviewFixture());
    assert.equal((markup.match(/data-mtr-tile="aeo-named"/g) || []).length, 1);
    assert.match(markup, /ChatGPT<\/span>\s*<span class="mtr-tile__engine-value">40%/);
    assert.match(markup, /Google AI Overview<\/span>\s*<span class="mtr-tile__engine-value">3%<span class="mtr-trend mtr-trend--bad"/);
  });

  test("a headline group with no data is one quiet line pointing at Feeds", () => {
    const overview = overviewFixture();
    for (const m of overview.areas.flatMap((a) => a.metrics).filter((m) => m.group === "aeo-named")) {
      Object.assign(m, { status: "no-data", latest: null, series: [], statusReason: "No data yet. Push by hand: dataops metrics push --metric aeo_named" });
    }
    const markup = headlineTilesMarkup(overview);
    const tile = markup.slice(markup.indexOf('data-mtr-tile="aeo-named"'));
    assert.match(tile, /mtr-tile__none">No data<\/span>\s*<a class="mtr-tile__meta mtr-tile__waiting" href="#mtr-feeds" data-mtr-jump="mtr-feeds">Waiting for its feed/);
    assert.doesNotMatch(tile.slice(0, tile.indexOf("</div>")), /mtr-command|Push by hand/);
  });

  test("a headline with no data never carries a push command", () => {
    const overview = overviewFixture();
    Object.assign(find(overview, "sponsor_inquiries"), {
      status: "no-data", latest: null, series: [],
      statusReason: "No data yet. Computed from sponsor CRM deals; none recorded in this range.",
    });
    const markup = headlineTilesMarkup(overview);
    assert.match(markup, /Google clicks, non-brand<\/span>\s*<span class="mtr-tile__none">No data<\/span>\s*<a class="mtr-tile__meta mtr-tile__waiting"/);
    assert.match(markup, /Sponsor inquiries, 4 weeks<\/span>\s*<span class="mtr-tile__none">No data/);
    assert.doesNotMatch(markup, /mtr-notice|mtr-command|No data yet/);
  });

  test("a stale headline is badged with its last period", () => {
    const overview = overviewFixture();
    find(overview, "academy_signups").status = "stale";
    assert.match(headlineTilesMarkup(overview), /stale · 2026-W48/);
  });
});

describe("empty and stale states name the feed and the fix", () => {
  test("push feed without data: the API sentence, with the push command as code", () => {
    const markup = feedNoticeMarkup(find(overviewFixture(), "gsc_nonbrand_clicks", "site"));
    assert.match(markup, /data-mtr-state="no-data"/);
    assert.match(markup, /<strong>No data yet.<\/strong> Fed by the bots-management Search Console cron \(weekly, Monday 09:00 Berlin\)./);
    assert.match(markup, /Push by hand: <code class="mtr-command">dataops metrics push --metric gsc_nonbrand_clicks --scope site --source gsc --period 2026-W48 --value N<\/code>/);
  });

  test("a push reason without a command gets the feed command", () => {
    const markup = feedNoticeMarkup(overviewFixture().tables.watchedQueries);
    assert.match(markup, /Search Console cron \(weekly, Monday 09:00 Berlin\)\. Push by hand: <code class="mtr-command">dataops metrics push --file snapshots.json --replace/);
  });

  test("derived feed without data says what it is computed from, with no push hint", () => {
    const metric = {
      status: "no-data", feed: { kind: "derived", owner: "DataOps", command: "dataops metrics list" },
      statusReason: "No data yet. Computed from Academy leads; none recorded in this range.",
    };
    const markup = feedNoticeMarkup(metric);
    assert.match(markup, /<strong>No data yet.<\/strong> Computed from Academy leads; none recorded in this range./);
    assert.doesNotMatch(markup, /Push by hand/);
  });

  test("stale feed: last period, age, owner and cadence", () => {
    const markup = feedNoticeMarkup(find(overviewFixture(), "gsc_nonbrand_clicks", "queryset:de-courses"));
    assert.match(markup, /mtr-notice--stale" data-mtr-state="stale"><strong>Last value 2026-W45, 2 weeks old.<\/strong> Feed: bots-management Search Console cron/);
  });

  test("an ok series has no notice; a missing reason still reads", () => {
    assert.equal(feedNoticeMarkup(find(overviewFixture(), "academy_visits")), "");
    assert.match(feedNoticeMarkup({ status: "no-data", feed: {} }), /<strong>No data yet.<\/strong>/);
    assert.match(feedNoticeMarkup({ status: "stale", latest: { period: "2026-W40" }, feed: {} }), /Last value 2026-W40./);
  });

  test("a series with no data gets no chart card", () => {
    assert.equal(chartCardMarkup(find(overviewFixture(), "gsc_nonbrand_impressions")), "");
  });

  test("an area lists its no-data series and tables once, pointing at Feeds", () => {
    const overview = overviewFixture();
    for (const m of overview.areas.flatMap((a) => a.metrics).filter((m) => m.group === "aeo-named")) {
      Object.assign(m, { status: "no-data", latest: null, series: [] });
    }
    const markup = overviewMarkup(overview);
    const search = markup.slice(markup.indexOf('data-mtr-area="search"'), markup.indexOf('id="mtr-feeds"'));
    const waiting = /<p class="mtr-waiting" data-mtr-waiting="(\d+)">([\s\S]*?)<\/p>/.exec(search);
    assert.ok(waiting, "the search area has a waiting line");
    assert.equal((search.match(/class="mtr-waiting"/g) || []).length, 1);
    assert.match(waiting[2], /Waiting for feeds \(\d+\):/);
    assert.match(waiting[2], /Google clicks, non-brand · AI answers naming us ×3 · /);
    assert.match(waiting[2], /Academy non-brand impressions, 28 days/);
    assert.match(waiting[2], /· Watched Google queries\s/);
    assert.match(waiting[2], /href="#mtr-feeds" data-mtr-jump="mtr-feeds">See Feeds/);
    assert.doesNotMatch(search, /data-mtr-table="watched-queries"|data-mtr-state="no-data"/);
    assert.match(search, /data-mtr-table="ai-visibility"/, "a table with data keeps its card");
    // The fix for each one lives in the Feeds table.
    assert.match(markup.slice(markup.indexOf('id="mtr-feeds"')), /Watched Google queries<\/td>[\s\S]*?<code class="mtr-command">dataops metrics push --file snapshots.json --replace/);
  });

  test("an area with nothing waiting has no waiting line", () => {
    const markup = overviewMarkup(overviewFixture());
    const funnel = markup.slice(markup.indexOf('data-mtr-area="funnel"'), markup.indexOf('data-mtr-area="audience"'));
    assert.doesNotMatch(funnel, /mtr-waiting/);
  });

  test("a stale chart keeps its plot under the notice", () => {
    const markup = chartCardMarkup(find(overviewFixture(), "gsc_nonbrand_clicks", "queryset:de-courses"));
    assert.match(markup, /data-mtr-state="stale"/);
    assert.match(markup, /<polyline class="mtr-line"/);
  });
});

describe("targets come from plan goals", () => {
  test("the label links to the plan goal that sets the target", () => {
    const markup = targetLineMarkup(find(overviewFixture(), "academy_visits"));
    assert.match(markup, /href="\/plans\/academy-discovery\/goals\/visits" data-mkt-nav/);
    assert.match(markup, />target 1,500 by 27 Feb · Academy discovery →</);
  });

  test("share targets read as percentages", () => {
    const markup = targetLineMarkup({ unit: "share", target: { value: 0.5, planId: "p1", planTitle: "Plan one", goalRef: "g" } });
    assert.match(markup, /href="\/plans\/p1\/goals\/g"/);
    assert.match(markup, />target 50% · Plan one →</);
  });

  test("a series without a target shows no target line; the subtitle says where targets come from", () => {
    assert.equal(targetLineMarkup({ target: null }), "");
    const overview = overviewFixture();
    find(overview, "academy_visits").target = null;
    assert.doesNotMatch(chartCardMarkup(find(overview, "academy_visits")), /mtr-card__sub/);
    assert.match(overviewMarkup(overview), /A target appears on a chart once a goal on a <a class="mkt-link" href="\/plans" data-mkt-nav>plan<\/a> sets one\./);
  });
});

describe("area charts", () => {
  test("a line chart draws one 2px series, its dashed target and the latest value", () => {
    const markup = lineChartMarkup(find(overviewFixture(), "academy_visits"));
    assert.equal((markup.match(/<polyline class="mtr-line"/g) || []).length, 2, "full and compact views");
    assert.match(markup, /class="mkt-chart__target"/);
    assert.match(markup, /Target 1,500/);
    assert.match(markup, />1,388</);
    assert.match(markup, /mtr-svg--full/);
    assert.match(markup, /mtr-svg--compact/);
    assert.match(markup, /data-mkt-hover="2026-W48: 1,388"/);
  });

  test("a series padded with zero weeks starts at its first value, keeping at least 8 periods", () => {
    const weeks = (values) => values.map((value, i) => ({ period: `2026-W${String(i + 1).padStart(2, "0")}`, value }));
    const young = weeks([...Array(23).fill(0), 110, 1253, 1972]);
    assert.equal(fromFirstValue(young).length, 8);
    assert.equal(fromFirstValue(young)[0].period, "2026-W19");
    const older = weeks([0, 0, 5, 0, 7, 9, 4, 3, 8, 6, 2, 1]);
    assert.equal(fromFirstValue(older)[0].period, "2026-W03");
    const flat = weeks(Array(12).fill(0));
    assert.equal(fromFirstValue(flat).length, 12);
    assert.equal(fromFirstValue(weeks([3, 0, 0])).length, 3);
    const markup = lineChartMarkup({ label: "Visits", unit: "count", series: young });
    assert.match(markup, /aria-label="Visits: 8 periods, latest 1,972"/);
    assert.doesNotMatch(markup, /data-mkt-hover="2026-W18: 0"/);
  });

  test("share series label their axis in percent", () => {
    const markup = lineChartMarkup(find(overviewFixture(), "aeo_named", "panel:academy:chatgpt"));
    assert.match(markup, />50%</);
    assert.match(markup, />40%</);
  });

  test("newsletter clicks per issue read as bars at most 24 units wide", () => {
    const metric = find(overviewFixture(), "newsletter_clicks");
    assert.equal(chartForm(metric), "bar");
    assert.equal(chartForm(find(overviewFixture(), "academy_visits")), "line");
    const markup = barChartMarkup(metric);
    const widths = [...markup.matchAll(/class="mtr-bar[^"]*" d="M([\d.]+),[\d.]+V[\d.]+Q[\d.]+,[\d.]+ [\d.]+,[\d.]+H[\d.]+Q([\d.]+),/g)]
      .map((m) => Number(m[2]) - Number(m[1]));
    assert.ok(widths.length >= 26);
    assert.ok(widths.every((w) => w <= 24.01), `bar widths ${widths}`);
    assert.equal((markup.match(/mtr-bar--current/g) || []).length, 2);
    assert.match(markup, /Target 600/);
    assert.match(chartCardMarkup(metric), /mtr-card--wide" data-mtr-chart="newsletter_clicks\|site\|dataops" data-mtr-form="bar"/);
  });

  test("the funnel shows visits, signups and confirmed from the series details", () => {
    const markup = chartCardMarkup(find(overviewFixture(), "academy_signups"));
    assert.match(markup, /Academy signups: visits → signups/);
    assert.match(markup, /Visits<\/span>[\s\S]*1,388/);
    assert.match(markup, /62 <span class="mkt-muted">4.5%<\/span>/);
    assert.match(markup, /Confirmed[\s\S]*37 <span class="mkt-muted">59.7% of signups/);
  });

  test("a funnel week without visits says so", () => {
    const metric = find(overviewFixture(), "academy_signups");
    metric.latest = { ...metric.latest, details: { visits: 0, confirmed: 0, conversion: null } };
    assert.match(chartCardMarkup(metric), /No landing visits recorded for 2026-W48/);
  });
});

describe("search and AI visibility", () => {
  test("the AI grid lays panels by engines with trend arrows and a stale mark", () => {
    const markup = aiVisibilityGridMarkup(overviewFixture().tables.aiVisibility);
    assert.match(markup, /<th scope="col" class="mkt-num">ChatGPT<\/th><th scope="col" class="mkt-num">Perplexity<\/th><th scope="col" class="mkt-num">Google AI Overview<\/th>/);
    for (const panel of ["Academy", "Zoomcamp", "Speaker"]) assert.match(markup, new RegExp(`<th scope="row">${panel}</th>`));
    assert.match(markup, /40%<span class="mtr-trend mtr-trend--good" aria-hidden="true">▲<\/span><span class="dk-visually-hidden">up 7 points/);
    assert.match(markup, /50%<span class="mtr-trend mtr-trend--bad" aria-hidden="true">▼/);
    assert.match(markup, /75%<span class="mtr-trend mtr-trend--flat"/);
    assert.match(markup, /mtr-stale-mark" title="Last value 2026-W45">stale/);
    assert.match(markup, /run 2026-W48/);
  });

  test("an AI grid with no data shows the table feed notice", () => {
    const table = {
      ...overviewFixture().tables.aiVisibility,
      status: "no-data",
      statusReason: "No data yet. Fed by the bots-management AI visibility cron (weekly, Monday 08:30 Berlin).",
      rows: [{ panel: "academy", label: "Academy", cells: [{ engine: "chatgpt", value: null, delta: null, period: null }] }],
    };
    const markup = aiVisibilityGridMarkup(table);
    assert.match(markup, /No data yet.<\/strong> Fed by the bots-management AI visibility cron/);
    assert.match(markup, /dataops metrics push --file snapshots.json --replace/);
    assert.match(markup, /title="No data yet">–/);
    assert.equal(aiVisibilityGridMarkup(undefined), "");
  });

  test("watched queries without a feed show the Search Console fix", () => {
    const markup = overviewMarkup(overviewFixture());
    assert.match(markup, /Watched Google queries[\s\S]*No data yet.<\/strong> Fed by the bots-management Search Console cron/);
    assert.equal(watchedQueriesMarkup(undefined), "");
  });

  test("watched queries list position (lower is better) and clicks per query", () => {
    const markup = watchedQueriesMarkup(overviewFixture({ watchedQueries: true }).tables.watchedQueries);
    assert.match(markup, /<th scope="row">data engineering zoomcamp<\/th>\s*<td class="mkt-num">2.4<span class="mtr-trend mtr-trend--good" aria-hidden="true">▼/);
    assert.match(markup, /312<span class="mtr-trend mtr-trend--good" aria-hidden="true">▲/);
    assert.match(markup, /mlops zoomcamp<\/th>\s*<td class="mkt-num">8.5<span class="mtr-trend mtr-trend--bad"/);
    assert.doesNotMatch(markup, /No data yet/);
  });

  test("the engine is the last segment of a panel scope", () => {
    assert.equal(engineOf({ scope: "panel:academy:google-aio" }), "google-aio");
  });
});

describe("feeds table", () => {
  test("lists every series and both tables with who feeds it, last value and status", () => {
    const overview = overviewFixture();
    const markup = overviewMarkup(overview);
    const feeds = markup.slice(markup.indexOf('id="mtr-feeds"'));
    const all = overview.areas.flatMap((a) => a.metrics);
    assert.equal((feeds.match(/data-mtr-feed=/g) || []).length, all.length + 2);
    assert.match(feeds, /Google clicks, non-brand<\/td>\s*<td data-label="Fed by">bots-management Search Console cron[\s\S]*?never<\/td>\s*<td data-label="Status"><span class="dk-badge ">missing/);
    assert.match(feeds, /Academy landing visits<\/td>\s*<td data-label="Fed by">DataOps[\s\S]*?2026-W48 <span class="mkt-muted">· 1,388[\s\S]*?dk-badge--success">ok/);
    assert.match(feeds, /DE Zoomcamp non-brand clicks[\s\S]*?2026-W45[\s\S]*?dk-badge--warning">stale/);
    assert.match(feeds, /Named in AI answers<\/td>[\s\S]*?2026-W48<\/td>/);
    assert.match(feeds, /Watched Google queries<\/td>[\s\S]*?never/);
  });

  test("missing feeds lead, then stale, then ok", () => {
    const markup = overviewMarkup(overviewFixture());
    const statuses = [...markup.matchAll(/data-mtr-feed-status="([^"]*)"/g)].map((m) => m[1]);
    const rank = { "no-data": 0, stale: 1, ok: 2 };
    assert.ok(statuses.includes("no-data") && statuses.includes("stale") && statuses.includes("ok"));
    assert.deepEqual(statuses, [...statuses].sort((a, b) => rank[a] - rank[b]));
  });

  test("a missing or stale feed folds its fix under the row; an ok feed is one line", () => {
    const overview = overviewFixture();
    const markup = feedsTableMarkup(overview.areas.flatMap((a) => a.metrics));
    const row = (label) => markup.slice(markup.indexOf(`${label}</td>`)).split("data-mtr-feed=")[0];
    assert.match(row("Google clicks, non-brand"), /<details>\s*<summary>How to fill it<\/summary>[\s\S]*<code class="mtr-command">dataops metrics push --metric gsc_nonbrand_clicks --scope site/);
    assert.match(row("DE Zoomcamp non-brand clicks"), /<summary>Why it is stale<\/summary>[\s\S]*Last value 2026-W45, 2 weeks old\./);
    assert.doesNotMatch(row("Academy landing visits"), /<details>/);
  });

  test("an overview without series explains how to add one", () => {
    assert.match(feedsTableMarkup([]), /No series are registered yet/);
    const markup = overviewMarkup({ week: "2026-W49", areas: [] });
    assert.match(markup, /data-mtr-state="empty"/);
    assert.match(markup, /Week 49/);
  });
});

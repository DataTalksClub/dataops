// A GET /api/metrics/overview?weeks=26 response in the shape
// backend/src/metrics/overview.ts documents: areas → metrics (feed, status,
// statusReason, latest, previous, delta, deltaPct in percent, target with
// planTitle, series) and tables { aiVisibility, watchedQueries }.
// Deterministic so markup tests and the screenshot harness agree.

function weekPeriod(week) {
  const start = new Date(Date.UTC(2026, 0, 4));
  start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7) + (week - 1) * 7);
  const end = new Date(+start + 6 * 86400000);
  return { period: `2026-W${String(week).padStart(2, "0")}`, periodEnd: end.toISOString().slice(0, 10) };
}

// `values` are consecutive weeks ending at `lastWeek`.
function series(values, lastWeek = 48) {
  return values.map((value, i) => ({ ...weekPeriod(lastWeek - values.length + 1 + i), value }));
}

const round = (n) => Math.round(n * 1e6) / 1e6;

function metric(base, points) {
  const latest = points.at(-1) || null;
  const previous = points.at(-2) || null;
  const delta = latest && previous ? round(latest.value - previous.value) : null;
  return {
    direction: "up",
    headline: false,
    window: "week",
    group: null,
    target: null,
    status: latest ? "ok" : "no-data",
    statusReason: null,
    ...base,
    latest,
    previous,
    delta,
    deltaPct: delta !== null && previous.value ? Math.round((delta / previous.value) * 1000) / 10 : null,
    series: points,
  };
}

const DATAOPS_FEED = (metricKey) => ({
  kind: "derived", owner: "DataOps", cadence: "computed on read",
  command: `dataops metrics list --metric ${metricKey} --scope site --source dataops`,
});
const GSC_FEED = {
  kind: "push", owner: "bots-management Search Console cron", cadence: "weekly, Monday 09:00 Berlin",
  command: "dataops metrics push --file snapshots.json --replace",
};
const AI_FEED = {
  kind: "push", owner: "bots-management AI visibility cron", cadence: "weekly, Monday 08:30 Berlin",
  command: "dataops metrics push --file snapshots.json --replace",
};
const gscMissing = (metricKey, scope) =>
  `No data yet. Fed by the bots-management Search Console cron (weekly, Monday 09:00 Berlin). Push by hand: `
  + `dataops metrics push --metric ${metricKey} --scope ${scope} --source gsc --period 2026-W48 --value N`;

const plan = (goalRef, value, unit = "academy") => ({
  value, date: "2027-02-27",
  planId: unit === "academy" ? "academy-discovery" : "newsletter-growth",
  planTitle: unit === "academy" ? "Academy discovery" : "Newsletter growth",
  goalRef,
});

const wave = (i, a, b, slope) => Math.round(a + b * Math.sin(i / 2.3) + i * slope);
const ENGINES = [
  { key: "chatgpt", label: "ChatGPT" },
  { key: "perplexity", label: "Perplexity" },
  { key: "google-aio", label: "Google AI Overview" },
];

function aeo(engine, values) {
  return metric({
    metricKey: "aeo_named", scope: `panel:academy:${engine.key}`, source: "aeo-panel",
    label: `AI answers naming us · ${engine.label}`, unit: "share", form: "line", headline: true,
    group: "aeo-named", feed: AI_FEED,
    target: engine.key === "chatgpt" ? plan("chatgpt", 0.5) : engine.key === "google-aio" ? plan("aio", 0.2) : null,
  }, series(values));
}

function cell(engine, values, lastWeek = 48) {
  const value = values.at(-1);
  const previous = values.at(-2) ?? null;
  return {
    engine, scope: "", period: weekPeriod(lastWeek).period, value, previous,
    delta: previous === null ? null : round(value - previous), evidenceUrl: null,
  };
}

function aiTable() {
  const rows = [
    ["academy", "Academy", [[0.33, 0.4], [0.5, 0.55], [0.05, 0.03]]],
    ["zoomcamp", "Zoomcamp", [[0.75, 0.75], [0.76, 0.8], [0.58, 0.5]]],
    ["speaker", "Speaker", [[0.3, 0.3], [0.4, 0.45], [0.15, 0.1]]],
  ].map(([panel, label, cells]) => ({
    panel, label,
    cells: cells.map((values, i) => ({ ...cell(ENGINES[i].key, values, panel === "speaker" && i === 2 ? 45 : 48), scope: `panel:${panel}:${ENGINES[i].key}` })),
  }));
  return {
    label: "Named in AI answers", metricKey: "aeo_named", source: "aeo-panel", unit: "share",
    feed: AI_FEED, status: "ok", statusReason: null, engines: ENGINES, rows,
  };
}

function queriesTable(withData) {
  const rows = withData
    ? [
        ["data engineering zoomcamp", 2.4, 2.9, 312, 290],
        ["mlops zoomcamp", 8.5, 7.1, 44, 51],
        ["free data engineering courses", 14.2, 16.8, 9, 6],
      ].map(([query, pos, prevPos, clicks, prevClicks]) => ({
        query, scope: `query:${query}`, period: "2026-W48",
        position: { value: pos, previous: prevPos, delta: round(pos - prevPos) },
        clicks: { value: clicks, previous: prevClicks, delta: clicks - prevClicks },
      }))
    : [];
  return {
    label: "Watched Google queries", source: "gsc", feed: GSC_FEED,
    status: withData ? "ok" : "no-data",
    statusReason: withData ? null : "No data yet. Fed by the bots-management Search Console cron (weekly, Monday 09:00 Berlin).",
    rows,
  };
}

export function overviewFixture({ watchedQueries = false } = {}) {
  const visits = Array.from({ length: 26 }, (_, i) => wave(i, 960, 120, 9));
  visits[25] = 1388;
  const signups = series(Array.from({ length: 26 }, (_, i) => Math.round(30 + i * 1.2 + 6 * Math.sin(i))));
  signups[24].value = 48;
  signups[25].value = 62;
  signups.forEach((p, i) => { p.details = { visits: visits[i], confirmed: Math.round(p.value * 0.6), conversion: Math.round((p.value / visits[i]) * 10000) / 10000 }; });
  const newsletter = Array.from({ length: 26 }, (_, i) => Math.round(470 + 70 * Math.sin(i * 1.3) + i * 2));
  newsletter[25] = 541;
  const sponsors = Array.from({ length: 26 }, (_, i) => (i % 5) + 1);
  sponsors[24] = 3;
  sponsors[25] = 5;

  const zoomcampClicks = metric({
    metricKey: "gsc_nonbrand_clicks", scope: "queryset:de-courses", source: "gsc", label: "DE Zoomcamp non-brand clicks",
    unit: "count", form: "line", feed: GSC_FEED,
  }, series([140, 151, 162, 158], 45));
  zoomcampClicks.status = "stale";
  zoomcampClicks.statusReason = "Last value 2026-W45, 2 weeks old. Feed: bots-management Search Console cron, weekly, Monday 09:00 Berlin.";

  return {
    week: "2026-W49",
    weeks: 26,
    from: "2026-06-01",
    to: "2026-11-29",
    areas: [
      {
        key: "funnel",
        label: "Funnel",
        metrics: [
          metric({
            metricKey: "academy_visits", scope: "site", source: "dataops", label: "Academy landing visits", unit: "count", form: "line",
            feed: DATAOPS_FEED("academy_visits"), target: plan("visits", 1500),
          }, series(visits)),
          metric({
            metricKey: "academy_signups", scope: "site", source: "dataops", label: "Academy signups", unit: "count", form: "funnel", headline: true,
            feed: DATAOPS_FEED("academy_signups"),
          }, signups),
        ],
      },
      {
        key: "audience",
        label: "Audience",
        metrics: [
          metric({
            metricKey: "newsletter_clicks", scope: "site", source: "dataops", label: "Newsletter clicks per issue", unit: "count", form: "line",
            feed: DATAOPS_FEED("newsletter_clicks"), target: plan("clicks", 600, "newsletter"),
          }, series(newsletter)),
        ],
      },
      {
        key: "search",
        label: "Search and AI visibility",
        metrics: [
          metric({
            metricKey: "gsc_nonbrand_clicks", scope: "site", source: "gsc", label: "Google clicks, non-brand", unit: "count", form: "line", headline: true,
            feed: GSC_FEED, statusReason: gscMissing("gsc_nonbrand_clicks", "site"),
          }, []),
          aeo(ENGINES[0], [0.3, 0.33, 0.35, 0.33, 0.4]),
          aeo(ENGINES[1], [0.5, 0.48, 0.52, 0.5, 0.55]),
          aeo(ENGINES[2], [0.03, 0.05, 0.03, 0.05, 0.03]),
          metric({
            metricKey: "gsc_nonbrand_impressions", scope: "prefix:https://datatalks.club/academy/", source: "gsc",
            label: "Academy non-brand impressions, 28 days", unit: "count", form: "line", window: "rolling28", feed: GSC_FEED,
            statusReason: gscMissing("gsc_nonbrand_impressions", "prefix:https://datatalks.club/academy/"),
            target: plan("impressions", 100),
          }, []),
          zoomcampClicks,
        ],
      },
      {
        key: "revenue",
        label: "Revenue",
        metrics: [
          metric({
            metricKey: "sponsor_inquiries", scope: "site", source: "dataops", label: "Sponsor inquiries, 4 weeks", unit: "count", form: "tile",
            headline: true, window: "rolling28", feed: DATAOPS_FEED("sponsor_inquiries"),
          }, series(sponsors)),
        ],
      },
    ],
    tables: {
      aiVisibility: aiTable(),
      watchedQueries: queriesTable(watchedQueries),
    },
  };
}

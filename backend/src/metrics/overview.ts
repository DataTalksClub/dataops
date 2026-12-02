import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { berlinToday } from "../calendar/ownerCalendarOverlay";
import type { Plan } from "../plans/model";
import { listPlans } from "../plans/store";
import { derivedSeries, memoizedSources, type DerivedRegistry } from "./feeds";
import { isoWeek, metric, periodRange, vocabulary, type Snapshot } from "./model";
import { seriesSnapshots } from "./series";
import { listSnapshots } from "./store";

/**
 * GET /api/metrics/overview: every adopted metric with its feed, freshness,
 * latest value and change, the target from an active plan goal, and its
 * weekly series; plus the AI-visibility grid and watched Google queries
 * under `tables`. Presentation (area, form, headline, feed) comes from
 * `vocabulary.overview`.
 *
 *   { week,                       today's ISO week
 *     weeks, from, to,            the window: `weeks` complete weeks ending last Sunday
 *     areas: [{ key, label, metrics: [{
 *       metricKey, scope, source, label, unit, direction,
 *       form: "tile"|"line"|"funnel", headline, window: "week"|"rolling28",
 *       group,                    shared by series shown as one tile ("aeo-named") or null
 *       feed: { kind: "derived"|"push", owner, cadence, command },
 *       status: "ok"|"stale"|"no-data", statusReason,   null when ok
 *       latest, previous: { period, periodEnd, value, details? } | null,
 *       delta, deltaPct,          deltaPct in percent, null from a zero previous
 *       target: { value, date, planId, planTitle, goalRef } | null,
 *       series: [{ period, periodEnd, value, details? }] }] }],
 *     tables: {
 *       aiVisibility: { label, metricKey, source, unit, feed, status, statusReason,
 *         engines: [{ key, label }],
 *         rows: [{ panel, label, cells: [{ engine, scope, period, value, previous, delta, evidenceUrl }] }] },
 *       watchedQueries: { label, source, feed, status, statusReason,
 *         rows: [{ query, scope, period, position: { value, previous, delta } | null,
 *                  clicks: { value, previous, delta } | null }] } } }
 *
 * `details` is set on academy_signups points: { visits, confirmed, conversion }.
 * A rolling28 metric's values are 28-day totals of its weekly snapshots.
 */

/** A series point is stale once its week ended more than this many days ago. */
export const STALE_AFTER_DAYS = 8;
const DAY = 86400000;

export interface Feed {
  kind: "derived" | "push";
  owner: string;
  cadence: string;
  command: string;
  basis?: string;
}
export interface Point {
  period: string;
  periodEnd: string;
  value: number;
  details?: Snapshot["details"];
}
export interface Target {
  value: number;
  date: string;
  planId: string;
  planTitle: string;
  goalRef: string;
}
export type Status = "ok" | "stale" | "no-data";
type Series = Pick<Snapshot, "metricKey" | "scope" | "source">;

const round = (n: number, digits: number) => Math.round(n * 10 ** digits) / 10 ** digits;
const addDays = (date: string, days: number) =>
  new Date(+new Date(date) + days * DAY).toISOString().slice(0, 10);
const ageDays = (periodEnd: string, today: string) =>
  Math.round((+new Date(today) - +new Date(periodEnd)) / DAY);

/** The window of `weeks` complete ISO weeks ending with last week. */
export function overviewWindow(today: string, weeks: number) {
  const lastWeek = isoWeek(addDays(today, -7));
  const to = periodRange(lastWeek).to;
  const from = periodRange(isoWeek(addDays(to, -7 * (weeks - 1)))).from;
  return { week: isoWeek(today), lastWeek, from, to };
}

export function toPoints(rows: Snapshot[]): Point[] {
  return rows
    .map((s) => ({
      period: s.period,
      periodEnd: periodRange(s.period).to,
      value: s.value,
      ...(s.details ? { details: s.details } : {}),
    }))
    .sort((a, b) => a.periodEnd.localeCompare(b.periodEnd));
}

/**
 * Rolling 28-day totals: each week's value becomes the sum of that week and
 * the three before it. A week without all four weekly values is dropped,
 * since a partial sum would read as a fall.
 */
export function rolling28(points: Point[]): Point[] {
  return points.flatMap((p) => {
    const window = points.filter(
      (q) => q.periodEnd <= p.periodEnd && q.periodEnd > addDays(p.periodEnd, -28),
    );
    if (window.length !== 4) return [];
    return [{ period: p.period, periodEnd: p.periodEnd, value: round(window.reduce((n, q) => n + q.value, 0), 6) }];
  });
}

/** Latest and previous points, the change between them, and freshness. */
export function summarize(points: Point[], today: string) {
  const latest = points.at(-1) || null;
  const previous = points.at(-2) || null;
  const delta = latest && previous ? round(latest.value - previous.value, 6) : null;
  const deltaPct =
    delta !== null && previous && previous.value !== 0
      ? round((delta / previous.value) * 100, 1)
      : null;
  const status: Status = !latest
    ? "no-data"
    : ageDays(latest.periodEnd, today) > STALE_AFTER_DAYS
      ? "stale"
      : "ok";
  return { status, latest, previous, delta, deltaPct };
}

export function statusReason(
  status: Status,
  latest: Point | null,
  feed: Feed,
  series: Series,
  today: string,
  lastWeek: string,
) {
  if (status === "ok") return null;
  if (status === "stale") {
    const weeks = Math.floor(ageDays(latest!.periodEnd, today) / 7);
    return `Last value ${latest!.period}, ${weeks} week${weeks === 1 ? "" : "s"} old. Feed: ${feed.owner}, ${feed.cadence}.`;
  }
  if (feed.kind === "derived")
    return `No data yet. Computed from ${feed.basis || "DataOps records"}; none recorded in this range.`;
  return `No data yet. Fed by the ${feed.owner} (${feed.cadence}). Push by hand: dataops metrics push --metric ${series.metricKey} --scope ${series.scope} --source ${series.source} --period ${lastWeek} --value N`;
}

/**
 * The target line of a series: the target of an active plan's goal on the
 * same series. One active goal per series is the rule; if several match,
 * the nearest upcoming target date wins, else the most recent past one.
 */
export function resolveTarget(plans: Plan[], series: Series, today: string): Target | null {
  const candidates = plans
    .filter((p) => p.status === "active")
    .flatMap((p) =>
      (p.goals || [])
        .filter(
          (g) =>
            g.target &&
            g.metricKey === series.metricKey &&
            g.scope === series.scope &&
            g.source === series.source,
        )
        .map((g) => ({
          value: g.target!.value,
          date: g.target!.date,
          planId: p.id,
          planTitle: p.title,
          goalRef: g.ref,
        })),
    )
    .sort(
      (a, b) =>
        a.date.localeCompare(b.date) ||
        a.planId.localeCompare(b.planId) ||
        a.goalRef.localeCompare(b.goalRef),
    );
  return (
    candidates.find((t) => t.date >= today) ||
    candidates.filter((t) => t.date < today).at(-1) ||
    null
  );
}

const publicFeed = ({ kind, owner, cadence, command }: Feed) => ({ kind, owner, cadence, command });

function tableStatus(periodEnds: string[], feed: Feed, today: string) {
  const newest = periodEnds.sort().at(-1);
  if (!newest)
    return {
      status: "no-data" as Status,
      statusReason: `No data yet. Fed by the ${feed.owner} (${feed.cadence}).`,
    };
  const weeks = Math.floor(ageDays(newest, today) / 7);
  return ageDays(newest, today) > STALE_AFTER_DAYS
    ? {
        status: "stale" as Status,
        statusReason: `Last value ${isoWeek(newest)}, ${weeks} week${weeks === 1 ? "" : "s"} old. Feed: ${feed.owner}, ${feed.cadence}.`,
      }
    : { status: "ok" as Status, statusReason: null };
}

function change(rows: Snapshot[]) {
  const points = toPoints(rows);
  const s = summarize(points, "9999-12-31");
  if (!s.latest) return null;
  return { period: s.latest.period, value: s.latest.value, previous: s.previous?.value ?? null, delta: s.delta };
}

export interface OverviewOptions {
  weeks?: number;
  today?: string;
  registry?: DerivedRegistry;
  plans?: Plan[];
}

export async function buildOverview(c: DynamoDBDocumentClient, options: OverviewOptions = {}) {
  const weeks = options.weeks ?? 26;
  const today = options.today ?? berlinToday();
  const win = overviewWindow(today, weeks);
  const registry = options.registry ?? derivedSeries(memoizedSources());
  const plans = options.plans ?? (await listPlans(c));
  const config = vocabulary.overview;

  const metrics = await Promise.all(
    config.metrics.map(async (item) => {
      const m = metric(item.metricKey)!;
      const feed = item.feed as Feed;
      const series = { metricKey: item.metricKey, scope: item.scope, source: item.source };
      let points: Point[] = [];
      let failure: string | null = null;
      try {
        // Rolling windows need the three weeks before the first shown week.
        const rows =
          item.source === "dataops"
            ? await seriesSnapshots(c, series, addDays(win.from, -21), win.to, registry)
            : await seriesSnapshots(c, series, undefined, undefined, registry);
        points = toPoints(rows);
      } catch (error) {
        console.error("metrics overview feed failed", item.metricKey, item.scope, error);
        failure = (error as Error).message || "unknown error";
      }
      if (item.window === "rolling28") points = rolling28(points);
      const summary = summarize(points, today);
      return {
        area: item.area,
        metricKey: item.metricKey,
        scope: item.scope,
        source: item.source,
        label: item.label,
        unit: m.unit,
        direction: m.direction,
        form: item.form,
        headline: item.headline,
        window: item.window,
        group: (item as { group?: string }).group ?? null,
        feed: publicFeed(feed),
        status: summary.status,
        statusReason: failure
          ? `Could not read the feed: ${failure}`
          : statusReason(summary.status, summary.latest, feed, series, today, win.lastWeek),
        latest: summary.latest,
        previous: summary.previous,
        delta: summary.delta,
        deltaPct: summary.deltaPct,
        target: resolveTarget(plans, series, today),
        series: points.filter((p) => p.periodEnd >= win.from),
      };
    }),
  );

  const areas = config.areas.map((a) => ({
    key: a.key,
    label: a.label,
    metrics: metrics.filter((m) => m.area === a.key).map(({ area, ...rest }) => rest),
  }));

  return {
    week: win.week,
    weeks,
    from: win.from,
    to: win.to,
    areas,
    tables: {
      aiVisibility: await aiVisibilityTable(c, today),
      watchedQueries: await watchedQueriesTable(c, today),
    },
  };
}

/** Panels by engines; each cell is the latest `aeo_named` share of `panel:<panel>:<engine>`. */
async function aiVisibilityTable(c: DynamoDBDocumentClient, today: string) {
  const t = vocabulary.overview.tables.aiVisibility;
  const feed = t.feed as Feed;
  const rows = await Promise.all(
    t.panels.map(async (panel) => ({
      panel: panel.key,
      label: panel.label,
      cells: await Promise.all(
        t.engines.map(async (engine) => {
          const scope = `panel:${panel.key}:${engine.key}`;
          const snapshots = await listSnapshots(c, { metricKey: t.metricKey, scope, source: t.source });
          const latest = [...snapshots].sort((a, b) => a.period.localeCompare(b.period)).at(-1);
          const c2 = change(snapshots);
          return {
            engine: engine.key,
            scope,
            period: c2?.period ?? null,
            periodEnd: c2 ? periodRange(c2.period).to : null,
            value: c2?.value ?? null,
            previous: c2?.previous ?? null,
            delta: c2?.delta ?? null,
            evidenceUrl: latest?.evidenceUrl ?? null,
          };
        }),
      ),
    })),
  );
  const ends = rows.flatMap((r) => r.cells.map((cell) => cell.periodEnd).filter((e): e is string => !!e));
  return {
    label: t.label,
    metricKey: t.metricKey,
    source: t.source,
    unit: metric(t.metricKey)!.unit,
    feed: publicFeed(feed),
    ...tableStatus(ends, feed, today),
    engines: t.engines,
    rows: rows.map((r) => ({ ...r, cells: r.cells.map(({ periodEnd, ...cell }) => cell) })),
  };
}

/** Every pushed `query:<q>` series: GSC average position and clicks per watched query. */
async function watchedQueriesTable(c: DynamoDBDocumentClient, today: string) {
  const t = vocabulary.overview.tables.watchedQueries;
  const feed = t.feed as Feed;
  const registered = (await listSnapshots(c)).filter(
    (s) => s.source === t.source && [t.position, t.clicks].includes(s.metricKey) && s.scope.startsWith("query:"),
  );
  const scopes = [...new Set(registered.map((s) => s.scope))].sort();
  const rows = await Promise.all(
    scopes.map(async (scope) => {
      const read = async (metricKey: string) =>
        registered.some((s) => s.metricKey === metricKey && s.scope === scope)
          ? change(await listSnapshots(c, { metricKey, scope, source: t.source }))
          : null;
      const [position, clicks] = await Promise.all([read(t.position), read(t.clicks)]);
      const period = [position?.period, clicks?.period].filter(Boolean).sort().at(-1) ?? null;
      const strip = (v: ReturnType<typeof change>) =>
        v ? { value: v.value, previous: v.previous, delta: v.delta } : null;
      return { query: scope.slice(6), scope, period, position: strip(position), clicks: strip(clicks) };
    }),
  );
  const ends = rows.map((r) => r.period).filter((p): p is string => !!p).map((p) => periodRange(p).to);
  return { label: t.label, source: t.source, feed: publicFeed(feed), ...tableStatus(ends, feed, today), rows };
}

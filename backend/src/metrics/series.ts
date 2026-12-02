import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { normalizePageview } from "../academyLeads/pageviews";
import { scanAcademySignups } from "../academyLeads/service";
import { listNewsletterIssues } from "../db/newsletterIssues";
import { berlinToday } from "../calendar/ownerCalendarOverlay";
import { RequestError, isoWeek, periodRange, type Snapshot } from "./model";
import { listSnapshots } from "./store";

/**
 * A series' snapshots. Pushed series read their stored rows; `dataops`
 * series are derived on read from existing DataOps records.
 */

/** Aggregate only existing non-test pageview counters; never read signup records. */
export function accumulateAcademyVisits(
  items: Record<string, unknown>[],
  scopeText: string,
  start: string,
  end: string,
  values = new Map<string, number>(),
) {
  const rows = items
    .map(normalizePageview)
    .filter((r) => r && !r.is_test && r.date >= start && r.date <= end);
  const [kind, ...rest] = scopeText.split(":");
  const scope = rest.join(":");
  for (const r of rows) {
    if (!r) continue;
    const match =
      kind === "site" ||
      (kind === "track" && (scope === "all" || r.track === scope)) ||
      (kind === "page" && r.page === scope) ||
      (kind === "prefix" && r.page.startsWith(scope)) ||
      (kind === "utm_content" && r.utm_content === scope) ||
      (kind === "utm_campaign" && r.utm_campaign === scope);
    if (match)
      values.set(isoWeek(r.date), (values.get(isoWeek(r.date)) || 0) + r.count);
  }
  return values;
}

export async function seriesSnapshots(
  c: DynamoDBDocumentClient,
  series: Pick<Snapshot, "metricKey" | "scope" | "source">,
  from?: string,
  to?: string,
) {
  if (series.source !== "dataops")
    return (await listSnapshots(c, series)).filter(
      (s) =>
        (!from || periodRange(s.period).to >= from) &&
        (!to || periodRange(s.period).from <= to),
    );
  const today = berlinToday();
  const end = to || today;
  const start =
    from ||
    new Date(+new Date(end) - 365 * 86400000).toISOString().slice(0, 10);
  const values = new Map<string, number>();
  // A complete site-wide week with no activity is a known zero. An unknown
  // issue/card, or an issue without imported statistics, is not an observation.
  if (series.metricKey === "academy_visits" || series.scope === "site") {
    for (let d = +new Date(start); d <= +new Date(end); d += 7 * 86400000)
      values.set(isoWeek(new Date(d).toISOString()), 0);
    values.set(isoWeek(end), 0);
  }
  if (series.metricKey === "academy_visits") {
    accumulateAcademyVisits(
      await scanAcademySignups({ prefix: "PV#" }),
      series.scope,
      start,
      end,
      values,
    );
  } else if (series.metricKey === "newsletter_clicks") {
    const missingWeeks = new Set<string>();
    for (const issue of await listNewsletterIssues(c, start, end)) {
      if (
        series.scope !== "site" &&
        series.scope !== `issue:${issue.id}` &&
        series.scope !== `card:${issue.cardId}`
      )
        continue;
      const week = isoWeek(issue.publicationDate);
      const clicks = issue.stats?.clicks;
      if (typeof clicks === "number" && Number.isFinite(clicks) && clicks >= 0)
        values.set(week, (values.get(week) || 0) + clicks);
      else missingWeeks.add(week);
    }
    // A sum of only the measured issues would misrepresent the complete week.
    for (const week of missingWeeks) values.delete(week);
  } else throw new RequestError("Unknown derived metric");
  return [...values]
    .filter(([period]) => {
      const range = periodRange(period);
      // Derived rows are final weekly totals: neither the current week nor a
      // range cutting through a week provides a complete observation.
      return range.from >= start && range.to <= end && range.to < today;
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([period, value]) =>
        ({
          ...series,
          period,
          periodStart: periodRange(period).from,
          periodEnd: periodRange(period).to,
          value,
          unit: "count",
          version: 1,
          derived: true,
        }) as Snapshot,
    );
}

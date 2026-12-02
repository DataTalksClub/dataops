import { normalizePageview } from "../../academyLeads/pageviews";
import { isoWeek } from "../model";
import { weeklySnapshots, zeroWeeks, type WeekValue } from "./weeks";
import type { DerivedSeries, FeedSources } from "./index";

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

/** academy_visits: weekly Academy landing pageviews; a quiet week is a known zero. */
export const academyVisits =
  (sources: FeedSources): DerivedSeries =>
  async (_c, range) => {
    const counts = accumulateAcademyVisits(
      await sources.academyPageviews(),
      range.scope,
      range.from,
      range.to,
    );
    const values = zeroWeeks(range);
    for (const [week, value] of counts) values.set(week, { value } as WeekValue);
    return weeklySnapshots("academy_visits", range, values);
  };

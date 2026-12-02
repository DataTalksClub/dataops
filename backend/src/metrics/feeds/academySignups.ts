import { normalizeAcademyLead } from "../../academyLeads/service";
import { isoWeek } from "../model";
import { accumulateAcademyVisits } from "./academyVisits";
import { weeklySnapshots, zeroWeeks } from "./weeks";
import type { DerivedSeries, FeedSources } from "./index";

/**
 * academy_signups: non-test Academy lead records created in a week (the same
 * records the Academy leads page counts), scope `site` or `track:<track>`.
 * Each week carries the funnel in `details`: landing visits of the same
 * scope, confirmed signups and visit-to-signup conversion (0-1, null when
 * there were no visits).
 */
export const academySignups =
  (sources: FeedSources): DerivedSeries =>
  async (_c, range) => {
    const track = range.scope.startsWith("track:") ? range.scope.slice(6) : "";
    const visits = accumulateAcademyVisits(
      await sources.academyPageviews(),
      track ? `track:${track}` : "site",
      range.from,
      range.to,
    );
    const signups = new Map<string, { all: number; confirmed: number }>();
    for (const lead of (await sources.academyLeads()).map(normalizeAcademyLead)) {
      const date = lead.created_at.slice(0, 10);
      if (lead.is_test || !date || date < range.from || date > range.to) continue;
      if (track && lead.track !== track) continue;
      const week = isoWeek(date);
      const n = signups.get(week) || { all: 0, confirmed: 0 };
      n.all += 1;
      if (lead.confirmed) n.confirmed += 1;
      signups.set(week, n);
    }
    const values = zeroWeeks(range);
    for (const week of values.keys()) {
      const n = signups.get(week) || { all: 0, confirmed: 0 };
      const v = visits.get(week) || 0;
      values.set(week, {
        value: n.all,
        details: {
          visits: v,
          confirmed: n.confirmed,
          conversion: v > 0 ? Math.round((n.all / v) * 10000) / 10000 : null,
        },
      });
    }
    return weeklySnapshots("academy_signups", range, values);
  };

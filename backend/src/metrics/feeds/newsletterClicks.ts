import { isoWeek } from "../model";
import { weeklySnapshots, zeroWeeks, type WeekValue } from "./weeks";
import type { DerivedSeries, FeedSources } from "./index";

/**
 * newsletter_clicks: Mailchimp clicks of the issues published in a week. A
 * complete site-wide week without issues is a known zero; an unknown issue or
 * an issue without imported statistics is not an observation.
 */
export const newsletterClicks =
  (sources: FeedSources): DerivedSeries =>
  async (c, range) => {
    const values = range.scope === "site" ? zeroWeeks(range) : new Map<string, WeekValue>();
    const missingWeeks = new Set<string>();
    for (const issue of await sources.newsletterIssues(c, range.from, range.to)) {
      if (
        range.scope !== "site" &&
        range.scope !== `issue:${issue.id}` &&
        range.scope !== `card:${issue.cardId}`
      )
        continue;
      const week = isoWeek(issue.publicationDate);
      const clicks = issue.stats?.clicks;
      if (typeof clicks === "number" && Number.isFinite(clicks) && clicks >= 0)
        values.set(week, { value: (values.get(week)?.value || 0) + clicks });
      else missingWeeks.add(week);
    }
    // A sum of only the measured issues would misrepresent the complete week.
    for (const week of missingWeeks) values.delete(week);
    return weeklySnapshots("newsletter_clicks", range, values);
  };

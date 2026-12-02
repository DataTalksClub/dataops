import { addToWeek, weeklySnapshots, zeroWeeks } from "./weeks";
import type { DerivedSeries, FeedSources } from "./index";

/**
 * sponsor_inquiries: sponsor CRM deals opened in a week, by `createdAt`.
 * Deals with `sourceType: "import"` are excluded: their `createdAt` is the
 * date of the one-off CRM import, not of the conversation.
 */
export const sponsorInquiries =
  (sources: FeedSources): DerivedSeries =>
  async (c, range) => {
    const values = zeroWeeks(range);
    for (const deal of await sources.deals(c)) {
      const date = typeof deal.createdAt === "string" ? deal.createdAt.slice(0, 10) : "";
      if (!date || deal.sourceType === "import" || date < range.from || date > range.to) continue;
      addToWeek(values, date, 1);
    }
    return weeklySnapshots("sponsor_inquiries", range, values);
  };

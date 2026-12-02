import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { berlinToday } from "../calendar/ownerCalendarOverlay";
import { RequestError, periodRange, type Snapshot } from "./model";
import { listSnapshots } from "./store";
import { DERIVED, type DerivedRegistry } from "./feeds";

export { accumulateAcademyVisits } from "./feeds/academyVisits";

/**
 * A series' snapshots. Pushed series read their stored rows; `dataops`
 * series are derived on read by the feed registered for their metric key.
 */
export async function seriesSnapshots(
  c: DynamoDBDocumentClient,
  series: Pick<Snapshot, "metricKey" | "scope" | "source">,
  from?: string,
  to?: string,
  registry: DerivedRegistry = DERIVED,
) {
  if (series.source !== "dataops")
    return (await listSnapshots(c, series)).filter(
      (s) =>
        (!from || periodRange(s.period).to >= from) &&
        (!to || periodRange(s.period).from <= to),
    );
  const derive = registry[series.metricKey];
  if (!derive) throw new RequestError("Unknown derived metric");
  const today = berlinToday();
  const end = to || today;
  const start =
    from ||
    new Date(+new Date(end) - 365 * 86400000).toISOString().slice(0, 10);
  return derive(c, { scope: series.scope, from: start, to: end, today });
}

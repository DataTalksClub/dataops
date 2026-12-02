import { isoWeek, periodRange, type Snapshot } from "../model";

/** The weekly range a derived series is computed for. `today` is the Berlin date. */
export interface DerivedRange {
  scope: string;
  from: string;
  to: string;
  today: string;
}

export interface WeekValue {
  value: number;
  details?: Snapshot["details"];
}

/** Every ISO week touching [from, to], each a known zero. */
export function zeroWeeks(range: DerivedRange) {
  const values = new Map<string, WeekValue>();
  for (let d = +new Date(range.from); d <= +new Date(range.to); d += 7 * 86400000)
    values.set(isoWeek(new Date(d).toISOString()), { value: 0 });
  values.set(isoWeek(range.to), { value: 0 });
  return values;
}

export function addToWeek(values: Map<string, WeekValue>, date: string, n: number) {
  const week = isoWeek(date);
  values.set(week, { value: (values.get(week)?.value || 0) + n });
}

/**
 * Weekly values as derived snapshots. Derived rows are final weekly totals:
 * neither the current week nor a week cut by the range is an observation.
 */
export function weeklySnapshots(
  metricKey: string,
  range: DerivedRange,
  values: Map<string, WeekValue>,
): Snapshot[] {
  return [...values]
    .filter(([period]) => {
      const p = periodRange(period);
      return p.from >= range.from && p.to <= range.to && p.to < range.today;
    })
    .sort(([a], [b]) => a.localeCompare(b))
    .map(
      ([period, { value, details }]) =>
        ({
          metricKey,
          scope: range.scope,
          source: "dataops",
          period,
          periodStart: periodRange(period).from,
          periodEnd: periodRange(period).to,
          value,
          unit: "count",
          ...(details ? { details } : {}),
          version: 1,
          derived: true,
        }) as Snapshot,
    );
}

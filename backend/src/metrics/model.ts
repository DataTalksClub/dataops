import vocabulary from "./vocabulary.json";
import { realDate } from "../sponsorCrm/model";

/**
 * Metric snapshots: one measured value of one series (metric, scope, source)
 * for one ISO week or date. The vocabulary closes the set of metrics.
 */

export { vocabulary };
export type Dict = Record<string, any>;

export interface Snapshot extends Dict {
  metricKey: string;
  scope: string;
  source: string;
  period: string;
  value: number;
  unit: string;
  observedAt?: string;
  evidenceUrl?: string;
  provider?: string;
  metricVersion?: string;
  details?: Record<string, string | number | boolean | null>;
  version: number;
}

/** A client error from the plans or metrics API, carrying its HTTP status. */
export class RequestError extends Error {
  constructor(
    message: string,
    public status = 400,
  ) {
    super(message);
  }
}
export function requireThat(ok: unknown, message: string): asserts ok {
  if (!ok) throw new RequestError(message);
}
export const text = (v: unknown, max: number) =>
  typeof v === "string" && !!v.trim() && v.length <= max;
export const metric = (key: string) =>
  vocabulary.metrics.find((m) => m.key === key);

export function validSeries(s: Dict) {
  requireThat(s && typeof s === "object", "Series must be an object");
  const m = metric(s.metricKey);
  requireThat(m, `Unknown metricKey: ${s.metricKey}`);
  requireThat(m.sources.includes(s.source), `Invalid source for ${m.key}`);
  requireThat(
    text(s.scope, 2048) &&
      m.scopes.some((p) =>
        p === "site"
          ? s.scope === "site"
          : s.scope.startsWith(p) && s.scope.length > p.length,
      ),
    `Invalid scope for ${m.key}`,
  );
  return m;
}

export function isoWeek(date: string) {
  const d = new Date(date);
  d.setUTCHours(0, 0, 0, 0);
  d.setUTCDate(d.getUTCDate() + 4 - (d.getUTCDay() || 7));
  const y = d.getUTCFullYear();
  return `${y}-W${String(Math.ceil(((+d - +new Date(Date.UTC(y, 0, 1))) / 86400000 + 1) / 7)).padStart(2, "0")}`;
}

export function periodRange(period: string): { from: string; to: string } {
  if (/^\d{4}-\d{2}-\d{2}$/.test(period)) {
    requireThat(realDate(period), "Invalid measurement date");
    return { from: period, to: period };
  }
  requireThat(/^\d{4}-W\d{2}$/.test(period), "Period must be an ISO week or date");
  const y = Number(period.slice(0, 4));
  const w = Number(period.slice(6));
  const start = new Date(Date.UTC(y, 0, 4));
  start.setUTCDate(
    start.getUTCDate() - ((start.getUTCDay() + 6) % 7) + (w - 1) * 7,
  );
  requireThat(isoWeek(start.toISOString()) === period, "Invalid ISO week");
  return {
    from: start.toISOString().slice(0, 10),
    to: new Date(+start + 6 * 86400000).toISOString().slice(0, 10),
  };
}

function httpUrl(value: unknown): string {
  requireThat(text(value, 2048), "Invalid evidenceUrl");
  try {
    const u = new URL(String(value).trim());
    requireThat(u.protocol === "http:" || u.protocol === "https:", "evidenceUrl must be http(s)");
    return u.href;
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError(`Invalid evidenceUrl: ${value}`);
  }
}

const SNAPSHOT_FIELDS = [
  "metricKey",
  "scope",
  "source",
  "period",
  "value",
  "unit",
  "artifactId",
  "note",
  "provisional",
  "observedAt",
  "evidenceUrl",
  "provider",
  "metricVersion",
  "details",
];

export function validateSnapshot(s: Snapshot) {
  requireThat(
    s && typeof s === "object" && !Array.isArray(s),
    "Snapshot must be an object",
  );
  requireThat(
    Object.keys(s).every((k) => SNAPSHOT_FIELDS.includes(k)),
    "Unknown snapshot field",
  );
  const m = validSeries(s);
  requireThat(s.source !== "dataops", "dataops series are derived, not pushed");
  requireThat(/^\d{4}-W\d{2}$/.test(s.period), `Expected ${m.period} period`);
  periodRange(s.period);
  requireThat(
    s.unit === m.unit && Number.isFinite(s.value) && s.value >= 0,
    "Invalid value or unit",
  );
  requireThat(m.unit !== "count" || Number.isInteger(s.value), "Count must be integer");
  requireThat(m.unit !== "share" || s.value <= 1, "Share must be between 0 and 1");
  requireThat(
    s.provisional === undefined || typeof s.provisional === "boolean",
    "Invalid provisional",
  );
  requireThat(!s.note || text(s.note, 4000), "Invalid note");
  if (s.observedAt !== undefined) {
    requireThat(
      typeof s.observedAt === "string" &&
        !Number.isNaN(Date.parse(s.observedAt)) &&
        s.observedAt.length <= 64,
      "Invalid observedAt timestamp",
    );
  }
  if (s.evidenceUrl !== undefined) s.evidenceUrl = httpUrl(s.evidenceUrl);
  if (s.provider !== undefined) {
    requireThat(text(s.provider, 64), "Invalid provider");
    s.provider = s.provider.trim().toLowerCase();
  }
  if (s.metricVersion !== undefined) {
    requireThat(text(s.metricVersion, 64), "Invalid metricVersion");
    s.metricVersion = s.metricVersion.trim();
  }
  if (s.details !== undefined) {
    requireThat(
      s.details &&
        typeof s.details === "object" &&
        !Array.isArray(s.details) &&
        Object.keys(s.details).length <= 12 &&
        Object.entries(s.details).every(
          ([k, v]) =>
            text(k, 64) &&
            (v === null ||
              typeof v === "boolean" ||
              (typeof v === "number" && Number.isFinite(v)) ||
              (typeof v === "string" && v.length <= 200)),
        ),
      "Invalid snapshot details",
    );
  }
}

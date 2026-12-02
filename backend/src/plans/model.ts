import { realDate } from "../sponsorCrm/model";
import {
  requireThat,
  text,
  metric,
  periodRange,
  validSeries,
  type Dict,
  type Snapshot,
} from "../metrics/model";

/**
 * A Plan is why and by when: title, objective, owner, horizon, status, up to
 * six goals (a metric series with baseline and target), a notes log and
 * sources. It owns no work list; Tasks link to it through their subject.
 */

export type { Dict };
export interface Goal extends Dict {
  ref: string;
  title: string;
  metricKey: string;
  scope: string;
  source: string;
  baseline: { value: number; date: string; note: string } | null;
  target: { value: number; date: string } | null;
  window: "week" | "rolling28";
}
export interface Plan extends Dict {
  id: string;
  title: string;
  status: string;
  ownerId: string;
  tags: string[];
  goals: Goal[];
  notesLog: Dict[];
  version: number;
  createdAt: string;
  updatedAt: string;
}
export const slug = (v: unknown) =>
  typeof v === "string" && /^[a-z0-9][a-z0-9-]{2,47}$/.test(v);
export function validateGoal(g: Goal) {
  requireThat(
    g && typeof g === "object" && !Array.isArray(g),
    "Goal must be an object",
  );
  requireThat(slug(g.ref) && text(g.title, 300), "Invalid goal ref or title");
  validSeries(g);
  requireThat(["week", "rolling28"].includes(g.window), "Invalid goal window");
  if (g.baseline === null || g.target === null) {
    requireThat(
      g.baseline === null && g.target === null,
      "Defer both baseline and target until measurement and review",
    );
    return;
  }
  for (const k of ["baseline", "target"])
    requireThat(
      g[k] && Number.isFinite(g[k].value) && realDate(g[k].date),
      `Invalid ${k}`,
    );
  requireThat(text(g.baseline.note, 1000), "baseline.note is required");
  requireThat(g.target.date > g.baseline.date, "Target must follow baseline");
}
export function validatePlan(p: Plan) {
  requireThat(slug(p.id) && text(p.title, 300), "Invalid plan id or title");
  requireThat(
    ["draft", "active", "paused", "done"].includes(p.status),
    "Invalid plan status",
  );
  requireThat(text(p.ownerId, 128), "ownerId is required");
  requireThat(
    p.objective === undefined ||
      (typeof p.objective === "string" && p.objective.length <= 500),
    "Invalid objective",
  );
  for (const k of ["startDate", "endDate"])
    requireThat(!p[k] || realDate(p[k]), `Invalid ${k}`);
  requireThat(
    !p.startDate || !p.endDate || p.startDate <= p.endDate,
    "Invalid plan dates",
  );
  validateTags(p.tags);
  requireThat(
    Array.isArray(p.goals) &&
      p.goals.length <= 6 &&
      p.goals.every((g) => g && typeof g === "object") &&
      new Set(p.goals.map((g) => g.ref)).size === p.goals.length,
    "At most six unique goals",
  );
  p.goals.forEach(validateGoal);
  validateLinks(p.sources || []);
}
export function validateTags(tags: unknown) {
  requireThat(
    Array.isArray(tags) && tags.length <= 30 && tags.every((t) => text(t, 100)),
    "Invalid tags",
  );
}
export function validateLinks(links: unknown) {
  requireThat(
    Array.isArray(links) &&
      links.length <= 30 &&
      links.every(
        (l) =>
          l &&
          typeof l === "object" &&
          text(l.name, 200) &&
          text(l.url, 2048) &&
          /^(https?:|file:)/.test(l.url),
      ),
    "Invalid links",
  );
}
export function goalProgress(
  goal: Goal,
  snapshots: Snapshot[],
  now = new Date(),
) {
  const ordered = [...snapshots].sort((a, b) =>
    periodRange(a.period).to.localeCompare(periodRange(b.period).to),
  );
  const last = ordered.at(-1);
  const m = metric(goal.metricKey)!;
  if (
    !last ||
    +now - +new Date(periodRange(last.period).to + "T23:59:59Z") >
      8 * 86400000
  )
    return {
      status: "no-data",
      latest: last || null,
      value: null,
      ...(goal.baseline === null || goal.target === null
        ? { expected: null, calibrationRequired: true }
        : {}),
    };
  const evaluate = (rows: Snapshot[], at: Date) => {
    const latest = rows.at(-1)!;
    const selected =
      goal.window === "rolling28"
        ? rows.filter(
            (s) =>
              +new Date(periodRange(latest.period).to) -
                +new Date(periodRange(s.period).to) <
              28 * 86400000,
          )
        : [latest];
    const value =
      selected.reduce((n, s) => n + s.value, 0) /
      (goal.window === "rolling28" && m.unit !== "count" ? selected.length : 1);
    if (goal.baseline === null || goal.target === null)
      return {
        value,
        expected: null,
        status: "no-data",
        calibrationRequired: true,
      };
    const fraction = Math.max(
      0,
      Math.min(
        1,
        (+at - +new Date(goal.baseline.date)) /
          (+new Date(goal.target.date) - +new Date(goal.baseline.date)),
      ),
    );
    const expected =
      goal.baseline.value +
      fraction * (goal.target.value - goal.baseline.value);
    const gap = m.direction === "down" ? value - expected : expected - value;
    return {
      value,
      expected,
      status:
        gap <= 0
          ? "on-track"
          : gap <= Math.max(Math.abs(expected), 1) * 0.25
            ? "at-risk"
            : "off-track",
    };
  };
  const result = evaluate(ordered, now);
  if (result.status === "at-risk" && ordered.length > 1) {
    const prev = ordered.slice(0, -1);
    if (
      evaluate(prev, new Date(periodRange(prev.at(-1)!.period).to)).status ===
      "at-risk"
    )
      result.status = "off-track";
  }
  return { ...result, latest: last };
}

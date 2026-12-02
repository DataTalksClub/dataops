import { readFileSync } from "node:fs";
import { UsageError } from "../errors.mjs";
import { apiFor } from "../session.mjs";
import { integer, required, table } from "../format.mjs";

export const summary = "Weekly metric snapshots: overview, push, list and the metric vocabulary";
export const help = `dataops metrics - weekly metric series

  overview [--weeks N]                      every adopted metric: latest, change, plan-goal target, feed status
  keys
  push --metric KEY --scope S --source SRC --period YYYY-Www --value N
      [--unit UNIT --note TEXT --observed-at ISO --evidence-url URL --provider P
       --metric-version V --artifact-id ID --provisional --replace --dry-run]
  push --file PATH [--replace --dry-run]     PATH holds { "snapshots": [...] }, 1 to 40, atomic
  list [--metric KEY --scope S --source SRC --metric-version V --from DATE --to DATE]

Series with source "dataops" (academy_visits, academy_signups, newsletter_clicks,
sponsor_inquiries) are derived on read and cannot be pushed. aeo_named is a share
(0 to 1) with scope panel:<panel>:<engine>, e.g. panel:academy:chatgpt. Targets are plan goals: dataops plans goals.
All commands accept --json.
`;
const root = "/api/metrics";
const pick = (a, mapping) =>
  Object.fromEntries(
    Object.entries(mapping)
      .filter(([key]) => a[key] !== undefined)
      .map(([key, value]) => [value, a[key]]),
  );
function output(a, io, result) {
  if (!a.json) io.print(JSON.stringify(result, null, 2));
  return result;
}

export async function keys(a, io) {
  return output(a, io, await apiFor(a).get(`${root}/vocabulary`));
}

export async function list(a, io) {
  return output(
    a,
    io,
    await apiFor(a).get(root, {
      query: pick(a, {
        metric: "metricKey",
        scope: "scope",
        source: "source",
        metricVersion: "metricVersion",
        from: "from",
        to: "to",
      }),
    }),
  );
}

export async function push(a, io) {
  const api = apiFor(a);
  const options = { replace: !!a.replace, dryRun: !!a.dryRun };
  if (a.file) {
    const input = JSON.parse(readFileSync(a.file, "utf8"));
    if (!Array.isArray(input?.snapshots)) throw new UsageError("--file must hold { \"snapshots\": [...] }.");
    return output(a, io, await api.post(`${root}/batch`, { snapshots: input.snapshots, ...options }));
  }
  return output(
    a,
    io,
    await api.post(root, {
      metricKey: required(a, "metric", "metric"),
      scope: required(a, "scope", "scope"),
      source: required(a, "source", "source"),
      period: required(a, "period", "period"),
      ...pick(a, {
        unit: "unit",
        note: "note",
        artifactId: "artifactId",
        observedAt: "observedAt",
        evidenceUrl: "evidenceUrl",
        provider: "provider",
        metricVersion: "metricVersion",
      }),
      value: Number(required(a, "value", "value")),
      ...(a.provisional ? { provisional: true } : {}),
      ...options,
    }),
  );
}

const fmt = (value, unit) =>
  value === null || value === undefined
    ? "-"
    : unit === "share"
      ? `${Math.round(value * 1000) / 10}%`
      : String(Math.round(value * 100) / 100);
const signed = (value, unit) => (value === null || value === undefined ? "" : `${value > 0 ? "+" : ""}${fmt(value, unit)}`);

/** Print the overview: one table per area, then the AI-visibility grid and watched queries. */
export function printOverview(io, o) {
  io.print(`Metrics ${o.week} · ${o.weeks} weeks ${o.from} to ${o.to}`);
  for (const area of o.areas) {
    io.print("");
    io.print(area.label);
    table(io, area.metrics, [
      ["Metric", (m) => `${m.headline ? "* " : ""}${m.label}`],
      ["Latest", (m) => (m.latest ? `${fmt(m.latest.value, m.unit)} (${m.latest.period})` : "-")],
      ["Change", (m) => [signed(m.delta, m.unit), m.deltaPct === null ? "" : `${m.deltaPct > 0 ? "+" : ""}${m.deltaPct}%`].filter(Boolean).join(" ")],
      ["Target", (m) => (m.target ? `${fmt(m.target.value, m.unit)} by ${m.target.date} (${m.target.planId})` : "-")],
      ["Feed", (m) => `${m.feed.kind} · ${m.feed.owner}`],
      ["Status", (m) => m.status],
    ]);
  }
  const grid = o.tables.aiVisibility;
  io.print("");
  io.print(`${grid.label} (${grid.status})`);
  table(io, grid.rows, [
    ["Panel", (r) => r.label],
    ...grid.engines.map((e, i) => [e.label, (r) => `${fmt(r.cells[i].value, "share")} ${signed(r.cells[i].delta, "share")}`.trim()]),
  ]);
  const queries = o.tables.watchedQueries;
  io.print("");
  io.print(`${queries.label} (${queries.status})`);
  table(io, queries.rows, [
    ["Query", (r) => r.query],
    ["Position", (r) => (r.position ? `${fmt(r.position.value)} ${signed(r.position.delta)}`.trim() : "-")],
    ["Clicks", (r) => (r.clicks ? `${fmt(r.clicks.value)} ${signed(r.clicks.delta)}`.trim() : "-")],
    ["Week", (r) => r.period || "-"],
  ], "No watched queries pushed yet.");
  const notes = o.areas.flatMap((a) => a.metrics).filter((m) => m.statusReason);
  if (notes.length) {
    io.print("");
    for (const m of notes) io.print(`${m.label}: ${m.statusReason}`);
  }
}

export async function overview(a, io) {
  const weeks = integer(a.weeks, "weeks");
  const result = await apiFor(a).get(`${root}/overview`, { query: weeks ? { weeks } : {} });
  if (!a.json) printOverview(io, result);
  return result;
}

export const commands = { overview, keys, list, push };

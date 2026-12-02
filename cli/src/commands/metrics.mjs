import { readFileSync } from "node:fs";
import { UsageError } from "../errors.mjs";
import { apiFor } from "../session.mjs";
import { required } from "../format.mjs";

export const summary = "Weekly metric snapshots: push, list and the metric vocabulary";
export const help = `dataops metrics - weekly metric series

  keys
  push --metric KEY --scope S --source SRC --period YYYY-Www --value N
      [--unit UNIT --note TEXT --observed-at ISO --evidence-url URL --provider P
       --metric-version V --artifact-id ID --provisional --replace --dry-run]
  push --file PATH [--replace --dry-run]     PATH holds { "snapshots": [...] }, 1 to 40, atomic
  list [--metric KEY --scope S --source SRC --metric-version V --from DATE --to DATE]

Series with source "dataops" (academy_visits, newsletter_clicks) are derived on
read and cannot be pushed. Targets are plan goals: dataops plans goals.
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

export const commands = { keys, list, push };

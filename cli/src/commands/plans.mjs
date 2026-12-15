import { UsageError } from "../errors.mjs";
import { apiFor } from "../session.mjs";
import { enc, positional, required, list } from "../format.mjs";

export const summary = "Plans and their goals (work is Tasks with --subject-type plan)";
export const help = `dataops plans - why and by when: plans, goals and notes

  list [--status draft|active|paused|done] [--tag TAG]
  show <plan>
  create --id SLUG --title TITLE [--objective TEXT --owner ID --tags a,b --start DATE --end DATE
      --source NAME=URL ...]
  update <plan> --version N [same fields, --status S]
  note <plan> --version N --text TEXT [--ref REQUEST]
  goals add <plan> --version N --ref REF --title TITLE --metric KEY --scope S --source SRC
      --baseline VALUE@DATE --baseline-note NOTE --target VALUE@DATE [--window week|rolling28]
      Use --baseline deferred --target deferred until measurement and review.
  goals show <plan> <ref> [--from DATE --to DATE]
  goals update <plan> <ref> --version N [same fields]
  goals remove <plan> <ref> --version N

A plan owns no work list. Its work is ordinary Tasks whose subject is the plan:
  dataops tasks create --description TEXT --subject-type plan --subject-id <plan>              due today
  dataops tasks create --description TEXT --subject-type plan --subject-id <plan> --date none  planned, not scheduled yet
  dataops tasks list --subject-type plan --subject-id <plan>
  dataops tasks update <task-id> --date D|none      schedule a plan step, or take its date away
Metric keys and snapshots: dataops metrics. All commands accept --json.
`;
const root = "/api/plans";
const at = (a, n = 0) => positional(a, n, "dataops plans <action> <plan>");
const pick = (a, mapping) =>
  Object.fromEntries(
    Object.entries(mapping)
      .filter(([key]) => a[key] !== undefined)
      .map(([key, value]) => [value, a[key]]),
  );
const version = (a) => {
  const n = Number(required(a, "version", "version"));
  if (!Number.isSafeInteger(n) || n < 1)
    throw new UsageError("--version must be a positive integer.");
  return n;
};
function links(value) {
  return (Array.isArray(value) ? value : [value]).map((v) => {
    const i = String(v).indexOf("=");
    if (i < 1) throw new UsageError("Links require NAME=URL.");
    return { name: v.slice(0, i), url: v.slice(i + 1) };
  });
}
function planBody(a) {
  const b = pick(a, {
    id: "id",
    title: "title",
    owner: "ownerId",
    status: "status",
    objective: "objective",
    start: "startDate",
    end: "endDate",
  });
  if (a.tags !== undefined) b.tags = list(a.tags);
  if (a.source !== undefined) b.sources = links(a.source);
  return b;
}
function point(v) {
  const i = String(v).indexOf("@");
  if (i < 1 || !Number.isFinite(Number(v.slice(0, i))))
    throw new UsageError("Expected VALUE@YYYY-MM-DD.");
  return { value: Number(v.slice(0, i)), date: v.slice(i + 1) };
}
function goalBody(a) {
  const b = pick(a, {
    ref: "ref",
    title: "title",
    metric: "metricKey",
    scope: "scope",
    source: "source",
    window: "window",
  });
  if (a.baseline !== undefined)
    b.baseline =
      a.baseline === "deferred"
        ? null
        : { ...point(a.baseline), note: a.baselineNote || "" };
  if (a.target !== undefined)
    b.target = a.target === "deferred" ? null : point(a.target);
  return b;
}
function output(a, io, result) {
  if (!a.json) io.print(JSON.stringify(result, null, 2));
  return result;
}

export async function listPlans(a, io) {
  return output(a, io, await apiFor(a).get(root, { query: pick(a, { status: "status", tag: "tag" }) }));
}
export async function show(a, io) {
  return output(a, io, await apiFor(a).get(`${root}/${enc(at(a))}`));
}
export async function create(a, io) {
  return output(a, io, await apiFor(a).post(root, planBody(a)));
}
export async function update(a, io) {
  const id = at(a);
  return output(a, io, await apiFor(a).patch(`${root}/${enc(id)}`, { ...planBody(a), version: version(a) }));
}
export async function note(a, io) {
  const id = at(a);
  return output(
    a,
    io,
    await apiFor(a).post(`${root}/${enc(id)}/notes`, {
      text: required(a, "text", "text"),
      ...pick(a, { ref: "ref" }),
      version: version(a),
    }),
  );
}
export async function goals(a, io) {
  const action = positional(a, 0, "dataops plans goals <add|show|update|remove> <plan> [ref]");
  const rest = { ...a, _: a._.slice(1) };
  const api = apiFor(rest);
  const path = `${root}/${enc(at(rest))}/goals`;
  let result;
  if (action === "show")
    result = await api.get(`${path}/${enc(at(rest, 1))}`, {
      query: pick(rest, { from: "from", to: "to" }),
    });
  else if (action === "add")
    result = await api.post(path, { window: "week", ...goalBody(rest), version: version(rest) });
  else if (action === "update")
    result = await api.patch(`${path}/${enc(at(rest, 1))}`, { ...goalBody(rest), version: version(rest) });
  else if (action === "remove")
    result = await api.delete(`${path}/${enc(at(rest, 1))}`, { version: version(rest) });
  else throw new UsageError("Use plans goals add|show|update|remove.");
  return output(rest, io, result);
}

export const commands = { list: listPlans, show, create, update, note, goals };

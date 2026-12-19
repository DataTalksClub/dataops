import { UsageError } from "../errors.mjs";
import { table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Operating Model: business units, functions, systems, gaps and roadmap";

export const help = `dataops operating-model - the web Operating Model view

Usage
  dataops operating-model show [--section NAME] [--json]
      Business units, functions, systems, gaps, lifecycles, assets,
      dependencies and the roadmap, as the web Operating Model page shows
      them. Without --section: the counts per section. --section takes one
      of business-units, functions, systems, gaps, lifecycles, assets,
      dependencies, roadmap and lists that section's rows. Read-only.
`;

// Section name as the web page names it -> where its rows live in the payload.
const SECTIONS = {
  "business-units": (model) => model.businessUnits,
  functions: (model) => model.functions,
  systems: (model) => model.systems,
  gaps: (model) => model.gaps,
  lifecycles: (model) => model.lifecycles,
  assets: (model) => model.assets,
  dependencies: (model) => model.dependencies,
  roadmap: (model) => model.roadmap?.sessions,
};

const meta = (item) => [
  item.managerTitle,
  item.currentCoverage,
  item.priority,
  item.proposedDate,
  item.owner,
  item.provider,
  item.risk,
  item.mitigation,
].filter(Boolean).join(" · ");

export async function show(args, io) {
  if (args._.length) throw new UsageError("Usage: dataops operating-model show [--section NAME] [--json]");
  const section = args.section === undefined ? "" : String(args.section);
  if (section && !SECTIONS[section])
    throw new UsageError(`--section must be one of: ${Object.keys(SECTIONS).join(", ")}.`);
  const result = await apiFor(args).get("/api/operating-model");
  const model = result?.model || {};
  if (section) {
    const items = SECTIONS[section](model) || [];
    if (args.json) return { section, items };
    table(io, items, [
      ["ID", (item) => item.id],
      ["NAME", (item) => item.name || item.title],
      ["ABOUT", (item) => item.outcome || item.goal || item.role],
      ["META", meta],
    ], `No ${section} in the operating model.`);
    io.print(`${items.length} ${items.length === 1 ? "row" : "rows"} (${section}).`);
    return { section, items };
  }
  if (args.json) return result;
  io.print(`Operating Model${model.freshness === "stale" ? " (last valid model; definitions are refreshing)" : ""}`);
  if (model.overviewDocumentId) io.print(`Overview document: ${model.overviewDocumentId}`);
  table(io, Object.entries(SECTIONS), [
    ["SECTION", ([name]) => name],
    ["ROWS", ([, rows]) => (rows(model) || []).length],
  ]);
  io.print("One section: dataops operating-model show --section NAME");
  return result;
}

export const commands = { show };

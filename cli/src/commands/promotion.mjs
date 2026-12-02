import { readFileSync } from "node:fs";
import { UsageError } from "../errors.mjs";
import { enc, fields, list as splitList, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Promotion plan: occasions, promo units, approvals, Typefully sync";

export const help = `dataops promotion - the Promotion plan (docs/promotion-plan.md)

Every info-occasion (event Cards, podcast live streams, standalone launches)
with its promo units across channels. Template and copy-bank units are
approved on creation and queued when unblocked; custom units are drafts until an owner
approves them, and DataOps refuses to mark an unapproved unit scheduled.
DataOps never calls Typefully: sync records the ids and statuses you push.

Occasion keys: card:<card-id>, podcast-episode:<episode-id>, standalone:<id>

Usage
  dataops promotion plan [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]
  dataops promotion gaps [--from YYYY-MM-DD] [--to YYYY-MM-DD] [--json]
  dataops promotion queue [--json]
  dataops promotion units [--occasion KEY] [--status ST] [--channel CH] [--from D] [--to D] [--json]
  dataops promotion channels [--json]
  dataops promotion show <unit-id> [--json]
  dataops promotion create --occasion KEY --channel CH --title TITLE --date YYYY-MM-DD [--time HH:MM]
      [--body TEXT | --body-file PATH] [--origin custom|template|copy-bank --ref REF] [--task TASK-ID] [--url URL]
      [--covers KEY,KEY] [--notes TEXT] [--blocked-by "Orin: Q&A Luma link"] [--json]
  dataops promotion update <unit-id> [--channel CH] [--title T] [--body TEXT | --body-file PATH] [--date D] [--time HH:MM]
      [--occasion KEY] [--covers KEY,KEY] [--origin O --ref REF] [--task TASK-ID] [--url URL] [--notes TEXT] [--blocked-by TEXT] [--version N] [--json]
      --covers replaces the additional occasions. Pass --covers= to clear them.
  dataops promotion delete <unit-id> [--version N] [--json]
  dataops promotion approve <unit-id> [--note TEXT] [--json]      (owner, signed in personally)
  dataops promotion reject <unit-id> [--note TEXT] [--json]       (owner, signed in personally)
  dataops promotion request-changes <unit-id> --body TEXT [--json] (owner, signed in personally)
      Sends the unit back for new copy: status changes-requested, approval withdrawn.
  dataops promotion requests [--json]
      Open change requests, oldest first, with the request and the current copy. Mira's to-do list.
  dataops promotion revise <unit-id> --body-file PATH [--title T] [--note TEXT] [--json]
      Replace the copy of a changes-requested unit (it returns to draft as "Revised" for Alexey),
      then add --note as a comment reply.
  dataops promotion comment <unit-id> --body TEXT [--json]
  dataops promotion comments [--occasion KEY] [--unit ID] [--json]
  dataops promotion sync <unit-id> [--status scheduled|published|approved] [--typefully-draft ID] [--typefully-post ID]
      [--typefully-set ID] [--typefully-url URL] [--scheduled-at ISO] [--published-at ISO] [--url URL] [--json]
  dataops promotion sync --file sync.json [--json]
      sync.json: {"records": [{"unitId" | "typefully": {"draftId", ...}, "status", "externalUrl"}]}
  dataops promotion copy (--units ID,ID | --from KEY) --to KEY [--keep-dates] [--json]
  dataops promotion occasion <key> [--title T --date D --kind launch|course|lightning-lesson|event|other --card ID]
      [--not-needed REASON | --required] [--notes TEXT] [--json]
  dataops promotion apply-playbook --occasion KEY --playbook ID [--json]
  dataops promotion playbooks [--json]
  dataops promotion playbook <id> --file playbook.json [--json]
      playbook.json: {"name", "description", "sourceRef", "steps": [{"key", "offsetDays", "channel", "title", "copyRef"}]}
  dataops promotion import --file inventory.(json|md) [--dry-run] [--json]
      JSON: {"occasions": [{"ref" | "key", "title", "date", "kind"}], "units": [{"occasionRef" | "occasionKey", "channel",
      "covers": ["KEY"], "title", "plannedDate", "status", "origin", "body", "scheduledAt",
      "typefully": {"draftId", "socialSetId", "postId", "url"}}]}
      Markdown: the first table whose header has occasion, date, channel, title columns (plus optional status, origin,
      ref, covers, typefully draft, typefully post, scheduled at, url, body).
      --dry-run validates and previews each row without saving.

Examples
  dataops promotion gaps --json
  dataops promotion requests --json
  dataops promotion revise 1b2c --body-file new.md --note "Cut the hook to nine words"
  dataops promotion create --occasion card:6f1c --channel alexey-linkedin --title "Main announcement" --date 2026-12-10 --body-file post.md
  dataops promotion create --occasion card:6f1c --channel telegram --title Reminder --date 2026-12-18 --origin copy-bank --ref bots-management:context/courses/llm-zoomcamp/copy-bank/telegram/reminder.md
  dataops promotion sync 1b2c --typefully-draft 8812 --scheduled-at 2026-12-10T09:00:00Z --status scheduled
  dataops promotion copy --from card:6f1c --to card:9a7e
`;

function readText(path) {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new UsageError(`Cannot read ${path}: ${error.message}`);
  }
}

function readJson(path) {
  try {
    return JSON.parse(readText(path));
  } catch (error) {
    if (error instanceof UsageError) throw error;
    throw new UsageError(`${path} is not valid JSON: ${error.message}`);
  }
}

function versionArg(args) {
  if (args.version === undefined) return undefined;
  const version = Number(args.version);
  if (!Number.isSafeInteger(version) || version < 1) throw new UsageError("--version must be a positive integer.");
  return version;
}

function unitFields(args) {
  const body = {};
  const map = [
    ["occasion", "occasionKey"], ["channel", "channel"], ["title", "title"], ["date", "plannedDate"], ["time", "plannedTime"],
    ["task", "taskId"], ["url", "externalUrl"], ["notes", "notes"], ["blockedBy", "blockedBy"],
  ];
  for (const [flag, key] of map) {
    const value = optionalString(args, flag);
    if (value !== undefined) body[key] = value;
  }
  const covers = optionalString(args, "covers");
  if (covers !== undefined) body.covers = splitList(covers);
  const bodyText = optionalString(args, "body");
  const bodyFile = optionalString(args, "bodyFile");
  if (bodyText !== undefined && bodyFile !== undefined) throw new UsageError("Use --body or --body-file, not both.");
  if (bodyText !== undefined) body.body = bodyText;
  if (bodyFile !== undefined) body.body = readText(bodyFile);
  const origin = optionalString(args, "origin");
  const ref = optionalString(args, "ref");
  if (origin !== undefined || ref !== undefined) body.origin = { type: origin || "custom", ...(ref ? { ref } : {}) };
  return body;
}

function unitLine(unit) {
  return [
    ["id", unit.id],
    ["occasion", unit.occasionKey],
    ["covers", unit.covers?.join(", ")],
    ["channel", unit.channel],
    ["title", unit.title],
    ["planned", `${unit.plannedDate}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`],
    ["status", unit.status],
    ["origin", `${unit.origin?.type || "custom"}${unit.origin?.ref ? ` ${unit.origin.ref}` : ""}`],
    ["blocked by", unit.blockedBy],
    ["typefully", unit.typefully ? [unit.typefully.draftId && `draft ${unit.typefully.draftId}`, unit.typefully.postId && `post ${unit.typefully.postId}`].filter(Boolean).join(", ") : ""],
    ["scheduled at", unit.typefully?.scheduledAt],
    ["rejection", unit.rejection?.note],
    ["change request", unit.changeRequest ? `${unit.changeRequest.body} (${unit.changeRequest.by}, ${unit.changeRequest.at}${unit.changeRequest.revisedAt ? `; revised ${unit.changeRequest.revisedAt}` : ""})` : ""],
    ["notes", unit.notes],
    ["body", unit.body],
    ["version", unit.version],
  ];
}

const unitColumns = [
  ["ID", (u) => u.id],
  ["DATE", (u) => u.plannedDate],
  ["CHANNEL", (u) => u.channel],
  ["STATUS", (u) => u.status],
  ["ORIGIN", (u) => u.origin?.type],
  ["OCCASION", (u) => u.occasionKey],
  ["TITLE", (u) => u.title],
];

export async function plan(args, io) {
  const result = await apiFor(args).get("/api/promotion/plan", { query: { from: optionalString(args, "from"), to: optionalString(args, "to") } });
  if (!args.json) {
    table(io, result.occasions || [], [
      ["DATE", (o) => o.date || ""],
      ["KIND", (o) => o.kind],
      ["KEY", (o) => o.key],
      ["UNITS", (o) => o.units.length],
      ["DRAFT", (o) => o.counts.draft],
      ["GAPS", (o) => o.gaps.map((gap) => gap.code).join(",")],
      ["TITLE", (o) => o.title],
    ], "No occasions in the window.");
  }
  return result;
}

export async function gaps(args, io) {
  const result = await apiFor(args).get("/api/promotion/plan", { query: { from: optionalString(args, "from"), to: optionalString(args, "to") } });
  const payload = { window: result.window, gaps: result.gaps };
  if (!args.json) {
    table(io, result.gaps || [], [
      ["DATE", (g) => g.date || ""],
      ["SEVERITY", (g) => g.severity],
      ["GAP", (g) => g.code],
      ["OCCASION", (g) => g.occasionKey],
      ["TITLE", (g) => g.title],
      ["WHY", (g) => g.message],
    ], "No coverage gaps.");
  }
  return payload;
}

export async function queue(args, io) {
  const result = await apiFor(args).get("/api/promotion/queue");
  if (!args.json) table(io, result.units || [], unitColumns, "The queue is empty.");
  return result;
}

export async function units(args, io) {
  const query = {};
  for (const name of ["occasion", "status", "channel", "from", "to"]) {
    const value = optionalString(args, name);
    if (value !== undefined) query[name] = value;
  }
  const result = await apiFor(args).get("/api/promotion/units", { query });
  if (!args.json) table(io, result.units || [], unitColumns, "No units match.");
  return result;
}

export async function channels(args, io) {
  const result = await apiFor(args).get("/api/promotion/channels");
  if (!args.json) table(io, result.channels || [], [["ID", (c) => c.id], ["LABEL", (c) => c.label], ["TYPEFULLY", (c) => (c.typefully ? "yes" : "")]]);
  return result;
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops promotion show <unit-id>");
  const result = await apiFor(args).get(`/api/promotion/units/${enc(id)}`);
  if (!args.json) {
    fields(io, unitLine(result.unit));
    const comments = result.unit?.comments || [];
    if (comments.length) {
      io.print("");
      table(io, comments, [
        ["AT", (c) => c.at],
        ["BY", (c) => c.by],
        ["COMMENT", (c) => c.body],
      ]);
    }
  }
  return result;
}

export async function comment(args, io) {
  const id = positional(args, 0, "dataops promotion comment <unit-id> --body TEXT");
  const body = optionalString(args, "body");
  if (!body) throw new UsageError("--body TEXT is required.");
  const api = apiFor(args);
  const result = await api.post(`/api/promotion/units/${enc(id)}/comments`, {
    body,
    ...(versionArg(args) !== undefined ? { version: versionArg(args) } : {}),
  });
  if (!args.json) io.print(`Comment added to ${id} (${result.comment.at}).`);
  return result;
}

export async function comments(args, io) {
  const query = {};
  const occasion = optionalString(args, "occasion");
  const unit = optionalString(args, "unit");
  if (occasion !== undefined) query.occasion = occasion;
  if (unit !== undefined) query.unitId = unit;
  const result = await apiFor(args).get("/api/promotion/comments", { query });
  if (!args.json) {
    table(io, result.comments || [], [
      ["AT", (item) => item.comment?.at || ""],
      ["BY", (item) => item.comment?.by || ""],
      ["UNIT", (item) => item.unitId],
      ["CHANNEL", (item) => item.channel],
      ["TITLE", (item) => item.unitTitle],
      ["COMMENT", (item) => item.comment?.body || ""],
    ], "No comments.");
  }
  return result;
}

export async function create(args, io) {
  const body = unitFields(args);
  for (const [key, flag] of [["occasionKey", "--occasion"], ["channel", "--channel"], ["title", "--title"], ["plannedDate", "--date"]]) {
    if (!body[key]) throw new UsageError(`${flag} is required.`);
  }
  const result = await apiFor(args).post("/api/promotion/units", body);
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

async function currentVersion(api, id, args) {
  return versionArg(args) ?? (await api.get(`/api/promotion/units/${enc(id)}`)).unit.version;
}

export async function update(args, io) {
  const id = positional(args, 0, "dataops promotion update <unit-id> [fields]");
  const api = apiFor(args);
  const patch = unitFields(args);
  if (!Object.keys(patch).length) throw new UsageError("Nothing to update.");
  const result = await api.patch(`/api/promotion/units/${enc(id)}`, { ...patch, version: await currentVersion(api, id, args) });
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function remove(args, io) {
  const id = positional(args, 0, "dataops promotion delete <unit-id>");
  const api = apiFor(args);
  const result = await api.delete(`/api/promotion/units/${enc(id)}`, undefined, { query: { version: await currentVersion(api, id, args) } });
  if (!args.json) io.print("Promo unit deleted.");
  return result;
}

function decide(action) {
  return async (args, io) => {
    const id = positional(args, 0, `dataops promotion ${action} <unit-id> [--note TEXT]`);
    const api = apiFor(args);
    const result = await api.post(`/api/promotion/units/${enc(id)}/${action}`, {
      version: await currentVersion(api, id, args),
      ...(optionalString(args, "note") ? { note: optionalString(args, "note") } : {}),
    });
    if (!args.json) fields(io, unitLine(result.unit));
    return result;
  };
}

export async function requestChangesCommand(args, io) {
  const id = positional(args, 0, "dataops promotion request-changes <unit-id> --body TEXT");
  const body = optionalString(args, "body");
  if (!body) throw new UsageError("--body TEXT is required: say what should change.");
  const api = apiFor(args);
  const result = await api.post(`/api/promotion/units/${enc(id)}/request-changes`, { version: await currentVersion(api, id, args), body });
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function requests(args, io) {
  const result = await apiFor(args).get("/api/promotion/requests");
  if (!args.json) {
    table(io, result.units || [], [
      ["ID", (u) => u.id],
      ["REQUESTED", (u) => u.changeRequest?.at || ""],
      ["BY", (u) => u.changeRequest?.by || ""],
      ["DATE", (u) => u.plannedDate],
      ["CHANNEL", (u) => u.channel],
      ["TITLE", (u) => u.title],
      ["REQUEST", (u) => u.changeRequest?.body || ""],
    ], "No open change requests.");
  }
  return result;
}

export async function revise(args, io) {
  const id = positional(args, 0, "dataops promotion revise <unit-id> --body-file PATH [--title T] [--note TEXT]");
  const bodyFile = optionalString(args, "bodyFile");
  if (!bodyFile) throw new UsageError("--body-file PATH is required.");
  const patch = { body: readText(bodyFile) };
  const title = optionalString(args, "title");
  if (title !== undefined) patch.title = title;
  const api = apiFor(args);
  const current = (await api.get(`/api/promotion/units/${enc(id)}`)).unit;
  if (current.status !== "changes-requested") {
    throw new UsageError(`Unit ${id} is ${current.status}, not changes-requested; use dataops promotion update to edit it.`);
  }
  const result = await api.patch(`/api/promotion/units/${enc(id)}`, { ...patch, version: current.version });
  const note = optionalString(args, "note");
  if (note) {
    const replied = await api.post(`/api/promotion/units/${enc(id)}/comments`, { body: note, version: result.unit.version });
    result.unit = replied.unit;
    result.comment = replied.comment;
  }
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function sync(args, io) {
  const api = apiFor(args);
  const file = optionalString(args, "file");
  if (file) {
    const payload = readJson(file);
    const records = Array.isArray(payload) ? payload : payload.records;
    if (!Array.isArray(records)) throw new UsageError(`${file} must hold {"records": [...]}`);
    const result = await api.post("/api/promotion/sync", { records });
    if (!args.json) {
      table(io, result.results || [], [["#", (r) => r.index], ["OK", (r) => (r.ok ? "yes" : "no")], ["UNIT", (r) => r.unitId || ""], ["STATUS", (r) => r.status || r.code || ""], ["ERROR", (r) => r.error || ""]]);
    }
    return result;
  }
  const id = positional(args, 0, "dataops promotion sync <unit-id> [flags] | --file sync.json");
  const typefully = {};
  const map = [["typefullyDraft", "draftId"], ["typefullyPost", "postId"], ["typefullySet", "socialSetId"], ["typefullyUrl", "url"], ["scheduledAt", "scheduledAt"], ["publishedAt", "publishedAt"]];
  for (const [flag, key] of map) {
    const value = optionalString(args, flag);
    if (value !== undefined) typefully[key] = value;
  }
  const body = {};
  if (Object.keys(typefully).length) body.typefully = typefully;
  const status = optionalString(args, "status");
  if (status !== undefined) body.status = status;
  const url = optionalString(args, "url");
  if (url !== undefined) body.externalUrl = url;
  if (!Object.keys(body).length) throw new UsageError("Nothing to sync: give --status, --typefully-* or --url.");
  const version = versionArg(args);
  if (version !== undefined) body.version = version;
  const result = await api.post(`/api/promotion/units/${enc(id)}/sync`, body);
  if (!args.json) fields(io, unitLine(result.unit));
  return result;
}

export async function copy(args, io) {
  const to = optionalString(args, "to");
  if (!to) throw new UsageError("--to KEY is required.");
  const units = optionalString(args, "units");
  const from = optionalString(args, "from");
  if (!units === !from) throw new UsageError("Give either --units ID,ID or --from KEY.");
  const body = { toOccasion: to, ...(units ? { unitIds: splitList(units) } : { fromOccasion: from }), ...(args.keepDates === true ? { keepDates: true } : {}) };
  const result = await apiFor(args).post("/api/promotion/units/copy", body);
  if (!args.json) table(io, result.created || [], unitColumns, "Nothing copied.");
  return result;
}

export async function occasion(args, io) {
  const key = positional(args, 0, "dataops promotion occasion <key> [fields]");
  const body = {};
  const map = [["title", "title"], ["date", "date"], ["kind", "kind"], ["card", "cardId"], ["notes", "notes"]];
  for (const [flag, field] of map) {
    const value = optionalString(args, flag);
    if (value !== undefined) body[field] = value;
  }
  const notNeeded = optionalString(args, "notNeeded");
  if (notNeeded !== undefined && args.required === true) throw new UsageError("Use --not-needed REASON or --required, not both.");
  if (notNeeded !== undefined) Object.assign(body, { promotion: "not-needed", notNeededReason: notNeeded });
  if (args.required === true) body.promotion = "required";
  const result = await apiFor(args).put(`/api/promotion/occasions/${enc(key)}`, body);
  if (!args.json) fields(io, Object.entries(result.occasion));
  return result;
}

export async function applyPlaybook(args, io) {
  const key = optionalString(args, "occasion");
  const playbookId = optionalString(args, "playbook");
  if (!key || !playbookId) throw new UsageError("--occasion KEY and --playbook ID are required.");
  const result = await apiFor(args).post(`/api/promotion/occasions/${enc(key)}/apply-playbook`, { playbookId });
  if (!args.json) table(io, result.created || [], unitColumns, `Nothing new: steps already planned (${(result.skipped || []).join(", ")}).`);
  return result;
}

export async function playbooks(args, io) {
  const result = await apiFor(args).get("/api/promotion/playbooks");
  if (!args.json) table(io, result.playbooks || [], [["ID", (p) => p.id], ["NAME", (p) => p.name], ["STEPS", (p) => p.steps.length], ["SOURCE", (p) => p.sourceRef || ""]], "No playbooks.");
  return result;
}

export async function playbook(args, io) {
  const id = positional(args, 0, "dataops promotion playbook <id> --file playbook.json");
  const file = optionalString(args, "file");
  const api = apiFor(args);
  if (!file) {
    const result = await api.get(`/api/promotion/playbooks/${enc(id)}`);
    if (!args.json) table(io, result.playbook.steps, [["KEY", (s) => s.key], ["OFFSET", (s) => s.offsetDays], ["CHANNEL", (s) => s.channel], ["TITLE", (s) => s.title], ["COPY", (s) => s.copyRef || ""]]);
    return result;
  }
  const result = await api.put(`/api/promotion/playbooks/${enc(id)}`, readJson(file));
  if (!args.json) io.print(`Playbook ${result.playbook.id} saved (version ${result.playbook.version}, ${result.playbook.steps.length} steps).`);
  return result;
}

const HEADER_KEYS = {
  occasion: "occasion",
  info_occasion: "occasion",
  event: "occasion",
  occasion_key: "occasionKey",
  key: "occasionKey",
  card: "card",
  card_id: "card",
  occasion_date: "occasionDate",
  event_date: "occasionDate",
  kind: "kind",
  date: "plannedDate",
  planned_date: "plannedDate",
  publish_date: "plannedDate",
  time: "plannedTime",
  channel: "channel",
  title: "title",
  unit: "title",
  angle: "title",
  status: "status",
  origin: "origin",
  ref: "ref",
  copy_bank: "ref",
  template: "ref",
  typefully_draft: "draftId",
  typefully_draft_id: "draftId",
  typefully_post: "postId",
  typefully_post_id: "postId",
  scheduled_at: "scheduledAt",
  covers: "covers",
  url: "url",
  link: "url",
  body: "body",
  text: "body",
};

function cells(line) {
  return line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
}

/**
 * Turn the first Markdown table with occasion, date, channel and title
 * columns into an import payload. Occasions named by card id use the Card;
 * any other occasion name becomes a standalone occasion (dated by an
 * occasion date column, else by its latest unit).
 */
export function inventoryFromMarkdown(markdown) {
  const lines = markdown.split(/\r?\n/);
  for (let index = 0; index < lines.length - 1; index += 1) {
    if (!lines[index].trim().startsWith("|") || !/^\s*\|?\s*:?-{3,}/.test(lines[index + 1])) continue;
    const headers = cells(lines[index]).map((header) => HEADER_KEYS[header.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "")] || null);
    const has = (name) => headers.includes(name);
    if (!(has("occasion") || has("occasionKey") || has("card")) || !has("plannedDate") || !has("channel") || !has("title")) continue;
    const occasions = new Map();
    const units = [];
    for (let row = index + 2; row < lines.length && lines[row].trim().startsWith("|"); row += 1) {
      const values = cells(lines[row]);
      const record = {};
      headers.forEach((header, column) => {
        if (header && values[column] !== undefined && values[column] !== "" && values[column] !== "-") record[header] = values[column];
      });
      if (!record.title) continue;
      const unit = { channel: record.channel, title: record.title, plannedDate: record.plannedDate };
      if (record.plannedTime) unit.plannedTime = record.plannedTime;
      if (record.status) unit.status = record.status.toLowerCase();
      if (record.covers) unit.covers = splitList(record.covers);
      if (record.scheduledAt) unit.scheduledAt = record.scheduledAt;
      if (record.body) unit.body = record.body.replace(/<br\s*\/?>/gi, "\n");
      if (record.origin || record.ref) unit.origin = { type: (record.origin || "custom").toLowerCase(), ...(record.ref ? { ref: record.ref } : {}) };
      if (record.draftId || record.postId) unit.typefully = { ...(record.draftId ? { draftId: record.draftId } : {}), ...(record.postId ? { postId: record.postId } : {}), ...(record.url ? { url: record.url } : {}) };
      else if (record.url) unit.externalUrl = record.url;
      const keyed = record.occasionKey || (record.card ? `card:${record.card}` : /^(card|podcast-episode|standalone):/.test(record.occasion || "") ? record.occasion : null);
      if (keyed) {
        unit.occasionKey = keyed;
      } else {
        const ref = record.occasion;
        const known = occasions.get(ref) || { ref, title: ref, kind: record.kind || "launch", date: record.occasionDate || "" };
        if (!known.date || (!record.occasionDate && unit.plannedDate > known.date)) known.date = record.occasionDate || unit.plannedDate;
        occasions.set(ref, known);
        unit.occasionRef = ref;
      }
      units.push(unit);
    }
    return { occasions: [...occasions.values()], units };
  }
  throw new UsageError("No Markdown table with occasion, date, channel and title columns was found.");
}

export async function importInventory(args, io) {
  const file = optionalString(args, "file") ?? (args._[0] ? String(args._[0]) : undefined);
  if (!file) throw new UsageError("--file PATH is required.");
  const payload = /\.md$/i.test(file) ? inventoryFromMarkdown(readText(file)) : readJson(file);
  const result = await apiFor(args).post("/api/promotion/import", { ...payload, dryRun: args.dryRun === true });
  if (!args.json) {
    io.print(`${result.dryRun ? "Dry run: would import" : "Imported"} ${result.occasions} occasions and ${result.units} units.`);
    if (result.dryRun) {
      result.preview.occasions.forEach((row, index) => {
        io.print(`Occasion ${index + 1}: ${row.action} ${row.key} ${[row.date, row.kind, row.title].filter(Boolean).join(" ")}`.trimEnd());
      });
      result.preview.units.forEach((row, index) => {
        io.print(`Unit ${index + 1}: ${[row.plannedDate, row.plannedTime, row.channel, row.status, row.title].filter(Boolean).join(" ")} (${row.occasionKey})`);
        if (row.covers?.length) io.print(`  Covers: ${row.covers.join(", ")}`);
        if (row.blockedBy) io.print(`  Blocked by: ${row.blockedBy}`);
        if (row.typefully?.draftId) io.print(`  Typefully draft: ${row.typefully.draftId}`);
        if (row.typefully?.scheduledAt) io.print(`  Scheduled at: ${row.typefully.scheduledAt}`);
      });
    }
  }
  return result;
}

export const commands = {
  plan,
  gaps,
  queue,
  units,
  channels,
  show,
  create,
  update,
  delete: remove,
  approve: decide("approve"),
  reject: decide("reject"),
  "request-changes": requestChangesCommand,
  requests,
  revise,
  comment,
  comments,
  sync,
  copy,
  occasion,
  "apply-playbook": applyPlaybook,
  playbooks,
  playbook,
  import: importInventory,
};

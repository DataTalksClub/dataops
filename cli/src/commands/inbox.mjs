import { UsageError } from "../errors.mjs";
import { enc, fields, integer, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Materials inbox: items waiting to be triaged into work";

export const help = `dataops inbox - the materials inbox (the web Inbox view)

Usage
  dataops inbox list [--status S] [--limit N] [--json]
      Materials dropped into the inbox, as the web list shows them.
      --status: all (default), unprocessed (new/triaged/blocked), processed,
      or one status: new, triaged, attached, converted, ignored, duplicate,
      blocked, archived. --limit caps the printed rows (default 50);
      --json returns the full payload.
  dataops inbox show <id> [--json]
      One item with its full body, links, files and history. Read-only.
`;

const STATUSES = ["all", "unprocessed", "processed", "new", "triaged", "attached", "converted", "ignored", "duplicate", "blocked", "archived"];

export async function list(args, io) {
  if (args._.length) throw new UsageError("Usage: dataops inbox list [--status S] [--limit N] [--json]");
  const status = args.status === undefined ? "all" : String(args.status);
  if (!STATUSES.includes(status)) throw new UsageError(`--status must be one of: ${STATUSES.join(", ")}.`);
  const limit = args.limit !== undefined ? integer(args.limit, "limit") : 50;
  const result = await apiFor(args).get("/api/inbox", { query: { status } });
  if (args.json) return result;
  const items = result?.items || [];
  table(io, items.slice(0, limit), [
    ["ID", (item) => item.id],
    ["STATUS", (item) => item.status],
    ["PRIORITY", (item) => item.priority],
    ["RECEIVED", (item) => String(item.sourceReceivedAt || item.createdAt || "").slice(0, 10)],
    ["TITLE", (item) => item.title],
  ], "Inbox is empty for this status.");
  io.print(`${items.length} ${items.length === 1 ? "item" : "items"} (${status})${items.length > limit ? `, first ${limit} shown` : ""}; ${result?.unprocessedCount ?? 0} unprocessed of ${result?.totalCount ?? items.length} total.`);
  return result;
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops inbox show <id>");
  const result = await apiFor(args).get(`/api/inbox/${enc(id)}`);
  if (args.json) return result;
  const item = result.item;
  fields(io, [
    ["id", item.id],
    ["title", item.title],
    ["status", item.status],
    ["priority", item.priority],
    ["source", item.source],
    ["received", item.sourceReceivedAt],
    ["summary", item.summary],
    ["tags", item.tags],
    ["tasks", item.taskIds],
    ["cards", item.cardIds],
    ["blocked", item.blockedReason],
    ["waiting for", item.waitingFor],
    ["follow up", item.followUpAt],
    ["resolution", item.resolutionReason],
  ]);
  for (const link of item.linkRefs || []) io.print(`link: ${link.title ? `${link.title} ` : ""}${link.url || ""}`.trimEnd());
  for (const file of item.fileRefs || []) io.print(`file: ${file.title || file.filename || file.fileId || JSON.stringify(file)}`);
  if (item.bodyRef) {
    io.print("");
    io.print(item.bodyRef);
  }
  return result;
}

export const commands = { list, show };

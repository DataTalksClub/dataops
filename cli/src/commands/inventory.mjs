import { UsageError } from "../errors.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Inventory: list, add, edit, receive, dispose and remove items";

export const help = `dataops inventory - the company's physical property

Usage
  dataops inventory list [--status awaiting-delivery|in-use|disposed|returned] [--json]
      List items (id, status, acquired date, amount, name). No writes.
  dataops inventory show <item-id> [--json]
      One item with its source invoice, pictures and exit records. No writes.
  dataops inventory add --transaction <transaction-id> [--allocation <row-id>]
      [--name NAME] [--type TYPE] [--usage active|idle] [--notes TEXT]
      [--awaiting-delivery] [--apply]
      Record an item for a ledger payment. Use --awaiting-delivery for something
      already paid that has not arrived. Dry-run by default; --apply writes.
  dataops inventory set <item-id> [--name NAME] [--type TYPE] [--usage active|idle]
      [--notes TEXT | --clear-notes] [--awaiting-delivery | --received [--received-date YYYY-MM-DD]]
      [--apply]
      Edit an item. --awaiting-delivery marks it paid but not received; --received
      moves it to in-use (received date defaults to today). Dry-run by default.
  dataops inventory dispose <item-id> --kind sold|decommissioned|returned --date YYYY-MM-DD
      [--proceeds AMOUNT] [--notes TEXT] [--apply]
  dataops inventory remove-disposal <item-id> <disposal-id> [--apply]
  dataops inventory remove <item-id> [--apply]
      Delete an item and keep it from being re-derived (a tombstone). Use it to
      collapse duplicate or mislabelled records.

Types: computer, phone, audio, furniture, accessory, other.
Sync new physical purchases from the ledger with: dataops bookkeeping inventory-sync
Writes print a dry run unless --apply is given.
`;

const TYPES = ["computer", "phone", "audio", "furniture", "accessory", "other"];
const STATUSES = ["awaiting-delivery", "in-use", "disposed", "returned"];
const KINDS = ["sold", "decommissioned", "returned"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const text = (args, name, max = 300) => {
  if (args[name] === undefined) return undefined;
  const value = String(args[name]).trim();
  if (!value || args[name] === true || value.length > max)
    throw new UsageError(`--${name} needs a non-empty value up to ${max} characters.`);
  return value;
};
const oneOf = (args, name, allowed) => {
  const value = text(args, name);
  if (value !== undefined && !allowed.includes(value))
    throw new UsageError(`--${name} must be one of: ${allowed.join(", ")}.`);
  return value;
};
const itemId = (args, usage) => {
  const id = String(args._[0] || "").trim();
  if (!id) throw new UsageError(usage);
  return id;
};
const row = (item) =>
  `${String(item.id).slice(0, 12)}  ${String(item.status || "").padEnd(17)} ${String(item.acquisitionDate || "").padEnd(10)} ${String(item.amountEur || item.amount || "").padStart(9)} ${item.currency && !item.amountEur ? item.currency : "EUR"}  ${item.name}${item.manual ? " (hand-recorded)" : ""}`;

async function items(api) {
  const result = await api.get("/api/bookkeeping/inventory");
  return Array.isArray(result?.items) ? result.items : [];
}

/** Accept a unique id prefix, as `inventory list` prints short ids. */
async function resolveId(api, given) {
  if (given.length >= 64) return given;
  const matches = (await items(api)).filter((item) => String(item.id).startsWith(given));
  if (matches.length === 1) return matches[0].id;
  throw new UsageError(matches.length ? `Id prefix ${given} matches ${matches.length} items; use more characters.` : `No inventory item starts with ${given}.`);
}

export async function list(args, io) {
  const status = oneOf(args, "status", STATUSES);
  const api = apiFor(args);
  const found = (await items(api))
    .filter((item) => !status || item.status === status)
    .sort((a, b) => String(b.acquisitionDate || "").localeCompare(String(a.acquisitionDate || "")));
  if (!args.json) for (const item of found) io.print(row(item));
  return { items: found };
}

export async function show(args, io) {
  const api = apiFor(args);
  const id = await resolveId(api, itemId(args, "Usage: dataops inventory show <item-id> [--json]"));
  const item = await api.get(`/api/bookkeeping/inventory/${encodeURIComponent(id)}`);
  if (!args.json) io.print(JSON.stringify(item, null, 2));
  return item;
}

async function write(args, io, { method, path, body, label, id }) {
  const result = { mode: args.apply ? "apply" : "dry-run", itemId: id, request: { method, path, body } };
  if (args.apply) result.item = await (method === "DELETE" ? api(args).delete(path) : api(args)[method.toLowerCase()](path, body));
  if (!args.json) io.print(`${result.mode}: ${args.apply ? "" : "would "}${label}${body ? `  ${JSON.stringify(body)}` : ""}`);
  return result;
}
const api = (args) => apiFor(args);

export async function add(args, io) {
  const transactionId = text(args, "transaction");
  if (!transactionId) throw new UsageError("Usage: dataops inventory add --transaction <transaction-id> [--allocation ROW] [--name NAME] [--type TYPE] [--awaiting-delivery] [--apply]");
  const body = {
    transactionId,
    allocationId: text(args, "allocation"),
    name: text(args, "name"),
    type: oneOf(args, "type", TYPES),
    usage: oneOf(args, "usage", ["active", "idle"]),
    notes: text(args, "notes", 2000),
    ...(args.awaitingDelivery ? { awaitingDelivery: true } : {}),
  };
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  return write(args, io, { method: "POST", path: "/api/bookkeeping/inventory/items", body, label: "add item", id: null });
}

export async function set(args, io) {
  const usage = "Usage: dataops inventory set <item-id> [--name N] [--type T] [--usage U] [--notes T|--clear-notes] [--awaiting-delivery|--received [--received-date D]] [--apply]";
  const id = await resolveId(api(args), itemId(args, usage));
  if (args.awaitingDelivery && args.received) throw new UsageError("Pass --awaiting-delivery or --received, not both.");
  if (args.notes !== undefined && args.clearNotes) throw new UsageError("Pass --notes or --clear-notes, not both.");
  const body = {
    name: text(args, "name"),
    type: oneOf(args, "type", TYPES),
    usage: oneOf(args, "usage", ["active", "idle"]),
    notes: args.clearNotes ? null : text(args, "notes", 2000),
  };
  if (args.awaitingDelivery) body.delivery = "awaiting";
  if (args.received) {
    body.delivery = "received";
    if (args.receivedDate !== undefined) {
      if (!DATE.test(String(args.receivedDate))) throw new UsageError("--received-date must be YYYY-MM-DD.");
      body.receivedDate = String(args.receivedDate);
    }
  } else if (args.receivedDate !== undefined) throw new UsageError("--received-date goes with --received.");
  for (const key of Object.keys(body)) if (body[key] === undefined) delete body[key];
  if (!Object.keys(body).length) throw new UsageError(usage);
  return write(args, io, { method: "PUT", path: `/api/bookkeeping/inventory/${encodeURIComponent(id)}`, body, label: `update ${id.slice(0, 12)}`, id });
}

export async function dispose(args, io) {
  const usage = "Usage: dataops inventory dispose <item-id> --kind sold|decommissioned|returned --date YYYY-MM-DD [--proceeds AMOUNT] [--notes TEXT] [--apply]";
  const id = await resolveId(api(args), itemId(args, usage));
  const kind = oneOf(args, "kind", KINDS);
  if (!kind || !DATE.test(String(args.date || ""))) throw new UsageError(usage);
  const disposal = { kind, date: String(args.date), proceeds: text(args, "proceeds", 20), notes: text(args, "notes", 500) };
  for (const key of Object.keys(disposal)) if (disposal[key] === undefined) delete disposal[key];
  return write(args, io, { method: "PUT", path: `/api/bookkeeping/inventory/${encodeURIComponent(id)}`, body: { disposal }, label: `record ${kind} for ${id.slice(0, 12)}`, id });
}

export async function removeDisposal(args, io) {
  const usage = "Usage: dataops inventory remove-disposal <item-id> <disposal-id> [--apply]";
  const id = await resolveId(api(args), itemId(args, usage));
  const disposalId = String(args._[1] || "").trim();
  if (!disposalId) throw new UsageError(usage);
  return write(args, io, { method: "PUT", path: `/api/bookkeeping/inventory/${encodeURIComponent(id)}`, body: { removeDisposalId: disposalId }, label: `remove exit record from ${id.slice(0, 12)}`, id });
}

export async function remove(args, io) {
  const id = await resolveId(api(args), itemId(args, "Usage: dataops inventory remove <item-id> [--apply]"));
  return write(args, io, { method: "DELETE", path: `/api/bookkeeping/inventory/${encodeURIComponent(id)}`, label: `remove item ${id.slice(0, 12)}`, id });
}

export const commands = { list, show, add, set, dispose, "remove-disposal": removeDisposal, remove };

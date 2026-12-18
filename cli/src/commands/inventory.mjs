import { readFile } from "node:fs/promises";
import { UsageError } from "../errors.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Inventory: list, add, edit, receive, cancel, credit, photograph, dispose and remove items";

export const help = `dataops inventory - the company's physical property

Usage
  dataops inventory list [--status awaiting-delivery|in-use|disposed|returned|cancelled] [--json]
      List items (id, status, acquired date, amount, name), then the count and
      total of what is in the inventory: in use or on its way. Disposed,
      returned and cancelled items are listed and not counted. No writes.
  dataops inventory show <item-id> [--json]
      One item with its source invoice, pictures and exit records. No writes.
  dataops inventory add --transaction <transaction-id> [--allocation <row-id>]
      [--name NAME] [--quantity N] [--type TYPE] [--usage active|idle] [--notes TEXT]
      [--awaiting-delivery] [--apply]
      Record an item for a ledger payment. An item is one physical thing: for a
      purchase of several units pass --quantity N, which records N items at the
      unit price (a total that does not divide evenly gives its spare cents to
      the first units, so the items always sum to the payment). A name that
      starts with a count ("2 x ...") is refused without --quantity. Use
      --awaiting-delivery for something already paid that has not arrived.
      Dry-run by default; --apply writes.
  dataops inventory set <item-id> [--name NAME] [--type TYPE] [--usage active|idle]
      [--notes TEXT | --clear-notes] [--awaiting-delivery | --received [--received-date YYYY-MM-DD]]
      [--apply]
      Edit an item. --awaiting-delivery marks it paid but not received; --received
      moves it to in-use (received date defaults to today). Dry-run by default.
  dataops inventory cancel <item-id>... [--date YYYY-MM-DD] [--notes TEXT] [--apply]
      The order was cancelled before delivery: the items leave the inventory
      and wait for the seller's credit note. Only for items not yet received;
      the date defaults to today.
  dataops inventory credit-matches [--json]
      Credit notes no item is linked to yet, each with the returned or cancelled
      items it would settle (same seller, same amount). No writes.
  dataops inventory credit <item-id>... --credit-note <ledger-row-or-invoice-draft-id> [--apply]
  dataops inventory credit <item-id>... --clear [--apply]
      Link returned or cancelled items to the seller's credit note, or unlink
      them. A draft still in review can be linked; the items show as credited
      once it is in the ledger.
  dataops inventory photo <item-id> --file <jpg|png|webp> [--apply]
  dataops inventory photo <item-id> --remove [--apply]
      Store, replace or remove the item's one photo (JPEG, PNG or WebP up to
      4 MiB; HEIC is refused).
  dataops inventory dispose <item-id> --kind sold|decommissioned|returned --date YYYY-MM-DD
      [--proceeds AMOUNT] [--notes TEXT] [--apply]
  dataops inventory remove-disposal <item-id> <disposal-id> [--apply]
  dataops inventory remove <item-id> [--apply]
      Delete an item and keep it from being re-derived (a tombstone). Use it to
      collapse duplicate or mislabelled records.
  dataops inventory split-units [--apply]
      One-off: items recorded as several units under one name ("2 x ...")
      become one item per unit at the unit price. Prints the counts only.

Types: computer, phone, audio, furniture, accessory, other.
Sync new physical purchases from the ledger with: dataops bookkeeping inventory-sync
Writes print a dry run unless --apply is given.
`;

const TYPES = ["computer", "phone", "audio", "furniture", "accessory", "other"];
const STATUSES = ["awaiting-delivery", "in-use", "disposed", "returned", "cancelled"];
const IN_INVENTORY = ["awaiting-delivery", "in-use"];
const PHOTO_TYPES = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp" };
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
  `${String(item.id).slice(0, 12)}  ${String(item.status || "").padEnd(17)} ${String(item.acquisitionDate || "").padEnd(10)} ${String(item.amountEur || item.amount || "").padStart(9)} ${item.currency && !item.amountEur ? item.currency : "EUR"}  ${item.name}${item.units ? ` (${item.unit} of ${item.units})` : ""}${item.manual ? " (hand-recorded)" : ""}${creditLabel(item)}`;
const creditLabel = (item) =>
  item.credit ? (item.credit.state === "booked" ? " [credited]" : " [credit note in review]")
    : ["returned", "cancelled"].includes(item.status) ? " [awaiting credit note]" : "";

/** Count and EUR total of what is in the inventory, as the Inventory page heads its list. */
function inventoryTotal(found) {
  const held = found.filter((item) => IN_INVENTORY.includes(item.status));
  const cents = held.reduce((total, item) => {
    const amount = item.amountEur || (String(item.currency || "").toUpperCase() === "EUR" ? item.amount : "");
    return total + (amount ? Math.round(Number(amount) * 100) : 0);
  }, 0);
  return { count: held.length, totalEur: (cents / 100).toFixed(2) };
}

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
  const total = inventoryTotal(found);
  if (!args.json) {
    for (const item of found) io.print(row(item));
    io.print(`In inventory: ${total.count} ${total.count === 1 ? "item" : "items"}, ${total.totalEur} EUR`);
  }
  return { items: found, inInventory: total };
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
  if (!transactionId) throw new UsageError("Usage: dataops inventory add --transaction <transaction-id> [--allocation ROW] [--name NAME] [--quantity N] [--type TYPE] [--awaiting-delivery] [--apply]");
  let quantity;
  if (args.quantity !== undefined) {
    quantity = typeof args.quantity === "string" ? Number(args.quantity) : NaN;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > 50)
      throw new UsageError("--quantity must be a whole number from 1 to 50.");
  }
  const body = {
    transactionId,
    allocationId: text(args, "allocation"),
    name: text(args, "name"),
    quantity,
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

/** Every positional argument is an item id (or a unique prefix). */
async function resolveIds(args, usage) {
  const given = args._.map((value) => String(value).trim()).filter(Boolean);
  if (!given.length) throw new UsageError(usage);
  const ids = [];
  for (const id of given) ids.push(await resolveId(api(args), id));
  return ids;
}

async function writeEach(args, io, ids, body, label) {
  const results = [];
  for (const id of ids)
    results.push(await write(args, io, { method: "PUT", path: `/api/bookkeeping/inventory/${encodeURIComponent(id)}`, body, label: `${label} ${id.slice(0, 12)}`, id }));
  return { mode: args.apply ? "apply" : "dry-run", results };
}

export async function cancel(args, io) {
  const usage = "Usage: dataops inventory cancel <item-id>... [--date YYYY-MM-DD] [--notes TEXT] [--apply]";
  const ids = await resolveIds(args, usage);
  const date = args.date === undefined ? new Date().toISOString().slice(0, 10) : String(args.date);
  if (!DATE.test(date)) throw new UsageError("--date must be YYYY-MM-DD.");
  const disposal = { kind: "cancelled", date, notes: text(args, "notes", 500) };
  if (disposal.notes === undefined) delete disposal.notes;
  return writeEach(args, io, ids, { disposal }, "cancel");
}

export async function credit(args, io) {
  const usage = "Usage: dataops inventory credit <item-id>... --credit-note <ledger-row-or-invoice-draft-id> | --clear [--apply]";
  const ids = await resolveIds(args, usage);
  const ref = text(args, "creditNote", 200);
  if (Boolean(ref) === Boolean(args.clear)) throw new UsageError(usage);
  return writeEach(args, io, ids, { creditNote: ref || null }, ref ? "link credit note to" : "unlink credit note from");
}

export async function creditMatches(args, io) {
  const result = await api(args).get("/api/bookkeeping/inventory/credit-note-matches");
  const matches = Array.isArray(result?.matches) ? result.matches : [];
  if (!args.json) {
    for (const match of matches)
      io.print(`${match.creditNote.ref}  ${match.creditNote.state.padEnd(9)} ${String(match.creditNote.date || "").padEnd(10)} ${String(match.creditNote.amountEur || "").padStart(9)} EUR  ${match.creditNote.counterparty}  ->  ${match.itemIds.map((id) => id.slice(0, 12)).join(" ")}`);
    if (!matches.length) io.print("No unlinked credit note matches a waiting item.");
  }
  return { matches };
}

export async function photo(args, io) {
  const usage = "Usage: dataops inventory photo <item-id> --file <jpg|png|webp> | --remove [--apply]";
  const id = await resolveId(api(args), itemId(args, usage));
  const path = `/api/bookkeeping/inventory/${encodeURIComponent(id)}/photo`;
  if (Boolean(args.file) === Boolean(args.remove) || args.file === true) throw new UsageError(usage);
  if (args.remove) {
    const result = { mode: args.apply ? "apply" : "dry-run", itemId: id, request: { method: "DELETE", path } };
    if (args.apply) result.item = await api(args).delete(path);
    if (!args.json) io.print(`${result.mode}: ${args.apply ? "" : "would "}remove the photo of ${id.slice(0, 12)}`);
    return result;
  }
  const file = String(args.file);
  const contentType = PHOTO_TYPES[file.toLowerCase().match(/\.[a-z0-9]+$/)?.[0] || ""];
  if (!contentType) throw new UsageError("--file must be a JPEG, PNG or WebP image (.jpg, .jpeg, .png, .webp).");
  const bytes = await readFile(file);
  if (bytes.length > 4 * 1024 * 1024) throw new UsageError("Photo exceeds the 4 MiB limit.");
  const result = { mode: args.apply ? "apply" : "dry-run", itemId: id, request: { method: "PUT", path, contentType, sizeBytes: bytes.length } };
  if (args.apply) result.item = await api(args).put(path, { contentType, contentBase64: bytes.toString("base64") });
  if (!args.json) io.print(`${result.mode}: ${args.apply ? "" : "would "}store a ${contentType} photo (${bytes.length} bytes) for ${id.slice(0, 12)}`);
  return result;
}

export async function splitUnits(args, io) {
  const result = await api(args).post("/api/bookkeeping/inventory/split-units", { apply: Boolean(args.apply) });
  if (!args.json) io.print(`${args.apply ? "apply" : "dry-run"}: ${args.apply ? "split" : "would split"} ${result.items} ${result.items === 1 ? "item" : "items"} into ${result.units} units`);
  return result;
}

export const commands = {
  list, show, add, set, cancel, credit, "credit-matches": creditMatches, photo,
  dispose, "remove-disposal": removeDisposal, remove, "split-units": splitUnits,
};

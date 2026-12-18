import { randomUUID } from "crypto";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LambdaEvent, LambdaResponse } from "../types";
import {
  BookkeepingItemLockedError,
  deleteBookkeepingItem,
  dismissInventorySeed,
  getBookkeepingItem,
  listBookkeepingItems,
  listTransactions,
  putBookkeepingItem,
  sweepInventory,
  updateBookkeepingItem,
} from "../db/bookkeeping";
import { json, parse, s3 } from "./bookkeepingShared";
import { listInvoices } from "../invoices/store";
import type { Invoice } from "../invoices/model";
import { creditSettlement, resolveCreditNote, suggestCreditNoteMatches } from "../finance/inventoryCredit";
import { splitMultiUnitItems } from "../finance/inventoryUnitSplit";
import {
  InventoryPhotoError,
  decodeInventoryPhoto,
  deleteInventoryPhoto,
  publicInventoryPhoto,
  readInventoryPhoto,
  storeInventoryPhoto,
  storedInventoryPhoto,
} from "../finance/inventoryPhoto";
import { realDate } from "../sponsorCrm/model";
import {
  INVENTORY_DELIVERIES,
  INVENTORY_DISPOSAL_KINDS,
  INVENTORY_TYPES,
  INVENTORY_USAGES,
  MAX_INVENTORY_UNITS,
  deriveInventoryDisposalState,
  inventoryItemId,
  inventoryItemSeed,
  inventorySourceRecord,
  inventoryUnitId,
  isValidMoney,
  leadingCount,
  splitIntoUnits,
  type InventoryDisposal,
  type InventoryDelivery,
  type InventoryDisposalKind,
  type InventoryType,
} from "../finance/inventory";

const realDateToday = () => new Date().toISOString().slice(0, 10);

function publicInventoryItem(item: Record<string, unknown>) {
  const { PK: _pk, SK: _sk, photo, ...safe } = item;
  const shown = publicInventoryPhoto(photo);
  return shown ? { ...safe, photo: shown } : safe;
}

/** DynamoDB rejects undefined attribute values; drop them before the put. */
function stripUndefined(value: Record<string, unknown>) {
  return Object.fromEntries(
    Object.entries(value).filter(([, child]) => child !== undefined),
  );
}

function validateInventoryEdit(input: Record<string, unknown>): string[] {
  const errors: string[] = [];
  if (input.name !== undefined && (typeof input.name !== "string" || !input.name.trim() || input.name.length > 300))
    errors.push("name");
  if (input.type !== undefined && !INVENTORY_TYPES.includes(String(input.type) as InventoryType))
    errors.push("type");
  if (input.usage !== undefined && !INVENTORY_USAGES.includes(String(input.usage) as (typeof INVENTORY_USAGES)[number]))
    errors.push("usage");
  // Status and exit dates follow the disposal records; editing them
  // directly is rejected so clients cannot fight the derivation.
  if (input.status !== undefined) errors.push("status");
  if (input.disposedDate !== undefined) errors.push("disposedDate");
  if (input.returnedDate !== undefined) errors.push("returnedDate");
  if (input.cancelledDate !== undefined) errors.push("cancelledDate");
  // Delivery: mark a paid item as not yet received, or received (optionally
  // with the day it arrived). Status follows it.
  if (input.delivery !== undefined && !INVENTORY_DELIVERIES.includes(String(input.delivery) as InventoryDelivery))
    errors.push("delivery");
  if (input.receivedDate !== undefined && input.receivedDate !== null
    && (input.delivery !== "received" || !realDate(input.receivedDate)))
    errors.push("receivedDate");
  if (input.notes !== undefined && input.notes !== null && (typeof input.notes !== "string" || input.notes.length > 2000))
    errors.push("notes");
  // A credit note is linked by reference or unlinked with null.
  if (input.creditNote !== undefined && input.creditNote !== null
    && (typeof input.creditNote !== "string" || !input.creditNote.trim() || input.creditNote.length > 200))
    errors.push("creditNote");
  return errors;
}

/**
 * Validate a disposal record (sell / decommission) or the removal of one.
 * Status and disposedDate are derived from the records themselves, so they
 * are not writable fields.
 */
function validateDisposalChange(input: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const disposal = input.disposal as Record<string, unknown> | undefined;
  if (disposal !== undefined) {
    if (!disposal || typeof disposal !== "object" || Array.isArray(disposal))
      errors.push("disposal");
    else {
      if (!INVENTORY_DISPOSAL_KINDS.includes(String(disposal.kind) as InventoryDisposalKind))
        errors.push("disposal.kind");
      if (!realDate(disposal.date)) errors.push("disposal.date");
      const sold = disposal.kind === "sold";
      if (disposal.proceeds === undefined) {
        if (sold) errors.push("disposal.proceeds");
      } else if (!isValidMoney(disposal.proceeds)) errors.push("disposal.proceeds");
      if (disposal.currency !== undefined && disposal.currency !== null
        && (typeof disposal.currency !== "string" || !/^[A-Za-z]{3}$/.test(disposal.currency)))
        errors.push("disposal.currency");
      if (disposal.notes !== undefined && disposal.notes !== null
        && (typeof disposal.notes !== "string" || String(disposal.notes).length > 500))
        errors.push("disposal.notes");
    }
  }
  if (input.removeDisposalId !== undefined
    && (typeof input.removeDisposalId !== "string" || !input.removeDisposalId.trim()))
    errors.push("removeDisposalId");
  return errors;
}

const creditRef = (item: Record<string, unknown>) => {
  const ref = (item.creditNote as Record<string, unknown> | undefined)?.ref;
  return typeof ref === "string" ? ref : "";
};

const invoicesById = (invoices: readonly Invoice[]) => new Map(invoices.map((invoice) => [invoice.id, invoice]));

/**
 * Attach the current ledger record each item was derived from and, on an
 * item with a linked credit note, where that note stands and whether the
 * items linked to it add up to it. `all` is the whole inventory when `items`
 * is a part of it, so the sum covers every linked item.
 */
async function enrichWithSource(
  client: DynamoDBDocumentClient,
  items: Record<string, unknown>[],
  all?: Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  if (!items.length) return items;
  const transactions = await listTransactions(client);
  const byId = new Map(transactions.map((transaction) => [String(transaction.id), transaction]));
  const credited = items.some((item) => creditRef(item));
  const invoices = credited ? invoicesById(await listInvoices(client)) : new Map<string, Invoice>();
  const inventory = credited ? all ?? await listBookkeepingItems(client, "inventory") : [];
  return items.map((item) => {
    const source = inventorySourceRecord(item, byId.get(String(item.transactionId || "")));
    const ref = creditRef(item);
    const resolved = ref ? resolveCreditNote(ref, byId, invoices) : null;
    const credit = resolved
      ? { ...resolved, ...creditSettlement(resolved, inventory.filter((other) => creditRef(other) === ref)) }
      : undefined;
    return { ...item, ...(source ? { source } : {}), ...(credit ? { credit } : {}) };
  });
}

export async function handleBookkeepingInventoryRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (path === "/api/bookkeeping/inventory" && method === "GET") {
    const stored = await listBookkeepingItems(client, "inventory");
    const items = await enrichWithSource(client, stored, stored);
    return json(200, { items: items.map(publicInventoryItem) });
  }

  // Credit notes no item is linked to yet, with the waiting items each would settle.
  if (path === "/api/bookkeeping/inventory/credit-note-matches" && method === "GET") {
    const [items, transactions, invoices] = await Promise.all([
      listBookkeepingItems(client, "inventory"),
      listTransactions(client),
      listInvoices(client),
    ]);
    // ?ref= narrows the answer to one credit note, for that note's own record.
    const ref = event.queryStringParameters?.ref;
    const matches = suggestCreditNoteMatches(items, transactions, invoices);
    return json(200, { matches: ref ? matches.filter((match) => match.creditNote.ref === ref) : matches });
  }

  // One-off: split items recorded as several units into one item per unit.
  if (path === "/api/bookkeeping/inventory/split-units" && method === "POST") {
    const body = parse(event.body || null) || {};
    return json(200, await splitMultiUnitItems(client, body.apply === true));
  }

  if (path === "/api/bookkeeping/inventory/sweep" && method === "POST") {
    const result = await sweepInventory(client);
    return json(201, {
      matched: result.matched,
      created: result.created.length,
      items: result.created.map(publicInventoryItem),
    });
  }

  // Record an inventory item for a purchase picked from the ledger. One
  // invoice can yield several items (one payment, two things), and every
  // item keeps the same invoice as its source record.
  if (path === "/api/bookkeeping/inventory/items" && method === "POST") {
    const body = parse(event.body || null);
    if (!body) return json(400, { error: "Invalid JSON" });
    const transactionId = typeof body.transactionId === "string" ? body.transactionId.trim() : "";
    if (!transactionId) return json(400, { error: "transactionId is required", fields: ["transactionId"] });
    const transaction = await getBookkeepingItem(client, "bookkeeping", transactionId);
    if (!transaction || transaction.voidStatus === "voided")
      return json(404, { error: "Transaction not found", fields: ["transactionId"] });
    const allocationId = typeof body.allocationId === "string" && body.allocationId.trim()
      ? body.allocationId.trim()
      : undefined;
    const source = inventorySourceRecord({ transactionId, allocationId }, transaction);
    if (allocationId && !source)
      return json(400, { error: "Unknown allocation row", fields: ["allocationId"] });
    if (body.quantity !== undefined
      && (!Number.isSafeInteger(body.quantity) || Number(body.quantity) < 1 || Number(body.quantity) > MAX_INVENTORY_UNITS))
      return json(400, { error: `quantity must be a whole number from 1 to ${MAX_INVENTORY_UNITS}`, fields: ["quantity"] });
    let name = typeof body.name === "string" && body.name.trim()
      ? body.name.trim()
      : String(source?.description || "");
    if (!name || name.length > 300)
      return json(400, { error: "name is required", fields: ["name"] });
    // An item is one physical thing. A count in front of the name is never
    // guessed at: the request says how many units there are, and the count
    // leaves the name when it is that number.
    const counted = leadingCount(name);
    if (counted && body.quantity === undefined)
      return json(400, {
        error: `The name starts with a count: set the number of units to ${counted.count} to record ${counted.count} items, or to 1 if the count belongs to the name.`,
        fields: ["quantity"],
      });
    const quantity = body.quantity === undefined ? 1 : Number(body.quantity);
    if (counted && quantity > 1) {
      if (counted.count !== quantity)
        return json(400, { error: "The count in the name and quantity disagree", fields: ["name", "quantity"] });
      name = counted.rest;
    }
    if (body.type !== undefined && !INVENTORY_TYPES.includes(String(body.type) as InventoryType))
      return json(400, { error: "Invalid inventory item", fields: ["type"] });
    if (body.usage !== undefined && !INVENTORY_USAGES.includes(String(body.usage) as (typeof INVENTORY_USAGES)[number]))
      return json(400, { error: "Invalid inventory item", fields: ["usage"] });
    if (body.notes !== undefined && body.notes !== null
      && (typeof body.notes !== "string" || body.notes.length > 2000))
      return json(400, { error: "Invalid inventory item", fields: ["notes"] });
    if (body.awaitingDelivery !== undefined && typeof body.awaitingDelivery !== "boolean")
      return json(400, { error: "Invalid inventory item", fields: ["awaitingDelivery"] });
    const awaitingDelivery = body.awaitingDelivery === true;
    if (allocationId) {
      const existing = await listBookkeepingItems(client, "inventory");
      if (existing.some((item) => String(item.transactionId || "") === transactionId && item.allocationId === allocationId))
        return json(409, { error: "This invoice row already has an inventory item; remove that one first to record it again." });
    }
    if (!allocationId) {
      // A payment without invoice rows derives one automatic transaction-level
      // item; recording items by hand replaces it. Dismiss that seed so the
      // automatic entry never comes back alongside the hand-recorded ones,
      // but refuse while the automatic item still exists.
      const existing = await listBookkeepingItems(client, "inventory");
      const clash = existing.find((item) =>
        String(item.transactionId || "") === transactionId && !item.allocationId && !item.manual);
      if (clash)
        return json(409, { error: "This invoice already has an inventory item; remove that one first to record its items separately." });
      await dismissInventorySeed(client, inventoryItemSeed(transactionId), { transactionId });
    }
    // Quantity N records N items at the unit price; together they sum to
    // the purchase line exactly, and each keeps the same invoice and payment.
    const units = splitIntoUnits({ amount: source?.amount, amountEur: source?.amountEur }, quantity);
    const created: Record<string, unknown>[] = [];
    for (const unit of units) {
      const id = !allocationId
        ? inventoryItemId(transactionId, `manual:${randomUUID()}`)
        : unit.unit ? inventoryUnitId(transactionId, allocationId, unit.unit) : inventoryItemId(transactionId, allocationId);
      const { item } = await putBookkeepingItem(client, "inventory", stripUndefined({
        id,
        transactionId,
        allocationId,
        manual: true,
        name,
        type: typeof body.type === "string" ? String(body.type) : "other",
        vendor: String(source?.counterparty ?? ""),
        acquisitionDate: String(source?.date ?? ""),
        amount: unit.amount,
        currency: source?.currency,
        amountEur: unit.amountEur,
        unit: unit.unit,
        units: unit.units,
        status: awaitingDelivery ? "awaiting-delivery" : "in-use",
        ...(awaitingDelivery ? { awaitingDelivery: true } : {}),
        usage: typeof body.usage === "string" ? String(body.usage) : "active",
        ...(body.notes !== undefined && body.notes !== null && String(body.notes).trim()
          ? { notes: String(body.notes).trim() }
          : {}),
      }));
      created.push(publicInventoryItem(item));
    }
    const enriched = await enrichWithSource(client, created);
    return json(201, { items: enriched });
  }

  const photo = path.match(/^\/api\/bookkeeping\/inventory\/([^/]+)\/photo$/);
  if (photo) return handlePhoto(decodeURIComponent(photo[1]), method, event, client);

  const item = path.match(/^\/api\/bookkeeping\/inventory\/([^/]+)$/);
  if (item) {
    const id = decodeURIComponent(item[1]);
    const body = parse(event.body || null);
    if (method === "GET") {
      const existing = await getBookkeepingItem(client, "inventory", id);
      if (!existing) return json(404, { error: "Not found" });
      const [enriched] = await enrichWithSource(client, [publicInventoryItem(existing)]);
      return json(200, enriched);
    }
    if (method === "PUT") {
      if (!body) return json(400, { error: "Invalid JSON" });
      if (body.disposal !== undefined && body.removeDisposalId !== undefined)
        return json(400, { error: "Add or remove one disposal per request", fields: ["disposal", "removeDisposalId"] });
      const errors = [...validateInventoryEdit(body), ...validateDisposalChange(body)];
      if (errors.length) return json(400, { error: "Invalid inventory item", fields: errors });
      const expectedUpdatedAt =
        typeof body.expectedUpdatedAt === "string" && body.expectedUpdatedAt.trim()
          ? body.expectedUpdatedAt.trim()
          : undefined;
      // Only named fields change; an empty value clears the stored one.
      // Amounts and names are seeded from the ledger and are not editable here.
      const value: Record<string, unknown> = {};
      if (body.name !== undefined) value.name = String(body.name).trim();
      if (body.type !== undefined) value.type = String(body.type);
      if (body.usage !== undefined) value.usage = String(body.usage);
      if (body.notes !== undefined)
        value.notes = body.notes === null || !String(body.notes).trim() ? undefined : String(body.notes);
      if (body.delivery !== undefined) {
        const existing = await getBookkeepingItem(client, "inventory", id);
        if (!existing) return json(404, { error: "Not found" });
        const awaiting = body.delivery === "awaiting";
        value.awaitingDelivery = awaiting ? true : undefined;
        value.receivedDate = awaiting ? undefined
          : (typeof body.receivedDate === "string" ? body.receivedDate : realDateToday());
        // Exit records (if any) still decide the status; otherwise delivery does.
        const records = (Array.isArray(existing.disposals) ? existing.disposals : [])
          .filter((record): record is InventoryDisposal => Boolean(record) && typeof record === "object");
        if (body.disposal === undefined && body.removeDisposalId === undefined)
          Object.assign(value, deriveInventoryDisposalState(records, awaiting));
      }
      if (body.disposal !== undefined || body.removeDisposalId !== undefined) {
        const existing = await getBookkeepingItem(client, "inventory", id);
        if (!existing) return json(404, { error: "Not found" });
        const records = (Array.isArray(existing.disposals) ? existing.disposals : [])
          .filter((record): record is InventoryDisposal => Boolean(record) && typeof record === "object");
        let next: InventoryDisposal[];
        if (body.disposal !== undefined) {
          const disposal = body.disposal as Record<string, unknown>;
          // Cancelled means the order ended before anything was delivered.
          if (disposal.kind === "cancelled" && existing.status !== "awaiting-delivery")
            return json(409, { error: "Only an item that has not been delivered can be cancelled; record a return instead." });
          const record: InventoryDisposal = {
            id: randomUUID(),
            kind: String(disposal.kind) as InventoryDisposalKind,
            date: String(disposal.date),
          };
          if (isValidMoney(disposal.proceeds)) {
            record.proceeds = String(disposal.proceeds);
            record.currency = disposal.currency ? String(disposal.currency).toUpperCase() : "EUR";
          }
          if (disposal.notes !== undefined && disposal.notes !== null && String(disposal.notes).trim())
            record.notes = String(disposal.notes);
          next = [...records, record];
        } else {
          const removeId = String(body.removeDisposalId);
          if (!records.some((record) => record.id === removeId))
            return json(404, { error: "Unknown disposal record", fields: ["removeDisposalId"] });
          next = records.filter((record) => record.id !== removeId);
        }
        // Status follows the records: disposing stamps the item, removing the
        // last record puts it back in use.
        const awaiting = body.delivery !== undefined
          ? body.delivery === "awaiting"
          : existing.awaitingDelivery === true;
        Object.assign(value, deriveInventoryDisposalState(next, awaiting));
      }
      if (body.creditNote !== undefined) {
        if (body.creditNote === null) value.creditNote = undefined;
        else {
          const existing = await getBookkeepingItem(client, "inventory", id);
          if (!existing) return json(404, { error: "Not found" });
          const status = value.status ?? existing.status;
          if (status !== "returned" && status !== "cancelled")
            return json(409, { error: "A credit note settles a returned or cancelled item." });
          const ref = String(body.creditNote).trim();
          const transactions = await listTransactions(client);
          const resolved = resolveCreditNote(
            ref,
            new Map(transactions.map((transaction) => [String(transaction.id), transaction])),
            invoicesById(await listInvoices(client)),
          );
          if (!resolved)
            return json(400, { error: "Not a supplier credit note: pass its ledger row or its invoice draft", fields: ["creditNote"] });
          value.creditNote = { ref, linkedAt: new Date().toISOString() };
        }
      }
      // Ledger-seeded fields are not editable; a request naming none of the
      // editable ones is a read-back, not a write.
      if (!Object.keys(value).length) {
        const existing = await getBookkeepingItem(client, "inventory", id);
        if (!existing) return json(404, { error: "Not found" });
        const [enriched] = await enrichWithSource(client, [publicInventoryItem(existing)]);
        return json(200, enriched);
      }
      try {
        const updated = await updateBookkeepingItem(client, "inventory", id, expectedUpdatedAt, value);
        if (!updated) return json(404, { error: "Not found" });
        const [enriched] = await enrichWithSource(client, [publicInventoryItem(updated)]);
        return json(200, enriched);
      } catch (error) {
        if (error instanceof BookkeepingItemLockedError)
          return json(409, { error: "Inventory item changed; refresh and retry." });
        throw error;
      }
    }
    if (method === "DELETE") {
      let removed: Record<string, unknown> | null = null;
      try {
        removed = await deleteBookkeepingItem(client, "inventory", id);
        const removedPhoto = storedInventoryPhoto(removed?.photo);
        if (removedPhoto) await deleteInventoryPhoto(s3, removedPhoto);
        if (removed) {
          // Tombstone the seed so the sweep and later ledger writes never
          // re-derive this item. Removal is deliberate (API or CLI only, no
          // UI affordance), and the tombstone makes it stick.
          const transactionId = String(removed.transactionId || "");
          const allocationId = typeof removed.allocationId === "string" ? removed.allocationId : undefined;
          await dismissInventorySeed(
            client,
            inventoryItemSeed(transactionId, allocationId),
            {
              transactionId,
              ...(allocationId !== undefined ? { allocationId } : {}),
              ...(removed.manual ? { manual: true } : {}),
            },
          );
        }
        return removed ? { statusCode: 204, headers: {}, body: "" } : json(404, { error: "Not found" });
      } catch (error) {
        if (error instanceof BookkeepingItemLockedError)
          return json(409, { error: "Inventory item changed; refresh and retry." });
        throw error;
      }
    }
  }
  return null;
}

/** The item's one photo: PUT stores or replaces it, GET returns the image, DELETE removes it. */
async function handlePhoto(
  id: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  const existing = await getBookkeepingItem(client, "inventory", id);
  if (!existing) return json(404, { error: "Not found" });
  const current = storedInventoryPhoto(existing.photo);
  try {
    if (method === "GET") {
      if (!current) return json(404, { error: "This item has no photo" });
      const bytes = await readInventoryPhoto(s3, current);
      return {
        statusCode: 200,
        headers: {
          "Content-Type": current.contentType,
          "Cache-Control": "private, no-store",
          "X-Content-Type-Options": "nosniff",
        },
        body: bytes.toString("base64"),
        isBase64Encoded: true,
      };
    }
    if (method === "PUT") {
      const body = parse(event.body || null);
      if (!body) return json(400, { error: "Invalid JSON" });
      const stored = await storeInventoryPhoto(s3, id, decodeInventoryPhoto(body));
      const updated = await updateBookkeepingItem(client, "inventory", id, undefined, { photo: stored });
      if (current) await deleteInventoryPhoto(s3, current);
      if (!updated) return json(404, { error: "Not found" });
      const [enriched] = await enrichWithSource(client, [updated]);
      return json(200, publicInventoryItem(enriched));
    }
    if (method === "DELETE") {
      if (!current) return json(404, { error: "This item has no photo" });
      const updated = await updateBookkeepingItem(client, "inventory", id, undefined, { photo: undefined });
      await deleteInventoryPhoto(s3, current);
      if (!updated) return json(404, { error: "Not found" });
      const [enriched] = await enrichWithSource(client, [updated]);
      return json(200, publicInventoryItem(enriched));
    }
  } catch (error) {
    if (error instanceof InventoryPhotoError) return json(error.statusCode, { error: error.message });
    throw error;
  }
  return json(405, { error: "Method not allowed" });
}

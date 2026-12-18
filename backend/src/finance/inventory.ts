import { createHash } from "crypto";

// The inventory tracks physical things bought for the company so the balance
// shows what hardware and furniture exists. Items are derived from ledger
// expenses: one inventory entry per physical purchase (or per allocated
// invoice row when one payment bought several things).
export const INVENTORY_TYPES = [
  "computer",
  "phone",
  "audio",
  "furniture",
  "accessory",
  "other",
] as const;
export type InventoryType = (typeof INVENTORY_TYPES)[number];

// "awaiting-delivery": paid for, not received yet. The purchase is recorded
// but the item is not owned or used; "received" moves it to in-use.
// "cancelled": ordered and paid, never delivered, the order was cancelled.
export const INVENTORY_STATUSES = ["awaiting-delivery", "in-use", "disposed", "returned", "cancelled"] as const;
export type InventoryStatus = (typeof INVENTORY_STATUSES)[number];

// What counts as inventory: things held or on their way. Disposed, returned
// and cancelled items stay on record and leave the count and the total.
export const IN_INVENTORY_STATUSES: readonly InventoryStatus[] = ["awaiting-delivery", "in-use"];
export const isInInventory = (item: { status?: unknown }) =>
  IN_INVENTORY_STATUSES.includes(String(item.status || "") as InventoryStatus);

// One purchase line is split into at most this many unit items; a larger
// quantity is bulk stock, not things tracked one by one.
export const MAX_INVENTORY_UNITS = 50;

// Whether the item is actively used day to day or sits idle: still owned,
// still on the balance, just not in daily use.
export const INVENTORY_USAGES = ["active", "idle"] as const;
export type InventoryUsage = (typeof INVENTORY_USAGES)[number];

// An exit record for an inventory item: sold off, decommissioned (scrapped,
// recycled, given away without payment), or returned to the vendor.
export const INVENTORY_DELIVERIES = ["awaiting", "received"] as const;
export type InventoryDelivery = (typeof INVENTORY_DELIVERIES)[number];

export const INVENTORY_DISPOSAL_KINDS = ["sold", "decommissioned", "returned", "cancelled"] as const;
export type InventoryDisposalKind = (typeof INVENTORY_DISPOSAL_KINDS)[number];

export type InventoryDisposal = {
  id: string;
  kind: InventoryDisposalKind;
  date: string;
  /** Money received, required when the item was sold. */
  proceeds?: string;
  currency?: string;
  notes?: string;
};

export const DEFAULT_INVENTORY_FROM_YEAR = 2022;

// Ordered: the first matching bucket wins, so "Surface Pro 12" Keyboard"
// lands in computer even though it also names a keyboard. Phrases precede
// bare words to keep "Standing desk" out of "Standard plan" trouble.
const TYPE_PATTERNS: [InventoryType, RegExp][] = [
  [
    "computer",
    /\b(laptop|notebook|macbook|thinkpad|thinkcentre|surface|computer|desktop|workstation|tablet|ipad|mini pc|copilot\+ pc|pc)\b/i,
  ],
  ["phone", /\b(phone|iphone|smartphone|mobile|pixel)\b/i],
  [
    "audio",
    /\b(microphone|mikrofon|headset|headphones|earphones|earbuds|earpods|airpods|speaker|lavalier)\b/i,
  ],
  ["furniture", /\b(desk|schreibtisch|chair|stuhl|shelf|regal|lamp|lampe)\b/i],
  [
    "accessory",
    /\b(keyboard|tastatur|mouse|maus|cable|kabel|hdmi|usb|adapter|dock|case|cover|screen|power strip|capture card|wi-?fi|router|webcam|camera|watch|tripod|powerbank|battery|akku|ssd|hard drive|festplatte|connector|pen|monitor|display|stylus)\b/i,
  ],
];

export type PhysicalItemCandidate = {
  transactionId: string;
  allocationId?: string;
  name: string;
  type: InventoryType;
  vendor: string;
  acquisitionDate: string;
  amount?: string;
  currency?: string;
  amountEur?: string;
  /** Position among the units of one purchase line; set only when the line bought several. */
  unit?: number;
  units?: number;
};

/** Classify a purchase description into an inventory type, or null when it names no physical item. */
export function classifyPhysicalItem(description: string): InventoryType | null {
  const text = String(description || "");
  if (!text.trim()) return null;
  for (const [type, pattern] of TYPE_PATTERNS) {
    if (pattern.test(text)) return type;
  }
  return null;
}

export function inventoryItemSeed(transactionId: string, allocationId?: string) {
  return `inventory:${transactionId}:${allocationId || "tx"}`;
}

export function inventoryItemId(transactionId: string, allocationId?: string) {
  return createHash("sha256").update(inventoryItemSeed(transactionId, allocationId)).digest("hex");
}

/**
 * Id of one unit of a purchase line that bought several. A single-unit line
 * keeps inventoryItemId, so the unit count never changes existing ids.
 */
export function inventoryUnitId(transactionId: string, allocationId: string | undefined, unit: number) {
  return createHash("sha256").update(`${inventoryItemSeed(transactionId, allocationId)}:unit:${unit}`).digest("hex");
}

/**
 * Split a money amount into `count` unit amounts that sum to it exactly.
 * Every unit gets the floor of the even share in the amount's smallest
 * step; the remaining steps go one each to the first units.
 */
export function splitAmount(amount: string, count: number): string[] {
  const [whole, fraction = ""] = amount.split(".");
  const decimals = Math.max(2, fraction.length);
  const total = BigInt(whole + fraction.padEnd(decimals, "0"));
  const share = total / BigInt(count);
  const extra = Number(total % BigInt(count));
  const scale = 10n ** BigInt(decimals);
  return Array.from({ length: count }, (_, index) => {
    const value = share + (index < extra ? 1n : 0n);
    return `${value / scale}.${String(value % scale).padStart(decimals, "0")}`;
  });
}

/** The structured quantity of a purchase line as a unit count; anything else is one unit. */
export function unitCount(quantity: unknown): number {
  return Number.isSafeInteger(quantity) && Number(quantity) >= 2 && Number(quantity) <= MAX_INVENTORY_UNITS
    ? Number(quantity)
    : 1;
}

/**
 * One entry per physical unit: `count` copies of the line with the unit
 * price, numbered 1..count. A single unit comes back unchanged.
 */
export function splitIntoUnits<T extends { amount?: string; amountEur?: string }>(
  line: T,
  count: number,
): (T & { unit?: number; units?: number })[] {
  if (count < 2) return [line];
  const amounts = line.amount !== undefined ? splitAmount(line.amount, count) : [];
  const amountsEur = line.amountEur !== undefined ? splitAmount(line.amountEur, count) : [];
  return Array.from({ length: count }, (_, index) => ({
    ...line,
    ...(amounts.length ? { amount: amounts[index] } : {}),
    ...(amountsEur.length ? { amountEur: amountsEur[index] } : {}),
    unit: index + 1,
    units: count,
  }));
}

/**
 * A count written in front of a name ("2 x Desk lamp"). Text after the
 * count that starts with a digit is a measure of one thing ("2 x 16 GB RAM
 * kit") and is never read as a count.
 */
export function leadingCount(name: string): { count: number; rest: string } | null {
  const match = /^\s*(\d{1,3})\s*[x×]\s+(\D.*)$/i.exec(name);
  if (!match) return null;
  const count = Number(match[1]);
  const rest = match[2].trim();
  return count >= 2 && count <= MAX_INVENTORY_UNITS && rest ? { count, rest } : null;
}

/** Id of the tombstone that keeps a dismissed (transaction, allocation) seed out of future derivations. */
export function dismissedInventorySeedId(seed: string) {
  return createHash("sha256").update(`inventory-dismissed:${seed}`).digest("hex");
}

type TransactionLike = {
  id?: unknown;
  voidStatus?: unknown;
  entryType?: unknown;
  transactionDate?: unknown;
  paidDate?: unknown;
  counterparty?: unknown;
  description?: unknown;
  comment?: unknown;
  amount?: unknown;
  currency?: unknown;
  amountEur?: unknown;
  quantity?: unknown;
  allocations?: unknown;
};

const text = (value: unknown) => (typeof value === "string" ? value.trim() : "");

/** Non-negative decimal amount as stored on ledger items, e.g. "13.99". */
export function isValidMoney(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9]\d{0,11})(\.\d{1,4})?$/.test(value);
}
const money = (value: unknown) => (isValidMoney(value) ? value : undefined);

/**
 * Physical purchases among expense transactions from `fromYear` on. A payment
 * with invoice allocations yields one candidate per physical allocation row
 * and no transaction-level candidate; without allocations the payment itself
 * is the purchase line when its description (or comment) names a physical
 * thing, and its recorded quantity is the number of units: quantity N yields
 * N candidates at the unit price. A count that appears only in the text is
 * never split.
 */
export function deriveInventoryItems(
  transactions: readonly TransactionLike[],
  options: { fromYear?: number } = {},
): PhysicalItemCandidate[] {
  const fromYear = options.fromYear ?? DEFAULT_INVENTORY_FROM_YEAR;
  const candidates: PhysicalItemCandidate[] = [];
  for (const transaction of transactions) {
    if (transaction.voidStatus === "voided") continue;
    if (transaction.entryType !== "expense") continue;
    const date = text(transaction.paidDate) || text(transaction.transactionDate);
    const year = Number(String(date).slice(0, 4));
    if (!Number.isFinite(year) || year < fromYear) continue;
    const vendor = text(transaction.counterparty);
    const currency = text(transaction.currency);
    const amount = money(transaction.amount);
    const amountEur =
      currency === "EUR" ? amount : money(transaction.amountEur);

    const allocationRows = Array.isArray(transaction.allocations) ? transaction.allocations : [];
    const matchedAllocations: PhysicalItemCandidate[] = [];
    for (const allocation of allocationRows) {
      const row = (allocation && typeof allocation === "object" ? allocation : {}) as Record<string, unknown>;
      const name = text(row.description);
      const type = classifyPhysicalItem(name);
      if (!type) continue;
      matchedAllocations.push({
        transactionId: String(transaction.id || ""),
        allocationId: text(row.id) || undefined,
        name,
        type,
        vendor: text(row.counterparty) || vendor,
        acquisitionDate: text(row.paidDate) || text(row.transactionDate) || date,
        amount: money(row.amount) ?? money(row.grossAmountEur),
        currency: text(row.currency) || currency,
        amountEur: money(row.amountEur) ?? money(row.grossAmountEur) ?? (currency === "EUR" ? money(row.amount) : undefined) ?? amountEur,
      });
    }
    if (matchedAllocations.length) {
      candidates.push(...matchedAllocations);
      continue;
    }
    const name = text(transaction.description);
    const type = classifyPhysicalItem(`${name} ${text(transaction.comment)}`);
    if (!type) continue;
    candidates.push(...splitIntoUnits({
      transactionId: String(transaction.id || ""),
      name,
      type,
      vendor,
      acquisitionDate: date,
      amount,
      currency,
      amountEur,
    }, unitCount(transaction.quantity)));
  }
  return candidates.filter((candidate) => candidate.transactionId && candidate.name && candidate.acquisitionDate);
}

export type InventorySourceRecord = {
  transactionId: string;
  allocationId?: string;
  /** The invoice PDF allocated to this item's row of the payment. */
  documentId?: string;
  invoiceNumber?: string;
  description: string;
  counterparty: string;
  date: string;
  amount?: string;
  currency?: string;
  amountEur?: string;
};

/**
 * The ledger record an inventory item came from, read back from the current
 * transaction so the tab shows when it was bought and for what price even
 * after the ledger row was corrected. Allocation-backed items describe
 * themselves from their allocation row and carry that row's own invoice
 * (documentId, invoiceNumber), so items sharing one payment each open their
 * own PDF. Returns null when the transaction
 * (or the referenced allocation row) no longer exists.
 */
export function inventorySourceRecord(
  item: { transactionId?: unknown; allocationId?: unknown },
  transaction: Record<string, unknown> | null | undefined,
): InventorySourceRecord | null {
  if (!transaction) return null;
  const transactionId = text(transaction.id);
  if (!transactionId || transactionId !== text(item.transactionId)) return null;
  const date = text(transaction.paidDate) || text(transaction.transactionDate);
  const base = {
    transactionId,
    date,
    counterparty: text(transaction.counterparty),
    amount: money(transaction.amount),
    currency: text(transaction.currency),
    amountEur: text(transaction.currency) === "EUR" ? money(transaction.amount) : money(transaction.amountEur),
  };
  const allocationId = text(item.allocationId);
  if (!allocationId) return { ...base, description: text(transaction.description) };
  const rows = Array.isArray(transaction.allocations) ? transaction.allocations : [];
  const row = rows.find(
    (candidate) => candidate && typeof candidate === "object" && text((candidate as Record<string, unknown>).id) === allocationId,
  ) as Record<string, unknown> | undefined;
  if (!row) return null;
  const documentId = text(row.documentId);
  const invoiceNumber = text(row.invoiceNumber);
  return {
    transactionId,
    allocationId,
    ...(documentId ? { documentId } : {}),
    ...(invoiceNumber ? { invoiceNumber } : {}),
    description: text(row.description) || text(transaction.description),
    counterparty: text(row.counterparty) || base.counterparty,
    date: text(row.paidDate) || text(row.transactionDate) || base.date,
    amount: money(row.amount) ?? money(row.grossAmountEur) ?? base.amount,
    currency: text(row.currency) || base.currency,
    amountEur: money(row.amountEur) ?? money(row.grossAmountEur)
      ?? (text(row.currency) === "EUR" ? money(row.amount) : undefined) ?? base.amountEur,
  };
}

/**
 * Exit records drive the item status: the latest record by date wins, so a
 * returned item that is later sold flips to disposed. Without exit records an
 * item still awaiting delivery stays "awaiting-delivery", otherwise it is in
 * use. Returns the writable fields for updateBookkeepingItem; the date fields
 * are always present (with undefined clearing the stale stamp when the
 * records no longer imply them).
 */
export function deriveInventoryDisposalState(
  disposals: readonly InventoryDisposal[],
  awaitingDelivery = false,
): {
  disposals: InventoryDisposal[];
  status: InventoryStatus;
  disposedDate?: string;
  returnedDate?: string;
  cancelledDate?: string;
} {
  const records = [...disposals];
  const dates = { disposedDate: undefined, returnedDate: undefined, cancelledDate: undefined };
  if (!records.length)
    return { disposals: records, status: awaitingDelivery ? "awaiting-delivery" : "in-use", ...dates };
  const latest = records.reduce((a, b) => (b.date > a.date ? b : a), records[0]);
  if (latest.kind === "returned")
    return { disposals: records, status: "returned", ...dates, returnedDate: latest.date };
  if (latest.kind === "cancelled")
    return { disposals: records, status: "cancelled", ...dates, cancelledDate: latest.date };
  return { disposals: records, status: "disposed", ...dates, disposedDate: latest.date };
}

/** The seller owes a credit note for an item that went back or never came. */
export const awaitsCreditNote = (item: { status?: unknown; creditNote?: unknown }) =>
  (item.status === "returned" || item.status === "cancelled") && !item.creditNote;

export type InventoryCreditRecord = {
  /** The credit note's ledger row, or its invoice draft while that is in review. */
  ref: string;
  /** "booked": the contra-expense row is in the ledger; "in-review": the draft is not published yet. */
  state: "booked" | "in-review";
  transactionId?: string;
  invoiceId?: string;
  invoiceNumber?: string;
  date?: string;
  amountEur?: string;
};

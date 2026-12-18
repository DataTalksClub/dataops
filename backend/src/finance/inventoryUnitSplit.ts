import { createHash } from "crypto";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { listBookkeepingItems, putBookkeepingItem, updateBookkeepingItem } from "../db/bookkeeping";
import { isValidMoney, leadingCount, splitAmount } from "./inventory";

// One-off migration: an item recorded as several units under one name
// ("2 x Desk lamp", one amount for both) becomes one item per unit at the
// unit price. The first unit keeps the original id, so links to the item
// keep working; every unit keeps the state, notes, exit records and source
// of the original. Delete this module once it has run in production.
type Row = Record<string, unknown>;

const unitId = (originalId: string, unit: number) =>
  createHash("sha256").update(`inventory-unit-split:${originalId}:${unit}`).digest("hex");

export function planUnitSplit(items: readonly Row[]) {
  return items.flatMap((item) => {
    if (item.units !== undefined) return [];
    const counted = leadingCount(String(item.name || ""));
    return counted ? [{ item, count: counted.count, name: counted.rest }] : [];
  });
}

export async function splitMultiUnitItems(client: DynamoDBDocumentClient, apply: boolean) {
  const plan = planUnitSplit(await listBookkeepingItems(client, "inventory"));
  const result = { items: plan.length, units: plan.reduce((total, entry) => total + entry.count, 0), applied: apply };
  if (!apply) return result;
  for (const { item, count, name } of plan) {
    const amounts = isValidMoney(item.amount) ? splitAmount(item.amount, count) : null;
    const amountsEur = isValidMoney(item.amountEur) ? splitAmount(item.amountEur, count) : null;
    const unitFields = (index: number) => ({
      name,
      ...(amounts ? { amount: amounts[index] } : {}),
      ...(amountsEur ? { amountEur: amountsEur[index] } : {}),
      unit: index + 1,
      units: count,
    });
    const { PK: _pk, SK: _sk, updatedAt: _updatedAt, ...original } = item;
    // The later units first: until the original is rewritten it stays in the
    // plan, so an interrupted run repeats these writes as no-ops and finishes.
    for (let index = 1; index < count; index += 1) {
      const id = unitId(String(item.id), index + 1);
      await putBookkeepingItem(client, "inventory", { ...original, ...unitFields(index), id }, `inventory-unit-split:${id}`);
    }
    await updateBookkeepingItem(client, "inventory", String(item.id), String(item.updatedAt || "") || undefined, unitFields(0));
  }
  return result;
}

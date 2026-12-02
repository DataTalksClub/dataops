import {
  GetCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { TABLE_MARKETING } from "../db/tableNames";
import { compact, putNew, putAtVersion } from "../db/plannedWrite";
import { transactWrite } from "../db/transactWrite";
import type { Dict, Plan } from "./model";

/**
 * Plan storage in the shared marketing table: one `PLAN#<id>` row per plan
 * and a `PLANS` registry partition listing their ids.
 */

const table = TABLE_MARKETING;
export const planKey = (id: string) => ({ PK: `PLAN#${id}`, SK: "PLAN" });
const row = (value: Dict, key: Dict) => compact({ ...value, ...key }) as Dict;

export async function getPlan(c: DynamoDBDocumentClient, id: string) {
  const item = (
    await c.send(new GetCommand({ TableName: table, Key: planKey(id), ConsistentRead: true }))
  ).Item;
  if (!item) return null;
  const { PK, SK, ...plan } = item;
  return plan as Plan;
}

export async function listPlans(c: DynamoDBDocumentClient) {
  const ids: string[] = [];
  let cursor: Dict | undefined;
  do {
    const result = await c.send(
      new QueryCommand({
        TableName: table,
        ConsistentRead: true,
        KeyConditionExpression: "PK=:pk",
        ExpressionAttributeValues: { ":pk": "PLANS" },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    ids.push(...(result.Items || []).map((r) => String(r.id)));
    cursor = result.LastEvaluatedKey;
  } while (cursor);
  return (await Promise.all(ids.map((id) => getPlan(c, id)))).filter(
    (p): p is Plan => !!p,
  );
}

export function newRecord() {
  const now = new Date().toISOString();
  return { version: 1, createdAt: now, updatedAt: now };
}

export async function createPlan(c: DynamoDBDocumentClient, p: Plan) {
  await transactWrite(c, [
    putNew(table, planKey(p.id), row(p, planKey(p.id))).item,
    putNew(table, { PK: "PLANS", SK: p.id }, { id: p.id }).item,
  ]);
  return p;
}

export async function savePlan(c: DynamoDBDocumentClient, old: Plan, changes: Dict) {
  const next: Plan = {
    ...old,
    ...changes,
    id: old.id,
    version: old.version + 1,
    createdAt: old.createdAt,
    updatedAt: new Date().toISOString(),
  };
  await transactWrite(c, [
    putAtVersion(table, planKey(old.id), row(next, planKey(old.id)), old.version).item,
  ]);
  return next;
}

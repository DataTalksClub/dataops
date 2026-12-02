import { createHash } from "crypto";
import {
  GetCommand,
  QueryCommand,
  type DynamoDBDocumentClient,
} from "@aws-sdk/lib-dynamodb";
import { TABLE_MARKETING } from "../db/tableNames";
import { compact, putNew, putAtVersion, type TransactionItem } from "../db/plannedWrite";
import { transactWrite } from "../db/transactWrite";
import {
  RequestError,
  requireThat,
  validateSnapshot,
  metric,
  periodRange,
  type Dict,
  type Snapshot,
} from "./model";

/**
 * Snapshot storage in the shared marketing table: one `SERIES.<hash>`
 * partition per series keyed by period end, plus a `METRICS` registry row
 * per series holding its latest value. Series are discovered through the
 * registry, never a table scan.
 */

const table = TABLE_MARKETING;
export const seriesKey = (
  s: Pick<Snapshot, "metricKey" | "scope" | "source" | "metricVersion">,
) =>
  `SERIES.${createHash("sha256")
    .update(
      JSON.stringify(
        s.metricVersion
          ? [s.metricKey, s.scope, s.source, s.metricVersion]
          : [s.metricKey, s.scope, s.source],
      ),
    )
    .digest("base64url")}`;
export const snapshotKey = (s: Snapshot) => ({
  PK: seriesKey(s),
  SK: periodRange(s.period).to,
});
const latestKey = (s: Snapshot) => ({ PK: "METRICS", SK: seriesKey(s) });
function clean<T>(row?: Dict): T | null {
  if (!row) return null;
  const { PK, SK, ...rest } = row;
  return rest as T;
}
const row = (value: Dict, key: Dict) => compact({ ...value, ...key }) as Dict;
export async function getMetricsRow(c: DynamoDBDocumentClient, key: Dict) {
  return (
    await c.send(new GetCommand({ TableName: table, Key: key, ConsistentRead: true }))
  ).Item as Dict | undefined;
}
async function queryPartition<T>(c: DynamoDBDocumentClient, pk: string) {
  const rows: T[] = [];
  let cursor: Dict | undefined;
  do {
    const result = await c.send(
      new QueryCommand({
        TableName: table,
        ConsistentRead: true,
        KeyConditionExpression: "PK=:pk",
        ExpressionAttributeValues: { ":pk": pk },
        ...(cursor ? { ExclusiveStartKey: cursor } : {}),
      }),
    );
    rows.push(...(result.Items || []).map((r) => clean<T>(r)!));
    cursor = result.LastEvaluatedKey;
  } while (cursor);
  return rows;
}
export async function listSnapshots(
  c: DynamoDBDocumentClient,
  series?: Pick<Snapshot, "metricKey" | "scope" | "source">,
) {
  return queryPartition<Snapshot>(c, series ? seriesKey(series) : "METRICS");
}
export async function pushSnapshots(
  c: DynamoDBDocumentClient,
  inputs: Snapshot[],
  options: { replace?: boolean; dryRun?: boolean },
  actorId: string,
  attempt = 0,
): Promise<{
  items: Snapshot[];
  inserted: number;
  unchanged: number;
  dryRun: boolean;
}> {
  requireThat(
    Array.isArray(inputs) && inputs.length > 0 && inputs.length <= 40,
    "Batch must contain 1 to 40 snapshots (one atomic transaction)",
  );
  inputs = inputs.map(
    (input) =>
      input &&
      ({
        ...input,
        unit: input.unit ?? metric(input.metricKey)?.unit,
      } as Snapshot),
  );
  inputs.forEach(validateSnapshot);
  const keys = inputs.map((s) => JSON.stringify(snapshotKey(s)));
  requireThat(
    new Set(keys).size === keys.length,
    "Duplicate snapshot keys in batch",
  );
  const writes: TransactionItem[] = [];
  const items: Snapshot[] = [];
  let unchanged = 0;
  const latest = new Map<
    string,
    { old?: Dict; next: Snapshot; changed: boolean }
  >();
  for (const input of inputs) {
    const old = await getMetricsRow(c, snapshotKey(input));
    const same =
      old &&
      old.value === input.value &&
      !!old.provisional === !!input.provisional &&
      (old.observedAt || undefined) === (input.observedAt || undefined) &&
      (old.evidenceUrl || undefined) === (input.evidenceUrl || undefined) &&
      (old.provider || undefined) === (input.provider || undefined) &&
      (old.metricVersion || undefined) === (input.metricVersion || undefined) &&
      JSON.stringify(old.details || null) === JSON.stringify(input.details || null);
    if (old && !same && !options.replace && !old.provisional)
      throw new RequestError(
        `Snapshot exists with a different value: ${input.metricKey} ${input.period}`,
        409,
      );
    const next = same
      ? clean<Snapshot>(old)!
      : ({
          ...input,
          periodStart: periodRange(input.period).from,
          periodEnd: periodRange(input.period).to,
          version: (old?.version || 0) + 1,
          pushedBy: actorId,
          pushedAt: new Date().toISOString(),
          ...(old
            ? {
                history: [
                  ...(old.history || []),
                  {
                    value: old.value,
                    pushedAt: old.pushedAt,
                    pushedBy: old.pushedBy,
                    note: old.note,
                    provisional: !!old.provisional,
                    ...(old.observedAt ? { observedAt: old.observedAt } : {}),
                    ...(old.evidenceUrl ? { evidenceUrl: old.evidenceUrl } : {}),
                    ...(old.provider ? { provider: old.provider } : {}),
                    ...(old.metricVersion ? { metricVersion: old.metricVersion } : {}),
                  },
                ],
              }
            : {}),
        } as Snapshot);
    const item = row(next, snapshotKey(input));
    // Guard unchanged rows too: a concurrent replacement must not be reported as unchanged.
    writes.push(
      (old
        ? putAtVersion(table, snapshotKey(input), item, old.version)
        : putNew(table, snapshotKey(input), item)
      ).item,
    );
    if (same) unchanged++;
    items.push(next);
    const k = seriesKey(input);
    if (!latest.has(k)) {
      const previous = await getMetricsRow(c, latestKey(input));
      latest.set(k, {
        old: previous,
        next: clean<Snapshot>(previous) || next,
        changed: !previous,
      });
    }
    const entry = latest.get(k)!;
    if (
      periodRange(next.period).to >= periodRange(entry.next.period).to &&
      (!same || !entry.old)
    ) {
      entry.next = next;
      entry.changed = true;
    }
  }
  for (const entry of latest.values()) {
    const k = latestKey(entry.next);
    // Index versions are independent of per-period snapshot versions.
    const value = row(
      {
        ...entry.next,
        version: (entry.old?.version || 0) + (entry.changed ? 1 : 0),
      },
      k,
    );
    writes.push(
      (entry.old
        ? putAtVersion(table, k, value, entry.old.version)
        : putNew(table, k, value)
      ).item,
    );
  }
  if (!options.dryRun) {
    try {
      await transactWrite(c, writes);
    } catch (error) {
      // Re-read conditional losers: identical concurrent pushes converge to unchanged.
      if (
        (error as Error).name === "TransactionCanceledException" &&
        attempt < 2
      )
        return pushSnapshots(c, inputs, options, actorId, attempt + 1);
      throw error;
    }
  }
  return {
    items,
    inserted: inputs.length - unchanged,
    unchanged,
    dryRun: !!options.dryRun,
  };
}

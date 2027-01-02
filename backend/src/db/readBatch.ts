import { BatchGetCommand, type BatchGetCommandInput, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';

type Key = Record<string, unknown>;
type ReadOptions = Omit<NonNullable<BatchGetCommandInput['RequestItems']>[string], 'Keys'>;

const MAX_KEYS = 100;
const MAX_ATTEMPTS = 8;

/** Fetch exact keys while retaining the read options when storage asks us to retry. */
export async function readBatch(
  client: DynamoDBDocumentClient,
  tableName: string,
  keys: Key[],
  options: ReadOptions = {},
): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let start = 0; start < keys.length; start += MAX_KEYS) {
    let pending = keys.slice(start, start + MAX_KEYS);
    for (let attempt = 0; pending.length > 0; attempt += 1) {
      if (attempt >= MAX_ATTEMPTS) throw new Error(`BatchGet on ${tableName} left keys unprocessed`);
      const result = await client.send(new BatchGetCommand({
        RequestItems: { [tableName]: { ...options, Keys: pending } },
      }));
      rows.push(...(result.Responses?.[tableName] || []));
      pending = result.UnprocessedKeys?.[tableName]?.Keys || [];
      if (pending.length > 0) await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt));
    }
  }
  return rows;
}

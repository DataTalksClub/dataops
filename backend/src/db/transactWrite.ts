import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  TransactWriteCommand,
  UpdateCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { isDeepStrictEqual } from 'node:util';

import { usesLocalTransactionEmulation } from './client';
import type { TransactionItem } from './plannedWrite';

type Dict = Record<string, unknown>;

/**
 * Write `items` atomically with DynamoDB TransactWriteItems.
 *
 * Dynalite has no TransactWriteItems, so when local test tooling has enabled
 * emulation the items run one at a time instead, each as its own Put, Update
 * or Delete with its own condition. Emulated transactions are serialized, and
 * a failed item restores every row the earlier items changed. A failed
 * condition surfaces the way DynamoDB reports it, as a
 * TransactionCanceledException whose CancellationReasons name the item, so
 * callers handle one error shape on both paths.
 */
export async function transactWrite(
  client: DynamoDBDocumentClient,
  items: TransactionItem[],
  token?: string,
): Promise<void> {
  if (usesLocalTransactionEmulation()) {
    await emulateSerialized(client, items);
    return;
  }
  await client.send(new TransactWriteCommand({
    ...(token ? { ClientRequestToken: token } : {}),
    TransactItems: items,
  }));
}

let emulationTail: Promise<void> = Promise.resolve();

async function emulateSerialized(client: DynamoDBDocumentClient, items: TransactionItem[]): Promise<void> {
  const previous = emulationTail;
  let release!: () => void;
  emulationTail = new Promise<void>((resolve) => { release = resolve; });
  await previous;
  try {
    await emulate(client, items);
  } finally {
    release();
  }
}

function itemTarget(item: TransactionItem): { tableName: string; key: Dict } {
  if (item.Put) {
    const row = item.Put.Item as Dict;
    return { tableName: item.Put.TableName!, key: { PK: row.PK, SK: row.SK } };
  }
  if (item.Update) return { tableName: item.Update.TableName!, key: item.Update.Key as Dict };
  if (item.Delete) return { tableName: item.Delete.TableName!, key: item.Delete.Key as Dict };
  if (item.ConditionCheck) return { tableName: item.ConditionCheck.TableName!, key: item.ConditionCheck.Key as Dict };
  throw new Error('Local transaction emulation received an invalid item');
}

function cancellation(failedIndex: number, count: number): Error {
  const reasons = Array.from({ length: count }, (_, index) => (
    { Code: index === failedIndex ? 'ConditionalCheckFailed' : 'None' }
  ));
  const error = new Error(
    `Transaction cancelled, please refer cancellation reasons for specific reasons [${reasons.map(({ Code }) => Code).join(', ')}]`,
  ) as Error & { CancellationReasons: typeof reasons };
  error.name = 'TransactionCanceledException';
  error.CancellationReasons = reasons;
  return error;
}

async function emulate(client: DynamoDBDocumentClient, items: TransactionItem[]): Promise<void> {
  const snapshots: Array<{ tableName: string; key: Dict; before: Dict | undefined }> = [];
  for (const item of items) {
    const { tableName, key } = itemTarget(item);
    const current = await client.send(new GetCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
    snapshots.push({ tableName, key, before: current.Item as Dict | undefined });
  }

  for (const [index, item] of items.entries()) {
    const check = item.ConditionCheck;
    if (!check) continue;
    const current = snapshots[index].before;
    const name = (token: string) => check.ExpressionAttributeNames?.[token] || token;
    const holds = check.ConditionExpression!.split(/\s+AND\s+/).every((clause) => {
      const existence = clause.match(/^attribute_(exists|not_exists)\(([#\w]+)\)$/);
      if (existence) return (current?.[name(existence[2])] !== undefined) === (existence[1] === 'exists');
      const comparison = clause.match(/^([#\w]+)\s*=\s*(:\w+)$/);
      if (comparison) return current !== undefined && isDeepStrictEqual(
        current[name(comparison[1])], check.ExpressionAttributeValues?.[comparison[2]],
      );
      throw new Error(`Unsupported local transaction ConditionCheck: ${clause}`);
    });
    if (!holds) throw cancellation(index, items.length);
  }

  // Test-only fault injection: fail after this many items have been applied.
  const failAfter = Number(process.env.LOCAL_TRANSACTION_TEST_FAIL_AFTER || 0);
  const applied: typeof snapshots = [];
  let index = 0;
  try {
    for (const [position, item] of items.entries()) {
      index = position;
      if (item.ConditionCheck) continue;
      if (item.Put) await client.send(new PutCommand(item.Put));
      else if (item.Update) await client.send(new UpdateCommand(item.Update));
      else await client.send(new DeleteCommand(item.Delete!));
      applied.push(snapshots[position]);
      if (failAfter === applied.length) throw new Error('Injected local transaction failure');
    }
  } catch (error) {
    for (const { tableName, key, before } of applied.reverse()) {
      if (before) await client.send(new PutCommand({ TableName: tableName, Item: before }));
      else await client.send(new DeleteCommand({ TableName: tableName, Key: key }));
    }
    if ((error as Error).name === 'ConditionalCheckFailedException') throw cancellation(index, items.length);
    throw error;
  }
}

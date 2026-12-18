import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { invalidateCrmReadSnapshot, stampSponsorCrmWrite } from './sponsorCrmTypeIndex';
import { stampTaskWrite } from './taskOpenQueueIndex';
import { recordTiming } from '../requestTiming';
import { invalidateBookkeepingReadSnapshot, writesBookkeepingTable } from './bookkeepingTableRead';

const PRODUCTION_MAX_ATTEMPTS = 6;

let localTransactionEmulationEnabled = false;

/**
 * Dynalite does not implement TransactWriteItems. Explicit local/test tooling
 * may enable the faithful transaction emulator used by repository tests.
 * Shipped runtime code never calls this and no environment variable selects it.
 */
function enableLocalTransactionEmulation(): void {
  localTransactionEmulationEnabled = true;
}

function disableLocalTransactionEmulation(): void {
  localTransactionEmulationEnabled = false;
}

function usesLocalTransactionEmulation(): boolean {
  return localTransactionEmulationEnabled;
}

/**
 * Get a DynamoDB Document Client.
 *
 * Priority:
 * 1. If DYNAMODB_ENDPOINT is set, connect to that explicit local endpoint.
 * 2. If a local port is supplied by script/test tooling, connect to it.
 * 3. Otherwise, use default AWS SDK config (production).
 *
 * Starting a database and creating its tables are deliberately absent here.
 * Local callers must opt into the setup entry point under scripts/.
 */
async function getClient(localPort?: number): Promise<DynamoDBDocumentClient> {
  const endpoint = process.env.DYNAMODB_ENDPOINT
    || (localPort === undefined ? '' : `http://127.0.0.1:${localPort}`);
  if (endpoint) {
    const raw = new DynamoDBClient({
      region: process.env.AWS_REGION || 'us-east-1',
      endpoint,
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || 'local',
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || 'local',
      },
    });
    return stampSponsorCrmTypeIndex(dropBookkeepingReadsOnWrite(failLoudlyOnMissingTable(timeDynamoCalls(DynamoDBDocumentClient.from(raw)))));
  }

  // Otherwise, use default AWS SDK config, with more attempts than the SDK's
  // default 3: a burst of parallel reads can briefly exceed a partition's
  // throughput, and the SDK's backoff between attempts lets it recover
  // instead of surfacing the throttle as a 500.
  const raw = new DynamoDBClient({ maxAttempts: PRODUCTION_MAX_ATTEMPTS });
  return stampSponsorCrmTypeIndex(dropBookkeepingReadsOnWrite(failLoudlyOnMissingTable(timeDynamoCalls(DynamoDBDocumentClient.from(raw)))));
}

/**
 * A write to the bookkeeping table drops the invocation's preloaded read of it
 * (see bookkeepingTableRead.ts), before and after the write, so no read in
 * this invocation is served rows from before it.
 */
function dropBookkeepingReadsOnWrite(client: DynamoDBDocumentClient): DynamoDBDocumentClient {
  const send = client.send.bind(client) as (...args: unknown[]) => Promise<unknown>;
  (client as unknown as { send: unknown }).send = async (...args: unknown[]) => {
    if (!writesBookkeepingTable(args[0] as Parameters<typeof writesBookkeepingTable>[0])) return send(...args);
    invalidateBookkeepingReadSnapshot();
    try {
      return await send(...args);
    } finally {
      invalidateBookkeepingReadSnapshot();
    }
  };
  return client;
}

/**
 * Every DynamoDB call's wall time goes to the request's `db` Server-Timing
 * phase, and to `db-<table>` for a call that names one table.
 */
function timeDynamoCalls(client: DynamoDBDocumentClient): DynamoDBDocumentClient {
  const send = client.send.bind(client) as (...args: unknown[]) => Promise<unknown>;
  const prefix = `${process.env.DATAOPS_TABLE_PREFIX || 'dataops-v1'}-`;
  (client as unknown as { send: unknown }).send = async (...args: unknown[]) => {
    const startedAt = performance.now();
    try {
      return await send(...args);
    } finally {
      const elapsed = performance.now() - startedAt;
      recordTiming('db', elapsed);
      const table = String((args[0] as { input?: { TableName?: unknown } })?.input?.TableName || '');
      if (table.startsWith(prefix)) recordTiming(`db-${table.slice(prefix.length)}`, elapsed);
    }
  };
  return client;
}

/**
 * Tables are created by infrastructure, never by this application. If one is
 * missing the deployment is wrong, so say so plainly instead of surfacing a
 * bare ResourceNotFoundException from whichever request happened to touch it
 * first. The function has no dynamodb:DescribeTable permission by design, so
 * this is detected on use rather than probed at startup.
 */
function failLoudlyOnMissingTable(client: DynamoDBDocumentClient): DynamoDBDocumentClient {
  const send = client.send.bind(client) as (...args: unknown[]) => Promise<unknown>;
  (client as unknown as { send: unknown }).send = async (...args: unknown[]) => {
    try {
      return await send(...args);
    } catch (error) {
      const err = error as { name?: string; message?: string };
      if (err?.name !== 'ResourceNotFoundException') throw error;
      const command = args[0] as { input?: { TableName?: string } } | undefined;
      const table = command?.input?.TableName;
      // Augment in place rather than replacing the error: callers may branch
      // on error.name === 'ResourceNotFoundException', and a new Error would
      // silently break them.
      err.message = `DynamoDB table ${table ? `'${table}' ` : ''}does not exist. `
        + 'Tables are defined in infrastructure and are never created by the application. '
        + 'Deploy the stack, or for local development run the local setup script. '
        + `(${err.message})`;
      throw error;
    }
  };
  return client;
}

/**
 * Derive the sponsor CRM type-index attribute on every write and invalidate
 * the invocation's memoized lists of the written types (see
 * sponsorCrmTypeIndex.ts). It lives here, at the one place clients are made,
 * so a new writer cannot leave its rows out of GSI-EntityType or leave a stale
 * list behind.
 */
function stampSponsorCrmTypeIndex(client: DynamoDBDocumentClient): DynamoDBDocumentClient {
  const send = client.send.bind(client) as (...args: unknown[]) => Promise<unknown>;
  (client as unknown as { send: unknown }).send = async (...args: unknown[]) => {
    stampTaskWrite(args[0] as Parameters<typeof stampTaskWrite>[0]);
    const written = stampSponsorCrmWrite(args[0] as Parameters<typeof stampSponsorCrmWrite>[0]);
    if (!written.length) return send(...args);
    // Drop memoized lists of the written types before and after the write, so
    // no read in this invocation serves a list from before it.
    invalidateCrmReadSnapshot(written);
    try {
      return await send(...args);
    } finally {
      invalidateCrmReadSnapshot(written);
    }
  };
  return client;
}

export {
  getClient,
  stampSponsorCrmTypeIndex,
  failLoudlyOnMissingTable,
  enableLocalTransactionEmulation,
  disableLocalTransactionEmulation,
  usesLocalTransactionEmulation,
};

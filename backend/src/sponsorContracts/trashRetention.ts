import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { deleteClaimedContract, listTrashedContracts, updateContract } from '../db/sponsorContracts';
import { purgeContractFiles } from '../storage';

// Oldest first so every run makes progress even if a large batch becomes due.
const MAX_PURGES_PER_RUN = 50;

export async function purgeExpiredSigningDocuments(client: DynamoDBDocumentClient, now = new Date()) {
  const nowIso = now.toISOString();
  const due = (await listTrashedContracts(client)).reverse()
    .filter((document) => typeof document.purgeAfter === 'string' && document.purgeAfter <= nowIso)
    .slice(0, MAX_PURGES_PER_RUN);
  const failed: Error[] = [];
  let purged = 0;
  for (const document of due) {
    try {
      // The version guard makes a restore and the initial purge claim mutually exclusive.
      const claimed = document.purgeClaimedAt ? document : await updateContract(client, document, { purgeClaimedAt: nowIso });
      // Keep the claim on partial failure so later jobs can retry without reopening an incomplete document.
      await purgeContractFiles(claimed.id);
      await deleteClaimedContract(client, claimed);
      purged++;
    } catch (error) {
      if (!['ConditionalCheckFailedException', 'TransactionCanceledException'].includes((error as Error).name)) {
        failed.push(new Error(`Unable to purge signing document ${document.id}`, { cause: error }));
      }
    }
  }
  if (failed.length) throw new AggregateError(failed, `Signing document retention failed for ${failed.length} document(s), purged ${purged}`);
  return { purged };
}

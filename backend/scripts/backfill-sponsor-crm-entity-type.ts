/**
 * One-off backfill: stamp the GSI-EntityType key (`GSI5PK`) on sponsor CRM rows
 * that lost it.
 *
 * New writes get GSI5PK from the storage client (src/db/sponsorCrmTypeIndex.ts).
 * The deployed bundle matched no command for a while, so rows written then are
 * invisible to list reads until this has run. The same pass is reachable
 * without table credentials through POST /api/sponsor-crm/admin/type-index/restamp
 * (src/db/sponsorCrmTypeIndexRestamp.ts, which this loops to the end of the table).
 * Delete both once the pass has run in production.
 *
 * Idempotent: a row whose GSI5PK already matches its PK prefix is skipped, so a
 * second run plans nothing. Each write is `SET GSI5PK` guarded by
 * `attribute_exists(PK)`, so it never recreates a row deleted mid-run and never
 * touches any other attribute or the record version.
 *
 * Usage against local dynalite:
 *   tsx scripts/backfill-sponsor-crm-entity-type.ts [--dry-run] [--apply]
 *
 * Against production (AWS credentials, explicit table name):
 *   DATAOPS_SPONSOR_CRM_TABLE=dataops-v1-sponsor-crm \
 *     tsx scripts/backfill-sponsor-crm-entity-type.ts --apply
 *
 * Default is `--dry-run`: count planned changes without writing.
 */
import path from 'node:path';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { restampSponsorCrmEntityType } from '../src/db/sponsorCrmTypeIndexRestamp';
import { TABLE_SPONSOR_CRM } from '../src/db/tableNames';

export type BackfillSummary = {
  mode: 'dry-run' | 'applied';
  table: string;
  scanned: number;
  planned: number;
  applied: number;
  vanished: number;
  byType: Record<string, number>;
};

export async function backfillSponsorCrmEntityType(
  client: DynamoDBDocumentClient,
  options: { apply: boolean },
): Promise<BackfillSummary> {
  const summary: BackfillSummary = {
    mode: options.apply ? 'applied' : 'dry-run',
    table: TABLE_SPONSOR_CRM,
    scanned: 0,
    planned: 0,
    applied: 0,
    vanished: 0,
    byType: {},
  };
  let cursor: string | undefined;
  do {
    const page = await restampSponsorCrmEntityType(client, { apply: options.apply, ...(cursor ? { cursor } : {}) });
    summary.scanned += page.scanned;
    summary.planned += page.planned;
    summary.applied += page.applied;
    summary.vanished += page.gone;
    for (const [type, count] of Object.entries(page.byType)) summary.byType[type] = (summary.byType[type] || 0) + count;
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  return summary;
}

export async function main(argv = process.argv.slice(2)): Promise<BackfillSummary> {
  const unknown = argv.find((arg) => arg !== '--apply' && arg !== '--dry-run');
  if (unknown) throw new Error(`Unknown argument: ${unknown}`);
  if (argv.includes('--apply') && argv.includes('--dry-run')) throw new Error('Choose --apply or --dry-run, not both');
  const summary = await backfillSponsorCrmEntityType(await getClient(), { apply: argv.includes('--apply') });
  console.log(JSON.stringify(summary));
  return summary;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename)) {
  main().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCrmRecord, listDealDeliverables } from '../db/sponsorCrm';
import { dealChaseDates } from './chase';
import type { ProjectionContext } from './repository';

/** Latest published date across delivered deliverables; the invoice is owed from then on. */
export function deliveredOn(deliverables: Array<Record<string, unknown>>): string | undefined {
  const dates = deliverables
    .filter((item) => !item.archivedAt && item.publishedAt)
    .map((item) => String(item.publishedAt).slice(0, 10))
    .sort();
  return dates.at(-1);
}

export async function dealProjectionContext(client: DynamoDBDocumentClient, dealId: string): Promise<ProjectionContext> {
  const [deal, deliverables, chased] = await Promise.all([
    getCrmRecord(client, 'deal', dealId),
    listDealDeliverables(client, dealId),
    dealChaseDates(client, [dealId]),
  ]);
  const delivered = deliveredOn(deliverables);
  return {
    ...(deal ? { dealStatus: String(deal.status) } : {}),
    ...(delivered ? { deliveredOn: delivered } : {}),
    ...(chased.get(dealId) ? { chasedOn: chased.get(dealId) } : {}),
  };
}

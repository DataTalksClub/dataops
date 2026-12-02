import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getWorkspaceSettings } from '../db/workspaceSettings';

/** The admin-set timing the reminders follow (workspace settings). */
export interface SponsorReminderTiming {
  materialsReminderDays: readonly number[];
  followUpDays: number;
}

export async function sponsorReminderTiming(client: DynamoDBDocumentClient): Promise<SponsorReminderTiming> {
  const settings = await getWorkspaceSettings(client);
  return { materialsReminderDays: settings.sponsorMaterialsReminderDays, followUpDays: settings.sponsorFollowUpDays };
}

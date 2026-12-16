import { UpdateCommand, type DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { TABLE_SPONSOR_CRM } from '../db/tableNames';
import { contractTokenHash } from '../db/sponsorContracts';
import type { ContractSigner } from './types';

// A fixed 15-minute window for public requests, and an independent reservation
// for the expired credential so concurrent requests cannot each send an email.
export async function reserveRecovery(client: DynamoDBDocumentClient, scope: 'source' | 'link' | 'phone-qr' | 'phone-mail', value: string, now: Date) {
  const seconds = Math.floor(now.getTime() / 1000);
  const window = Math.floor(seconds / 900);
  const counted = scope !== 'link';
  const key = 'LINK_RECOVERY#' + scope + '#' + contractTokenHash(value) + (counted ? '#' + window : '');
  try {
    await client.send(new UpdateCommand({
      TableName: TABLE_SPONSOR_CRM, Key: { PK: key, SK: key },
      UpdateExpression: 'SET expiresAt = :expiry ADD attempts :one',
      ConditionExpression: counted
        ? 'attribute_not_exists(attempts) OR attempts < :limit'
        : 'attribute_not_exists(expiresAt) OR expiresAt <= :now',
      ExpressionAttributeValues: {
        ':one': 1, ':expiry': seconds + 900,
        ...(counted ? { ':limit': scope === 'phone-mail' ? 2 : 5 } : { ':now': seconds }),
      },
    }));
    return true;
  } catch (error) {
    if (error instanceof Error && error.name === 'ConditionalCheckFailedException') return false;
    throw error;
  }
}

export function expiredRecipient(signers: ContractSigner[], token: string, now: Date) {
  const hash = contractTokenHash(token);
  return signers.find(signer => signer.tokenHash === hash
    && !signer.signedAt && !signer.declinedAt && !signer.tokenUsedAt
    && signer.emailDeliveryState === 'sent' && signer.emailSentTo
    && signer.emailSentTo.trim().toLowerCase() === signer.email.trim().toLowerCase()
    && signer.tokenExpiresAt && Date.parse(signer.tokenExpiresAt) <= now.getTime());
}

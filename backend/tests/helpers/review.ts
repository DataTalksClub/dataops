import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { loadMonthReviews } from '../../src/reconcile/monthService';
import { handleBookkeepingReviewRoutes } from '../../src/routes/bookkeepingReview';

/** The review mark of a synthetic row a test stores directly. */
export const REVIEWED = { reviewedAt: '2026-01-01T00:00:00.000Z', reviewedBy: 'synthetic-reviewer' } as const;

/** Mark every pending transaction of a month reviewed, the way the review action does. */
export async function reviewMonth(client: DynamoDBDocumentClient, period: string, by = 'synthetic-reviewer') {
  const [state] = await loadMonthReviews(client, [period]);
  const ids = state.rows.filter((row) => row.kind === 'transaction' && row.review === 'pending').map((row) => row.id);
  if (!ids.length) return state;
  const response = await handleBookkeepingReviewRoutes('/api/bookkeeping/review/mark', 'POST', {
    httpMethod: 'POST', path: '/api/bookkeeping/review/mark', headers: { 'x-user-id': by },
    body: JSON.stringify({ period, ids }), queryStringParameters: null,
  }, client);
  if (response?.statusCode !== 200) throw new Error(`reviewMonth ${period}: ${response?.body}`);
  return JSON.parse(response.body).state;
}

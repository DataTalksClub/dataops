import {KnowledgeStore} from '../docs/knowledgeStore';
import { resolveInteractiveActor } from '../identity/actor';
import { loadOperatingModelSnapshot } from '../operatingModel/loader';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import type { LambdaEvent, LambdaResponse } from '../types';
import { describeError, recordRequestError } from '../requestErrorLog';

export const OPERATING_MODEL_STALE_EVENT = 'operating_model_stale_snapshot_served';

const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };
let cached: Awaited<ReturnType<typeof loadOperatingModelSnapshot>> | null = null;
let cachedPublication = '';
let storeFactory=()=>new KnowledgeStore();
export function configureOperatingModelStoreForTests(factory:(()=>KnowledgeStore)|null):void {storeFactory=factory||(()=>new KnowledgeStore());cached=null;cachedPublication='';}
async function snapshot(store:KnowledgeStore) {
  try {
    if(!store.offline) await store.pin();
    if(!store.offline && cached && cachedPublication===store.revision)return cached;
    const loaded=await loadOperatingModelSnapshot(store);
    cached=loaded;cachedPublication=store.revision;return loaded;
  } catch(error) {
    if(!cached) throw error;
    // The page keeps the last good definitions; the reason they could not be refreshed is logged, never sent.
    console.warn(JSON.stringify({event:OPERATING_MODEL_STALE_EVENT,level:'WARN',servedRevision:cached.revision,error:describeError(error)}));
    return {...cached,freshness:'stale' as const};
  }
}

export async function handleOperatingModelRoutes(
  event: LambdaEvent,
  _client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (event.path !== '/api/operating-model') return null;
  const method = (event.httpMethod || 'GET').toUpperCase();
  if (method !== 'GET') {
    return { statusCode: 405, headers, body: JSON.stringify({ error: 'Method not allowed' }) };
  }
  const actor = await resolveInteractiveActor(_client, event, 'work-read');
  if (!actor.ok) return actor.response;
  try {
    const store=storeFactory();
    const model = await snapshot(store);
    return { statusCode: 200, headers, body: JSON.stringify({ model }) };
  } catch (error) {
    recordRequestError(error);
    return { statusCode: 503, headers, body: JSON.stringify({ error: 'Operating model definitions are unavailable' }) };
  }
}

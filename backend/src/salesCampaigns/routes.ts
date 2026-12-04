/**
 * Sales campaign HTTP routes (sales domain, no external send).
 *
 *   GET    /api/sales-campaigns?kind&status&tag&organizationId&dealId&from&to&q&limit&cursor
 *   POST   /api/sales-campaigns
 *   GET    /api/sales-campaigns/:id            campaign + dated timeline/pipeline + related outbox link
 *   PATCH  /api/sales-campaigns/:id            {version, ...fields}
 *   POST   /api/sales-campaigns/:id/advance    evergreen only {version, idempotencyKey?}
 *   POST   /api/sales-campaigns/:id/reschedule {version, date}
 *
 * List filters: `kind` (dated|evergreen), `status`, `tag` (repeatable or
 * comma-separated), `organizationId` (alias `company`), `dealId`, `from`/`to`
 * (inclusive bounds on the relevant date: milestone for dated, next action
 * for evergreen), `q` (title/nextAction substring). Pagination is an opaque
 * numeric `cursor` with `nextCursor`.
 *
 * Related outbox: the email-queue worker owns `/api/email-queue`; this route
 * never sends mail. Detail returns `outbox: []` plus the canonical
 * `outboxUrl` (`/api/email-queue?campaignId=<id>`) so clients filter the
 * sibling queue by campaign without this module importing sibling storage
 * (which may not have landed yet).
 */
import { randomUUID } from 'node:crypto';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { json as jsonBody, parseJsonObjectEvent as parseBody } from '../http';
import { resolveInteractiveActor } from '../identity/actor';
import type { LambdaEvent, LambdaResponse } from '../types';
import {
  advanceEvergreen,
  applyPatch,
  buildTimeline,
  isCalendarDate,
  newSalesCampaign,
  pipelineActions,
  relevantDate,
  rescheduleCampaign,
  validateCreate,
  SalesCampaignError,
  SALES_CAMPAIGN_KINDS,
  SALES_CAMPAIGN_STATUSES,
  type SalesCampaign,
} from './model';
import { createSalesCampaignRow, getSalesCampaign, listSalesCampaigns, putSalesCampaignRow } from './store';

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

type Dict = Record<string, any>;

function err(status: number, code: string, message: string): LambdaResponse {
  return jsonBody(status, { error: message, code });
}

function versionOf(value: unknown): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new SalesCampaignError(400, 'version_required', 'version is required');
  return n;
}

function limitOf(value: string | undefined): number {
  if (value === undefined || value === '') return 50;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 100) throw new SalesCampaignError(400, 'invalid_query', 'limit must be a whole number from 1 to 100');
  return n;
}

function cursorOf(value: string | undefined): number {
  if (value === undefined || value === '') return 0;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new SalesCampaignError(400, 'invalid_query', 'cursor must be a non-negative integer');
  return n;
}

function tagFilter(value: string | undefined): string[] | undefined {
  if (value === undefined || value === '') return undefined;
  const tags = value.split(',').map((t) => t.trim()).filter(Boolean);
  return tags.length ? tags : undefined;
}

function outboxUrl(id: string): string {
  return `/api/email-queue?campaignId=${encodeURIComponent(id)}`;
}

function detailOf(campaign: SalesCampaign): Dict {
  const timeline = buildTimeline(campaign);
  return {
    campaign,
    timeline,
    pipeline: pipelineActions(campaign),
    relevantDate: relevantDate(campaign),
    outbox: [] as Dict[],
    outboxUrl: outboxUrl(campaign.id),
  };
}

function matches(campaign: SalesCampaign, q: Record<string, string | undefined>): boolean {
  if (q.kind && campaign.kind !== q.kind) return false;
  if (q.status && campaign.status !== q.status) return false;
  if (q.organizationId && campaign.organizationId !== q.organizationId) return false;
  if (q.dealId && campaign.dealId !== q.dealId) return false;
  const tags = tagFilter(q.tag);
  if (tags && !tags.every((t) => campaign.tags.includes(t))) return false;
  const date = relevantDate(campaign);
  if (q.from && date < q.from) return false;
  if (q.to && date > q.to) return false;
  if (q.q) {
    const needle = q.q.toLowerCase();
    const hay = `${campaign.title} ${campaign.nextAction || ''} ${campaign.description || ''}`.toLowerCase();
    if (!hay.includes(needle)) return false;
  }
  return true;
}

export async function handleSalesCampaignRoutes(
  reqPath: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (reqPath !== '/api/sales-campaigns' && !reqPath.startsWith('/api/sales-campaigns/')) return null;
  const actorResult = await resolveInteractiveActor(client, event, method === 'GET' ? 'work-read' : 'work-write');
  if (!actorResult.ok) return actorResult.response;
  const actor = actorResult.actor;
  const query = event.queryStringParameters || {};
  const now = new Date().toISOString();
  const bodyOf = (): Dict => {
    const parsed = parseBody(event);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new SalesCampaignError(400, 'invalid_body', 'A JSON object body is required');
    }
    return parsed as Dict;
  };

  try {
    const rest = reqPath.slice('/api/sales-campaigns'.length).replace(/\/$/, '');

    if ((rest === '' || rest === '/') && method === 'GET') {
      if (query.kind !== undefined && !(SALES_CAMPAIGN_KINDS as readonly string[]).includes(query.kind)) {
        throw new SalesCampaignError(400, 'invalid_query', 'kind must be dated or evergreen');
      }
      if (query.status !== undefined && !(SALES_CAMPAIGN_STATUSES as readonly string[]).includes(query.status)) {
        throw new SalesCampaignError(400, 'invalid_query', 'status must be active, paused or closed');
      }
      if (query.from !== undefined && query.from !== '' && !isCalendarDate(query.from)) {
        throw new SalesCampaignError(400, 'invalid_query', 'from must be a date YYYY-MM-DD');
      }
      if (query.to !== undefined && query.to !== '' && !isCalendarDate(query.to)) {
        throw new SalesCampaignError(400, 'invalid_query', 'to must be a date YYYY-MM-DD');
      }
      if (query.from && query.to && query.from > query.to) {
        throw new SalesCampaignError(400, 'invalid_query', 'from must not be after to');
      }
      const organizationId = query.organizationId || query.company;
      if (organizationId !== undefined && organizationId !== '' && !ID.test(organizationId)) {
        throw new SalesCampaignError(400, 'invalid_query', 'organizationId must be a record id');
      }
      if (query.dealId !== undefined && query.dealId !== '' && !ID.test(query.dealId)) {
        throw new SalesCampaignError(400, 'invalid_query', 'dealId must be a record id');
      }
      const limit = limitOf(query.limit);
      const cursor = cursorOf(query.cursor);
      const all = await listSalesCampaigns(client);
      const filtered = all
        .filter((c) => matches(c, {
          kind: query.kind, status: query.status, tag: query.tag,
          organizationId, dealId: query.dealId,
          from: query.from || undefined, to: query.to || undefined, q: query.q || undefined,
        }))
        .sort((a, b) => relevantDate(a).localeCompare(relevantDate(b)) || a.id.localeCompare(b.id));
      const items = filtered.slice(cursor, cursor + limit).map((campaign) => ({
        ...detailOf(campaign),
      }));
      const next = cursor + limit < filtered.length ? String(cursor + limit) : null;
      return jsonBody(200, { items, nextCursor: next, complete: next === null, total: filtered.length });
    }

    if ((rest === '' || rest === '/') && method === 'POST') {
      const input = validateCreate(bodyOf());
      const campaign = newSalesCampaign(randomUUID(), input, actor.id || 'system', now);
      await createSalesCampaignRow(client, campaign);
      return jsonBody(201, detailOf(campaign));
    }

    const idMatch = /^\/([^/]+)(\/(advance|reschedule))?$/.exec(rest);
    if (!idMatch) return jsonBody(404, { error: 'Not found', code: 'not_found' });
    const id = decodeURIComponent(idMatch[1]);
    const action = idMatch[3] as 'advance' | 'reschedule' | undefined;
    if (!ID.test(id) && !/^[0-9a-f-]{8,64}$/i.test(id)) {
      // UUID ids from randomUUID contain only hex + dashes; accept both shapes.
      throw new SalesCampaignError(400, 'invalid_id', 'Invalid sales campaign id');
    }
    const existing = await getSalesCampaign(client, id);
    if (!existing) return jsonBody(404, { error: `Sales campaign ${id} not found`, code: 'not_found' });

    if (!action && method === 'GET') return jsonBody(200, detailOf(existing));

    if (!action && (method === 'PATCH' || method === 'PUT')) {
      const payload = bodyOf();
      const expected = versionOf(payload.version);
      if (expected !== existing.version) {
        throw new SalesCampaignError(409, 'version_conflict', `Sales campaign ${id} is at version ${existing.version}; reload and try again`);
      }
      const { campaign } = applyPatch(existing, payload, actor.id || 'system', now);
      await putSalesCampaignRow(client, campaign, expected);
      return jsonBody(200, detailOf(campaign));
    }

    if (action === 'advance' && method === 'POST') {
      const payload = bodyOf();
      // Idempotent retry: the same key returns the stored row without a version check.
      const key = typeof payload.idempotencyKey === 'string' && payload.idempotencyKey.trim()
        ? payload.idempotencyKey.trim()
        : undefined;
      if (key && existing.lastAdvanceKey === key) return jsonBody(200, { ...detailOf(existing), advanced: false });
      const expected = versionOf(payload.version);
      if (expected !== existing.version) {
        throw new SalesCampaignError(409, 'version_conflict', `Sales campaign ${id} is at version ${existing.version}; reload and try again`);
      }
      const { campaign, advanced } = advanceEvergreen(existing, { idempotencyKey: key, now, actorId: actor.id || 'system' });
      await putSalesCampaignRow(client, campaign, expected);
      return jsonBody(200, { ...detailOf(campaign), advanced });
    }

    if (action === 'reschedule' && method === 'POST') {
      const payload = bodyOf();
      const expected = versionOf(payload.version);
      if (payload.date === undefined || payload.date === null) {
        throw new SalesCampaignError(400, 'invalid_body', 'date is required (YYYY-MM-DD)');
      }
      const target = String(payload.date);
      if (!isCalendarDate(target)) throw new SalesCampaignError(400, 'invalid_date', 'date must be a date YYYY-MM-DD');
      if (target === existing.nextActionDate) return jsonBody(200, { ...detailOf(existing), advanced: false, rescheduled: false });
      if (expected !== existing.version) {
        throw new SalesCampaignError(409, 'version_conflict', `Sales campaign ${id} is at version ${existing.version}; reload and try again`);
      }
      const { campaign } = rescheduleCampaign(existing, target, actor.id || 'system', now);
      await putSalesCampaignRow(client, campaign, expected);
      return jsonBody(200, { ...detailOf(campaign), advanced: true, rescheduled: true });
    }

    return jsonBody(405, { error: 'Method not allowed', code: 'method_not_allowed' });
  } catch (error) {
    if (error instanceof SalesCampaignError) return err(error.status, error.code, error.message);
    throw error;
  }
}

import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';

import { isMcpAudienceToken, DATAOPS_API_RESOURCE } from '../src/auth/sharedIssuer';
import { createUserWithId } from '../src/db/users';
import { handleApiTokenRoutes } from '../src/routes/apiTokens';
import { handler } from '../src/handler';
import type { LambdaEvent, LambdaResponse } from '../src/types';
import { humanBearer } from './helpers/human-bearer';
import { useTestDatabase } from './helpers/db';

const USER_ID = 'usage-telemetry-user';
const previousSkipAuth = process.env.SKIP_AUTH;

async function invoke(event: Partial<LambdaEvent>): Promise<{ response: LambdaResponse; records: Record<string, unknown>[] }> {
  const lines: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: unknown) => {
    lines.push(...String(chunk).split('\n').filter(Boolean));
    return true;
  }) as typeof process.stdout.write;
  try {
    const response = await handler({
      httpMethod: 'GET', path: '/api/health', headers: {}, body: null, isBase64Encoded: false, queryStringParameters: null,
      ...event,
    }, { awsRequestId: 'usage-actor-request' }) as LambdaResponse;
    const records = lines.flatMap((line) => {
      try { return [JSON.parse(line) as Record<string, unknown>]; } catch { return []; }
    }).filter((record) => typeof record.Event === 'string');
    return { response, records };
  } finally {
    process.stdout.write = original;
  }
}

describe('usage telemetry actor attribution through the router', () => {
  let client: Awaited<ReturnType<typeof useTestDatabase>>['client'];

  before(async () => {
    process.env.SKIP_AUTH = 'false';
    ({ client } = await useTestDatabase());
    await createUserWithId(client, USER_ID, { name: 'Usage user', email: 'usage-user@example.test', role: 'admin' });
  });

  after(() => {
    if (previousSkipAuth === undefined) delete process.env.SKIP_AUTH;
    else process.env.SKIP_AUTH = previousSkipAuth;
  });

  it('tells MCP-minted human tokens from CLI ones by audience', () => {
    assert.equal(isMcpAudienceToken({ aud: DATAOPS_API_RESOURCE }), false);
    assert.equal(isMcpAudienceToken({ aud: 'https://mcp.ops.dtcdev.click/mcp' }), true);
    assert.equal(isMcpAudienceToken({ aud: ['https://mcp.ops.dtcdev.click/mcp', DATAOPS_API_RESOURCE] }), false);
  });

  it('labels anonymous, CLI and API-token requests without user ids', async () => {
    const anonymous = await invoke({ path: '/api/tasks' });
    assert.equal(anonymous.response.statusCode, 401);
    assert.equal(anonymous.records[0].Actor, 'anonymous');
    assert.equal(anonymous.records[0].Feature, 'tasks');

    const bearer = await humanBearer(client, USER_ID);
    const cli = await invoke({ path: '/api/team-members', headers: { authorization: `Bearer ${bearer}` } });
    assert.equal(cli.response.statusCode, 200);
    assert.equal(cli.records[0].Actor, 'cli');

    const issued = await handleApiTokenRoutes('/api/tokens', 'POST', {
      headers: { 'x-user-id': USER_ID },
      body: JSON.stringify({ label: 'Mira hub', scopes: ['cards:write'] }),
    }, client);
    const token = JSON.parse(issued!.body).token as string;
    const viaToken = await invoke({ path: '/api/cards', headers: { authorization: `Bearer ${token}` } });
    assert.equal(viaToken.records[0].Actor, 'token:mira-hub');
    assert.equal(viaToken.records[0].Feature, 'cards');

    const view = await invoke({
      httpMethod: 'POST', path: '/api/telemetry/view',
      headers: { authorization: `Bearer ${bearer}` },
      body: JSON.stringify({ view: 'sponsors', route: '/sponsors/pipeline' }),
    });
    assert.equal(view.response.statusCode, 200);
    const opened = view.records.find((record) => record.Event === 'view_opened');
    assert.equal(opened?.View, 'sponsors');
    assert.equal(opened?.Actor, 'cli');

    const all = JSON.stringify([...anonymous.records, ...cli.records, ...viaToken.records, ...view.records]);
    assert.equal(all.includes(USER_ID), false);
    assert.equal(all.includes('usage-user@example.test'), false);
  });
});

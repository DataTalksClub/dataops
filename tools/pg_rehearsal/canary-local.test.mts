import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type RequestListener, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { ENVIRONMENT_HEADER, FILE_NAME, FILE_TEXT, FIXTURE_PREFIX, ROOM_HEADER, loopbackOrigin, runCanary } from './canary.mjs';
import type { LambdaResponse } from '../../backend/src/types';

const storage = process.env.DATAOPS_CANARY_STORAGE ?? 'dynalite';
assert(['dynalite', 'pg'].includes(storage), 'DATAOPS_CANARY_STORAGE must be dynalite or pg');
assert(!process.env.NODE_USE_ENV_PROXY && !process.env.NODE_OPTIONS?.includes('--use-env-proxy')
  && !process.execArgv.includes('--use-env-proxy'), 'Disable Node environment proxies for the canary');

function privateIngress(env: NodeJS.ProcessEnv) {
  const { DATAOPS_CANARY_API_PORT: apiPort, DATAOPS_CANARY_MCP_PORT: mcpPort,
    DATAOPS_CANARY_API_PROXY_ORIGIN: apiProxy, DATAOPS_CANARY_MCP_PROXY_ORIGIN: mcpProxy } = env;
  const settings = [apiPort, mcpPort, apiProxy, mcpProxy];
  if (settings.every((value) => value === undefined)) return;
  assert(storage === 'pg', 'Private ingress requires DATAOPS_CANARY_STORAGE=pg');
  assert(apiPort && mcpPort && apiProxy && mcpProxy, 'Private ingress requires both fixture ports and both proxy origins');
  const origins = [`http://127.0.0.1:${apiPort}`, `http://127.0.0.1:${mcpPort}`, apiProxy, mcpProxy].map(loopbackOrigin);
  assert.equal(new Set(origins).size, 4, 'Private ingress requires four distinct loopback ports');
  return { apiPort: Number(apiPort), mcpPort: Number(mcpPort), apiOrigin: apiProxy, mcpOrigin: mcpProxy };
}

const ingress = privateIngress(process.env);

async function listen(t: TestContext, listener: RequestListener, port = 0): Promise<Server> {
  const server = createServer(listener);
  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(port, '127.0.0.1', done);
  });
  t.after(() => new Promise<void>((done, fail) => {
    server.close((error) => error ? fail(error) : done());
    server.closeAllConnections();
  }));
  return server;
}

function origin(server: Server) {
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const config = {
  adminId: 'pg-canary-admin',
  operatorId: 'pg-canary-operator',
  cardIds: ['pg-canary-card-one', 'pg-canary-card-two'],
  taskFileId: 'pg-canary-task-file',
  libraryFileId: 'pg-canary-library-file',
  podcastDocId: 'pg-canary-podcast-doc',
  webinarDocId: 'pg-canary-webinar-doc',
};

test('staging guard rejects external origins, absent attestation and an unrelated upstream', async (t) => {
  const tokens = { adminToken: 'test-admin', operatorToken: 'test-operator', mcpOperatorToken: 'test-mcp' };
  const requests: string[] = [];
  let environment = '';
  let upstream: string;
  const api = await listen(t, (req, res) => {
    requests.push(req.url || '');
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { [ENVIRONMENT_HEADER]: environment });
    res.end('{"status":"ok"}');
  });
  const mcp = await listen(t, (req, res) => {
    requests.push(req.url || '');
    assert.equal(req.method, 'GET');
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(200, { [ENVIRONMENT_HEADER]: 'staging' });
    res.end(JSON.stringify({ status: 'ok', service: 'dataops-mcp', upstream }));
  });
  const base = {
    ...config, ...tokens, apiOrigin: origin(api), mcpOrigin: origin(mcp),
    roomIds: ['one', 'two'], secondOperatorId: 'pg-canary-second-operator', secondOperatorToken: 'test-second-operator',
    existingFileLink: `/api/files/${config.taskFileId}/content?expires=1&mac=${'0'.repeat(64)}`,
  };
  upstream = 'https://other.example.test';
  await assert.rejects(runCanary({ ...base, mcpOrigin: 'https://external.example.test' }), /explicit IPv4 loopback/);
  await assert.rejects(runCanary({ ...base, existingFileLink: 'https://external.example.test/file' }), /relative signed content link/);
  assert.deepEqual(requests, []);
  await assert.rejects(runCanary(base), /API health: missing or wrong/);
  assert.deepEqual(requests, ['/api/health']);
  environment = 'staging';
  await assert.rejects(runCanary(base), /loopback MCP upstream matching the API/);
  assert.deepEqual(requests, ['/api/health', '/api/health', '/health']);
  upstream = origin(api);
  await assert.rejects(runCanary(base), /room health: missing or wrong rehearsal room header/);
  assert.deepEqual(requests.slice(-3), ['/api/health', '/health', '/rooms/one/api/health']);
});

test(`real DataOps and MCP handlers with ${storage} fixtures${ingress ? ' through private staging ingress' : ' and a synthetic staging ingress'}`, async (t) => {
  const previousEnv = process.env;
  const uploads = await mkdtemp(resolve(tmpdir(), 'dataops-canary-'));
  let stopDatabase: (() => Promise<void>) | undefined;
  t.after(async () => {
    try {
      await stopDatabase?.();
    } finally {
      process.env = previousEnv;
      await rm(uploads, { recursive: true, force: true });
    }
  });
  process.env = {
    NODE_ENV: 'test',
    SKIP_AUTH: 'false',
    WORK_ENGINE_AUTH_MODE: 'portal',
    AWS_ACCESS_KEY_ID: 'local',
    AWS_SECRET_ACCESS_KEY: 'local',
    AWS_EC2_METADATA_DISABLED: 'true',
    DATAOPS_TABLE_PREFIX: 'pg-canary',
    DATAOPS_FILE_STORAGE_PROVIDER: 'local-dev',
    UPLOAD_DIR: uploads,
    // The PG adapter replaces DocumentClient.send. Keep an inert loopback
    // endpoint on every SDK client, including if that interception regresses.
    ...(storage === 'pg' ? { DYNAMODB_ENDPOINT: 'http://127.0.0.1:1' } : {}),
  };

  const postgres = storage === 'pg'
    ? await (await import('./canary-pg.mjs')).connectCanaryPostgres(previousEnv)
    : undefined;
  if (postgres) {
    stopDatabase = postgres.close;
  } else {
    const { startLocal, stopLocal } = await import('../../backend/scripts/local-dynamodb');
    stopDatabase = stopLocal;
    await startLocal();
  }

  const [
    { getClient }, { handler },
    { createUserWithId }, { createCard }, { createTask }, { createFile, LIBRARY_TASK_ID },
    { createSponsorDoc }, { saveFile }, { generateSigningKey, humanClaims, mintJwt, startJwksServer },
    { putEmptyTemplate, templateLink }, { createProxyHandler },
  ] = await Promise.all([
    import('../../backend/src/db/client'),
    import('../../backend/src/handler'), import('../../backend/src/db/users'),
    import('../../backend/src/db/cards'), import('../../backend/src/db/tasks'), import('../../backend/src/db/files'),
    import('../../backend/src/db/sponsorDocs'), import('../../backend/src/storage'), import('../../backend/tests/helpers/issuer-rig'),
    import('../../backend/tests/helpers/cardTemplate'), import('../../mcp/src/proxy.mjs'),
  ]);

  const client = await getClient();
  if (!postgres) {
    const { createTables } = await import('../../backend/scripts/local-dynamodb');
    await createTables(client);
  }
  const adminEmail = 'pg-canary-admin@example.test';
  const operatorEmail = 'pg-canary-operator@example.test';
  const secondOperatorEmail = 'pg-canary-second-operator@example.test';
  const secondOperatorId = 'pg-canary-second-operator';
  await createUserWithId(client, config.adminId, { name: 'Canary Admin', email: adminEmail, role: 'admin' });
  await createUserWithId(client, config.operatorId, { name: 'Canary Operator', email: operatorEmail, role: 'operator' });
  await createUserWithId(client, secondOperatorId, { name: 'Second Canary Operator', email: secondOperatorEmail, role: 'operator' });
  await putEmptyTemplate(client);
  for (const [i, id] of config.cardIds.entries()) {
    await createCard(client, {
      ...templateLink(), id, title: `${FIXTURE_PREFIX}Card ${i + 1}`, anchorDate: '2026-01-01',
      ownerId: [config.operatorId, config.adminId][i],
    });
  }
  const task = await createTask(client, { description: `${FIXTURE_PREFIX}file fixture`, date: '2026-01-01', source: 'manual' });
  const fileIds: string[] = [];
  for (const taskId of [task.id, LIBRARY_TASK_ID]) {
    const contentType = 'text/plain';
    const bytes = Buffer.from(FILE_TEXT);
    const stored = await saveFile(taskId, FILE_NAME, bytes, contentType);
    const file = await createFile(client, { taskId, filename: FILE_NAME, contentType, size: bytes.length, category: 'document', ...stored });
    fileIds.push(file.id);
  }
  for (const [id, template] of [[config.podcastDocId, 'podcast'], [config.webinarDocId, 'webinar']] as const) {
    await createSponsorDoc(client, {
      id, template, title: 'Synthetic guest document', cardId: config.cardIds[0], createdBy: config.adminId,
    });
  }

  const kid = 'pg-canary-issuer';
  const key = generateSigningKey(kid);
  const jwks = await startJwksServer([key.jwk]);
  t.after(() => new Promise<void>((done) => {
    jwks.close(() => done());
    jwks.closeAllConnections();
  }));
  const issuer = origin(jwks);
  process.env.OAUTH_ISSUER_URL = issuer;
  process.env.OAUTH_JWKS_URL = `${issuer}/.well-known/jwks.json`;

  let environment = 'local';
  const roomOperators = new Map<string, string>();
  const roomCards = new Map<string, string>();
  const roomTasks = new Map<string, string>();
  const roomDenials: string[] = [];
  let stagingAdmin = '';
  const api = await listen(t, async (req, res) => {
    try {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks).toString('utf8');
      const headers = Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [
        name, Array.isArray(value) ? value.join(', ') : value || '',
      ]));
      res.setHeader(ENVIRONMENT_HEADER, environment);
      let path = url.pathname;
      const mount = /^\/rooms\/([^/]+)(\/api\/.*)$/.exec(path);
      if (mount) {
        const room = mount[1];
        path = mount[2];
        if (environment !== 'staging' || !roomOperators.has(room)) {
          res.writeHead(404).end();
          return;
        }
        res.setHeader(ROOM_HEADER, room);
        const isMember = headers.authorization === roomOperators.get(room) || headers.authorization === stagingAdmin;
        const taskId = /^\/api\/tasks\/([^/]+)$/.exec(path)?.[1];
        const cardId = /^\/api\/cards\/([^/]+)$/.exec(path)?.[1];
        const createsTask = path === '/api/tasks' && req.method === 'POST';
        const belongsElsewhere = (taskId && roomTasks.get(taskId) !== room)
          || (cardId && roomCards.get(room) !== cardId)
          || (createsTask && JSON.parse(body).cardId !== roomCards.get(room));
        if (path !== '/api/health' && (!isMember || belongsElsewhere)) {
          roomDenials.push(!isMember ? 'wrong operator' : 'wrong resource');
          res.writeHead(403, { 'content-type': 'application/json' }).end('{"code":"room_forbidden"}');
          return;
        }
      }
      const out = await handler({
        httpMethod: req.method || 'GET', path, headers,
        queryStringParameters: Object.fromEntries(url.searchParams), body: body || null,
      }, {}) as LambdaResponse;
      if (mount && path === '/api/tasks' && out.statusCode === 201) roomTasks.set(JSON.parse(out.body).id, mount[1]);
      res.writeHead(out.statusCode, out.headers);
      res.end(out.isBase64Encoded ? Buffer.from(out.body, 'base64') : out.body);
    } catch (error) {
      console.error('Local HTTP adapter failed', error);
      res.writeHead(500).end();
    }
  }, ingress?.apiPort);
  const directProxy = createProxyHandler({ upstreamBase: origin(api), issuer });
  const stagingProxy = ingress ? createProxyHandler({ upstreamBase: ingress.apiOrigin, issuer }) : directProxy;
  const mcp = await listen(t, (req, res) => {
    res.setHeader(ENVIRONMENT_HEADER, environment);
    const proxy = environment === 'staging' ? stagingProxy : directProxy;
    void proxy(req, res).catch(() => res.writeHead(500).end());
  }, ingress?.mcpPort);
  const apiAudience = `${origin(api)}/api`;
  const mcpAudience = `${origin(mcp)}/mcp`;
  const stageApiAudience = ingress ? `${ingress.apiOrigin}/api` : apiAudience;
  const stageMcpAudience = ingress ? `${ingress.mcpOrigin}/mcp` : mcpAudience;
  process.env.OAUTH_ALLOWED_RESOURCES = [...new Set([apiAudience, mcpAudience, stageApiAudience, stageMcpAudience])].join(',');
  const credential = (email: string, aud: string) => mintJwt(
    humanClaims(issuer, { aud, email, sub: email }), { privateKey: key.privateKey, kid },
  );

  const fixtureConfig = {
    ...config, apiOrigin: origin(api), mcpOrigin: origin(mcp),
    taskFileId: fileIds[0], libraryFileId: fileIds[1],
  };
  const credentials = {
    adminToken: credential(adminEmail, apiAudience),
    operatorToken: credential(operatorEmail, apiAudience),
    mcpOperatorToken: credential(operatorEmail, mcpAudience),
  };
  const existing = await fetch(`${origin(api)}/api/files/${fileIds[0]}/download`, {
    headers: { authorization: `Bearer ${credentials.operatorToken}` }, redirect: 'manual',
  });
  assert.equal(existing.status, 200);
  const { downloadUrl: existingFileLink } = await existing.json();
  await runCanary({ ...fixtureConfig, ...credentials }, { local: true });

  // The staged room policy stays in the fixture handler, including when a
  // separate ingress forwards traffic to it.
  const stage = {
    ...fixtureConfig,
    apiOrigin: ingress?.apiOrigin ?? fixtureConfig.apiOrigin,
    mcpOrigin: ingress?.mcpOrigin ?? fixtureConfig.mcpOrigin,
    roomIds: ['pg-canary-room-one', 'pg-canary-room-two'],
    cardIds: ['pg-canary-stage-card-one', 'pg-canary-stage-card-two'],
    secondOperatorId,
  };
  const stageCredentials = ingress ? {
    adminToken: credential(adminEmail, stageApiAudience),
    operatorToken: credential(operatorEmail, stageApiAudience),
    mcpOperatorToken: credential(operatorEmail, stageMcpAudience),
  } : credentials;
  const secondOperatorToken = credential(secondOperatorEmail, stageApiAudience);
  stagingAdmin = `Bearer ${stageCredentials.adminToken}`;
  for (const [i, roomId] of stage.roomIds.entries()) {
    roomOperators.set(roomId, `Bearer ${[stageCredentials.operatorToken, secondOperatorToken][i]}`);
    roomCards.set(roomId, stage.cardIds[i]);
    await createCard(client, {
      ...templateLink(), id: stage.cardIds[i], title: `${FIXTURE_PREFIX}Staging Card ${i + 1}`,
      anchorDate: '2026-01-01', ownerId: [config.operatorId, secondOperatorId][i],
    });
  }
  environment = 'staging';
  if (postgres) {
    await runCanary({ ...stage, ...stageCredentials, secondOperatorToken, existingFileLink }, { readback: postgres.readback });
    assert.deepEqual(roomDenials, ['wrong operator', 'wrong resource', 'wrong operator', 'wrong resource']);
    if (ingress) console.log('PASS private staging ingress for API, MCP and MCP-to-API traffic');
    return;
  }
  const configPath = resolve(uploads, 'fixture-config.json');
  await writeFile(configPath, JSON.stringify(stage));
  const { stdout } = await promisify(execFile)(process.execPath, [
    resolve(import.meta.dirname, 'canary.mjs'), '--staging', configPath,
  ], {
    env: {
      DATAOPS_CANARY_ADMIN_TOKEN: credentials.adminToken,
      DATAOPS_CANARY_OPERATOR_TOKEN: credentials.operatorToken,
      DATAOPS_CANARY_SECOND_OPERATOR_TOKEN: secondOperatorToken,
      DATAOPS_CANARY_MCP_TOKEN: credentials.mcpOperatorToken,
      DATAOPS_CANARY_EXISTING_FILE_LINK: existingFileLink,
    },
    timeout: 60_000,
  });
  for (const room of [1, 2]) {
    assert.match(stdout, new RegExp(`PASS cross-room access denial in room ${room}`));
    assert.match(stdout, new RegExp(`PASS Task create, assign and complete in room ${room}`));
  }
  assert.match(stdout, /PASS synthetic Task cleanup/);
  assert.match(stdout, /PASS signed file link reuse and modified link denial/);
  assert.deepEqual(roomDenials, ['wrong operator', 'wrong resource', 'wrong operator', 'wrong resource']);
});

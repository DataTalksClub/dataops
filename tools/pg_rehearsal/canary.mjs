#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const ENVIRONMENT_HEADER = 'x-dataops-canary-environment';
export const ROOM_HEADER = 'x-dataops-canary-room';
export const FIXTURE_PREFIX = 'Postgres rehearsal ';
export const FILE_NAME = 'pg-canary.txt';
export const FILE_TEXT = 'Synthetic DataOps rehearsal file.\n';

function requireCheck(ok, message) {
  if (!ok) throw new Error(message);
}

function fixtureId(value) {
  requireCheck(typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(value), 'Invalid fixture or response ID');
  return value;
}

function version(task) {
  requireCheck(Number.isInteger(task?.version) && task.version > 0, 'Missing Task version');
  return task.version;
}

export function loopbackOrigin(value) {
  requireCheck(typeof value === 'string' && /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/.test(value), 'An explicit IPv4 loopback HTTP origin is required');
  requireCheck(Number(value.split(':').at(-1)) <= 65535, 'Invalid loopback port');
  return value;
}

function contentLink(value, fileId) {
  const prefix = `/api/files/${fileId}/content?`;
  requireCheck(typeof value === 'string' && value.startsWith(prefix)
    && /^expires=[0-9]+&mac=[a-f0-9]{64}$/.test(value.slice(prefix.length)),
  'Expected a relative signed content link for the synthetic Task file');
  return value;
}

function requester(origin, environment, roomId) {
  return async (label, path, status, { token, method = 'GET', body } = {}) => {
    const prefix = roomId ? `/rooms/${roomId}` : '';
    const target = new URL(prefix + path, origin);
    requireCheck(path.startsWith('/') && target.origin === origin && target.pathname.startsWith(`${prefix}/`), 'Canary request escaped its ingress');
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    let response;
    try {
      response = await fetch(target, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual', signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new Error(`${label}: request failed or timed out`);
    }
    const marked = response.headers.get(ENVIRONMENT_HEADER) === environment;
    const correctRoom = !roomId || response.headers.get(ROOM_HEADER) === roomId;
    if (response.status !== status || !marked || !correctRoom) {
      await response.body?.cancel();
      requireCheck(marked, `${label}: missing or wrong rehearsal environment header`);
      requireCheck(correctRoom, `${label}: missing or wrong rehearsal room header`);
      throw new Error(`${label}: expected HTTP ${status}, got ${response.status}`);
    }
    return response;
  };
}

async function json(response) {
  try {
    return await response.json();
  } catch {
    throw new Error('Canary response was not valid JSON');
  }
}

async function expectDenied(response, code) {
  const result = await json(response);
  requireCheck(result?.code === code && Object.keys(result).every((key) => ['code', 'error', 'area'].includes(key)), 'Unexpected denial response');
}

function rpc(params) {
  return { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'dataops_read', arguments: params } };
}

async function toolResult(response) {
  const envelope = await json(response);
  requireCheck(envelope?.jsonrpc === '2.0' && envelope.id === 1 && envelope.result && !envelope.error, 'Unexpected MCP response envelope');
  return envelope.result;
}

export async function runCanary(config, { local = false, log = console.log, readback } = {}) {
  requireCheck(!process.env.NODE_USE_ENV_PROXY
    && !process.execArgv.includes('--use-env-proxy')
    && !process.env.NODE_OPTIONS?.includes('--use-env-proxy'), 'Disable Node environment proxies for the canary');
  const apiOrigin = loopbackOrigin(config.apiOrigin);
  const mcpOrigin = loopbackOrigin(config.mcpOrigin);
  requireCheck(apiOrigin !== mcpOrigin, 'The API and MCP must use separate ingress ports');
  const admin = { token: config.adminToken };
  const operator = { token: config.operatorToken };
  const mcpOperator = { token: config.mcpOperatorToken };
  requireCheck([admin, operator, mcpOperator].every(({ token }) => typeof token === 'string' && /^\S+$/.test(token)), 'Three bearer credentials are required');
  requireCheck(admin.token !== operator.token && admin.token !== mcpOperator.token, 'Admin and operator credentials must be distinct');

  const operatorId = fixtureId(config.operatorId);
  const adminId = fixtureId(config.adminId);
  const cardIds = config.cardIds?.map(fixtureId);
  const taskFileId = fixtureId(config.taskFileId);
  let retainedLink = local ? undefined : contentLink(config.existingFileLink, taskFileId);
  const libraryFileId = fixtureId(config.libraryFileId);
  const podcastDocId = fixtureId(config.podcastDocId);
  const webinarDocId = fixtureId(config.webinarDocId);
  requireCheck(operatorId !== adminId && cardIds?.length === 2 && cardIds[0] !== cardIds[1]
    && taskFileId !== libraryFileId && podcastDocId !== webinarDocId, 'Distinct synthetic fixtures are required');

  const environment = local ? 'local' : 'staging';
  const api = requester(apiOrigin, environment);
  const mcp = requester(mcpOrigin, environment);
  const expectJson = async (label, path, status, options) => json(await api(label, path, status, options));
  const rooms = cardIds.map((cardId, i) => ({
    cardId,
    operator,
    operatorId,
    ownerId: i === 0 ? operatorId : adminId,
    api,
  }));
  if (!local) {
    const roomIds = config.roomIds?.map(fixtureId);
    requireCheck(roomIds?.length === 2 && roomIds[0] !== roomIds[1], 'Two distinct staging room IDs are required');
    const secondOperatorId = fixtureId(config.secondOperatorId);
    requireCheck(secondOperatorId !== operatorId && secondOperatorId !== adminId, 'Distinct room operators are required');
    requireCheck(typeof config.secondOperatorToken === 'string' && /^\S+$/.test(config.secondOperatorToken)
      && ![admin.token, operator.token, mcpOperator.token].includes(config.secondOperatorToken), 'A distinct second room operator credential is required');
    rooms[1].operatorId = secondOperatorId;
    rooms[1].ownerId = secondOperatorId;
    rooms[1].operator = { token: config.secondOperatorToken };
    for (const [i, room] of rooms.entries()) room.api = requester(apiOrigin, environment, roomIds[i]);
  }

  // Check both ingress targets without credentials before any authenticated traffic.
  const health = await expectJson('API health', '/api/health', 200);
  const proxyHealth = await json(await mcp('MCP health', '/health', 200));
  requireCheck(health.status === 'ok' && proxyHealth.status === 'ok' && proxyHealth.service === 'dataops-mcp'
    && proxyHealth.upstream === apiOrigin, 'Expected DataOps health and a loopback MCP upstream matching the API');
  if (!local) {
    for (const room of rooms) {
      const roomHealth = await json(await room.api('room health', '/api/health', 200));
      requireCheck(roomHealth?.status === 'ok', 'Room ingress did not reach the application health route');
    }
  }
  const adminUser = (await expectJson('admin identity', '/api/me', 200, admin)).user;
  const operatorUser = (await expectJson('operator identity', '/api/me', 200, operator)).user;
  requireCheck(adminUser?.id === adminId && adminUser.role === 'admin'
    && operatorUser?.id === operatorId && operatorUser.role === 'operator', 'Unexpected fixture identities');

  for (const room of rooms) {
    if (!local) {
      const { user } = await json(await room.api('room operator identity', '/api/me', 200, room.operator));
      requireCheck(user?.id === room.operatorId && user.role === 'operator', 'Unexpected room operator identity');
    }
    const { card } = await json(await room.api('fixture Card', `/api/cards/${room.cardId}`, 200, admin));
    requireCheck(card?.id === room.cardId && card.title?.startsWith(FIXTURE_PREFIX)
      && card.ownerId === room.ownerId, 'Expected a marked synthetic Card with the configured owner');
  }

  const mcpCall = (label, route, status, credentials) => mcp(label, '/mcp', status, {
    ...credentials, method: 'POST', body: rpc({ route }),
  });
  const challenge = await mcpCall('anonymous MCP', '/api/cards', 401);
  requireCheck(/^Bearer\b/i.test(challenge.headers.get('www-authenticate') || ''), 'Missing MCP bearer challenge');
  await challenge.body?.cancel();
  const invalid = await mcpCall('invalid MCP credential', '/api/cards', 401, { token: 'invalid-canary-token' });
  await invalid.body?.cancel();
  const mcpDenied = await toolResult(await mcpCall('operator MCP access to library file', `/api/files/${libraryFileId}`, 200, mcpOperator));
  requireCheck(mcpDenied.isError === true && mcpDenied.content?.[0]?.text === 'Operation failed: Upstream refused the credential', 'Expected MCP to report upstream refusal');

  let fileTaskId;
  for (const [fileId, credentials, library] of [[taskFileId, operator, false], [libraryFileId, admin, true]]) {
    const route = `/api/files/${fileId}`;
    const { file } = await expectJson('authorized file metadata', route, 200, credentials);
    requireCheck(file?.id === fileId && file.filename === FILE_NAME && (file.taskId === 'library') === library, 'Unexpected file fixture');
    const { downloadUrl, expiresIn } = await expectJson('authorized file download', `${route}/download`, 200, credentials);
    requireCheck(typeof downloadUrl === 'string' && Number.isFinite(expiresIn) && expiresIn > 0, 'Expected an expiring download link');
    if (downloadUrl.startsWith(`${route}/content?`)) {
      const content = await api('authorized file bytes', downloadUrl, 200);
      requireCheck(await content.text() === FILE_TEXT, 'Unexpected synthetic file bytes');
      if (local && !library) {
        retainedLink = contentLink(downloadUrl, taskFileId);
        fileTaskId = fixtureId(file.taskId);
      }
    } else {
      requireCheck(!local && downloadUrl.startsWith('https://'), 'Unexpected download link type');
    }
  }
  for (const suffix of ['', '/download']) {
    await expectDenied(await api('operator library file denial', `/api/files/${libraryFileId}${suffix}`, 403, operator), 'admin_only_area');
  }
  const anonymousFile = await api('anonymous Task file denial', `/api/files/${taskFileId}/download`, 401);
  await anonymousFile.body?.cancel();
  log('PASS file metadata and download authorization');
  requireCheck(retainedLink, 'Missing signed file link');
  const originalBytes = await api('existing signed file link', retainedLink, 200);
  requireCheck(await originalBytes.text() === FILE_TEXT, 'Unexpected bytes from existing signed file link');

  const query = new URLSearchParams({ code: 'synthetic-canary-probe', next: 'a/b ?' }).toString();
  for (const [id, canonical] of [[podcastDocId, 'podcast-docs'], [webinarDocId, 'webinar-docs']]) {
    const response = await api('legacy document link', `/sponsor-docs/${id}?${query}`, 302);
    requireCheck(response.headers.get('location') === `/${canonical}/${id}?${query}`
      && response.headers.get('cache-control') === 'no-store'
      && response.headers.get('referrer-policy') === 'no-referrer', 'Unexpected legacy link redirect');
    await response.body?.cancel();
  }
  log('PASS legacy podcast and webinar link redirects');

  const runId = randomUUID();
  const created = new Map();
  log(`Running synthetic Task mutations for ${runId}`);
  let failure;
  try {
    if (local) {
      const path = `/api/tasks/${fileTaskId}`;
      const task = await expectJson('read local file Task fixture', path, 200, operator);
      requireCheck(task?.description === `${FIXTURE_PREFIX}file fixture`, 'Unexpected local file Task fixture');
      const updated = await expectJson('update local file Task fixture', path, 200, {
        ...operator, method: 'PUT', body: { status: 'done', expectedVersion: version(task) },
      });
      requireCheck(updated?.status === 'done' && version(updated) > version(task), 'Local file Task did not change');
    }
    for (const [i, room] of rooms.entries()) {
      const { cardId } = room;
      const roomJson = async (label, path, status, options) => json(await room.api(label, path, status, options));
      const update = (label, path, data, actor) => roomJson(label, path, 200, { ...actor, method: 'PUT', body: data });
      const description = `${FIXTURE_PREFIX}${runId} Task ${i + 1}`;
      const task = await roomJson('create Task', '/api/tasks', 201, {
        ...admin, method: 'POST', body: { description, cardId, date: new Date().toISOString().slice(0, 10) },
      });
      const id = fixtureId(task?.id);
      const path = `/api/tasks/${id}`;
      if (task.description === description) created.set(path, { description, room, id, index: i + 1 });
      requireCheck(task.description === description && task.cardId === cardId && task.status === 'todo' && task.assigneeId === adminId, 'Unexpected Task creation state');
      await readback?.('created', { id, cardId, task, room: i + 1 });
      const assigned = await update('assign Task', path, { assigneeId: room.operatorId, expectedVersion: version(task) }, admin);
      requireCheck(assigned?.assigneeId === room.operatorId && version(assigned) > version(task), 'Assignment did not persist');
      await readback?.('assigned', { id, cardId, task: assigned, room: i + 1 });

      if (local && i === 0) {
        const denied = await api('operator cross-Card move denial', path, 403, {
          ...operator, method: 'PUT', body: { cardId: cardIds[1], expectedVersion: version(assigned) },
        });
        await expectDenied(denied, 'work_admin_forbidden');
        const unchanged = await expectJson('read after denied move', path, 200, operator);
        requireCheck(unchanged?.cardId === cardId && unchanged.version === assigned.version, 'Denied move changed the Task');
        log('PASS operator cross-Card move denial');
      }
      if (!local) {
        const otherRoom = rooms[1 - i];
        for (const ingress of [room, otherRoom]) {
          const denied = await ingress.api('operator cross-room Task denial', path, 403, otherRoom.operator);
          await expectDenied(denied, 'room_forbidden');
        }
        log(`PASS cross-room access denial in room ${i + 1}`);
      }

      const completed = await update('complete Task', path, { status: 'done', expectedVersion: version(assigned) }, room.operator);
      const persisted = await roomJson('read completed Task', path, 200, room.operator);
      requireCheck(persisted?.id === id && persisted.cardId === cardId && persisted.status === 'done'
        && persisted.assigneeId === room.operatorId && persisted.completedBy === room.operatorId && Boolean(persisted.completedAt)
        && version(persisted) === version(completed) && version(persisted) > version(assigned), 'Unexpected persisted completion');
      await readback?.('completed', { id, cardId, task: persisted, room: i + 1 });

      if (local || i === 0) {
        const result = await toolResult(await mcpCall('MCP authenticated Task read', path, 200, mcpOperator));
        requireCheck(!result.isError && typeof result.content?.[0]?.text === 'string', 'MCP Task read returned an error');
        let mcpTask;
        try {
          mcpTask = JSON.parse(result.content[0].text);
        } catch {
          throw new Error('MCP Task read returned invalid JSON');
        }
        requireCheck(mcpTask?.id === id && mcpTask.version === persisted.version && mcpTask.status === 'done', 'MCP did not return the completed Task');
      }
      log(`PASS Task create, assign and complete in ${local ? 'Card' : 'room'} ${i + 1}`);
    }
    log('PASS MCP authentication and authorization');
    const bytes = await api('reuse existing signed file link after Task changes', retainedLink, 200);
    requireCheck(await bytes.text() === FILE_TEXT, 'Unexpected bytes after Task changes');
    const invalidLink = retainedLink.replace(/mac=[a-f0-9]{64}$/, 'mac=invalid');
    await expectDenied(await api('modified file link denial', invalidLink, 403), 'file_download_link_invalid');
    log('PASS signed file link reuse and modified link denial');
  } catch (error) {
    failure = error;
  }

  for (const [path, { description, room, id, index }] of created) {
    try {
      const task = await json(await room.api('read for cleanup', path, 200, admin));
      requireCheck(task?.description === description, 'Task no longer matches the run marker');
      await room.api('delete synthetic Task', path, 204, { ...admin, method: 'DELETE', body: { expectedVersion: version(task) } });
      const missing = await room.api('verify Task cleanup', path, 404, admin);
      await missing.body?.cancel();
      await readback?.('deleted', { id, cardId: room.cardId, room: index });
    } catch {
      log(`FAIL cleanup for ${path}`);
      failure ??= new Error('Could not verify synthetic Task cleanup');
    }
  }
  if (failure) throw failure;
  log('PASS synthetic Task cleanup');
}

async function main() {
  const [mode, configPath, ...extra] = process.argv.slice(2);
  requireCheck(mode === '--staging' && configPath && !extra.length, 'Usage: node tools/pg_rehearsal/canary.mjs --staging <fixture-config.json>');
  let config;
  try {
    config = JSON.parse(await readFile(configPath, 'utf8'));
  } catch {
    throw new Error('Could not read the staging fixture config');
  }
  await runCanary({
    ...config,
    adminToken: process.env.DATAOPS_CANARY_ADMIN_TOKEN,
    operatorToken: process.env.DATAOPS_CANARY_OPERATOR_TOKEN,
    mcpOperatorToken: process.env.DATAOPS_CANARY_MCP_TOKEN,
    secondOperatorToken: process.env.DATAOPS_CANARY_SECOND_OPERATOR_TOKEN,
    existingFileLink: process.env.DATAOPS_CANARY_EXISTING_FILE_LINK,
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error) => {
    console.error(`FAIL ${error.message}`);
    process.exitCode = 1;
  });
}

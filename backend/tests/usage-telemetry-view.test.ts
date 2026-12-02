import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert';

import { API_TELEMETRY_NAMESPACE, isViewName, isViewRoute, recordRequestActor } from '../src/apiRequestTelemetry';
import { withApiRequestTelemetry } from '../src/handler';
import { handleViewTelemetryRoute, resetViewTelemetryBudgetsForTest } from '../src/routes/usageTelemetry';
import type { LambdaEvent } from '../src/types';

function viewEvent(body: unknown, headers: Record<string, string> = { 'x-user-id': 'user-1' }): LambdaEvent {
  return {
    httpMethod: 'POST',
    path: '/api/telemetry/view',
    headers,
    body: typeof body === 'string' ? body : JSON.stringify(body),
    isBase64Encoded: false,
    queryStringParameters: null,
  };
}

function captureStdout(): { lines: string[]; restore(): void } {
  const lines: string[] = [];
  const original = process.stdout.write;
  process.stdout.write = ((chunk: unknown) => {
    lines.push(...String(chunk).split('\n').filter(Boolean));
    return true;
  }) as typeof process.stdout.write;
  return { lines, restore() { process.stdout.write = original; } };
}

function viewRecords(lines: string[]): Record<string, unknown>[] {
  return lines.map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((record) => record.Event === 'view_opened');
}

describe('view-open beacon', () => {
  beforeEach(() => resetViewTelemetryBudgetsForTest());

  it('accepts only view ids and route patterns, never concrete ids or paths', () => {
    for (const route of ['/', '/tasks', '/sponsors/deals/:dealId', '/marketing/plans/:planId/goals/:goalRef', '/content/review']) {
      assert.ok(isViewRoute(route), route);
    }
    for (const route of ['', 'tasks', '/Tasks', '/sponsors/deals/0b9d2c1e 6f43', '/a?x=1', '/a/b/c/d/e/f/g', '/docs/some.md', '//', `/${'a'.repeat(50)}`, 42]) {
      assert.ok(!isViewRoute(route), String(route));
    }
    for (const view of ['tasks', 'operating-model', 'content']) assert.ok(isViewName(view), view);
    for (const view of ['', 'Tasks', 'a b', 'x'.repeat(40), null]) assert.ok(!isViewName(view), String(view));
  });

  it('writes one dimensionless ViewOpened record with the caller actor', async () => {
    const captured = captureStdout();
    let status = 0;
    try {
      const response = await withApiRequestTelemetry(viewEvent({ view: 'sponsors', route: '/sponsors/deals/:dealId' }), {}, async () => {
        recordRequestActor('browser');
        return handleViewTelemetryRoute(viewEvent({ view: 'sponsors', route: '/sponsors/deals/:dealId' }), 1_800_000_000_000);
      }, { emit: () => {}, coldStart: false });
      status = response.statusCode;
    } finally {
      captured.restore();
    }
    assert.strictEqual(status, 200);
    const records = viewRecords(captured.lines);
    assert.strictEqual(records.length, 1);
    const [record] = records;
    assert.deepStrictEqual((record._aws as { CloudWatchMetrics: unknown }).CloudWatchMetrics, [{
      Namespace: API_TELEMETRY_NAMESPACE,
      Dimensions: [[]],
      Metrics: [{ Name: 'ViewOpened', Unit: 'Count' }],
    }]);
    assert.strictEqual(record.View, 'sponsors');
    assert.strictEqual(record.Route, '/sponsors/deals/:dealId');
    assert.strictEqual(record.Actor, 'browser');
    assert.strictEqual(record.ViewOpened, 1);
    assert.ok(!JSON.stringify(record).includes('user-1'));
  });

  it('refuses anonymous callers, bad bodies, bad routes and other methods without writing', () => {
    const captured = captureStdout();
    const statuses: number[] = [];
    try {
      statuses.push(handleViewTelemetryRoute(viewEvent({ view: 'tasks', route: '/tasks' }, {})).statusCode);
      statuses.push(handleViewTelemetryRoute(viewEvent('not json')).statusCode);
      statuses.push(handleViewTelemetryRoute(viewEvent([1])).statusCode);
      statuses.push(handleViewTelemetryRoute(viewEvent({ view: 'tasks', route: '/sponsors/deals/real-deal-id 1' })).statusCode);
      statuses.push(handleViewTelemetryRoute({ ...viewEvent({}), httpMethod: 'GET' }).statusCode);
    } finally {
      captured.restore();
    }
    assert.deepStrictEqual(statuses, [401, 400, 400, 400, 405]);
    assert.deepStrictEqual(viewRecords(captured.lines), []);
  });

  it('rate-limits each identity per Lambda instance', () => {
    const captured = captureStdout();
    const statuses: number[] = [];
    try {
      for (let i = 0; i < 121; i += 1) {
        statuses.push(handleViewTelemetryRoute(viewEvent({ view: 'tasks', route: '/tasks' }), 1_000).statusCode);
      }
      statuses.push(handleViewTelemetryRoute(viewEvent({ view: 'tasks', route: '/tasks' }, { 'x-user-id': 'user-2' }), 1_000).statusCode);
      statuses.push(handleViewTelemetryRoute(viewEvent({ view: 'tasks', route: '/tasks' }), 61_001).statusCode);
    } finally {
      captured.restore();
    }
    assert.strictEqual(statuses.filter((status) => status === 200).length, 122);
    assert.strictEqual(statuses[120], 429);
    assert.strictEqual(viewRecords(captured.lines).length, 122);
  });
});

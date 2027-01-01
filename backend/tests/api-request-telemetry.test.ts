import { randomUUID } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';

import {
  API_TELEMETRY_NAMESPACE,
  apiRequestMethod,
  apiStatusClass,
  classifyApiFeature,
  API_FEATURE_VALUES,
  apiTokenActor,
  currentRequestActor,
  emitApiRequestMetrics,
  isApiActor,
  recordRequestActor,
  serviceActor,
} from '../src/apiRequestTelemetry';
import { DOCS_ROUTE_PREFIXES } from '../src/docs/contentApi';
import { handler, withApiRequestTelemetry } from '../src/handler';
import { setDeploymentTemplateLoaderForTest } from '../src/deploymentSeeds';
import { parseAuthoredTemplateFiles } from '../src/templates/authoredTemplates';
import { sanitizeJsonResponse } from '../src/responsePrivacy';
import type { ApiErrorClass, ApiRequestMetricInput } from '../src/apiRequestTelemetry';
import type { LambdaEvent, LambdaResponse } from '../src/types';
import { useTestDatabase } from './helpers/db';
import { stopLocal } from '../scripts/local-dynamodb';

const CONTEXT = { awsRequestId: 'lambda-request-id-209' };

type CapturedConsole = { lines: string[]; restore(): void };

/** Captures console lines and the raw stdout lines EMF records are written as. */
function captureConsoleLog(): CapturedConsole {
  const lines: string[] = [];
  const original = console.log;
  const originalWrite = process.stdout.write;
  console.log = (...values: unknown[]) => {
    lines.push(values.map(String).join(' '));
  };
  process.stdout.write = ((chunk: unknown) => {
    lines.push(...String(chunk).split('\n').filter(Boolean));
    return true;
  }) as typeof process.stdout.write;
  return {
    lines,
    restore() {
      console.log = original;
      process.stdout.write = originalWrite;
    },
  };
}

function jsonRecords(lines: string[]): Record<string, unknown>[] {
  return lines.flatMap((line) => {
    try {
      const value = JSON.parse(line) as unknown;
      return value !== null && typeof value === 'object'
        ? [value as Record<string, unknown>]
        : [];
    } catch {
      return [];
    }
  });
}

function portalRecords(lines: string[]): Record<string, unknown>[] {
  return jsonRecords(lines).filter((record) => {
    const aws = record._aws as {
      CloudWatchMetrics?: Array<{ Namespace?: unknown }>;
    } | undefined;
    return aws?.CloudWatchMetrics?.[0]?.Namespace === API_TELEMETRY_NAMESPACE;
  });
}

function httpEvent(overrides: Partial<LambdaEvent> = {}): LambdaEvent {
  return {
    httpMethod: 'GET',
    path: '/api/health',
    headers: {},
    body: null,
    isBase64Encoded: false,
    queryStringParameters: null,
    ...overrides,
  };
}

function jsonResponse(statusCode: number, body: unknown): LambdaResponse {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

const OPERATIONAL_API_ROUTES: ReadonlyArray<readonly [path: string, feature: string]> = [
  ['/api', 'other'],
  ['/api/artifacts', 'artifacts'],
  ['/api/auth', 'auth'],
  ['/api/bookkeeping', 'bookkeeping'],
  ['/api/cards', 'cards'],
  ['/api/cron', 'cron'],
  ['/api/files', 'files'],
  ['/api/health', 'health'],
  ['/api/me', 'me'],
  ['/api/newsletter-issues', 'newsletter-issues'],
  ['/api/recurring', 'recurring'],
  ['/api/contracts/example-id/signing', 'contracts'],
  ['/api/sponsor-crm', 'sponsor-crm'],
  ['/api/tasks', 'tasks'],
  ['/api/team-members', 'team-members'],
  ['/api/templates', 'templates'],
  ['/api/users', 'users'],
  ['/api/v1/intake/email-documents', 'intake-email-documents'],
  ['/api/calendar-items', 'calendar-items'],
  ['/api/podcast-episodes', 'podcast-episodes'],
];

type MetricCollector = ApiRequestMetricInput[] & {
  emit(input: ApiRequestMetricInput): void;
};

function collector(): MetricCollector {
  const metrics: ApiRequestMetricInput[] = [];
  return Object.assign(metrics, {
    emit(input: ApiRequestMetricInput) {
      metrics.push(input);
    },
  });
}

function assertEmfRecord(
  record: Record<string, unknown>,
  expected: Pick<ApiRequestMetricInput, 'feature' | 'method' | 'statusCode'> & {
    actor?: string;
    requestId?: string;
    coldStart?: boolean;
    errorClass?: ApiErrorClass;
  }
): void {
  const aws = record._aws as {
    Timestamp: unknown;
    CloudWatchMetrics: Array<{
      Namespace: unknown;
      Dimensions: unknown;
      Metrics: Array<{ Name: unknown; Unit: unknown }>;
    }>;
  };
  const expectedKeys = [
    '_aws',
    'Actor',
    'ColdStart',
    'Event',
    'Feature',
    'HandledApiFailures',
    'Method',
    'RequestCount',
    'RequestDurationMs',
    'RequestId',
    'StatusClass',
  ];
  if (expected.errorClass) expectedKeys.push('ErrorClass');

  assert.deepStrictEqual(Object.keys(record).sort(), expectedKeys.sort());
  assert.strictEqual(aws.CloudWatchMetrics.length, 1);
  assert.strictEqual(aws.CloudWatchMetrics[0].Namespace, API_TELEMETRY_NAMESPACE);
  assert.deepStrictEqual(
    aws.CloudWatchMetrics[0].Dimensions,
    [['StatusClass']]
  );
  assert.deepStrictEqual(aws.CloudWatchMetrics[0].Metrics, [
    { Name: 'RequestCount', Unit: 'Count' },
    { Name: 'RequestDurationMs', Unit: 'Milliseconds' },
    { Name: 'HandledApiFailures', Unit: 'Count' },
  ]);
  assert.strictEqual(Number.isSafeInteger(aws.Timestamp), true);
  assert.strictEqual(record.Event, 'api_request');
  assert.strictEqual(record.Feature, expected.feature);
  assert.strictEqual(record.Actor, expected.actor ?? 'anonymous');
  assert.strictEqual(record.Method, expected.method);
  assert.strictEqual(record.StatusClass, apiStatusClass(expected.statusCode));
  assert.strictEqual(record.RequestCount, 1);
  assert.strictEqual(record.HandledApiFailures, expected.statusCode >= 500 ? 1 : 0);
  assert.strictEqual(typeof record.RequestDurationMs, 'number');
  assert.ok(record.RequestDurationMs >= 0);
  assert.strictEqual(typeof record.ColdStart, 'boolean');
  assert.strictEqual(typeof record.RequestId, 'string');
  if (expected.requestId !== undefined) {
    assert.strictEqual(record.RequestId, expected.requestId);
  }
  if (expected.coldStart !== undefined) {
    assert.strictEqual(record.ColdStart, expected.coldStart);
  }
  if (expected.errorClass !== undefined) {
    assert.strictEqual(record.ErrorClass, expected.errorClass);
  } else {
    assert.strictEqual(Object.hasOwn(record, 'ErrorClass'), false);
  }
}

/** Server-Timing carries each call's own measured duration, so two calls never match on it. */
function withoutTiming(response: LambdaResponse): LambdaResponse {
  const { 'Server-Timing': _timing, ...headers } = response.headers || {};
  return { ...response, headers };
}

describe('portal API request telemetry', () => {
  before(async () => {
    await useTestDatabase();
  });

  after(async () => {
    await stopLocal();
  });

  it('emits one bounded success record and keeps non-error JSON unchanged', async () => {
    const captured = captureConsoleLog();
    let response: LambdaResponse | undefined;
    try {
      response = await handler(httpEvent({
        queryStringParameters: { secret: 'query-secret-marker-209' },
        headers: {
          cookie: 'session=cookie-secret-marker-209',
          'x-amzn-trace-id': 'client-trace-marker-209',
          'x-request-id': 'untrusted-client-id-209',
        },
      }), CONTEXT);
    } finally {
      captured.restore();
    }

    assert.strictEqual(response?.statusCode, 200);
    assert.strictEqual(response.body, '{"status":"ok"}');
    assert.strictEqual(response.headers!['x-dataops-request-id'], CONTEXT.awsRequestId);
    assert.strictEqual(JSON.parse(response.body).requestId, undefined);

    const records = portalRecords(captured.lines);
    assert.strictEqual(records.length, 1);
    assertEmfRecord(records[0], {
      feature: 'health',
      method: 'GET',
      statusCode: 200,
      requestId: CONTEXT.awsRequestId,
      coldStart: true,
    });
    assert.ok(!JSON.stringify(records).includes('query-secret-marker-209'));
    assert.ok(!JSON.stringify(records).includes('cookie-secret-marker-209'));
    assert.ok(!JSON.stringify(records).includes('client-trace-marker-209'));
  });

  it('classifies equivalent API Gateway and Function URL route-caught 500s identically', async () => {
    const previousSecret = process.env.EMAIL_DOCUMENT_INTAKE_SECRET;
    delete process.env.EMAIL_DOCUMENT_INTAKE_SECRET;
    const previousSecretName = process.env.EMAIL_DOCUMENT_INTAKE_SECRET_NAME;
    delete process.env.EMAIL_DOCUMENT_INTAKE_SECRET_NAME;
    const common = {
      body: '{"payload":"payload-secret-marker-209","documentName":"document-name-secret-209"}',
      headers: {
        authorization: 'Bearer bearer-secret-marker-209',
        cookie: 'session=cookie-secret-marker-209',
        'x-amzn-trace-id': 'client-trace-marker-209',
        'x-request-id': 'another-client-id-209',
      },
      queryStringParameters: { secret: 'query-secret-marker-209' },
    };
    const apiGateway = httpEvent({
      httpMethod: 'POST',
      path: '/api/v1/intake/email-documents',
      ...common,
    });
    const functionUrl = {
      requestContext: { http: { method: 'POST', path: '/api/v1/intake/email-documents' } },
      rawPath: '/api/v1/intake/email-documents',
      ...common,
    };

    try {
      const apiCapture = captureConsoleLog();
      let apiResponse: LambdaResponse | undefined;
      try {
        apiResponse = await handler(apiGateway, CONTEXT);
      } finally {
        apiCapture.restore();
      }

      const urlCapture = captureConsoleLog();
      let urlResponse: LambdaResponse | undefined;
      try {
        urlResponse = await handler(functionUrl, CONTEXT);
      } finally {
        urlCapture.restore();
      }

      const apiRecords = portalRecords(apiCapture.lines);
      const urlRecords = portalRecords(urlCapture.lines);
      assert.strictEqual(apiRecords.length, 1);
      assert.strictEqual(urlRecords.length, 1);
      for (const record of [...apiRecords, ...urlRecords]) {
        assertEmfRecord(record, {
          feature: 'intake-email-documents',
          actor: 'service:email-intake',
          method: 'POST',
          statusCode: 503,
          requestId: CONTEXT.awsRequestId,
          errorClass: 'route_handled',
        });
        assert.strictEqual(typeof record.ColdStart, 'boolean');
      }
      for (const key of ['Feature', 'Actor', 'Method', 'StatusClass', 'RequestId', 'ErrorClass']) {
        assert.strictEqual(urlRecords[0][key], apiRecords[0][key]);
      }

      for (const response of [apiResponse!, urlResponse!]) {
        assert.strictEqual(response.statusCode, 503);
        assert.strictEqual(response.headers!['x-dataops-request-id'], CONTEXT.awsRequestId);
        assert.deepStrictEqual(JSON.parse(response.body), {
          status: 'configuration-error',
          error: {
            code: 'authentication-not-configured',
            message: 'Email document authentication is not configured',
          },
          requestId: CONTEXT.awsRequestId,
        });
      }

      const telemetry = JSON.stringify([...apiRecords, ...urlRecords]);
      for (const forbidden of [
        'bearer-secret-marker-209',
        'cookie-secret-marker-209',
        'payload-secret-marker-209',
        'document-name-secret-209',
        'query-secret-marker-209',
        'client-trace-marker-209',
      ]) {
        assert.ok(!telemetry.includes(forbidden));
      }
    } finally {
      if (previousSecret === undefined) delete process.env.EMAIL_DOCUMENT_INTAKE_SECRET;
      else process.env.EMAIL_DOCUMENT_INTAKE_SECRET = previousSecret;
      if (previousSecretName === undefined) delete process.env.EMAIL_DOCUMENT_INTAKE_SECRET_NAME;
      else process.env.EMAIL_DOCUMENT_INTAKE_SECRET_NAME = previousSecretName;
    }
  });

  it('sanitizes and labels an exception that escapes the HTTP boundary', async () => {
    const metrics = collector();
    let reads = 0;
    const clock = () => (reads++ === 0 ? 100 : 137.25);
    const longError = `${'raw-error-text-'.repeat(100)}209`;
    const response = await withApiRequestTelemetry(
      httpEvent({ httpMethod: 'PUT', path: '/api/users/private-user-209' }),
      CONTEXT,
      async () => {
        throw new Error(longError);
      },
      {
        monotonicClock: clock,
        wallClock: () => 123456789,
        emit: metrics.emit,
        coldStart: false,
      }
    );

    assert.strictEqual(response.statusCode, 500);
    assert.deepStrictEqual(JSON.parse(response.body), {
      error: 'Internal server error',
      requestId: CONTEXT.awsRequestId,
    });
    assert.strictEqual(metrics.length, 1);
    assert.strictEqual(metrics[0].errorClass, 'unhandled_exception');
    assert.strictEqual(metrics[0].durationMs, 37.25);
    assert.strictEqual(metrics[0].timestamp, 123456789);
    assert.strictEqual(metrics[0].feature, 'users');
    assert.ok(!JSON.stringify(metrics).includes(longError));
    assert.ok(!JSON.stringify(metrics).includes('private-user-209'));
  });

  it('maps representative statuses while injecting duration and timestamp clocks', async () => {
    const cases = [
      { statusCode: 201, errorClass: undefined },
      { statusCode: 302, errorClass: undefined },
      { statusCode: 404, errorClass: undefined },
      { statusCode: 500, errorClass: 'route_handled' },
    ] as const;

    for (const expected of cases) {
      const metrics = collector();
      let reads = 0;
      const response = await withApiRequestTelemetry(
        httpEvent({ path: '/api/tasks/task-outcome-209' }),
        CONTEXT,
        async () => jsonResponse(expected.statusCode, { outcome: expected.statusCode }),
        {
          monotonicClock: () => (reads++ === 0 ? 20 : 63.5),
          wallClock: () => 42_000_000,
          emit: metrics.emit,
          coldStart: false,
        }
      );

      assert.strictEqual(response.statusCode, expected.statusCode);
      assert.strictEqual(metrics.length, 1);
      assert.strictEqual(metrics[0].feature, 'tasks');
      assert.strictEqual(metrics[0].statusCode, expected.statusCode);
      assert.strictEqual(metrics[0].durationMs, 43.5);
      assert.strictEqual(metrics[0].timestamp, 42_000_000);
      assert.strictEqual(metrics[0].errorClass, expected.errorClass);
    }
  });

  it('emits one structurally valid record with clamped duration and injected timestamp', () => {
    const captured = captureConsoleLog();
    try {
      emitApiRequestMetrics({
        feature: 'other',
        actor: 'anonymous',
        method: 'OTHER',
        statusCode: 204,
        durationMs: -12,
        requestId: randomUUID(),
        coldStart: false,
        timestamp: 123456789,
      });
    } finally {
      captured.restore();
    }

    const records = portalRecords(captured.lines);
    assert.strictEqual(records.length, 1);
    assertEmfRecord(records[0], {
      feature: 'other',
      method: 'OTHER',
      statusCode: 204,
    });
    assert.strictEqual((records[0]._aws as { Timestamp: number }).Timestamp, 123456789);
    assert.strictEqual(records[0].RequestDurationMs, 0);
  });

  it('maps parameterized paths to the closed feature table', () => {
    const cases: Array<[string, string]> = [
      ['/api/health', 'health'],
      ['/api/team-members/member-one', 'team-members'],
      ['/api/tasks/task-one/actions/complete', 'tasks'],
      ['/api/cards/card-two', 'cards'],
      ['/api/cron/run', 'cron'],
      ['/api/v1/intake/email-documents', 'intake-email-documents'],
      ['/api/v1/intake/leads', 'intake-leads'],
      ['/api/v1/queue/items', 'queue-intake'],
      ['/api/v1/unknown/thing', 'other'],
      ['/api/sponsor-crm/deals/booking-sixteen/communications', 'sponsor-crm/deals'],
      ['/api/sponsor-crm/booking-sixteen', 'sponsor-crm'],
      ['/api/bookkeeping/invoices/abc', 'bookkeeping/invoices'],
      ['/api/bookkeeping/entry-fifteen', 'bookkeeping'],
      ['/api/finance/summary?year=2026', 'finance/summary'],
      ['/api/marketing/plans/p1', 'other'],
      ['/api/promotion', 'promotion'],
      ['/api/plans/p1', 'plans'],
      ['/api/metrics', 'metrics'],
      ['/api/content-queue/items', 'content-queue'],
      ['/api/telemetry/view', 'telemetry'],
      ['/api/mailing-exports/export-seventeen', 'other'],
      ['/docs/document-name-secret-209.md', 'docs'],
      ['/search', 'search'],
      ['/knowledge/validation/abc', 'knowledge'],
      ['/content/images/image-eighteen.png', 'content'],
      ['/login', 'sign-in'],
      ['/', 'frontend'],
      ['/work/operator-dashboard', 'frontend'],
      ['/work/api/tasks', 'frontend'],
      ['/favicon.ico', 'frontend'],
      ['/api', 'other'],
      [undefined as unknown as string, 'frontend'],
    ];
    for (const [path, feature] of cases) {
      assert.strictEqual(classifyApiFeature(path), feature, String(path));
      assert.ok(API_FEATURE_VALUES.has(feature), feature);
    }
  });

  it('maps every operational API route and docs route prefix to a feature', () => {
    for (const [path, feature] of OPERATIONAL_API_ROUTES) {
      assert.strictEqual(classifyApiFeature(path), feature, path);
    }
    for (const prefix of DOCS_ROUTE_PREFIXES) {
      assert.notStrictEqual(classifyApiFeature(`${prefix}/x`), 'frontend', prefix);
    }
  });

  it('classifies actors by credential channel and bounds named actors', () => {
    assert.strictEqual(apiTokenActor('Mira hub agent'), 'token:mira-hub-agent');
    assert.strictEqual(apiTokenActor('  Orin / ops!! '), 'token:orin-ops');
    assert.strictEqual(apiTokenActor(''), 'token:unlabelled');
    assert.strictEqual(apiTokenActor(undefined), 'token:unlabelled');
    assert.ok(apiTokenActor('x'.repeat(200)).length <= 'token:'.length + 40);
    assert.strictEqual(serviceActor('dataops-automation-service'), 'service:dataops-automation-service');
    for (const actor of ['browser', 'portal-proxy', 'cli', 'mcp', 'anonymous', 'token:mira', 'service:email-intake']) {
      assert.ok(isApiActor(actor), actor);
    }
    for (const actor of ['user-123', 'someone@example.com', 'token:', 'token:Mira', 'service:a b', '']) {
      assert.ok(!isApiActor(actor), actor);
    }
  });

  it('records the actor set by the auth layer and defaults to anonymous', async () => {
    const metrics = collector();
    await withApiRequestTelemetry(httpEvent({ path: '/api/tasks' }), CONTEXT, async () => {
      recordRequestActor('token:mira-hub');
      recordRequestActor('not an actor');
      return jsonResponse(200, {});
    }, { emit: metrics.emit, coldStart: false });
    await withApiRequestTelemetry(httpEvent({ path: '/api/tasks' }), CONTEXT, async () => jsonResponse(200, {}),
      { emit: metrics.emit, coldStart: false });
    assert.deepStrictEqual(metrics.map((metric) => metric.actor), ['token:mira-hub', 'anonymous']);
    assert.strictEqual(currentRequestActor(), 'anonymous');
  });

  it('correlates representative API routes through both HTTP shapes and docs modes', async () => {
    const saved: Record<string, string | undefined> = {};
    for (const key of [
      'DATAOPS_DOCS_DOMAIN',
      'WORK_ENGINE_AUTH_MODE',
      'AUTH_BASE_URL',
      'AUTH_ISSUER',
      'AUTH_JWKS_URL',
      'AUTH_CLIENT_ID',
      'AUTH_CALLBACK_URL',
      'AUTH_LOGOUT_URL',
    ]) {
      saved[key] = process.env[key];
      delete process.env[key];
    }

    const invokeApiRoute = async (
      path: string,
      shape: 'api-gateway' | 'function-url'
    ): Promise<{ response: LambdaResponse; records: Record<string, unknown>[] }> => {
      const captured = captureConsoleLog();
      try {
        const event = shape === 'api-gateway'
          ? httpEvent({ path })
          : {
              requestContext: { http: { method: 'GET', path } },
              rawPath: path,
              headers: {},
              body: null,
              isBase64Encoded: false,
              queryStringParameters: null,
            };
        const response = await handler(event, CONTEXT) as LambdaResponse;
        return { response, records: portalRecords(captured.lines) };
      } finally {
        captured.restore();
      }
    };

    try {
      const cases = [
        { path: '/api/health', feature: 'health', statusCode: 200 },
        { path: '/api/tasks/task-telemetry-missing-209', feature: 'tasks', statusCode: 404 },
      ] as const;

      for (const docsEnabled of [false, true]) {
        process.env.DATAOPS_DOCS_DOMAIN = docsEnabled ? '1' : '0';
        for (const expected of cases) {
          const apiGateway = await invokeApiRoute(expected.path, 'api-gateway');
          const functionUrl = await invokeApiRoute(expected.path, 'function-url');

          for (const invocation of [apiGateway, functionUrl]) {
            assert.strictEqual(invocation.response.statusCode, expected.statusCode);
            assert.strictEqual(
              invocation.response.headers!['x-dataops-request-id'],
              CONTEXT.awsRequestId
            );
            if (expected.statusCode < 500) {
              assert.strictEqual(JSON.parse(invocation.response.body).requestId, undefined);
            }
            assert.strictEqual(invocation.records.length, 1);
            assertEmfRecord(invocation.records[0], {
              feature: expected.feature,
              method: 'GET',
              statusCode: expected.statusCode,
              requestId: CONTEXT.awsRequestId,
            });
          }

          for (const key of ['Feature', 'Actor', 'Method', 'StatusClass', 'RequestId']) {
            assert.strictEqual(functionUrl.records[0][key], apiGateway.records[0][key]);
          }
        }
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('bounds methods and status classes to their allowlists', () => {
    assert.strictEqual(apiRequestMethod('get'), 'GET');
    assert.strictEqual(apiRequestMethod(' post '), 'POST');
    assert.strictEqual(apiRequestMethod(undefined), 'GET');
    assert.strictEqual(apiRequestMethod('TRACE'), 'OTHER');
    assert.deepStrictEqual(
      [199, 201, 299, 302, 399, 404, 499, 500, 599, 601].map(apiStatusClass),
      ['2xx', '2xx', '2xx', '3xx', '3xx', '4xx', '4xx', '5xx', '5xx', '2xx']
    );
  });

  it('keeps payloads, identities, and storage locations out of telemetry', async () => {
    const metrics = collector();
    const event = httpEvent({
      path: '/api/tasks/task-id-private-209',
      headers: {
        authorization: 'Bearer bearer-secret-marker-209',
        cookie: 'session=cookie-secret-marker-209',
      },
      body: '{"payload":"payload-secret-marker-209"}',
      queryStringParameters: { secret: 'query-secret-marker-209' },
    });
    const response = await withApiRequestTelemetry(
      event,
      CONTEXT,
      async () => sanitizeJsonResponse(jsonResponse(200, {
        storageUri: 's3://private-bucket/private-object-marker-209',
      })),
      { emit: metrics.emit, coldStart: false }
    );

    assert.ok(!response.body.includes('private-object-marker-209'));
    assert.strictEqual(metrics.length, 1);
    assert.strictEqual(metrics[0].feature, 'tasks');
    const telemetry = JSON.stringify(metrics);
    for (const forbidden of [
      'task-id-private-209',
      'bearer-secret-marker-209',
      'cookie-secret-marker-209',
      'payload-secret-marker-209',
      'query-secret-marker-209',
      'private-bucket',
      'private-object-marker-209',
    ]) {
      assert.ok(!telemetry.includes(forbidden));
    }
  });

  it('contains injected telemetry faults and preserves the response contract', async () => {
    const sanitizedResponse = sanitizeJsonResponse(jsonResponse(200, {
      storageUri: 's3://private-bucket/private-object-marker-209',
    }));
    const healthyCollector = collector();
    const healthy = await withApiRequestTelemetry(
      httpEvent(),
      CONTEXT,
      async () => sanitizedResponse,
      { emit: healthyCollector.emit, coldStart: false }
    );
    const faultyCalls: ApiRequestMetricInput[] = [];
    const faulty = await withApiRequestTelemetry(
      httpEvent(),
      CONTEXT,
      async () => sanitizedResponse,
      {
        coldStart: false,
        emit(input) {
          faultyCalls.push(input);
          throw new Error('injected telemetry failure');
        },
      }
    );
    assert.match(healthy.headers!['Server-Timing'], /^total;dur=\d+\.\d$/);
    assert.deepStrictEqual(withoutTiming(faulty), withoutTiming(healthy));
    assert.ok(!healthy.body.includes('private-object-marker-209'));

    const failingOperation = async (): Promise<LambdaResponse> => {
      throw new Error('long raw-error-text-209'.repeat(20));
    };
    const failingHealthy = await withApiRequestTelemetry(
      httpEvent(), CONTEXT, failingOperation,
      { emit: collector().emit, coldStart: false }
    );
    const failingFaulty = await withApiRequestTelemetry(
      httpEvent(), CONTEXT, failingOperation,
      {
        coldStart: false,
        emit() { throw new Error('injected telemetry failure'); },
      }
    );
    assert.deepStrictEqual(withoutTiming(failingFaulty), withoutTiming(failingHealthy));
  });

  it('contains a failing correlation write without replacing the business response', async () => {
    const metrics = collector();
    const healthy = sanitizeJsonResponse(jsonResponse(200, {
      storageUri: 's3://private-bucket/private-correlation-marker-209',
    }));
    let correlationHeaderReads = 0;
    const faulty = await withApiRequestTelemetry(
      httpEvent(),
      CONTEXT,
      async () => ({
        ...healthy,
        get headers() {
          correlationHeaderReads += 1;
          if (correlationHeaderReads === 1) {
            throw new Error('injected correlation failure');
          }
          return healthy.headers;
        },
      }),
      { emit: metrics.emit, coldStart: false }
    );

    assert.strictEqual(correlationHeaderReads, 1);
    assert.strictEqual(faulty.statusCode, 200);
    assert.strictEqual(faulty.body, healthy.body);
    assert.strictEqual(faulty.headers, healthy.headers);
    assert.ok(!healthy.body.includes('private-correlation-marker-209'));
    assert.strictEqual(metrics.length, 1);
    assert.strictEqual(metrics[0].statusCode, 200);
  });

  it('contains a failing injected monotonic clock', async () => {
    const metrics = collector();
    const response = await withApiRequestTelemetry(
      httpEvent({ path: '/api/cards/card-clock-209' }),
      CONTEXT,
      async () => jsonResponse(201, { status: 'created' }),
      {
        emit: metrics.emit,
        coldStart: false,
        monotonicClock() {
          throw new Error('injected clock failure');
        },
      }
    );

    assert.strictEqual(response.statusCode, 201);
    assert.deepStrictEqual(JSON.parse(response.body), { status: 'created' });
    assert.strictEqual(metrics.length, 1);
    assert.strictEqual(metrics[0].durationMs, 0);
  });

  it('emits from the real clock when an injected wall clock fails', async () => {
    const captured = captureConsoleLog();
    try {
      await withApiRequestTelemetry(
        httpEvent({ path: '/api/templates/template-clock-209' }),
        CONTEXT,
        async () => jsonResponse(200, { status: 'ok' }),
        {
          coldStart: false,
          monotonicClock: () => 10,
          wallClock() {
            throw new Error('injected wall-clock failure');
          },
        }
      );
    } finally {
      captured.restore();
    }

    const records = portalRecords(captured.lines);
    assert.strictEqual(records.length, 1);
    assertEmfRecord(records[0], {
      feature: 'templates',
      method: 'GET',
      statusCode: 200,
      requestId: CONTEXT.awsRequestId,
    });
    assert.ok((records[0]._aws as { Timestamp: number }).Timestamp > 1_000_000_000_000);
  });

  it('correlates every response but adds a body ID only to JSON 5xx contracts', async () => {
    const metrics = collector();
    const invoke = (
      response: LambdaResponse,
      event: Partial<LambdaEvent> = {}
    ) => withApiRequestTelemetry(httpEvent(event), CONTEXT, async () => response, {
      emit: metrics.emit,
      coldStart: false,
    });

    const accepted = await invoke(jsonResponse(202, { status: 'accepted' }));
    assert.ok(accepted.headers!['x-dataops-request-id']);
    assert.strictEqual(JSON.parse(accepted.body).requestId, undefined);

    const replacedLegacyCasing = await invoke({
      statusCode: 200,
      headers: { 'X-DataOps-Request-ID': 'untrusted-response-id' },
      body: '',
    });
    assert.deepStrictEqual(
      Object.keys(replacedLegacyCasing.headers || {}),
      ['x-dataops-request-id', 'Server-Timing']
    );
    assert.strictEqual(
      replacedLegacyCasing.headers!['x-dataops-request-id'],
      CONTEXT.awsRequestId
    );

    const nonJson = await invoke({
      statusCode: 503,
      headers: { 'Content-Type': 'text/plain' },
      body: '{"private":"private-error-page-209"}',
    }, { path: '/api/v1/intake/email-documents', httpMethod: 'POST' });
    assert.strictEqual(nonJson.headers!['x-dataops-request-id'], CONTEXT.awsRequestId);
    assert.strictEqual(nonJson.body, '{"private":"private-error-page-209"}');

    const undeclaredJson = await invoke({
      statusCode: 503,
      headers: {},
      body: '{"error":"legacy-json-contract"}',
    }, { path: '/api/v1/intake/email-documents', httpMethod: 'POST' });
    assert.strictEqual(undeclaredJson.headers!['x-dataops-request-id'], CONTEXT.awsRequestId);
    assert.strictEqual(JSON.parse(undeclaredJson.body).requestId, CONTEXT.awsRequestId);
    assert.strictEqual(metrics.filter((metric) => metric.statusCode >= 500).length, 2);
  });

  it('falls back to a UUID when Lambda context is absent or unsafe', async () => {
    for (const context of [undefined, null, {}, { awsRequestId: 42 }]) {
      const metrics = collector();
      const response = await withApiRequestTelemetry(
        httpEvent(),
        context,
        async () => jsonResponse(204, ''),
        { emit: metrics.emit, coldStart: false }
      );
      const requestId = response.headers!['x-dataops-request-id'];
      assert.doesNotMatch(requestId, /[^0-9a-f-]/i);
      assert.strictEqual(requestId.split('-').length, 5);
      assert.strictEqual(metrics[0].requestId, requestId);
    }
  });

  it('does not emit portal API metrics for non-API invocation kinds', async () => {
    setDeploymentTemplateLoaderForTest(async () => parseAuthoredTemplateFiles([{
      path: 'workflow-templates/telemetry-isolation.yaml',
      revision: 'revision-209',
      content: [
        'type: telemetry-isolation',
        'name: Telemetry isolation',
        'trigger:',
        '  mode: manual',
        'tasks:',
        '  - id: first',
        '    name: Isolation task',
        '    schedule:',
        '      offset_days: 0',
        '',
      ].join('\n'),
    }]));
    const captures: CapturedConsole[] = [];
    const invokeNonApi = async (event: unknown): Promise<unknown> => {
      const captured = captureConsoleLog();
      captures.push(captured);
      try {
        return await handler(event as Record<string, unknown>);
      } finally {
        captured.restore();
      }
    };

    try {
      const seed = await invokeNonApi({
        source: 'dataops.deploy',
        'detail-type': 'Runtime Seed',
        detail: { dataopsAction: 'sync-runtime-seeds' },
      });
      const deployment = await invokeNonApi({
        source: 'dataops.deploy',
        'detail-type': 'Unknown Control',
      });
      const scheduled = await invokeNonApi({
        source: 'aws.events',
        'detail-type': 'Scheduled Event',
        detail: {},
      });
      const workerOnly = await invokeNonApi({ Records: [] });
      const rawPathOnly = await invokeNonApi({ rawPath: '/api/health' });

      assert.ok(typeof seed === 'object' && seed !== null && 'statusCode' in seed);
      assert.strictEqual((seed as LambdaResponse).statusCode, 200);
      assert.strictEqual((deployment as LambdaResponse).statusCode, 400);
      assert.strictEqual((deployment as LambdaResponse).headers?.['x-dataops-request-id'], undefined);
      assert.ok(typeof scheduled === 'object' && scheduled !== null && 'created' in scheduled);
      assert.ok(workerOnly !== undefined);
      assert.ok(rawPathOnly !== undefined);
      assert.ok(captures.every((captured) => portalRecords(captured.lines).length === 0));
    } finally {
      setDeploymentTemplateLoaderForTest(null);
    }
  });
});

describe('slow API request log', () => {
  async function run(durationMs: number): Promise<Record<string, unknown>[]> {
    const lines: Record<string, unknown>[] = [];
    const warn = console.warn;
    console.warn = (line: string) => { lines.push(JSON.parse(line)); };
    try {
      let now = 0;
      await withApiRequestTelemetry(
        {
          httpMethod: 'GET',
          path: '/api/tasks/private-slug',
          headers: {},
          body: null,
          queryStringParameters: { owner: 'someone@example.com', 'secret-name': 'x' },
        },
        {},
        async () => ({ statusCode: 200, headers: {}, body: '{}' }),
        { monotonicClock: () => { const value = now; now = durationMs; return value; }, emit: () => {} },
      );
    } finally {
      console.warn = warn;
    }
    return lines;
  }

  it('names the route shape and parameter names of a slow request, never values', async () => {
    const [line, ...rest] = await run(1500);
    assert.equal(rest.length, 0);
    assert.equal(line.event, 'api_request_slow');
    assert.equal(line.route, '/api/tasks/:id');
    assert.deepEqual(line.params, ['owner']);
    assert.equal(line.durationMs, 1500);
    assert.match(String(line.timing), /^total;dur=/);
    assert.doesNotMatch(JSON.stringify(line), /private-slug|example\.com|secret-name/);
  });

  it('stays silent for a fast request', async () => {
    assert.deepEqual(await run(900), []);
  });
});

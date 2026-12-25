import { processSitePublish, resumeSitePublish } from './sitePublish/worker';
import { siteDispatchCardId } from './sitePublish/trigger';
import { runEventPreflight } from './livestream/preflight';
import { livestreamDispatchCardId, resumeLivestreamSync, syncCardLivestream } from './livestream/sync';
import { processGuestIntake, resumeGuestIntakes, pollGuestIntakeAcceptances } from './events/guestIntakeWorker';
import { renderBannerJob } from './banners/service';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { route } from './router';
import { getClient } from './db/client';
import { refreshEcbRates } from './finance/rates';
import { bookRateNeeds } from './finance/service';
import { runWithRequestTiming, serverTimingHeader } from './requestTiming';
import { withCrmReadSnapshot } from './db/sponsorCrm';
import { runCron } from './cron/runner';
import { drainEmailQueue } from './emailQueue/drain';
import { openTypefully } from './promotion/typefully';
import { runTypefullyReconcile } from './promotion/typefullySyncJob';
import { reconcileAutoDispatch } from './promotion/autoDispatch';
import { GUEST_REMINDER_AUTOMATION_ID, guestReminderSummary, runGuestReminders } from './guestReminders/run';
import { runNewsletterSendGates } from './newsletter/sendGateAlerts';
import { recordAutomationRun } from './automations/runs';
import { expireCalendarHolds } from './db/calendarHolds';
import { migrateContractDefinitions } from './sponsorContracts/migrateDefinitions';
import { purgeExpiredSigningDocuments } from './sponsorContracts/trashRetention';
import { writePortableExportArchive } from './export/archive';
import { backupConfigFromEnv, writeRawDynamoBackup } from './export/dynamoBackup';
import { checkDynamoPitrStatus, DEFAULT_ALERT_EMAIL, publishPitrGuardAlert } from './export/dynamoPitrCheck';
import type { PitrCheckResult } from './export/dynamoPitrCheck';
import { sanitizeJsonResponse } from './responsePrivacy';
import type { CronRunnerResult } from './cron/runner';
import type { LambdaEvent, LambdaResponse } from './types';
import {
  assertCanonicalDeploymentTemplateLoader,
  seedDeploymentRuntime,
} from './deploymentSeeds';
import {
  apiRequestMethod,
  classifyApiFeature,
  emitApiRequestMetrics,
  runWithRequestActorScope,
  safeApiRequestId,
} from './apiRequestTelemetry';
import type { ApiErrorClass, ApiRequestMetricEmitter } from './apiRequestTelemetry';
import {
  currentRequestError,
  logApiRequestFailure,
  runWithRequestErrorScope,
} from './requestErrorLog';

let client: DynamoDBDocumentClient | null = null;
let initialized = false;
let portalApiColdStart = true;

function consumePortalApiColdStart(): boolean {
  const value = portalApiColdStart;
  portalApiColdStart = false;
  return value;
}

interface HttpApiTelemetryOverrides {
  monotonicClock?: () => number;
  wallClock?: () => number;
  emit?: ApiRequestMetricEmitter;
  coldStart?: boolean;
}

async function ensureInitialized(): Promise<void> {
  if (!initialized) {
    client = await getClient();
    initialized = true;
  }
}

/** Run a scheduled job and record its outcome for the automations overview. */
async function recordedRun<T>(automationId: string, job: () => Promise<T>, summarize: (result: T) => string): Promise<T> {
  try {
    const result = await job();
    await recordAutomationRun(client!, automationId, { ok: true, summary: summarize(result) });
    return result;
  } catch (error) {
    await recordAutomationRun(client!, automationId, { ok: false, summary: `Failed: ${(error as Error)?.message || 'unknown error'}` });
    throw error;
  }
}

/**
 * Page the PITR guard through the shared operator SNS alarm topic
 * (`DYNAMO_PITR_ALERT_TOPIC_ARN`, which delivers to `dev@dtcdev.click` via
 * `AlarmNotifyFunction`). Every breaching daily run emails, so an unresolved
 * problem keeps paging. A fully-unreadable check pages too, mirroring
 * treat-missing-data-as-breaching behavior.
 */
async function alertPitrGuard(result: PitrCheckResult): Promise<void> {
  const breaching = result.disabledTables.length > 0 || result.unknownTables.length === result.tableCount;
  if (!breaching) return;
  const alertEmail = (process.env.DYNAMO_PITR_ALERT_EMAIL || DEFAULT_ALERT_EMAIL).trim() || DEFAULT_ALERT_EMAIL;
  const alertTopicArn = (process.env.DYNAMO_PITR_ALERT_TOPIC_ARN || '').trim();
  if (alertTopicArn && !process.env.DYNAMODB_ENDPOINT) {
    try {
      await publishPitrGuardAlert(result, { topicArn: alertTopicArn, alertEmail });
    } catch (error) {
      console.error(`Could not publish PITR guard alert to ${alertTopicArn}: ${(error as Error)?.message || 'unknown error'}`);
    }
  }
}

/**
 * Check if this is an EventBridge scheduled event.
 */
function isScheduledEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  const e = event as Record<string, unknown>;
  return (
    e.source === 'aws.events' ||
    e['detail-type'] === 'Scheduled Event'
  );
}

function isRuntimeSeedEvent(event: unknown): boolean {
  if (typeof event !== 'object' || event === null) return false;
  const raw = event as Record<string, unknown>;
  const detail = raw.detail as Record<string, unknown> | undefined;
  return raw.source === 'dataops.deploy'
    && raw['detail-type'] === 'Runtime Seed'
    && detail?.dataopsAction === 'sync-runtime-seeds';
}

function isDeploymentControlEvent(event: unknown): boolean {
  return typeof event === 'object'
    && event !== null
    && (event as Record<string, unknown>).source === 'dataops.deploy';
}

function isJsonBody(response: LambdaResponse): boolean {
  const contentType = Object.entries(response.headers || {})
    .find(([key]) => key.toLowerCase() === 'content-type')
    ?.[1] || '';
  const normalizedContentType = String(contentType).toLowerCase();
  if (normalizedContentType.includes('application/json')) return true;
  if (normalizedContentType || typeof response.body !== 'string') return false;
  try {
    const parsed = JSON.parse(response.body) as unknown;
    return Boolean(parsed)
      && typeof parsed === 'object'
      && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

function deleteHeaderCaseInsensitive(
  headers: Record<string, string>,
  name: string
): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) delete headers[key];
  }
}

function attachCorrelationId(response: LambdaResponse, requestId: string): LambdaResponse {
  const headers = { ...(response.headers || {}) };
  deleteHeaderCaseInsensitive(headers, 'x-dataops-request-id');
  let result = {
    ...response,
    headers: { ...headers, 'x-dataops-request-id': requestId },
  };

  if (result.statusCode >= 500 && result.statusCode < 600 && isJsonBody(result)) {
    try {
      const body = JSON.parse(result.body) as Record<string, unknown>;
      if (body && typeof body === 'object' && !Array.isArray(body)) {
        body.requestId = requestId;
        result = { ...result, body: JSON.stringify(body) };
      }
    } catch {
      // Leave an invalid JSON body unchanged rather than making it look valid.
    }
  }

  return result;
}

async function withApiRequestTelemetry(
  event: LambdaEvent,
  context: unknown,
  operation: () => Promise<LambdaResponse>,
  overrides: HttpApiTelemetryOverrides = {}
): Promise<LambdaResponse> {
  const monotonicClock = overrides.monotonicClock ?? performance.now.bind(performance);
  const wallClock = overrides.wallClock ?? Date.now;
  const emitMetric = overrides.emit ?? emitApiRequestMetrics;
  const coldStart = overrides.coldStart ?? consumePortalApiColdStart();
  const requestId = safeApiRequestId(context);
  let startedAt: number | null = null;
  try {
    startedAt = monotonicClock();
  } catch {
    // A faulty telemetry clock must not prevent the business route from running.
  }
  let errorClass: ApiErrorClass | undefined;
  let failure: unknown;

  let response: LambdaResponse;
  let actorScope!: ReturnType<typeof runWithRequestActorScope<LambdaResponse>>;
  const timingScope = runWithRequestTiming(async () => {
    actorScope = runWithRequestActorScope(() => runWithRequestErrorScope(async () => {
      try {
        return await operation();
      } finally {
        failure = currentRequestError();
      }
    }));
    return actorScope.result;
  });
  try {
    response = await timingScope.result;
  } catch (error) {
    errorClass = 'unhandled_exception';
    // The escaping failure is reported on the 5xx log line below; its raw
    // details stay out of the response.
    failure = error;
    response = sanitizeJsonResponse({
      statusCode: 500,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Internal server error' }),
    });
  }

  if (!errorClass && response.statusCode >= 500 && response.statusCode < 600) {
    errorClass = 'route_handled';
  }

  let correlatedResponse: LambdaResponse;
  try {
    correlatedResponse = attachCorrelationId(response, requestId);
    correlatedResponse.headers = { ...correlatedResponse.headers, 'Server-Timing': serverTimingHeader(timingScope.timing) };
  } catch {
    // Correlation must not replace an already privacy-sanitized business
    // response when its response-mutation step itself fails.
    correlatedResponse = response;
  }

  try {
    let endedAt: number | null = null;
    try {
      endedAt = monotonicClock();
    } catch {
      // Missing one endpoint of a faulty clock reports zero duration rather
      // than changing the response contract.
    }
    const durationMs = startedAt === null || endedAt === null
      ? 0
      : Math.max(0, endedAt - startedAt);
    let timestamp: number | undefined;
    try {
      timestamp = wallClock();
    } catch {
      // The dedicated emitter supplies the real wall clock when an injected
      // timestamp source fails, so the invocation still gets exactly one record.
    }
    const feature = classifyApiFeature(event.path);
    const actor = actorScope.scope.actor;
    const method = apiRequestMethod(event.httpMethod);
    if (errorClass) {
      logApiRequestFailure({
        method,
        path: event.path,
        feature,
        statusCode: correlatedResponse.statusCode,
        durationMs,
        requestId,
        coldStart,
        errorClass,
        error: failure,
        responseError: response.body,
      });
    }
    emitMetric({
      feature,
      actor,
      method,
      statusCode: correlatedResponse.statusCode,
      durationMs,
      requestId,
      coldStart,
      timestamp,
      ...(errorClass ? { errorClass } : {}),
    });
  } catch {
    // Telemetry faults never alter the privacy-sanitized HTTP contract.
  }

  return correlatedResponse;
}

function normalizeHttpApiEvent(
  event: LambdaEvent | Record<string, unknown>
): LambdaEvent | null {
  if (typeof event !== 'object' || event === null) return null;
  const raw = event as Record<string, unknown>;
  if (typeof raw.httpMethod === 'string') return raw as unknown as LambdaEvent;

  const requestContext = raw.requestContext as Record<string, unknown> | undefined;
  const http = requestContext?.http as Record<string, unknown> | undefined;
  if (typeof http?.method !== 'string') return null;

  return {
    httpMethod: http.method,
    path: (raw.rawPath as string)
      || (typeof http?.path === 'string' ? http.path : '/')
      || '/',
    headers: (raw.headers as Record<string, string>) || {},
    body: (raw.body as string) ?? null,
    isBase64Encoded: (raw.isBase64Encoded as boolean) || false,
    queryStringParameters: (raw.queryStringParameters as Record<string, string>) || null,
  };
}

async function handleInvocation(
  event: LambdaEvent | Record<string, unknown>,
  context?: unknown
): Promise<LambdaResponse | CronRunnerResult> {
  await ensureInitialized();

  // IAM-only deployment invocation. This uses the exact packaged runtime and
  // never depends on a package install in the GitHub Actions deploy checkout.
  if (isRuntimeSeedEvent(event)) {
    if (process.env.NODE_ENV !== 'test') assertCanonicalDeploymentTemplateLoader();
    const result = await seedDeploymentRuntime(client!);
    return {
      statusCode: 200,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(result),
    };
  }

  if (isDeploymentControlEvent(event)) {
    const raw = event as { 'detail-type'?: string; detail?: { dataopsAction?: string } };
    if (raw['detail-type'] === 'Data Migration' && raw.detail?.dataopsAction === 'migrate-contract-definitions') {
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(await migrateContractDefinitions(client!)),
      };
    }
    return {
      statusCode: 400,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ error: 'Invalid deployment control event' }),
    };
  }

  // Handle EventBridge scheduled events
  if (isScheduledEvent(event)) {
    const detail = typeof event === 'object' && event !== null
      ? (event as Record<string, unknown>).detail as Record<string, unknown> | undefined
      : undefined;
    if (detail?.dataopsAction === 'ecb-rates-refresh') {
      // A slow ECB is an expected outcome: it is recorded on the run and the next run tries again.
      const result = await refreshEcbRates(client!, { needs: await bookRateNeeds(client!) });
      await recordAutomationRun(client!, 'ecb-rates-refresh', {
        ok: result.errors.length === 0,
        summary: result.errors.length
          ? `Failed: ${result.errors.join('; ')}`
          : `${result.added} new rate(s) for ${result.currencies.join(', ') || 'no currencies yet'}`,
      });
      return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) };
    }
    if (detail?.dataopsAction === 'purge-signing-trash') {
      const result = await recordedRun('purge-signing-trash', () => purgeExpiredSigningDocuments(client!),
        ({ purged }) => `${purged} signing document(s) removed from trash`);
      return { statusCode: 200, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) };
    }
    if (detail?.dataopsAction === 'export') {
      const archiveBucket = process.env.DATAOPS_EXPORT_ARCHIVE_BUCKET || '';
      const archivePrefix = process.env.DATAOPS_EXPORT_ARCHIVE_PREFIX || 'execution-exports';
      const archiveLocalDir = process.env.DATAOPS_EXPORT_ARCHIVE_LOCAL_DIR || '';
      const result = await recordedRun('execution-export', () => writePortableExportArchive(client!, {
        bucket: archiveBucket || undefined,
        prefix: archivePrefix,
        environment: process.env.DATAOPS_ENV,
        localArchiveDir: archiveLocalDir || undefined,
      }), (archive) => `${Object.values(archive.manifest.entity_counts).reduce((sum, count) => sum + Number(count || 0), 0)} records exported`);
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          archive_uri: result.archiveUri,
          archive_key: result.archiveKey,
          generated_at: result.manifest.generated_at,
          schema_version: result.manifest.schema_version,
          export_format_version: result.manifest.export_format_version,
          entity_counts: result.manifest.entity_counts,
          checksums: result.manifest.checksums,
          archive_checksum: result.archiveChecksum,
          archive_size_bytes: result.archiveSizeBytes,
        }),
      };
    }
    if (detail?.dataopsAction === 'dynamo-backup') {
      const result = await recordedRun('dynamo-backup', () => writeRawDynamoBackup(client!, backupConfigFromEnv()),
        (backup) => `${backup.manifest.item_count} items from ${backup.manifest.table_count} tables`);
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          schema_version: result.manifest.schema_version,
          generated_at: result.manifest.generated_at,
          source_environment: result.manifest.source_environment,
          manifest_uri: result.manifestUri,
          manifest_key: result.manifestKey,
          item_count: result.manifest.item_count,
          table_count: result.manifest.table_count,
          tables: Object.fromEntries(
            Object.entries(result.manifest.tables).map(([name, stats]) => [
              name,
              { items: stats.items, bytes: stats.bytes },
            ]),
          ),
        }),
      };
    }
    if (detail?.dataopsAction === 'dynamo-pitr-check') {
      const result = await recordedRun('dynamo-pitr-check', () => checkDynamoPitrStatus(client!),
        (check) => (check.unknownTables.length === check.tableCount
          ? `PITR status unknown for all ${check.tableCount} tables`
          : check.disabledTables.length === 0
            ? `PITR on for ${check.tableCount - check.unknownTables.length - check.expectedDisabledTables.length}/${check.tableCount} tables`
              + (check.expectedDisabledTables.length > 0 ? ` (${check.expectedDisabledTables.length} expected-disabled: sessions)` : '')
              + (check.unknownTables.length > 0 ? `, ${check.unknownTables.length} unknown` : '')
            : `PITR disabled: ${check.disabledTables.join(', ')}`
              + (check.unknownTables.length > 0 ? ` (${check.unknownTables.length} unknown)` : '')));
      await alertPitrGuard(result);
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          generated_at: result.generatedAt,
          table_count: result.tableCount,
          disabled_tables: result.disabledTables,
          expected_disabled_tables: result.expectedDisabledTables,
          unknown_tables: result.unknownTables,
          tables: Object.fromEntries(
            result.tables.map((status) => [
              status.table,
              {
                pitr: status.pitrEnabled,
                ...(status.earliestRestorable ? { earliest_restorable: status.earliestRestorable } : {}),
                ...(status.latestRestorable ? { latest_restorable: status.latestRestorable } : {}),
                ...(status.error ? { error: status.error } : {}),
              },
            ]),
          ),
        }),
      };
    }
    if (detail?.dataopsAction === 'email-outbox-drain') {
      const dryRun = detail.dryRun === true;
      const result = await recordedRun('email-outbox-drain', () => drainEmailQueue(client!, { dryRun }),
        (run) => `${run.sent} sent, ${run.failed} deferred, ${run.unknown} unknown, ${run.blocked} blocked${run.capReached ? ', daily cap reached' : ''}`);
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(result),
      };
    }
    if (detail?.dataopsAction === 'promotion-reconcile') {
      const force = detail.force === true;
      const result = await recordedRun(
        'promotion-reconcile',
        async () => {
          const typefully = await runTypefullyReconcile(client!, { connect: openTypefully, force });
          const autoDispatch = await reconcileAutoDispatch(client!);
          return { typefully, autoDispatch };
        },
        ({ typefully, autoDispatch }) =>
          `Typefully: ${typefully.imported.length} imported, ${typefully.updated.length} updated, ${typefully.published.length} published, ${typefully.conflicts.length} conflicts` +
          (typefully.errors.length ? `, ${typefully.errors.length} errors` : '') +
          `; auto-dispatch: ${autoDispatch.queued.length} queued, ${autoDispatch.sent.length} sent`,
      );
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(result),
      };
    }
    if (detail?.dataopsAction === 'guest-reminders') {
      const dryRun = detail.dryRun === true;
      const result = await runGuestReminders(client!, { dryRun });
      if (!dryRun) {
        await recordAutomationRun(client!, GUEST_REMINDER_AUTOMATION_ID, {
          ok: result.counts.error === 0,
          summary: guestReminderSummary(result),
        });
      }
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun, at: result.at, counts: result.counts }),
      };
    }
    if (detail?.dataopsAction === 'newsletter-send-gates') {
      const result = await runNewsletterSendGates(client!, new Date());
      await recordAutomationRun(client!, 'newsletter-send-gates', {
        ok: result.failures.length === 0,
        summary: result.summary,
      });
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: false, at: new Date().toISOString(), gates: result.gates, summary: result.summary }),
      };
    }
    if (detail?.dataopsAction === 'guest-event-intake-resume') {
      const result = await resumeGuestIntakes(client!);
      return { statusCode: 200, headers: {}, body: JSON.stringify(result) };
    }
    if (detail?.dataopsAction === 'site-publish-resume') {
      const result = await resumeSitePublish(client!, { deadline: invocationDeadline(context) });
      // The livestream opt-in rides the same backstop; its failure never affects the listing sync above.
      const livestream = await resumeLivestreamSync(client!, { deadline: invocationDeadline(context) })
        .catch((error) => { console.error('livestream backstop failed', { error: (error as Error)?.name }); return null; });
      // Zoom, host invite and stream thumbnail checks at T-24h and T-1h; a failure pages dev@dtcdev.click.
      const preflight = await runEventPreflight(client!)
        .catch((error) => { console.error('event preflight failed', { error: (error as Error)?.name }); return null; });
      return { statusCode: 200, headers: {}, body: JSON.stringify({ ...result, livestream, preflight }) };
    }
    if (detail?.dataopsAction === 'guest-event-acceptance-poll') {
      const result = await pollGuestIntakeAcceptances(client!);
      return { statusCode: 200, headers: {}, body: JSON.stringify(result) };
    }
    if (detail?.dataopsAction === 'calendar-holds-expire') {
      const dryRun = detail.dryRun === true;
      const nowIso = typeof detail.now === 'string' && detail.now.trim() ? detail.now.trim() : undefined;
      const result = dryRun
        ? await expireCalendarHolds(client!, nowIso, { dryRun: true })
        : await recordedRun(
            'calendar-hold-expiry',
            () => expireCalendarHolds(client!, nowIso),
            (run) => `${run.expired.length} hold${run.expired.length === 1 ? '' : 's'} expired`,
          );
      return {
        statusCode: 200,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          dryRun,
          activeCount: result.activeCount,
          expired: result.expired,
          followUps: result.followUps,
          note: 'Expired holds are released in DataOps and Google. Follow-ups are for Orin — no guest email was sent.',
        }),
      };
    }
    // Cron evaluators each list deals and organizations; read each type once.
    return withCrmReadSnapshot(() => runCron(client!));
  }

  return sanitizeJsonResponse(await route(event as LambdaEvent, client!));
}

/** Epoch ms by which long-running background work must stop, leaving room to record progress. */
function invocationDeadline(context: unknown): number {
  const remaining = (context as { getRemainingTimeInMillis?: () => number } | undefined)?.getRemainingTimeInMillis?.();
  return Date.now() + (typeof remaining === 'number' && remaining > 0 ? remaining - 5_000 : 60_000);
}

async function handler(
  event: LambdaEvent | Record<string, unknown>,
  context?: unknown
): Promise<LambdaResponse | CronRunnerResult> {
  const records = (event as { Records?: { eventSource?: string; eventSourceARN?: string; body?: string }[] }).Records;
  if (Array.isArray(records) && records.length > 0 && records.every(record => record.eventSource === 'aws:dynamodb')) {
    const db = await getClient();
    for (const raw of records) {
      // A published Card's public change syncs its website listing. Independent of the guest intake below, and it never
      // throws: the stream shard must not stall behind a website outage; the job records the failure and the backstop resumes it.
      const siteCardId = siteDispatchCardId(raw as Parameters<typeof siteDispatchCardId>[0]);
      if (siteCardId) {
        try { await processSitePublish(db, siteCardId, { deadline: invocationDeadline(context) }); }
        catch (error) { console.error('site publish dispatch failed', { cardId: siteCardId, error: (error as Error)?.name }); }
      }
      // A change to the livestream opt-in, the Zoom link, the event release or the Card's closing sends the opt-in.
      const livestreamCardId = livestreamDispatchCardId(raw as Parameters<typeof livestreamDispatchCardId>[0]);
      if (livestreamCardId) {
        try { await syncCardLivestream(db, livestreamCardId); }
        catch (error) { console.error('livestream dispatch failed', { cardId: livestreamCardId, error: (error as Error)?.name }); }
      }
      const record = raw as unknown as { eventName: string; dynamodb?: { NewImage?: { guestIntake?: { M?: { jobId?: { S?: string }; status?: { S?: string } } } } } };
      const intake = record.dynamodb?.NewImage?.guestIntake?.M;
      const jobId = intake?.jobId?.S;
      if (!jobId || !/^[a-f0-9]{64}$/.test(jobId)) continue;
      if (record.eventName === 'INSERT') await processGuestIntake(db, jobId);
      // An explicit --send or --retry re-queues the job on an existing Card: start it now instead of waiting for the backstop.
      // The lease and the stored message id keep this single-shot; a failure is recorded on the job and the backstop resumes it,
      // so it must not block the stream shard behind an endlessly retried record.
      else if (record.eventName === 'MODIFY' && intake?.status?.S === 'queued') {
        try { await processGuestIntake(db, jobId); }
        catch (error) { console.error('guest intake re-queue processing failed', { jobId, error: (error as Error).message }); }
      }
    }
    return { statusCode: 200, headers: {}, body: '{}' };
  }
  if (Array.isArray(records) && records.length > 0 && records.every(record => record.eventSource === 'aws:sqs' && record.eventSourceARN === process.env.BANNER_QUEUE_ARN)) {
    const db = await getClient();
    for (const record of records) {
      const message = JSON.parse(record.body || '{}');
      if (message.schema !== 'dataops.card-banner.v1' || !/^[a-f0-9]{64}$/.test(message.jobId)) throw new Error('Invalid banner queue message');
      await renderBannerJob(db, message.jobId);
    }
    return { statusCode: 200, headers: {}, body: '{}' };
  }
  if (
    isScheduledEvent(event)
    || isRuntimeSeedEvent(event)
    || isDeploymentControlEvent(event)
  ) {
    return handleInvocation(event, context);
  }

  const httpApiEvent = normalizeHttpApiEvent(event);
  if (!httpApiEvent) return handleInvocation(event, context);

  return withApiRequestTelemetry(httpApiEvent, context, async () =>
    await handleInvocation(httpApiEvent, context) as LambdaResponse
  );
}

export {
  handler,
  withApiRequestTelemetry,
};
export type { HttpApiTelemetryOverrides };
// trigger deploy

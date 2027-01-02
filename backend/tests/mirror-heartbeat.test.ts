import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PutMetricDataCommand } from '@aws-sdk/client-cloudwatch';
import { PutObjectCommand } from '@aws-sdk/client-s3';
import {
  shouldPublishEmbeddedMetricDirectly,
  toPutMetricDataInputs,
  type EmbeddedMetricRecord,
} from '../src/embeddedMetrics';
import { MIRROR_JOB, recordMirrorHeartbeat } from '../src/knowledge/mirrorHeartbeat';
import { MIRROR_LAST_REPORT_KEY } from '../src/knowledge/repoBackupFreshness';

function captureStdout<T>(fn: () => Promise<T>): Promise<{ result: T; records: Record<string, unknown>[] }> {
  const records: Record<string, unknown>[] = [];
  const originalWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    try { records.push(JSON.parse(String(chunk))); } catch { return originalWrite(chunk); }
    return true;
  }) as typeof process.stdout.write;
  return fn().then(
    (result) => {
      process.stdout.write = originalWrite;
      return { result, records };
    },
    (error) => {
      process.stdout.write = originalWrite;
      throw error;
    },
  );
}

describe('embeddedMetrics off-Lambda CloudWatch publishing', () => {
  it('enables direct PutMetricData only outside AWS Lambda and outside local/test modes', () => {
    assert.equal(shouldPublishEmbeddedMetricDirectly({ NODE_ENV: 'production' }), true);
    assert.equal(shouldPublishEmbeddedMetricDirectly({}), true);
    assert.equal(shouldPublishEmbeddedMetricDirectly({ AWS_LAMBDA_FUNCTION_NAME: 'dataops-v1-BackendFunction' }), false);
    assert.equal(shouldPublishEmbeddedMetricDirectly({ AWS_LAMBDA_FUNCTION_NAME: 'dataops-v1-BackendFunction', NODE_ENV: 'production' }), false);
    assert.equal(shouldPublishEmbeddedMetricDirectly({ NODE_ENV: 'test' }), false);
    assert.equal(shouldPublishEmbeddedMetricDirectly({ NODE_ENV: 'local' }), false);
    assert.equal(shouldPublishEmbeddedMetricDirectly({ IS_LOCAL: 'true' }), false);
    assert.equal(shouldPublishEmbeddedMetricDirectly({ IS_LOCAL: '1' }), false);
  });

  it('converts EMF records into PutMetricData inputs preserving namespace, dimensions, units, and timestamp', () => {
    const ts = Date.UTC(2027, 0, 2, 11, 20, 24);
    const record: EmbeddedMetricRecord = {
      _aws: {
        Timestamp: ts,
        CloudWatchMetrics: [{
          Namespace: 'DataOps/Knowledge',
          Dimensions: [['Job']],
          Metrics: [{ Name: 'Success', Unit: 'Count' }, { Name: 'Failure', Unit: 'Count' }],
        }],
      },
      Job: 'knowledge-mirror',
      Success: 1,
      Failure: 0,
      revision: 'rev-1',
    };
    assert.deepEqual(toPutMetricDataInputs(record), [{
      Namespace: 'DataOps/Knowledge',
      MetricData: [
        {
          MetricName: 'Success',
          Value: 1,
          Unit: 'Count',
          Timestamp: new Date(ts),
          Dimensions: [{ Name: 'Job', Value: 'knowledge-mirror' }],
        },
        {
          MetricName: 'Failure',
          Value: 0,
          Unit: 'Count',
          Timestamp: new Date(ts),
          Dimensions: [{ Name: 'Job', Value: 'knowledge-mirror' }],
        },
      ],
    }]);
  });
});

describe('recordMirrorHeartbeat', () => {
  it('publishes DataOps/Knowledge Job=knowledge-mirror via PutMetricData when running off-Lambda', async () => {
    const s3Sent: unknown[] = [];
    const cwSent: unknown[] = [];
    const ts = Date.UTC(2027, 0, 2, 11, 20, 24);
    const store = {
      bucket: 'dataops-knowledge-test',
      client: { send: async (cmd: unknown) => { s3Sent.push(cmd); return {}; } },
    } as unknown as Parameters<typeof recordMirrorHeartbeat>[0];
    const cloudWatch = {
      send: async (cmd: unknown) => { cwSent.push(cmd); return {}; },
    };

    const { records } = await captureStdout(() =>
      recordMirrorHeartbeat(
        store,
        { outcome: 'success', revision: 'rev-42', commit: 'a'.repeat(40) },
        { cloudWatch, now: () => ts, env: { NODE_ENV: 'production' } },
      ),
    );

    assert.equal(records.length, 1);
    assert.equal(records[0].Job, MIRROR_JOB);
    assert.equal(records[0].Success, 1);
    assert.equal(records[0].Failure, 0);

    assert.equal(s3Sent.length, 1);
    assert.ok(s3Sent[0] instanceof PutObjectCommand);
    assert.equal((s3Sent[0] as PutObjectCommand).input.Key, MIRROR_LAST_REPORT_KEY);

    assert.equal(cwSent.length, 1);
    assert.ok(cwSent[0] instanceof PutMetricDataCommand);
    assert.deepEqual((cwSent[0] as PutMetricDataCommand).input, {
      Namespace: 'DataOps/Knowledge',
      MetricData: [
        {
          MetricName: 'Success',
          Value: 1,
          Unit: 'Count',
          Timestamp: new Date(ts),
          Dimensions: [{ Name: 'Job', Value: 'knowledge-mirror' }],
        },
        {
          MetricName: 'Failure',
          Value: 0,
          Unit: 'Count',
          Timestamp: new Date(ts),
          Dimensions: [{ Name: 'Job', Value: 'knowledge-mirror' }],
        },
      ],
    });
  });

  it('publishes Failure=1 and Success=0 on failure heartbeats off-Lambda', async () => {
    const cwSent: unknown[] = [];
    const ts = Date.UTC(2027, 0, 2, 11, 25, 0);
    const store = {
      bucket: 'dataops-knowledge-test',
      client: { send: async () => ({}) },
    } as unknown as Parameters<typeof recordMirrorHeartbeat>[0];
    const cloudWatch = {
      send: async (cmd: unknown) => { cwSent.push(cmd); return {}; },
    };

    await captureStdout(() =>
      recordMirrorHeartbeat(
        store,
        { outcome: 'failure', revision: 'rev-42', commit: '' },
        { cloudWatch, now: () => ts, env: { NODE_ENV: 'production' } },
      ),
    );

    assert.equal(cwSent.length, 1);
    const input = (cwSent[0] as PutMetricDataCommand).input;
    assert.equal(input.Namespace, 'DataOps/Knowledge');
    assert.deepEqual(
      input.MetricData?.map((d) => [d.MetricName, d.Value, d.Dimensions]),
      [
        ['Success', 0, [{ Name: 'Job', Value: 'knowledge-mirror' }]],
        ['Failure', 1, [{ Name: 'Job', Value: 'knowledge-mirror' }]],
      ],
    );
  });

  it('keeps Lambda EMF stdout behavior without calling PutMetricData inside AWS Lambda', async () => {
    const cwSent: unknown[] = [];
    const store = {
      bucket: 'dataops-knowledge-test',
      client: { send: async () => ({}) },
    } as unknown as Parameters<typeof recordMirrorHeartbeat>[0];
    const cloudWatch = {
      send: async (cmd: unknown) => { cwSent.push(cmd); return {}; },
    };

    const { records } = await captureStdout(() =>
      recordMirrorHeartbeat(
        store,
        { outcome: 'success', revision: 'rev-43', commit: 'b'.repeat(40) },
        { cloudWatch, env: { AWS_LAMBDA_FUNCTION_NAME: 'dataops-v1-BackendFunction', NODE_ENV: 'production' } },
      ),
    );

    assert.equal(records.length, 1);
    assert.equal(records[0].Job, MIRROR_JOB);
    assert.equal(records[0].Success, 1);
    assert.equal(cwSent.length, 0);
  });

  it('still persists last-report.json and logs an error if PutMetricData fails off-Lambda', async () => {
    const s3Sent: unknown[] = [];
    const errors: string[] = [];
    const originalError = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(' ')); };
    const store = {
      bucket: 'dataops-knowledge-test',
      client: { send: async (cmd: unknown) => { s3Sent.push(cmd); return {}; } },
    } as unknown as Parameters<typeof recordMirrorHeartbeat>[0];
    const cloudWatch = {
      send: async () => { throw new Error('AccessDenied: cloudwatch:PutMetricData'); },
    };

    try {
      await captureStdout(() =>
        recordMirrorHeartbeat(
          store,
          { outcome: 'success', revision: 'rev-44', commit: 'c'.repeat(40) },
          { cloudWatch, env: { NODE_ENV: 'production' } },
        ),
      );
    } finally {
      console.error = originalError;
    }

    assert.equal(s3Sent.length, 1);
    assert.equal(errors.length, 1);
    assert.match(errors[0], /AccessDenied: cloudwatch:PutMetricData/);
  });
});

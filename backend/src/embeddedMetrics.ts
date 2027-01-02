import {
  CloudWatchClient,
  PutMetricDataCommand,
  type Dimension,
  type MetricDatum,
  type PutMetricDataCommandInput,
  type StandardUnit,
} from '@aws-sdk/client-cloudwatch';

export interface EmbeddedMetricDefinition {
  Name: string;
  Unit?: StandardUnit | string;
}

export interface EmbeddedMetricDirective {
  Namespace: string;
  Dimensions: string[][];
  Metrics: EmbeddedMetricDefinition[];
}

export interface EmbeddedMetricRecord extends Record<string, unknown> {
  _aws: {
    Timestamp: number;
    CloudWatchMetrics: EmbeddedMetricDirective[];
  };
}

export interface DirectCloudWatchMetricDeps {
  cloudWatch?: Pick<CloudWatchClient, 'send'>;
  env?: NodeJS.ProcessEnv;
}

let cachedCloudWatchClient: CloudWatchClient | null = null;

function defaultCloudWatchClient(): CloudWatchClient {
  if (!cachedCloudWatchClient) {
    cachedCloudWatchClient = new CloudWatchClient({});
  }
  return cachedCloudWatchClient;
}

/**
 * Write one CloudWatch embedded-metric (EMF) record to the function log.
 *
 * It goes straight to stdout, not through `console.log`: with the Lambda
 * JSON log format, `console.log` wraps every line in a `{"message": ...}`
 * envelope, CloudWatch no longer sees an EMF record, and the metric is never
 * created. Raw stdout lines reach the log unwrapped in either log format.
 */
export function writeEmbeddedMetric(record: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

/**
 * True when running outside AWS Lambda in a non-local, non-test environment
 * (for example, the Contabo Docker container serving `ops.dtcdev.click`).
 *
 * Inside AWS Lambda, CloudWatch Logs ingests stdout EMF records automatically.
 * Outside Lambda, stdout EMF is never ingested into CloudWatch, so callers
 * that feed CloudWatch alarms must publish via `PutMetricData`.
 */
export function shouldPublishEmbeddedMetricDirectly(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AWS_LAMBDA_FUNCTION_NAME) return false;
  if (env.NODE_ENV === 'test' || env.NODE_ENV === 'local' || env.IS_LOCAL === 'true' || env.IS_LOCAL === '1') {
    return false;
  }
  return true;
}

/** Convert an EMF record into CloudWatch `PutMetricData` command inputs. */
export function toPutMetricDataInputs(record: EmbeddedMetricRecord): PutMetricDataCommandInput[] {
  const rawTimestamp = record._aws?.Timestamp;
  const timestamp = typeof rawTimestamp === 'number' && Number.isFinite(rawTimestamp)
    ? new Date(rawTimestamp)
    : new Date();
  const directives = Array.isArray(record._aws?.CloudWatchMetrics) ? record._aws.CloudWatchMetrics : [];
  const inputs: PutMetricDataCommandInput[] = [];

  for (const directive of directives) {
    if (!directive?.Namespace || !Array.isArray(directive.Metrics)) continue;
    const dimensionSets = Array.isArray(directive.Dimensions) && directive.Dimensions.length > 0
      ? directive.Dimensions
      : [[]];
    const metricData: MetricDatum[] = [];

    for (const dimNames of dimensionSets) {
      const dimensions: Dimension[] = [];
      for (const name of dimNames) {
        const value = record[name];
        if (value === undefined || value === null) continue;
        const text = String(value);
        if (text.length > 0) dimensions.push({ Name: name, Value: text });
      }
      for (const metric of directive.Metrics) {
        const value = record[metric.Name];
        if (typeof value !== 'number' || !Number.isFinite(value)) continue;
        const datum: MetricDatum = {
          MetricName: metric.Name,
          Value: value,
          Timestamp: timestamp,
        };
        if (metric.Unit) datum.Unit = metric.Unit as StandardUnit;
        if (dimensions.length > 0) datum.Dimensions = dimensions;
        metricData.push(datum);
      }
    }

    if (metricData.length > 0) {
      inputs.push({ Namespace: directive.Namespace, MetricData: metricData });
    }
  }

  return inputs;
}

/**
 * Publish an EMF record directly to CloudWatch via `PutMetricData` when
 * running off-Lambda (e.g. Contabo container). Returns true if any metric
 * payload was sent, false when skipped (Lambda, local, test, or empty).
 */
export async function publishEmbeddedMetricData(
  record: EmbeddedMetricRecord,
  deps: DirectCloudWatchMetricDeps = {},
): Promise<boolean> {
  if (!shouldPublishEmbeddedMetricDirectly(deps.env)) return false;
  const inputs = toPutMetricDataInputs(record);
  if (inputs.length === 0) return false;
  const client = deps.cloudWatch || defaultCloudWatchClient();
  for (const input of inputs) {
    await client.send(new PutMetricDataCommand(input));
  }
  return true;
}

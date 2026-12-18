import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Where one request's time went, reported to the caller as a `Server-Timing`
 * response header: the browser's network panel and `curl -i` both show it, so
 * server time can be told apart from transport without a log query. It carries
 * durations and call counts only.
 */
type RequestTiming = { startedAt: number; phases: Map<string, { durationMs: number; count: number }> };

const timingStorage = new AsyncLocalStorage<RequestTiming>();
const PHASE_NAME = /^[a-z][a-z0-9-]{0,23}$/;

export function runWithRequestTiming<T>(operation: () => Promise<T>): { timing: RequestTiming; result: Promise<T> } {
  const timing: RequestTiming = { startedAt: performance.now(), phases: new Map() };
  return { timing, result: timingStorage.run(timing, operation) };
}

/** Add `durationMs` to a named phase of the current request; a no-op outside one. */
export function recordTiming(name: string, durationMs: number): void {
  const timing = timingStorage.getStore();
  if (!timing || !PHASE_NAME.test(name) || !Number.isFinite(durationMs)) return;
  const phase = timing.phases.get(name) || { durationMs: 0, count: 0 };
  phase.durationMs += Math.max(0, durationMs);
  phase.count += 1;
  timing.phases.set(name, phase);
}

/** The time since the request started, recorded once under `name` (for example `auth`). */
export function markTiming(name: string): void {
  const timing = timingStorage.getStore();
  if (timing && !timing.phases.has(name)) recordTiming(name, performance.now() - timing.startedAt);
}

/** Run `operation` and add its wall time to a named phase. */
export async function timed<T>(name: string, operation: () => Promise<T> | T): Promise<T> {
  const startedAt = performance.now();
  try {
    return await operation();
  } finally {
    recordTiming(name, performance.now() - startedAt);
  }
}

/** Run a synchronous `operation` and add its time to a named phase. */
export function timedSync<T>(name: string, operation: () => T): T {
  const startedAt = performance.now();
  try {
    return operation();
  } finally {
    recordTiming(name, performance.now() - startedAt);
  }
}

/**
 * `total;dur=812.4, auth;dur=31.0, db;dur=1404.2;desc="9 calls"`. A phase
 * that ran in parallel calls sums their durations, so it can exceed `total`.
 */
export function serverTimingHeader(timing: RequestTiming): string {
  const entries = [`total;dur=${(performance.now() - timing.startedAt).toFixed(1)}`];
  for (const [name, phase] of timing.phases) {
    entries.push(`${name};dur=${phase.durationMs.toFixed(1)}${phase.count > 1 ? `;desc="${phase.count} calls"` : ''}`);
  }
  return entries.join(', ');
}

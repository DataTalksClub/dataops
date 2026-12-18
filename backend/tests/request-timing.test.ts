import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { markTiming, recordTiming, runWithRequestTiming, serverTimingHeader, timed } from '../src/requestTiming';

describe('request Server-Timing', () => {
  it('reports total first, then each phase with its summed duration and call count', async () => {
    const scope = runWithRequestTiming(async () => {
      recordTiming('db', 10);
      recordTiming('db', 5.25);
      recordTiming('ecb', 3);
      await timed('compute', async () => 1);
    });
    await scope.result;
    const header = serverTimingHeader(scope.timing);
    assert.match(header, /^total;dur=\d+\.\d, db;dur=15\.3;desc="2 calls", ecb;dur=3\.0, compute;dur=\d+\.\d$/);
  });

  it('marks a since-start phase once and keeps concurrent requests apart', async () => {
    const first = runWithRequestTiming(async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      markTiming('auth');
      markTiming('auth');
      recordTiming('db', 1);
    });
    const second = runWithRequestTiming(async () => { recordTiming('db', 7); });
    await Promise.all([first.result, second.result]);
    assert.equal(first.timing.phases.get('auth')!.count, 1);
    assert.ok(first.timing.phases.get('auth')!.durationMs >= 4);
    assert.equal(first.timing.phases.get('db')!.durationMs, 1);
    assert.equal(second.timing.phases.get('db')!.durationMs, 7);
    assert.equal(second.timing.phases.has('auth'), false);
  });

  it('ignores recordings outside a request and unsafe phase names', async () => {
    recordTiming('db', 5);
    const scope = runWithRequestTiming(async () => { recordTiming('Bad Name;x', 5); recordTiming('db', Number.NaN); });
    await scope.result;
    assert.equal(scope.timing.phases.size, 0);
  });
});

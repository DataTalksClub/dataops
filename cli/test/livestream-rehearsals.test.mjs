import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureIo, fakePortal, isolateConfig } from './helpers.mjs';
isolateConfig();
const { run } = await import('../src/cli.mjs');

const rehearsal = (overrides = {}) => ({
  id: '11111111-1111-4111-8111-111111111111',
  idempotencyKey: 'rehearsal.test.1',
  title: 'DataOps rehearsal test one',
  scheduledStart: '2030-06-01T16:00:00.000Z',
  zoomMeetingId: '89788580407',
  zoomJoinUrl: 'https://zoom.us/j/89788580407',
  privacy: 'unlisted',
  providerPrivacy: 'unlisted',
  state: 'prepared',
  providerReady: true,
  ready: true,
  zoomLivestreamConfigured: true,
  watchUrl: 'https://www.youtube.com/watch?v=abcDEF12345',
  watchReady: 'https://www.youtube.com/watch?v=abcDEF12345',
  studioUrl: null,
  thumbnailSet: true,
  thumbnail: { set: true, error: null },
  preparedAt: '2030-06-01T15:00:00.000Z',
  startedAt: null,
  liveAt: null,
  finishedAt: null,
  attempts: 1,
  lastError: null,
  ...overrides,
});

test('livestream-rehearsals create posts an idempotent test-only rehearsal', async () => {
  const calls = fakePortal({ 'POST /api/livestream-rehearsals': { rehearsal: rehearsal(), stored: null, replayed: false } });
  const io = captureIo();
  assert.equal(await run(['livestream-rehearsals', 'create', '--scheduled-start', '2030-06-01T16:00:00.000Z', '--title', 'DataOps rehearsal test one', '--zoom-meeting', '897 8858 0407', '--key', 'rehearsal.test.1'], io), 0);
  assert.deepEqual(calls[0].body, { idempotency_key: 'rehearsal.test.1', scheduled_start: '2030-06-01T16:00:00.000Z', title: 'DataOps rehearsal test one', zoom_meeting_id: '89788580407' });
  assert.ok(!JSON.stringify(calls[0].body).includes('privacy'), 'creation never sends privacy');
  const out = io.out.join('\n');
  assert.match(out, /State:\s+prepared/);
  assert.match(out, /Ready:\s+yes/);
  assert.match(out, /Scheduled:\s+2030-06-01T16:00:00/);
});

test('livestream-rehearsals create refuses a non-test title or past start before any request', async () => {
  const calls = fakePortal({ 'POST /api/livestream-rehearsals': { rehearsal: rehearsal() } });
  assert.notEqual(await run(['livestream-rehearsals', 'create', '--scheduled-start', '2030-06-01T16:00:00.000Z', '--title', 'a live show'], captureIo()), 0);
  assert.notEqual(await run(['livestream-rehearsals', 'create', '--scheduled-start', '2020-01-01T00:00:00.000Z'], captureIo()), 0);
  assert.equal(calls.length, 0);
});

test('livestream-rehearsals show is read-only and finish keeps the replay', async () => {
  const calls = fakePortal({
    'GET /api/livestream-rehearsals/rehearsal.test.1': { rehearsal: rehearsal(), stored: null },
    'POST /api/livestream-rehearsals/11111111-1111-4111-8111-111111111111/finish': { rehearsal: rehearsal({ state: 'finished', finishedAt: '2030-06-01T17:00:00.000Z' }), stored: null },
  });
  const showIo = captureIo();
  assert.equal(await run(['livestream-rehearsals', 'show', 'rehearsal.test.1'], showIo), 0);
  assert.match(showIo.out.join('\n'), /Zoom link:\s+https:\/\/zoom\.us\/j\/89788580407/);
  const finishIo = captureIo();
  assert.equal(await run(['livestream-rehearsals', 'finish', '11111111-1111-4111-8111-111111111111'], finishIo), 0);
  assert.match(finishIo.out.join('\n'), /Replay:\s+https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345/);
  assert.deepEqual(calls.map((call) => `${call.method} ${call.route}`), [
    'GET /api/livestream-rehearsals/rehearsal.test.1',
    'POST /api/livestream-rehearsals/11111111-1111-4111-8111-111111111111/finish',
  ]);
});

test('livestream-rehearsals show warns while the rehearsal is not ready', async () => {
  fakePortal({ 'GET /api/livestream-rehearsals/k': { rehearsal: rehearsal({ ready: false, watchReady: null, state: 'waiting' }), stored: null } });
  const io = captureIo();
  assert.equal(await run(['livestream-rehearsals', 'show', 'k'], io), 0);
  assert.match(io.out.join('\n'), /Not ready/);
});

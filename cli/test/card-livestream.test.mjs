import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureIo, fakePortal, isolateConfig } from './helpers.mjs';
isolateConfig();
const { run } = await import('../src/cli.mjs');

const view = (overrides = {}) => ({
  cardVersion: 5,
  config: { mode: 'auto', privacy: 'public', zoomMeetingId: '123456789', zoomMeetingSource: 'event', eventZoomMeetingId: '123456789' },
  listing: true, closed: false, sync: { status: 'synced', message: null },
  website: { available: true, state: 'live', stateLabel: null, watchUrl: 'https://www.youtube.com/watch?v=abcDEF12345', studioPageUrl: 'https://datatalks.club/studio/events/481', lastError: null },
  ...overrides,
});

test('cards livestream shows the opt-in and the website state without writing', async () => {
  const calls = fakePortal({ 'GET /api/cards/card/livestream': { livestream: view() } });
  const io = captureIo();
  assert.equal(await run(['cards', 'livestream', 'card'], io), 0);
  const out = io.out.join('\n');
  assert.match(out, /Mode:\s+auto/);
  assert.match(out, /Zoom meeting:\s+123456789 \(from the event Zoom link\)/);
  assert.match(out, /Website:\s+live/);
  assert.match(out, /Watch:\s+https:\/\/www\.youtube\.com\/watch\?v=abcDEF12345/);
  assert.equal(calls.length, 1);
});

test('cards livestream sets the opt-in at the Card version; --zoom-meeting event drops the override', async () => {
  const calls = fakePortal({
    'GET /api/cards/card': { card: { id: 'card', version: 4 } },
    'POST /api/cards/card/livestream': { livestream: view() },
  });
  assert.equal(await run(['cards', 'livestream', 'card', '--mode', 'auto', '--privacy', 'unlisted', '--zoom-meeting', 'event', '--json'], captureIo()), 0);
  assert.deepEqual(calls[1].body, { action: 'set', expectedVersion: 4, mode: 'auto', privacy: 'unlisted', zoomMeetingId: null });
  assert.equal(await run(['cards', 'livestream', 'card', '--zoom-meeting', '812 3456 7890', '--json'], captureIo()), 0);
  assert.deepEqual(calls[3].body, { action: 'set', expectedVersion: 4, zoomMeetingId: '81234567890' });
});

test('cards livestream --retry proxies the website retry; bad input is refused before any request', async () => {
  const calls = fakePortal({ 'POST /api/cards/card/livestream': { livestream: view() } });
  assert.equal(await run(['cards', 'livestream', 'card', '--retry', '--json'], captureIo()), 0);
  assert.deepEqual(calls[0].body, { action: 'retry' });
  assert.notEqual(await run(['cards', 'livestream', 'card', '--mode', 'on'], captureIo()), 0);
  assert.notEqual(await run(['cards', 'livestream', 'card', '--zoom-meeting', '12'], captureIo()), 0);
  assert.notEqual(await run(['cards', 'livestream', 'card', '--mode', 'off', '--retry'], captureIo()), 0);
  assert.equal(calls.length, 1);
});

test('a new event Card reads Automatic while it waits for its listing, and --mode off is the whole opt-out', async () => {
  const waiting = view({
    config: { ...view().config, mode: 'auto' }, listing: false, website: null,
    sync: { status: 'waiting-listing', message: 'Sent once the Card has its datatalks.club event.' },
  });
  const calls = fakePortal({
    'GET /api/cards/card/livestream': { livestream: waiting },
    'GET /api/cards/card': { card: { id: 'card', version: 4 } },
    'POST /api/cards/card/livestream': { livestream: view({ config: { ...view().config, mode: 'off' }, website: { available: true, state: 'off', stateLabel: null, lastError: null } }) },
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'livestream', 'card'], io), 0);
  assert.match(io.text(), /Mode:\s+auto/);
  assert.match(io.text(), /Sync:\s+waiting-listing - Sent once the Card has its datatalks\.club event\./);
  assert.match(io.text(), /Website:\s+no datatalks\.club event yet/);

  const off = captureIo();
  assert.equal(await run(['cards', 'livestream', 'card', '--mode', 'off'], off), 0);
  assert.deepEqual(calls[2].body, { action: 'set', expectedVersion: 4, mode: 'off' });
  assert.match(off.text(), /Mode:\s+off/);
  assert.doesNotMatch(off.text(), /YouTube visibility:\s+\S/);
});

test('a privacy- or Zoom-only change sends no mode, and a Card without a stored opt-in is refused rather than turned off', async () => {
  const calls = fakePortal({
    'GET /api/cards/card': { card: { id: 'card', version: 4 } },
    'POST /api/cards/card/livestream': { status: 400, body: { error: 'This Card has no livestream setting yet; choose a mode.', code: 'mode-required' } },
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'livestream', 'card', '--privacy', 'unlisted'], io), 6, 'exit 6: the API found the request invalid');
  assert.deepEqual(calls[1].body, { action: 'set', expectedVersion: 4, privacy: 'unlisted' });
  assert.match(io.errors.join('\n'), /error: This Card has no livestream setting yet; choose a mode\./);
});

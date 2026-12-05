import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureIo, fakePortal, isolateConfig } from './helpers.mjs';
isolateConfig();
const { run } = await import('../src/cli.mjs');

test('cards public sets the public fields with the Card version, then publishes once', async () => {
  const calls = fakePortal({
    'GET /api/cards/card': { card: { id: 'card', version: 4 } },
    'PUT /api/cards/card': { card: { id: 'card', version: 5 } },
    'POST /api/cards/card/public-event': { publicEvent: { published: true, status: 'syncing', message: 'Publishing to datatalks.club…' } },
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'public', 'card', '--description', ' Public text\n\n  ', '--speakers', 'Ada=person-ada', '--publish', '--json'], io), 0);
  assert.deepEqual(calls[1].body, { expectedVersion: 4, publicDescription: ' Public text\n\n  ', publicSpeakers: [{ short: 'ada', personId: 'person-ada' }] });
  assert.deepEqual(calls[2].body, { action: 'publish', expectedVersion: 5 });
  assert.equal(io.json().publicEvent.status, 'syncing');
});

test('cards public reads status without writing and retry repeats the same sync', async () => {
  const calls = fakePortal({
    'GET /api/cards/card/public-event': { publicEvent: { published: true, status: 'blocked', message: 'Speaker "ada" has no published portrait on datatalks.club.' } },
    'POST /api/cards/card/public-event': { publicEvent: { status: 'syncing' } },
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'public', 'card'], io), 0);
  assert.match(io.out.join('\n'), /blocked - Speaker "ada" has no published portrait/);
  assert.equal(calls.length, 1);
  assert.equal(await run(['cards', 'public', 'card', '--retry', '--json'], captureIo()), 0);
  assert.deepEqual(calls[1].body, { action: 'retry' });
});

test('cards public rejects malformed speakers and conflicting actions before any request', async () => {
  const calls = fakePortal({});
  assert.notEqual(await run(['cards', 'public', 'card', '--speakers', 'ada', '--json'], captureIo()), 0);
  assert.notEqual(await run(['cards', 'public', 'card', '--publish', '--retry'], captureIo()), 0);
  assert.equal(calls.length, 1, 'only the Card read for the first command');
});

test('cards public --check prints the read-only website comparison without writing', async () => {
  const calls = fakePortal({
    'GET /api/cards/card/public-event': (call) => ({ publicEvent: { published: false, ready: true, mode: 'adopt', ...(call.query.check === '1' ? { check: { ok: false, seedDescription: true, fields: [
      { field: 'title', equal: true, card: 'FDE', site: 'FDE' },
      { field: 'start_datetime', equal: false, card: '2027-01-25T14:15:00.000Z', site: '2027-01-25T14:15:00+01:00' },
    ] } } : {}) } }),
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'public', 'card', '--check'], io), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'GET');
  assert.deepEqual(calls[0].query, { check: '1' });
  const out = io.out.join('\n');
  assert.match(out, /Website check: differs/);
  assert.match(out, /DIFF start_datetime card="2027-01-25T14:15:00.000Z" site="2027-01-25T14:15:00\+01:00"/);
  assert.match(out, /ok   title/);
  assert.notEqual(await run(['cards', 'public', 'card', '--check', '--publish'], captureIo()), 0);
});

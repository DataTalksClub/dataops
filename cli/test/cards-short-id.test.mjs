import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureIo, fakePortal, isolateConfig } from './helpers.mjs';
isolateConfig();
const { run } = await import('../src/cli.mjs');

// The portal resolves a unique short Card id prefix on every /api/cards/:id route
// (Orin: `cards time 97587f07` said "Card not found" while the full id worked).
const FULL = '97587f07-1111-4222-8333-444455556666';
const AMBIGUOUS = {
  status: 409,
  body: {
    error: 'Ambiguous Card id prefix "abcdef01": 2 Cards match (abcdef01-aaaa, abcdef01-bbbb). Use a longer prefix or the full id.',
    code: 'card_id_ambiguous',
  },
};

test('cards show with a short id reads its Tasks by the full Card id', async () => {
  const calls = fakePortal({
    'GET /api/cards/97587f07': { card: { id: FULL, title: 'Podcast' } },
    'GET /api/tasks': (call) => ({ tasks: call.query.cardId === FULL ? [{ id: 't1', description: 'Prep' }] : [] }),
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'show', '97587f07', '--json'], io), 0);
  assert.equal(io.json().card.id, FULL);
  assert.deepEqual(calls.map((call) => [call.route, call.query.cardId]), [['/api/cards/97587f07', undefined], ['/api/tasks', FULL]]);
  assert.equal(io.json().tasks.length, 1);
});

test('cards time passes a short id to the portal like every other cards subcommand', async () => {
  const calls = fakePortal({ 'POST /api/cards/97587f07/time': { card: { id: FULL, calendarInvites: [] } } });
  const io = captureIo();
  assert.equal(await run(['cards', 'time', '97587f07', '--at', '2026-12-15 18:00', '--json'], io), 0);
  assert.equal(calls[0].route, '/api/cards/97587f07/time');
  assert.equal(io.json().card.id, FULL);
});

test('an ambiguous short id is a clear conflict, not "Card not found"', async () => {
  for (const argv of [['cards', 'time', 'abcdef01', '--at', '2026-12-15 18:00', '--json'], ['cards', 'show', 'abcdef01', '--json']]) {
    fakePortal({ 'POST /api/cards/abcdef01/time': AMBIGUOUS, 'GET /api/cards/abcdef01': AMBIGUOUS });
    const io = captureIo();
    assert.equal(await run(argv, io), 5);
    const reported = JSON.parse(io.errors.join("\n")).error;
    assert.equal(reported.code, 'card_id_ambiguous');
    assert.match(reported.message, /Ambiguous Card id prefix "abcdef01": 2 Cards match/);
    assert.doesNotMatch(reported.message, /Card not found/);
  }
});

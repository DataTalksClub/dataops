import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureIo, fakePortal, isolateConfig } from './helpers.mjs';
isolateConfig();
const { run } = await import('../src/cli.mjs');
const cards = await import('../src/commands/cards.mjs');

test('cards help documents archive and unarchive', () => {
  assert.match(cards.help, /archive <card-id>/);
  assert.match(cards.help, /unarchive <card-id>/);
});

test('cards archive posts the archive transition', async () => {
  const calls = fakePortal({
    'GET /api/cards/abc123': { card: { id: 'abc123', title: 'Guest', version: 4 } },
    'POST /api/cards/abc123/archive': { card: { id: 'abc123', title: 'Guest' } },
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'archive', 'abc123', '--json'], io), 0);
  assert.deepEqual(calls.map((call) => call.route), ['/api/cards/abc123', '/api/cards/abc123/archive']);
});

test('cards unarchive posts the unarchive transition', async () => {
  const calls = fakePortal({
    'GET /api/cards/abc123': { card: { id: 'abc123', title: 'Guest', version: 5 } },
    'POST /api/cards/abc123/unarchive': { card: { id: 'abc123', title: 'Guest' } },
  });
  const io = captureIo();
  assert.equal(await run(['cards', 'unarchive', 'abc123', '--json'], io), 0);
  assert.deepEqual(calls.map((call) => call.route), ['/api/cards/abc123', '/api/cards/abc123/unarchive']);
});

test('cards list hides archived Cards by default and shows them with --status or --all', async () => {
  const page = {
    cards: {
      items: [
        { id: 'active-1', status: 'active', title: 'Live' },
        { id: 'archived-1', status: 'archived', title: 'Paused guest' },
      ],
    },
  };
  fakePortal({ 'GET /api/cards': page });
  const io = captureIo();
  assert.equal(await run(['cards', 'list', '--json'], io), 0);
  assert.deepEqual(io.json().cards.map((card) => card.id), ['active-1']);

  fakePortal({ 'GET /api/cards': page });
  const withStatus = captureIo();
  assert.equal(await run(['cards', 'list', '--status', 'archived', '--json'], withStatus), 0);
  assert.deepEqual(withStatus.json().cards.map((card) => card.id), ['archived-1']);

  fakePortal({ 'GET /api/cards': page });
  const withAll = captureIo();
  assert.equal(await run(['cards', 'list', '--all', '--json'], withAll), 0);
  assert.deepEqual(withAll.json().cards.map((card) => card.id).sort(), ['active-1', 'archived-1']);
});

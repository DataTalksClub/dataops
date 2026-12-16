import assert from 'node:assert/strict';
import { test } from 'node:test';
import { captureIo, fakePortal, isolateConfig } from './helpers.mjs';
isolateConfig();
const { run } = await import('../src/cli.mjs');

const room = 'https://datatalks.club/events/1/live-qa/qna/';
const present = 'https://datatalks.club/events/1/live-qa/qna/present/';
const studio = 'https://datatalks.club/studio/events/1/qna/';
const description = `Zoom link: https://zoom.us/j/81000000001\n\nQ&A: ${room}\nQ&A host view: ${studio}\nQ&A presentation: ${present}`;
const links = { url: room, hostViewUrl: studio, presentUrl: present };

test('cards host-copy previews by default and rewrites the copy only with --apply', async () => {
  const calls = fakePortal({
    'GET /api/cards/test/host-copy': { state: 'planned', eventId: 'evt-1', description, changed: true, links },
    'POST /api/cards/test/host-copy': { state: 'synced', eventId: 'evt-1', description, changed: true, links },
  });
  const preview = captureIo();
  assert.equal(await run(['cards', 'host-copy', 'test'], preview), 0);
  assert.deepEqual([calls[0].method, calls[0].route], ['GET', '/api/cards/test/host-copy']);
  const text = preview.text();
  assert.match(text, /would change \(nothing written\): evt-1/);
  for (const line of [`Q&A: ${room}`, `Q&A host view: ${studio}`, `Q&A presentation: ${present}`, `  ${description.split('\n')[0]}`]) assert.ok(text.includes(line), text);
  calls.length = 0;
  const applied = captureIo();
  assert.equal(await run(['cards', 'host-copy', 'test', '--apply', '--json'], applied), 0);
  assert.deepEqual([calls[0].method, calls[0].route, calls[0].body], ['POST', '/api/cards/test/host-copy', {}]);
  assert.equal(applied.json().changed, true);
});

test('cards host-copy says why a copy was skipped or deferred', async () => {
  fakePortal({ 'GET /api/cards/test/host-copy': { state: 'skipped', reason: 'the Card has no entry on the host calendar' } });
  const skipped = captureIo();
  assert.equal(await run(['cards', 'host-copy', 'test'], skipped), 0);
  assert.match(skipped.text(), /skipped \(the Card has no entry on the host calendar\)/);
  fakePortal({ 'GET /api/cards/test/host-copy': { state: 'deferred', eventId: 'evt-1', reason: 'the Google event is gone' } });
  const deferred = captureIo();
  assert.equal(await run(['cards', 'host-copy', 'test'], deferred), 0);
  assert.match(deferred.text(), /deferred \(evt-1: the Google event is gone\)/);
});

test('cards host-copy names the private entry an invitation shared with guests gets', async () => {
  fakePortal({
    'GET /api/cards/test/host-copy': { state: 'planned', eventId: '', description, changed: true, links, where: 'entry' },
    'POST /api/cards/test/host-copy': { state: 'synced', eventId: 'entry-1', description, changed: true, links, where: 'entry' },
  });
  const preview = captureIo();
  assert.equal(await run(['cards', 'host-copy', 'test'], preview), 0);
  assert.match(preview.text(), /host entry to create \(nothing written\)/);
  assert.ok(preview.text().includes(`Q&A presentation: ${present}`), preview.text());
  const applied = captureIo();
  assert.equal(await run(['cards', 'host-copy', 'test', '--apply'], applied), 0);
  assert.match(applied.text(), /host entry written: entry-1/);
  fakePortal({ 'GET /api/cards/test/host-copy': { state: 'removal', eventId: 'entry-1' } });
  const removal = captureIo();
  assert.equal(await run(['cards', 'host-copy', 'test'], removal), 0);
  assert.match(removal.text(), /private entry to remove \(nothing written\): entry-1/);
});

test('calendar host-copies plans events not yet ended; --apply writes and --all adds past events', async () => {
  const calls = fakePortal({
    'POST /api/calendar-holds/host-copies': {
      dryRun: true, cards: 5, changed: 2, current: 1, skipped: 1, deferred: 1, removed: 1,
      rows: [
        { cardId: 'aaaa', title: 'Live Q&A', startIso: '2031-02-01T14:00:00.000Z', state: 'changed', links, where: 'copy' },
        { cardId: 'bbbb', title: 'Up to date', startIso: '2031-02-02T14:00:00.000Z', state: 'current' },
        { cardId: 'cccc', title: 'No room', startIso: '2031-02-03T14:00:00.000Z', state: 'skipped', reason: 'the Card carries no host links' },
        { cardId: 'dddd', title: 'Gone', startIso: null, state: 'deferred', reason: 'the Google event is gone' },
        { cardId: 'eeee', title: 'With a guest', startIso: '2031-02-04T14:00:00.000Z', state: 'changed', links, where: 'entry' },
        { cardId: 'ffff', title: 'No links left', startIso: '2031-02-05T14:00:00.000Z', state: 'removed', eventId: 'entry-9' },
      ],
    },
  });
  const plan = captureIo();
  assert.equal(await run(['calendar', 'host-copies'], plan), 0);
  assert.deepEqual(calls[0].body, { scope: 'upcoming', dryRun: true });
  const text = plan.text();
  assert.match(text, /Dry run \(nothing written\): host copies \(events not yet ended\): 5 examined, 2 to write, 1 up to date, 1 to remove, 1 skipped, 1 deferred/);
  assert.match(text, /copy to rewrite: aaaa Live Q&A \(2031-02-01\)/);
  assert.match(text, /private entry to write beside the invitation: eeee With a guest \(2031-02-04\)/);
  assert.match(text, /private entry to remove: ffff No links left \(2031-02-05\)/);
  assert.ok(text.includes(`    Q&A presentation: ${present}`), text);
  assert.match(text, /skipped: cccc No room \(2031-02-03\) \(the Card carries no host links\)/);
  assert.match(text, /deferred: dddd Gone \(the Google event is gone\)/);
  assert.ok(!text.includes('Up to date'), 'an up-to-date copy is only counted');

  calls.length = 0;
  const applied = captureIo();
  assert.equal(await run(['calendar', 'host-copies', '--all', '--apply'], applied), 0);
  assert.deepEqual(calls[0].body, { scope: 'all', dryRun: false });
  assert.match(applied.text(), /Host copies \(every event\): 5 examined, 2 written, 1 up to date, 1 removed, 1 skipped, 1 deferred/);
  assert.match(applied.text(), /copy rewritten: aaaa Live Q&A \(2031-02-01\)/);
  assert.match(applied.text(), /private entry written: eeee With a guest \(2031-02-04\)/);
  assert.match(applied.text(), /private entry removed: ffff No links left \(2031-02-05\)/);
});

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getClient } from '../src/db/client';
import { createCard, isShortCardId, resolveCardIdPrefix } from '../src/db/cards';
import { createTables, startLocal, stopLocal } from '../scripts/local-dynamodb';
import { templateLink } from './helpers/cardTemplate';
import { handler } from '../src/handler';

/**
 * Orin: `dataops cards time 97587f07 ...` answered "Card not found" while the
 * full id worked. Every /api/cards/:id route resolves a unique short prefix the
 * same way; an ambiguous prefix is a 409 naming the matches.
 */

const UNIQUE = '97587f07-1111-4222-8333-444455556666';
const TWIN_A = 'abcdef01-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const TWIN_B = 'abcdef01-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

async function invoke(method: string, path: string, body?: unknown) {
  const res = await handler({ httpMethod: method, path, body: body === undefined ? null : JSON.stringify(body), queryStringParameters: {} }, {});
  return { code: res.statusCode, data: JSON.parse(res.body) };
}

describe('short Card id prefixes', () => {
  let db: DynamoDBDocumentClient;
  before(async () => {
    db = await getClient(await startLocal());
    await createTables(db);
    for (const id of [UNIQUE, TWIN_A, TWIN_B]) {
      await createCard(db, { ...templateLink(), id, title: `Card ${id.slice(0, 4)}`, anchorDate: '2026-12-15' });
    }
  });
  after(stopLocal);

  it('only short hex prefixes are candidates', () => {
    assert.equal(isShortCardId('97587f07'), true);
    assert.equal(isShortCardId('97587f07-1111'), true);
    assert.equal(isShortCardId(UNIQUE), false);
    assert.equal(isShortCardId('9758'), false);
    assert.equal(isShortCardId('format-audit'), false);
  });

  it('resolves a unique prefix, reports none and ambiguous', async () => {
    assert.deepEqual(await resolveCardIdPrefix(db, '97587f07'), { kind: 'resolved', id: UNIQUE });
    assert.deepEqual(await resolveCardIdPrefix(db, UNIQUE), { kind: 'exact', id: UNIQUE });
    assert.deepEqual(await resolveCardIdPrefix(db, 'deadbeef'), { kind: 'none' });
    assert.deepEqual(await resolveCardIdPrefix(db, 'abcdef01'), { kind: 'ambiguous', matches: [TWIN_A, TWIN_B] });
    assert.deepEqual(await resolveCardIdPrefix(db, 'abcdef01-b'), { kind: 'resolved', id: TWIN_B });
  });

  it('cards show resolves a unique short prefix', async () => {
    const res = await invoke('GET', '/api/cards/97587f07');
    assert.equal(res.code, 200);
    assert.equal(res.data.card.id, UNIQUE);
  });

  it('cards time with a short prefix reaches body validation, not Card not found', async () => {
    const res = await invoke('POST', '/api/cards/97587f07/time', { at: '2026-12-15 18:00', allowBusyDay: 'yes' });
    assert.equal(res.code, 400, JSON.stringify(res.data));
    assert.equal(res.data.error, 'allowBusyDay must be boolean');
  });

  it('subroutes such as event-slots and redate-tasks resolve the prefix too', async () => {
    for (const path of ['/api/cards/97587f07/event-slots', '/api/cards/97587f07/redate-tasks']) {
      const res = await invoke('GET', path);
      assert.notEqual(res.code, 404, `${path}: ${JSON.stringify(res.data)}`);
    }
  });

  it('an ambiguous prefix is a clear 409 naming the matches, on every route', async () => {
    for (const [method, path, body] of [
      ['GET', '/api/cards/abcdef01', undefined],
      ['POST', '/api/cards/abcdef01/time', { at: '2026-12-15 18:00', allowBusyDay: 'yes' }],
    ] as const) {
      const res = await invoke(method, path, body);
      assert.equal(res.code, 409, `${path}: ${JSON.stringify(res.data)}`);
      assert.equal(res.data.code, 'card_id_ambiguous');
      assert.match(res.data.error, /Ambiguous Card id prefix "abcdef01": 2 Cards match/);
      assert.deepEqual(res.data.matches, [TWIN_A, TWIN_B]);
    }
  });

  it('an unknown prefix stays the ordinary 404', async () => {
    const res = await invoke('POST', '/api/cards/deadbeef/time', { at: '2026-12-15 18:00' });
    assert.equal(res.code, 404);
    assert.equal(res.data.code, 'card_not_found');
  });
});

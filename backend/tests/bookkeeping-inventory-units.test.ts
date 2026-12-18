import { before, after, describe, it } from 'node:test';
import assert from 'node:assert';
import { handler } from '../src/handler';
import { getClient } from '../src/db/client';
import { startLocal, stopLocal, createTables } from '../scripts/local-dynamodb';
import { putBookkeepingItem, putBookkeepingTransactionWithItems, sweepInventory, updateBookkeepingTransaction, listBookkeepingItems, getBookkeepingItem } from '../src/db/bookkeeping';
import { createInvoice } from '../src/invoices/store';
import type { Invoice } from '../src/invoices/model';
import { setBookkeepingStorageForTests } from '../src/routes/bookkeepingShared';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  deriveInventoryItems,
  isInInventory,
  leadingCount,
  splitAmount,
} from '../src/finance/inventory';
import { planUnitSplit } from '../src/finance/inventoryUnitSplit';

const invoke = (method: string, path: string, body?: unknown) =>
  handler({ httpMethod: method, path, headers: {}, body: body === undefined ? null : JSON.stringify(body), queryStringParameters: null }, {});
const read = async (method: string, path: string, body?: unknown) => JSON.parse((await invoke(method, path, body)).body);

const transaction = (overrides: Record<string, unknown>) => ({
  id: 'unit-fixture-tx',
  transactionDate: '2026-03-19',
  paidDate: '2026-03-19',
  counterparty: 'Synthetic Shop',
  description: 'Synthetic service',
  amount: '10.00',
  currency: 'EUR',
  entryType: 'expense',
  sourceType: 'manual',
  ...overrides,
});

const cents = (items: { amountEur?: unknown }[]) =>
  items.reduce((total, item) => total + Math.round(Number(item.amountEur) * 100), 0);

describe('one inventory item per physical unit', () => {
  it('splits an amount into unit amounts that always sum to it', () => {
    assert.deepEqual(splitAmount('100.00', 1), ['100.00']);
    assert.deepEqual(splitAmount('100.00', 2), ['50.00', '50.00']);
    // The spare cents go one each to the first units.
    assert.deepEqual(splitAmount('100.00', 3), ['33.34', '33.33', '33.33']);
    assert.deepEqual(splitAmount('0.05', 3), ['0.02', '0.02', '0.01']);
    assert.deepEqual(splitAmount('10', 4), ['2.50', '2.50', '2.50', '2.50']);
    // An amount recorded with four decimals splits in its own step.
    assert.deepEqual(splitAmount('1.0001', 2), ['0.5001', '0.5000']);
  });

  it('derives N candidates at the unit price from a structured quantity', () => {
    const one = deriveInventoryItems([transaction({ description: 'Laptop', amount: '900.00', quantity: 1 })]);
    assert.deepEqual(one.map((item) => [item.name, item.amount, item.unit, item.units]), [['Laptop', '900.00', undefined, undefined]]);

    const two = deriveInventoryItems([transaction({ description: 'Laptop', amount: '1800.00', quantity: 2 })]);
    assert.deepEqual(two.map((item) => [item.name, item.amount, item.amountEur, item.unit, item.units]), [
      ['Laptop', '900.00', '900.00', 1, 2],
      ['Laptop', '900.00', '900.00', 2, 2],
    ]);

    const uneven = deriveInventoryItems([transaction({ description: 'Desk lamp', amount: '100.00', quantity: 3 })]);
    assert.deepEqual(uneven.map((item) => item.amount), ['33.34', '33.33', '33.33']);
    assert.equal(cents(uneven), 10000);

    // A foreign-currency line splits its own amount and its EUR value separately.
    const foreign = deriveInventoryItems([transaction({ description: 'Laptop', amount: '100.01', currency: 'USD', amountEur: '90.01', quantity: 2 })]);
    assert.deepEqual(foreign.map((item) => [item.amount, item.amountEur]), [['50.01', '45.01'], ['50.00', '45.00']]);
  });

  it('never splits on a count that only appears in the text', () => {
    for (const description of ['2 x Laptop', '2x Laptop', 'Laptop, 2 Stück', 'Laptop Qty 2', 'Laptop (2 units)', '2 x 16 GB RAM kit for the laptop', 'Mini PC 4 x 1 TB']) {
      const items = deriveInventoryItems([transaction({ description, amount: '500.00' })]);
      assert.equal(items.length, 1, description);
      assert.equal(items[0].name, description);
      assert.equal(items[0].amount, '500.00');
    }
    // Bulk stock beyond the unit limit stays one line.
    assert.equal(deriveInventoryItems([transaction({ description: 'USB cable', amount: '500.00', quantity: 500 })]).length, 1);
  });

  it('reads a leading count only when a thing, not a measure, follows it', () => {
    assert.deepEqual(leadingCount('2 x Desk lamp'), { count: 2, rest: 'Desk lamp' });
    assert.deepEqual(leadingCount('3 × Monitor arm'), { count: 3, rest: 'Monitor arm' });
    assert.equal(leadingCount('2 x 16 GB RAM kit'), null);
    assert.equal(leadingCount('4 x 1 TB storage array'), null);
    assert.deepEqual(leadingCount('2x Desk lamp'), { count: 2, rest: 'Desk lamp' });
    assert.equal(leadingCount('Mini PC 4 x 1 TB'), null);
    assert.equal(leadingCount('1 x Desk lamp'), null);
  });
});

describe('inventory units, cancellation, credit notes and photos through the API', () => {
  let client: DynamoDBDocumentClient;
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  before(async () => {
    const port = await startLocal();
    client = await getClient(port);
    await createTables(client);
    process.env.BOOKKEEPING_DOCUMENTS_BUCKET = 'synthetic-inventory-bucket';
    setBookkeepingStorageForTests({
      send: async (command: any) => {
        const name = command.constructor.name;
        if (name === 'PutObjectCommand') objects.set(command.input.Key, { body: Buffer.from(command.input.Body), contentType: command.input.ContentType });
        if (name === 'DeleteObjectCommand') objects.delete(command.input.Key);
        if (name === 'GetObjectCommand') {
          const stored = objects.get(command.input.Key);
          if (!stored) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey' });
          return { Body: (async function* () { yield stored.body; })() };
        }
        return {};
      },
    } as never);
  });
  after(stopLocal);

  const inventory = async () => (await read('GET', '/api/bookkeeping/inventory')).items as any[];
  const ofTransaction = async (id: string) =>
    (await inventory()).filter((item) => item.transactionId === id).sort((a, b) => (a.unit || 0) - (b.unit || 0));

  it('adds one item per unit when the ledger gains a purchase of several', async () => {
    await putBookkeepingTransactionWithItems(client, { ...transaction({ description: 'Laptop', amount: '900.00', quantity: 1 }), id: 'unit-tx-one' }, []);
    await putBookkeepingTransactionWithItems(client, { ...transaction({ description: 'Laptop', amount: '1800.00', quantity: 2 }), id: 'unit-tx-two' }, []);
    await putBookkeepingTransactionWithItems(client, { ...transaction({ description: 'Desk lamp', amount: '100.00', quantity: 3 }), id: 'unit-tx-three' }, []);

    assert.deepEqual((await ofTransaction('unit-tx-one')).map((item) => [item.amount, item.unit]), [['900.00', undefined]]);
    const two = await ofTransaction('unit-tx-two');
    assert.deepEqual(two.map((item) => [item.name, item.amount, item.unit, item.units]), [['Laptop', '900.00', 1, 2], ['Laptop', '900.00', 2, 2]]);
    assert.notEqual(two[0].id, two[1].id);
    // Every unit keeps the same payment as its source.
    assert.ok(two.every((item) => item.source.transactionId === 'unit-tx-two' && item.source.amount === '1800.00'));
    const three = await ofTransaction('unit-tx-three');
    assert.deepEqual(three.map((item) => item.amount), ['33.34', '33.33', '33.33']);
    assert.equal(cents(three), 10000);

    // Later writes to the same ledger row and the sweep add nothing.
    const row = await getBookkeepingItem(client, 'bookkeeping', 'unit-tx-two');
    await updateBookkeepingTransaction(client, 'unit-tx-two', String(row!.updatedAt), { comment: 'checked' });
    const swept = await sweepInventory(client);
    assert.equal(swept.created.length, 0);
    assert.equal((await ofTransaction('unit-tx-two')).length, 2);
  });

  it('sweeps a purchase of several units into one item per unit, once', async () => {
    await putBookkeepingItem(client, 'bookkeeping', { ...transaction({ description: 'Monitor', amount: '500.01', quantity: 2 }), id: 'unit-tx-swept' });
    const first = await sweepInventory(client);
    assert.equal(first.created.filter((item) => item.transactionId === 'unit-tx-swept').length, 2);
    assert.deepEqual((await ofTransaction('unit-tx-swept')).map((item) => item.amount), ['250.01', '250.00']);
    assert.equal((await sweepInventory(client)).created.length, 0);
  });

  it('migrates items recorded as several units, keeping state, links and sums, idempotently', async () => {
    await putBookkeepingItem(client, 'bookkeeping', { ...transaction({ description: 'Synthetic workstations (2 units)', amount: '2000.01' }), id: 'unit-tx-legacy' });
    const legacy = {
      id: 'legacy-multi-unit', transactionId: 'unit-tx-legacy', manual: true, name: '2 x Synthetic workstation', type: 'computer',
      vendor: 'Synthetic Shop', acquisitionDate: '2026-03-19', amount: '2000.01', currency: 'EUR', amountEur: '2000.01',
      status: 'awaiting-delivery', awaitingDelivery: true, usage: 'active', notes: 'Expected next week.',
    };
    await putBookkeepingItem(client, 'inventory', legacy);
    await putBookkeepingItem(client, 'inventory', { ...legacy, id: 'legacy-ram-kit', name: '2 x 16 GB RAM kit', amount: '80.00', amountEur: '80.00' });
    const before = await inventory();

    assert.deepEqual(planUnitSplit(await listBookkeepingItems(client, 'inventory')).map((entry) => [entry.item.id, entry.count]), [['legacy-multi-unit', 2]]);
    const preview = await read('POST', '/api/bookkeeping/inventory/split-units', {});
    assert.deepEqual(preview, { items: 1, units: 2, applied: false });
    assert.equal((await inventory()).length, before.length);

    assert.deepEqual(await read('POST', '/api/bookkeeping/inventory/split-units', { apply: true }), { items: 1, units: 2, applied: true });
    const units = await ofTransaction('unit-tx-legacy');
    const split = units.filter((item) => item.name === 'Synthetic workstation');
    assert.deepEqual(split.map((item) => [item.amount, item.amountEur, item.unit, item.units]), [['1000.01', '1000.01', 1, 2], ['1000.00', '1000.00', 2, 2]]);
    // The first unit keeps the original id; both keep state, notes and the payment.
    assert.equal(split[0].id, 'legacy-multi-unit');
    assert.ok(split.every((item) => item.status === 'awaiting-delivery' && item.awaitingDelivery === true && item.manual === true
      && item.notes === 'Expected next week.' && item.source.transactionId === 'unit-tx-legacy'));
    assert.equal(cents(split), 200001);
    // The measure-prefixed name is one thing and stays.
    assert.equal(units.find((item) => item.id === 'legacy-ram-kit').name, '2 x 16 GB RAM kit');

    assert.deepEqual(await read('POST', '/api/bookkeeping/inventory/split-units', { apply: true }), { items: 0, units: 0, applied: true });
    assert.equal((await inventory()).length, before.length + 1);
  });

  it('records N items by hand for quantity N and refuses a count hidden in the name', async () => {
    await putBookkeepingItem(client, 'bookkeeping', { ...transaction({ description: 'Synthetic order', amount: '100.00' }), id: 'unit-tx-hand' });
    const add = (body: Record<string, unknown>) => invoke('POST', '/api/bookkeeping/inventory/items', { transactionId: 'unit-tx-hand', ...body });

    for (const quantity of [0, 51, 1.5, '2']) assert.equal((await add({ name: 'Webcam', quantity })).statusCode, 400);
    const refused = await add({ name: '2 x Webcam' });
    assert.equal(refused.statusCode, 400);
    assert.deepEqual(JSON.parse(refused.body).fields, ['quantity']);
    assert.equal((await add({ name: '2 x Webcam', quantity: 3 })).statusCode, 400);

    const created = JSON.parse((await add({ name: '3 x Webcam', quantity: 3, type: 'accessory', awaitingDelivery: true })).body).items;
    assert.deepEqual(created.map((item: any) => [item.name, item.amount, item.unit, item.units, item.status]), [
      ['Webcam', '33.34', 1, 3, 'awaiting-delivery'],
      ['Webcam', '33.33', 2, 3, 'awaiting-delivery'],
      ['Webcam', '33.33', 3, 3, 'awaiting-delivery'],
    ]);
    assert.equal(new Set(created.map((item: any) => item.id)).size, 3);
    assert.ok(created.every((item: any) => item.manual && item.source.transactionId === 'unit-tx-hand'));

    // A measure in front of the name is part of the name; so is a count the caller confirms as one unit.
    const kit = JSON.parse((await add({ name: '2 x 16 GB RAM kit' })).body).items;
    assert.deepEqual(kit.map((item: any) => [item.name, item.amount, item.units]), [['2 x 16 GB RAM kit', '100.00', undefined]]);
    const pack = JSON.parse((await add({ name: '2 x Cable pack', quantity: 1 })).body).items;
    assert.deepEqual(pack.map((item: any) => item.name), ['2 x Cable pack']);
  });

  it('cancels an undelivered item: it leaves the inventory and waits for the credit note', async () => {
    const [first, second] = (await ofTransaction('unit-tx-legacy')).filter((item) => item.name === 'Synthetic workstation');
    const heldBefore = (await inventory()).filter(isInInventory);

    // Something already received is returned, not cancelled.
    const received = (await ofTransaction('unit-tx-one'))[0];
    assert.equal((await invoke('PUT', `/api/bookkeeping/inventory/${received.id}`, { disposal: { kind: 'cancelled', date: '2026-04-01' } })).statusCode, 409);

    const cancelled = await read('PUT', `/api/bookkeeping/inventory/${first.id}`, { disposal: { kind: 'cancelled', date: '2026-04-01' } });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.cancelledDate, '2026-04-01');
    assert.equal(cancelled.credit, undefined);
    // The other unit of the same purchase is untouched.
    assert.equal((await read('GET', `/api/bookkeeping/inventory/${second.id}`)).status, 'awaiting-delivery');

    const heldAfter = (await inventory()).filter(isInInventory);
    assert.equal(heldAfter.length, heldBefore.length - 1);
    assert.equal(cents(heldBefore) - cents(heldAfter), 100001);
    assert.equal((await invoke('PUT', `/api/bookkeeping/inventory/${first.id}`, { cancelledDate: '2026-04-02' })).statusCode, 400);

    // Undoing the cancellation puts the item back on its way.
    const restored = await read('PUT', `/api/bookkeeping/inventory/${first.id}`, { removeDisposalId: cancelled.disposals[0].id });
    assert.equal(restored.status, 'awaiting-delivery');
    assert.equal(restored.cancelledDate, undefined);
  });

  const creditDraft = (id: string, amount: string, overrides: Partial<Invoice> = {}): Invoice => ({
    id, revision: 1, status: 'pending',
    fields: { counterparty: 'Synthetic Shop EU S.a r.l.', invoiceNumber: `SYN-CN-${id.slice(0, 4)}`, amount, currency: 'EUR', grossAmountEur: amount, transactionDate: '2026-04-06', subtype: 'Refund', archiveRequired: true, quantity: 1 },
    extraction: { method: 'synthetic', evidence: [], issues: [], documentType: 'credit_note', direction: 'expense' },
    source: { intakeItemIds: [], artifactId: `artifact-${id.slice(0, 4)}`, checksum: `sha256:${id}` },
    destinations: { dropbox: { state: 'pending', operationId: `dropbox-${id}` }, sheets: { state: 'pending', operationId: `sheets-${id}` } },
    audit: [], createdAt: '2026-04-06T00:00:00.000Z', updatedAt: '2026-04-06T00:00:00.000Z',
    ...overrides,
  });

  it('suggests, links and books the credit note so the purchase nets to zero', async () => {
    const units = (await ofTransaction('unit-tx-legacy')).filter((item) => item.name === 'Synthetic workstation');
    for (const unit of units)
      assert.equal((await invoke('PUT', `/api/bookkeeping/inventory/${unit.id}`, { disposal: { kind: 'cancelled', date: '2026-04-01' } })).statusCode, 200);

    // Nothing to offer until a credit note exists.
    assert.deepEqual((await read('GET', '/api/bookkeeping/inventory/credit-note-matches')).matches, []);

    const draftId = 'c1'.repeat(32);
    await createInvoice(client, creditDraft(draftId, '2000.01'));
    // A note for another seller or another amount is never offered.
    await createInvoice(client, creditDraft('c2'.repeat(32), '2000.01', { fields: { ...creditDraft('x', '2000.01').fields, counterparty: 'Other Seller Ltd' } }));
    await createInvoice(client, creditDraft('c3'.repeat(32), '5.00'));

    const { matches } = await read('GET', '/api/bookkeeping/inventory/credit-note-matches');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].creditNote.ref, draftId);
    assert.equal(matches[0].creditNote.state, 'in-review');
    // The note's own record asks for its match alone.
    const forNote = (ref: string) => handler({ httpMethod: 'GET', path: '/api/bookkeeping/inventory/credit-note-matches', headers: {}, body: null, queryStringParameters: { ref } }, {});
    assert.equal(JSON.parse((await forNote(draftId)).body).matches.length, 1);
    assert.deepEqual(JSON.parse((await forNote('c3'.repeat(32))).body).matches, []);
    assert.deepEqual([...matches[0].itemIds].sort(), units.map((unit) => unit.id).sort());
    // Suggesting never links.
    assert.ok((await ofTransaction('unit-tx-legacy')).every((item) => item.creditNote === undefined));

    // Only a supplier credit note links, and only to an item that went back or never came.
    assert.equal((await invoke('PUT', `/api/bookkeeping/inventory/${units[0].id}`, { creditNote: 'unit-tx-one' })).statusCode, 400);
    const held = (await ofTransaction('unit-tx-one'))[0];
    assert.equal((await invoke('PUT', `/api/bookkeeping/inventory/${held.id}`, { creditNote: draftId })).statusCode, 409);

    const first = await read('PUT', `/api/bookkeeping/inventory/${units[0].id}`, { creditNote: draftId });
    assert.equal(first.status, 'cancelled');
    assert.equal(first.credit.state, 'in-review');
    assert.equal(first.credit.invoiceId, draftId);
    // One of two units linked: the note is not covered yet.
    assert.deepEqual([first.credit.linkedItems, first.credit.linkedAmountEur, first.credit.balanced], [1, '1000.01', false]);
    await read('PUT', `/api/bookkeeping/inventory/${units[1].id}`, { creditNote: draftId });
    const both = (await ofTransaction('unit-tx-legacy')).filter((item) => item.name === 'Synthetic workstation');
    assert.ok(both.every((item) => item.credit.state === 'in-review' && item.credit.linkedItems === 2
      && item.credit.linkedAmountEur === '2000.01' && item.credit.balanced === true));
    assert.equal((await read('GET', '/api/bookkeeping/inventory/credit-note-matches')).matches.length, 0);

    // Publication books the note under the draft's id as a contra-expense.
    await putBookkeepingItem(client, 'bookkeeping', {
      ...transaction({ description: 'Credit note for the cancelled order', amount: '2000.01', counterparty: 'Synthetic Shop EU S.a r.l.', transactionDate: '2026-04-06', paidDate: undefined }),
      id: draftId, subtype: 'Refund', sourceType: 'invoice', sourceKey: `credit-note:SYN-CN-${draftId.slice(0, 4)}`, invoiceNumber: `SYN-CN-${draftId.slice(0, 4)}`,
    });
    const credited = (await ofTransaction('unit-tx-legacy')).filter((item) => item.name === 'Synthetic workstation');
    assert.ok(credited.every((item) => item.credit.state === 'booked' && item.credit.transactionId === draftId && item.credit.balanced === true));
    assert.equal(credited[0].credit.invoiceNumber, `SYN-CN-${draftId.slice(0, 4)}`);
    // The expense and its credit note cancel out, and the units are out of the inventory.
    const purchase = Math.round(Number(credited[0].source.amountEur) * 100);
    assert.equal(purchase - Math.round(Number(credited[0].credit.amountEur) * 100), 0);
    assert.equal(credited.some(isInInventory), false);

    const unlinked = await read('PUT', `/api/bookkeeping/inventory/${units[1].id}`, { creditNote: null });
    assert.equal(unlinked.credit, undefined);
    assert.equal(unlinked.creditNote, undefined);
    await read('PUT', `/api/bookkeeping/inventory/${units[1].id}`, { creditNote: draftId });
  });

  it('offers a booked credit note to a single returned item', async () => {
    const lamp = (await ofTransaction('unit-tx-three'))[0];
    await read('PUT', `/api/bookkeeping/inventory/${lamp.id}`, { disposal: { kind: 'returned', date: '2026-04-10' } });
    await putBookkeepingItem(client, 'bookkeeping', {
      ...transaction({ description: 'Refund for the returned lamp', amount: '33.34', transactionDate: '2026-04-12' }),
      id: 'unit-tx-lamp-credit', subtype: 'Refund', sourceType: 'credit-note', sourceKey: 'credit-note:SYN-CN-LAMP',
    });
    const { matches } = await read('GET', '/api/bookkeeping/inventory/credit-note-matches');
    const match = matches.find((candidate: any) => candidate.creditNote.ref === 'unit-tx-lamp-credit');
    assert.deepEqual(match.itemIds, [lamp.id]);
    assert.equal(match.creditNote.state, 'booked');
    const linked = await read('PUT', `/api/bookkeeping/inventory/${lamp.id}`, { creditNote: 'unit-tx-lamp-credit' });
    assert.deepEqual([linked.status, linked.credit.state, linked.credit.invoiceNumber, linked.credit.balanced], ['returned', 'booked', 'SYN-CN-LAMP', true]);
  });

  const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('synthetic-png')]);
  const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('synthetic-jpeg')]);
  const WEBP = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
  const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.from('synthetic')]);
  const photoBody = (bytes: Buffer, contentType = 'image/png') => ({ contentType, contentBase64: bytes.toString('base64') });

  it('stores, serves, replaces and removes the photo of an item', async () => {
    const [first, second] = await ofTransaction('unit-tx-two');
    const path = `/api/bookkeeping/inventory/${first.id}/photo`;
    assert.equal((await invoke('GET', path)).statusCode, 404);
    assert.equal((await invoke('DELETE', path)).statusCode, 404);
    assert.equal((await invoke('PUT', '/api/bookkeeping/inventory/no-such-item/photo', photoBody(PNG))).statusCode, 404);

    const stored = await read('PUT', path, photoBody(PNG));
    assert.equal(stored.photo.contentType, 'image/png');
    assert.equal(stored.photo.sizeBytes, PNG.length);
    assert.equal(stored.photo.key, undefined);
    assert.equal(objects.size, 1);
    const [key] = [...objects.keys()];
    assert.match(key, new RegExp(`^inventory-photos/${first.id}/[0-9a-f-]+\\.png$`));

    const served = await invoke('GET', path);
    assert.equal(served.statusCode, 200);
    assert.equal(served.isBase64Encoded, true);
    assert.equal(served.headers?.['Content-Type'], 'image/png');
    assert.equal(served.headers?.['Cache-Control'], 'private, no-store');
    assert.deepEqual(Buffer.from(served.body, 'base64'), PNG);

    // The list names the photo without its storage key; the other unit has its own slot.
    const listed = await ofTransaction('unit-tx-two');
    assert.equal(listed.find((item) => item.id === first.id).photo.version, stored.photo.version);
    assert.equal(listed.find((item) => item.id === second.id).photo, undefined);

    // The declared type is ignored: the bytes decide. Replacing drops the old object.
    const replaced = await read('PUT', path, photoBody(JPEG, 'image/png'));
    assert.equal(replaced.photo.contentType, 'image/jpeg');
    assert.notEqual(replaced.photo.version, stored.photo.version);
    assert.equal(objects.size, 1);
    assert.equal(objects.has(key), false);
    assert.equal((await read('PUT', path, photoBody(WEBP))).photo.contentType, 'image/webp');

    // A photo survives the item leaving the inventory.
    const exited = await read('PUT', `/api/bookkeeping/inventory/${first.id}`, { disposal: { kind: 'returned', date: '2026-05-01' } });
    assert.equal(exited.photo.contentType, 'image/webp');

    const removed = await read('DELETE', path);
    assert.equal(removed.photo, undefined);
    assert.equal(objects.size, 0);
    assert.equal((await invoke('GET', path)).statusCode, 404);
  });

  it('refuses photos that are not a supported image or are too large', async () => {
    const [, second] = await ofTransaction('unit-tx-two');
    const path = `/api/bookkeeping/inventory/${second.id}/photo`;
    const heic = await invoke('PUT', path, photoBody(HEIC, 'image/heic'));
    assert.equal(heic.statusCode, 415);
    assert.match(JSON.parse(heic.body).error, /HEIC/);
    assert.equal((await invoke('PUT', path, photoBody(Buffer.from('%PDF-1.4 not a photo'), 'image/jpeg'))).statusCode, 415);
    assert.equal((await invoke('PUT', path, photoBody(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), 'image/svg+xml'))).statusCode, 415);
    assert.equal((await invoke('PUT', path, {})).statusCode, 400);
    assert.equal((await invoke('PUT', path, { contentBase64: 'not base64!' })).statusCode, 400);
    const large = Buffer.concat([JPEG, Buffer.alloc(4 * 1024 * 1024)]);
    assert.equal((await invoke('PUT', path, photoBody(large, 'image/jpeg'))).statusCode, 413);
    assert.equal(objects.size, 0);
    assert.equal((await read('GET', `/api/bookkeeping/inventory/${second.id}`)).photo, undefined);
  });

  it('removes the stored photo with its item', async () => {
    const [, second] = await ofTransaction('unit-tx-two');
    await read('PUT', `/api/bookkeeping/inventory/${second.id}/photo`, photoBody(PNG));
    assert.equal(objects.size, 1);
    assert.equal((await invoke('DELETE', `/api/bookkeeping/inventory/${second.id}`)).statusCode, 204);
    assert.equal(objects.size, 0);
  });
});

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { buildMonthTable, classify, exceptionDigest, type BankTx, type ClassificationRule, type ManualDecisions } from '../src/reconcile/month';
import { getConfig, saveConfig, setWithdrawalDestination, validateConfig } from '../src/reconcile/monthService';
import { destinationFromPayeeName, normalizeDestination, resolveWithdrawalDestination } from '../src/reconcile/withdrawalDestination';

const bank = (key: string, overrides: Partial<BankTx> = {}): BankTx => ({
  key, accountId: 'finom', statementId: 'stmt', date: '2026-10-05', amount: '-100.00', currency: 'EUR', counterparty: 'Synthetic Owner', ...overrides,
});
const none = (): ManualDecisions => ({ pairs: [], rejected: [], exceptions: {}, proofs: {} });
const OWNER: ClassificationRule = { id: 'owner', kind: 'owner_withdrawal', direction: 'out', counterparty: 'synthetic owner', category: 'Owner withdrawal' };
const OWNER_PENSION: ClassificationRule = { ...OWNER, id: 'owner-pension', reference: 'pension', destination: 'sparkasse' };
const table = (rows: BankTx[], rules: ClassificationRule[], withdrawalDestinations?: Record<string, string>) =>
  buildMonthTable({ period: '2026-10', bank: rows, ledger: [], decisions: none(), rules, ...(withdrawalDestinations ? { withdrawalDestinations } : {}) });

/** The one stored reconcile-config record, enough for getConfig and saveConfig. */
function configClient(): DynamoDBDocumentClient {
  let stored: Record<string, unknown> | undefined;
  return {
    send: async (command: { constructor: { name: string }; input: { Item?: Record<string, unknown> } }) => {
      if (command.constructor.name === 'PutCommand') { stored = command.input.Item; return {}; }
      return { Item: stored, Items: stored ? [stored] : [] };
    },
  } as unknown as DynamoDBDocumentClient;
}

describe('owner withdrawal destination', () => {
  it('accepts short account codes only', () => {
    assert.equal(normalizeDestination(' N26 '), 'n26');
    assert.equal(normalizeDestination('trade-republic'), 'trade-republic');
    for (const bad of ['', 'DE00 1234', 'a/b', 'x'.repeat(25), null, undefined]) assert.equal(normalizeDestination(bad), null);
  });

  it('reads a bank the payee label names in parentheses and nothing else', () => {
    assert.equal(destinationFromPayeeName('Synthetic Owner (Revolut)'), 'revolut');
    assert.equal(destinationFromPayeeName('Synthetic Owner (n26)'), 'n26');
    assert.equal(destinationFromPayeeName('Synthetic Owner (savings) (Sparkasse)'), 'sparkasse');
    assert.equal(destinationFromPayeeName('Synthetic Owner'), null);
    assert.equal(destinationFromPayeeName('Revolut Synthetic Owner'), null, 'a bank name outside parentheses is no payee label');
    assert.equal(destinationFromPayeeName('Synthetic Owner (Unknown Bank)'), null);
  });

  it('prefers a set destination over the rule, and the rule over the payee label', () => {
    assert.deepEqual(resolveWithdrawalDestination({ set: 'n26', rule: 'sparkasse', counterparty: 'Owner (Revolut)' }), { code: 'n26', source: 'set' });
    assert.deepEqual(resolveWithdrawalDestination({ rule: 'sparkasse', counterparty: 'Owner (Revolut)' }), { code: 'sparkasse', source: 'rule' });
    assert.deepEqual(resolveWithdrawalDestination({ counterparty: 'Owner (Revolut)' }), { code: 'revolut', source: 'payee-name' });
    assert.equal(resolveWithdrawalDestination({ counterparty: 'Owner' }), null);
  });

  it('carries a rule destination on the classification of owner withdrawals only', () => {
    assert.equal(classify(bank('b', { reference: 'Pension' }), [OWNER_PENSION, OWNER])?.destination, 'sparkasse');
    assert.equal(classify(bank('b', { reference: 'hello' }), [OWNER_PENSION, OWNER])?.destination, undefined);
    const fee: ClassificationRule = { id: 'fee', kind: 'bank_fee', counterparty: 'synthetic owner', destination: 'n26' };
    assert.equal(classify(bank('b'), [fee])?.destination, undefined);
  });

  it('puts the destination on owner withdrawal rows and leaves an unknown one absent', () => {
    const rows = [
      bank('b-label', { counterparty: 'Synthetic Owner (Revolut)' }),
      bank('b-rule', { reference: 'Pension' }),
      bank('b-set', { reference: 'hey' }),
      bank('b-unknown', { reference: 'hey' }),
      bank('b-vendor', { counterparty: 'Synthetic Vendor (Revolut)' }),
    ];
    const result = table(rows, [OWNER_PENSION, OWNER], { 'b-set': 'n26', 'b-vendor': 'n26' });
    const byId = Object.fromEntries(result.rows.map((row) => [row.id, row]));
    assert.deepEqual(byId['b-label'].withdrawalDestination, { code: 'revolut', source: 'payee-name' });
    assert.deepEqual(byId['b-rule'].withdrawalDestination, { code: 'sparkasse', source: 'rule' });
    assert.deepEqual(byId['b-set'].withdrawalDestination, { code: 'n26', source: 'set' });
    assert.equal(byId['b-unknown'].withdrawalDestination, undefined);
    assert.equal(byId['b-unknown'].exception?.kind, 'owner_withdrawal');
    assert.equal(byId['b-vendor'].withdrawalDestination, undefined, 'only owner withdrawals carry a destination');
  });

  it('changes no reconciliation result: statuses, counters and the exception digest stay the same', () => {
    const rows = [bank('b-one', { reference: 'hey' }), bank('b-two', { counterparty: 'Synthetic Owner (Revolut)' })];
    const plain = table(rows, [OWNER]);
    const annotated = table(rows, [OWNER], { 'b-one': 'sparkasse' });
    assert.deepEqual(annotated.counters, plain.counters);
    assert.deepEqual(annotated.rows.map((row) => row.status), plain.rows.map((row) => row.status));
    assert.equal(exceptionDigest(annotated), exceptionDigest(plain));
  });

  it('validates destinations in the stored config', () => {
    assert.deepEqual(validateConfig({ rules: [OWNER_PENSION], withdrawalDestinations: { 'bank-key-1': 'n26' } }), []);
    assert.match(validateConfig({ rules: [{ ...OWNER, destination: 'DE00 0000' }] }).join(), /rule 0 destination/);
    assert.match(validateConfig({ withdrawalDestinations: { 'bank-key-1': 'not a code' } }).join(), /withdrawalDestinations\.bank-key-1/);
    assert.match(validateConfig({ withdrawalDestinations: ['n26'] }).join(), /withdrawalDestinations must be an object/);
  });

  it('sets and clears one destination without touching rules, and a rules update keeps the destinations', async () => {
    const client = configClient();
    await saveConfig(client, { rules: [OWNER] }, 'tester');
    await setWithdrawalDestination(client, 'bank-key-1', 'N26', 'tester');
    await setWithdrawalDestination(client, 'bank-key-2', 'sparkasse', 'tester');
    assert.deepEqual((await getConfig(client)).withdrawalDestinations, { 'bank-key-1': 'n26', 'bank-key-2': 'sparkasse' });
    assert.deepEqual((await getConfig(client)).rules, [OWNER]);
    await saveConfig(client, { rules: [OWNER_PENSION, OWNER] }, 'tester');
    assert.deepEqual((await getConfig(client)).withdrawalDestinations, { 'bank-key-1': 'n26', 'bank-key-2': 'sparkasse' });
    await setWithdrawalDestination(client, 'bank-key-1', '', 'tester');
    assert.deepEqual((await getConfig(client)).withdrawalDestinations, { 'bank-key-2': 'sparkasse' });
    await assert.rejects(setWithdrawalDestination(client, 'bank-key-2', 'DE00 0000', 'tester'), /short account code/);
    await assert.rejects(setWithdrawalDestination(client, '', 'n26', 'tester'), /bankKey is required/);
  });
});

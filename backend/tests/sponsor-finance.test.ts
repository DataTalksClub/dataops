import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  berlinDate,
  displayMoney,
  invoiceIdentity,
  MAX_PAYMENT_LINK_TRANSACTION_ACTIONS,
  PAYMENT_LINK_LIMIT,
  paymentIdentity,
  realDate,
  scaledMoney,
} from '../src/sponsorFinance/core';
import { handleSponsorFinanceRoutes } from '../src/routes/sponsorFinance';
import { OMITTED_ENTITIES } from '../src/export/portable';
import { classifyFinance, listFinanceCandidates, validateEvidence, validateWaitingOn } from '../src/sponsorFinance/repository';
import { deriveFollowUp, deriveStates } from '../src/sponsorFinance/followUp';
import { relatedDealTasks } from '../src/sponsorFinance/paymentFollowUp';
import {
  THANK_YOU_SOP_ID,
  THANK_YOU_TEMPLATE_ID,
  THANK_YOU_TEMPLATE_MARKDOWN,
  deriveThankYou,
} from '../src/sponsorFinance/thankYou';
import { templateParser } from '../src/docs/templatePlaceholders';
import {
  FINOM_PAID_INSTRUCTION_DOC_ID,
  finomPaidTaskActions,
  finomPaidTaskDescription,
  resolveDealOwnerId,
} from '../src/sponsorFinance/finomPaidTask';

describe('sponsor finance contracts', () => {
  it('finds related deal Tasks on a page beyond the former 5,000-row limit', async () => {
    const task = { id: 'synthetic-task', status: 'waiting' };
    const cursor = (page: number) => ({ PK: `TASK#unrelated-${page}`, SK: `TASK#unrelated-${page}` });
    let pages = 0;
    const client = { send: async ({ input }: { input: {
      ConsistentRead: boolean;
      FilterExpression: string;
      ExpressionAttributeValues: Record<string, string>;
      ExclusiveStartKey?: ReturnType<typeof cursor>;
    } }) => {
      assert.equal(input.ConsistentRead, true);
      assert.match(input.FilterExpression, /subject\.id = :dealId/);
      assert.equal(input.ExpressionAttributeValues[':dealId'], 'synthetic-deal');
      assert.equal(input.ExpressionAttributeValues[':waiting'], 'waiting');
      assert.deepEqual(input.ExclusiveStartKey, pages === 0 ? undefined : cursor(pages));
      pages++;
      if (pages <= 26) return { Items: [], ScannedCount: 200, LastEvaluatedKey: cursor(pages) };
      return { Items: [task], ScannedCount: 1 };
    } };
    assert.deepEqual(await relatedDealTasks(client as never, 'synthetic-deal'), [task]);
    assert.equal(pages, 27);
  });

  it('propagates an upstream failure during deal Task pagination', async () => {
    const failure = new Error('DynamoDB unavailable');
    const client = { send: async ({ input }: { input: { ExclusiveStartKey?: unknown } }) => {
      if (input.ExclusiveStartKey) throw failure;
      return { Items: [], LastEvaluatedKey: { PK: 'TASK#cursor', SK: 'TASK#cursor' } };
    } };
    await assert.rejects(relatedDealTasks(client as never, 'synthetic-deal'), (error) => error === failure);
  });

  it('uses exact four-place scaled integer money arithmetic', () => {
    assert.equal(scaledMoney('1'), 10_000n);
    assert.equal(scaledMoney('1.0'), 10_000n);
    assert.equal(scaledMoney('1.0000'), 10_000n);
    assert.equal(scaledMoney('999999999999.9999'), 9_999_999_999_999_999n);
    assert.equal(displayMoney(scaledMoney('10.1250') - scaledMoney('0.125')), '10');
    for (const invalid of ['0', '-1', '+1', '01', '1e2', ' 1', '1.00000', '1000000000000']) {
      assert.throws(() => scaledMoney(invalid), invalid);
    }
    assert.equal(scaledMoney('0', true), 0n);
  });

  it('keeps the 20-link contract within the current DynamoDB transaction limit', () => {
    assert.equal(PAYMENT_LINK_LIMIT, 20);
    assert.equal(MAX_PAYMENT_LINK_TRANSACTION_ACTIONS, 51);
    assert.ok(MAX_PAYMENT_LINK_TRANSACTION_ACTIONS <= 100);
  });

  it('validates real dates and formats the Europe/Berlin date deterministically', () => {
    assert.equal(realDate('2024-02-29'), true);
    assert.equal(realDate('2026-02-29'), false);
    assert.equal(realDate('2026-13-01'), false);
    assert.equal(berlinDate(new Date('2026-07-30T22:30:00.000Z')), '2026-07-31');
    assert.equal(berlinDate(new Date('2026-03-29T00:30:00.000Z')), '2026-03-29');
    assert.equal(berlinDate(new Date('2026-03-29T22:30:00.000Z')), '2026-03-30');
    assert.equal(berlinDate(new Date('2026-10-25T22:30:00.000Z')), '2026-10-25');
  });

  it('binds invoice and payment identities to their exact authority fields', () => {
    const invoice = {
      id: 'invoice-1',
      status: 'active',
      documentType: 'invoice',
      sha256: 'a'.repeat(64),
      objectVersionId: 'version-1',
      verifiedByteSize: 500,
      updatedAt: 'ignored',
    };
    assert.equal(invoiceIdentity(invoice), invoiceIdentity({ ...invoice, updatedAt: 'changed' }));
    assert.notEqual(invoiceIdentity(invoice), invoiceIdentity({ ...invoice, objectVersionId: 'version-2' }));
    const payment = {
      id: 'payment-1',
      updatedAt: '2026-07-30T10:00:00.000Z',
      amount: '10.0000',
      currency: 'EUR',
    };
    assert.notEqual(paymentIdentity(payment), paymentIdentity({ ...payment, amount: '10.0001' }));
    assert.throws(() => paymentIdentity({ ...payment, currency: 'eur' }));
  });

  it('checks the default-off flag before any database read', async () => {
    const previous = process.env.SPONSOR_FINANCE_ENABLED;
    delete process.env.SPONSOR_FINANCE_ENABLED;
    let calls = 0;
    const response = await handleSponsorFinanceRoutes(
      '/api/sponsor-crm/deals/booking-1/finance',
      'GET',
      { headers: { 'x-user-id': 'admin-1' }, body: null },
      { send: async () => { calls++; throw new Error('must not read'); } } as never,
    );
    if (previous === undefined) delete process.env.SPONSOR_FINANCE_ENABLED;
    else process.env.SPONSOR_FINANCE_ENABLED = previous;
    assert.equal(response?.statusCode, 404);
    assert.equal(calls, 0);
    assert.deepEqual(JSON.parse(response!.body), { error: 'Finance follow-through is disabled' });
  });

  it('accepts receipt metadata idempotency from JSON and rejects header-only keys', async () => {
    const previous = process.env.SPONSOR_FINANCE_ENABLED;
    process.env.SPONSOR_FINANCE_ENABLED = 'true';
    try {
      let reads = 0;
      const client = {
        send: async () => {
          reads++;
          return { Item: { role: 'admin' } };
        },
      };
      const path = '/api/sponsor-crm/finance/receipts/receipt-unit-test/metadata';
      const headerOnly = await handleSponsorFinanceRoutes(path, 'PUT', {
        headers: { 'x-user-id': 'admin-1', 'idempotency-key': 'header-only-key-0123456789' },
        body: JSON.stringify({ expectedUpdatedAt: '2026-10-01T00:00:00.000Z',
          counterparty: 'Synthetic Company', description: 'Synthetic service' }),
      }, client as never);
      assert.equal(headerOnly?.statusCode, 400);
      assert.equal(reads, 1);

      reads = 0;
      const bodyKey = await handleSponsorFinanceRoutes(path, 'PUT', {
        headers: { 'x-user-id': 'admin-1' },
        body: JSON.stringify({ expectedUpdatedAt: '2026-10-01T00:00:00.000Z',
          counterparty: 'Synthetic Company', description: 'Synthetic service',
          idempotencyKey: 'body-idempotency-key-0123456789' }),
      }, { send: async () => {
        reads++;
        if (reads === 1) return { Item: { role: 'admin' } };
        return {};
      } } as never);
      assert.equal(bodyKey?.statusCode, 404);
      assert.equal(reads, 2);
    } finally {
      if (previous === undefined) delete process.env.SPONSOR_FINANCE_ENABLED;
      else process.env.SPONSOR_FINANCE_ENABLED = previous;
    }
  });

  it('records reference-only receipt JSON as ledger statementRef using a stubbed database', async () => {
    const previous = process.env.SPONSOR_FINANCE_ENABLED;
    process.env.SPONSOR_FINANCE_ENABLED = 'true';
    const state = { id: 'synthetic-deal', recordType: 'sponsor-finance', dealId: 'synthetic-deal',
      version: 1, invoiceRequirement: 'required', amountDue: '100', currency: 'EUR', taxMode: 'not-applicable',
      issuedOn: '2026-10-01', paymentLinkIds: [], recordedPaymentIds: [] };
    const deal = { id: 'synthetic-deal', active: true, status: 'agreed', owner: 'admin-1' };
    const writes: any[] = [];
    const client = { send: async (command: { constructor: { name: string }; input: any }) => {
      const name = command.constructor.name;
      if (name === 'GetCommand') {
        const pk = command.input.Key.PK;
        return { Item: pk.startsWith('USER#') ? { id: 'admin-1', role: 'admin' }
          : pk === 'SPONSOR_FINANCE#synthetic-deal' ? state
          : pk === 'DEAL#synthetic-deal' ? deal : undefined };
      }
      if (name === 'TransactGetCommand') return { Responses: [{ Item: state }, { Item: deal }] };
      if (name === 'TransactWriteCommand') { writes.push(command.input); return {}; }
      if (name === 'QueryCommand' || name === 'ScanCommand') return { Items: [], ScannedCount: 0 };
      assert.fail(`Unexpected database command: ${name}`);
    } };
    const base = { dealVersion: 1, expectedVersion: 1, receivedOn: '2026-10-01', amount: '40',
      currency: 'EUR', counterparty: 'Synthetic Sponsor' };
    const request = (data: Record<string, unknown>) => handleSponsorFinanceRoutes(
      '/api/sponsor-crm/deals/synthetic-deal/finance/receipts', 'POST', {
        headers: { 'x-user-id': 'admin-1', 'idempotency-key': 'synthetic-receipt-key-0123456789' },
        body: JSON.stringify({ ...base, ...data }),
      }, client as never);
    try {
      const response = await request({ reference: 'synthetic-bank:account:txn-1' });
      assert.equal(response?.statusCode, 200, response?.body);
      assert.equal(writes.length, 1);
      const ledger = writes[0].TransactItems.find((item: any) => item.Put?.Item.sourceType === 'sponsor-receipt').Put.Item;
      assert.equal(ledger.statementRef, 'synthetic-bank:account:txn-1');
      assert.equal(ledger.sourceKey, ledger.statementRef);
      assert.equal(ledger.amount, '40');
      for (const reference of [undefined, '', ' ', 'x'.repeat(201)]) {
        const invalid = await request({ reference });
        assert.equal(invalid?.statusCode, 400);
        assert.match(JSON.parse(invalid!.body).error, /Receipt reference is required/);
      }
      for (const data of [{ statementRef: 'synthetic-bank:txn' },
        { reference: 'synthetic-bank:txn', statementRef: 'synthetic-bank:txn' },
        { reference: 'synthetic-bank:txn', statementRef: 'different' }]) {
        const invalid = await request(data);
        assert.equal(invalid?.statusCode, 400);
        assert.match(JSON.parse(invalid!.body).error, /Use reference in receipt JSON/);
      }
      assert.equal(writes.length, 1, 'invalid inputs must not reach a write');
    } finally {
      if (previous === undefined) delete process.env.SPONSOR_FINANCE_ENABLED;
      else process.env.SPONSOR_FINANCE_ENABLED = previous;
    }
  });

  it('explicitly omits every sponsor-finance record family from public restore data', () => {
    for (const name of [
      'sponsor_finance_state',
      'sponsor_finance_links',
      'sponsor_finance_recorded_payments',
      'sponsor_finance_claims',
      'sponsor_finance_history',
      'sponsor_finance_receipts',
      'sponsor_finance_alerts',
    ]) assert.ok(OMITTED_ENTITIES.includes(name), name);
  });

  it('reports an unprovable transaction result as an explicit redacted unknown outcome', async () => {
    let gets = 0;
    const client = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'GetCommand') {
          gets++;
          if (gets <= 3) return {};
          throw Object.assign(new Error('synthetic disconnect'), { name: 'TimeoutError' });
        }
        throw Object.assign(new Error('synthetic uncertain write'), { name: 'TimeoutError' });
      },
    };
    await assert.rejects(
      () => classifyFinance(client as never, {
        actorId: 'admin-1',
        dealId: 'booking-1',
        dealVersion: 1,
        idempotencyKey: 'unknown-0123456789abcdef',
        body: { invoiceRequirement: 'not-required' },
      }),
      (error: Error & { statusCode?: number; outcome?: string }) => (
        error.statusCode === 503
        && error.outcome === 'outcome_unknown'
        && !error.message.includes('synthetic')
      ),
    );
  });

  it('keeps TransactionInProgress ambiguous until the durable receipt proves success', async () => {
    const client = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'GetCommand') return {};
        throw Object.assign(new Error('still processing'), { name: 'TransactionInProgressException' });
      },
    };
    await assert.rejects(
      () => classifyFinance(client as never, {
        actorId: 'admin-1',
        dealId: 'booking-1',
        dealVersion: 1,
        idempotencyKey: 'in-progress-0123456789abcdef',
        body: { invoiceRequirement: 'not-required' },
      }),
      (error: Error & { statusCode?: number; outcome?: string }) =>
        error.statusCode === 503 && error.outcome === 'outcome_unknown',
    );
  });

  it('maps only a proven conditional transaction cancellation to a safe conflict', async () => {
    const client = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'GetCommand') return {};
        throw Object.assign(new Error('cancelled'), {
          name: 'TransactionCanceledException',
          CancellationReasons: [{ Code: 'None' }, { Code: 'ConditionalCheckFailed' }],
        });
      },
    };
    await assert.rejects(
      () => classifyFinance(client as never, {
        actorId: 'admin-1',
        dealId: 'booking-1',
        dealVersion: 1,
        idempotencyKey: 'conditional-0123456789abcdef',
        body: { invoiceRequirement: 'not-required' },
      }),
      (error: Error & { statusCode?: number }) => error.statusCode === 409,
    );
  });

  it('fails bounded candidate discovery on a repeated storage cursor', async () => {
    let scans = 0;
    const client = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name !== 'ScanCommand') return {};
        scans++;
        return {
          Items: [],
          ScannedCount: 1,
          LastEvaluatedKey: { PK: 'BOOKKEEPING#cycle', SK: 'BOOKKEEPING#cycle' },
        };
      },
    };
    await assert.rejects(
      () => listFinanceCandidates(client as never, { kind: 'transaction', currency: 'EUR', limit: 10 }),
      (error: Error & { statusCode?: number }) => error.statusCode === 503,
    );
    assert.equal(scans, 2);
  });

  it('enforces the 5,000-row discovery budget in each DynamoDB Scan request', async () => {
    const limits: number[] = [];
    const oversizedTerminalClient = {
      send: async (command: { constructor: { name: string }; input: { Limit?: number } }) => {
        assert.equal(command.constructor.name, 'ScanCommand');
        limits.push(Number(command.input.Limit));
        return { Items: [], ScannedCount: 5_001 };
      },
    };
    await assert.rejects(
      () => listFinanceCandidates(oversizedTerminalClient as never, {
        kind: 'transaction', currency: 'EUR', limit: 10,
      }),
      (error: Error & { statusCode?: number }) => error.statusCode === 503,
    );
    assert.deepEqual(limits, [5_001]);

    let page = 0;
    const remainingBudgetClient = {
      send: async (command: { constructor: { name: string }; input: { Limit?: number } }) => {
        assert.equal(command.constructor.name, 'ScanCommand');
        limits.push(Number(command.input.Limit));
        page++;
        return page === 1
          ? { Items: [], ScannedCount: 4_999, LastEvaluatedKey: { PK: 'next', SK: 'next' } }
          : { Items: [], ScannedCount: 2 };
      },
    };
    await assert.rejects(
      () => listFinanceCandidates(remainingBudgetClient as never, {
        kind: 'transaction', currency: 'EUR', limit: 10,
      }),
      (error: Error & { statusCode?: number }) => error.statusCode === 503,
    );
    assert.deepEqual(limits, [5_001, 5_001, 2]);
  });

  it('derives exactly one next money step and who owns it', () => {
    const today = '2026-10-14';
    const base = { invoiceState: 'to-request' as const, paymentState: 'unpaid' as const };
    assert.deepEqual(deriveFollowUp({ ...base, invoiceState: 'unclassified', paymentState: 'not-applicable', dealStatus: 'agreed' }, today), { code: 'classify', party: 'us' });
    assert.deepEqual(deriveFollowUp({ ...base, invoiceState: 'unclassified', paymentState: 'not-applicable', dealStatus: 'open' }, today), { code: 'none', party: 'none' });
    assert.deepEqual(deriveFollowUp({ ...base, deliveredOn: '2026-10-01' }, today), { code: 'send-invoice', party: 'us', since: '2026-10-01' });
    assert.deepEqual(deriveFollowUp({ ...base, deliveredOn: '2026-10-20' }, today), { code: 'invoice-later', party: 'none' });
    assert.deepEqual(deriveFollowUp({ ...base, requestBy: '2026-12-01' }, today), { code: 'invoice-later', party: 'none', since: '2026-12-01' });
    assert.deepEqual(
      deriveFollowUp({ ...base, waitingOn: { party: 'sponsor', reason: 'billing-details', since: '2026-09-07' }, deliveredOn: '2026-08-24' }, today),
      { code: 'await-sponsor', party: 'sponsor', since: '2026-09-07', reason: 'billing-details' },
    );
    const issued = { sentOn: '2026-09-01', invoiceState: 'issued' as const, paymentState: 'unpaid' as const, dueOn: '2026-09-20' };
    assert.deepEqual(deriveFollowUp({ ...issued, sentOn: undefined }, today), { code: 'send-invoice', party: 'us' });
    assert.deepEqual(deriveFollowUp({ ...base, dealStatus: 'agreed' }, today), { code: 'send-invoice', party: 'us' });
    assert.deepEqual(deriveFollowUp(issued, today), { code: 'payment-follow-up', party: 'us', since: '2026-09-20', daysOverdue: 24 });
    assert.deepEqual(
      deriveFollowUp({ ...issued, waitingOn: { party: 'us', reason: 'payment-link', since: '2026-09-25' } }, today),
      { code: 'unblock', party: 'us', since: '2026-09-25', reason: 'payment-link' },
    );
    assert.deepEqual(
      deriveFollowUp({ ...issued, dueOn: '2026-11-04', waitingOn: { party: 'sponsor', reason: 'payment-details', since: '2026-10-06' } }, today),
      { code: 'await-sponsor', party: 'sponsor', since: '2026-10-06', reason: 'payment-details' },
    );
    assert.deepEqual(deriveFollowUp({ ...issued, dueOn: '2026-11-04' }, today), { code: 'await-payment', party: 'sponsor', since: '2026-11-04' });
    assert.deepEqual(deriveFollowUp({ ...issued, paymentState: 'paid' }, today), { code: 'none', party: 'none' });
    assert.deepEqual(deriveFollowUp({ ...issued, paymentState: 'reconciliation-required' }, today), { code: 'reconcile', party: 'us' });
    assert.deepEqual(
      deriveStates({ invoiceRequirement: 'required', issuedOn: '2026-08-01', dueOn: '2026-09-01' }, 5n, 10n, true, today),
      { invoiceState: 'issued', paymentState: 'partially-paid', timingState: 'overdue' },
    );
  });

  it('validates follow-through blockers and evidence strictly', () => {
    assert.equal(validateWaitingOn(null), null);
    assert.deepEqual(validateWaitingOn({ party: 'us', reason: 'payment-link', since: '2026-09-25' }), { party: 'us', reason: 'payment-link', since: '2026-09-25' });
    for (const bad of [{ party: 'them', reason: 'other', since: '2026-01-01' }, { party: 'us', reason: 'other', since: '2026-02-30' }, { party: 'us', reason: 'other', since: '2026-01-01', note: 'x'.repeat(301) }]) {
      assert.throws(() => validateWaitingOn(bad), bad.party);
    }
    assert.deepEqual(validateEvidence([{ kind: 'email', ref: 'thread:abc', on: '2026-08-20' }]), [{ kind: 'email', ref: 'thread:abc', on: '2026-08-20' }]);
    assert.throws(() => validateEvidence([{ kind: 'url', ref: 'javascript:alert(1)' }]));
    assert.throws(() => validateEvidence([{ kind: 'email', ref: 'line\nbreak' }]));
    assert.throws(() => validateEvidence(Array.from({ length: 21 }, () => ({ kind: 'note', ref: 'x' }))));
  });

  it('names the Finom follow-through Task after the invoice, links dependsOn to the payment step, and assigns the deal owner', async () => {
    assert.equal(finomPaidTaskDescription('202610/12'), 'Mark invoice 202610/12 paid in Finom');
    assert.equal(finomPaidTaskDescription(undefined), 'Mark the invoice paid in Finom');
    assert.equal(FINOM_PAID_INSTRUCTION_DOC_ID, 'sop.finance.bookkeeping.marking-invoice-as-paid-in-finom');

    const mockClient = (rows: Record<string, Record<string, unknown>>) => ({
      send: async (command: { constructor: { name: string }; input: Record<string, any> }) => {
        if (command.constructor.name === 'GetCommand') {
          const pk = String(command.input.Key?.PK || '');
          return { Item: rows[pk] };
        }
        if (command.constructor.name === 'ScanCommand') {
          return { Items: [], ScannedCount: 0 };
        }
        return {};
      },
    });

    const dealOwnerClient = mockClient({
      'DEAL#deal-1': { PK: 'DEAL#deal-1', SK: 'DEAL#deal-1', id: 'deal-1', organizationId: 'org-1', owner: 'deal-owner-1', version: 1, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' },
      'USER#deal-owner-1': { PK: 'USER#deal-owner-1', SK: 'USER#deal-owner-1', id: 'deal-owner-1', role: 'operator', disabled: false },
    });
    assert.equal(await resolveDealOwnerId(dealOwnerClient as never, 'deal-1', 'payment-actor-1'), 'deal-owner-1');

    const created = await finomPaidTaskActions(dealOwnerClient as never, {
      actorId: 'payment-actor-1',
      dealId: 'deal-1',
      sourceId: 'receipt-step-1',
      invoiceNumber: '202610/12',
    });
    assert.equal(created.created, true);
    assert.equal(created.actions.length, 1);
    const putItem = (created.actions[0] as { Put: { Item: Record<string, unknown> } }).Put.Item;
    assert.deepEqual(putItem.dependsOn, ['receipt-step-1']);
    assert.equal(putItem.assigneeId, 'deal-owner-1');
    assert.equal(putItem.createdBy, 'payment-actor-1');
    assert.equal(putItem.instructionDocId, FINOM_PAID_INSTRUCTION_DOC_ID);

    const orgOwnerClient = mockClient({
      'DEAL#deal-2': { PK: 'DEAL#deal-2', SK: 'DEAL#deal-2', id: 'deal-2', organizationId: 'org-2', version: 1, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' },
      'ORGANIZATION#org-2': { PK: 'ORGANIZATION#org-2', SK: 'ORGANIZATION#org-2', id: 'org-2', owner: 'org-owner-2', version: 1, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' },
      'USER#org-owner-2': { PK: 'USER#org-owner-2', SK: 'USER#org-owner-2', id: 'org-owner-2', role: 'operator', disabled: false },
    });
    assert.equal(await resolveDealOwnerId(orgOwnerClient as never, 'deal-2', 'payment-actor-1'), 'org-owner-2');

    const disabledOwnerClient = mockClient({
      'DEAL#deal-3': { PK: 'DEAL#deal-3', SK: 'DEAL#deal-3', id: 'deal-3', owner: 'disabled-owner', version: 1, createdAt: '2026-10-01T00:00:00.000Z', updatedAt: '2026-10-01T00:00:00.000Z' },
      'USER#disabled-owner': { PK: 'USER#disabled-owner', SK: 'USER#disabled-owner', id: 'disabled-owner', role: 'operator', disabled: true },
    });
    assert.equal(await resolveDealOwnerId(disabledOwnerClient as never, 'deal-3', 'payment-actor-1'), 'payment-actor-1');
  });

  it('derives the send-with-template payment thank-you contract when payment resolves and marks it recorded idempotently', async () => {
    const parser = await templateParser();
    const parsed = parser.parseTemplatePlaceholders(THANK_YOU_TEMPLATE_MARKDOWN);
    assert.deepEqual(parsed.issues, []);

    assert.equal(
      deriveThankYou({
        dealId: 'deal-unpaid',
        hasVerifiedPayment: false,
        paymentState: 'unpaid',
        reconciliationStatus: 'coherent',
      }),
      undefined,
    );
    assert.equal(
      deriveThankYou({
        dealId: 'deal-unverified-report',
        hasVerifiedPayment: false,
        paymentState: 'partially-paid',
        reconciliationStatus: 'coherent',
      }),
      undefined,
    );

    const required = deriveThankYou({
      dealId: 'deal-paid',
      dealTitle: 'Q4 Sponsorship',
      invoiceNumber: '202610/12',
      currency: 'EUR',
      paid: '2500',
      lastPaymentOn: '2026-10-05',
      hasVerifiedPayment: true,
      paymentState: 'paid',
      reconciliationStatus: 'coherent',
      evidence: [{ kind: 'email', ref: 'thread:invoice-sent', label: 'Invoice thread' }],
    });
    assert.ok(required);
    assert.equal(required.status, 'required');
    assert.equal(required.sendPolicy, 'send-with-template');
    assert.equal(required.templateId, THANK_YOU_TEMPLATE_ID);
    assert.equal(required.sopId, THANK_YOU_SOP_ID);
    assert.equal(required.sopStep, 10);
    assert.equal(required.context.whatWasPaid, 'invoice 202610/12');
    assert.equal(
      required.placeholders.find((item) => item.name === '<WHAT_WAS_PAID>')?.suggestedValue,
      'invoice 202610/12',
    );

    const recorded = deriveThankYou({
      dealId: 'deal-paid',
      invoiceNumber: '202610/12',
      currency: 'EUR',
      paid: '2500',
      lastPaymentOn: '2026-10-05',
      hasVerifiedPayment: true,
      paymentState: 'paid',
      reconciliationStatus: 'coherent',
      evidence: [
        { kind: 'email', ref: 'thread:invoice-sent', label: 'Invoice thread' },
        { kind: 'email', ref: 'thread:thank-you-draft', label: 'Payment received thank-you email', on: '2026-10-05' },
      ],
    });
    assert.ok(recorded);
    assert.equal(recorded.status, 'recorded');
    assert.equal(recorded.recordedEvidence?.ref, 'thread:thank-you-draft');
  });

  it('enforces admin authorization and amount validation on POST /finance/invoice-correction', async () => {
    const previous = process.env.SPONSOR_FINANCE_ENABLED;
    process.env.SPONSOR_FINANCE_ENABLED = 'true';
    const doc = {
      id: 'doc-linked-1', documentType: 'invoice', status: 'active', sha256: 'a'.repeat(64),
      objectVersionId: 'ver-1', verifiedByteSize: 800, createdAt: '2026-10-01T00:00:00.000Z',
    };
    const identity = invoiceIdentity(doc);
    const linkId = 'SPONSOR_FINANCE_LINK#synthetic-deal#document#doc-linked-1';
    const state = {
      id: 'synthetic-deal', recordType: 'sponsor-finance', dealId: 'synthetic-deal', version: 2,
      invoiceRequirement: 'required', amountDue: '500', currency: 'EUR', taxMode: 'not-applicable',
      issuedOn: '2026-10-01', dueOn: '2026-10-31', invoiceLinkId: linkId,
      paymentLinkIds: [], recordedPaymentIds: [],
    };
    const link = {
      id: linkId, recordType: 'sponsor-finance-link', dealId: 'synthetic-deal', kind: 'document',
      sourceId: doc.id, identityToken: identity,
    };
    const claim = {
      recordType: 'sponsor-finance-claim', dealId: 'synthetic-deal', kind: 'document',
      linkId, sourceId: doc.id, identityToken: identity,
    };
    const deal = { id: 'synthetic-deal', active: true, status: 'agreed', version: 1 };
    const writes: any[] = [];
    const makeClient = (role: string) => {
      let currentState = { ...state };
      return {
        send: async (command: { constructor: { name: string }; input: any }) => {
          const name = command.constructor.name;
          if (name === 'GetCommand') {
            const pk = command.input.Key.PK;
            if (pk.startsWith('USER#')) return { Item: { id: 'actor-1', role } };
            if (pk === 'SPONSOR_FINANCE#synthetic-deal') return { Item: currentState };
            if (pk === `DOCUMENT#${doc.id}`) return { Item: doc };
            if (pk === linkId) return { Item: link };
            if (pk === `SPONSOR_FINANCE_CLAIM#document#${doc.id}`) return { Item: claim };
            if (pk === 'DEAL#synthetic-deal') return { Item: deal };
            return {};
          }
          if (name === 'TransactWriteCommand') {
            writes.push(command.input);
            currentState = { ...currentState, version: 3, amountDue: '450' };
            return {};
          }
          if (name === 'TransactGetCommand') {
            return { Responses: [{ Item: currentState }, { Item: deal }, { Item: link }, { Item: claim }, { Item: doc }] };
          }
          if (name === 'QueryCommand' || name === 'ScanCommand') return { Items: [], ScannedCount: 0 };
          assert.fail(`Unexpected command: ${name}`);
        },
      };
    };
    const path = '/api/sponsor-crm/deals/synthetic-deal/finance/invoice-correction';
    const validBody = {
      dealVersion: 1, expectedVersion: 2, reason: 'Align amount to verified replacement invoice',
      issuedOn: '2026-10-01', dueOn: '2026-10-31', amountDue: '450',
      expectedDocumentId: doc.id, expectedDocumentIdentityToken: identity,
    };
    try {
      const forbidden = await handleSponsorFinanceRoutes(path, 'POST', {
        headers: { 'x-user-id': 'operator-1', 'idempotency-key': 'synthetic-auth-key-0123456789' },
        body: JSON.stringify(validBody),
      }, makeClient('operator') as never);
      assert.equal(forbidden?.statusCode, 403);

      for (const badAmount of ['', null, '0', '-10', 450]) {
        const bad = await handleSponsorFinanceRoutes(path, 'POST', {
          headers: { 'x-user-id': 'admin-1', 'idempotency-key': 'synthetic-bad-amt-0123456789' },
          body: JSON.stringify({ ...validBody, amountDue: badAmount }),
        }, makeClient('admin') as never);
        assert.equal(bad?.statusCode, 400);
      }

      const ok = await handleSponsorFinanceRoutes(path, 'POST', {
        headers: { 'x-user-id': 'admin-1', 'idempotency-key': 'synthetic-ok-amt-0123456789' },
        body: JSON.stringify(validBody),
      }, makeClient('admin') as never);
      assert.equal(ok?.statusCode, 200, ok?.body);
      assert.equal(writes.length, 1);
      const update = writes[0].TransactItems.find((item: any) => item.Update?.Key?.PK === 'SPONSOR_FINANCE#synthetic-deal').Update;
      assert.equal(update.ExpressionAttributeValues[':amountDue'], '450');
    } finally {
      if (previous === undefined) delete process.env.SPONSOR_FINANCE_ENABLED;
      else process.env.SPONSOR_FINANCE_ENABLED = previous;
    }
  });
});

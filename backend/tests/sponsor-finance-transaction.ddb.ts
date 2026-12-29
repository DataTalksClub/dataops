// Run only through scripts/test-sponsor-finance-transaction.sh against DynamoDB Local.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { S3Client } from '@aws-sdk/client-s3';
import { handleBookkeepingDocumentRoutes } from '../src/routes/bookkeepingDocuments';
import { s3, signUrl, setBookkeepingStorageForTests } from '../src/routes/bookkeepingShared';
import {
  BatchWriteCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  ScanCommand,
  type DynamoDBDocumentClient,
} from '@aws-sdk/lib-dynamodb';
import { createTables, TABLE_BOOKKEEPING, TABLE_SPONSOR_CRM, TABLE_USERS } from '../scripts/local-dynamodb';
import { getClient } from '../src/db/client';
import {
  classifyFinance,
  clearProposalClassification,
  correctInvoice,
  deleteRecordedPayment,
  getFinanceState,
  issueInvoice,
  linkInvoice,
  linkPayment,
  listFinanceCandidates,
  listFinanceHistory,
  projectFinance,
  recordInvoiceRequest,
  recordPayment,
  recordSettlementAdjustment,
  removeSettlementAdjustment,
  receivePayment,
  correctReceipt,
  attachPaymentEvidence,
  unlinkFinanceSource,
  updateFollowThrough,
  voidFinance,
} from '../src/sponsorFinance/repository';
import { financeLedger } from '../src/sponsorFinance/ledger';
import {
  berlinDate,
  claimKey,
  financeKey,
  invoiceIdentity,
  linkKey,
  MAX_PAYMENT_LINK_TRANSACTION_ACTIONS,
  paymentIdentity,
} from '../src/sponsorFinance/core';
import {
  addDocumentReportReference,
  documentLinkItem,
  createDocumentLink,
  deleteBookkeepingItem,
  deleteDocumentLink,
  markDocumentCleanupRequired,
  putBookkeepingItem,
  removeDocumentReportReference,
  removePendingDocumentClaim,
  renewDocumentPrepareLease,
  updateBookkeepingTransaction,
} from '../src/db/bookkeeping';
import { evaluateSponsorFinanceAlerts } from '../src/sponsorFinance/alerts';

const key = (prefix: string, id: string) => ({ PK: `${prefix}#${id}`, SK: `${prefix}#${id}` });
const put = (client: DynamoDBDocumentClient, table: string, item: Record<string, unknown>) =>
  client.send(new PutCommand({ TableName: table, Item: item }));
const idem = (label: string) => `${label.replace(/[^A-Za-z0-9_-]/g, '-')}-0123456789abcdef`;

describe('sponsor finance production DynamoDB transactions', () => {
  let client: DynamoDBDocumentClient;
  const bookingId = 'booking-finance-1';
  const adminId = 'finance-admin-1';

  async function bootstrapPayable(label: string, amountDue = '100', currency = 'EUR') {
    const id = `booking-${label}`;
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', id), id, version: 1, status: 'agreed', active: true,
      organizationId: `organization-${label}`,
    });
    const classified = await classifyFinance(client, {
      actorId: adminId, dealId: id, dealVersion: 1,
      idempotencyKey: idem(`${label}-classify`),
      body: { invoiceRequirement: 'required', amountDue, currency, taxMode: 'included' },
    });
    const requested = await recordInvoiceRequest(client, {
      actorId: adminId, dealId: id, dealVersion: 1,
      expectedVersion: classified.financeVersion, idempotencyKey: idem(`${label}-request`),
    });
    const invoice = {
      ...key('DOCUMENT', `invoice-${label}`), id: `invoice-${label}`,
      documentType: 'invoice', status: 'active', sha256: 'b'.repeat(64),
      objectVersionId: `version-${label}`, verifiedByteSize: 800, byteSize: 800, s3Key: `documents/invoice-${label}`,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, invoice);
    const linked = await linkInvoice(client, {
      actorId: adminId, dealId: id, dealVersion: 1,
      expectedVersion: requested.financeVersion, sourceId: invoice.id,
      identityToken: invoiceIdentity(invoice), issuedOn: berlinDate(), dueOn: '2099-12-31',
      idempotencyKey: idem(`${label}-invoice`),
    });
    return { dealId: id, version: linked.financeVersion };
  }

  function payment(label: string, amount = '1') {
    return {
      ...key('BOOKKEEPING', `payment-${label}`), id: `payment-${label}`,
      amount, currency: 'EUR', paidDate: '2026-08-01',
      createdAt: '2026-08-01T10:00:00.000Z', updatedAt: '2026-08-01T10:00:00.000Z',
    };
  }

  before(async () => {
    assert.ok(process.env.DYNAMODB_ENDPOINT, 'focused harness requires real DynamoDB Local');
    client = await getClient();
    await createTables(client);
    await Promise.all([
      put(client, TABLE_USERS, { ...key('USER', adminId), id: adminId, role: 'admin', disabled: false }),
      put(client, TABLE_USERS, { ...key('USER', 'finance-operator-1'), id: 'finance-operator-1', role: 'operator', disabled: false }),
      put(client, TABLE_SPONSOR_CRM, {
        ...key('DEAL', bookingId),
        id: bookingId,
        version: 1,
        status: 'agreed',
        active: true,
        organizationId: 'organization-finance-1',
      }),
    ]);
  });

  after(() => {
    delete process.env.SPONSOR_FINANCE_ENABLED;
  });

  it('attaches an issued invoice after its first upload was interrupted', async (t) => {
    const dealId = 'interrupted-invoice-deal';
    await put(client, TABLE_SPONSOR_CRM, { ...key('DEAL', dealId), id: dealId, version: 1, status: 'agreed', active: true });
    const mutation = { actorId: adminId, dealId, dealVersion: 1 };
    const classified = await classifyFinance(client, {
      ...mutation, idempotencyKey: idem('interrupted-classify'),
      body: { invoiceRequirement: 'required', amountDue: '100', currency: 'EUR', taxMode: 'included' },
    });
    const issued = await issueInvoice(client, {
      ...mutation, expectedVersion: classified.financeVersion, idempotencyKey: idem('interrupted-issue'),
      invoiceNumber: 'SYNTH-01', issuedOn: '2026-10-01', dueOn: '2026-10-31',
    });

    const previousEnv = { ...process.env };
    const originalStorage = { s3, signUrl };
    t.after(() => {
      for (const name of ['BOOKKEEPING_DOCUMENTS_BUCKET', 'BOOKKEEPING_DOCUMENTS_KMS_KEY', 'BOOKKEEPING_UPLOAD_URL_SECONDS']) {
        if (previousEnv[name] === undefined) delete process.env[name];
        else process.env[name] = previousEnv[name];
      }
      setBookkeepingStorageForTests(originalStorage.s3, originalStorage.signUrl);
    });
    Object.assign(process.env, {
      BOOKKEEPING_DOCUMENTS_BUCKET: 'synthetic-bookkeeping',
      BOOKKEEPING_DOCUMENTS_KMS_KEY: 'synthetic-key',
      BOOKKEEPING_UPLOAD_URL_SECONDS: '300',
    });
    const pdf = Buffer.from('%PDF-interrupted-invoice-retry');
    const digest = createHash('sha256').update(pdf).digest('hex');
    const ownership = { idempotencyKey: `sponsor-invoice-${digest}` };
    let uploadedKey: string | undefined;
    setBookkeepingStorageForTests({
      send: async (command: { constructor: { name: string }; input: { Key: string } }) => {
        if (command.constructor.name === 'HeadObjectCommand' && command.input.Key !== uploadedKey)
          throw Object.assign(new Error('missing object'), { $metadata: { httpStatusCode: 404 } });
        assert.equal(command.constructor.name, 'GetObjectCommand');
        assert.equal(command.input.Key, uploadedKey);
        return { Body: Readable.from(pdf), VersionId: 'retry-version' };
      },
    } as unknown as S3Client, async () => 'https://upload.invalid/signed');

    const request = async (suffix: string, body: unknown) =>
      (await handleBookkeepingDocumentRoutes(`/api/bookkeeping/documents/${suffix}`, 'POST', { body: JSON.stringify(body) }, client))!;
    const prepareBody = {
      ...ownership, sha256: digest, byteSize: pdf.length, documentType: 'invoice', sourceRef: `sponsor-deal:${dealId}`,
    };
    let clock = Date.now();
    t.mock.method(Date, 'now', () => clock);
    const interrupted = await request('prepare', prepareBody);
    assert.equal(interrupted.statusCode, 201, interrupted.body);
    clock += 24 * 60 * 60 * 1000;

    const retry = await request('prepare', prepareBody);
    assert.equal(retry.statusCode, 201, retry.body);
    const sourceId = JSON.parse(retry.body).document.id;
    assert.notEqual(sourceId, JSON.parse(interrupted.body).document.id);
    uploadedKey = `documents/${sourceId}`;
    const completed = await request(`${sourceId}/complete`, ownership);
    assert.equal(completed.statusCode, 200, completed.body);
    const candidates = await listFinanceCandidates(client, { kind: 'document', limit: 50 });
    const candidate = candidates.items.find((item) => item.id === sourceId);
    assert.ok(candidate);
    await linkInvoice(client, {
      ...mutation, expectedVersion: issued.financeVersion, idempotencyKey: idem('interrupted-link'),
      sourceId, identityToken: candidate.identityToken,
    });
    const projection = await projectFinance(client, dealId, 'admin', { today: '2026-10-02', dealStatus: 'agreed' });
    assert.equal(projection.invoice?.id, sourceId);
  });

  it('removes only an unaccepted quote from receivables and preserves correction evidence and Tasks', async () => {
    const dealId = 'proposal-correction';
    await put(client, TABLE_SPONSOR_CRM, { ...key('DEAL', dealId), id: dealId, version: 1, status: 'open', active: true, organizationId: 'proposal-org' });
    await classifyFinance(client, { actorId: adminId, dealId, dealVersion: 1, idempotencyKey: idem('proposal-classify'), body: { invoiceRequirement: 'required', amountDue: '2500', currency: 'EUR', taxMode: 'unknown' } });
    const input = { actorId: adminId, dealId, dealVersion: 1, expectedVersion: 1, idempotencyKey: idem('proposal-clear'), reason: 'Quoted only; scope never accepted', evidence: [{ kind: 'email', ref: 'synthetic-thread' }] };
    await assert.rejects(clearProposalClassification(client, { ...input, actorId: 'finance-operator-1' }), /changed/);
    await assert.rejects(clearProposalClassification(client, { ...input, expectedVersion: 9 }), /changed/);
    await clearProposalClassification(client, input);
    assert.equal((await projectFinance(client, dealId, 'operator', { today: '2026-10-16', dealStatus: 'open' })).classified, false);
    const ledger = await financeLedger(client, '2026-10-16');
    const row = ledger.rows.find((item) => item.dealId === dealId)!;
    assert.equal(row.outstanding, undefined);
    assert.equal(row.followUp.code, 'none');
    assert.ok(!ledger.forecast.some((bucket) => bucket.dealIds.includes(dealId)));
    const history = (await listFinanceHistory(client, dealId)).find((item) => item.eventCode === 'proposal-classification-cleared')!;
    assert.deepEqual((history.details as any).evidence, input.evidence);
    assert.equal((history.details as any).previousClassification.amountDue, '2500');
    assert.equal((await clearProposalClassification(client, { ...input, dealVersion: 2, expectedVersion: 0 })).outcome, 'replayed', 'lost-response retry remains safe after deletion');
    const deal = (await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: key('DEAL', dealId) }))).Item!;
    assert.equal(deal.version, 2, 'clearing advances deal version to prevent old finance writes on a recreated classification');
    await assert.rejects(classifyFinance(client, { actorId: adminId, dealId, dealVersion: 2, expectedVersion: 1, idempotencyKey: idem('proposal-stale'), body: { invoiceRequirement: 'required', amountDue: '2500', currency: 'EUR', taxMode: 'unknown' } }), /changed/);
  });

  it('never clears an accepted commitment or any requested invoice, original, receipt, report or adjustment', async () => {
    const cases = [
      { status: 'agreed' }, { invoiceRequestedAt: '2026-10-01' }, { issuedOn: '2026-10-01' },
      { invoiceLinkId: 'invoice-link' }, { invoiceNumber: '202610/1' }, { sentOn: '2026-10-01' },
      { paymentLinkIds: ['payment-link'] }, { recordedPaymentIds: ['reported'] }, { settlementAdjustment: { amount: '1' } }, { voidedAt: '2026-10-01' },
    ];
    for (const [index, extra] of cases.entries()) {
      const dealId = `proposal-protected-${index}`;
      await put(client, TABLE_SPONSOR_CRM, { ...key('DEAL', dealId), id: dealId, version: 1, status: extra.status || 'open', active: true });
      await put(client, TABLE_SPONSOR_CRM, { ...key('SPONSOR_FINANCE', dealId), id: dealId, recordType: 'sponsor-finance', dealId, version: 1, invoiceRequirement: 'required', amountDue: '100', currency: 'EUR', paymentLinkIds: [], recordedPaymentIds: [], paymentFollowUpTaskIds: [], ...extra });
      await assert.rejects(clearProposalClassification(client, { actorId: adminId, dealId, dealVersion: 1, expectedVersion: 1, idempotencyKey: idem(`protected-${index}`), reason: 'not allowed', evidence: [{ kind: 'note', ref: 'synthetic review' }] }), /changed/);
      assert.ok((await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM, Key: key('SPONSOR_FINANCE', dealId) }))).Item);
    }
  });

  it('runs the exact lifecycle, protects claimed sources, and returns strict DTOs', async () => {
    const classifyInput = {
      actorId: adminId,
      dealId: bookingId,
      dealVersion: 1,
      idempotencyKey: idem('classify'),
      body: {
        invoiceRequirement: 'required',
        amountDue: '100.0000',
        currency: 'EUR',
        taxMode: 'included',
        taxAmount: '19',
        requestBy: '2026-07-01',
        expectedInvoiceBy: '2026-07-15',
      },
    };
    const classified = await classifyFinance(client, classifyInput);
    assert.equal(classified.financeVersion, 1);
    const replayedClassification = await classifyFinance(client, classifyInput);
    assert.equal(replayedClassification.financeVersion, 1);
    assert.equal(replayedClassification.outcome, 'replayed');
    await assert.rejects(() => classifyFinance(client, {
      ...classifyInput,
      body: { ...classifyInput.body, amountDue: '101' },
    }));
    const requested = await recordInvoiceRequest(client, {
      actorId: adminId,
      dealId: bookingId,
      dealVersion: 1,
      expectedVersion: 1,
      idempotencyKey: idem('request'),
    });
    const invoice = {
      ...key('DOCUMENT', 'invoice-finance-1'),
      id: 'invoice-finance-1',
      documentType: 'invoice',
      status: 'active',
      sha256: 'a'.repeat(64),
      objectVersionId: 'synthetic-version-1',
      verifiedByteSize: 1234,
      originalFilename: 'private-canary-invoice.pdf',
      s3Key: 'private/canary/invoice.pdf',
      createdAt: '2026-07-30T10:00:00.000Z',
      updatedAt: '2026-07-30T10:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, invoice);
    const invoiceLinked = await linkInvoice(client, {
      actorId: adminId,
      dealId: bookingId,
      dealVersion: 1,
      expectedVersion: requested.financeVersion,
      sourceId: String(invoice.id),
      identityToken: invoiceIdentity(invoice),
      issuedOn: berlinDate(),
      dueOn: '2099-12-31',
      idempotencyKey: idem('invoice'),
    });
    const payments = [
      { id: 'payment-finance-a', amount: '10.1', paidDate: '2026-07-30' },
      { id: 'payment-finance-b', amount: '89.9000', paidDate: '2026-07-31' },
    ].map((payment) => ({
      ...key('BOOKKEEPING', payment.id),
      ...payment,
      currency: 'EUR',
      description: 'private-canary-counterparty-description',
      counterparty: 'private-canary-counterparty',
      createdAt: '2026-07-30T11:00:00.000Z',
      updatedAt: '2026-07-30T11:00:00.000Z',
    }));
    for (const payment of payments) await put(client, TABLE_BOOKKEEPING, payment);
    const candidates = await listFinanceCandidates(client, { kind: 'transaction', currency: 'EUR', limit: 25 });
    assert.deepEqual(
      Object.keys(candidates.items.find((item) => item.id === payments[0].id)!).sort(),
      ['amount', 'currency', 'effectiveDate', 'id', 'identityToken'],
    );
    assert.equal(JSON.stringify(candidates).includes('private-canary'), false);
    let version = invoiceLinked.financeVersion;
    for (const payment of payments) {
      const result = await linkPayment(client, {
        actorId: adminId,
        dealId: bookingId,
        dealVersion: 1,
        expectedVersion: version,
        sourceId: String(payment.id),
        identityToken: paymentIdentity(payment),
        idempotencyKey: idem(`link-${payment.id}`),
      });
      version = result.financeVersion;
    }
    const projection = await projectFinance(client, bookingId, 'operator');
    assert.equal(projection.paymentState, 'paid');
    assert.equal(projection.outstanding, '0');
    assert.equal(projection.reconciliationStatus, 'coherent');
    assert.equal(JSON.stringify(projection).includes('private-canary'), false);
    const history = await listFinanceHistory(client, bookingId);
    assert.ok(history.length >= 5);
    assert.equal(JSON.stringify(history).includes('100.0000'), false);
    assert.equal(JSON.stringify(history).includes('private-canary'), false);
    await assert.rejects(() => updateBookkeepingTransaction(
      client,
      String(payments[0].id),
      String(payments[0].updatedAt),
      { ...payments[0], amount: '10.2' },
    ));
    await assert.rejects(() => deleteBookkeepingItem(client, 'bookkeeping', String(payments[0].id)));
    const unlinked = await unlinkFinanceSource(client, {
      actorId: adminId,
      dealId: bookingId,
      dealVersion: 1,
      expectedVersion: version,
      kind: 'transaction',
      sourceId: String(payments[0].id),
      idempotencyKey: idem('unlink-payment'),
    });
    assert.equal(unlinked.financeVersion, version + 1);
    const updated = await updateBookkeepingTransaction(
      client,
      String(payments[0].id),
      String(payments[0].updatedAt),
      { ...payments[0], amount: '10.2' },
    );
    assert.equal(updated?.amount, '10.2');
  });

  it('makes 25 claim attempts converge on one atomic effect and one reverse claim', async () => {
    const source = {
      ...key('BOOKKEEPING', 'payment-race-1'),
      id: 'payment-race-1',
      amount: '1',
      currency: 'EUR',
      paidDate: '2026-08-01',
      createdAt: '2026-08-01T10:00:00.000Z',
      updatedAt: '2026-08-01T10:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, source);
    const beforeProjection = await projectFinance(client, bookingId, 'admin');
    let transactionArrivals = 0;
    let releaseTransactions!: () => void;
    const transactionGate = new Promise<void>((resolve) => { releaseTransactions = resolve; });
    const simultaneousClient = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'TransactWriteCommand') {
          transactionArrivals++;
          if (transactionArrivals === 27) releaseTransactions();
          await transactionGate;
        }
        return client.send(command as never);
      },
    } as DynamoDBDocumentClient;
    const attempts = await Promise.allSettled([
      ...Array.from({ length: 25 }, (_, index) => linkPayment(simultaneousClient, {
        actorId: adminId,
        dealId: bookingId,
        dealVersion: 1,
        expectedVersion: beforeProjection.finance!.version,
        sourceId: String(source.id),
        identityToken: paymentIdentity(source),
        idempotencyKey: idem(`race-${index}`),
      })),
      updateBookkeepingTransaction(simultaneousClient, String(source.id), String(source.updatedAt), {
        ...source, amount: '1.1',
      }),
      deleteBookkeepingItem(simultaneousClient, 'bookkeeping', String(source.id)),
    ]);
    assert.equal(transactionArrivals, 27);
    assert.equal(attempts.filter((result) => result.status === 'fulfilled').length, 1);
    const claim = (await client.send(new GetCommand({
      TableName: TABLE_BOOKKEEPING,
      Key: key('SPONSOR_FINANCE_CLAIM#transaction', String(source.id)),
      ConsistentRead: true,
    }))).Item;
    const links = (await client.send(new ScanCommand({
      TableName: TABLE_SPONSOR_CRM,
      ConsistentRead: true,
      FilterExpression: 'recordType = :type AND sourceId = :source',
      ExpressionAttributeValues: { ':type': 'sponsor-finance-link', ':source': source.id },
    }))).Items || [];
    assert.ok(links.length === 0 || links.length === 1);
    if (links.length === 1) {
      assert.ok(claim);
      assert.equal(attempts[25].status, 'rejected');
      assert.equal(attempts[26].status, 'rejected');
      const receipts = (await client.send(new ScanCommand({
        TableName: TABLE_SPONSOR_CRM,
        FilterExpression: 'recordType = :type AND recordId = :record',
        ExpressionAttributeValues: { ':type': 'sponsor-finance-receipt', ':record': links[0].id },
      }))).Items || [];
      assert.equal(receipts.length, 1);
      assert.equal(claim.PK, claimKey('transaction', String(source.id)));
    } else {
      assert.equal(claim, undefined);
      assert.ok(attempts[25].status === 'fulfilled' || attempts[26].status === 'fulfilled');
      const afterProjection = await projectFinance(client, bookingId, 'operator');
      assert.equal(afterProjection.paymentLinkCount, beforeProjection.paymentLinkCount);
      assert.equal(afterProjection.reconciliationStatus, 'coherent');
    }
  });

  it('follows the deal index cursor across pages when evaluating finance follow-ups', async () => {
    const paginationRows = Array.from({ length: 300 }, (_, index) => ({
      PutRequest: {
        Item: {
          ...key('DEAL', `inactive-alert-page-${index}`),
          id: `inactive-alert-page-${index}`, version: 1, status: 'cancelled',
          active: false, padding: 'x'.repeat(4_000),
        },
      },
    }));
    for (let offset = 0; offset < paginationRows.length; offset += 25) {
      await client.send(new BatchWriteCommand({
        RequestItems: { [TABLE_SPONSOR_CRM]: paginationRows.slice(offset, offset + 25) },
      }));
    }
    // Deal lists come from the type index; 300 padded deals exceed one 1 MB
    // page, so the evaluation must follow the cursor.
    let sponsorDealPages = 0;
    const countingClient = {
      send: async (command: { constructor: { name: string }; input?: { TableName?: string; IndexName?: string; ExpressionAttributeValues?: Record<string, unknown> } }) => {
        if (command.constructor.name === 'QueryCommand' && command.input?.TableName === TABLE_SPONSOR_CRM
          && command.input.IndexName === 'GSI-EntityType' && command.input.ExpressionAttributeValues?.[':type'] === 'DEAL') {
          sponsorDealPages++;
        }
        return client.send(command as never);
      },
    } as DynamoDBDocumentClient;
    await evaluateSponsorFinanceAlerts(countingClient, '2026-01-02');
    assert.ok(sponsorDealPages > 1);
  });

  it('keeps an issued unpaid invoice visible in the portfolio after a deal becomes inactive', async () => {
    const seeded = await bootstrapPayable('inactive-invoice-alert');
    await put(client, TABLE_SPONSOR_CRM, { ...key('DEAL', seeded.dealId), id: seeded.dealId,
      version: 1, active: false, status: 'lost', archivedAt: '2099-01-01', organizationId: 'organization-inactive-invoice-alert' });
    await evaluateSponsorFinanceAlerts(client, '2100-01-01');
    assert.ok((await financeLedger(client, '2100-01-01')).rows.some((row) => row.dealId === seeded.dealId));
  });

  it('fails locked for orphan claims and complete tuple/source drift', async () => {
    const orphanBooking = 'booking-orphan-graph';
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', orphanBooking), id: orphanBooking, version: 1,
      status: 'agreed', active: true, organizationId: 'organization-orphan',
    });
    const orphanId = 'payment-orphan-graph';
    await put(client, TABLE_BOOKKEEPING, {
      ...key('SPONSOR_FINANCE_CLAIM#transaction', orphanId),
      recordType: 'sponsor-finance-claim', kind: 'transaction', sourceId: orphanId,
      dealId: orphanBooking, linkId: 'missing-link', identityToken: 'missing-identity',
    });
    const orphanProjection = await projectFinance(client, orphanBooking, 'operator');
    assert.equal(orphanProjection.reconciliationStatus, 'reconciliation-required');
    assert.equal(orphanProjection.paymentState, 'reconciliation-required');
    await client.send(new DeleteCommand({
      TableName: TABLE_BOOKKEEPING,
      Key: key('SPONSOR_FINANCE_CLAIM#transaction', orphanId),
    }));

    const setup = await bootstrapPayable('source-drift', '10');
    const source = payment('source-drift', '5');
    await put(client, TABLE_BOOKKEEPING, source);
    await linkPayment(client, {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: setup.version, sourceId: source.id, identityToken: paymentIdentity(source),
      idempotencyKey: idem('source-drift-link'),
    });
    await put(client, TABLE_BOOKKEEPING, { ...source, amount: '6', updatedAt: '2026-08-02T10:00:00.000Z' });
    const drifted = await projectFinance(client, setup.dealId, 'operator');
    assert.equal(drifted.reconciliationStatus, 'reconciliation-required');
    assert.equal(drifted.paymentState, 'reconciliation-required');
    assert.deepEqual(drifted.payments, []);
  });

  it('retries a changing discovery graph and returns a safe conflict without a partial projection', async () => {
    const changingBooking = 'booking-changing-discovery';
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', changingBooking), id: changingBooking, version: 1,
      status: 'agreed', active: true, organizationId: 'organization-changing',
    });
    await classifyFinance(client, {
      actorId: adminId, dealId: changingBooking, dealVersion: 1,
      idempotencyKey: idem('changing-discovery-classify'),
      body: { invoiceRequirement: 'not-required' },
    });
    let changes = 0;
    const changingClient = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'TransactGetCommand') {
          const stateKey = key('SPONSOR_FINANCE', changingBooking);
          const current = (await client.send(new GetCommand({
            TableName: TABLE_SPONSOR_CRM, Key: stateKey, ConsistentRead: true,
          }))).Item!;
          changes++;
          await put(client, TABLE_SPONSOR_CRM, {
            ...current, version: Number(current.version) + 1,
            updatedAt: new Date(Date.now() + changes).toISOString(),
          });
        }
        return client.send(command as never);
      },
    } as DynamoDBDocumentClient;
    await assert.rejects(
      () => projectFinance(changingClient, changingBooking, 'operator'),
      (error: Error & { statusCode?: number }) => error.statusCode === 409,
    );
    assert.equal(changes, 3);
    assert.equal(financeKey(changingBooking), `SPONSOR_FINANCE#${changingBooking}`);
  });

  it('condition-checks every existing source and claim tuple in the payment write race', async () => {
    const setup = await bootstrapPayable('tuple-race', '10');
    const first = payment('tuple-race-first', '2');
    const second = payment('tuple-race-second', '2');
    await put(client, TABLE_BOOKKEEPING, first);
    await put(client, TABLE_BOOKKEEPING, second);
    const linked = await linkPayment(client, {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: setup.version, sourceId: first.id, identityToken: paymentIdentity(first),
      idempotencyKey: idem('tuple-race-first-link'),
    });
    let changed = false;
    const racingClient = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'TransactWriteCommand' && !changed) {
          changed = true;
          await put(client, TABLE_BOOKKEEPING, {
            ...first, amount: '3', updatedAt: '2026-08-03T10:00:00.000Z',
          });
        }
        return client.send(command as never);
      },
    } as DynamoDBDocumentClient;
    await assert.rejects(() => linkPayment(racingClient, {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: linked.financeVersion, sourceId: second.id, identityToken: paymentIdentity(second),
      idempotencyKey: idem('tuple-race-second-link'),
    }));
    const projection = await projectFinance(client, setup.dealId, 'operator');
    assert.equal(projection.reconciliationStatus, 'reconciliation-required');
    assert.equal(projection.paymentLinkCount, 1);
  });

  it('recovers a committed lost response from the durable receipt with the same key', async () => {
    const setup = await bootstrapPayable('lost-response', '10');
    const source = payment('lost-response', '1');
    await put(client, TABLE_BOOKKEEPING, source);
    let lost = false;
    const lostResponseClient = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'TransactWriteCommand' && !lost) {
          lost = true;
          await client.send(command as never);
          throw Object.assign(new Error('synthetic lost response'), { name: 'TimeoutError' });
        }
        return client.send(command as never);
      },
    } as DynamoDBDocumentClient;
    const recovered = await linkPayment(lostResponseClient, {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: setup.version, sourceId: source.id, identityToken: paymentIdentity(source),
      idempotencyKey: idem('lost-response-link'),
    });
    assert.equal(recovered.outcome, 'replayed');
    const replay = await linkPayment(client, {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: setup.version, sourceId: source.id, identityToken: paymentIdentity(source),
      idempotencyKey: idem('lost-response-link'),
    });
    assert.equal(replay.outcome, 'replayed');
    assert.equal((await projectFinance(client, setup.dealId, 'operator')).paymentLinkCount, 1);
  });

  it('keeps an in-progress outcome unknown and safely recovers with the same key', async () => {
    const setup = await bootstrapPayable('in-progress-retry', '10');
    const source = payment('in-progress-retry', '1');
    await put(client, TABLE_BOOKKEEPING, source);
    let interrupted = false;
    const inProgressClient = {
      send: async (command: { constructor: { name: string } }) => {
        if (command.constructor.name === 'TransactWriteCommand' && !interrupted) {
          interrupted = true;
          throw Object.assign(new Error('synthetic processing'), { name: 'TransactionInProgressException' });
        }
        return client.send(command as never);
      },
    } as DynamoDBDocumentClient;
    const input = {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: setup.version, sourceId: source.id, identityToken: paymentIdentity(source),
      idempotencyKey: idem('in-progress-retry-link'),
    };
    await assert.rejects(
      () => linkPayment(inProgressClient, input),
      (error: Error & { statusCode?: number; outcome?: string }) =>
        error.statusCode === 503 && error.outcome === 'outcome_unknown',
    );
    const recovered = await linkPayment(client, input);
    assert.equal(recovered.financeVersion, setup.version + 1);
    assert.equal((await projectFinance(client, setup.dealId, 'operator')).paymentLinkCount, 1);
  });

  it('fails atomic writes after admin revocation or booking cancellation', async () => {
    const revoked = await bootstrapPayable('admin-revoked', '10');
    const revokedSource = payment('admin-revoked', '1');
    await put(client, TABLE_BOOKKEEPING, revokedSource);
    await put(client, TABLE_USERS, { ...key('USER', adminId), id: adminId, role: 'operator', disabled: true });
    await assert.rejects(() => linkPayment(client, {
      actorId: adminId, dealId: revoked.dealId, dealVersion: 1,
      expectedVersion: revoked.version, sourceId: revokedSource.id, identityToken: paymentIdentity(revokedSource),
      idempotencyKey: idem('admin-revoked-link'),
    }));
    await put(client, TABLE_USERS, { ...key('USER', adminId), id: adminId, role: 'admin', disabled: false });

    const cancelled = await bootstrapPayable('booking-cancelled', '10');
    const cancelledSource = payment('booking-cancelled', '1');
    await put(client, TABLE_BOOKKEEPING, cancelledSource);
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', cancelled.dealId), id: cancelled.dealId, version: 2,
      status: 'cancelled', active: true, organizationId: 'organization-cancelled',
    });
    await assert.rejects(() => linkPayment(client, {
      actorId: adminId, dealId: cancelled.dealId, dealVersion: 1,
      expectedVersion: cancelled.version, sourceId: cancelledSource.id,
      identityToken: paymentIdentity(cancelledSource), idempotencyKey: idem('booking-cancelled-link'),
    }));
  });

  it('races admin disable and booking cancellation against every finance write without partial state', async () => {
    let sequence = 0;
    const createBooking = async (label: string) => {
      const id = `booking-write-race-${label}-${sequence++}`;
      await put(client, TABLE_SPONSOR_CRM, {
        ...key('DEAL', id), id, version: 1, status: 'agreed',
        active: true, organizationId: `organization-${label}`,
      });
      return id;
    };
    const factories: Array<{
      name: string;
      prepare: (label: string) => Promise<{
        dealId: string;
        invoke: (racingClient: DynamoDBDocumentClient) => Promise<unknown>;
      }>;
    }> = [
      {
        name: 'classify',
        prepare: async (label) => {
          const id = await createBooking(label);
          return {
            dealId: id,
            invoke: (racingClient) => classifyFinance(racingClient, {
              actorId: adminId, dealId: id, dealVersion: 1,
              idempotencyKey: idem(`${label}-classify`),
              body: { invoiceRequirement: 'not-required' },
            }),
          };
        },
      },
      {
        name: 'request',
        prepare: async (label) => {
          const id = await createBooking(label);
          const classified = await classifyFinance(client, {
            actorId: adminId, dealId: id, dealVersion: 1,
            idempotencyKey: idem(`${label}-classify`),
            body: { invoiceRequirement: 'required', amountDue: '10', currency: 'EUR', taxMode: 'included' },
          });
          return {
            dealId: id,
            invoke: (racingClient) => recordInvoiceRequest(racingClient, {
              actorId: adminId, dealId: id, dealVersion: 1,
              expectedVersion: classified.financeVersion,
              idempotencyKey: idem(`${label}-request`),
            }),
          };
        },
      },
      {
        name: 'link-invoice',
        prepare: async (label) => {
          const id = await createBooking(label);
          const classified = await classifyFinance(client, {
            actorId: adminId, dealId: id, dealVersion: 1,
            idempotencyKey: idem(`${label}-classify`),
            body: { invoiceRequirement: 'required', amountDue: '10', currency: 'EUR', taxMode: 'included' },
          });
          const requested = await recordInvoiceRequest(client, {
            actorId: adminId, dealId: id, dealVersion: 1,
            expectedVersion: classified.financeVersion, idempotencyKey: idem(`${label}-request`),
          });
          const invoice = {
            ...key('DOCUMENT', `invoice-${label}`), id: `invoice-${label}`,
            documentType: 'invoice', status: 'active', sha256: 'c'.repeat(64),
            objectVersionId: `version-${label}`, verifiedByteSize: 900,
            createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
          };
          await put(client, TABLE_BOOKKEEPING, invoice);
          return {
            dealId: id,
            invoke: (racingClient) => linkInvoice(racingClient, {
              actorId: adminId, dealId: id, dealVersion: 1,
              expectedVersion: requested.financeVersion, sourceId: invoice.id,
              identityToken: invoiceIdentity(invoice), issuedOn: berlinDate(), dueOn: '2099-12-31',
              idempotencyKey: idem(`${label}-invoice`),
            }),
          };
        },
      },
      {
        name: 'link-payment',
        prepare: async (label) => {
          const setup = await bootstrapPayable(label, '10');
          const source = payment(label, '1');
          await put(client, TABLE_BOOKKEEPING, source);
          return {
            dealId: setup.dealId,
            invoke: (racingClient) => linkPayment(racingClient, {
              actorId: adminId, dealId: setup.dealId, dealVersion: 1,
              expectedVersion: setup.version, sourceId: source.id, identityToken: paymentIdentity(source),
              idempotencyKey: idem(`${label}-payment`),
            }),
          };
        },
      },
      {
        name: 'unlink-payment',
        prepare: async (label) => {
          const setup = await bootstrapPayable(label, '10');
          const source = payment(label, '1');
          await put(client, TABLE_BOOKKEEPING, source);
          const linked = await linkPayment(client, {
            actorId: adminId, dealId: setup.dealId, dealVersion: 1,
            expectedVersion: setup.version, sourceId: source.id, identityToken: paymentIdentity(source),
            idempotencyKey: idem(`${label}-payment`),
          });
          return {
            dealId: setup.dealId,
            invoke: (racingClient) => unlinkFinanceSource(racingClient, {
              actorId: adminId, dealId: setup.dealId, dealVersion: 1,
              expectedVersion: linked.financeVersion, kind: 'transaction', sourceId: source.id,
              idempotencyKey: idem(`${label}-unlink`),
            }),
          };
        },
      },
      {
        name: 'unlink-invoice',
        prepare: async (label) => {
          const setup = await bootstrapPayable(label, '10');
          return {
            dealId: setup.dealId,
            invoke: (racingClient) => unlinkFinanceSource(racingClient, {
              actorId: adminId, dealId: setup.dealId, dealVersion: 1,
              expectedVersion: setup.version, kind: 'document', sourceId: `invoice-${label}`,
              idempotencyKey: idem(`${label}-unlink-invoice`),
            }),
          };
        },
      },
      {
        name: 'void',
        prepare: async (label) => {
          const id = await createBooking(label);
          const classified = await classifyFinance(client, {
            actorId: adminId, dealId: id, dealVersion: 1,
            idempotencyKey: idem(`${label}-classify`),
            body: { invoiceRequirement: 'not-required' },
          });
          return {
            dealId: id,
            invoke: (racingClient) => voidFinance(racingClient, { reason: "Synthetic cancellation test",
              actorId: adminId, dealId: id, dealVersion: 1,
              expectedVersion: classified.financeVersion,
              idempotencyKey: idem(`${label}-void`),
            }),
          };
        },
      },
    ];

    for (const boundary of ['admin-disable', 'booking-cancel'] as const) {
      for (const factory of factories) {
        await put(client, TABLE_USERS, {
          ...key('USER', adminId), id: adminId, role: 'admin', disabled: false,
        });
        const label = `${boundary}-${factory.name}`;
        const prepared = await factory.prepare(label);
        let raced = false;
        const racingClient = {
          send: async (command: { constructor: { name: string } }) => {
            if (command.constructor.name !== 'TransactWriteCommand' || raced) {
              return client.send(command as never);
            }
            raced = true;
            const boundaryWrite = boundary === 'admin-disable'
              ? put(client, TABLE_USERS, {
                ...key('USER', adminId), id: adminId, role: 'operator', disabled: true,
              })
              : put(client, TABLE_SPONSOR_CRM, {
                ...key('DEAL', prepared.dealId), id: prepared.dealId,
                version: 2, status: 'cancelled', active: true,
                organizationId: `organization-${label}`,
              });
            const [transaction] = await Promise.allSettled([
              client.send(command as never),
              boundaryWrite,
            ]);
            if (transaction.status === 'rejected') throw transaction.reason;
            return transaction.value;
          },
        } as DynamoDBDocumentClient;
        await Promise.allSettled([prepared.invoke(racingClient)]);
        assert.equal(raced, true);
        const state = (await client.send(new GetCommand({
          TableName: TABLE_SPONSOR_CRM,
          Key: key('SPONSOR_FINANCE', prepared.dealId),
          ConsistentRead: true,
        }))).Item;
        if (state) {
          const listedIds = [
            ...(state.invoiceLinkId ? [String(state.invoiceLinkId)] : []),
            ...((state.paymentLinkIds || []) as string[]),
          ];
          for (const id of listedIds) {
            const parts = id.split('#');
            const kind = parts.at(-2) as 'document' | 'transaction';
            const sourceId = String(parts.at(-1));
            const [link, claim] = await Promise.all([
              client.send(new GetCommand({
                TableName: TABLE_SPONSOR_CRM, Key: { PK: id, SK: id }, ConsistentRead: true,
              })),
              client.send(new GetCommand({
                TableName: TABLE_BOOKKEEPING,
                Key: key(`SPONSOR_FINANCE_CLAIM#${kind}`, sourceId),
                ConsistentRead: true,
              })),
            ]);
            assert.equal(Boolean(link.Item), Boolean(claim.Item), `${label} link/claim parity`);
          }
        }
      }
    }
    await put(client, TABLE_USERS, {
      ...key('USER', adminId), id: adminId, role: 'admin', disabled: false,
    });
  });

  it('guards every document cleanup, link, report, delete, and duplicate path', async () => {
    const owner = 'guard-matrix-owner';
    const hashFor = (index: number) => index.toString(16).padStart(64, '0');
    const makeDocument = async (
      label: string,
      overrides: Record<string, unknown> = {},
    ) => {
      const id = `invoice-guard-${label}`;
      const document = Object.fromEntries(Object.entries({
        ...key('DOCUMENT', id), id, documentType: 'invoice', status: 'active',
        sha256: hashFor(id.length), declaredSha256: hashFor(id.length),
        objectVersionId: `version-${label}`, verifiedByteSize: 900,
        creatorIdempotencyKey: owner,
        uploadAuthorizationExpiresAt: '2020-01-01T00:00:00.000Z',
        linkRefCount: 0, reportRefCount: 0,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        ...overrides,
      }).filter(([, value]) => value !== undefined));
      await put(client, TABLE_BOOKKEEPING, document);
      await put(client, TABLE_BOOKKEEPING, {
        ...key('SPONSOR_FINANCE_CLAIM#document', id),
        recordType: 'sponsor-finance-claim', kind: 'document', sourceId: id,
        dealId: `booking-${label}`, linkId: `finance-link-${label}`,
        identityToken: `identity-${label}`,
      });
      return document;
    };
    const unchanged = async (document: Record<string, unknown>, action: () => Promise<unknown>) => {
      await assert.rejects(action);
      const current = (await client.send(new GetCommand({
        TableName: TABLE_BOOKKEEPING,
        Key: { PK: document.PK, SK: document.SK },
        ConsistentRead: true,
      }))).Item;
      assert.deepEqual(current, document);
    };

    const deleteDoc = await makeDocument('delete');
    await unchanged(deleteDoc, () => deleteBookkeepingItem(client, 'document', String(deleteDoc.id)));

    const cleanup = await makeDocument('cleanup', { status: 'pending', objectVersionId: undefined });
    await unchanged(cleanup, () => markDocumentCleanupRequired(client, String(cleanup.id), owner));

    const lease = await makeDocument('lease', { status: 'pending', objectVersionId: undefined });
    await put(client, TABLE_BOOKKEEPING, {
      ...key('DOCUMENT_HASH', String(lease.declaredSha256)),
      documentId: lease.id, state: 'pending', creatorIdempotencyKey: owner,
    });
    await unchanged(lease, () => renewDocumentPrepareLease(
      client, String(lease.id), String(lease.declaredSha256), owner,
      '2099-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z',
    ));

    const pending = await makeDocument('pending-remove', { status: 'pending', objectVersionId: undefined });
    await put(client, TABLE_BOOKKEEPING, {
      ...key('DOCUMENT_HASH', String(pending.declaredSha256)),
      documentId: pending.id, state: 'pending', creatorIdempotencyKey: owner,
    });
    await unchanged(pending, () => removePendingDocumentClaim(
      client, String(pending.id), String(pending.declaredSha256), owner,
    ));

    const linkCreate = await makeDocument('link-create');
    const linkTransaction = payment('guard-link-create', '1');
    await put(client, TABLE_BOOKKEEPING, linkTransaction);
    await unchanged(linkCreate, () => createDocumentLink(client, {
      documentId: String(linkCreate.id), transactionId: String(linkTransaction.id),
      coverageType: 'invoice',
    }));

    const linkDelete = await makeDocument('link-delete', { linkRefCount: 1 });
    const link = {
      ...key('LINK', 'guard-link'), id: 'guard-link',
      documentId: linkDelete.id, transactionId: 'transaction-link',
      coverageType: 'invoice',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, link);
    await unchanged(linkDelete, () => deleteDocumentLink(client, link as never));
    assert.ok((await client.send(new GetCommand({
      TableName: TABLE_BOOKKEEPING, Key: { PK: link.PK, SK: link.SK },
    }))).Item);

    const reportAdd = await makeDocument('report-add');
    assert.equal(await addDocumentReportReference(client, String(reportAdd.id), 'report-add'), true);
    assert.equal(await addDocumentReportReference(client, String(reportAdd.id), 'report-add'), false);
    const reportedDocument = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: { PK: reportAdd.PK, SK: reportAdd.SK } }))).Item!;
    assert.equal(reportedDocument.reportRefCount, 1);
    assert.equal(invoiceIdentity(reportedDocument), invoiceIdentity(reportAdd));

    const reportRemove = await makeDocument('report-remove', { reportRefCount: 1 });
    const reportGuard = `DOCUMENT_REPORT_REF#${reportRemove.id}#report-remove`;
    await put(client, TABLE_BOOKKEEPING, {
      PK: reportGuard, SK: reportGuard, documentId: reportRemove.id, reportId: 'report-remove',
    });
    await removeDocumentReportReference(client, String(reportRemove.id), 'report-remove');
    const removedReportDocument = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: { PK: reportRemove.PK, SK: reportRemove.SK } }))).Item!;
    assert.equal(removedReportDocument.reportRefCount, 0);
    assert.equal(invoiceIdentity(removedReportDocument), invoiceIdentity(reportRemove));
    assert.equal((await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: { PK: reportGuard, SK: reportGuard } }))).Item, undefined);

    const unique = 'guarded-ingestion-duplicate';
    const first = await putBookkeepingItem(client, 'document', {
      status: 'active', documentType: 'invoice', marker: 'original',
    }, unique);
    await put(client, TABLE_BOOKKEEPING, {
      ...key('SPONSOR_FINANCE_CLAIM#document', first.item.id),
      recordType: 'sponsor-finance-claim', kind: 'document', sourceId: first.item.id,
      dealId: 'booking-duplicate', linkId: 'link-duplicate', identityToken: 'identity-duplicate',
    });
    const duplicate = await putBookkeepingItem(client, 'document', {
      status: 'active', documentType: 'invoice', marker: 'changed',
    }, unique);
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.item.marker, 'original');
  });

  it('keeps candidate pages globally ordered without duplicates', async () => {
    const ids = Array.from({ length: 31 }, (_, index) => `candidate-page-${String(30 - index).padStart(2, '0')}`);
    for (const id of ids) await put(client, TABLE_BOOKKEEPING, payment(id, '1'));
    const seen: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await listFinanceCandidates(client, {
        kind: 'transaction', currency: 'EUR', limit: 7, cursor,
      });
      seen.push(...page.items.filter((item) => String(item.id).startsWith('payment-candidate-page-')).map((item) => String(item.id)));
      cursor = page.nextCursor || undefined;
    } while (cursor);
    const expected = ids.map((id) => `payment-${id}`).sort();
    assert.deepEqual(seen, expected);
    assert.equal(new Set(seen).size, seen.length);
  });

  it('cancels every real 50-action payment transaction position without partial effects', async () => {
    const setup = await bootstrapPayable('link-cap', '20');
    let version = setup.version;
    for (let index = 0; index < 19; index++) {
      const source = payment(`link-cap-${index}`, '1');
      await put(client, TABLE_BOOKKEEPING, source);
      const linked = await linkPayment(client, {
        actorId: adminId, dealId: setup.dealId, dealVersion: 1,
        expectedVersion: version, sourceId: source.id, identityToken: paymentIdentity(source),
        idempotencyKey: idem(`link-cap-${index}`),
      });
      version = linked.financeVersion;
    }
    const twentieth = payment('link-cap-19', '1');
    await put(client, TABLE_BOOKKEEPING, twentieth);
    const actionPositions = [
      'current administrator',
      'current booking',
      ...Array.from({ length: 19 }, (_, index) => [
        `existing payment ${index + 1} source identity`,
        `existing payment ${index + 1} reverse claim`,
      ]).flat(),
      'invoice reverse claim identity',
      'invoice finance link identity',
      'invoice source identity and evidence counter',
      'bookkeeping evidence tuple uniqueness',
      'prospective payment source identity',
      'prospective reverse claim uniqueness',
      'prospective sponsor-finance link uniqueness',
      'open Finom Task pin',
      'finance version and payment-link list',
      'idempotency receipt uniqueness',
      'history event uniqueness',
    ];
    assert.equal(actionPositions.length, MAX_PAYMENT_LINK_TRANSACTION_ACTIONS);

    for (let cancellationIndex = 0; cancellationIndex < actionPositions.length; cancellationIndex++) {
      let actionCount = 0;
      let rawCancellation: (Error & {
        CancellationReasons?: Array<{ Code?: string }>;
      }) | undefined;
      let beforeItems: Array<Record<string, unknown> | undefined> = [];
      let actionKeys: Array<{ TableName: string; Key: { PK: string; SK: string } }> = [];
      const cancellationClient = {
        send: async (command: {
          constructor: { name: string };
          input?: { TransactItems?: Array<Record<string, any>> };
        }) => {
          if (command.constructor.name === 'TransactWriteCommand') {
            const actions = command.input?.TransactItems || [];
            actionCount = actions.length;
            actionKeys = actions.map((action) => {
              const operation = action.ConditionCheck || action.Put || action.Update || action.Delete;
              const item = operation.Item as Record<string, unknown> | undefined;
              const keyValue = (operation.Key || { PK: item?.PK, SK: item?.SK }) as {
                PK: string;
                SK: string;
              };
              return { TableName: String(operation.TableName), Key: keyValue };
            });
            beforeItems = await Promise.all(actionKeys.map(async ({ TableName, Key }) =>
              (await client.send(new GetCommand({
                TableName, Key, ConsistentRead: true,
              }))).Item));
            const targetAction = actions[cancellationIndex];
            const targetOperation = targetAction.ConditionCheck
              || targetAction.Put
              || targetAction.Update
              || targetAction.Delete;
            const target = actionKeys[cancellationIndex];
            const targetBefore = beforeItems[cancellationIndex];
            if (targetAction.Put) {
              assert.equal(targetBefore, undefined, `${actionPositions[cancellationIndex]} starts absent`);
              await put(client, target.TableName, {
                ...target.Key,
                cancellationProbe: actionPositions[cancellationIndex],
              });
            } else {
              assert.ok(targetBefore, `${actionPositions[cancellationIndex]} starts present`);
              await client.send(new DeleteCommand({
                TableName: target.TableName,
                Key: target.Key,
              }));
            }
            try {
              return await client.send(command as never);
            } catch (error) {
              rawCancellation = error as typeof rawCancellation;
              throw error;
            } finally {
              if (targetBefore) {
                await put(client, target.TableName, targetBefore);
              } else {
                await client.send(new DeleteCommand({
                  TableName: target.TableName,
                  Key: target.Key,
                }));
              }
            }
          }
          return client.send(command as never);
        },
      } as DynamoDBDocumentClient;
      await assert.rejects(
        () => linkPayment(cancellationClient, {
          actorId: adminId, dealId: setup.dealId, dealVersion: 1,
          expectedVersion: version, sourceId: twentieth.id, identityToken: paymentIdentity(twentieth),
          idempotencyKey: idem(`link-cap-cancel-${cancellationIndex}`),
        }),
        (error: Error & { statusCode?: number }) => error.statusCode === 409,
      );
      assert.equal(actionCount, MAX_PAYMENT_LINK_TRANSACTION_ACTIONS);
      assert.equal(rawCancellation?.name, 'TransactionCanceledException');
      const codes = rawCancellation?.CancellationReasons?.map((reason) => reason.Code) || [];
      assert.equal(
        codes[cancellationIndex],
        'ConditionalCheckFailed',
        `${actionPositions[cancellationIndex]} cancels at action ${cancellationIndex}`,
      );
      assert.ok(
        codes.every((code, index) =>
          index === cancellationIndex ? code === 'ConditionalCheckFailed' : code === 'None'),
        `${actionPositions[cancellationIndex]} is the only failed action`,
      );
      const afterItems = await Promise.all(actionKeys.map(async ({ TableName, Key }) =>
        (await client.send(new GetCommand({
          TableName, Key, ConsistentRead: true,
        }))).Item));
      assert.deepEqual(
        afterItems,
        beforeItems,
        `${actionPositions[cancellationIndex]} cancellation has zero partial effects`,
      );
    }
    assert.equal((await projectFinance(client, setup.dealId, 'operator')).paymentLinkCount, 19);
  });

  it('accepts exactly 20 payment links, rejects link 21 and prospective overpayment', async () => {
    const setup = await bootstrapPayable('link-cap-success', '20');
    let version = setup.version;
    for (let index = 0; index < 19; index++) {
      const source = payment(`link-cap-success-${index}`, '1');
      await put(client, TABLE_BOOKKEEPING, source);
      const linked = await linkPayment(client, {
        actorId: adminId, dealId: setup.dealId, dealVersion: 1,
        expectedVersion: version, sourceId: source.id, identityToken: paymentIdentity(source),
        idempotencyKey: idem(`link-cap-success-${index}`),
      });
      version = linked.financeVersion;
    }
    const twentieth = payment('link-cap-success-19', '1');
    await put(client, TABLE_BOOKKEEPING, twentieth);
    const twentiethLinked = await linkPayment(client, {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: version, sourceId: twentieth.id, identityToken: paymentIdentity(twentieth),
      idempotencyKey: idem('link-cap-success-19'),
    });
    version = twentiethLinked.financeVersion;
    const twentyFirst = payment('link-cap-success-20', '1');
    await put(client, TABLE_BOOKKEEPING, twentyFirst);
    await assert.rejects(() => linkPayment(client, {
      actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: version, sourceId: twentyFirst.id, identityToken: paymentIdentity(twentyFirst),
      idempotencyKey: idem('link-cap-success-20'),
    }));
    const capped = await projectFinance(client, setup.dealId, 'operator');
    assert.equal(capped.paymentLinkCount, 20);
    assert.equal(capped.paymentState, 'paid');
    let repairActions = 0;
    const measuredClient = { send: async (command: { constructor: { name: string }; input?: { TransactItems?: unknown[] } }) => {
      if (command.constructor.name === 'TransactWriteCommand') repairActions = command.input?.TransactItems?.length || 0;
      return client.send(command as never);
    } } as DynamoDBDocumentClient;
    await attachPaymentEvidence(measuredClient, { actorId: adminId, dealId: setup.dealId, dealVersion: 1,
      expectedVersion: version, documentId: capped.invoice!.id, transactionIds: capped.payments.map((item) => item.id),
      idempotencyKey: idem('twenty-evidence-tuples') });
    assert.equal(repairActions, 88, 'the real maximum repair transaction is below the 100-action limit');
    const firstLinked = payment('link-cap-success-0', '1');
    const guardedEdits = await Promise.allSettled([
      updateBookkeepingTransaction(client, firstLinked.id, firstLinked.updatedAt, {
        ...firstLinked, amount: '1.1',
      }),
      deleteBookkeepingItem(client, 'bookkeeping', firstLinked.id),
    ]);
    assert.deepEqual(guardedEdits.map((result) => result.status), ['rejected', 'rejected']);
    assert.equal((await projectFinance(client, setup.dealId, 'operator')).paymentLinkCount, 20);

    const overpay = await bootstrapPayable('overpay', '1');
    const tooLarge = payment('overpay', '1.0001');
    await put(client, TABLE_BOOKKEEPING, tooLarge);
    await assert.rejects(() => linkPayment(client, {
      actorId: adminId, dealId: overpay.dealId, dealVersion: 1,
      expectedVersion: overpay.version, sourceId: tooLarge.id, identityToken: paymentIdentity(tooLarge),
      idempotencyKey: idem('overpay-link'),
    }));
    assert.equal((await projectFinance(client, overpay.dealId, 'operator')).paymentLinkCount, 0);
  });

  it('issues without a PDF, records evidence payments, swaps them for ledger rows, and projects the portfolio', async () => {
    const dealId = 'booking-evidence-1';
    const organizationId = 'organization-evidence-1';
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('ORGANIZATION', organizationId), id: organizationId, version: 1, displayName: 'Synthetic Evidence Sponsor',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', dealId), id: dealId, version: 1, status: 'agreed', active: true, organizationId,
      title: 'Synthetic workshop', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DELIVERABLE', 'deliverable-evidence-1'), id: 'deliverable-evidence-1', dealId, organizationId,
      channel: 'workshop', plannedPublicationDate: '2026-08-18', publishedAt: '2026-08-18T16:00:00Z', version: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const base = { actorId: adminId, dealId, dealVersion: 1 };
    let version = (await classifyFinance(client, {
      ...base, idempotencyKey: idem('evidence-classify'),
      body: { invoiceRequirement: 'required', amountDue: '5000', currency: 'EUR', taxMode: 'unknown' },
    })).financeVersion;
    const context = { today: '2026-08-25', deliveredOn: '2026-08-18' };
    let projection = await projectFinance(client, dealId, 'admin', context);
    assert.equal(projection.invoiceState, 'to-request');
    assert.deepEqual(projection.followUp, { code: 'send-invoice', party: 'us', since: '2026-08-18' });

    await assert.rejects(() => issueInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-issue-bad'),
      invoiceNumber: 'SYN/1', issuedOn: '2026-08-20', dueOn: '2026-08-19',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 400);
    await assert.rejects(() => recordPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-pay-early'),
      receivedOn: '2026-08-20', amount: '1', currency: 'EUR', method: 'bank-report',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    const unnumbered = await issueInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-issue-portal'),
      issuedOn: '2026-08-19', dueOn: '2026-09-18',
    });
    assert.equal((await projectFinance(client, dealId, 'admin', context)).finance?.invoiceNumber, undefined);
    version = unnumbered.financeVersion;
    const issue = {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-issue'),
      invoiceNumber: 'SYN/2026/1', issuedOn: '2026-08-20', sentOn: '2026-08-20', dueOn: '2026-09-19',
    };
    version = (await issueInvoice(client, issue)).financeVersion;
    assert.equal((await issueInvoice(client, issue)).outcome, 'replayed');
    projection = await projectFinance(client, dealId, 'operator', { today: '2026-10-14', deliveredOn: '2026-08-18' });
    assert.equal(projection.invoiceState, 'issued');
    assert.equal(projection.timingState, 'overdue');
    assert.equal(projection.daysOverdue, 25);
    assert.equal(projection.finance?.invoiceNumber, 'SYN/2026/1');
    assert.equal(projection.finance?.sentOn, '2026-08-20');
    assert.deepEqual(projection.followUp, { code: 'payment-follow-up', party: 'us', since: '2026-09-19', daysOverdue: 25 });

    version = (await updateFollowThrough(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-waiting'),
      body: {
        waitingOn: { party: 'us', reason: 'payment-link', since: '2026-09-25', note: 'Sponsor asked to pay by card' },
        evidence: [{ kind: 'email', ref: 'thread:synthetic-1', label: 'Invoice sent', on: '2026-08-20' }],
      },
    })).financeVersion;
    await assert.rejects(() => updateFollowThrough(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-waiting-bad'),
      body: { evidence: [{ kind: 'url', ref: 'http://insecure.example.invalid' }] },
    }), (error: Error & { statusCode?: number }) => error.statusCode === 400);
    projection = await projectFinance(client, dealId, 'operator', { today: '2026-10-14' });
    assert.deepEqual(projection.followUp, { code: 'unblock', party: 'us', since: '2026-09-25', reason: 'payment-link' });
    assert.equal(projection.finance?.evidence?.[0].ref, 'thread:synthetic-1');

    version = (await updateFollowThrough(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-unblocked'), body: { waitingOn: null },
    })).financeVersion;
    const partial = await recordPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-pay-1'),
      receivedOn: '2026-09-30', amount: '2000', currency: 'EUR', method: 'bank-report', reference: 'September report',
    });
    version = partial.financeVersion;
    await assert.rejects(() => recordPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-pay-over'),
      receivedOn: '2026-10-01', amount: '3000.0001', currency: 'EUR', method: 'sponsor-confirmation',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    await assert.rejects(() => recordPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-pay-usd'),
      receivedOn: '2026-10-01', amount: '1', currency: 'USD', method: 'processor',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    projection = await projectFinance(client, dealId, 'operator', { today: '2026-10-14' });
    assert.equal(projection.paymentState, 'unpaid');
    assert.equal(projection.outstanding, '5000');
    assert.equal(projection.paid, '0');
    assert.equal(projection.lastPaymentOn, undefined);
    assert.deepEqual(projection.payments.map((item) => [item.source, item.amount, item.method]), [['recorded', '2000', 'bank-report']]);
    await assert.rejects(() => voidFinance(client, { reason: 'Synthetic cancellation test',
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-void'),
    }));

    const ledger = await financeLedger(client, '2026-10-14');
    const row = ledger.rows.find((item) => item.dealId === dealId)!;
    assert.equal(row.organizationName, 'Synthetic Evidence Sponsor');
    assert.equal(row.dealTitle, 'Synthetic workshop');
    assert.equal(row.outstanding, '5000');
    assert.equal(row.deliveredOn, '2026-08-18');
    assert.deepEqual(row.recordedPayments, [{ id: projection.payments[0].id, amount: '2000', receivedOn: '2026-09-30' }],
      'the portfolio row carries the payment a bookkeeping row can still confirm');
    assert.ok(ledger.followUps.some((item) => item.dealId === dealId && item.followUp.code === 'reconcile'));
    const overdue = ledger.forecast.find((item) => item.bucket === 'overdue' && item.currency === 'EUR')!;
    assert.ok(overdue.dealIds.includes(dealId));

    const ledgerRow = {
      ...key('BOOKKEEPING', 'payment-evidence-ledger'), id: 'payment-evidence-ledger', amount: '2000', currency: 'EUR',
      paidDate: '2026-09-30', createdAt: '2026-10-05T00:00:00.000Z', updatedAt: '2026-10-05T00:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, ledgerRow);
    await assert.rejects(() => linkPayment(client, {
      ...base, expectedVersion: version, sourceId: ledgerRow.id, identityToken: paymentIdentity(ledgerRow),
      idempotencyKey: idem('evidence-double-count'),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409, 'a look-alike recorded payment blocks double counting');
    const recordedId = projection.payments[0].id;
    const extra = await recordPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-pay-extra'),
      receivedOn: '2026-10-02', amount: '10', currency: 'EUR', method: 'other',
    });
    version = (await deleteRecordedPayment(client, {
      ...base, expectedVersion: extra.financeVersion, idempotencyKey: idem('evidence-delete'),
      paymentId: String(extra.recordId).split('#').at(-1)!,
    })).financeVersion;
    version = (await linkPayment(client, {
      ...base, expectedVersion: version, sourceId: ledgerRow.id, identityToken: paymentIdentity(ledgerRow),
      idempotencyKey: idem('evidence-ledger-link'), replacesPaymentId: recordedId,
    })).financeVersion;
    assert.equal((await client.send(new GetCommand({
      TableName: TABLE_SPONSOR_CRM, Key: key('SPONSOR_FINANCE_PAYMENT', `${dealId}#${recordedId}`),
    }))).Item, undefined, 'the replaced recorded payment is removed atomically');
    version = (await recordPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('evidence-pay-rest'),
      receivedOn: '2026-10-10', amount: '3000', currency: 'EUR', method: 'sponsor-confirmation',
    })).financeVersion;
    projection = await projectFinance(client, dealId, 'operator', { today: '2026-10-14' });
    assert.equal(projection.paymentState, 'partially-paid');
    assert.equal(projection.timingState, 'overdue');
    assert.equal(projection.followUp.code, 'reconcile');
    assert.deepEqual(projection.payments.map((item) => item.source), ['ledger', 'recorded']);
    assert.equal(projection.paymentLinkCount, 2);

    const pdf = {
      ...key('DOCUMENT', 'invoice-evidence-1'), id: 'invoice-evidence-1', documentType: 'invoice', status: 'active',
      sha256: 'c'.repeat(64), objectVersionId: 'version-evidence', verifiedByteSize: 900,
      createdAt: '2026-10-05T00:00:00.000Z', updatedAt: '2026-10-05T00:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, pdf);
    version = (await linkInvoice(client, {
      ...base, expectedVersion: version, sourceId: pdf.id, identityToken: invoiceIdentity(pdf),
      idempotencyKey: idem('evidence-pdf'),
    })).financeVersion;
    projection = await projectFinance(client, dealId, 'operator', { today: '2026-10-14' });
    assert.equal(projection.invoice?.id, pdf.id);
    assert.equal(projection.finance?.dueOn, '2026-09-19', 'attaching the PDF keeps the recorded invoice dates');
    await unlinkFinanceSource(client, {
      ...base, expectedVersion: version, kind: 'document', sourceId: pdf.id, idempotencyKey: idem('evidence-pdf-unlink'),
    });
    projection = await projectFinance(client, dealId, 'operator', { today: '2026-10-14' });
    assert.equal(projection.invoiceState, 'issued');
    assert.equal(projection.invoice, undefined);
    const history = await listFinanceHistory(client, dealId);
    for (const code of ['invoice-issued', 'payment-recorded', 'payment-record-deleted', 'follow-through-updated']) {
      assert.ok(history.some((item) => item.eventCode === code), code);
    }
    assert.equal(JSON.stringify(history).includes('September report'), false);
  });

  it('books verified receipts atomically, deduplicates globally, and corrects cash without settling a short receipt', async () => {
    const seeded = await bootstrapPayable('verified-receipt', '100');
    const input = { actorId: adminId, dealId: seeded.dealId, dealVersion: 1, expectedVersion: seeded.version,
      idempotencyKey: idem('verified-receipt'), receivedOn: '2026-10-01', amount: '40', currency: 'EUR',
      reference: 'synthetic-bank:account-one:txn-verified', counterparty: 'Synthetic Sponsor', amountEur: '39' };
    const recorded = await receivePayment(client, input);
    assert.equal((await receivePayment(client, { ...input, expectedVersion: recorded.financeVersion })).recordId, recorded.recordId, 'same-key retry survives a CLI version refresh');
    await assert.rejects(() => receivePayment(client, { ...input, amount: '41', expectedVersion: recorded.financeVersion }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    let projection = await projectFinance(client, seeded.dealId, 'admin');
    assert.equal(projection.paymentState, 'partially-paid');
    assert.equal(projection.outstanding, '60');
    assert.equal(projection.finance!.amountDue, '100');
    assert.equal(projection.payments[0].source, 'ledger');
    const sourceId = projection.payments[0].id;
    const sourceKey = key('BOOKKEEPING', sourceId);
    const source = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: sourceKey }))).Item!;
    assert.equal(source.amount, '40');
    assert.equal(source.amountEur, '39');
    assert.equal(source.statementRef, input.reference);
    const evidence = documentLinkItem({ documentId: projection.invoice!.id, transactionId: sourceId, coverageType: 'evidence' });
    assert.ok((await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: { PK: evidence.PK, SK: evidence.SK } }))).Item);
    const original = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('DOCUMENT', projection.invoice!.id) }))).Item!;
    assert.equal(original.linkRefCount, 1, 'receipt replay does not duplicate the evidence counter');
    await assert.rejects(() => updateBookkeepingTransaction(client, sourceId, String(source.updatedAt), { amount: '99' }));
    const other = await bootstrapPayable('duplicate-receipt', '100');
    await assert.rejects(() => receivePayment(client, { ...input, dealId: other.dealId, expectedVersion: other.version, idempotencyKey: idem('duplicate-receipt') }),
      (error: Error & { statusCode?: number }) => error.statusCode === 422);
    const correctedInput = { ...input, sourceId, expectedVersion: recorded.financeVersion,
      amount: '35', amountEur: '34', idempotencyKey: idem('correct-verified-receipt') };
    const corrected = await correctReceipt(client, correctedInput);
    assert.equal((await correctReceipt(client, { ...correctedInput, expectedVersion: corrected.financeVersion })).recordId, corrected.recordId);
    await assert.rejects(() => correctReceipt(client, { ...correctedInput, amount: '36', expectedVersion: corrected.financeVersion }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    projection = await projectFinance(client, seeded.dealId, 'admin');
    assert.equal(projection.reconciliationStatus, 'coherent');
    assert.equal(projection.outstanding, '65');
    assert.equal(projection.paid, '35');
    assert.equal(projection.finance!.amountDue, '100');
    assert.equal(projection.payments[0].amountEur, '34');
    const audit = (await listFinanceHistory(client, seeded.dealId)).find((row) => row.eventCode === 'receipt-corrected')!;
    assert.deepEqual((audit.details as { before: { amount: string }; after: { amount: string } }).before.amount, '40');
    await assert.rejects(() => correctReceipt(client, { ...correctedInput, amount: '36', idempotencyKey: idem('stale-correction') }));
    assert.equal((await projectFinance(client, seeded.dealId, 'admin')).paid, '35');
  });

  it('updates conversion metadata through the owner-aware canonical sponsor receipt route', async () => {
    process.env.SPONSOR_FINANCE_ENABLED = 'true';
    const seeded = await bootstrapPayable('receipt-conversion-route', '100', 'USD');
    const received = await receivePayment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: seeded.version, idempotencyKey: idem('conversion-route-receive'), receivedOn: '2026-10-02',
      amount: '40', currency: 'USD', reference: 'synthetic-bank:conversion-route', counterparty: 'Synthetic Sponsor' });
    const sourceId = (await projectFinance(client, seeded.dealId, 'admin')).payments[0].id;
    const sourceBefore = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('BOOKKEEPING', sourceId) }))).Item!;
    const claimBefore = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('SPONSOR_FINANCE_CLAIM#transaction', sourceId) }))).Item!;
    const { handleSponsorFinanceRoutes } = await import('../src/routes/sponsorFinance');
    const route = `/api/sponsor-crm/finance/receipts/${sourceId}/conversion`;
    const event = { headers: { 'x-user-id': adminId }, body: JSON.stringify({ amountEur: '36.72', rateSource: 'Synthetic ECB rate' }) };
    const response = await handleSponsorFinanceRoutes(route, 'PUT', event as any, client);
    assert.equal(response?.statusCode, 200);
    const updated = JSON.parse(response!.body);
    assert.equal(updated.amount, sourceBefore.amount);
    assert.equal(updated.currency, sourceBefore.currency);
    assert.equal(updated.updatedAt, sourceBefore.updatedAt, 'conversion metadata must not change the finance identity token');
    assert.equal(updated.amountEur, '36.72');
    assert.equal(updated.rateSource, 'Synthetic ECB rate');
    assert.equal(updated.audit.at(-1).action, 'receipt-conversion-updated');
    assert.equal(updated.audit.at(-1).actor, adminId);
    assert.deepEqual((await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('SPONSOR_FINANCE_CLAIM#transaction', sourceId) }))).Item, claimBefore);
    assert.equal((await getFinanceState(client, seeded.dealId))?.version, received.financeVersion);
    await assert.rejects(() => updateBookkeepingTransaction(client, sourceId, String(updated.updatedAt), { amountEur: '36.72' }));
    const repeated = await handleSponsorFinanceRoutes(route, 'PUT', event as any, client);
    assert.equal(repeated?.statusCode, 200);
    assert.equal(JSON.parse(repeated!.body).audit.length, updated.audit.length + 1);
  });

  it('updates Company and What on an owned receipt with a claim-safe idempotent CAS', async () => {
    process.env.SPONSOR_FINANCE_ENABLED = 'true';
    const seeded = await bootstrapPayable('receipt-metadata-route');
    const received = await receivePayment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: seeded.version, idempotencyKey: idem('metadata-route-receive'), receivedOn: '2026-10-02',
      amount: '40', currency: 'EUR', reference: 'synthetic-bank:metadata-route', counterparty: 'Synthetic Sponsor' });
    const sourceId = (await projectFinance(client, seeded.dealId, 'admin')).payments[0].id;
    const sourceKey = key('BOOKKEEPING', sourceId);
    const before = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: sourceKey }))).Item!;
    const claimKeyValue = key('SPONSOR_FINANCE_CLAIM#transaction', sourceId);
    const claimBefore = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: claimKeyValue }))).Item!;
    const linkKeyValue = String(claimBefore.linkId);
    const linkBefore = (await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM,
      Key: { PK: linkKeyValue, SK: linkKeyValue } }))).Item!;
    const { handleSponsorFinanceRoutes } = await import('../src/routes/sponsorFinance');
    const path = `/api/sponsor-crm/finance/receipts/${sourceId}/metadata`;
    const idempotencyKey = idem('receipt-metadata-update');
    const body = { expectedUpdatedAt: String(before.updatedAt), counterparty: 'Edited Synthetic Sponsor',
      description: 'Synthetic consulting service for October', idempotencyKey };
    const event = { headers: { 'x-user-id': adminId }, body: JSON.stringify(body) };

    const response = await handleSponsorFinanceRoutes(path, 'PUT', event as any, client);
    assert.equal(response?.statusCode, 200, response?.body);
    const updated = JSON.parse(response!.body);
    assert.equal(updated.counterparty, body.counterparty);
    assert.equal(updated.description, body.description);
    assert.ok(Date.parse(updated.updatedAt) > Date.parse(String(before.updatedAt)));
    assert.equal(updated.amount, before.amount);
    assert.equal(updated.currency, before.currency);
    assert.equal(updated.statementRef, before.statementRef);
    assert.equal(updated.audit.at(-1).action, 'receipt-metadata-updated');
    assert.equal(updated.audit.at(-1).actor, adminId);

    const nextIdentity = paymentIdentity(updated);
    const claimAfter = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: claimKeyValue }))).Item!;
    const linkAfter = (await client.send(new GetCommand({ TableName: TABLE_SPONSOR_CRM,
      Key: { PK: linkKeyValue, SK: linkKeyValue } }))).Item!;
    assert.equal(claimAfter.identityToken, nextIdentity);
    assert.equal(linkAfter.identityToken, nextIdentity);
    assert.equal(linkAfter.financeVersion, received.financeVersion + 1);
    assert.equal((await getFinanceState(client, seeded.dealId))?.version, received.financeVersion + 1);
    assert.equal((await listFinanceHistory(client, seeded.dealId)).filter((item) => item.eventCode === 'receipt-metadata-updated').length, 1);

    const replay = await handleSponsorFinanceRoutes(path, 'PUT', event as any, client);
    assert.equal(replay?.statusCode, 200, replay?.body);
    assert.equal(JSON.parse(replay!.body).updatedAt, updated.updatedAt);
    assert.equal(JSON.parse(replay!.body).audit.length, updated.audit.length);
    await assert.rejects(() => updateBookkeepingTransaction(client, sourceId, String(updated.updatedAt), { description: 'Generic write is locked' }));

    const stale = await handleSponsorFinanceRoutes(path, 'PUT', { ...event,
      body: JSON.stringify({ ...body, idempotencyKey: idem('stale-receipt-metadata'),
        expectedUpdatedAt: String(before.updatedAt), description: 'Stale write' }),
    } as any, client);
    assert.equal(stale?.statusCode, 409);
    const headerOnly = await handleSponsorFinanceRoutes(path, 'PUT', { headers: {
      'x-user-id': adminId, 'idempotency-key': idem('header-only-receipt-metadata'),
    }, body: JSON.stringify({ expectedUpdatedAt: String(updated.updatedAt),
      counterparty: body.counterparty, description: body.description }) } as any, client);
    assert.equal(headerOnly?.statusCode, 400);
    const forbidden = await handleSponsorFinanceRoutes(path, 'PUT', { ...event,
      headers: { 'x-user-id': 'finance-operator-1' },
      body: JSON.stringify({ ...body, idempotencyKey: idem('non-admin-receipt-metadata') }),
    } as any, client);
    assert.equal(forbidden?.statusCode, 403);
    const finalSource = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: sourceKey }))).Item!;
    assert.equal(finalSource.counterparty, body.counterparty);
    assert.equal(finalSource.description, body.description);
  });

  it('applies a foreign-currency receipt to a stable EUR invoice using the reviewed EUR credit', async () => {
    const seeded = await bootstrapPayable('cli-foreign-receipt');
    const { handleSponsorFinanceRoutes } = await import('../src/routes/sponsorFinance');
    const { handleSponsorCrmRoutes } = await import('../src/routes/sponsorCrm');
    const cli = await import(String('../../cli/src/commands/sponsors.mjs'));
    const originalFetch = globalThis.fetch, originalToken = process.env.DATAOPS_TOKEN;
    process.env.DATAOPS_TOKEN = 'synthetic-local-test';
    const dealPath = `/api/sponsor-crm/deals/${seeded.dealId}`;
    const financePath = `${dealPath}/finance`;
    const request = async (path: string, method = 'GET', incomingHeaders?: HeadersInit, body = '') => {
      const headers = { ...Object.fromEntries(new Headers(incomingHeaders)), 'x-user-id': adminId };
      const event = { headers, body };
      const response = path === dealPath
        ? await handleSponsorCrmRoutes(path, method, event, client)
        : await handleSponsorFinanceRoutes(path, method, event, client);
      return new Response(response!.body, { status: response!.statusCode });
    };
    globalThis.fetch = (url, options) => request(new URL(String(url)).pathname.replace(/^\/work/, ''),
      options?.method, options?.headers, String(options?.body || ''));
    const get = async (path: string) => {
      const response = await request(path);
      assert.equal(response.status, 200);
      return response.json();
    };
    const receipt = { receivedOn: '2026-10-01', amount: '110', currency: 'USD', invoiceAmountEur: '100',
      reference: 'synthetic-bank:cli-foreign-receipt', counterparty: 'Synthetic Sponsor' };
    const args = { _: [seeded.dealId], url: 'https://portal.example.test', data: JSON.stringify(receipt),
      json: true, idempotencyKey: idem('cli-foreign-receipt') };
    try {
      const before = await get(financePath);
      const history = await get(`${financePath}/history`);
      assert.equal(before.finance.version, seeded.version);
      assert.equal(before.paymentState, 'unpaid');
      assert.equal(before.reconciliationStatus, 'coherent');
      const preview = await cli.receivePayment(args, {});
      assert.equal(preview.mode, 'dry-run');
      assert.equal(preview.receipt.dealVersion, 1);
      assert.equal(preview.receipt.expectedVersion, seeded.version);
      assert.deepEqual(await get(financePath), before);
      assert.deepEqual(await get(`${financePath}/history`), history);

      const applied = await cli.receivePayment({ ...args, apply: true }, {});
      assert.equal(applied.result.financeVersion, seeded.version + 1);
      assert.equal(applied.paymentState, 'paid');
      const after = await get(financePath);
      assert.equal(after.reconciliationStatus, 'coherent');
      assert.equal(after.paid, '100');
      assert.equal(after.outstanding, '0');
      assert.equal(after.payments.length, 1);
      assert.equal(after.payments[0].amount, '110');
      assert.equal(after.payments[0].currency, 'USD');
      assert.equal(after.payments[0].invoiceAmountEur, '100');
      const dealAfter = await get(dealPath);
      assert.equal(dealAfter.finance.paymentState, 'paid');
      assert.ok(dealAfter.openTasks.some((task: { dependsOn?: string[] }) => task.dependsOn?.includes(after.payments[0].id)));
      assert.equal((await get(`${financePath}/history`)).items.filter((item: { eventCode: string }) => item.eventCode === 'payment-linked').length, 1);
      assert.equal(applied.thankYou.status, 'required');

      const { invoiceAmountEur: _credit, ...cashOnly } = receipt;
      await assert.rejects(() => cli.receivePayment({ ...args, apply: true, data: JSON.stringify({ ...cashOnly, reference: 'synthetic-bank:cli-no-credit' }),
        idempotencyKey: idem('cli-no-credit') }, {}),
        { status: 422, message: /invoiceAmountEur/ });
      assert.deepEqual(await get(financePath), after);

      const sourceId = after.payments[0].id;
      const conversion = await request(`/api/sponsor-crm/finance/receipts/${sourceId}/conversion`, 'PUT', {},
        JSON.stringify({ amountEur: '98', rateSource: 'Synthetic bookkeeping rate' }));
      assert.equal(conversion.status, 200);
      const valued = await get(financePath);
      assert.equal(valued.payments[0].amountEur, '98');
      assert.equal(valued.paid, '100');
      assert.equal(valued.finance.version, seeded.version + 1);

      const corrected = await cli.correctPayment({ ...args, _: [seeded.dealId, sourceId], apply: true,
        idempotencyKey: idem('cli-foreign-receipt-correct'), data: JSON.stringify({ ...receipt, invoiceAmountEur: '95' }) }, {});
      assert.equal(corrected.projection.paymentState, 'partially-paid');
      assert.equal(corrected.projection.outstanding, '5');
      assert.equal(corrected.projection.payments[0].amount, '110');
      assert.equal(corrected.projection.payments[0].amountEur, '98');
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.DATAOPS_TOKEN; else process.env.DATAOPS_TOKEN = originalToken;
    }
  });

  it('CLI recovers lost receipt and correction responses after rereading versions without double booking', async () => {
    const seeded = await bootstrapPayable('cli-receipt-retry', '100');
    const { handleSponsorFinanceRoutes } = await import('../src/routes/sponsorFinance');
    const cli = await import(String('../../cli/src/commands/sponsors.mjs'));
    const originalFetch = globalThis.fetch, originalToken = process.env.DATAOPS_TOKEN;
    process.env.DATAOPS_TOKEN = 'synthetic-local-test';
    let loseResponse = true;
    globalThis.fetch = async (url, options) => {
      const path = new URL(String(url)).pathname.replace(/^\/work/, '');
      if (path === `/api/sponsor-crm/deals/${seeded.dealId}`) return new Response(JSON.stringify({ version: 1 }));
      const response = await handleSponsorFinanceRoutes(path, String(options?.method || 'GET'), {
        headers: { ...options?.headers as Record<string, string>, 'x-user-id': adminId }, body: String(options?.body || ''),
      }, client);
      if (loseResponse && options?.method !== 'GET' && response?.statusCode === 200) {
        loseResponse = false;
        throw new Error('Synthetic committed response lost');
      }
      return new Response(response!.body, { status: response!.statusCode });
    };
    const data = { receivedOn: '2026-10-01', amount: '40', currency: 'EUR',
      reference: 'synthetic-bank:account-one:cli-retry', counterparty: 'Synthetic Sponsor' };
    const args = { _: [seeded.dealId], url: 'https://portal.example.test', data: JSON.stringify(data),
      apply: true, json: true, idempotencyKey: idem('cli-receipt-retry') };
    try {
      await assert.rejects(() => cli.receivePayment(args, {}), /Could not reach/);
      await cli.receivePayment(args, {});
      const projection = await projectFinance(client, seeded.dealId, 'admin');
      assert.equal(projection.paid, '40'); assert.equal(projection.payments.length, 1);
      loseResponse = true;
      const correction = { ...args, _: [seeded.dealId, projection.payments[0].id], data: JSON.stringify({ ...data, amount: '35' }),
        idempotencyKey: idem('cli-correction-retry') };
      await assert.rejects(() => cli.correctPayment(correction, {}), /Could not reach/);
      await cli.correctPayment(correction, {});
      assert.equal((await projectFinance(client, seeded.dealId, 'admin')).paid, '35');
      await assert.rejects(() => cli.correctPayment({ ...correction, data: JSON.stringify({ ...data, amount: '34' }) }, {}));
      assert.equal((await projectFinance(client, seeded.dealId, 'admin')).paid, '35');
    } finally {
      globalThis.fetch = originalFetch;
      if (originalToken === undefined) delete process.env.DATAOPS_TOKEN; else process.env.DATAOPS_TOKEN = originalToken;
    }
  });

  it('repairs explicitly reviewed late invoice evidence atomically and includes the claimed PDF in report archives', async () => {
    const seeded = await bootstrapPayable('late-evidence', '100');
    // Simulate an already recorded receipt whose invoice was recovered later:
    // the finance allocation remains intact while standard evidence is absent.
    const invoiceId = `invoice-late-evidence`;
    const versionWithoutInvoice = (await unlinkFinanceSource(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: seeded.version, kind: 'document', sourceId: invoiceId, idempotencyKey: idem('late-evidence-unlink-original') })).financeVersion;
    const receipt = await receivePayment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: versionWithoutInvoice, receivedOn: '2099-12-03', amount: '40', currency: 'EUR',
      reference: 'synthetic-account:late-evidence', counterparty: 'Synthetic Sponsor', idempotencyKey: idem('late-evidence-receipt') });
    const cash = (await projectFinance(client, seeded.dealId, 'admin')).payments[0];
    const tuple = documentLinkItem({ documentId: invoiceId, transactionId: cash.id, coverageType: 'evidence' });
    assert.equal((await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: { PK: tuple.PK, SK: tuple.SK } }))).Item, undefined,
      'a receipt with no reviewed original honestly needs a document');
    const original = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('DOCUMENT', invoiceId) }))).Item!;
    const linked = await linkInvoice(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: receipt.financeVersion, sourceId: invoiceId, identityToken: invoiceIdentity(original), idempotencyKey: idem('late-evidence-attach-original') });
    const input = { actorId: adminId, dealId: seeded.dealId, dealVersion: 1, expectedVersion: linked.financeVersion,
      documentId: invoiceId, transactionIds: [cash.id], idempotencyKey: idem('late-evidence-repair') };
    await assert.rejects(() => attachPaymentEvidence(client, { ...input, dealVersion: 999, idempotencyKey: idem('late-evidence-repair-cancel') }));
    assert.equal((await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: { PK: tuple.PK, SK: tuple.SK } }))).Item, undefined);
    assert.equal((await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('DOCUMENT', invoiceId) }))).Item!.linkRefCount || 0, 0,
      'a failed finance condition leaves both the evidence tuple and counter unchanged');
    const repaired = await attachPaymentEvidence(client, input);
    await attachPaymentEvidence(client, { ...input, expectedVersion: repaired.financeVersion });
    const relinked = await attachPaymentEvidence(client, { ...input, expectedVersion: repaired.financeVersion, idempotencyKey: idem('late-evidence-already-linked') });
    const doc = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('DOCUMENT', invoiceId) }))).Item!;
    assert.equal(doc.linkRefCount, 1, 'existing tuple is reused without incrementing the reference counter');
    assert.equal(invoiceIdentity(doc), invoiceIdentity(original));
    assert.equal((await projectFinance(client, seeded.dealId, 'admin')).paid, '40');
    await assert.rejects(() => attachPaymentEvidence(client, { ...input, expectedVersion: relinked.financeVersion,
      transactionIds: ['not-allocated-to-this-deal'], idempotencyKey: idem('late-evidence-wrong-receipt') }));
    const { handleBookkeepingReportRoutes } = await import('../src/routes/bookkeepingReports');
    // Isolate this archive consumer's cash month from other transaction fixtures.
    const paymentProof = (await putBookkeepingItem(client, 'document', { id: 'synthetic-late-evidence-payment-proof', documentType: 'other-evidence', status: 'active', originalFilename: 'synthetic-payment-confirmation.pdf', s3Key: 'documents/synthetic-late-evidence-payment-proof', byteSize: 30 })).item;
    const { attachProof } = await import('../src/reconcile/monthService');
    await attachProof(client, '2099-12', adminId, cash.id, paymentProof.id);
    for (const accountId of ['statement-account-one', 'statement-account-two']) {
      await put(client, TABLE_BOOKKEEPING, { ...key('ACCOUNT', accountId), id: accountId, kind: 'business', active: true });
      const id = `statement-${accountId}`;
      await put(client, TABLE_BOOKKEEPING, { ...key('DOCUMENT', id), id, documentType: 'bank-statement', status: 'active',
        accountId, statementMonth: '2099-12', s3Key: `documents/${id}`, byteSize: 30, linkRefCount: 0, reportRefCount: 0 });
    }
    // The receipt is a payment the deal holds: marking it reviewed must not disturb the deal's claim on it.
    const { reviewMonth } = await import('./helpers/review');
    const { getBookkeepingItem } = await import('../src/db/bookkeeping');
    const beforeReview = await getBookkeepingItem(client, 'bookkeeping', cash.id);
    assert.equal((await reviewMonth(client, '2099-12')).ready, true);
    const afterReview = await getBookkeepingItem(client, 'bookkeeping', cash.id);
    assert.equal(afterReview?.reviewedBy, 'synthetic-reviewer');
    assert.equal(afterReview?.updatedAt, beforeReview?.updatedAt);
    const snapshot = await handleBookkeepingReportRoutes('/api/bookkeeping/reports/snapshot', 'POST', { body: JSON.stringify({ month: '2099-12', privateDocumentIds: [paymentProof.id] }) }, client);
    assert.equal(snapshot!.statusCode, 201, snapshot!.body);
    const report = JSON.parse(snapshot!.body).report;
    assert.ok(report.documentIds.includes(invoiceId)); assert.ok(report.transactionIds.includes(cash.id));
    const storage = await import('../src/routes/bookkeepingShared');
    const { Readable } = await import('stream');
    const oldS3 = storage.s3, oldSigner = storage.signUrl, oldUploader = storage.uploadStream;
    const oldBucket = process.env.BOOKKEEPING_DOCUMENTS_BUCKET, oldKms = process.env.BOOKKEEPING_DOCUMENTS_KMS_KEY;
    let archiveBytes = Buffer.alloc(0);
    process.env.BOOKKEEPING_DOCUMENTS_BUCKET = 'synthetic-private-bucket'; process.env.BOOKKEEPING_DOCUMENTS_KMS_KEY = 'synthetic-kms';
    storage.setBookkeepingStorageForTests({ send: async () => ({ Body: Readable.from(Buffer.from('%PDF-synthetic-evidence')) }) } as never,
      async () => 'https://private.example.test/signed-download');
    storage.setBookkeepingArchiveUploaderForTests(async (params) => {
      const chunks: Buffer[] = []; for await (const chunk of params!.Body as unknown as AsyncIterable<Buffer>) chunks.push(Buffer.from(chunk));
      archiveBytes = Buffer.concat(chunks); return { VersionId: 'synthetic-archive-version' };
    });
    try {
      const archive = await handleBookkeepingReportRoutes(`/api/bookkeeping/reports/${report.id}/archive`, 'POST', { body: '{}' }, client);
      assert.equal(archive!.statusCode, 201, archive!.body);
      assert.ok(archiveBytes.includes(Buffer.from(`documents/${invoiceId}.pdf`)), 'normal ZIP export includes the claimed original');
      const after = (await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('DOCUMENT', invoiceId) }))).Item!;
      assert.equal(after.reportRefCount, 1); assert.equal(invoiceIdentity(after), invoiceIdentity(original));
      await assert.rejects(() => deleteBookkeepingItem(client, 'document', invoiceId), 'export counters do not unlock original content');
    } finally {
      storage.setBookkeepingStorageForTests(oldS3, oldSigner); storage.setBookkeepingArchiveUploaderForTests(oldUploader);
      if (oldBucket === undefined) delete process.env.BOOKKEEPING_DOCUMENTS_BUCKET; else process.env.BOOKKEEPING_DOCUMENTS_BUCKET = oldBucket;
      if (oldKms === undefined) delete process.env.BOOKKEEPING_DOCUMENTS_KMS_KEY; else process.env.BOOKKEEPING_DOCUMENTS_KMS_KEY = oldKms;
    }
  });

  it('requires a cancellation reason and keeps the original invoice when closing unpaid follow-through', async () => {
    const seeded = await bootstrapPayable('cancel-invoice');
    await assert.rejects(() => voidFinance(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: seeded.version, idempotencyKey: idem('cancel-empty-reason'), reason: '' }));
    await voidFinance(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: seeded.version, idempotencyKey: idem('cancel-with-reason'), reason: 'Synthetic cancelled contract; no amount owed' });
    const projection = await projectFinance(client, seeded.dealId, 'admin');
    assert.equal(projection.invoiceState, 'voided');
    assert.ok(projection.invoice);
    assert.equal(projection.finance!.voidReason, 'Synthetic cancelled contract; no amount owed');
    assert.equal(projection.followUp.code, 'none');
  });

  it('receipt concurrency and failed conditions never leave a ledger row without its finance claim', async () => {
    const a = await bootstrapPayable('concurrent-receipt-a');
    const b = await bootstrapPayable('concurrent-receipt-b');
    const receipt = { actorId: adminId, dealVersion: 1, receivedOn: '2026-10-02', amount: '10', currency: 'EUR',
      reference: 'synthetic-bank:account-one:txn-concurrent', counterparty: 'Synthetic Sponsor' };
    const results = await Promise.allSettled([a, b].map((deal, index) => receivePayment(client, { ...receipt,
      dealId: deal.dealId, expectedVersion: deal.version, idempotencyKey: idem(`concurrent-receipt-${index}`) })));
    assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
    const projections = await Promise.all([a, b].map((deal) => projectFinance(client, deal.dealId, 'admin')));
    assert.equal(projections.reduce((sum, projection) => sum + projection.payments.length, 0), 1);
    assert.ok(projections.every((projection) => projection.reconciliationStatus === 'coherent'));
    await assert.rejects(() => receivePayment(client, { ...receipt, dealId: a.dealId, expectedVersion: a.version,
      dealVersion: 999, reference: 'synthetic-bank:failed-condition', idempotencyKey: idem('failed-receipt') }));
    const rows = await client.send(new ScanCommand({ TableName: TABLE_BOOKKEEPING,
      FilterExpression: 'statementRef = :ref', ExpressionAttributeValues: { ':ref': 'synthetic-bank:failed-condition' } }));
    assert.equal(rows.Items?.length, 0);
    await assert.rejects(() => receivePayment(client, { ...receipt, dealId: b.dealId, expectedVersion: b.version,
      reference: '', idempotencyKey: idem('missing-receipt-evidence') }), (error: Error & { statusCode?: number }) => error.statusCode === 400);
  });

  it('settles approved shortfalls without inventing cash, replaces only explicit reports, and reverses audibly', async () => {
    const seeded = await bootstrapPayable('approved-shortfall', '2700');
    const cash = await receivePayment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: seeded.version, idempotencyKey: idem('shortfall-cash'), receivedOn: '2026-10-02',
      amount: '2690', currency: 'EUR', reference: 'synthetic-bank:shortfall:receipt', counterparty: 'Synthetic Sponsor' });
    const reported = await recordPayment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: cash.financeVersion, idempotencyKey: idem('shortfall-report'), receivedOn: '2026-10-02',
      amount: '10', currency: 'EUR', method: 'other', reference: 'Synthetic reviewed owner approval' });
    const before = await projectFinance(client, seeded.dealId, 'admin');
    const reportId = before.payments.find((item) => item.source === 'recorded')!.id;
    const approval = { amount: '10', currency: 'EUR', reason: 'Owner accepted documented conversion shortfall',
      approvedBy: 'Synthetic owner', approvedOn: '2026-10-02', evidence: [{ kind: 'document', ref: 'synthetic-owner-approval' }], replacesPaymentId: reportId };
    const input = { actorId: adminId, dealId: seeded.dealId, dealVersion: 1, expectedVersion: reported.financeVersion,
      idempotencyKey: idem('shortfall-approve'), body: approval };
    await assert.rejects(() => recordSettlementAdjustment(client, { ...input, body: { ...approval, evidence: [] } }));
    await assert.rejects(() => recordSettlementAdjustment(client, { ...input, body: { ...approval, replacesPaymentId: 'wrong-report' } }));
    const cashTotalsBefore = (await financeLedger(client, '2026-10-16')).totals.map(({ currency, paidThisYear }) => ({ currency, paidThisYear }));
    const accepted = await recordSettlementAdjustment(client, input);
    const replay = await recordSettlementAdjustment(client, { ...input, dealVersion: 999, expectedVersion: accepted.financeVersion });
    assert.equal(replay.financeVersion, accepted.financeVersion); assert.equal(replay.recordId, accepted.recordId); assert.equal(replay.outcome, 'replayed');
    await assert.rejects(() => recordSettlementAdjustment(client, { ...input, body: { ...approval, reason: 'Different payload' } }),
      (error: Error & { statusCode?: number }) => error.statusCode === 409);
    const after = await projectFinance(client, seeded.dealId, 'admin');
    assert.equal(after.finance!.amountDue, '2700'); assert.equal(after.paid, '2690'); assert.equal(after.adjusted, '10');
    assert.equal(after.outstanding, '0'); assert.equal(after.paymentState, 'paid');
    assert.equal(after.payments.length, 1); assert.equal(after.payments[0].source, 'ledger');
    const ledger = await financeLedger(client, '2026-10-16');
    assert.deepEqual(ledger.totals.map(({ currency, paidThisYear }) => ({ currency, paidThisYear })), cashTotalsBefore);
    const row = ledger.rows.find((item) => item.dealId === seeded.dealId)!;
    assert.equal(row.paid, '2690'); assert.equal(row.adjusted, '10');
    await assert.rejects(() => receivePayment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: accepted.financeVersion, idempotencyKey: idem('shortfall-extra-cash'), receivedOn: '2026-10-02',
      amount: '10', currency: 'EUR', reference: 'synthetic-bank:shortfall:extra', counterparty: 'Synthetic Sponsor' }));
    await removeSettlementAdjustment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: accepted.financeVersion, idempotencyKey: idem('shortfall-reverse'), reason: 'Owner revoked settlement; collection reopened' });
    const reopened = await projectFinance(client, seeded.dealId, 'admin');
    assert.equal(reopened.paid, '2690'); assert.equal(reopened.outstanding, '10'); assert.equal(reopened.payments.length, 1);
    const history = await listFinanceHistory(client, seeded.dealId);
    assert.ok(history.some((event) => event.eventCode === 'noncash-settlement-approved'));
    assert.ok(history.some((event) => event.eventCode === 'noncash-settlement-reversed'));
  });

  it('restores an imported nominal from the exact pinned original atomically with a noncash adjustment', async () => {
    const seeded = await bootstrapPayable('restore-original-total', '1190');
    const cash = await receivePayment(client, { actorId: adminId, dealId: seeded.dealId, dealVersion: 1,
      expectedVersion: seeded.version, idempotencyKey: idem('restore-total-cash'), receivedOn: '2026-06-29',
      amount: '1190', currency: 'EUR', reference: 'synthetic-bank:restore-total:receipt', counterparty: 'Synthetic Sponsor' });
    const body = { amount: '10', currency: 'EUR', reason: 'Original invoice total restored; owner accepted conversion fee',
      approvedBy: 'Synthetic owner', approvedOn: '2026-10-02', evidence: [{ kind: 'document', ref: 'synthetic-owner-approval' }] };
    const input = { actorId: adminId, dealId: seeded.dealId, dealVersion: 1, expectedVersion: cash.financeVersion,
      idempotencyKey: idem('restore-original-total-approval'), body };
    await assert.rejects(() => recordSettlementAdjustment(client, input));
    await assert.rejects(() => recordSettlementAdjustment(client, { ...input, body: { ...body, restoredInvoiceAmountDue: '1200', originalInvoiceDocumentId: 'wrong-original' } }));
    const restoration = { ...body, restoredInvoiceAmountDue: '1200', originalInvoiceDocumentId: 'invoice-restore-original-total' };
    await assert.rejects(() => recordSettlementAdjustment(client, { ...input, dealVersion: 999, body: restoration }));
    assert.equal((await projectFinance(client, seeded.dealId, 'admin')).finance!.amountDue, '1190');
    await recordSettlementAdjustment(client, { ...input, body: restoration });
    const after = await projectFinance(client, seeded.dealId, 'admin');
    assert.equal(after.finance!.amountDue, '1200'); assert.equal(after.finance!.taxMode, 'included');
    assert.equal(after.paid, '1190'); assert.equal(after.adjusted, '10'); assert.equal(after.outstanding, '0');
    assert.equal(after.payments.length, 1); assert.equal(after.reconciliationStatus, 'coherent');
  });

  it('corrects an issued invoice with a reason, supersedes the linked PDF in one transaction, and refuses invalid corrections', async () => {
    const dealId = 'booking-invoice-correction';
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', dealId), id: dealId, version: 1, status: 'agreed', active: true,
      organizationId: 'organization-invoice-correction',
    });
    const base = { actorId: adminId, dealId, dealVersion: 1 };
    let version = (await classifyFinance(client, {
      ...base, idempotencyKey: idem('correction-classify'),
      body: { invoiceRequirement: 'required', amountDue: '500', currency: 'EUR', taxMode: 'unknown' },
    })).financeVersion;

    // Nothing issued yet: the correction is refused before any state changes.
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-unissued'), reason: 'Too early',
      issuedOn: '2026-09-01', dueOn: '2026-10-01',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);

    version = (await issueInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-issue'),
      invoiceNumber: 'SYN/2026/9', issuedOn: '2026-09-01', dueOn: '2026-10-01',
    })).financeVersion;
    const original = {
      ...key('DOCUMENT', 'invoice-correction-original'), id: 'invoice-correction-original',
      documentType: 'invoice', status: 'active', sha256: 'c'.repeat(64),
      objectVersionId: 'version-correction-original', verifiedByteSize: 800, byteSize: 800,
      s3Key: 'documents/invoice-correction-original',
      createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, original);
    version = (await linkInvoice(client, {
      ...base, expectedVersion: version, sourceId: original.id, identityToken: invoiceIdentity(original),
      idempotencyKey: idem('correction-link-original'),
    })).financeVersion;

    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-no-reason'), reason: '   ',
      issuedOn: '2026-09-01', dueOn: '2026-10-01',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 400);
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-unchanged'), reason: 'No change here',
      invoiceNumber: 'SYN/2026/9', issuedOn: '2026-09-01', dueOn: '2026-10-01',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version - 1, idempotencyKey: idem('correction-stale'), reason: 'Stale version',
      issuedOn: '2026-09-01', dueOn: '2026-10-01',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);

    const metadataOnly = {
      ...base, reason: 'Issued with the wrong due date',
      invoiceNumber: 'SYN/2026/9', issuedOn: '2026-09-05', dueOn: '2026-10-05',
    };
    const datesInput = { ...metadataOnly, expectedVersion: version, idempotencyKey: idem('correction-dates') };
    version = (await correctInvoice(client, datesInput)).financeVersion;
    assert.equal((await correctInvoice(client, datesInput)).outcome, 'replayed');
    const afterDates = await getFinanceState(client, dealId);
    assert.equal(afterDates!.issuedOn, '2026-09-05');
    assert.equal(afterDates!.dueOn, '2026-10-05');
    assert.equal(afterDates!.invoiceCorrection!.reason, 'Issued with the wrong due date');
    assert.equal(afterDates!.invoiceLinkId, linkKey(dealId, 'document', original.id));
    const datesEvent = (await listFinanceHistory(client, dealId))
      .find((item) => item.eventCode === 'invoice-corrected' && item.details.reason === 'Issued with the wrong due date')!;
    assert.equal(datesEvent.details.reason, 'Issued with the wrong due date');
    assert.deepEqual(datesEvent.details.changed, {
      issuedOn: { before: '2026-09-01', after: '2026-09-05' },
      dueOn: { before: '2026-10-01', after: '2026-10-05' },
    });
    assert.equal(datesEvent.details.replacedDocument, undefined);

    const corrected = {
      ...key('DOCUMENT', 'invoice-correction-corrected'), id: 'invoice-correction-corrected',
      documentType: 'invoice', status: 'active', sha256: 'd'.repeat(64),
      objectVersionId: 'version-correction-corrected', verifiedByteSize: 900, byteSize: 900,
      s3Key: 'documents/invoice-correction-corrected',
      createdAt: '2026-09-06T00:00:00.000Z', updatedAt: '2026-09-06T00:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, corrected);

    // The corrected document must differ from the linked original.
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-same-doc'), reason: 'Same document again',
      issuedOn: '2026-09-05', dueOn: '2026-10-05', sourceId: original.id, identityToken: invoiceIdentity(original),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);

    // A document another deal already claims cannot become this deal's corrected invoice.
    await put(client, TABLE_BOOKKEEPING, {
      PK: claimKey('document', corrected.id), SK: claimKey('document', corrected.id), recordType: 'sponsor-finance-claim',
      kind: 'document', sourceId: corrected.id, dealId: 'booking-another-deal', linkId: 'SPONSOR_FINANCE_LINK#booking-another-deal#document#invoice-correction-corrected',
      identityToken: invoiceIdentity(corrected), actorId: adminId, createdAt: '2026-09-06T00:00:00.000Z',
    });
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-claimed'), reason: 'Claimed elsewhere',
      issuedOn: '2026-09-05', dueOn: '2026-10-05', sourceId: corrected.id, identityToken: invoiceIdentity(corrected),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    await client.send(new DeleteCommand({
      TableName: TABLE_BOOKKEEPING, Key: { PK: claimKey('document', corrected.id), SK: claimKey('document', corrected.id) },
    }));

    version = (await correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-supersede'), reason: 'Corrected totals issued in Finom',
      invoiceNumber: 'SYN/2026/9-R', issuedOn: '2026-09-06', dueOn: '2026-10-06', sentOn: '2026-09-06',
      sourceId: corrected.id, identityToken: invoiceIdentity(corrected),
    })).financeVersion;
    const swapped = await getFinanceState(client, dealId);
    assert.equal(swapped!.invoiceLinkId, linkKey(dealId, 'document', corrected.id));
    assert.equal(swapped!.invoiceNumber, 'SYN/2026/9-R');
    assert.equal(swapped!.invoiceCorrection!.reason, 'Corrected totals issued in Finom');
    const originalClaim = await client.send(new GetCommand({
      TableName: TABLE_BOOKKEEPING, Key: { PK: claimKey('document', original.id), SK: claimKey('document', original.id) },
    }));
    assert.equal(originalClaim.Item, undefined, 'the superseded original no longer holds the deal claim');
    const correctedClaim = await client.send(new GetCommand({
      TableName: TABLE_BOOKKEEPING, Key: { PK: claimKey('document', corrected.id), SK: claimKey('document', corrected.id) },
    }));
    assert.equal(correctedClaim.Item!.dealId, dealId);
    const originalLink = await client.send(new GetCommand({
      TableName: TABLE_SPONSOR_CRM, Key: { PK: linkKey(dealId, 'document', original.id), SK: linkKey(dealId, 'document', original.id) },
    }));
    assert.equal(originalLink.Item, undefined, 'the superseded link row is gone');
    const projection = await projectFinance(client, dealId, 'admin');
    assert.equal(projection.invoiceState, 'issued');
    assert.equal(projection.reconciliationStatus, 'coherent');
    assert.equal(projection.invoice!.id, corrected.id);
    assert.equal(projection.finance!.invoiceNumber, 'SYN/2026/9-R');
    assert.equal(projection.finance!.invoiceCorrection!.reason, 'Corrected totals issued in Finom');
    const supersedeEvent = (await listFinanceHistory(client, dealId))
      .find((item) => item.eventCode === 'invoice-corrected' && item.details.replacedDocument !== undefined)!;
    assert.deepEqual(supersedeEvent.details.replacedDocument, { previousSourceId: original.id, sourceId: corrected.id });
    assert.ok(supersedeEvent.details.changed.invoiceNumber);

    // A voided finance can never be corrected.
    version = (await voidFinance(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-void'), reason: 'Deal cancelled before payment',
    })).financeVersion;
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('correction-after-void'), reason: 'Too late',
      issuedOn: '2026-09-06', dueOn: '2026-10-06',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
  });

  it('corrects nominal amountDue on an already-linked verified replacement invoice without duplicate upload, preserves state, and rejects unsafe states', async () => {
    const dealId = 'booking-invoice-amount-correction';
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', dealId), id: dealId, version: 1, status: 'agreed', active: true,
      organizationId: 'organization-invoice-amount-correction',
    });
    const base = { actorId: adminId, dealId, dealVersion: 1 };
    let version = (await classifyFinance(client, {
      ...base, idempotencyKey: idem('amt-corr-classify'),
      body: { invoiceRequirement: 'required', amountDue: '500', currency: 'EUR', taxMode: 'added', taxAmount: '50' },
    })).financeVersion;
    version = (await updateFollowThrough(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-evidence'),
      body: { evidence: [{ kind: 'email', ref: 'synthetic-thread-1', label: 'Synthetic invoice thread' }] },
    })).financeVersion;
    version = (await issueInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-issue'),
      invoiceNumber: 'SYN/2026/42', issuedOn: '2026-09-01', dueOn: '2026-10-01', sentOn: '2026-09-02',
    })).financeVersion;

    const original = {
      ...key('DOCUMENT', 'amt-corr-original'), id: 'amt-corr-original',
      documentType: 'invoice', status: 'active', sha256: '1'.repeat(64),
      objectVersionId: 'ver-amt-original', verifiedByteSize: 800, byteSize: 800,
      s3Key: 'documents/amt-corr-original',
      createdAt: '2026-09-01T00:00:00.000Z', updatedAt: '2026-09-01T00:00:00.000Z',
    };
    const replacement = {
      ...key('DOCUMENT', 'amt-corr-replacement'), id: 'amt-corr-replacement',
      documentType: 'invoice', status: 'active', sha256: '2'.repeat(64),
      objectVersionId: 'ver-amt-replacement', verifiedByteSize: 900, byteSize: 900,
      s3Key: 'documents/amt-corr-replacement',
      createdAt: '2026-09-03T00:00:00.000Z', updatedAt: '2026-09-03T00:00:00.000Z',
    };
    const replacementTwo = {
      ...key('DOCUMENT', 'amt-corr-replacement-2'), id: 'amt-corr-replacement-2',
      documentType: 'invoice', status: 'active', sha256: '3'.repeat(64),
      objectVersionId: 'ver-amt-replacement-2', verifiedByteSize: 950, byteSize: 950,
      s3Key: 'documents/amt-corr-replacement-2',
      createdAt: '2026-09-05T00:00:00.000Z', updatedAt: '2026-09-05T00:00:00.000Z',
    };
    await Promise.all([
      put(client, TABLE_BOOKKEEPING, original),
      put(client, TABLE_BOOKKEEPING, replacement),
      put(client, TABLE_BOOKKEEPING, replacementTwo),
    ]);

    version = (await linkInvoice(client, {
      ...base, expectedVersion: version, sourceId: original.id, identityToken: invoiceIdentity(original),
      idempotencyKey: idem('amt-corr-link-orig'),
    })).financeVersion;

    // Supersede with replacement PDF first (simulating replacement PDF already linked before amount update).
    version = (await correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-link-repl'),
      reason: 'Replacement PDF linked first',
      invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      sourceId: replacement.id, identityToken: invoiceIdentity(replacement),
    })).financeVersion;

    // Guard retained: classifyFinance must still reject nominal amount changes once an invoice is linked.
    await assert.rejects(() => classifyFinance(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-classify-blocked'),
      body: { invoiceRequirement: 'required', amountDue: '450', currency: 'EUR', taxMode: 'added', taxAmount: '50' },
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);

    const beforeProj = await projectFinance(client, dealId, 'admin');
    assert.equal(beforeProj.invoice!.id, replacement.id);
    assert.equal(beforeProj.invoice!.identityToken, invoiceIdentity(replacement));

    // Reject malformed/nonpositive amounts.
    for (const badAmount of ['0', '0.00', '-10', '+10', '010', '10.12345', '', null, 450]) {
      await assert.rejects(() => correctInvoice(client, {
        ...base, expectedVersion: version, idempotencyKey: idem(`amt-corr-bad-${String(badAmount)}`),
        reason: 'Bad amount', invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
        amountDue: badAmount, expectedDocumentId: replacement.id, expectedDocumentIdentityToken: invoiceIdentity(replacement),
      }), (error: Error & { statusCode?: number }) => error.statusCode === 400);
    }

    // Reject amount change without either replacement doc or existing linked document identity.
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-no-doc-id'),
      reason: 'Missing document identity', invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      amountDue: '450',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);

    // Reject supplying both replacement document and existing document identity.
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-both-docs'),
      reason: 'Ambiguous doc identity', invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      amountDue: '450', sourceId: replacementTwo.id, identityToken: invoiceIdentity(replacementTwo),
      expectedDocumentId: replacement.id, expectedDocumentIdentityToken: invoiceIdentity(replacement),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 400);

    // Reject stale/conflicting existing document ID or identity token.
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-wrong-doc'),
      reason: 'Wrong linked doc', invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      amountDue: '450', expectedDocumentId: original.id, expectedDocumentIdentityToken: invoiceIdentity(original),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-stale-token'),
      reason: 'Stale identity token', invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      amountDue: '450', expectedDocumentId: replacement.id, expectedDocumentIdentityToken: 'stale-token-digest',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);

    // Reject amount less than recorded taxAmount.
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-below-tax'),
      reason: 'Below tax', invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      amountDue: '40', expectedDocumentId: replacement.id, expectedDocumentIdentityToken: invoiceIdentity(replacement),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);

    // Reject numerically unchanged amount with no other change.
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-noop'),
      reason: 'Same numeric amount', invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      amountDue: '500.00', expectedDocumentId: replacement.id, expectedDocumentIdentityToken: invoiceIdentity(replacement),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);

    // Succeed: amount-only correction on the already-linked verified replacement invoice.
    const amountOnlyInput = {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-apply'),
      reason: 'Align nominal amount with linked replacement PDF',
      invoiceNumber: 'SYN/2026/42-R', issuedOn: '2026-09-03', dueOn: '2026-10-03', sentOn: '2026-09-03',
      amountDue: '450', expectedDocumentId: replacement.id, expectedDocumentIdentityToken: invoiceIdentity(replacement),
    };
    version = (await correctInvoice(client, amountOnlyInput)).financeVersion;
    assert.equal((await correctInvoice(client, amountOnlyInput)).outcome, 'replayed');
    await assert.rejects(() => correctInvoice(client, { ...amountOnlyInput, amountDue: '440' }),
      (error: Error & { statusCode?: number }) => error.statusCode === 409);

    const afterAmountOnly = await getFinanceState(client, dealId);
    assert.equal(afterAmountOnly!.amountDue, '450');
    assert.equal(afterAmountOnly!.currency, 'EUR');
    assert.equal(afterAmountOnly!.taxMode, 'added');
    assert.equal(afterAmountOnly!.taxAmount, '50');
    assert.equal(afterAmountOnly!.invoiceNumber, 'SYN/2026/42-R');
    assert.equal(afterAmountOnly!.issuedOn, '2026-09-03');
    assert.equal(afterAmountOnly!.dueOn, '2026-10-03');
    assert.equal(afterAmountOnly!.sentOn, '2026-09-03');
    assert.deepEqual(afterAmountOnly!.evidence, [{ kind: 'email', ref: 'synthetic-thread-1', label: 'Synthetic invoice thread' }]);
    assert.equal(afterAmountOnly!.invoiceLinkId, linkKey(dealId, 'document', replacement.id));

    // Original bookkeeping document and prior history are preserved.
    const origDoc = await client.send(new GetCommand({ TableName: TABLE_BOOKKEEPING, Key: key('DOCUMENT', original.id) }));
    assert.equal(origDoc.Item!.id, original.id);
    const historyAfterAmount = await listFinanceHistory(client, dealId);
    const amountEvent = historyAfterAmount.find((item) => item.eventCode === 'invoice-corrected'
      && item.details?.reason === 'Align nominal amount with linked replacement PDF')!;
    assert.deepEqual(amountEvent.details.changed, { amountDue: { before: '500', after: '450' } });
    assert.deepEqual(amountEvent.details.verifiedDocument, { sourceId: replacement.id, identityToken: invoiceIdentity(replacement) });
    assert.equal(amountEvent.details.replacedDocument, undefined);
    assert.equal(amountEvent.sourceId, replacement.id);
    assert.ok(historyAfterAmount.some((item) => item.details?.reason === 'Replacement PDF linked first'));

    const projAfterAmount = await projectFinance(client, dealId, 'admin');
    assert.equal(projAfterAmount.finance!.amountDue, '450');
    assert.equal(projAfterAmount.outstanding, '450');
    assert.equal(projAfterAmount.reconciliationStatus, 'coherent');

    // Succeed: amount correction together with a new validated replacement PDF in one transaction.
    version = (await correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-with-new-pdf'),
      reason: 'Second replacement PDF with revised total',
      invoiceNumber: 'SYN/2026/42-R2', issuedOn: '2026-09-05', dueOn: '2026-10-05', sentOn: '2026-09-05',
      amountDue: '425', sourceId: replacementTwo.id, identityToken: invoiceIdentity(replacementTwo),
    })).financeVersion;
    const projAfterSecond = await projectFinance(client, dealId, 'admin');
    assert.equal(projAfterSecond.finance!.amountDue, '425');
    assert.equal(projAfterSecond.invoice!.id, replacementTwo.id);
    assert.equal(projAfterSecond.reconciliationStatus, 'coherent');

    // Unsafe payment state: recorded payment blocks amount correction.
    const recorded = await recordPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-rec-pay'),
      receivedOn: '2026-09-06', amount: '100', currency: 'EUR', method: 'bank-report', reference: 'synthetic-ref-1',
    });
    version = recorded.financeVersion;
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-blocked-recorded'),
      reason: 'Should fail with recorded payment',
      invoiceNumber: 'SYN/2026/42-R2', issuedOn: '2026-09-05', dueOn: '2026-10-05', sentOn: '2026-09-05',
      amountDue: '400', expectedDocumentId: replacementTwo.id, expectedDocumentIdentityToken: invoiceIdentity(replacementTwo),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);

    // Unsafe payment state: linked ledger receipt blocks amount correction (after removing recorded payment).
    const recordedId = recorded.recordId.split('#').at(-1)!;
    version = (await deleteRecordedPayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-del-rec'), paymentId: recordedId,
    })).financeVersion;
    version = (await receivePayment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-ledger-pay'),
      receivedOn: '2026-09-06', amount: '100', currency: 'EUR', counterparty: 'Synthetic Sponsor', reference: 'synthetic-bank:acct:tx-amt-1',
    })).financeVersion;
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-blocked-ledger'),
      reason: 'Should fail with ledger receipt',
      invoiceNumber: 'SYN/2026/42-R2', issuedOn: '2026-09-05', dueOn: '2026-10-05', sentOn: '2026-09-05',
      amountDue: '400', expectedDocumentId: replacementTwo.id, expectedDocumentIdentityToken: invoiceIdentity(replacementTwo),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);

    // Unsafe payment state: settlement adjustment also blocks amount correction.
    version = (await recordSettlementAdjustment(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-settle'),
      body: {
        amount: '325', currency: 'EUR', reason: 'Synthetic approved settlement',
        approvedBy: 'Synthetic Owner', approvedOn: '2026-09-07',
        evidence: [{ kind: 'email', ref: 'synthetic-approval-1', label: 'Approval' }],
      },
    })).financeVersion;
    await assert.rejects(() => correctInvoice(client, {
      ...base, expectedVersion: version, idempotencyKey: idem('amt-corr-blocked-settlement'),
      reason: 'Should fail with settlement',
      invoiceNumber: 'SYN/2026/42-R2', issuedOn: '2026-09-05', dueOn: '2026-10-05', sentOn: '2026-09-05',
      amountDue: '400', expectedDocumentId: replacementTwo.id, expectedDocumentIdentityToken: invoiceIdentity(replacementTwo),
    }), (error: Error & { statusCode?: number }) => error.statusCode === 422);
    assert.equal((await getFinanceState(client, dealId))!.amountDue, '425');
  });

  it('issues invoice metadata and links the verified PDF atomically in one idempotent transaction', async () => {
    const dealId = 'booking-atomic-issue-pdf';
    await put(client, TABLE_SPONSOR_CRM, {
      ...key('DEAL', dealId), id: dealId, version: 1, status: 'agreed', active: true,
      organizationId: 'organization-atomic-issue-pdf',
    });
    const classified = await classifyFinance(client, {
      actorId: adminId, dealId, dealVersion: 1,
      idempotencyKey: idem('atomic-issue-classify'),
      body: { invoiceRequirement: 'required', amountDue: '500', currency: 'EUR', taxMode: 'included' },
    });
    const doc = {
      ...key('DOCUMENT', 'invoice-atomic-issue'), id: 'invoice-atomic-issue',
      documentType: 'invoice', status: 'active', sha256: 'c'.repeat(64),
      objectVersionId: 'version-atomic-issue', verifiedByteSize: 900, byteSize: 900, s3Key: 'documents/invoice-atomic-issue',
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    await put(client, TABLE_BOOKKEEPING, doc);

    // Bad identity token fails with 409 and leaves invoice unissued (no partial write).
    await assert.rejects(() => issueInvoice(client, {
      actorId: adminId, dealId, dealVersion: 1, expectedVersion: classified.financeVersion,
      idempotencyKey: idem('atomic-issue-bad-tok'),
      invoiceNumber: '202612/99', issuedOn: '2026-12-13', dueOn: '2027-01-12',
      sourceId: doc.id, identityToken: 'wrong-token',
    }), (error: Error & { statusCode?: number }) => error.statusCode === 409);
    const afterReject = await getFinanceState(client, dealId);
    assert.equal(afterReject!.issuedOn, undefined);
    assert.equal(afterReject!.invoiceLinkId, undefined);

    // Valid sourceId + identityToken commits metadata and PDF link together in one version bump.
    const issueInput = {
      actorId: adminId, dealId, dealVersion: 1, expectedVersion: classified.financeVersion,
      idempotencyKey: idem('atomic-issue-ok'),
      invoiceNumber: '202612/99', issuedOn: '2026-12-13', dueOn: '2027-01-12',
      sourceId: doc.id, identityToken: invoiceIdentity(doc),
    };
    const issued = await issueInvoice(client, issueInput);
    assert.equal(issued.outcome, undefined);
    assert.equal(issued.financeVersion, classified.financeVersion + 1);

    const projected = await projectFinance(client, dealId, 'admin');
    assert.equal(projected.finance!.invoiceNumber, '202612/99');
    assert.equal(projected.finance!.issuedOn, '2026-12-13');
    assert.equal(projected.finance!.dueOn, '2027-01-12');
    assert.equal(projected.invoice!.id, doc.id);
    assert.equal(projected.invoiceState, 'issued');

    // Exact idempotent replay returns the original receipt without bumping version.
    const replayed = await issueInvoice(client, issueInput);
    assert.equal(replayed.outcome, 'replayed');
    assert.equal(replayed.financeVersion, issued.financeVersion);
  });

});

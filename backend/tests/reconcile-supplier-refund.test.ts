import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildMonthTable,
  closeBlockers,
  pairAll,
  withInvoiceCandidates,
  isSupplierRefundCandidate,
  type BankTx,
  type ManualDecisions,
} from '../src/reconcile/month';
import { ledgerRowsFrom, receivedInvoiceDocumentsFrom } from '../src/reconcile/monthService';

const none = (): ManualDecisions => ({ pairs: [], rejected: [], exceptions: {}, proofs: {} });

const bank = (key: string, overrides: Partial<BankTx> = {}): BankTx => ({
  key, accountId: 'finom', statementId: 's', date: '2026-11-25', amount: '-100.00', currency: 'USD',
  counterparty: 'Example Vendor LLC', ...overrides,
});

describe('pending supplier refund stays a positive contra-expense', () => {
  it('preserves refund metadata from a pending invoice draft', () => {
    const candidates = receivedInvoiceDocumentsFrom(
      [],
      [{
        id: 'refund-invoice-1', revision: 1, status: 'pending',
        fields: {
          transactionDate: '2026-11-25', paidDate: '2026-11-25', counterparty: 'Example Vendor LLC',
          amount: '100.00', currency: 'USD', invoiceNumber: 'EX-REFUND-0001-CN-01', subtype: 'Refund',
          description: 'Credit note: unused time',
        },
        extraction: { method: 'synthetic', evidence: [], issues: [], documentType: 'credit_note', direction: 'expense' },
        source: { intakeItemIds: ['intake-1'], artifactId: 'artifact-1', checksum: 'a'.repeat(64) },
        destinations: { dropbox: { state: 'pending', operationId: 'dbx' }, sheets: { state: 'pending', operationId: 'sh' } },
        audit: [], createdAt: '2026-11-25T00:00:00.000Z', updatedAt: '2026-11-25T00:00:00.000Z',
      } as never],
      [], [],
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].amount, '100.00');
    assert.equal(candidates[0].direction, 'expense');
    assert.equal(candidates[0].subtype, 'Refund');
    assert.equal(candidates[0].docType, 'credit_note');
    assert.equal(isSupplierRefundCandidate(candidates[0]), true);
  });

  it('preserves refund metadata from a pending document draft with facts.docType credit_note', () => {
    const candidates = receivedInvoiceDocumentsFrom(
      [{
        id: 'refund-doc-1', status: 'active', documentType: 'credit-note',
        facts: {
          docType: 'credit_note', transactionDate: '2026-11-25', paidDate: '2026-11-25',
          counterparty: 'Example Vendor LLC', amount: '100.00', currency: 'USD',
          invoiceNumber: 'EX-REFUND-0001-CN-01', subtype: 'Refund',
          extraction: { direction: 'expense' },
        },
      }],
      [], [], [],
    );
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].amount, '100.00');
    assert.equal(candidates[0].subtype, 'Refund');
    assert.equal(isSupplierRefundCandidate(candidates[0]), true);
  });

  it('projects a pending supplier refund as positive contra-expense and never matches a debit', () => {
    const projected = withInvoiceCandidates([], {
      receivedInvoiceDocuments: [{
        id: 'refund-invoice-1', documentId: 'artifact-1', invoiceId: 'refund-invoice-1',
        date: '2026-11-25', amount: '100.00', currency: 'USD', counterparty: 'Example Vendor LLC',
        invoiceNumber: 'EX-REFUND-0001-CN-01', direction: 'expense', subtype: 'Refund', docType: 'credit_note',
        documents: [{ id: 'artifact-1', invoiceId: 'refund-invoice-1' }],
      }],
    });
    assert.equal(projected.length, 1);
    assert.equal(projected[0].amount, '100.00');
    assert.equal(projected[0].subtype, 'Refund');
    assert.equal(projected[0].invoiceCandidate, true);

    const debit = bank('debit-1', { date: '2026-11-25', amount: '-100.00', currency: 'USD', counterparty: 'Example Vendor LLC' });
    const pairingAgainstDebit = pairAll([debit], projected, none(), { dateLagDays: 10, fxSpreadPct: 0.03, feeTolerance: 2, namedFxSpreadPct: 0.05, namedMismatchPct: 0.2 });
    assert.equal(pairingAgainstDebit.pairs.size, 0, 'a supplier refund must not match a debit');

    const credit = bank('credit-1', { date: '2026-11-25', amount: '100.00', currency: 'USD', counterparty: 'Example Vendor LLC' });
    const pairingAgainstCredit = pairAll([credit], projected, none(), { dateLagDays: 10, fxSpreadPct: 0.03, feeTolerance: 2, namedFxSpreadPct: 0.05, namedMismatchPct: 0.2 });
    assert.equal(pairingAgainstCredit.pairs.size, 1, 'the same refund cash back in matches its credit');
    assert.equal(pairingAgainstCredit.pairs.get('credit-1')?.ledger.id, 'refund-invoice-1');
  });

  it('renders the pending refund without cash recognition until valid payment evidence', () => {
    const table = buildMonthTable({
      period: '2026-11',
      bank: [],
      ledger: [],
      receivedInvoiceDocuments: [{
        id: 'refund-invoice-1', documentId: 'artifact-1', invoiceId: 'refund-invoice-1',
        date: '2026-11-25', amount: '100.00', currency: 'USD', counterparty: 'Example Vendor LLC',
        invoiceNumber: 'EX-REFUND-0001-CN-01', direction: 'expense', subtype: 'Refund', docType: 'credit_note',
        documents: [{ id: 'artifact-1', invoiceId: 'refund-invoice-1' }],
      }],
      decisions: none(),
      rules: [],
    });
    assert.equal(table.rows.length, 1);
    const row = table.rows[0];
    assert.equal(row.id, 'ledger:refund-invoice-1');
    assert.equal(row.amount, '100.00');
    assert.equal(row.ledger?.subtype, 'Refund');
    assert.equal(row.status, 'payment-proof-missing');
    assert.equal(closeBlockers(table).length, 1, 'an unpaid refund still blocks close');
  });

  it('keeps a needs-review refund positive with its subtype and never pairs it', () => {
    const projected = withInvoiceCandidates([], {
      receivedInvoiceDocuments: [{
        date: '2026-11-25', amount: '100.00', currency: 'USD', counterparty: 'Veselka Technologies FZCO',
        invoiceNumber: 'RHODCY5G-0002', direction: 'expense', subtype: 'Refund', docType: 'credit_note',
        id: 'refund-needs-review-1', documentId: 'artifact-1', invoiceId: 'refund-needs-review-1',
        needsReview: true, documents: [{ id: 'artifact-1', invoiceId: 'refund-needs-review-1' }],
      }],
    });
    assert.equal(projected.length, 1);
    assert.equal(projected[0].amount, '100.00');
    assert.equal(projected[0].subtype, 'Refund');
    assert.equal(projected[0].needsReview, true);
    const debit = bank('debit-1', { date: '2026-11-25', amount: '-100.00', currency: 'USD', counterparty: 'Veselka Technologies FZCO' });
    assert.equal(pairAll([debit], projected, none(), { dateLagDays: 10, fxSpreadPct: 0.03, feeTolerance: 2, namedFxSpreadPct: 0.05, namedMismatchPct: 0.2 }).pairs.size, 0);
    const table = buildMonthTable({
      period: '2026-11', bank: [], ledger: [],
      receivedInvoiceDocuments: [{
        date: '2026-11-25', amount: '100.00', currency: 'USD', counterparty: 'Veselka Technologies FZCO',
        invoiceNumber: 'RHODCY5G-0002', direction: 'expense', subtype: 'Refund', docType: 'credit_note',
        id: 'refund-needs-review-1', documentId: 'artifact-1', invoiceId: 'refund-needs-review-1',
        needsReview: true, documents: [{ id: 'artifact-1', invoiceId: 'refund-needs-review-1' }],
      }],
      decisions: none(), rules: [],
    });
    assert.equal(table.rows[0].amount, '100.00');
    assert.equal(table.rows[0].ledger?.subtype, 'Refund');
    assert.equal(table.rows[0].status, 'needs-review');
    assert.equal(closeBlockers(table).length, 1);
  });

  it('keeps booked refund rows positive for parity with pending candidates', () => {
    const [row] = ledgerRowsFrom([{
      id: 'booked-refund-1', transactionDate: '2026-11-25', paidDate: '2026-11-25',
      counterparty: 'Example Vendor LLC', amount: '100.00', currency: 'USD',
      entryType: 'expense', subtype: 'Refund', sourceType: 'invoice',
      sourceKey: 'credit-note:EX-REFUND-0001-CN-01', invoiceNumber: 'EX-REFUND-0001-CN-01',
    }], []);
    assert.equal(row.amount, '100.00');
    assert.equal(row.subtype, 'Refund');
  });
});

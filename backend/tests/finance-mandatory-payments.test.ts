import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyMandatoryPayment, taxPaymentDetail, taxTypeOf } from '../src/finance/mandatoryPayments';
import { isTaxOfficeFee } from '../src/finance/taxOfficeFees';

describe('mandatory payment classifier', () => {
  it('classifies TK from the counterparty and bank reference', () => {
    assert.deepEqual(classifyMandatoryPayment({ counterparty: 'Techniker Krankenkasse' }), {
      kind: 'tk_debit', line: 'health-insurance', label: 'Health insurance',
    });
    assert.deepEqual(classifyMandatoryPayment({ reference: 'TK-BuchNr 06408502800 Monat 03/26' }), {
      kind: 'tk_debit', line: 'health-insurance', label: 'Health insurance',
    });
  });

  it('splits Finanzamt VAT purposes from other tax purposes', () => {
    assert.deepEqual(classifyMandatoryPayment({ counterparty: 'Finanzamt', reference: 'UMS.ST 2025' }), {
      kind: 'tax_debit', line: 'vat', label: 'VAT',
    });
    assert.deepEqual(classifyMandatoryPayment({ counterparty: 'Bundeskasse', reference: 'EINK.ST / SOLI' }), {
      kind: 'tax_debit', line: 'taxes', label: 'Other taxes',
    });
    assert.deepEqual(classifyMandatoryPayment({ kind: 'tax_debit', reference: 'GEW.ST 2026' }), {
      kind: 'tax_debit', line: 'taxes', label: 'Other taxes',
    });
  });

  it('uses ledger categories as a fallback and leaves unrelated entries unclassified', () => {
    assert.equal(classifyMandatoryPayment({ category: 'Taxes' })?.kind, 'tax_debit');
    assert.equal(classifyMandatoryPayment({ category: 'VAT' })?.line, 'vat');
    assert.equal(classifyMandatoryPayment({ category: 'Health Insurance' })?.kind, 'tk_debit');
    assert.equal(classifyMandatoryPayment({ counterparty: 'Synthetic Vendor', reference: 'monthly service' }), null);
  });
});

describe('tax payment detail', () => {
  it('reads the quarter a Finanzamt reference names', () => {
    const tradeTax = { counterparty: 'Finanzamt Synthetic', reference: 'STEUERNR 00/000/00000 GEW.ST 4VJ.26 100,00EUR' };
    assert.equal(taxTypeOf(tradeTax, 'taxes'), 'trade-tax');
    assert.deepEqual(taxPaymentDetail(tradeTax, 'trade-tax'), { purpose: null, period: 'Q4 2026' });
    assert.deepEqual(taxPaymentDetail({ reference: 'UMS.ST 3VJ.26' }, 'vat'), { purpose: null, period: 'Q3 2026' });
    assert.deepEqual(taxPaymentDetail({ description: 'EINK.ST 1. VJ 2027' }, 'income-tax'), { purpose: null, period: 'Q1 2027' });
  });

  it('names the purpose of a charge on a tax that is no tax type of its own', () => {
    assert.equal(taxPaymentDetail({ reference: 'Säumniszuschlag 2026' }, 'other').purpose, 'Late-payment surcharge');
    assert.equal(taxPaymentDetail({ reference: 'VERSP.Z EINK.ST' }, 'other').purpose, 'Late-filing surcharge');
    assert.equal(taxPaymentDetail({ reference: 'Zinsen zur Gewerbesteuer' }, 'other').purpose, 'Interest');
    // Surcharges and interest stay mandatory tax payments.
    assert.equal(classifyMandatoryPayment({ counterparty: 'Finanzamt Synthetic', reference: 'Säumniszuschlag 2026' })?.line, 'taxes');
  });

  it('does not classify a tax-office certificate fee as a tax', () => {
    const certificate = { counterparty: 'Synthetic Finanzamter', description: '00/000/00000 Bescheinigung in Steuersachen' };
    assert.equal(isTaxOfficeFee(certificate), true);
    assert.equal(classifyMandatoryPayment(certificate), null);
    // Neither the reconcile rule's kind nor a Taxes category makes it one.
    assert.equal(classifyMandatoryPayment({ ...certificate, kind: 'tax_debit', category: 'Taxes' }), null);
    assert.equal(taxPaymentDetail(certificate, 'other').purpose, null);
    // A tax type stored on the row is an explicit decision and still wins.
    assert.equal(classifyMandatoryPayment({ ...certificate, taxType: 'other' })?.line, 'taxes');
    assert.equal(isTaxOfficeFee({ counterparty: 'Finanzamt Synthetic', reference: 'GEW.ST 4VJ.26' }), false);
  });

  it('guesses nothing when the text names neither a purpose nor a quarter', () => {
    assert.deepEqual(taxPaymentDetail({ counterparty: 'Finanzamt Synthetic', reference: 'STEUERNR 00/000/00000' }, 'other'), { purpose: null, period: null });
    assert.deepEqual(taxPaymentDetail({ reference: 'TK-BuchNr 0 Monat 03/26 4VJ.26' }, 'health-insurance'), { purpose: null, period: null });
  });
});

// One synthetic month holding every kind of row the Bookkeeping table draws:
// posted rows pending and reviewed, a row without a category, sponsor
// payments with a deal, a split payment, an invoice draft to review, a
// statement line awaiting its receipt and bank-only lines. Beside them the
// invoices the table leaves out: one recorded as not paid, one deferred to
// this month from the month before, and a charge with its full refund.
const PERIOD = '2044-03';
const EARLIER = '2044-02';
const day = (number) => `${PERIOD}-${String(number).padStart(2, '0')}`;

const tx = (id, date, counterparty, description, extra = {}) => ({
  id, transactionDate: day(date), counterparty, description, amount: '120.00', currency: 'EUR',
  entryType: 'expense', subtype: 'Subscription', category: 'Tools', statementRef: 'Example Bank', ...extra,
});

const transactions = [
  tx('row-pending', 2, 'Northwind Hosting', 'Managed database cluster, monthly plan with three nodes and nightly backups kept for ninety days'),
  tx('row-reviewed', 3, 'Example Analytics', 'Reporting subscription'),
  tx('row-blank', 4, 'Blank Category Vendor', 'Domain renewal', { category: '', amount: '18.40' }),
  tx('row-deal', 5, 'Harbor Labs', 'Sponsor payment for deal deal-harbor', {
    entryType: 'income', subtype: 'Sponsorship', category: 'Sponsors', amount: '9000.00', sponsorDealId: 'deal-harbor',
  }),
  tx('row-deal-reviewed', 6, 'Lumen Data Systems International', 'Sponsor payment for deal deal-lumen', {
    entryType: 'income', subtype: 'Sponsorship', category: 'Sponsors', amount: '1500.00', sponsorDealId: 'deal-lumen',
  }),
  tx('row-split', 7, 'Example Marketplace', 'Two invoices, one payment', {
    amount: '90.00',
    allocations: [
      { documentId: 'doc-split-a', counterparty: 'Example Marketplace', description: 'Keyboard', amount: '50.00', currency: 'EUR', subtype: 'Equipment', category: 'Tools' },
      { documentId: 'doc-split-b', counterparty: 'Example Marketplace', description: 'Cable set for the recording desk', amount: '40.00', currency: 'EUR', subtype: 'Equipment', category: 'Tools' },
    ],
  }),
  tx('row-foreign', 8, 'Example Registrar', 'Registrar fee', { amount: '11.17', currency: 'USD', amountEur: '10.20' }),
  tx('row-tax', 9, 'Example Tax Office', 'Advance payment', { subtype: 'Tax', category: 'Taxes', amount: '400.00' }),
];

const draft = (id, date, counterparty, description, amount, extra = {}) => ({
  id, status: 'pending', createdAt: `${date}T09:00:00.000Z`,
  fields: { counterparty, description, transactionDate: date, amount, currency: 'EUR', subtype: 'Subscription', category: 'Tools', ...extra },
});

const invoices = [
  draft('draft-open', day(10), 'Example Print Shop', 'Workstation with 128 GB memory and a one terabyte drive', '1095.00'),
  draft('draft-unpaid', day(11), 'Example Cloud', 'Annual plan', '180.00'),
  draft('draft-deferred', `${EARLIER}-12`, 'Example Telecom', 'Fibre line', '70.59'),
  draft('draft-charge', day(16), 'Example Plans', 'Plan payment', '100.00', { currency: 'USD' }),
  draft('draft-refund', day(16), 'Example Plans', 'Plan payment refund', '100.00', { currency: 'USD', subtype: 'Refund' }),
];

const decision = (reportPeriod, kind, reason, extra = {}) => ({
  reportPeriod, kind, reason, evidence: 'Statements of both accounts checked for the month', by: 'example-admin', at: '2044-04-02T08:00:00.000Z', ...extra,
});

const bankLine = (key, date, counterparty, amount) => ({
  key, date: day(date), amount, currency: 'EUR', counterparty, accountId: 'example-bank', wallet: 'Main', statementId: 'statement-march',
});

const earlierView = {
  period: EARLIER,
  rows: [],
  invoiceDispositions: {
    'ledger:draft-deferred': decision(EARLIER, 'deferred', 'The provider collects the first month together with the second', { targetPeriod: PERIOD }),
  },
};

const monthView = {
  period: PERIOD,
  invoiceDispositions: {
    'ledger:draft-unpaid': decision(PERIOD, 'verified-unpaid', 'Charged to the card in the following month, as every year'),
    'ledger:draft-charge': decision(PERIOD, 'verified-unpaid', 'Refunded the same day, no debit on either account'),
    'ledger:draft-refund': decision(PERIOD, 'verified-unpaid', 'Refund of the same-day charge, no credit on either account'),
  },
  rows: [
    { status: 'no-invoice', date: day(13), description: 'Card payment', bank: bankLine('bank-receipt', 13, 'Example Corner Shop', -7.31) },
    { status: 'matched', date: day(14), description: 'Monthly account fee', bank: bankLine('bank-fee', 14, 'Example Bank', -9.9), exception: { kind: 'bank_fee', satisfied: true } },
    { status: 'matched', date: day(15), description: 'Transfer to private account', bank: bankLine('bank-owner', 15, 'Owner', -2000), exception: { kind: 'owner_withdrawal', satisfied: false } },
  ],
};

const reviewRow = (id, review, extra = {}) => ({ id, kind: 'transaction', review, classified: true, ...extra });

function reviewRows() {
  return [
    reviewRow('row-pending', 'pending'),
    reviewRow('row-reviewed', 'reviewed', { reviewedAt: '2044-04-02T08:00:00.000Z' }),
    reviewRow('row-blank', 'pending', { classified: false }),
    reviewRow('row-deal', 'pending'),
    reviewRow('row-deal-reviewed', 'reviewed', { reviewedAt: '2044-04-02T08:00:00.000Z' }),
    reviewRow('row-split', 'pending'),
    reviewRow('row-foreign', 'pending'),
    reviewRow('row-tax', 'exempt'),
    reviewRow('invoice-draft:draft-open', 'pending', { kind: 'invoice-draft', needs: 'Verify and publish the invoice' }),
    reviewRow('invoice-draft:draft-unpaid', 'reviewed', { kind: 'invoice-draft', disposition: 'verified-unpaid' }),
    reviewRow('invoice-draft:draft-charge', 'reviewed', { kind: 'invoice-draft', disposition: 'verified-unpaid' }),
    reviewRow('invoice-draft:draft-refund', 'reviewed', { kind: 'invoice-draft', disposition: 'verified-unpaid' }),
    reviewRow('statement:bank-receipt', 'pending', { kind: 'statement-line', needs: 'Attach its receipt' }),
  ];
}

function reviewState(rows, period = PERIOD) {
  const pending = rows.filter((row) => row.review === 'pending').length;
  const unclassified = rows.filter((row) => row.classified === false).length;
  return { period, rows, pending, unclassified, ready: pending === 0 && unclassified === 0 };
}

const earlierReview = reviewState([reviewRow('invoice-draft:draft-deferred', 'reviewed', { kind: 'invoice-draft', disposition: 'deferred' })], EARLIER);

/**
 * Serves the month from the page's own routes. With `allReviewed` every
 * posted row starts reviewed, the state a finished month is in. Marking a
 * row from the page updates the served state.
 */
async function routeReviewMonth(page, { allReviewed = false } = {}) {
  let rows = reviewRows();
  if (allReviewed) {
    rows = rows.map((row) => (row.kind === 'transaction' && row.review === 'pending'
      ? { ...row, review: 'reviewed', reviewedAt: '2044-04-02T08:00:00.000Z' } : row));
  }
  await page.route('**/api/reconcile/months/**', (route) => {
    const period = new URL(route.request().url()).pathname.split('/').pop();
    return route.fulfill({ json: period === PERIOD ? monthView : period === EARLIER ? earlierView : { period, rows: [] } });
  });
  await page.route('**/api/bookkeeping/**', async (route) => {
    const request = route.request();
    const pathname = new URL(request.url()).pathname;
    if (pathname.endsWith('/review/mark')) {
      const { ids } = request.postDataJSON();
      rows = rows.map((row) => (ids.includes(row.id) ? { ...row, review: 'reviewed', reviewedAt: '2044-04-03T08:00:00.000Z' } : row));
      return route.fulfill({ json: { changed: ids.length, state: reviewState(rows) } });
    }
    if (pathname.endsWith('/review')) {
      const periods = new URL(request.url()).searchParams.get('periods');
      if (!periods) return route.fulfill({ json: reviewState(rows) });
      return route.fulfill({ json: { items: periods.split(',').map((period) => (period === EARLIER ? earlierReview : reviewState([], period))) } });
    }
    if (pathname.endsWith('/transactions')) return route.fulfill({ json: { items: transactions } });
    if (pathname.endsWith('/invoices')) return route.fulfill({ json: { items: invoices } });
    if (pathname.endsWith('/accounts')) return route.fulfill({ json: { items: [{ id: 'example-bank', displayName: 'Example Bank', kind: 'bank' }] } });
    if (/\/(documents|links|reports)$/.test(pathname)) return route.fulfill({ json: { items: [] } });
    return route.fulfill({ status: 404, json: { error: 'Synthetic route unavailable' } });
  });
}

module.exports = { REVIEW_MONTH: PERIOD, routeReviewMonth };

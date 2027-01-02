import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { ParseError } from '../src/reconcile/parsers';
import { detectPdfStatementAccount, parseFixedPdfText, parseFinomPdfText, parseRevolutPdfText } from '../src/reconcile/pdfLayouts';

// Synthetic statements laid out the way pdfText renders the real ones:
// cells separated by three spaces, one text line per PDF line, page chrome
// repeated on every page. Every name, IBAN and amount here is invented.

const FINOM_SOLARIS = `Example Widgets GmbH   Statement of account
Musterweg 1, 10115, Berlin, Germany
VAT No.: DE000000000
Main
No.   2025-M-03
Issue date:   05.04.2025
From:   01.03.2025
To:   31.03.2025
Opening balance:   10.000,00 €
Closing balance:   9.155,50 €
IBAN: DE00 0000 0000 0000 0000 00
BIC: SOBKDEB2XXX
Completed   Description   Pay in/out
28.03.2025   Jane Example
invoice 2025-07
IBAN: DE00000000000000000001
BIC: TESTDEB1XXX
Value date: 28.03.2025
- 1.250,00 €
24.03.2025   ACME SOFTWARE INC,ACME.EXAMPLE
ACME SOFTWARE INC,ACME.EXAMPLE
Value date: 24.03.2025
1 EUR = 1,0800 USD
- 100,00 €
- 108,00 $
1 Empowered by Solaris
Completed   Description   Pay in/out
21.03.2025   Big Customer Ltd
Contract 42
first instalment
IBAN:
BIC: TESTUS33XXX
Value date: 21.03.2025
2.500,00 €
03.03.2025   Cloud Hosting Co
Cloud Hosting Co
Value date: 03.03.2025
- 1.994,50 €
Dear Madam, Dear Sir,
please review the bookings in this statement.
Your Solaris Team
2 Empowered by Solaris
FINOM, a limited liability company registered with the Netherlands Chamber of Commerce.
3 Empowered by Solaris`;

const FINOM_BALANCE = `Example Widgets GmbH   STATEMENT
Musterweg 1, 10115, Berlin, Germany
Main
Issue date:   03.11.2025
From:   01.10.2025
To:   31.10.2025
Opening balance:   500,00 €
Closing balance:   12.389,40 €
IBAN: DE00 0000 0000 0000 0000 01
BIC: FNOMDEB2
Completed   Description   Pay in/out   Balance
20.10.2025   Jane Example
2025/10-1
IBAN: DE00000000000000000002
BIC: TESTDEB1XXX
- 1.560,00 €   12.389,40 €
16.10.2025   PAYMENT PROVIDER
PAYOUT EXAMPLE
IBAN: NL00TEST0000000000
BIC: TESTNL2X
13.500,00 €   13.949,40 €
1 Created with Finom.co
Completed   Description   Pay in/out   Balance
09.10.2025   SAAS TOOL.COM/CHARGE   - 50,60 €   449,40 €
FINOM PAYMENTS B.V., a private limited liability company registered in the Netherlands.
2 Created with Finom.co`;

const REVOLUT_CHROME = (page: string) => `Report lost or stolen card
+00 0 000 0000
Get help directly In app
Scan the QR code
Revolut Bank UAB is a credit institution licensed in the Republic of Lithuania. Eligible deposits are insured.
investicijų draudimas") is available at Deposit Insurance Information Document.
© 2026 Revolut Bank UAB   ${page} `;

const REVOLUT_TWO_WALLETS = `${REVOLUT_CHROME('1/3')}
Account name   Euro
Currency   EUR
Type   Local
IBAN   LT00 0000 0000 0000 0000
BIC   REVOLT21
Example Widgets GmbH
Balance summary
Opening balance   €1 000.00
Money in   €12 000.00
Money out   - €2 763.50
Closing balance   €10 236.50
Your funds are held and protected by a licensed bank.
Transactions from April 1, 2026 to April 30, 2026
Date (UTC)   Description   Money out   Money in   Balance
28 Apr 2026   FEE   Revolut Business Fee • Basic plan fee   €10.00   €10 236.50
23 Apr 2026   CAR   Example Saas Llc
FX rate EUR 1 = USD 1.080000, Fee:€0.50
€100.50
$108.00
€10 246.50
20 Apr 2026   MOS   To Jane Example • Hey   €2 500.00   €10 347.00
Account statement
Generated on the May 4, 2026
${REVOLUT_CHROME('2/3')}
7 Apr 2026   MOA   Money added from BIG CUSTOMER LTD •
2026-04/01
€11 900.00   €12 847.00
5 Apr 2026   MOR   Refund from Book Shop De   €100.00   €947.00
3 Apr 2026   CAR   Hosting Co   €153.00   €847.00
Transaction types
Card payments (CAR)
- €253.50
Money sent (MOS)
- €2 500.00
Money received (MOR)
+ €100.00
Money added (MOA)
+ €11 900.00
Revolut Fees (FEE)
- €10.00
${REVOLUT_CHROME('3/3')}
Account name   United States Dollar
Currency   USD
Type   International
IBAN   LT00 0000 0000 0000 0000
BIC   REVOLT21
Balance summary
Opening balance   $400.00
Money in   $0.00
Money out   - $129.54
Closing balance   $270.46
Transactions from April 1, 2026 to April 30, 2026
Date (UTC)   Description   Money out   Money in   Balance
2 Apr 2026   CAR   Cloud Compute   $100.00   $270.46
1 Apr 2026   CAR   Chat Subscription   $29.54   $370.46
Transaction types
Card payments (CAR)
- $129.54
Account statement
Generated on the May 4, 2026`;

const REVOLUT_EMPTY_USD = `${REVOLUT_CHROME('1/1')}
Account name   United States Dollar
Currency   USD
Balance summary
Opening balance   $50.00
Money in   $0.00
Money out   $0.00
Closing balance   $50.00
Transactions from 01 January 2025 to 31 January 2025
Date (UTC)   Description   Money out   Money in   Balance
There were no transactions during this period
Transaction types
Card payments (CAR)
$0.00
Monthly statement
Generated on the 17 February 2025`;

const REVOLUT_OCT_2026_REDACTED = readFileSync(new URL('./fixtures/reconcile/revolut-2026-10-redacted.txt', import.meta.url), 'utf8');

describe('detectPdfStatementAccount', () => {
  it('tells Finom and Revolut statements apart by their issuer markers', () => {
    assert.equal(detectPdfStatementAccount(FINOM_SOLARIS), 'finom');
    assert.equal(detectPdfStatementAccount(FINOM_BALANCE), 'finom');
    assert.equal(detectPdfStatementAccount(REVOLUT_TWO_WALLETS), 'revolut');
    assert.equal(detectPdfStatementAccount('Some other bank\nDate   Amount'), null);
  });
});

describe('parseFinomPdfText', () => {
  it('requires an explicit issue date and validates the printed From/To header', () => {
    assert.equal(parseFinomPdfText(FINOM_SOLARIS).issueDate, '2025-04-05');
    assert.throws(() => parseFinomPdfText(FINOM_SOLARIS.replace(/^Issue date:.*\n/m, '')), /Issue date/);
    assert.throws(() => parseFinomPdfText(FINOM_SOLARIS.replace('01.03.2025', '31.03.2025')), /outside header/);
    assert.throws(() => parseFinomPdfText(FINOM_SOLARIS.replace('To:   31.03.2025', 'To:   01.02.2025')), /From is after To/);
    assert.throws(() => parseFinomPdfText(FINOM_SOLARIS.replace(/^Opening balance:.*\n/m, '')), /Opening balance/);
    assert.throws(() => parseFinomPdfText(FINOM_SOLARIS.replace(/^Closing balance:.*\n/m, '')), /Closing balance/);
  });
  it('reads the Solaris layout: multi-line descriptions, page breaks, FX original amount', () => {
    const parsed = parseFinomPdfText(FINOM_SOLARIS);
    assert.match(parsed.layout, /Solaris/);
    assert.deepEqual(parsed.period, { from: '2025-03-01', to: '2025-03-31' });
    assert.deepEqual(parsed.balances, [{ currency: 'EUR', amount: '9155.50', asOf: '2025-03-31' }]);
    assert.deepEqual(parsed.openingBalances, [{ currency: 'EUR', amount: '10000.00', asOf: '2025-03-01' }]);
    assert.deepEqual(parsed.warnings, []);
    assert.deepEqual(parsed.rows, [
      { date: '2025-03-28', amount: '-1250.00', currency: 'EUR', counterparty: 'Jane Example', reference: 'invoice 2025-07' },
      { date: '2025-03-24', amount: '-100.00', currency: 'EUR', counterparty: 'ACME SOFTWARE INC,ACME.EXAMPLE', origAmount: '-108.00', origCurrency: 'USD' },
      { date: '2025-03-21', amount: '2500.00', currency: 'EUR', counterparty: 'Big Customer Ltd', reference: 'Contract 42 first instalment' },
      { date: '2025-03-03', amount: '-1994.50', currency: 'EUR', counterparty: 'Cloud Hosting Co' },
    ]);
  });

  it('reads the balance-column layout, including one-line rows', () => {
    const parsed = parseFinomPdfText(FINOM_BALANCE);
    assert.match(parsed.layout, /balance column/);
    assert.deepEqual(parsed.period, { from: '2025-10-01', to: '2025-10-31' });
    assert.deepEqual(parsed.balances, [{ currency: 'EUR', amount: '12389.40', asOf: '2025-10-31' }]);
    assert.deepEqual(parsed.rows.map((row) => [row.date, row.amount, row.counterparty, row.reference]), [
      ['2025-10-20', '-1560.00', 'Jane Example', '2025/10-1'],
      ['2025-10-16', '13500.00', 'PAYMENT PROVIDER', 'PAYOUT EXAMPLE'],
      ['2025-10-09', '-50.60', 'SAAS TOOL.COM/CHARGE', undefined],
    ]);
  });

  it('throws when the column header changed', () => {
    const changed = FINOM_BALANCE.replace(/Pay in\/out   Balance/g, 'Amount   Balance');
    assert.throws(() => parseFinomPdfText(changed), (error: unknown) => error instanceof ParseError && /unrecognized finom PDF statement layout/.test(error.message));
  });

  it('throws on a statement from another bank', () => {
    assert.throws(() => parseFinomPdfText(REVOLUT_TWO_WALLETS), /unrecognized finom PDF statement layout/);
  });

  it('throws when the rows do not add up to the closing balance', () => {
    const broken = FINOM_SOLARIS.replace('Closing balance:   9.155,50 €', 'Closing balance:   9.155,51 €');
    assert.throws(() => parseFinomPdfText(broken), /does not reconcile/);
  });

  it('throws when a running balance disagrees with the rows', () => {
    const broken = FINOM_BALANCE.replace('13.949,40 €', '13.949,41 €');
    assert.throws(() => parseFinomPdfText(broken), /running balance/);
  });
});

describe('parseRevolutPdfText', () => {
  it('reads UTC on the generation date instead of the Date column in a Revolut Business PDF', () => {
    const text = `${REVOLUT_CHROME('1/1')}
Account name   Euro
Currency   EUR
Account statement
Generated on the 2 January 2027 (UTC)
Balance summary
Opening balance   €100.00
Money in   €0.00
Money out   - €10.00
Closing balance   €90.00
Transactions from 1 December 2026 to 31 December 2026
Date   Description   Money out   Money in   Balance
31 Dec 2026   CAR   Example shop   €10.00   €90.00
Transaction types`;
    const parsed = parseRevolutPdfText(text);
    assert.equal(parsed.issueDate, '2027-01-02');
    assert.deepEqual(parsed.rows.map(row => row.date), ['2026-12-31']);
    assert.throws(() => parseRevolutPdfText(text.replace(' (UTC)', '')), /header/);
    assert.throws(() => parseRevolutPdfText(text.replace('(UTC)', '(CET)')), /unreadable date/);
  });

  it('reads one section per wallet with signs from the running balance', () => {
    const parsed = parseRevolutPdfText(REVOLUT_TWO_WALLETS);
    assert.deepEqual(parsed.period, { from: '2026-04-01', to: '2026-04-30' });
    assert.deepEqual(parsed.balances, [
      { currency: 'EUR', amount: '10236.50', asOf: '2026-04-30', wallet: 'EUR' },
      { currency: 'USD', amount: '270.46', asOf: '2026-04-30', wallet: 'USD' },
    ]);
    assert.deepEqual(parsed.openingBalances.map((balance) => [balance.wallet, balance.amount]), [['EUR', '1000.00'], ['USD', '400.00']]);
    assert.deepEqual(parsed.warnings, []);
    assert.deepEqual(parsed.rows, [
      { date: '2026-04-28', amount: '-10.00', currency: 'EUR', counterparty: 'Revolut Business Fee', reference: 'Basic plan fee', bankType: 'FEE', wallet: 'EUR' },
      { date: '2026-04-23', amount: '-100.50', currency: 'EUR', counterparty: 'Example Saas Llc', bankType: 'CARD_PAYMENT', origAmount: '-108.00', origCurrency: 'USD', fee: '-0.50', wallet: 'EUR' },
      { date: '2026-04-20', amount: '-2500.00', currency: 'EUR', counterparty: 'Jane Example', reference: 'Hey', bankType: 'TRANSFER', wallet: 'EUR' },
      { date: '2026-04-07', amount: '11900.00', currency: 'EUR', counterparty: 'BIG CUSTOMER LTD', reference: '2026-04/01', bankType: 'TOPUP', wallet: 'EUR' },
      { date: '2026-04-05', amount: '100.00', currency: 'EUR', counterparty: 'Book Shop De', bankType: 'CARD_REFUND', wallet: 'EUR' },
      { date: '2026-04-03', amount: '-153.00', currency: 'EUR', counterparty: 'Hosting Co', bankType: 'CARD_PAYMENT', wallet: 'EUR' },
      { date: '2026-04-02', amount: '-100.00', currency: 'USD', counterparty: 'Cloud Compute', bankType: 'CARD_PAYMENT', wallet: 'USD' },
      { date: '2026-04-01', amount: '-29.54', currency: 'USD', counterparty: 'Chat Subscription', bankType: 'CARD_PAYMENT', wallet: 'USD' },
    ]);
  });

  it('keeps the closing balance of a wallet without transactions', () => {
    const parsed = parseRevolutPdfText(REVOLUT_EMPTY_USD);
    assert.deepEqual(parsed.rows, []);
    assert.deepEqual(parsed.period, { from: '2025-01-01', to: '2025-01-31' });
    assert.deepEqual(parsed.balances, [{ currency: 'USD', amount: '50.00', asOf: '2025-01-31', wallet: 'USD' }]);
  });

  it('reads the October 2026 wallet titles and accepts its empty GBP section', () => {
    const parsed = parseRevolutPdfText(REVOLUT_OCT_2026_REDACTED);
    assert.deepEqual(parsed.period, { from: '2026-10-01', to: '2026-10-31' });
    assert.deepEqual(
      ['EUR', 'GBP', 'USD'].map((currency) => parsed.rows.filter((row) => row.currency === currency).length),
      [28, 0, 3],
    );
    assert.deepEqual(parsed.openingBalances.map(({ currency, amount }) => [currency, amount]), [
      ['EUR', '18654.92'],
      ['GBP', '0.00'],
      ['USD', '5.89'],
    ]);
    assert.deepEqual(parsed.balances.map(({ currency, amount }) => [currency, amount]), [
      ['EUR', '51588.97'],
      ['GBP', '0.00'],
      ['USD', '6647.52'],
    ]);

    const eurRows = parsed.rows.filter((row) => row.currency === 'EUR');
    const sumAbsolute = (rows: typeof eurRows) => (rows.reduce((sum, row) => sum + Math.abs(Math.round(Number(row.amount) * 100)), 0) / 100).toFixed(2);
    assert.equal(sumAbsolute(eurRows.filter((row) => Number(row.amount) > 0)), '41985.03');
    assert.equal(sumAbsolute(eurRows.filter((row) => Number(row.amount) < 0)), '9050.98');
  });

  it('rejects a dated row after an empty-wallet notice', () => {
    const broken = REVOLUT_EMPTY_USD.replace(
      'There were no transactions during this period',
      'There were no transactions during this period\n1 Jan 2025   CAR   Redacted transaction   $1.00   $51.00',
    );
    assert.throws(() => parseRevolutPdfText(broken), /says it has no transactions but lists some/);
  });

  it('throws when the column header changed', () => {
    const changed = REVOLUT_TWO_WALLETS.replace(/Money out   Money in   Balance/g, 'Amount   Balance');
    assert.throws(() => parseRevolutPdfText(changed), (error: unknown) => error instanceof ParseError && /unrecognized revolut PDF statement layout/.test(error.message));
  });

  it('throws on a statement from another bank', () => {
    assert.throws(() => parseRevolutPdfText(FINOM_BALANCE), /unrecognized revolut PDF statement layout/);
  });

  it('throws on an unknown transaction type', () => {
    const changed = REVOLUT_TWO_WALLETS.replace('3 Apr 2026   CAR', '3 Apr 2026   XYZ');
    assert.throws(() => parseRevolutPdfText(changed), /unknown transaction type "XYZ"/);
  });

  it('throws when a row does not move the running balance by its amount', () => {
    const broken = REVOLUT_TWO_WALLETS.replace('€153.00   €847.00', '€153.00   €846.00');
    assert.throws(() => parseRevolutPdfText(broken), /does not reconcile/);
  });

  it('throws when the printed money in / out totals disagree with the rows', () => {
    const broken = REVOLUT_TWO_WALLETS.replace('Money in   €12 000.00', 'Money in   €12 000.01');
    assert.throws(() => parseRevolutPdfText(broken), /does not reconcile/);
  });
});

describe('German N26 Kontoauszug', () => {
  const text = readFileSync(new URL('./fixtures/reconcile/n26-synthetic.txt', import.meta.url), 'utf8');
  const header = 'Beschreibung   Verbuchungsdatum   Betrag';
  const parse = (input: string) => parseFixedPdfText('n26', input);

  it('uses the booking column, excludes counterparty IBANs and checks both balances', () => {
    assert.equal(detectPdfStatementAccount(text), 'n26');
    const result = parse(text);
    assert.deepEqual(result.period, { from: '2026-12-01', to: '2026-12-31' });
    assert.equal(result.issueDate, '2027-01-01');
    assert.match(result.bankAccounts!['main|EUR'], /^[0-9a-f]{24}$/);
    assert.deepEqual(result.rows, [
      { date: '2026-12-01', amount: '-10.25', currency: 'EUR', counterparty: 'Example Store', reference: 'Lastschriften Invoice 123' },
      { date: '2026-12-31', amount: '1000.00', currency: 'EUR', counterparty: 'Example refund', reference: 'Mastercard • Example' },
    ]);
    assert.deepEqual(result.openingBalances, [{ amount: '20.25', currency: 'EUR', asOf: '2026-12-01' }]);
    assert.deepEqual(result.balances, [{ amount: '1010.00', currency: 'EUR', asOf: '2026-12-31' }]);
  });

  it('requires the issuer, title and exact columns and rejects ambiguous issuers', () => {
    for (const marker of ['NTSBDEB1XXX', 'Kontoauszug Nr.', header]) {
      assert.equal(detectPdfStatementAccount(text.replaceAll(marker, 'Other')), null);
    }
    assert.equal(detectPdfStatementAccount(text + '\n' + FINOM_SOLARIS), null);
  });

  it('refuses missing pages, account changes, broken bookings and incorrect printed totals', () => {
    for (const [from, to] of [
      ['2 / 4', '3 / 4'], ['DE0000', 'DE9900'], ['01.12.2026   -', '30.11.2026   -'],
      ['-10,25€', '10,25€'], ['Wertstellung 30.11.2026', ''], ['+1.010,00€', '+1.010,01€'],
      ['Ausgehende Transaktionen   -10,25€', 'Ausgehende Transaktionen   -10,26€'],
      ['Einkommende Transaktionen   +1.000,00€', 'Einkommende Transaktionen   +999,99€'],
    ]) assert.throws(() => parse(text.replace(from, to)), ParseError, from);
  });
});

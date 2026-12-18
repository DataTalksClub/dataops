import { EXCEPTION_KINDS, type ExceptionKind } from '../reconcile/month';
import { isTaxOfficeFee } from './taxOfficeFees';

export type MandatoryPaymentKind = Extract<ExceptionKind, 'tax_debit' | 'tk_debit'>;
export type MandatoryPaymentLine = 'vat' | 'taxes' | 'health-insurance';

export type MandatoryPaymentClassification = {
  kind: MandatoryPaymentKind;
  line: MandatoryPaymentLine;
  label: 'VAT' | 'Other taxes' | 'Health insurance';
};

export type MandatoryPaymentInput = {
  kind?: unknown;
  category?: unknown;
  counterparty?: unknown;
  description?: unknown;
  reference?: unknown;
};

const MANDATORY_KINDS = new Set<MandatoryPaymentKind>(
  EXCEPTION_KINDS.filter((kind): kind is MandatoryPaymentKind => kind === 'tax_debit' || kind === 'tk_debit'),
);

const text = (value: unknown) => value == null ? '' : String(value);
const TK_TEXT = /techniker\s*krankenkasse|krankenkasse|\btk\b/i;
const TAX_AUTHORITY_TEXT = /finanzamt|bundeskasse|steuerverwaltung/i;
const VAT_PURPOSE_TEXT = /umsatzsteuer|\bums\.?\s*st\b|\bust(?:va)?(?:\b|[.-])|\bvat\b/i;

/**
 * Classify the mandatory bank debits also recognized by month reconciliation.
 * Category remains a fallback for ledger rows recorded before bank matching.
 * A tax-office fee that is no tax (a certificate fee) is never mandatory:
 * it is an ordinary expense, whatever kind or category was supplied, unless
 * the row stores a tax type of its own.
 */
export function classifyMandatoryPayment(value: unknown): MandatoryPaymentClassification | null {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const category = text(input.category).trim().toLowerCase();
  const description = [input.counterparty, input.description, input.reference].map(text).join(' ');
  const suppliedKind = typeof input.kind === 'string' && MANDATORY_KINDS.has(input.kind as MandatoryPaymentKind)
    ? input.kind as MandatoryPaymentKind
    : null;

  const storedType = text(input.taxType).trim().toLowerCase();
  if (!storedType && isTaxOfficeFee(input)) return null;

  let kind: MandatoryPaymentKind | null = suppliedKind;
  if (!kind && (category === 'health insurance' || TK_TEXT.test(description))) kind = 'tk_debit';
  if (!kind && (category === 'vat' || category === 'taxes' || TAX_AUTHORITY_TEXT.test(description))) kind = 'tax_debit';
  if (!kind && storedType && storedType !== 'health-insurance') kind = 'tax_debit';
  if (!kind) return null;

  if (storedType === 'health-insurance') return { kind: 'tk_debit', line: 'health-insurance', label: 'Health insurance' };
  if (kind === 'tax_debit' && storedType) {
    return storedType === 'vat' ? { kind, line: 'vat', label: 'VAT' } : { kind, line: 'taxes', label: 'Other taxes' };
  }
  if (kind === 'tk_debit') return { kind, line: 'health-insurance', label: 'Health insurance' };
  const vat = category === 'vat' || VAT_PURPOSE_TEXT.test(description);
  return vat
    ? { kind, line: 'vat', label: 'VAT' }
    : { kind, line: 'taxes', label: 'Other taxes' };
}

export type TaxType = 'vat' | 'income-tax' | 'trade-tax' | 'health-insurance' | 'other';
export const TAX_TYPES: TaxType[] = ['vat', 'income-tax', 'trade-tax', 'health-insurance', 'other'];

const TRADE_TAX_TEXT = /gewerbesteuer|\bgew\.?\s?st\b|trade\s*tax/i;
const INCOME_TAX_TEXT = /einkommensteuer|\best\b|\beink\.?\s?st\b|k(?:ö|oe)rperschaftsteuer|\bkst\b|solidarit(?:ä|ae)ts|\bsoli\b|income\s*tax|corporate\s*tax/i;

/**
 * The tax a mandatory payment belongs to. A stored row taxType wins; otherwise
 * it is derived from the booking text. Plain "Taxes" rows without a decisive
 * text are "other".
 */
export function taxTypeOf(value: unknown, line: MandatoryPaymentLine): TaxType {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const stored = text(input.taxType).trim().toLowerCase();
  if ((TAX_TYPES as string[]).includes(stored)) return stored as TaxType;
  if (line === 'health-insurance') return 'health-insurance';
  if (line === 'vat') return 'vat';
  const description = [input.counterparty, input.description, input.reference].map(text).join(' ');
  if (TRADE_TAX_TEXT.test(description)) return 'trade-tax';
  if (INCOME_TAX_TEXT.test(description)) return 'income-tax';
  return 'other';
}

export type TaxPaymentDetail = {
  /** What a tax-office payment of no decisive tax type says it is for. */
  purpose: string | null;
  /** The assessment period named in the payment reference, e.g. "Q4 2026". */
  period: string | null;
};

// Purposes a Finanzamt reference names literally. They are charges on a tax,
// not a tax of their own, so the tax type stays "other" and they count with
// taxes. A certificate fee is no tax at all: see taxOfficeFees.ts.
const TAX_PURPOSES: Array<[RegExp, string]> = [
  [/s(?:ä|ae)umniszuschl|\bs(?:ä|ae)umn\.?\s?z\b/i, 'Late-payment surcharge'],
  [/versp(?:ä|ae)tungszuschl|\bversp\.?\s?z\b/i, 'Late-filing surcharge'],
  [/\bzinsen\b|nachzahlungszins/i, 'Interest'],
];
const QUARTER_TEXT = /\b([1-4])\.?\s?VJ\.?\s?(\d{2}|\d{4})\b/i;

/**
 * What the booking text itself says about a tax payment: the purpose of a
 * payment that is no tax type of its own, and the quarter it settles
 * ("GEW.ST 4VJ.26"). Nothing is guessed: text that names neither gives nulls.
 */
export function taxPaymentDetail(value: unknown, taxType: TaxType | null): TaxPaymentDetail {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  const description = [input.counterparty, input.description, input.reference].map(text).join(' ');
  const purpose = taxType === 'other' ? TAX_PURPOSES.find(([pattern]) => pattern.test(description))?.[1] || null : null;
  const quarter = taxType === 'health-insurance' ? null : description.match(QUARTER_TEXT);
  const period = quarter ? `Q${quarter[1]} ${quarter[2].length === 2 ? `20${quarter[2]}` : quarter[2]}` : null;
  return { purpose, period };
}

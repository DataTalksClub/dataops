import { createHash } from 'crypto';

export const MONEY = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,4})?$/;
export const CURRENCY = /^[A-Z]{3}$/;
export const DATE = /^\d{4}-\d{2}-\d{2}$/;
export const OPAQUE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const IDEMPOTENCY = /^[A-Za-z0-9_-]{16,128}$/;
export const PAYMENT_LINK_LIMIT = 20;
/** The deal's invoice action Task (see invoiceTask.ts); here so payment follow-ups can recognise it without an import cycle. */
export const INVOICE_TASK_SOURCE = 'sponsor-invoice';
export const INVOICE_TASK_TAG = 'invoice-action';
export const PAYMENT_CHECK_TAG = 'sponsor-payment-check';
/** The maximal payment-link transaction: 2 condition checks per existing ledger payment, plus the base 12 and the Finom follow-through Task action. */
export const MAX_PAYMENT_LINK_TRANSACTION_ACTIONS = 2 * (PAYMENT_LINK_LIMIT - 1) + 13;

export const canonicalJson = (value: unknown): string => {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Invalid canonical value');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (!value || typeof value !== 'object') throw new Error('Invalid canonical value');
  return `{${Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(',')}}`;
};
export const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

export function scaledMoney(value: unknown, allowZero = false): bigint {
  if (typeof value !== 'string' || !MONEY.test(value)) throw new Error('Invalid money');
  const [whole, fraction = ''] = value.split('.');
  const result = BigInt(whole) * 10_000n + BigInt((fraction + '0000').slice(0, 4));
  if (!allowZero && result <= 0n) throw new Error('Invalid money');
  return result;
}

export function displayMoney(value: bigint): string {
  const whole = value / 10_000n;
  const fraction = String(value % 10_000n).padStart(4, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : String(whole);
}

export { realDate } from '../sponsorCrm/model';

export { berlinToday as berlinDate } from '../relativeDates';

export function invoiceIdentity(source: Record<string, unknown>): string {
  if (
    source.status !== 'active' || source.documentType !== 'invoice'
    || typeof source.id !== 'string' || !/^[a-f0-9]{64}$/.test(String(source.sha256))
    || typeof source.objectVersionId !== 'string' || !source.objectVersionId
    || !Number.isSafeInteger(source.verifiedByteSize) || Number(source.verifiedByteSize) < 5
  ) throw new Error('Invalid invoice source');
  return digest({
    kind: 'document', id: source.id, sha256: source.sha256,
    objectVersionId: source.objectVersionId, byteSize: source.verifiedByteSize,
  });
}

/** Receipt cash and the amount credited to a EUR invoice can have different currencies. */
export function paymentAmountInInvoiceCurrency(
  source: { amount?: unknown; currency?: unknown; sourceType?: unknown; invoiceAmountEur?: unknown },
  invoiceCurrency: string | undefined,
): bigint {
  if (source.currency === invoiceCurrency && source.invoiceAmountEur === undefined) return scaledMoney(source.amount);
  if (invoiceCurrency === 'EUR' && source.currency !== 'EUR' && source.sourceType === 'sponsor-receipt'
    && source.invoiceAmountEur !== undefined) return scaledMoney(source.invoiceAmountEur);
  throw Object.assign(new Error('Receipt currency must match the invoice or specify invoiceAmountEur for a foreign-currency receipt against a EUR invoice'), { statusCode: 422 });
}

export function paymentIdentity(source: Record<string, unknown>): string {
  scaledMoney(source.amount);
  if (typeof source.id !== 'string' || typeof source.updatedAt !== 'string' || !CURRENCY.test(String(source.currency))) {
    throw new Error('Invalid payment source');
  }
  return digest({ kind: 'transaction', id: source.id, updatedAt: source.updatedAt, amount: source.amount, currency: source.currency,
    invoiceAmountEur: source.invoiceAmountEur });
}

export const financeKey = (dealId: string) => `SPONSOR_FINANCE#${dealId}`;
export const linkKey = (dealId: string, kind: 'document' | 'transaction', sourceId: string) =>
  `SPONSOR_FINANCE_LINK#${dealId}#${kind}#${sourceId}`;
export const claimKey = (kind: 'document' | 'transaction', sourceId: string) =>
  `SPONSOR_FINANCE_CLAIM#${kind}#${sourceId}`;
export const sourceKey = (kind: 'document' | 'transaction', sourceId: string) =>
  `${kind === 'document' ? 'DOCUMENT' : 'BOOKKEEPING'}#${sourceId}`;
export const recordedPaymentKey = (dealId: string, paymentId: string) =>
  `SPONSOR_FINANCE_PAYMENT#${dealId}#${paymentId}`;

export const INVOICE_NUMBER = /^[A-Za-z0-9][A-Za-z0-9 ./_#-]{0,63}$/;
const SAFE_TEXT = /^[^\u0000-\u001f\u007f]*$/;
export const MAX_EVIDENCE = 20;

export function boundedText(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max && SAFE_TEXT.test(value);
}

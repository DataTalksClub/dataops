/**
 * Payments to a tax office that are not a tax. A fee for a certificate
 * ("Bescheinigung in Steuersachen") is an administrative charge: an ordinary
 * business expense with no VAT, booked under the compliance category.
 * Surcharges and interest on a tax (Säumniszuschlag, Verspätungszuschlag,
 * Zinsen) are ancillary to that tax (§ 3 Abs. 4 AO) and stay with taxes.
 */
const CERTIFICATE_FEE_TEXT = /bescheinigung\s+in\s+steuersachen/i;

export const TAX_OFFICE_FEE_CATEGORY = 'Compliance & Taxes';

const text = (value: unknown) => value == null ? '' : String(value);

/** True when the booking text itself says the payment is a certificate fee. */
export function isTaxOfficeFee(value: unknown): boolean {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
  return CERTIFICATE_FEE_TEXT.test([input.counterparty, input.description, input.reference].map(text).join(' '));
}

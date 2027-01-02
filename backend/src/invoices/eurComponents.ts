/**
 * Deterministic EUR components of a foreign-currency invoice.
 *
 * The bank-verified EUR payment (`amountEur`) is the cash truth. The gross, net
 * and VAT EUR components must follow it, not an indicative ECB rate. Every step
 * is integer-cent arithmetic with half-up rounding, so the same input always
 * gives the same cents.
 */
export type EurComponentFields = {
  amount?: unknown; amountEur?: unknown; netAmount?: unknown; vatAmount?: unknown; currency?: unknown;
  grossAmountEur?: unknown; netAmountEur?: unknown; vatAmountEur?: unknown;
};
export const EUR_COMPONENT_FIELDS = ['grossAmountEur', 'netAmountEur', 'vatAmountEur'] as const;
export type EurComponentField = typeof EUR_COMPONENT_FIELDS[number];
export type EurComponents = Partial<Record<EurComponentField, string>>;

const MONEY_TEXT = /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/;

export function textToCents(value: unknown): bigint | null {
  if (typeof value !== 'string' || !MONEY_TEXT.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * 100n + BigInt(fraction.padEnd(2, '0'));
}
export function centsToText(cents: bigint): string {
  const whole = cents / 100n;
  const fraction = String(cents % 100n).padStart(2, '0');
  return `${whole}.${fraction}`;
}
/** round-half-up of numerator / denominator for non-negative integers. */
function ratio(numerator: bigint, denominator: bigint): bigint {
  return (numerator * 2n + denominator) / (denominator * 2n);
}

export type EurDerivation = { ok: true; components: EurComponents } | { ok: false; error: string };

/** Components that follow the verified EUR payment; the original-currency fields decide which exist. */
export function deriveEurComponents(fields: EurComponentFields): EurDerivation {
  const amount = textToCents(fields.amount);
  const gross = textToCents(fields.amountEur);
  if (amount === null) return { ok: false, error: 'amount must be a non-negative 2-decimal value' };
  if (gross === null) return { ok: false, error: 'amountEur must be a non-negative 2-decimal value' };
  const components: EurComponents = { grossAmountEur: centsToText(gross) };
  const net = fields.netAmount == null || fields.netAmount === '' ? undefined : textToCents(fields.netAmount);
  const vat = fields.vatAmount == null || fields.vatAmount === '' ? undefined : textToCents(fields.vatAmount);
  if (net === null) return { ok: false, error: 'netAmount is not a valid 2-decimal value' };
  if (vat === null) return { ok: false, error: 'vatAmount is not a valid 2-decimal value' };
  if (amount === 0n || gross === 0n) {
    if (amount !== gross || net || vat) return { ok: false, error: 'zero totals require zero amounts and components' };
    if (net !== undefined) components.netAmountEur = '0.00';
    if (vat !== undefined) components.vatAmountEur = '0.00';
    return { ok: true, components };
  }
  if (vat !== undefined) components.vatAmountEur = centsToText(ratio(gross * vat, amount));
  if (net !== undefined) {
    // net + vat = gross in the original currency: net absorbs the rounding remainder so the parts sum exactly.
    if (vat !== undefined && net + vat === amount) components.netAmountEur = centsToText(gross - textToCents(components.vatAmountEur)!);
    else components.netAmountEur = centsToText(ratio(gross * net, amount));
  }
  return { ok: true, components };
}

/** Check explicit components against the verified payment and the deterministic derivation (within one cent). */
export function validateEurComponents(fields: EurComponentFields, proposed: Record<string, unknown>): string[] {
  const errors: string[] = [];
  const derived = deriveEurComponents(fields);
  if (!derived.ok) return [derived.error];
  const grossCents = textToCents(fields.amountEur)!;
  for (const [name, value] of Object.entries(proposed)) {
    if (!(EUR_COMPONENT_FIELDS as readonly string[]).includes(name)) { errors.push(`${name} is not a correctable component`); continue; }
    const cents = textToCents(value);
    if (cents === null) { errors.push(`${name} must be a non-negative 2-decimal value`); continue; }
    const expected = derived.components[name as EurComponentField];
    if (expected === undefined) { errors.push(`${name} has no original-currency counterpart; tax treatment is not changed`); continue; }
    if (name === 'grossAmountEur' && cents !== grossCents) errors.push('grossAmountEur must equal the verified amountEur');
    const delta = cents - textToCents(expected)!;
    if (delta > 1n || delta < -1n) errors.push(`${name} ${value} is not within one cent of the deterministic ${expected}`);
  }
  const merged = { ...derived.components, ...Object.fromEntries(Object.entries(proposed).filter(([, v]) => typeof v === 'string')) } as EurComponents;
  const net = textToCents(merged.netAmountEur);
  const vat = textToCents(merged.vatAmountEur);
  const amount = textToCents(fields.amount)!;
  const originalNet = textToCents(fields.netAmount);
  const originalVat = textToCents(fields.vatAmount);
  if (net !== null && vat !== null && originalNet !== null && originalVat !== null && originalNet + originalVat === amount && net + vat !== grossCents)
    errors.push('netAmountEur + vatAmountEur must equal the verified amountEur to the cent');
  return errors;
}

/** Publication, draft-correction, and payment-rate confirmation guard: stored components never keep a stale indicative conversion. */
export function withConsistentEurComponents<T extends EurComponentFields>(fields: T): T {
  const isEur = typeof fields.currency === 'string' && fields.currency.trim().toUpperCase() === 'EUR';
  if (isEur && !EUR_COMPONENT_FIELDS.some((name) => fields[name] !== undefined)) return fields;
  const derived = deriveEurComponents(fields);
  if (!derived.ok) return fields;
  const next = { ...fields } as Record<string, unknown>;
  for (const name of EUR_COMPONENT_FIELDS) {
    if (derived.components[name] !== undefined) next[name] = derived.components[name];
    else delete next[name];
  }
  return next as T;
}

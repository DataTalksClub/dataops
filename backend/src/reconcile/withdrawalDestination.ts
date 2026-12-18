/**
 * Where an owner withdrawal went: a short code for the owner's own account
 * ("n26", "revolut", "sparkasse"). Bank statements carry the payee's name
 * and a reference, never a destination IBAN, so the code comes from, in
 * order: a destination a person set for that bank row, the `destination` of
 * the stored classification rule that matched, or a bank the payee label
 * names in parentheses ("Jane Doe (Revolut)"). Nothing else is guessed.
 *
 * Only public bank names live here. Which payee or reference means which
 * account is private and belongs in the stored reconcile config.
 */
export type WithdrawalDestinationSource = "set" | "rule" | "payee-name";
export type WithdrawalDestination = { code: string; source: WithdrawalDestinationSource };

const CODE = /^[a-z0-9][a-z0-9-]{0,23}$/;

/** Banks a payee label may name in parentheses, by the code shown for them. */
const BANK_NAME_CODES: Array<[RegExp, string]> = [
  [/^n26$/i, "n26"],
  [/^revolut$/i, "revolut"],
  [/^sparkasse$/i, "sparkasse"],
  [/^finom$/i, "finom"],
  [/^wise$/i, "wise"],
  [/^paypal$/i, "paypal"],
];

/** A destination code as stored: lower-case letters, digits and hyphens. */
export function normalizeDestination(value: unknown): string | null {
  const code = String(value ?? "").trim().toLowerCase();
  return CODE.test(code) ? code : null;
}

export function destinationFromPayeeName(counterparty: unknown): string | null {
  for (const match of String(counterparty ?? "").matchAll(/\(([^()]+)\)/g)) {
    const name = match[1].trim();
    const found = BANK_NAME_CODES.find(([pattern]) => pattern.test(name));
    if (found) return found[1];
  }
  return null;
}

export function resolveWithdrawalDestination(input: { set?: unknown; rule?: unknown; counterparty?: unknown }): WithdrawalDestination | null {
  const set = normalizeDestination(input.set);
  if (set) return { code: set, source: "set" };
  const rule = normalizeDestination(input.rule);
  if (rule) return { code: rule, source: "rule" };
  const named = destinationFromPayeeName(input.counterparty);
  return named ? { code: named, source: "payee-name" } : null;
}

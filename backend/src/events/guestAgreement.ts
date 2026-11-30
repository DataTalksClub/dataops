export interface GuestAgreement { agreedFrom?: string | null; agreedTo?: string | null }
const isRealDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)
  && Number.isFinite(Date.parse(`${value}T12:00:00Z`)) && new Date(`${value}T12:00:00Z`).toISOString().slice(0,10) === value;
/** Scheduling needs a bound that came from people, never an invented range: either the slot a first contact
 * proposes (requestedDate), or the guest's recorded agreement. When an agreement is recorded it also bounds the slot. */
export function validateGuestAgreement(input: GuestAgreement, requestedDate?: string): void {
  if (input.agreedFrom == null && input.agreedTo == null) {
    if (isRealDate(requestedDate)) return;
    throw new Error('Propose a first-contact slot with a real YYYY-MM-DD date, or record the guest agreement with agreedFrom and agreedTo as real YYYY-MM-DD dates before scheduling');
  }
  if (!isRealDate(input.agreedFrom) || !isRealDate(input.agreedTo)) throw new Error('Record the guest agreement with agreedFrom and agreedTo as real YYYY-MM-DD dates before scheduling');
  if (input.agreedFrom > input.agreedTo) throw new Error('Guest agreement dates must be in order');
  if (requestedDate && (requestedDate < input.agreedFrom || requestedDate > input.agreedTo)) throw new Error('Requested date is outside the guest agreement');
}

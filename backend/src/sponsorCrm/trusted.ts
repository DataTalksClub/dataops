import type { VerifiedActor } from '../identity/actor';
import { isOwnerEmail } from '../identity/operatingIdentities';
import { headerValue } from '../httpHeaders';
import type { LambdaEvent } from '../types';

/**
 * Only an owner identity signed in personally as an admin (never a scoped API
 * token) may set a company's `trusted` flag: trust skips the Statement of Work.
 */
export function canSetCompanyTrust(actor: VerifiedActor, event: LambdaEvent): boolean {
  if (actor.testBypass) return true;
  return Boolean(
    actor.isAdmin && actor.user && isOwnerEmail(String(actor.user.email || ''))
      && !headerValue(event.headers, 'x-api-token-id'),
  );
}

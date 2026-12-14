/**
 * Sponsored social post Cards.
 *
 * One Card per deal and publish date, created from the `sponsor-post`
 * workflow Template (authored in the knowledge repository). The Card carries
 * `dealId`, the post count (`counts.posts`) and the billing and publication
 * Tasks. The Statement of Work gate is decided when the Card is created from
 * two facts, so the Template stays one definition:
 *
 * - prepaid deal: no SoW; publish Tasks wait for the payment confirmation;
 * - pay-after-publish deal, trusted company: no SoW, publish Tasks are open;
 * - pay-after-publish deal, untrusted company: the SoW Task exists and every
 *   publish Task waits for it.
 *
 * The Template holds both publish variants; this module lists the Task refs
 * the Card leaves out. Excluded Tasks hand their own prerequisites to their
 * dependents, which is how the publish Tasks lose the SoW dependency.
 */
import type { CardTemplateTaskExclusion } from '../types';
import type { CrmRecord } from '../db/sponsorCrm';

export const SOCIAL_POST_TEMPLATE_TYPE = 'sponsor-post';
export const PAYMENT_TIMINGS = ['prepaid', 'pay-after-publish'] as const;
export type PaymentTiming = (typeof PAYMENT_TIMINGS)[number];

export const SOW_REF = 'sow-signed';
const SOW_PATH_REFS = ['publish-after-sow', 'proof-after-sow'] as const;
const PREPAID_PATH_REFS = ['publish-after-payment', 'proof-after-payment'] as const;

export function isPaymentTiming(value: unknown): value is PaymentTiming {
  return typeof value === 'string' && (PAYMENT_TIMINGS as readonly string[]).includes(value);
}

/** The Template Tasks a sponsored post Card leaves out for this deal and company. */
export function socialPostExclusion(
  deal: CrmRecord,
  organization: CrmRecord | null,
): CardTemplateTaskExclusion {
  if (!isPaymentTiming(deal.paymentTiming)) {
    throw new Error('Deal paymentTiming must be prepaid or pay-after-publish');
  }
  if (deal.paymentTiming === 'prepaid') {
    return {
      refs: [SOW_REF, ...SOW_PATH_REFS].sort(),
      reason: 'Prepaid deal: no Statement of Work; publishing waits for the payment confirmation.',
    };
  }
  if (organization?.trusted === true) {
    return {
      refs: [SOW_REF, ...PREPAID_PATH_REFS].sort(),
      reason: 'Trusted company: the Statement of Work is skipped and publishing is not gated.',
    };
  }
  return {
    refs: [...PREPAID_PATH_REFS].sort(),
    reason: 'Pay-after-publish deal: the signed Statement of Work gates publishing.',
  };
}

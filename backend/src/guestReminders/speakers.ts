/**
 * Who a guest reminder goes to: the DTC speakers of the event, each by one
 * verified email, never every attendee of the guest calendar invite.
 *
 * A Card's `guestEmails` is the cohort on the private guest invite. It can
 * hold people who are not speakers (a PR coordinator who asked to be on the
 * invite, an assistant). They stay on the invite; they are just not who the
 * reminder is addressed to.
 *
 * Each speaker of the public DTC event (the host excluded) is mapped to a
 * guest email through structured records only:
 * - a name claim: a CRM contact or the guest intake naming that email, whose
 *   name is the speaker's name;
 * - for an event with exactly one guest speaker, a Card-level claim: the
 *   Card's own "Guest email" link or the guest intake email, or the sole
 *   guest email when the invite has only one, as long as no CRM contact
 *   names that address as somebody else.
 *
 * It fails closed: a speaker with no verified email or with several, an
 * address two speakers would share or that CRM ties to several people, all
 * block the reminder with what to fix.
 */
export interface SpeakerIdentity {
  short: string;
  name: string;
}

/** A structured record saying an address belongs to someone. */
export interface EmailClaim {
  email: string;
  /** The person the record names; absent for a Card-level claim with no name ("Guest email" link). */
  name?: string;
  source: 'guest intake' | 'CRM contact' | 'Card "Guest email" link';
}

export interface ResolvedSpeaker {
  short: string;
  name: string;
  email: string;
  /** The record(s) the mapping comes from. */
  source: string;
}

export type SpeakerResolution =
  | { ok: true; speakers: ResolvedSpeaker[]; otherAttendees: string[] }
  | { ok: false; problem: string; otherAttendees: string[] };

const SOLE_GUEST = 'the only guest on the private invite';
const FIX = 'record the speaker\'s address as the Card "Guest email" link (one speaker) or as a CRM contact named like the DTC speaker; other guests stay on the invite';

/** Lower case, no accents, single spaces. */
export function normalizeName(name: string): string {
  return name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** Same person by name: the full name, or the same first and last name. */
export function sameName(left: string, right: string): boolean {
  const a = normalizeName(left).split(' ').filter(Boolean);
  const b = normalizeName(right).split(' ').filter(Boolean);
  if (!a.length || !b.length) return false;
  if (a.join(' ') === b.join(' ')) return true;
  return a.length >= 2 && b.length >= 2 && a[0] === b[0] && a[a.length - 1] === b[b.length - 1];
}

/** Addresses of `mailto:` links, lower case. */
export function mailtoAddresses(url: string | undefined): string[] {
  const match = String(url || '').trim().match(/^mailto:([^?#]*)/i);
  if (!match) return [];
  return decodeURIComponent(match[1]).split(',').map((address) => address.trim().toLowerCase()).filter(Boolean);
}

export function resolveSpeakerRecipients(input: {
  speakers: SpeakerIdentity[];
  guests: string[];
  claims: EmailClaim[];
}): SpeakerResolution {
  const { speakers, guests } = input;
  const guestSet = new Set(guests);
  const claims = input.claims
    .map((claim) => ({ ...claim, email: claim.email.trim().toLowerCase(), name: claim.name?.trim() || undefined }))
    .filter((claim) => guestSet.has(claim.email));
  const fail = (problem: string): SpeakerResolution => ({ ok: false, problem, otherAttendees: guests });
  if (!guests.length) return fail('the Card has no guest email; add it with `dataops cards invite guests <card> --guests EMAIL`');
  if (!speakers.length) return fail('the DTC event lists no guest speaker; set the event speakers');

  // CRM is the register of who an address belongs to: distinct people on one address make it shared.
  const crmNames = new Map<string, string[]>();
  for (const claim of claims) {
    if (claim.source !== 'CRM contact' || !claim.name) continue;
    const names = crmNames.get(claim.email) || [];
    if (!names.some((name) => sameName(name, claim.name!))) names.push(claim.name);
    crmNames.set(claim.email, names);
  }
  const conflicts = (email: string, speaker: SpeakerIdentity) => {
    const names = crmNames.get(email) || [];
    return names.length > 0 && !names.some((name) => speaker.name && sameName(name, speaker.name));
  };

  const problems: string[] = [];
  const resolved: ResolvedSpeaker[] = [];
  for (const speaker of speakers) {
    const label = speaker.name || speaker.short;
    const candidates = new Map<string, Set<string>>();
    const add = (email: string, source: string) => candidates.set(email, (candidates.get(email) || new Set()).add(source));
    for (const claim of claims) {
      if (claim.name && speaker.name && sameName(claim.name, speaker.name)) add(claim.email, claim.source);
    }
    if (speakers.length === 1) {
      // The Card's own guest records speak for its only speaker.
      for (const claim of claims) {
        if (claim.source !== 'CRM contact' && !conflicts(claim.email, speaker)) add(claim.email, claim.source);
      }
      if (!candidates.size && guests.length === 1 && !conflicts(guests[0], speaker)) add(guests[0], SOLE_GUEST);
    }
    const emails = guests.filter((guest) => candidates.has(guest));
    if (emails.length === 0) {
      problems.push(`no verified email among the ${guests.length} guest email${guests.length === 1 ? '' : 's'} for DTC speaker ${label}; ${FIX}`);
      continue;
    }
    if (emails.length > 1) {
      problems.push(`DTC speaker ${label} matches several guest emails (${emails.join(', ')}); keep one verified address`);
      continue;
    }
    const [email] = emails;
    const owners = crmNames.get(email) || [];
    if (owners.length > 1) {
      problems.push(`${email} is shared by several CRM contacts (${[...owners].sort().join(', ')}), so it is not ${label}'s own address`);
      continue;
    }
    resolved.push({ short: speaker.short, name: speaker.name, email, source: [...candidates.get(email)!].join(' + ') });
  }
  const byEmail = new Map<string, string[]>();
  for (const speaker of resolved) byEmail.set(speaker.email, [...(byEmail.get(speaker.email) || []), speaker.name || speaker.short]);
  for (const [email, names] of byEmail) {
    if (names.length > 1) problems.push(`${email} is the address of several DTC speakers (${names.join(', ')}); each speaker needs their own`);
  }
  if (problems.length) return fail(problems.join('; '));
  const recipients = new Set(resolved.map((speaker) => speaker.email));
  return { ok: true, speakers: resolved, otherAttendees: guests.filter((guest) => !recipients.has(guest)) };
}

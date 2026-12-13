import { createHash } from "node:crypto";

export const subject = Object.freeze({ id: "fixture-person", email: "privacy-drill@example.invalid" });
export const sources = Object.freeze(["website", "relay"]);

export const otherCoverage = Object.freeze({
  dataops: { status: "unverified", detail: "No authoritative DataOps subject adapter is connected." },
  legacyCmp: { status: "unverified", detail: "Archived CMP requires archive and backup evidence from its custodian." },
  slackModerationArchive: { status: "unverified", detail: "DTC's archive of moderated public Slack messages and attachments requires verification by its custodian." },
  externalSlack: { status: "external", detail: "Slack workspace or provider requests require separate verified handling." },
  mailchimp: { status: "excluded", detail: "Mailchimp is excluded from this workflow." },
});

export function digest(value) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

export function fixture() {
  return {
    website: {
      accounts: [
        { ...subject, displayName: "Privacy Drill", secret: "fixture-credential" },
        { id: "fixture-other", email: "another-person@example.invalid", displayName: "Another Person" },
      ],
      registrations: [
        { id: "registration-fixture", accountId: subject.id, event: "Synthetic Workshop", otherPerson: "another-person@example.invalid" },
      ],
    },
    relay: {
      contacts: [{ ...subject, displayName: "Privacy Drill", deliveryDisabled: false }],
      subscriptionHistory: [{ id: "subscription-fixture", contactId: subject.id, subscribed: true }],
    },
  };
}

function matches(person) {
  // A collision on either identifier must be visible to the caller.
  return person.id === subject.id || person.email === subject.email;
}

export function inspect(db, source) {
  const people = source === "website" ? db.website.accounts : db.relay.contacts;
  const found = people.filter(matches);
  const related = source === "website"
    ? db.website.registrations.filter((row) => row.accountId === subject.id)
    : db.relay.subscriptionHistory.filter((row) => row.contactId === subject.id);
  if (found.length > 1 || found.some((person) => person.id !== subject.id || person.email !== subject.email)) {
    throw new Error("identity_collision");
  }
  if (!found.length && related.length) throw new Error("orphaned_relationship");
  return { people: found, related };
}

export function recipientProjection(source, { people, related }) {
  // Deliberate field projection. Never serialize source records here.
  const projected = people.map(({ email, displayName }) => ({ email, displayName }));
  if (source === "website") {
    return { accounts: projected, registrations: related.map(({ event }) => ({ event })) };
  }
  return { contacts: projected, subscriptionHistory: related.map(({ subscribed }) => ({ subscribed })) };
}

export function recoveryProjection(source, rows) {
  const people = rows.people.map(({ id, email, displayName }) => ({ id, email, displayName }));
  if (source === "website") {
    const related = rows.related.map(({ id, accountId, event }) => ({ id, accountId, event }));
    return { people, related };
  }
  // Recover the contact as delivery-disabled. Active subscription rows and
  // sending state never enter the recovery payload.
  return { people, related: [] };
}

export function removeSubject(db, source) {
  inspect(db, source);
  if (source === "website") {
    db.website.registrations = db.website.registrations.filter((row) => row.accountId !== subject.id);
    db.website.accounts = db.website.accounts.filter((row) => !matches(row));
  } else {
    db.relay.subscriptionHistory = db.relay.subscriptionHistory.filter((row) => row.contactId !== subject.id);
    db.relay.contacts = db.relay.contacts.filter((row) => !matches(row));
  }
}

export function verifyAbsent(db, source) {
  const rows = inspect(db, source);
  if (rows.people.length || rows.related.length) throw new Error("presence_after_erase");
}

export function restoreRestricted(db, archive) {
  // Validate both stores before committing anything.
  for (const source of sources) verifyAbsent(db, source);
  const { people, related } = archive.website;
  const newIds = new Set(related.map(({ id }) => id));
  const ownerIds = new Set(people.map(({ id }) => id));
  if (newIds.size !== related.length || related.some(({ accountId }) => !ownerIds.has(accountId))) {
    throw new Error("invalid_relationship");
  }
  if (db.website.registrations.some(({ id }) => newIds.has(id))) throw new Error("relationship_collision");

  db.website.accounts.push(...people);
  db.website.registrations.push(...related);
  db.relay.contacts.push(...archive.relay.people.map((person) => ({ ...person, deliveryDisabled: true })));
  if (db.relay.subscriptionHistory.some(({ contactId }) => contactId === subject.id)) {
    throw new Error("subscription_after_replay");
  }
}

export function reapplyOnRestoredCopy(db, verifiedSources) {
  for (const source of verifiedSources) {
    removeSubject(db, source);
    verifyAbsent(db, source);
  }
  return db;
}

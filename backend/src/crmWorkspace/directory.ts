import type { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { getCrmRecord, listCrmRecords, type CrmRecord } from '../db/sponsorCrm';
import { dealMoneyFacts } from '../sponsorFinance/ledger';
import { deriveMoney, realDate, relationshipTag } from '../sponsorCrm/model';
import { lastTouchOf } from '../sponsorCrm/coldContacts';
import { berlinToday } from './berlin';
import { cursorBinding, decodeCursor, encodeCursor, pageLimit } from './cursor';

export const DIRECTORY_RELATIONSHIPS = ['customer', 'talking', 'dormant', 'prospect'] as const;

export type CompanyFilters = {
  search?: string;
  relationship?: string;
  tag?: string;
  active: 'true' | 'false' | 'all';
  lastTouchAfter?: string;
  lastTouchBefore?: string;
  firstContactAfter?: string;
  firstContactBefore?: string;
  lastContactAfter?: string;
  lastContactBefore?: string;
  dnc?: 'true' | 'false';
  sort: 'name' | 'lastTouch';
  direction: 'asc' | 'desc';
};

export type PersonFilters = {
  search?: string;
  company?: string;
  tag?: string;
  primary?: 'true' | 'false';
  unlinked?: 'true' | 'false';
  active: 'true' | 'false' | 'all';
  firstContactAfter?: string;
  firstContactBefore?: string;
  lastContactAfter?: string;
  lastContactBefore?: string;
  dnc?: 'true' | 'false';
  noDeal?: 'true' | 'false';
  sort: 'name' | 'lastTouch' | 'lastContact';
  direction: 'asc' | 'desc';
};

const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const bad = (error: string) => ({ error });

function activeOf(record: CrmRecord): boolean {
  return !record.archivedAt;
}


function emailOf(contact: CrmRecord): string | undefined {
  const emails = Array.isArray(contact.emails) ? contact.emails.map(String) : [];
  return emails[0] || undefined;
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined;
}

export function resolveToday(query: Record<string, string | undefined>): { today: string } | { error: string } {
  if (query.today === undefined) return { today: berlinToday() };
  if (!realDate(query.today)) return bad('Invalid today date');
  return { today: query.today };
}

function parseActive(raw: string | undefined): CompanyFilters['active'] | null {
  if (raw === undefined || raw === 'true') return 'true';
  if (raw === 'false' || raw === 'all') return raw;
  return null;
}

function parseDay(raw: string | undefined, name: string): { day?: string } | { error: string } {
  if (raw === undefined) return {};
  if (!realDate(raw)) return bad(`Invalid ${name} date`);
  return { day: raw };
}

function parseDirection(query: Record<string, string | undefined>, sort: 'name' | 'lastTouch'):
  { direction: 'asc' | 'desc' } | { error: string } {
  // Direction executes: a saved view's {field, direction} applies exactly as stored.
  // Defaults preserve history: name/asc, lastTouch/desc.
  const fallback = sort === 'name' ? 'asc' : 'desc';
  const direction = query.direction === undefined ? fallback : query.direction;
  if (direction !== 'asc' && direction !== 'desc') return bad('direction must be asc or desc');
  return { direction };
}

function parsePersonDirection(query: Record<string, string | undefined>, sort: 'name' | 'lastTouch' | 'lastContact'):
  { direction: 'asc' | 'desc' } | { error: string } {
  const fallback = sort === 'name' ? 'asc' : 'desc';
  const direction = query.direction === undefined ? fallback : query.direction;
  if (direction !== 'asc' && direction !== 'desc') return bad('direction must be asc or desc');
  return { direction };
}

export function parseCompanyFilters(
  query: Record<string, string | undefined>,
): { filters: CompanyFilters } | { error: string } {
  const active = parseActive(query.active);
  if (!active) return bad('active must be true, false or all');
  if (query.relationship !== undefined && !(DIRECTORY_RELATIONSHIPS as readonly string[]).includes(query.relationship)) {
    return bad('relationship must be customer, talking, dormant or prospect');
  }
  const after = parseDay(query.lastTouchAfter, 'lastTouchAfter');
  if ('error' in after) return after;
  const before = parseDay(query.lastTouchBefore, 'lastTouchBefore');
  if ('error' in before) return before;
  const firstContactAfter = parseDay(query.firstContactAfter ?? query.first_contact_after, 'firstContactAfter');
  if ('error' in firstContactAfter) return firstContactAfter;
  const firstContactBefore = parseDay(query.firstContactBefore ?? query.first_contact_before, 'firstContactBefore');
  if ('error' in firstContactBefore) return firstContactBefore;
  const lastContactAfter = parseDay(query.lastContactAfter ?? query.last_contact_after, 'lastContactAfter');
  if ('error' in lastContactAfter) return lastContactAfter;
  const lastContactBefore = parseDay(query.lastContactBefore ?? query.last_contact_before, 'lastContactBefore');
  if ('error' in lastContactBefore) return lastContactBefore;
  if (query.dnc !== undefined && query.dnc !== 'true' && query.dnc !== 'false') return bad('dnc must be true or false');
  const sort = query.sort === undefined ? 'name' : query.sort;
  if (sort !== 'name' && sort !== 'lastTouch') return bad('sort must be name or lastTouch');
  const direction = parseDirection(query, sort);
  if ('error' in direction) return direction;
  return {
    filters: {
      ...(query.search ? { search: query.search } : {}),
      ...(query.relationship ? { relationship: query.relationship } : {}),
      ...(query.tag ? { tag: query.tag.trim() } : {}),
      active,
      ...(after.day ? { lastTouchAfter: after.day } : {}),
      ...(before.day ? { lastTouchBefore: before.day } : {}),
      ...(firstContactAfter.day ? { firstContactAfter: firstContactAfter.day } : {}),
      ...(firstContactBefore.day ? { firstContactBefore: firstContactBefore.day } : {}),
      ...(lastContactAfter.day ? { lastContactAfter: lastContactAfter.day } : {}),
      ...(lastContactBefore.day ? { lastContactBefore: lastContactBefore.day } : {}),
      ...(query.dnc ? { dnc: query.dnc as 'true' | 'false' } : {}),
      sort,
      direction: direction.direction,
    },
  };
}

export function parsePersonFilters(
  query: Record<string, string | undefined>,
): { filters: PersonFilters } | { error: string } {
  const active = parseActive(query.active);
  if (!active) return bad('active must be true, false or all');
  if (query.company !== undefined && !ID.test(query.company)) return bad('Invalid company filter');
  for (const name of ['primary', 'unlinked', 'dnc', 'noDeal'] as const) {
    if (query[name] !== undefined && query[name] !== 'true' && query[name] !== 'false') {
      return bad(`${name} must be true or false`);
    }
  }
  const firstContactAfter = parseDay(query.firstContactAfter ?? query.first_contact_after, 'firstContactAfter');
  if ('error' in firstContactAfter) return firstContactAfter;
  const firstContactBefore = parseDay(query.firstContactBefore ?? query.first_contact_before, 'firstContactBefore');
  if ('error' in firstContactBefore) return firstContactBefore;
  const lastContactAfter = parseDay(query.lastContactAfter ?? query.last_contact_after, 'lastContactAfter');
  if ('error' in lastContactAfter) return lastContactAfter;
  const lastContactBefore = parseDay(query.lastContactBefore ?? query.last_contact_before, 'lastContactBefore');
  if ('error' in lastContactBefore) return lastContactBefore;
  const sort = query.sort === undefined ? 'name' : query.sort;
  if (sort !== 'name' && sort !== 'lastTouch' && sort !== 'lastContact') return bad('sort must be name, lastTouch or lastContact');
  const direction = parsePersonDirection(query, sort);
  if ('error' in direction) return direction;
  return {
    filters: {
      ...(query.search ? { search: query.search } : {}),
      ...(query.company ? { company: query.company } : {}),
      ...(query.tag ? { tag: query.tag.trim() } : {}),
      ...(query.primary ? { primary: query.primary as 'true' | 'false' } : {}),
      ...(query.unlinked ? { unlinked: query.unlinked as 'true' | 'false' } : {}),
      ...(firstContactAfter.day ? { firstContactAfter: firstContactAfter.day } : {}),
      ...(firstContactBefore.day ? { firstContactBefore: firstContactBefore.day } : {}),
      ...(lastContactAfter.day ? { lastContactAfter: lastContactAfter.day } : {}),
      ...(lastContactBefore.day ? { lastContactBefore: lastContactBefore.day } : {}),
      ...(query.dnc ? { dnc: query.dnc as 'true' | 'false' } : {}),
      ...(query.noDeal ? { noDeal: query.noDeal as 'true' | 'false' } : {}),
      active,
      sort,
      direction: direction.direction,
    },
  };
}

export type CompanyItem = {
  id: string;
  displayName: string;
  domain?: string;
  tags?: string[];
  relationship: string;
  active: boolean;
  primaryPerson: { id: string; name: string; email?: string } | null;
  lastTouch: string | null;
  lastInboundAt?: string;
  lastOutboundAt?: string;
  first_contact_at?: string;
  last_contact_at?: string;
  follow_up_at?: string;
  follow_up_status?: string;
  follow_up_note?: string;
  openDealCount: number;
  doNotContact?: boolean;
  version: number;
  updatedAt: string;
};

export type PersonItem = {
  id: string;
  organizationId?: string;
  companyName: string | null;
  name: string;
  emails: string[];
  tags?: string[];
  primary: boolean;
  role?: string;
  linkedin?: string;
  telegram?: string;
  phone?: string;
  lastTouch: string | null;
  lastInboundAt?: string;
  lastOutboundAt?: string;
  lastContactedAt?: string;
  first_contact_at?: string;
  last_contact_at?: string;
  follow_up_at?: string;
  follow_up_status?: string;
  follow_up_note?: string;
  doNotContact?: boolean;
  lastSender?: 'us' | 'them';
  lastMessageState?: string;
  active: boolean;
  version: number;
  updatedAt: string;
};

function touchDay(record: CrmRecord): string | null {
  const touch = lastTouchOf(record);
  return touch ? touch.slice(0, 10) : null;
}

/** Null last touch is infinitely old: satisfies lastTouchBefore, never lastTouchAfter. */
function passesTouchWindow(day: string | null, filters: { lastTouchAfter?: string; lastTouchBefore?: string }): boolean {
  if (filters.lastTouchAfter && (day === null || day < filters.lastTouchAfter)) return false;
  if (filters.lastTouchBefore && day !== null && day > filters.lastTouchBefore) return false;
  return true;
}

function passesContactWindow(day: string | null, filters: { after?: string; before?: string }): boolean {
  if (filters.after && (!day || day < filters.after)) return false;
  if (filters.before && (!day || day > filters.before)) return false;
  return true;
}

type CompanyContext = {
  dealsByOrg: Map<string, CrmRecord[]>;
  primaryByOrg: Map<string, CrmRecord>;
  today: string;
};

function companyRow(org: CrmRecord, ctx: CompanyContext): CompanyItem {
  const orgDeals = ctx.dealsByOrg.get(org.id) || [];
  const primary = ctx.primaryByOrg.get(org.id);
  return {
    id: org.id,
    displayName: String(org.displayName || ''),
    ...(org.domain ? { domain: String(org.domain) } : {}),
    ...(Array.isArray(org.tags) && org.tags.length ? { tags: org.tags.map(String) } : {}),
    relationship: relationshipTag(org, orgDeals, ctx.today),
    active: activeOf(org),
    ...(typeof org.doNotContact === 'boolean' ? { doNotContact: org.doNotContact } : {}),
    primaryPerson: primary
      ? { id: primary.id, name: String(primary.name || ''), ...(emailOf(primary) ? { email: emailOf(primary)! } : {}) }
      : null,
    lastTouch: lastTouchOf(org),
    ...(typeof org.lastInboundAt === 'string' ? { lastInboundAt: org.lastInboundAt } : {}),
    ...(typeof org.lastOutboundAt === 'string' ? { lastOutboundAt: org.lastOutboundAt } : {}),
    ...(typeof org.first_contact_at === 'string' ? { first_contact_at: org.first_contact_at } : {}),
    ...(typeof org.last_contact_at === 'string' ? { last_contact_at: org.last_contact_at } : {}),
    ...(typeof org.follow_up_at === 'string' ? { follow_up_at: org.follow_up_at } : {}),
    ...(typeof org.follow_up_status === 'string' ? { follow_up_status: org.follow_up_status } : {}),
    ...(typeof org.follow_up_note === 'string' && org.follow_up_note ? { follow_up_note: org.follow_up_note } : {}),
    openDealCount: orgDeals.filter((deal) => deal.status === 'open' && !deal.archivedAt).length,
    version: org.version,
    updatedAt: String(org.updatedAt),
  };
}

async function companyContext(
  client: DynamoDBDocumentClient,
  today: string,
): Promise<CompanyContext & { organizations: CrmRecord[] }> {
  const [organizations, contacts, deals, deliverables] = await Promise.all([
    listCrmRecords(client, 'organization'),
    listCrmRecords(client, 'contact'),
    listCrmRecords(client, 'deal'),
    listCrmRecords(client, 'deliverable'),
  ]);
  const facts = await dealMoneyFacts(client, today, { organizations, deals, deliverables });
  const dealsByOrg = new Map<string, CrmRecord[]>();
  for (const deal of deals) {
    const orgId = String(deal.organizationId || '');
    dealsByOrg.set(orgId, [...(dealsByOrg.get(orgId) || []), { ...deal, money: deriveMoney(facts.get(deal.id)) }]);
  }
  return { dealsByOrg, primaryByOrg: primaryIndex(contacts), today, organizations };
}

function primaryIndex(contacts: CrmRecord[]): Map<string, CrmRecord> {
  const primaryByOrg = new Map<string, CrmRecord>();
  for (const contact of contacts) {
    // Defensive: ordinary archive clears primary, but never surface an archived person as primary.
    if (contact.archivedAt) continue;
    if (contact.primary && contact.organizationId && !primaryByOrg.has(String(contact.organizationId))) {
      primaryByOrg.set(String(contact.organizationId), contact);
    }
  }
  return primaryByOrg;
}

function applyCompanyDirection(items: CompanyItem[], filters: CompanyFilters): void {
  items.sort((a, b) => {
    const ascending =
      filters.sort === 'name'
        ? a.displayName.localeCompare(b.displayName, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id)
        : String(a.lastTouch || '').localeCompare(String(b.lastTouch || '')) || a.id.localeCompare(b.id);
    return filters.direction === 'desc' ? -ascending : ascending;
  });
}

function pageItems<T>(items: T[], offset: number, limit: number, binding: string) {
  const total = items.length;
  return {
    items: items.slice(offset, offset + limit),
    total,
    nextCursor: offset + limit < total ? encodeCursor(binding, offset + limit) : null,
  };
}

export async function listCompanies(
  client: DynamoDBDocumentClient,
  query: Record<string, string | undefined>,
): Promise<{ status: number; body: unknown }> {
  const parsed = parseCompanyFilters(query);
  if ('error' in parsed) return { status: 400, body: { error: parsed.error } };
  const { filters } = parsed;
  const today = resolveToday(query);
  if ('error' in today) return { status: 400, body: { error: today.error } };
  const limit = pageLimit(query.limit);
  if ('error' in limit) return { status: 400, body: { error: limit.error } };
  // The cursor binds the effective today: relationship membership depends on it.
  const binding = cursorBinding(['companies', filters, today.today]);
  let offset = 0;
  if (query.cursor !== undefined) {
    const cursor = decodeCursor(binding, query.cursor);
    if ('error' in cursor) return { status: 400, body: { error: cursor.error } };
    offset = cursor.offset;
  }

  const ctx = await companyContext(client, today.today);
  const q = (filters.search || '').toLowerCase();
  const items: CompanyItem[] = [];
  for (const org of ctx.organizations) {
    if (filters.active !== 'all' && activeOf(org) !== (filters.active === 'true')) continue;
    if (filters.tag && (!Array.isArray(org.tags) || !org.tags.map(String).includes(filters.tag))) continue;
    if (q && ![org.displayName, org.domain].some((value) => String(value || '').toLowerCase().includes(q))) continue;
    const row = companyRow(org, ctx);
    if (filters.relationship && row.relationship !== filters.relationship) continue;
    if (!passesTouchWindow(touchDay(org), filters)) continue;
    const firstContact = org.first_contact_at ? String(org.first_contact_at).slice(0, 10) : null;
    const lastContact = org.last_contact_at ? String(org.last_contact_at).slice(0, 10) : null;
    if (!passesContactWindow(firstContact, { after: filters.firstContactAfter, before: filters.firstContactBefore })) continue;
    if (!passesContactWindow(lastContact, { after: filters.lastContactAfter, before: filters.lastContactBefore })) continue;
    const isDnc = Boolean(org.doNotContact || (Array.isArray(org.tags) && org.tags.map(String).includes('do-not-contact')));
    if (filters.dnc === 'true' && !isDnc) continue;
    if (filters.dnc === 'false' && isDnc) continue;
    items.push(row);
  }
  applyCompanyDirection(items, filters);
  return { status: 200, body: pageItems(items, offset, limit.limit, binding) };
}

/**
 * Cheap lazy-record summary: direct Get plus the same snapshot-derived row as
 * the list (no added scans beyond the request's shared snapshot), plus the
 * existing operator notes summary. Never nested deals/finance/mail/contacts.
 */
/**
 * Pure single-record summary for lazy record shells: exactly one direct Get,
 * no snapshot/list/scan reads of any kind (the request snapshot is cold-scan
 * backed, not a free cache). Optional cross-record metadata (primary person,
 * open deal count, relationship) is omitted rather than synthesized — take it
 * from the directory list rows, which already pay for the shared read.
 */
export type CompanySummary = {
  id: string;
  displayName: string;
  domain?: string;
  tags?: string[];
  active: boolean;
  doNotContact?: boolean;
  lastTouch: string | null;
  lastInboundAt?: string;
  lastOutboundAt?: string;
  first_contact_at?: string;
  last_contact_at?: string;
  follow_up_at?: string;
  follow_up_status?: string;
  follow_up_note?: string;
  version: number;
  updatedAt: string;
  notes?: string;
};

export type DomainClaimOrganization = Pick<CompanySummary, 'id' | 'displayName' | 'domain' | 'active'>;

/** Who stands behind a company domain. */
export type DomainClaim = {
  domain: string;
  /** The exclusive `DOMAIN#` row: what refuses a second company. Null when nothing has claimed the domain. */
  claim: {
    organizationId: string;
    /** Null when the claiming organization's row is gone: a stale claim. */
    organization: DomainClaimOrganization | null;
    stale: boolean;
  } | null;
  /** Directory organizations whose stored domain is this domain. */
  organizations: DomainClaimOrganization[];
};

function claimOrganization(org: CrmRecord): DomainClaimOrganization {
  return {
    id: org.id,
    displayName: String(org.displayName || ''),
    ...(org.domain ? { domain: String(org.domain) } : {}),
    active: activeOf(org),
  };
}

/**
 * The claim is read directly, and its organization with it, whether or not
 * that row is currently in the directory list: a company that cannot be found
 * is exactly when its holder has to be nameable. The directory rows carrying
 * the domain come alongside, so a claim and a listing that disagree are
 * visible instead of reading as a free domain.
 */
export async function getDomainClaim(client: DynamoDBDocumentClient, domain: string): Promise<DomainClaim> {
  const [lock, organizations] = await Promise.all([
    getCrmRecord(client, 'domain', domain),
    listCrmRecords(client, 'organization'),
  ]);
  let claim: DomainClaim['claim'] = null;
  const organizationId = String((lock as Record<string, unknown> | null)?.organizationId || '');
  if (organizationId) {
    const organization = await getCrmRecord(client, 'organization', organizationId);
    claim = { organizationId, organization: organization ? claimOrganization(organization) : null, stale: !organization };
  }
  return {
    domain,
    claim,
    organizations: organizations
      .filter((org) => String(org.domain || '').toLowerCase() === domain)
      .map(claimOrganization),
  };
}

export async function getCompanySummary(
  client: DynamoDBDocumentClient,
  id: string,
): Promise<{ status: number; body: unknown }> {
  const org = await getCrmRecord(client, 'organization', id);
  if (!org) return { status: 404, body: { error: 'Not found' } };
  const summary: CompanySummary = {
    id: org.id,
    displayName: String(org.displayName || ''),
    ...(org.domain ? { domain: String(org.domain) } : {}),
    ...(Array.isArray(org.tags) && org.tags.length ? { tags: org.tags.map(String) } : {}),
    active: activeOf(org),
    ...(typeof org.doNotContact === 'boolean' ? { doNotContact: org.doNotContact } : {}),
    lastTouch: lastTouchOf(org),
    ...(typeof org.lastInboundAt === 'string' ? { lastInboundAt: org.lastInboundAt } : {}),
    ...(typeof org.lastOutboundAt === 'string' ? { lastOutboundAt: org.lastOutboundAt } : {}),
    ...(typeof org.first_contact_at === 'string' ? { first_contact_at: org.first_contact_at } : {}),
    ...(typeof org.last_contact_at === 'string' ? { last_contact_at: org.last_contact_at } : {}),
    ...(typeof org.follow_up_at === 'string' ? { follow_up_at: org.follow_up_at } : {}),
    ...(typeof org.follow_up_status === 'string' ? { follow_up_status: org.follow_up_status } : {}),
    ...(typeof org.follow_up_note === 'string' && org.follow_up_note ? { follow_up_note: org.follow_up_note } : {}),
    version: org.version,
    updatedAt: String(org.updatedAt),
    ...(typeof org.notes === 'string' && org.notes ? { notes: org.notes } : {}),
  };
  return { status: 200, body: summary };
}

export async function listPeople(
  client: DynamoDBDocumentClient,
  query: Record<string, string | undefined>,
): Promise<{ status: number; body: unknown }> {
  const parsed = parsePersonFilters(query);
  if ('error' in parsed) return { status: 400, body: { error: parsed.error } };
  const { filters } = parsed;
  const limit = pageLimit(query.limit);
  if ('error' in limit) return { status: 400, body: { error: limit.error } };
  const binding = cursorBinding(['people', filters]);
  let offset = 0;
  if (query.cursor !== undefined) {
    const cursor = decodeCursor(binding, query.cursor);
    if ('error' in cursor) return { status: 400, body: { error: cursor.error } };
    offset = cursor.offset;
  }

  const [organizations, contacts, deals] = await Promise.all([
    listCrmRecords(client, 'organization'),
    listCrmRecords(client, 'contact'),
    listCrmRecords(client, 'deal'),
  ]);
  const orgById = new Map(organizations.map((org) => [org.id, org]));
  const dealsByOrg = new Map<string, CrmRecord[]>();
  for (const deal of deals) {
    if (deal.archivedAt) continue;
    const orgId = String(deal.organizationId || '');
    if (orgId) {
      dealsByOrg.set(orgId, [...(dealsByOrg.get(orgId) || []), deal]);
    }
  }
  const q = (filters.search || '').toLowerCase();
  const items: PersonItem[] = [];
  for (const contact of contacts) {
    if (filters.active !== 'all' && activeOf(contact) !== (filters.active === 'true')) continue;
    if (filters.company && String(contact.organizationId || '') !== filters.company) continue;
    if (filters.primary && String(!!contact.primary) !== filters.primary) continue;
    if (filters.tag && (!Array.isArray(contact.tags) || !contact.tags.map(String).includes(filters.tag))) continue;
    const org = contact.organizationId ? orgById.get(String(contact.organizationId)) : undefined;
    const linked = !!org;
    if (filters.unlinked === 'true' && linked) continue;
    if (filters.unlinked === 'false' && !linked) continue;
    const firstContact = contact.first_contact_at ? String(contact.first_contact_at).slice(0, 10) : null;
    const lastContact = contact.last_contact_at ? String(contact.last_contact_at).slice(0, 10) : null;
    if (!passesContactWindow(firstContact, { after: filters.firstContactAfter, before: filters.firstContactBefore })) continue;
    if (!passesContactWindow(lastContact, { after: filters.lastContactAfter, before: filters.lastContactBefore })) continue;
    const isDnc = Boolean(
      contact.doNotContact ||
      (Array.isArray(contact.tags) && contact.tags.map(String).includes('do-not-contact')) ||
      org?.doNotContact ||
      (Array.isArray(org?.tags) && org.tags.map(String).includes('do-not-contact'))
    );
    if (filters.dnc === 'true' && !isDnc) continue;
    if (filters.dnc === 'false' && isDnc) continue;
    const orgDeals = contact.organizationId ? dealsByOrg.get(String(contact.organizationId)) || [] : [];
    const hasDeal = orgDeals.length > 0;
    if (filters.noDeal === 'true' && hasDeal) continue;
    if (filters.noDeal === 'false' && !hasDeal) continue;
    const companyName = org ? String(org.displayName || '') : null;
    if (
      q &&
      ![contact.name, companyName, ...(Array.isArray(contact.emails) ? contact.emails.map(String) : [])].some((value) =>
        String(value || '').toLowerCase().includes(q),
      )
    ) {
      continue;
    }
    const lastIn = typeof contact.lastInboundAt === 'string' ? contact.lastInboundAt : '';
    const lastOut = typeof contact.lastOutboundAt === 'string' ? contact.lastOutboundAt : '';
    const lastSender = lastIn && lastOut ? (lastOut >= lastIn ? 'us' : 'them') : lastOut ? 'us' : lastIn ? 'them' : undefined;
    items.push({
      id: contact.id,
      ...(contact.organizationId ? { organizationId: String(contact.organizationId) } : {}),
      companyName,
      name: String(contact.name || ''),
      emails: Array.isArray(contact.emails) ? contact.emails.map(String) : [],
      ...(Array.isArray(contact.tags) && contact.tags.length ? { tags: contact.tags.map(String) } : {}),
      primary: !!contact.primary,
      ...(optionalText(contact.role) ? { role: optionalText(contact.role)! } : {}),
      ...(optionalText(contact.linkedin) ? { linkedin: optionalText(contact.linkedin)! } : {}),
      ...(optionalText(contact.telegram) ? { telegram: optionalText(contact.telegram)! } : {}),
      // Echoed only when stored, never modified here (A owns contact writes).
      ...(optionalText(contact.phone) ? { phone: optionalText(contact.phone)! } : {}),
      lastTouch: lastTouchOf(contact),
      ...(typeof contact.lastInboundAt === 'string' ? { lastInboundAt: contact.lastInboundAt } : {}),
      ...(typeof contact.lastOutboundAt === 'string' ? { lastOutboundAt: contact.lastOutboundAt } : {}),
      ...(typeof contact.lastContactedAt === 'string' ? { lastContactedAt: contact.lastContactedAt } : {}),
      ...(typeof contact.first_contact_at === 'string' ? { first_contact_at: contact.first_contact_at } : {}),
      ...(typeof contact.last_contact_at === 'string' ? { last_contact_at: contact.last_contact_at } : {}),
      ...(typeof contact.follow_up_at === 'string' ? { follow_up_at: contact.follow_up_at } : {}),
      ...(typeof contact.follow_up_status === 'string' ? { follow_up_status: contact.follow_up_status } : {}),
      ...(typeof contact.follow_up_note === 'string' && contact.follow_up_note ? { follow_up_note: contact.follow_up_note } : {}),
      ...(typeof contact.doNotContact === 'boolean' ? { doNotContact: contact.doNotContact } : {}),
      ...(lastSender ? { lastSender, lastMessageState: lastSender } : {}),
      active: activeOf(contact),
      version: contact.version,
      updatedAt: String(contact.updatedAt),
    });
  }
  items.sort((a, b) => {
    const ascending =
      filters.sort === 'name'
        ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id)
        : filters.sort === 'lastContact'
          ? String(a.last_contact_at || '').localeCompare(String(b.last_contact_at || '')) || a.id.localeCompare(b.id)
          : String(a.lastTouch || '').localeCompare(String(b.lastTouch || '')) || a.id.localeCompare(b.id);
    return filters.direction === 'desc' ? -ascending : ascending;
  });
  return { status: 200, body: pageItems(items, offset, limit.limit, binding) };
}

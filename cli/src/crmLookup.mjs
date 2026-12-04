import { ApiError } from "./api.mjs";
import { UsageError } from "./errors.mjs";
import { berlinToday, enc, isoDate } from "./format.mjs";

// Free-mail domains carry no company signal: a gmail.com sender cannot be
// matched to an organization by domain.
const GENERIC_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com",
  "msn.com", "icloud.com", "me.com", "mac.com", "aol.com", "proton.me",
  "protonmail.com", "web.de", "mail.com", "fastmail.com", "hey.com",
  "t-online.de", "mail.ru", "qq.com", "163.com",
]);
const GENERIC_DOMAIN_PREFIXES = ["yahoo", "gmx", "yandex"];

export function isGenericDomain(domain) {
  const value = String(domain || "").toLowerCase();
  if (!value || GENERIC_DOMAINS.has(value)) return true;
  return GENERIC_DOMAIN_PREFIXES.some((prefix) => value === prefix || value.startsWith(`${prefix}.`));
}

export function domainOf(email) {
  const at = String(email || "").lastIndexOf("@");
  return at === -1 ? "" : String(email).slice(at + 1).toLowerCase();
}

/** Follow a directory/pipeline list endpoint until exhausted (bounded). */
async function paged(api, route, query, maxPages = 5) {
  const items = [];
  let cursor;
  for (let page = 0; page < maxPages; page += 1) {
    const result = await api.get(route, { query: { ...query, limit: "100", ...(cursor ? { cursor } : {}) } });
    items.push(...(result?.items || []));
    cursor = result?.nextCursor;
    if (!cursor) break;
  }
  return items;
}

async function notesForDeal(api, dealId) {
  try {
    const result = await api.get(`/api/sponsor-crm/notes/deal/${enc(dealId)}`, { query: { limit: "5" } });
    return result?.items || [];
  } catch (error) {
    // Archived deals refuse note listings; a lookup should still succeed.
    if (error instanceof ApiError && (error.status === 404 || error.status === 422)) return [];
    throw error;
  }
}

/** One company, read by id: a direct read, so it works for a company no directory list returns. */
async function companySummary(api, id) {
  return api.get(`/api/sponsor-crm/directory/companies/${enc(id)}`).catch((error) => {
    if (error instanceof ApiError && error.status === 404) return null;
    throw error;
  });
}

/**
 * Who stands behind a domain. The exclusive claim is authoritative, so its
 * company is the holder even when no directory list returns it; a stale claim
 * (its company is gone) holds nothing. The directory rows carrying the domain
 * are reported next to it, and a domain with several companies behind it
 * refuses to pick one.
 */
async function resolveDomainClaim(api, senderDomain) {
  const claim = await api.get(`/api/sponsor-crm/directory/domain/${enc(senderDomain)}`);
  const claimed = claim?.claim && !claim.claim.stale ? claim.claim.organization : null;
  const carried = Array.isArray(claim?.organizations) ? claim.organizations : [];
  const holders = [...new Map([claimed, ...carried].filter(Boolean).map((org) => [org.id, org])).values()];
  const conflict = holders.length > 1;
  const picked = claimed || holders[0] || null;
  const summary = picked && !conflict ? await companySummary(api, picked.id) : null;
  let holder = null;
  if (picked && !conflict) holder = summary ? { ...picked, ...summary } : picked;
  return {
    holder,
    report: {
      domain: senderDomain,
      claimed: Boolean(claim?.claim),
      stale: Boolean(claim?.claim?.stale),
      claimantId: claim?.claim?.organizationId || null,
      conflict,
      holders: holders.map((org) => ({ id: org.id, name: org.displayName || "" })),
    },
  };
}

/**
 * Exact email match first (case-insensitive over people emails), then the
 * sender domain through its exclusive claim (generic domains skipped).
 * People on the same deal come along as the organization's contacts.
 */
export async function resolveMatch(api, { email, domain } = {}) {
  let people = [];
  let organization = null;
  let matchedVia = null;

  if (email) {
    const found = await paged(api, "/api/sponsor-crm/directory/people", { search: email, active: "all" });
    const needle = String(email).toLowerCase();
    people = found
      .filter((person) => (person.emails || []).some((address) => String(address).toLowerCase() === needle))
      .map((person) => ({ ...person, matched: true }));
    if (people.length) {
      matchedVia = "email";
      const organizationId = people.find((person) => person.organizationId)?.organizationId;
      if (organizationId) {
        organization = await companySummary(api, organizationId);
        const colleagues = await paged(api, "/api/sponsor-crm/directory/people", { company: organizationId, active: "all" });
        const seen = new Set(people.map((person) => person.id));
        for (const contact of colleagues) if (!seen.has(contact.id)) people.push({ ...contact, matched: false });
      }
    }
  }

  const senderDomain = domain ? String(domain).toLowerCase() : domainOf(email);
  let domainClaim = null;
  if (!people.length && senderDomain && !isGenericDomain(senderDomain)) {
    const claim = await resolveDomainClaim(api, senderDomain);
    domainClaim = claim.report;
    if (claim.holder) {
      organization = claim.holder;
      matchedVia = "domain";
      people = (await paged(api, "/api/sponsor-crm/directory/people", { company: organization.id, active: "all" }))
        .map((person) => ({ ...person, matched: false }));
    }
  }

  return { people, organization, matchedVia, domain: senderDomain || null, domainClaim };
}

async function dealRows(api, organizationId) {
  return paged(api, "/api/sponsor-crm/pipeline", { organizationId, view: "all" }, 10);
}

function publicOrg(organization) {
  return {
    id: organization.id,
    name: organization.displayName || organization.name || "",
    ...(organization.domain ? { domain: organization.domain } : {}),
    ...(organization.relationship ? { relationship: organization.relationship } : {}),
    ...(Array.isArray(organization.tags) && organization.tags.length ? { tags: organization.tags } : {}),
    ...(organization.first_contact_at ? { first_contact_at: organization.first_contact_at } : {}),
    ...(organization.last_contact_at ? { last_contact_at: organization.last_contact_at } : {}),
    ...(organization.doNotContact !== undefined ? { doNotContact: organization.doNotContact } : {}),
  };
}

function publicPerson(person) {
  return {
    id: person.id,
    name: person.name || "",
    emails: person.emails || [],
    ...(person.role ? { role: person.role } : {}),
    primary: !!person.primary,
    ...(person.companyName ? { companyName: person.companyName } : {}),
    matched: !!person.matched,
    ...(Array.isArray(person.tags) && person.tags.length ? { tags: person.tags } : {}),
    ...(person.first_contact_at ? { first_contact_at: person.first_contact_at } : {}),
    ...(person.last_contact_at ? { last_contact_at: person.last_contact_at } : {}),
    ...(person.doNotContact !== undefined ? { doNotContact: person.doNotContact } : {}),
  };
}

function publicDeal(row, notes) {
  const task = row.nextTask;
  return {
    id: row.id,
    title: row.title || "",
    stage: row.stage || "",
    status: row.status || "",
    money: row.money || "none",
    fulfillment: row.fulfillment || "none",
    amountEur: row.amountEur ?? null,
    nextTask: task ? {
      description: task.description ?? null,
      date: task.date ?? null,
      status: task.status ?? null,
      deferred: !!task.deferred,
      assigneeId: task.assigneeId ?? null,
    } : null,
    replyReview: !!row.replyReview,
    ...(row.lastContacted ? { lastContacted: row.lastContacted } : {}),
    notes,
  };
}

/**
 * One deal's verdict against today. A waiting/deferred marker is the
 * operator's explicit "return later" and outranks everything — including a
 * closed stage (delivered + not-yet-invoiced deals stage as closed while the
 * billing task still pends). The revisit date itself counts as waiting; once
 * it passes the marker is overdue and the deal needs attention.
 */
function dealDecision(deal, today) {
  const closed = ["closed", "lost"].includes(deal.stage);
  const task = deal.nextTask;
  const date = task?.date ? String(task.date).slice(0, 10) : null;
  const marked = task && (task.status === "waiting" || task.deferred === true);
  if (marked && date && date >= today) {
    return { state: "waiting", until: date, reason: `${task.deferred ? "deferred" : "waiting"}: ${task.description || "return later"} (revisit ${date})` };
  }
  if (closed && !marked) return { state: "skip", reason: "closed or lost" };
  if (deal.replyReview) return { state: "proceed", reason: "inbound reply may be needed" };
  if (!task || !date) return { state: "proceed", reason: task ? "next action has no date" : "no dated next action" };
  if (marked) return { state: "proceed", reason: `waiting overdue since ${date}: ${task.description || "return later"}` };
  if (date >= today) return { state: "waiting", until: date, reason: `scheduled: ${task.description || "next action"} (due ${date})` };
  return { state: "proceed", reason: `next action due ${date}` };
}

export function decide({ people, organization, deals, domainClaim }, today) {
  const isDnc = Boolean(
    organization?.doNotContact ||
    (Array.isArray(organization?.tags) && organization.tags.includes('do-not-contact')) ||
    people.some((p) => p.doNotContact || (Array.isArray(p.tags) && p.tags.includes('do-not-contact')))
  );
  if (isDnc) {
    return { action: "skip", until: null, reason: "do-not-contact" };
  }
  if (!people.length && !organization) {
    if (domainClaim?.stale && !domainClaim.holders.length) {
      return { action: "no_match", until: null, reason: `domain ${domainClaim.domain} is claimed by organization ${domainClaim.claimantId}, which no longer exists (stale claim)` };
    }
    if (domainClaim?.conflict) {
      const names = domainClaim.holders.map((org) => `${org.name || org.id} (${org.id})`).join(", ");
      return { action: "no_match", until: null, reason: `several CRM companies stand behind domain ${domainClaim.domain}: ${names}; resolve the duplicate first` };
    }
    return { action: "no_match", until: null, reason: "no person or organization matches this address" };
  }
  if (!deals.length) {
    return {
      action: "proceed",
      until: null,
      reason: organization ? "no CRM deals; treat as new outreach" : "matched person has no linked organization or deals",
    };
  }
  const judged = deals.map((deal) => ({ deal, ...dealDecision(deal, today) }));
  const proceed = judged.find((entry) => entry.state === "proceed");
  if (proceed) {
    return { action: "proceed", until: null, reason: `${proceed.deal.title || proceed.deal.id}: ${proceed.reason}` };
  }
  const waits = judged.filter((entry) => entry.state === "waiting");
  if (waits.length) {
    return {
      action: "waiting",
      until: waits.map((entry) => entry.until).sort()[0] || null,
      reason: waits[0].reason,
    };
  }
  return { action: "skip", until: null, reason: "all deals closed or lost" };
}

export async function runLookup(api, { email, domain } = {}) {
  const match = await resolveMatch(api, { email, domain });
  const rows = match.organization ? await dealRows(api, match.organization.id) : [];
  const deals = [];
  for (const row of rows) deals.push(publicDeal(row, await notesForDeal(api, row.id)));
  return {
    query: { ...(email ? { email } : {}), ...(domain ? { domain } : {}) },
    matchedVia: match.matchedVia,
    domain: match.domain,
    domainClaim: match.domainClaim,
    organization: match.organization ? publicOrg(match.organization) : null,
    people: match.people.map(publicPerson),
    deals,
    decision: decide({ people: match.people, organization: match.organization, deals, domainClaim: match.domainClaim }, berlinToday()),
  };
}

/**
 * Mark the matched deal "wait, revisit later" using the existing CRM model:
 * every open Task on the deal goes `waiting` with a follow-up date (so a stale
 * due task cannot shadow the marker); a deal without open Tasks gets one
 * waiting Task created against it.
 */
export async function runSetWait(api, { email, domain, until, reason, dealId } = {}) {
  const followUpAt = isoDate(until, "until");
  if (!followUpAt) throw new UsageError("--set-wait needs --until YYYY-MM-DD (or a relative date like +14d).");
  const trimmedReason = String(reason || "").trim();
  if (!trimmedReason) throw new UsageError("--set-wait needs --reason TEXT.");
  const waitingFor = trimmedReason.length > 160 ? `${trimmedReason.slice(0, 157)}...` : trimmedReason;

  const match = await resolveMatch(api, { email, domain });
  if (!match.organization && !match.people.length) {
    throw new ApiError(404, { error: "no CRM match for this address; nothing to mark waiting" }, "/api/sponsor-crm/directory/people");
  }
  if (!match.organization) {
    throw new UsageError("The matched people have no linked organization; --set-wait marks a deal, and there is none to pick.");
  }

  const orgLabel = match.organization.displayName || match.organization.name || match.organization.id;
  const rows = await dealRows(api, match.organization.id);
  let target;
  if (dealId) {
    target = rows.find((row) => row.id === dealId);
    if (!target) {
      throw new UsageError(`Deal ${dealId} does not belong to ${orgLabel}. Deals: ${rows.map((row) => row.id).join(", ") || "none"}.`);
    }
  } else {
    const active = rows.filter((row) => !["closed", "lost"].includes(row.stage));
    if (active.length === 0) {
      throw new UsageError(`${orgLabel} has no active deals. Deals: ${rows.map((row) => row.id).join(", ") || "none"}.`);
    }
    if (active.length > 1) {
      throw new UsageError(`${orgLabel} has several active deals (${active.map((row) => `${row.id} ${row.title || ""}`.trim()).join("; ")}); pass --deal-id.`);
    }
    target = active[0];
  }

  const deal = await api.get(`/api/sponsor-crm/deals/${enc(target.id)}`);
  const openTasks = Array.isArray(deal?.openTasks) ? deal.openTasks : [];
  const marked = [];
  for (const task of openTasks) {
    await api.post(`/api/tasks/${enc(task.id)}/actions/mark-waiting`, { waitingFor, followUpAt, channel: "other" });
    marked.push(task.id);
  }
  let createdTaskId = null;
  if (!openTasks.length) {
    const created = await api.post("/api/tasks", {
      description: `Waiting: ${trimmedReason}`,
      date: berlinToday(),
      status: "waiting",
      waitingFor,
      followUpAt,
      comment: trimmedReason,
      subject: { type: "sponsor-deal", id: target.id },
    });
    createdTaskId = created?.id || null;
  }
  return { dealId: target.id, dealTitle: target.title || null, markedTaskIds: marked, createdTaskId };
}

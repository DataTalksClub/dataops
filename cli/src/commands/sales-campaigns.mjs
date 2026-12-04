import { UsageError } from "../errors.mjs";
import { enc, fields, isoDate, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Sales campaigns: dated sponsorships and evergreen cadence";

export const help = `dataops sales-campaigns - sponsorship campaign planning and pipeline backend

Two kinds with real actionable dates. Dated course/event sponsorship takes a
milestone and an editable lead time (default 5 calendar months, month-end
clamped); the timeline and pipeline actions derive from them. Evergreen
newsletter/workshop cadence takes a cadence in days and a next action date,
advanced idempotently or rescheduled by hand. No mail is ever sent here;
related outbox rows live in the email queue at /api/email-queue?campaignId=.

Usage
  dataops sales-campaigns list [--kind dated|evergreen] [--status active|paused|closed]
      [--tag TAG] [--company ORG-ID] [--deal DEAL-ID] [--from YYYY-MM-DD] [--to YYYY-MM-DD]
      [--q TEXT] [--limit N] [--cursor N] [--json]
  dataops sales-campaigns show <id> [--json]
      Campaign with its dated timeline/pipeline and outboxUrl for /api/email-queue?campaignId=.
  dataops sales-campaigns create --kind dated|evergreen --title TITLE
      [--description TEXT] [--status active|paused|closed] [--tags T1,T2]
      dated: --milestone YYYY-MM-DD [--lead-months N] [--next-action-date D] [--next-action TEXT]
      evergreen: --cadence-days N --next-action-date D [--next-action TEXT]
      [--company ORG-ID] [--contacts C1,C2] [--deal DEAL-ID] [--email-drafts D1,D2] [--json]
  dataops sales-campaigns update <id> [--title T] [--description TEXT] [--status ST] [--tags T1,T2]
      [--milestone D] [--lead-months N] [--cadence-days N] [--next-action-date D] [--next-action TEXT]
      [--company ORG-ID] [--contacts C1,C2] [--deal DEAL-ID] [--email-drafts D1,D2] [--version N] [--json]
      Moving --milestone/--lead-months moves the outreach start and next action with it.
  dataops sales-campaigns advance <id> [--key KEY] [--version N] [--json]
      Evergreen only: move nextActionDate forward by cadenceDays. Repeating --key is a no-op.
  dataops sales-campaigns reschedule <id> --date YYYY-MM-DD [--version N] [--json]
      Set an explicit next action date. Repeating the same date is a no-op.

Examples
  dataops sales-campaigns create --kind dated --title "LLM Zoomcamp sponsor push" --milestone 2026-10-31 --tags course,sponsors --json
  dataops sales-campaigns create --kind evergreen --title "Newsletter cadence" --cadence-days 14 --next-action-date 2026-12-18 --json
  dataops sales-campaigns list --status active --from 2026-12-01 --to 2027-03-31 --json
  dataops sales-campaigns advance abc123 --key run-2026-12-18 --json
`;

function splitList(value) {
  if (value === undefined) return undefined;
  return String(value).split(",").map((s) => s.trim()).filter(Boolean);
}

function currentVersion(api, id, args) {
  if (args.version !== undefined) {
    const n = Number(args.version);
    if (!Number.isSafeInteger(n) || n < 1) throw new UsageError("--version must be a positive integer.");
    return Promise.resolve(n);
  }
  return api.get(`/api/sales-campaigns/${enc(id)}`).then((d) => d.campaign.version);
}

function relevantDate(item) {
  const c = item.campaign || item;
  return c.kind === "dated" ? c.milestoneDate || c.nextActionDate : c.nextActionDate;
}

const columns = [
  ["ID", (r) => (r.campaign || r).id],
  ["KIND", (r) => (r.campaign || r).kind],
  ["STATUS", (r) => (r.campaign || r).status],
  ["RELEVANT", (r) => relevantDate(r)],
  ["NEXT", (r) => (r.campaign || r).nextActionDate],
  ["TITLE", (r) => (r.campaign || r).title],
];

function showFields(io, detail) {
  const c = detail.campaign;
  fields(io, [
    ["id", c.id],
    ["kind", c.kind],
    ["title", c.title],
    ["status", c.status],
    ["tags", (c.tags || []).join(", ")],
    ["milestone", c.milestoneDate],
    ["lead months", c.leadTimeMonths],
    ["outreach start", c.outreachStartDate],
    ["cadence days", c.cadenceDays],
    ["next action date", c.nextActionDate],
    ["next action", c.nextAction],
    ["company", c.organizationId],
    ["contacts", (c.contactIds || []).join(", ")],
    ["deal", c.dealId],
    ["email drafts", (c.emailDraftIds || []).join(", ")],
    ["version", c.version],
    ["outbox", detail.outboxUrl],
  ]);
  if (detail.timeline?.length) {
    io.print("");
    io.print("Timeline:");
    table(io, detail.timeline, [["KEY", (t) => t.key], ["DATE", (t) => t.date], ["LABEL", (t) => t.label]]);
  }
}

export async function list(args, io) {
  const query = {};
  for (const name of ["kind", "status", "tag", "from", "to", "q", "limit", "cursor"]) {
    const v = optionalString(args, name);
    if (v !== undefined) query[name] = v;
  }
  const company = optionalString(args, "company");
  if (company !== undefined) query.organizationId = company;
  const deal = optionalString(args, "deal");
  if (deal !== undefined) query.dealId = deal;
  const result = await apiFor(args).get("/api/sales-campaigns", { query });
  if (!args.json) table(io, result.items || [], columns, "No sales campaigns.");
  return result;
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops sales-campaigns show <id>");
  const result = await apiFor(args).get(`/api/sales-campaigns/${enc(id)}`);
  if (!args.json) showFields(io, result);
  return result;
}

export async function create(args, io) {
  const kind = optionalString(args, "kind");
  if (kind !== "dated" && kind !== "evergreen") throw new UsageError("--kind must be dated or evergreen.");
  const title = optionalString(args, "title");
  if (!title) throw new UsageError("--title is required.");
  const body = { kind, title };
  for (const [flag, key] of [["description", "description"], ["status", "status"], ["nextAction", "nextAction"]]) {
    const v = optionalString(args, flag);
    if (v !== undefined) body[key] = v;
  }
  const tags = optionalString(args, "tags");
  if (tags !== undefined) body.tags = splitList(tags);
  const company = optionalString(args, "company");
  if (company !== undefined) body.organizationId = company;
  const contacts = optionalString(args, "contacts");
  if (contacts !== undefined) body.contactIds = splitList(contacts);
  const deal = optionalString(args, "deal");
  if (deal !== undefined) body.dealId = deal;
  const drafts = optionalString(args, "emailDrafts") ?? optionalString(args, "email-drafts");
  if (drafts !== undefined) body.emailDraftIds = splitList(drafts);
  if (kind === "dated") {
    const milestone = optionalString(args, "milestone");
    if (!milestone) throw new UsageError("--milestone YYYY-MM-DD is required for dated campaigns.");
    body.milestoneDate = isoDate(milestone, "milestone");
    const lead = optionalString(args, "leadMonths");
    if (lead !== undefined) {
      const n = Number(lead);
      if (!Number.isInteger(n) || n < 0 || n > 12) throw new UsageError("--lead-months must be a whole number from 0 to 12.");
      body.leadTimeMonths = n;
    }
    const nextDate = optionalString(args, "nextActionDate") ?? optionalString(args, "next-action-date");
    if (nextDate !== undefined) body.nextActionDate = isoDate(nextDate, "next-action-date");
  } else {
    const cadence = optionalString(args, "cadenceDays") ?? optionalString(args, "cadence-days");
    if (cadence === undefined) throw new UsageError("--cadence-days N is required for evergreen campaigns.");
    const n = Number(cadence);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new UsageError("--cadence-days must be a whole number from 1 to 365.");
    body.cadenceDays = n;
    const nextDate = optionalString(args, "nextActionDate") ?? optionalString(args, "next-action-date") ?? optionalString(args, "date");
    if (!nextDate) throw new UsageError("--next-action-date YYYY-MM-DD is required for evergreen campaigns.");
    body.nextActionDate = isoDate(nextDate, "next-action-date");
  }
  const result = await apiFor(args).post("/api/sales-campaigns", body);
  if (!args.json) showFields(io, result);
  return result;
}

export async function update(args, io) {
  const id = positional(args, 0, "dataops sales-campaigns update <id> [fields]");
  const patch = {};
  for (const [flag, key] of [["title", "title"], ["description", "description"], ["status", "status"], ["nextAction", "nextAction"]]) {
    const v = optionalString(args, flag);
    if (v !== undefined) patch[key] = v;
  }
  const tags = optionalString(args, "tags");
  if (tags !== undefined) patch.tags = splitList(tags);
  const milestone = optionalString(args, "milestone");
  if (milestone !== undefined) patch.milestoneDate = isoDate(milestone, "milestone");
  const lead = optionalString(args, "leadMonths");
  if (lead !== undefined) {
    const n = Number(lead);
    if (!Number.isInteger(n) || n < 0 || n > 12) throw new UsageError("--lead-months must be a whole number from 0 to 12.");
    patch.leadTimeMonths = n;
  }
  const cadence = optionalString(args, "cadenceDays") ?? optionalString(args, "cadence-days");
  if (cadence !== undefined) {
    const n = Number(cadence);
    if (!Number.isInteger(n) || n < 1 || n > 365) throw new UsageError("--cadence-days must be a whole number from 1 to 365.");
    patch.cadenceDays = n;
  }
  const nextDate = optionalString(args, "nextActionDate") ?? optionalString(args, "next-action-date") ?? optionalString(args, "date");
  if (nextDate !== undefined) patch.nextActionDate = isoDate(nextDate, "next-action-date");
  const company = optionalString(args, "company");
  if (company !== undefined) patch.organizationId = company;
  const contacts = optionalString(args, "contacts");
  if (contacts !== undefined) patch.contactIds = splitList(contacts);
  const deal = optionalString(args, "deal");
  if (deal !== undefined) patch.dealId = deal;
  const drafts = optionalString(args, "emailDrafts") ?? optionalString(args, "email-drafts");
  if (drafts !== undefined) patch.emailDraftIds = splitList(drafts);
  if (!Object.keys(patch).length) throw new UsageError("Nothing to update.");
  const api = apiFor(args);
  const result = await api.patch(`/api/sales-campaigns/${enc(id)}`, { ...patch, version: await currentVersion(api, id, args) });
  if (!args.json) showFields(io, result);
  return result;
}

export async function advance(args, io) {
  const id = positional(args, 0, "dataops sales-campaigns advance <id> [--key KEY]");
  const api = apiFor(args);
  const key = optionalString(args, "key");
  const result = await api.post(`/api/sales-campaigns/${enc(id)}/advance`, {
    version: await currentVersion(api, id, args),
    ...(key !== undefined ? { idempotencyKey: key } : {}),
  });
  if (!args.json) io.print(result.advanced ? `Advanced ${id} to ${result.campaign.nextActionDate}.` : `Already advanced ${id}; still ${result.campaign.nextActionDate}.`);
  return result;
}

export async function reschedule(args, io) {
  const id = positional(args, 0, "dataops sales-campaigns reschedule <id> --date YYYY-MM-DD");
  const date = optionalString(args, "date");
  if (!date) throw new UsageError("--date YYYY-MM-DD is required.");
  const api = apiFor(args);
  const result = await api.post(`/api/sales-campaigns/${enc(id)}/reschedule`, {
    version: await currentVersion(api, id, args),
    date: isoDate(date, "date"),
  });
  if (!args.json) io.print(`Rescheduled ${id} to ${result.campaign.nextActionDate}.`);
  return result;
}

export const commands = { list, show, create, update, advance, reschedule };

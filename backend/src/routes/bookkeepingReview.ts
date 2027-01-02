import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import { MAX_BOOKKEEPING_AUDIT_ENTRIES } from "../bookkeepingAudit";
import {
  annotateClaimedTransaction,
  BookkeepingItemLockedError,
  getBookkeepingItem,
  transactionSponsorDeal,
  updateBookkeepingTransaction,
} from "../db/bookkeeping";
import { bookkeepingTransactionView } from "../bookkeepingVendors";
import { monthName, MonthNotReadyError, type MonthReviewState, type ReviewRow } from "../finance/monthReview";
import { headerValue } from "../httpHeaders";
import { loadMonthReviews, transactionRecordContext } from "../reconcile/monthService";
import type { LambdaEvent, LambdaResponse } from "../types";
import { json, parse, publicDocument, publicLink } from "./bookkeepingShared";

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const MAX_PERIODS = 12;
const MAX_IDS = 500;

export const REVIEW_REFUSED = "review_refused";

/** The 409 every month output answers while a row is pending review or has no category. */
export function monthNotReadyResponse(error: unknown): LambdaResponse | null {
  return error instanceof MonthNotReadyError ? json(409, error.body()) : null;
}

type Refusal = { id: string; reason: string };

function markRefusal(id: string, row: ReviewRow | undefined, period: string): Refusal | null {
  if (!row) return { id, reason: `Not a row of ${monthName(period)}` };
  if (row.review === "exempt") return { id, reason: row.exempt || "This row needs no review" };
  if (row.kind !== "transaction") return { id, reason: row.needs || "This row cannot be marked reviewed yet" };
  return null;
}

function undoRefusal(id: string, row: ReviewRow | undefined, period: string): Refusal | null {
  if (!row) return { id, reason: `Not a row of ${monthName(period)}` };
  if (row.disposition) return { id, reason: "Reviewed as unpaid in reconciliation; change that decision there" };
  if (row.kind !== "transaction" || row.review === "exempt") return { id, reason: "This row has no review mark" };
  return null;
}

/**
 * Write fields that carry no payment data. A row a sponsor deal holds as its
 * payment takes them without its payment identity changing; every other row
 * goes through the ordinary audited update.
 */
async function annotate(
  client: DynamoDBDocumentClient, id: string, fields: Record<string, string | undefined>,
  auditEvent: (previous: Record<string, unknown>) => Record<string, unknown>,
) {
  const previous = await getBookkeepingItem(client, "bookkeeping", id);
  if (!previous || previous.voidStatus === "voided") throw new BookkeepingItemLockedError();
  const event = auditEvent(previous);
  const sponsorDealId = await transactionSponsorDeal(client, id);
  if (sponsorDealId) {
    const updated = await annotateClaimedTransaction(client, previous, fields, event);
    return updated ? { ...updated, sponsorDealId } : updated;
  }
  const audit = [...(Array.isArray(previous.audit) ? previous.audit : []), event].slice(-MAX_BOOKKEEPING_AUDIT_ENTRIES);
  return updateBookkeepingTransaction(client, id, String(previous.updatedAt), { ...fields, audit });
}

function writeMark(client: DynamoDBDocumentClient, id: string, actor: string, at: string, reviewed: boolean) {
  return annotate(client, id, { reviewedAt: reviewed ? at : undefined, reviewedBy: reviewed ? actor : undefined }, () => ({
    action: reviewed ? "reviewed" : "review-undone", actor, at,
  }));
}

const CLASSIFICATION_FIELDS = ["subtype", "category"] as const;

/** Set Type and Category on any posted row, a sponsor-held payment included; nothing else can be changed here. */
async function classify(client: DynamoDBDocumentClient, id: string, event: LambdaEvent): Promise<LambdaResponse> {
  const body = parse(event.body || null);
  if (!body) return json(400, { error: "Invalid JSON" });
  const unknown = Object.keys(body).filter((name) => !(CLASSIFICATION_FIELDS as readonly string[]).includes(name));
  const invalid = CLASSIFICATION_FIELDS.filter((name) => body[name] !== undefined && body[name] !== null
    && (typeof body[name] !== "string" || String(body[name]).length > 300 || /[\x00-\x1f]/.test(String(body[name]))));
  if (unknown.length || invalid.length) return json(400, { error: "Only Type (subtype) and Category can be set here", fields: [...unknown, ...invalid] });
  const named = CLASSIFICATION_FIELDS.filter((name) => body[name] !== undefined);
  if (!named.length) return json(400, { error: "Pass subtype, category or both" });
  const fields = Object.fromEntries(named.map((name) => [name, String(body[name] ?? "").trim() || undefined]));
  const actor = headerValue(event.headers, "x-user-id") || "authenticated-operator";
  try {
    const updated = await annotate(client, id, fields, (previous) => ({
      action: "updated",
      actor,
      at: new Date().toISOString(),
      changes: Object.fromEntries(named.map((name) => [name, { from: previous[name] ?? null, to: fields[name] ?? null }])),
    }));
    if (!updated) return json(404, { error: "Not found" });
    return json(200, bookkeepingTransactionView(updated));
  } catch (error) {
    if (error instanceof BookkeepingItemLockedError) {
      return json((await getBookkeepingItem(client, "bookkeeping", id)) ? 409 : 404, { error: "Transaction is voided or changed; reload and retry" });
    }
    throw error;
  }
}

async function changeMarks(
  client: DynamoDBDocumentClient, event: LambdaEvent, reviewed: boolean,
): Promise<LambdaResponse> {
  const body = parse(event.body || null);
  if (!body) return json(400, { error: "Invalid JSON" });
  const period = String(body.period || "");
  if (!MONTH.test(period)) return json(400, { error: "period must be YYYY-MM" });
  const requested = Array.isArray(body.ids) ? [...new Set(body.ids.map(String))] : [];
  if (!requested.length || requested.length > MAX_IDS) return json(400, { error: `ids must list 1 to ${MAX_IDS} rows` });
  const [state] = await loadMonthReviews(client, [period]);
  const rows = new Map(state.rows.map((row) => [row.id, row]));
  // Resolve against the very same month snapshot used for refusal checks.
  // Never pick a row by review status when more than one ID matches.
  const ambiguous = new Set<string>();
  const ids = [...new Set(requested.map((id) => {
    if (rows.has(id) || !/^[0-9a-f]{8,63}$/.test(id)) return id;
    const matches = [...rows.keys()].filter((key) => key.startsWith(id));
    if (matches.length > 1) ambiguous.add(id);
    return matches.length === 1 ? matches[0] : id;
  }))];
  const refused = ids.flatMap((id) => {
    if (ambiguous.has(id)) return [{ id, reason: "Ambiguous review row ID. Use the full ID." }];
    const refusal = reviewed ? markRefusal(id, rows.get(id), period) : undoRefusal(id, rows.get(id), period);
    return refusal ? [refusal] : [];
  });
  if (refused.length) {
    return json(409, {
      error: refused.length === 1 && ids.length === 1
        ? refused[0].reason
        : `${refused.length} of ${ids.length} rows cannot be ${reviewed ? "marked reviewed" : "set back to pending"}; nothing was changed`,
      code: REVIEW_REFUSED,
      refused,
    });
  }
  const actor = headerValue(event.headers, "x-user-id") || "authenticated-operator";
  const at = new Date().toISOString();
  const wanted = reviewed ? "pending" : "reviewed";
  let changed = 0;
  try {
    for (const id of ids) {
      if (rows.get(id)!.review !== wanted) continue;
      await writeMark(client, id, actor, at, reviewed);
      changed += 1;
    }
  } catch (error) {
    if (!(error instanceof BookkeepingItemLockedError)) throw error;
    return json(409, { error: `A row changed while it was being ${reviewed ? "marked" : "set back"}; ${changed} of ${ids.length} were saved. Reload and retry.` });
  }
  const [next] = await loadMonthReviews(client, [period]);
  return json(200, { period, changed, state: next });
}

export async function handleBookkeepingReviewRoutes(
  path: string,
  method: string,
  event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  const classification = path.match(/^\/api\/bookkeeping\/transactions\/([^/]+)\/classification$/);
  if (classification) {
    if (method !== "PUT") return json(405, { error: "Method not allowed" });
    return classify(client, decodeURIComponent(classification[1]), event);
  }
  // One transaction with everything its record page shows, in one answer.
  const record = path.match(/^\/api\/bookkeeping\/transactions\/([^/]+)\/record$/);
  if (record) {
    if (method !== "GET") return json(405, { error: "Method not allowed" });
    const id = decodeURIComponent(record[1]);
    const item = await getBookkeepingItem(client, "bookkeeping", id);
    if (!item) return json(404, { error: "Not found" });
    const [sponsorDealId, context] = await Promise.all([
      item.sponsorDealId || transactionSponsorDeal(client, id),
      transactionRecordContext(client, item),
    ]);
    return json(200, {
      ...context,
      transaction: bookkeepingTransactionView(sponsorDealId ? { ...item, sponsorDealId } : item),
      links: context.links.map(publicLink),
      documents: context.documents.map(publicDocument),
    });
  }
  if (path === "/api/bookkeeping/review" && method === "GET") {
    const query = event.queryStringParameters || {};
    const periods = String(query.periods || query.period || "").split(",").map((period) => period.trim()).filter(Boolean);
    if (!periods.length || periods.length > MAX_PERIODS || periods.some((period) => !MONTH.test(period))) {
      return json(400, { error: `period must be YYYY-MM (periods: up to ${MAX_PERIODS}, comma separated)` });
    }
    const states: MonthReviewState[] = await loadMonthReviews(client, periods);
    return json(200, query.periods ? { items: states } : states[0]);
  }
  if (path === "/api/bookkeeping/review/mark" && method === "POST") return changeMarks(client, event, true);
  if (path === "/api/bookkeeping/review/undo" && method === "POST") return changeMarks(client, event, false);
  return null;
}

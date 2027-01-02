// Matching suggestions for one transaction: invoices or receipts that are
// not attached to anything yet, and sponsor deals still waiting for money.
// Suggestions only; the operator attaches a document or links a deal payment.
import { GetObjectCommand } from "@aws-sdk/client-s3";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";
import type { LambdaEvent, LambdaResponse } from "../types";
import {
  BookkeepingItemLockedError,
  createDocumentLink,
  getBookkeepingItem,
  getRawDocument,
  listBookkeepingItems,
  listTransactions,
  setDocumentFacts,
  updateBookkeepingTransaction,
  transactionSponsorDeal,
} from "../db/bookkeeping";
import { planEvidenceAutoMatches, type AutoMatchDocument, type AutoMatchEvidenceLink, type AutoMatchTransaction } from "../bookkeepingAutoMatch";
import { pdfText } from "../invoices/extract";
import { EUR_COMPONENT_FIELDS, withConsistentEurComponents, type EurComponentFields } from "../invoices/eurComponents";
import { extractFinancePdf } from "../invoices/financeExtraction";
import type { InvoiceFields, Invoice } from "../invoices/model";
import { financeLedger, financePaymentRows, type LedgerRow } from "../sponsorFinance/ledger";
import { financeEnabled } from "../sponsorFinance/repository";
import { json, publicDocument, s3 } from "./bookkeepingShared";
import { recordRequestError } from '../requestErrorLog';
import { bookkeepingDocumentsBucket } from "../runtimePaths";

type Record_ = Record<string, unknown>;
export type DocumentFacts = InvoiceFields & {
  extraction?: Invoice["extraction"];
  transactionDate?: string;
  paidDate?: string;
  amount?: string;
  currency?: string;
  counterparty?: string;
  invoiceNumber?: string;
  method: string;
  reason?: string;
  extractedAt: string;
};

const DAY = 86_400_000;
const days = (a?: unknown, b?: unknown) => {
  const left = Date.parse(String(a || "")), right = Date.parse(String(b || ""));
  return Number.isFinite(left) && Number.isFinite(right) ? Math.round(Math.abs(left - right) / DAY) : null;
};
// Words that say nothing about who the provider is.
const NOISE = new Set([
  "inc", "ltd", "llc", "gmbh", "corp", "the", "and", "for", "limited", "company", "services",
  "service", "online", "payment", "payments", "invoice", "via", "com", "www", "technologies",
]);
export function nameTokens(value: unknown) {
  return new Set(
    String(value || "")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9 ]+/g, " ")
      .split(/\s+/)
      .filter((word) => word.length >= 3 && !NOISE.has(word)),
  );
}
const sharesName = (left: unknown, right: unknown) => {
  const words = nameTokens(right);
  return [...nameTokens(left)].some((word) => words.has(word));
};
const near = (left: unknown, right: unknown, tolerance: number) => {
  const a = Number(left), b = Number(right);
  return Number.isFinite(a) && Number.isFinite(b) && a > 0 && Math.abs(a - b) <= Math.max(0.01, b * tolerance);
};

/** How well an unattached document's facts fit a transaction, with reasons. */
export function scoreDocument(transaction: Record_, facts: DocumentFacts) {
  const reasons: string[] = [];
  let score = 0;
  const original = facts.currency === transaction.currency && near(facts.amount, transaction.amount, 0);
  const converted = facts.currency === "EUR" && near(facts.amount, transaction.amountEur, 0);
  const close = !original && !converted && facts.currency === transaction.currency && near(facts.amount, transaction.amount, 0.02);
  if (original || converted) {
    score += 3;
    reasons.push("same amount");
  } else if (close) {
    score += 1;
    reasons.push("similar amount");
  }
  const named = sharesName(facts.counterparty, `${transaction.counterparty} ${transaction.description}`);
  if (named) {
    score += 2;
    reasons.push("provider matches");
  }
  const gap = [facts.transactionDate, facts.paidDate]
    .map((date) => [transaction.transactionDate, transaction.paidDate].map((other) => days(date, other)))
    .flat()
    .filter((value): value is number => value !== null)
    .sort((a, b) => a - b)[0];
  if (gap !== undefined) {
    if (gap > 120) return null;
    if (gap <= 5) {
      score += 2;
      reasons.push(gap === 0 ? "same date" : `${gap} day${gap === 1 ? "" : "s"} apart`);
    } else if (gap <= 40) {
      score += 1;
      reasons.push(`${gap} days apart`);
    }
  }
  if (!(original || converted || named) || score < 3) return null;
  return { score, reasons, gap: gap ?? 999 };
}

/** How well a sponsor deal still waiting for payment fits an income transaction. */
export function scoreSponsorDeal(transaction: Record_, row: Omit<LedgerRow, "followUp">) {
  if (transaction.entryType !== "income") return null;
  const sameCurrency = row.currency === transaction.currency;
  // A payment recorded from a bank report before its row existed: this row confirms it.
  const recorded = sameCurrency
    ? row.recordedPayments?.find(
        (payment) => near(transaction.amount, payment.amount, 0) && (days(transaction.transactionDate, payment.receivedOn) ?? 99) <= 14,
      )
    : undefined;
  if (!recorded && !["unpaid", "partially-paid"].includes(row.paymentState)) return null;
  const reasons: string[] = [];
  let score = 0;
  const amount = recorded || (sameCurrency && (near(transaction.amount, row.outstanding, 0.01) || near(transaction.amount, row.amountDue, 0.01)));
  if (recorded) {
    score += 3;
    reasons.push(`confirms the payment recorded on ${recorded.receivedOn}`);
  } else if (amount) {
    score += 3;
    reasons.push(row.paymentState === "partially-paid" ? "matches the outstanding amount" : "same amount");
  }
  const named = sharesName(row.organizationName, `${transaction.counterparty} ${transaction.description}`);
  if (named) {
    score += 3;
    reasons.push("sponsor name matches");
  }
  const gap = days(transaction.transactionDate, row.dueOn || row.issuedOn || row.deliveredOn);
  if (!recorded && gap !== null && gap <= 60) {
    score += 1;
    reasons.push("around the due date");
  }
  if (!amount && !named) return null;
  return { score, reasons, ...(recorded ? { replacesPaymentId: recorded.id } : {}) };
}

async function readPdf(document: Record_) {
  const object = await s3.send(
    new GetObjectCommand({ Bucket: bookkeepingDocumentsBucket(), Key: String(document.s3Key) }),
  );
  if (!object.Body) throw new Error("document-object-missing");
  const parts: Buffer[] = [];
  let size = 0;
  for await (const part of object.Body as unknown as AsyncIterable<Uint8Array>) {
    size += part.length;
    if (size > Number(process.env.BOOKKEEPING_PDF_MAX_BYTES || 20 * 1024 * 1024)) throw new Error("object-size-limit");
    parts.push(Buffer.from(part));
  }
  return Buffer.concat(parts);
}

/** Read a document's PDF once and keep its date, amount and provider. */
export async function extractDocumentFacts(client: DynamoDBDocumentClient, id: string) {
  const document = await getRawDocument(client, id);
  if (!document || document.status !== "active") return null;
  const facts: DocumentFacts = { method: "unreadable", extractedAt: new Date().toISOString() };
  // A storage failure is retried by the caller; only the PDF itself can be unreadable.
  const bytes = await readPdf(document);
  try {
    const { fields, extraction } = await extractFinancePdf(bytes);
    Object.assign(facts, fields, { method:extraction.method, extraction });
  } catch (error) {
    facts.reason = "ExtractionError: document-extraction-unavailable";
    facts.extraction = {method:"unreadable",evidence:[],issues:["Document could not be read; retry extraction"],needsReview:true};
    console.error(JSON.stringify({ message: "bookkeeping document unreadable", documentId: id, reason: facts.reason }));
  }
  await setDocumentFacts(client, id, {...facts});
  for (const link of await listBookkeepingItems(client, "link")) {
    if (link.documentId === id && link.coverageType === "evidence") await applyDocumentFinance(client, facts, String(link.transactionId));
  }
  await autoAttachConfidentEvidence(client);
  return { ...publicDocument(document), facts };
}

/** Attach only mutual, unique, exact matches after either side arrives. */
export async function autoAttachConfidentEvidence(client: DynamoDBDocumentClient) {
  const [transactions, documents, links] = await Promise.all([
    listTransactions(client),
    listBookkeepingItems(client, "document"),
    listBookkeepingItems(client, "link"),
  ]);
  const planned = planEvidenceAutoMatches(
    transactions as unknown as AutoMatchTransaction[],
    documents as unknown as AutoMatchDocument[],
    links as unknown as AutoMatchEvidenceLink[],
  );
  const documentsById = new Map(documents.map((document) => [document.id, document]));
  const attached: Array<{ transactionId: string; documentId: string }> = [];
  for (const pair of planned) {
    let result;
    try {
      result = await createDocumentLink(client, {
        documentId: pair.documentId,
        transactionId: pair.transactionId,
        coverageType: "evidence",
      });
    } catch (error) {
      // A concurrent link or an allocation of the same invoice bytes can
      // invalidate a planned match. Leave it for review and process others.
      if (error instanceof BookkeepingItemLockedError) continue;
      throw error;
    }
    if (result.outcome !== "created") continue;
    attached.push({ transactionId: pair.transactionId, documentId: pair.documentId });
    const facts = documentsById.get(pair.documentId)?.facts;
    if (facts) await applyDocumentFinance(client, facts as DocumentFacts, pair.transactionId);
  }
  return attached;
}

function documentSuggestions(documents: Record_[], transaction: Record_) {
  return documents
    .filter((document) =>
      document.status === "active" &&
      ["invoice", "receipt"].includes(String(document.documentType)) &&
      !Number(document.linkRefCount || 0) &&
      document.facts,
    )
    .map((document) => ({ document, match: scoreDocument(transaction, document.facts as DocumentFacts) }))
    .filter((entry) => entry.match)
    .sort((a, b) => b.match!.score - a.match!.score || a.match!.gap - b.match!.gap)
    .slice(0, 5)
    .map(({ document, match }) => ({
      id: document.id,
      documentType: document.documentType,
      facts: document.facts,
      score: match!.score,
      reasons: match!.reasons,
    }));
}

async function sponsorSuggestions(client: DynamoDBDocumentClient, transaction: Record_) {
  if (transaction.entryType !== "income" || !financeEnabled()) return { linkedDealId: null, deals: [] };
  const linkedDealId = await transactionSponsorDeal(client, String(transaction.id));
  if (linkedDealId) return { linkedDealId, deals: [] };
  const scoreRows = (rows: Array<Omit<LedgerRow, "followUp">>) => rows
    .flatMap((row) => {
      const match = scoreSponsorDeal(transaction, row);
      return match ? [{ row, match }] : [];
    })
    .sort((a, b) => b.match.score - a.match.score);
  let matches = scoreRows(await financePaymentRows(client));
  // Equal scores retain the ledger's follow-up ordering. Only read chase
  // history when a tie could change which suggestions appear or their order.
  if (matches.slice(0, 3).some(({ match }, index) => match.score === matches[index + 1]?.match.score)) {
    matches = scoreRows((await financeLedger(client)).rows);
  }
  return {
    linkedDealId,
    deals: matches.slice(0, 3).map(({ row, match }) => ({
      dealId: row.dealId,
      organizationName: row.organizationName,
      dealTitle: row.dealTitle,
      amountDue: row.amountDue,
      outstanding: row.outstanding,
      currency: row.currency,
      dueOn: row.dueOn,
      paymentState: row.paymentState,
      ...(match.replacesPaymentId ? { replacesPaymentId: match.replacesPaymentId } : {}),
      score: match.score,
      reasons: match.reasons,
    })),
  };
}

export async function transactionSuggestions(client: DynamoDBDocumentClient, transaction: Record_) {
  const [documents, sponsor] = await Promise.all([
    listBookkeepingItems(client, "document"),
    sponsorSuggestions(client, transaction),
  ]);
  return { documents: documentSuggestions(documents, transaction), sponsor };
}

export async function handleBookkeepingSuggestionRoutes(
  path: string,
  method: string,
  _event: LambdaEvent,
  client: DynamoDBDocumentClient,
): Promise<LambdaResponse | null> {
  if (path === "/api/bookkeeping/auto-attach" && method === "POST") {
    const attached = await autoAttachConfidentEvidence(client);
    return json(200, { attached: attached.length });
  }
  const suggestions = path.match(/^\/api\/bookkeeping\/transactions\/([^/]+)\/suggestions$/);
  if (suggestions && method === "GET") {
    const transaction = await getBookkeepingItem(client, "bookkeeping", suggestions[1]);
    if (!transaction) return json(404, { error: "Not found" });
    return json(200, await transactionSuggestions(client, transaction));
  }
  const facts = path.match(/^\/api\/bookkeeping\/documents\/([^/]+)\/facts$/);
  if (facts && method === "POST") {
    try {
      const document = await extractDocumentFacts(client, facts[1]);
      return document ? json(200, document) : json(404, { error: "Document not found" });
    } catch (error) {
      recordRequestError(error);
      return json(503, { error: "Document could not be read; retry" });
    }
  }
  return null;
}

/** Copy extraction evidence to a linked row without replacing bank amounts. */
export async function applyDocumentFinance(client:DynamoDBDocumentClient, facts:DocumentFacts, transactionId:string) {
  if(!facts.extraction) return;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const row=await getBookkeepingItem(client,"bookkeeping",transactionId,true);
    if(!row || JSON.stringify(row.documentExtraction)===JSON.stringify(facts)) return;
    const patch:Record<string,unknown>={documentExtraction:facts};
    if(!facts.extraction?.needsReview && facts.currency===row.currency) {
      for(const field of ['netAmount','vatAmount','vatCurrency','vatRate','reverseCharge','grossAmountEur','netAmountEur','vatAmountEur','exchangeRate','exchangeRateDate','exchangeRateSource'] as const) {
        if(facts[field]!==undefined && row[field]===undefined) patch[field]=facts[field];
      }
      const synced = withConsistentEurComponents({ ...row, ...patch } as EurComponentFields);
      for (const field of EUR_COMPONENT_FIELDS) {
        if (synced[field] !== undefined) patch[field] = synced[field];
      }
    }
    try {
      await updateBookkeepingTransaction(client,transactionId,String(row.updatedAt),patch);
      return;
    } catch (error) {
      if (!(error instanceof BookkeepingItemLockedError) || attempt === 2) throw error;
    }
  }
}

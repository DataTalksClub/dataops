import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { UsageError } from "../errors.mjs";
import { enc, isoDate, jsonData, positional } from "../format.mjs";
import { apiFor } from "../session.mjs";
import { resolveDealId } from "../shortIds.mjs";

const CLASSIFICATION = ["invoiceRequirement", "amountDue", "currency", "taxMode", "taxAmount", "requestBy", "expectedInvoiceBy"];
const INVOICE = ["invoiceNumber", "issuedOn", "dueOn", "sentOn"];
const POSITIVE_MONEY = /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,4})?$/;
const SHORT_HEX_PREFIX = /^[0-9a-f-]{8,31}$/i;
const pick = (value, keys) => Object.fromEntries(keys.filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));

export async function resolveSponsorDealId(api, id) {
  if (!SHORT_HEX_PREFIX.test(id)) return id;
  return resolveDealId(api, id);
}

function deriveIdempotencyKey(baseKey, suffix) {
  const combined = `${baseKey}-${suffix}`;
  if (/^[A-Za-z0-9_-]{16,128}$/.test(combined)) return combined;
  return createHash("sha256").update(`${baseKey}:${suffix}`).digest("hex");
}

function deterministicRecordInvoiceKey({ dealId, values, amountDue, sha256 }) {
  const payload = JSON.stringify({
    op: "record-invoice",
    dealId,
    invoiceNumber: values.invoiceNumber ?? "",
    issuedOn: values.issuedOn ?? "",
    dueOn: values.dueOn ?? "",
    sentOn: values.sentOn ?? "",
    amountDue: amountDue ?? "",
    sha256: sha256 ?? "",
  });
  return `rec-inv-${createHash("sha256").update(payload).digest("hex").slice(0, 48)}`;
}

function sameOptional(left, right) {
  return (left || "") === (right || "");
}

function invoiceMetadataMatches(finance, values) {
  if (!finance) return false;
  return sameOptional(finance.invoiceNumber, values.invoiceNumber)
    && sameOptional(finance.issuedOn, values.issuedOn)
    && sameOptional(finance.dueOn, values.dueOn)
    && sameOptional(finance.sentOn, values.sentOn);
}

function sameMoney(left, right) {
  if (left === undefined || right === undefined) return false;
  const scale = (raw) => {
    const [whole, frac = ""] = String(raw).split(".");
    return BigInt(whole) * 10000n + BigInt(frac.padEnd(4, "0").slice(0, 4));
  };
  return scale(left) === scale(right);
}

function singleFlag(primary, alias, primaryName, aliasName) {
  if (primary === true) throw new UsageError(`--${primaryName} requires a value`);
  if (alias === true) throw new UsageError(`--${aliasName} requires a value`);
  if (primary !== undefined && alias !== undefined && String(primary) !== String(alias)) {
    throw new UsageError(`Use either --${primaryName} or --${aliasName}, not conflicting values`);
  }
  return primary !== undefined ? String(primary) : alias !== undefined ? String(alias) : undefined;
}

function dataFields(data, allowed) {
  const unknown = Object.keys(data).filter((key) => !allowed.includes(key));
  if (unknown.length) throw new UsageError(`Unknown finance fields: ${unknown.join(", ")}`);
  return data;
}

function version(value, fallback, flag) {
  if (value === undefined) return fallback;
  const result = Number(value);
  if (value === true || !Number.isSafeInteger(result) || result < 0) throw new UsageError(`--${flag} must be a nonnegative integer`);
  return result;
}

async function context(args, command) {
  const rawId = positional(args, 0, `dataops sponsors ${command} <deal-id> [--data @record.json] [--apply]`);
  const api = apiFor(args);
  const id = await resolveSponsorDealId(api, rawId);
  const [deal, projection] = await Promise.all([
    api.get(`/api/sponsor-crm/deals/${enc(id)}`),
    api.get(`/api/sponsor-crm/deals/${enc(id)}/finance`),
  ]);
  return { id, api, projection, versions: {
    dealVersion: version(args.dealVersion, deal.version, "deal-version"),
    expectedVersion: version(args.expectedVersion, projection.finance?.version || 0, "expected-version"),
  } };
}

async function mutate(args, io, ctx, method, suffix, values) {
  const body = { ...values, ...ctx.versions };
  const idempotencyKey = args.idempotencyKey || randomUUID();
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) throw new UsageError("--idempotency-key must contain 16-128 letters, digits, underscores or hyphens");
  const result = { mode: args.apply ? "apply" : "dry-run", dealId: ctx.id, idempotencyKey, request: body };
  if (args.apply) Object.assign(result, await ctx.api[method](`/api/sponsor-crm/deals/${enc(ctx.id)}/finance${suffix}`, body, {
    headers: { "Idempotency-Key": idempotencyKey },
  }));
  if (!args.json) io.print(JSON.stringify(result, null, 2));
  return result;
}

function dates(values, names) {
  for (const name of names) if (values[name] !== undefined && values[name] !== null && values[name] !== "") values[name] = isoDate(values[name], name);
}

export async function classifyFinance(args, io) {
  const data = dataFields(jsonData(args), CLASSIFICATION);
  const ctx = await context(args, "classify-finance");
  const values = { ...pick(ctx.projection.finance, CLASSIFICATION), ...data };
  if (!["required", "not-required"].includes(values.invoiceRequirement)) throw new UsageError("invoiceRequirement must be required or not-required");
  if (values.invoiceRequirement === "required") {
    for (const key of ["amountDue", "currency", "taxMode"]) if (values[key] === undefined) throw new UsageError(`${key} is required for invoice classification`);
    dates(values, ["requestBy", "expectedInvoiceBy"]);
    for (const key of ["amountDue", "taxAmount"]) {
      if (values[key] !== undefined && (typeof values[key] !== "string" || !(key === "taxAmount" ? /^(0|[1-9][0-9]{0,11})(\.[0-9]{1,4})?$/ : POSITIVE_MONEY).test(values[key]) || (key === "amountDue" && /^0(\.0+)?$/.test(values[key])))) {
        throw new UsageError(`${key} must be a decimal string such as "500" or "500.00" (not a JSON number)`);
      }
    }
  }
  return mutate(args, io, ctx, "put", "", values.invoiceRequirement === "not-required" ? { invoiceRequirement: "not-required" } : values);
}

/** Record an already issued invoice and optionally attach its original PDF in one idempotent flow. No PDF is generated or email sent. */
export async function recordInvoice(args, io) {
  const data = args.data !== undefined ? dataFields(jsonData(args), [...INVOICE, "amountDue"]) : {};
  const flagInvoice = {};
  if (args.number !== undefined) {
    if (args.number === true) throw new UsageError("--number requires a value");
    flagInvoice.invoiceNumber = String(args.number);
  }
  const issuedFlag = singleFlag(args.issued, args.issuedOn, "issued", "issued-on");
  if (issuedFlag !== undefined) flagInvoice.issuedOn = issuedFlag;
  const dueFlag = singleFlag(args.due, args.dueOn, "due", "due-on");
  if (dueFlag !== undefined) flagInvoice.dueOn = dueFlag;
  const sentFlag = singleFlag(args.sent, args.sentOn, "sent", "sent-on");
  if (sentFlag !== undefined) flagInvoice.sentOn = sentFlag;
  const pdfPath = singleFlag(args.pdf, args.file, "pdf", "file");
  let amountDue = args.amount !== undefined ? (args.amount === true ? null : String(args.amount)) : data.amountDue;
  if (amountDue === null) throw new UsageError("--amount requires a value");
  if (amountDue !== undefined && (typeof amountDue !== "string" || !POSITIVE_MONEY.test(amountDue) || /^0(\.0+)?$/.test(amountDue))) {
    throw new UsageError("amount must be a positive decimal string such as \"500\" or \"500.00\"");
  }
  if (args.data === undefined && !Object.keys(flagInvoice).length && amountDue === undefined && pdfPath === undefined) {
    throw new UsageError("Provide --data @invoice.json or invoice flags (--number, --issued, --due, --amount, --pdf)");
  }
  let bytes, sha256;
  if (pdfPath !== undefined) {
    if (!pdfPath) throw new UsageError("--pdf must name the original invoice PDF");
    bytes = await readFile(pdfPath);
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new UsageError("The invoice must be a PDF");
    sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  const ctx = await context(args, "record-invoice");
  let classificationValues;
  if (!ctx.projection.finance) {
    if (amountDue === undefined) throw new UsageError("Classify finance first with sponsors classify-finance (or pass --amount)");
    classificationValues = {
      invoiceRequirement: "required",
      amountDue,
      currency: args.currency && args.currency !== true ? String(args.currency) : "EUR",
      taxMode: args.taxMode && args.taxMode !== true ? String(args.taxMode) : "unknown",
    };
  } else if (amountDue !== undefined && !sameMoney(amountDue, ctx.projection.finance.amountDue)) {
    if (ctx.projection.finance.issuedOn || ctx.projection.invoice) {
      throw new UsageError("Invoice is already issued; change amountDue with sponsors correct-invoice.");
    }
    classificationValues = { ...pick(ctx.projection.finance, CLASSIFICATION), invoiceRequirement: "required", amountDue };
  }
  const { amountDue: _ignoredAmount, ...invoiceData } = data;
  const values = { ...pick(ctx.projection.finance, INVOICE), ...invoiceData, ...flagInvoice };
  for (const key of ["issuedOn", "dueOn"]) if (!values[key]) throw new UsageError(`${key} is required to record an invoice`);
  dates(values, ["issuedOn", "dueOn", "sentOn"]);
  if (values.dueOn < values.issuedOn || (values.sentOn && values.sentOn < values.issuedOn)) throw new UsageError("Invoice due/sent dates must not precede its issue date");
  // Empty strings explicitly clear optional metadata; omission preserves it.
  for (const key of ["invoiceNumber", "sentOn"]) if (values[key] === null) values[key] = "";
  const idempotencyKey = args.idempotencyKey || deterministicRecordInvoiceKey({ dealId: ctx.id, values, amountDue, sha256 });
  if (typeof idempotencyKey !== "string" || !/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) {
    throw new UsageError("--idempotency-key must contain 16-128 letters, digits, underscores or hyphens");
  }
  const result = {
    mode: args.apply ? "apply" : "dry-run",
    dealId: ctx.id,
    idempotencyKey,
    request: { ...values, ...ctx.versions },
    ...(classificationValues ? { classificationRequest: { ...classificationValues, ...ctx.versions } } : {}),
    ...(sha256 ? { document: { sha256, byteSize: bytes.length } } : {}),
  };
  if (args.apply) {
    const pinnedVersions = args.expectedVersion !== undefined || args.dealVersion !== undefined;
    let existingDocId;
    let uploadedDocId;
    let candidate;
    if (bytes) {
      if (ctx.projection.invoice) {
        const prepared = await ctx.api.post("/api/bookkeeping/documents/prepare", {
          sha256, byteSize: bytes.length, documentType: "invoice", idempotencyKey: `sponsor-invoice-${sha256}`, sourceRef: `sponsor-deal:${ctx.id}`,
        });
        if (prepared.document?.id !== ctx.projection.invoice.id) {
          throw new UsageError("An invoice original is already attached; replace it with sponsors correct-invoice.");
        }
        existingDocId = prepared.document.id;
      } else if (ctx.projection.finance) {
        ({ candidate } = await uploadInvoiceDocument(ctx.api, ctx.id, bytes, sha256));
      } else {
        uploadedDocId = await prepareAndUploadInvoicePdf(ctx.api, ctx.id, bytes, sha256);
      }
    }
    const alreadyRecorded = !pinnedVersions
      && !classificationValues
      && invoiceMetadataMatches(ctx.projection.finance, values)
      && (!bytes || existingDocId !== undefined);
    if (alreadyRecorded) {
      result.replayed = true;
      result.projection = ctx.projection;
      if (existingDocId || ctx.projection.invoice?.id) result.documentId = existingDocId || ctx.projection.invoice.id;
      if (ctx.projection.invoiceState !== undefined) result.invoiceState = ctx.projection.invoiceState;
    } else {
      let currentExpectedVersion = ctx.versions.expectedVersion;
      if (classificationValues) {
        const classified = await ctx.api.put(`/api/sponsor-crm/deals/${enc(ctx.id)}/finance`, {
          ...classificationValues,
          dealVersion: ctx.versions.dealVersion,
          expectedVersion: currentExpectedVersion,
        }, {
          headers: { "Idempotency-Key": deriveIdempotencyKey(idempotencyKey, "classify") },
        });
        currentExpectedVersion = classified.result?.financeVersion ?? classified.projection?.finance?.version ?? (currentExpectedVersion + 1);
      }
      if (uploadedDocId) {
        ({ candidate } = await resolveInvoiceCandidate(ctx.api, ctx.id, uploadedDocId, sha256));
      }
      const issueBody = {
        ...values,
        ...(candidate ? { sourceId: candidate.id, identityToken: candidate.identityToken } : {}),
        dealVersion: ctx.versions.dealVersion,
        expectedVersion: currentExpectedVersion,
      };
      const issued = await ctx.api.post(`/api/sponsor-crm/deals/${enc(ctx.id)}/finance/issue`, issueBody, {
        headers: { "Idempotency-Key": idempotencyKey },
      });
      result.request = issueBody;
      Object.assign(result, issued);
      if (candidate) result.documentId = candidate.id;
      else if (existingDocId) result.documentId = existingDocId;
      if (issued.projection?.invoiceState !== undefined) result.invoiceState = issued.projection.invoiceState;
    }
  }
  if (!args.json) io.print(JSON.stringify(result, null, 2));
  return result;
}

async function prepareAndUploadInvoicePdf(api, dealId, bytes, sha256) {
  let prepared = await api.post("/api/bookkeeping/documents/prepare", {
    sha256, byteSize: bytes.length, documentType: "invoice", idempotencyKey: `sponsor-invoice-${sha256}`, sourceRef: `sponsor-deal:${dealId}`,
  });
  if (prepared.uploadUrl) {
    const upload = await fetch(prepared.uploadUrl, { method: "PUT", body: bytes, headers: prepared.uploadHeaders });
    if (!upload.ok) {
      const failure = (await upload.text()).slice(0, 8192);
      const code = failure.match(/<Code>([A-Za-z0-9_-]+)<\/Code>/)?.[1] || "UploadRejected";
      throw new Error(`Invoice upload failed (${upload.status}, ${code}); retry the same file`);
    }
    prepared = await api.post(`/api/bookkeeping/documents/${enc(prepared.document.id)}/complete`, { idempotencyKey: `sponsor-invoice-${sha256}` });
  }
  return prepared.document.id;
}

async function resolveInvoiceCandidate(api, dealId, documentId, sha256) {
  let cursor, candidate;
  do {
    const page = await api.get(`/api/sponsor-crm/deals/${enc(dealId)}/finance/candidates/invoices`, { query: { limit: 50, cursor } });
    candidate = (page.items || []).find((item) => item.id === documentId);
    cursor = page.nextCursor;
  } while (!candidate && cursor);
  if (!candidate) throw new UsageError("Uploaded invoice is not an available candidate; check whether another deal already claims it.");
  return { candidate, sha256 };
}

/**
 * Upload an invoice PDF through verified private storage and resolve it as the
 * deal's finance invoice candidate. Shared by record-invoice, attach-invoice
 * (the original), and correct-invoice (the corrected document that supersedes it).
 */
export async function uploadInvoiceDocument(api, dealId, bytes, sha256) {
  const documentId = await prepareAndUploadInvoicePdf(api, dealId, bytes, sha256);
  return resolveInvoiceCandidate(api, dealId, documentId, sha256);
}

/**
 * Correct an issued invoice with a required reason and the corrected metadata
 * and/or nominal amountDue (unpaid invoices without linked receipts or
 * settlement); optional corrected PDF (issued in Finom's UI first) supersedes
 * the linked original in one audited step, or an amount correction without
 * --file binds to the already linked verified invoice identity. No PDF is
 * generated and no email is sent.
 */
export async function correctInvoice(args, io) {
  const id = positional(args, 0, "dataops sponsors correct-invoice <deal-id> --data @correction.json [--file corrected.pdf] [--apply]");
  const data = dataFields(jsonData(args), ["reason", "amountDue", ...INVOICE]);
  if (typeof data.reason !== "string" || !data.reason.trim()) throw new UsageError("A nonempty correction reason is required");
  if (data.amountDue !== undefined && (typeof data.amountDue !== "string" || !POSITIVE_MONEY.test(data.amountDue) || /^0(\.0+)?$/.test(data.amountDue))) {
    throw new UsageError("amountDue must be a positive decimal string");
  }
  const api = apiFor(args);
  const [deal, projection] = await Promise.all([
    api.get(`/api/sponsor-crm/deals/${enc(id)}`),
    api.get(`/api/sponsor-crm/deals/${enc(id)}/finance`),
  ]);
  if (!projection.finance) throw new UsageError("Classify finance first with sponsors classify-finance");
  const versions = {
    dealVersion: version(args.dealVersion, deal.version, "deal-version"),
    expectedVersion: version(args.expectedVersion, projection.finance.version || 0, "expected-version"),
  };
  const values = { ...pick(projection.finance, INVOICE), ...data, reason: data.reason.trim() };
  for (const key of ["issuedOn", "dueOn"]) if (!values[key]) throw new UsageError(`${key} is required; record the issued invoice with sponsors record-invoice first`);
  dates(values, ["issuedOn", "dueOn", "sentOn"]);
  if (values.dueOn < values.issuedOn || (values.sentOn && values.sentOn < values.issuedOn)) throw new UsageError("Invoice due/sent dates must not precede its issue date");
  // Empty strings explicitly clear optional metadata; omission preserves it.
  for (const key of ["invoiceNumber", "sentOn"]) if (values[key] === null) values[key] = "";
  let bytes, sha256;
  if (args.file !== undefined) {
    if (typeof args.file !== "string" || !args.file) throw new UsageError("--file must name the corrected invoice PDF");
    bytes = await readFile(args.file);
    if (!bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) throw new UsageError("--file must contain a PDF");
    sha256 = createHash("sha256").update(bytes).digest("hex");
  }
  if (data.amountDue !== undefined) {
    if ((projection.payments?.length || 0) > 0 || projection.finance.settlementAdjustment) {
      throw new UsageError("Cannot correct invoice amount when payments or settlement adjustments exist");
    }
    if (!bytes) {
      if (!projection.invoice?.id || !projection.invoice?.identityToken) {
        throw new UsageError("Correcting amountDue without --file requires an already linked verified invoice document");
      }
      values.expectedDocumentId = projection.invoice.id;
      values.expectedDocumentIdentityToken = projection.invoice.identityToken;
    }
  }
  const idempotencyKey = args.idempotencyKey || randomUUID();
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(idempotencyKey)) throw new UsageError("--idempotency-key must contain 16-128 letters, digits, underscores or hyphens");
  const result = { mode: args.apply ? "apply" : "dry-run", dealId: id, idempotencyKey,
    ...(sha256 ? { correctedDocument: { sha256, byteSize: bytes.length } } : {}),
    request: { ...values, ...versions } };
  if (args.apply) {
    let document = {};
    if (bytes) {
      const { candidate } = await uploadInvoiceDocument(api, id, bytes, sha256);
      document = { sourceId: candidate.id, identityToken: candidate.identityToken };
    }
    result.request = { ...values, ...document, ...versions };
    Object.assign(result, await api.post(`/api/sponsor-crm/deals/${enc(id)}/finance/invoice-correction`, result.request, {
      headers: { "Idempotency-Key": idempotencyKey },
    }));
  }
  if (!args.json) io.print(JSON.stringify(result, null, 2));
  return result;
}

export async function addEvidence(args, io) {
  const data = dataFields(jsonData(args), ["kind", "ref", "label", "on"]);
  if (!["email", "document", "ledger", "url", "note"].includes(data.kind) || typeof data.ref !== "string" || !data.ref.trim()) throw new UsageError("Evidence requires a valid kind and nonempty ref");
  dates(data, ["on"]);
  const ctx = await context(args, "add-evidence");
  if (!ctx.projection.finance) throw new UsageError("Classify finance first with sponsors classify-finance");
  const existing = ctx.projection.finance.evidence || [];
  const found = existing.findIndex((entry) => entry.kind === data.kind && entry.ref === data.ref);
  const evidence = found < 0 ? [...existing, data] : existing.map((entry, index) => index === found ? { ...entry, ...data } : entry);
  return mutate(args, io, ctx, "put", "/follow-through", { evidence });
}

export async function setWaiting(args, io) {
  const hasFlags = args.note !== undefined || args.party !== undefined || args.reason !== undefined || args.since !== undefined;
  if (args.clear && (args.data !== undefined || hasFlags)) throw new UsageError("Use --clear by itself, not with --data or waiting flags");
  if (!args.clear && args.data === undefined && !hasFlags) throw new UsageError("Provide --note, --data @waiting.json, or --clear");
  for (const flag of ["party", "reason", "since", "note"]) {
    if (args[flag] === true) throw new UsageError(`--${flag} requires a value`);
  }
  const ctx = await context(args, "set-waiting");
  if (!ctx.projection.finance) throw new UsageError("Classify finance first with sponsors classify-finance");
  let waitingOn = null;
  if (!args.clear) {
    const base = args.data !== undefined
      ? dataFields(jsonData(args), ["party", "reason", "since", "note"])
      : { ...(ctx.projection.finance.waitingOn || {}) };
    if (args.party !== undefined) base.party = String(args.party);
    if (args.reason !== undefined) base.reason = String(args.reason);
    if (args.since !== undefined) base.since = String(args.since);
    if (args.note !== undefined) {
      const text = String(args.note).trim();
      if (text) base.note = text;
      else delete base.note;
    }
    if (!["us", "sponsor"].includes(base.party) || !base.reason || !base.since) {
      throw new UsageError("Waiting state requires party (us|sponsor), reason and since");
    }
    dates(base, ["since"]);
    waitingOn = base;
  }
  return mutate(args, io, ctx, "put", "/follow-through", { waitingOn });
}

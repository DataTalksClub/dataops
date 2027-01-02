import { readFileSync } from "node:fs";
import { UsageError } from "../errors.mjs";
import { positional, table } from "../format.mjs";
import { fetchSheet, readSheetDir, planClassification, planSync, dataOpsReferences } from "../bookkeepingSheet.mjs";
import { linkEvidence, storeDocument } from "../documentUpload.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Bookkeeping: sync from the spreadsheet, fill classification, read invoices";

export const help = `dataops bookkeeping - keep DataOps transactions in step with the bookkeeping sheet

Usage
  dataops bookkeeping list [--search TEXT] [--month YYYY-MM] [--limit N] [--json]
      List active rows, newest first. --search includes voided rows and matches counterparty,
      description, statement reference, comment and id (case-insensitive);
      --month uses paid date, then transaction date. Monthly lists default to
      all rows and show whole-month Finance totals in EUR excluding VAT.
      Search and --limit narrow the rows only.

  dataops bookkeeping show <transaction-id> [--json]
      Read all stored transaction fields, void state, audit history and
      document/evidence links. No writes.

  dataops bookkeeping set <transaction-id> [--category CATEGORY] [--subtype SUBTYPE]
      [--amount-eur AMOUNT --rate-source TEXT] [--apply]
      Set classification and/or the booked EUR amount on an existing row.
      Dry-run by default; --apply writes the row and records an audit entry.
      --category and --subtype (the table's Type) also work on a payment a
      sponsor deal holds: nothing else about that payment changes.

  dataops bookkeeping review YYYY-MM [--json]
      What still keeps the month's accountant outputs back: rows pending
      review and expenses without a category. The CSV, the copied table, the
      snapshot, the archive and the package are refused until both are zero.
  dataops bookkeeping accountant-report YYYY-MM [--format csv|tsv|html] [--json]
      The month's accountant report exactly as the web view copies/downloads
      it (CSV by default, printed bare so it can be piped to a file).
      Refused while the month still has rows pending review or without a
      category; dataops bookkeeping review YYYY-MM lists them. Read-only.
  dataops bookkeeping vat-report [--year YYYY] [--json]
      VAT by month and currency, as the web VAT report shows it: output VAT
      (income), input VAT (expenses) and the net. --year limits it to one
      year; --json also returns the transactions behind the months.
      Read-only.
  dataops bookkeeping reports [--json]
      The monthly report snapshots that already exist, as the web view lists
      them: month, status and the reconciliation counts. Read-only; creating
      a snapshot or its archive stays in the web monthly pack flow.
  dataops bookkeeping mark-reviewed YYYY-MM (<row-id>... | --all) [--apply]
      Mark posted rows of the month reviewed, under your account. --all takes
      every row the review lists as ready to mark. An invoice draft is
      reviewed by verifying it (dataops invoices verify); a statement line
      first needs its receipt or its kind. Dry-run by default.
  dataops bookkeeping unmark-reviewed YYYY-MM <row-id>... [--apply]
      Set rows back to pending review.
      Both commands accept full row IDs or unique hexadecimal prefixes
      of at least 8 characters within the selected month.

  dataops bookkeeping sync --sheet <spreadsheet-id> [--apply]
  dataops bookkeeping sync <csv-dir> [--apply]
      Compare the bookkeeping sheet with DataOps transactions. Adds rows DataOps
      lacks and updates fields the sheet fills in differently. Never deletes, never
      clears a value the sheet leaves blank, never writes to the sheet.
      Published [dataops:ID] markers reuse existing ledger rows without editing them,
      including invoice drafts linked to another ledger row. TODO amounts are skipped.
      Missing/ambiguous explicit references are conflicts; --apply refuses all writes
      until they are resolved. No amount/name-only deduplication of native ledger rows.
      --sheet reads every tab through the Sheets API with the Google access token in
      DAPIER_ACCESS_TOKEN; <csv-dir> reads one <tab>.csv per tab instead.
  dataops bookkeeping classify [--since YYYY-MM-DD] [--apply]
      Fill a missing Type, Category or Period from the provider's other transactions
      when they all agree. Default --since 2025-01-01 (older tabs have no classification).

  dataops bookkeeping add-income --date YYYY-MM-DD --amount AMOUNT --currency CUR
      --counterparty NAME --reference REF --period YYYY-MM --category CATEGORY
      --comment TEXT [--apply]
      Add a non-sponsor income transaction such as an affiliate or platform payout.
      The reference is the idempotency key. Dry-run by default; --apply writes it.
  dataops bookkeeping add-income --type refund --date YYYY-MM-DD --amount AMOUNT
      --currency CUR --counterparty VENDOR --reference CREDIT-NOTE-NUMBER
      --comment TEXT [--category CATEGORY] [--document ID]... [--evidence FILE.pdf]...
      [--apply]
      Record a vendor refund or credit note credited to the vendor's balance without
      a bank transaction: a contra-expense expense row with subtype Refund and the key
      credit-note:<number>, the same classification the invoice intake uses, never a
      platform payout. --category defaults to Refund. --document links an already
      stored document as the row's evidence; --evidence uploads a PDF first. Both
      flags repeat, and relinking an already linked document does nothing.

  dataops bookkeeping pending-documents [--source-ref REF] [--json]
      List pending and cleanup-required uploads, including their document IDs and
      upload lease expiry. For a sponsor deal, use --source-ref sponsor-deal:<full-deal-id>.
  dataops bookkeeping cancel-document <document-id> [--apply]
      Clear an incomplete upload by its document ID once its upload lease expires.
      Dry-run by default.

  dataops bookkeeping facts [--retry] [--apply]
      Read each unattached invoice or receipt PDF that has not been read yet and keep
      its date, amount and provider, so the row details can suggest a match.
      --retry also re-reads documents an earlier run could not read.

  dataops bookkeeping allocations <transaction-id> [--json]
      Read the invoice rows (allocations) split out of one payment, each with its
      own document, plus the document links on the transaction. No writes.
  dataops bookkeeping allocations <transaction-id> --file ROWS.json --reason TEXT [--apply]
  dataops bookkeeping allocations <transaction-id> --clear --reason TEXT [--apply]
      Replace the whole set of invoice rows from a JSON array (each row needs
      documentId, counterparty and description; amounts are validated against the
      payment), or remove them all. A document can be allocated only once. The
      change is audited with the reason and guarded against concurrent edits.
      Dry-run by default; --apply writes. Keep ROWS.json outside this repository.
      Collapse duplicate rows into one by replacing the set with the rows to keep;
      then fix the inventory items with: dataops inventory --help

  dataops bookkeeping inventory-sync
      Catch the inventory up with the ledger: add items for physical purchases
      (computers, phones, audio, furniture, accessories) that have none yet. One
      payment that bought several things adds one item per invoice allocation
      row, and a payment whose recorded quantity is N adds N items at the unit
      price. A count that only appears in the description is never split;
      record those with: dataops inventory add --quantity N. Idempotent; items you removed or recorded by hand are never
      re-added. The monthly report pack runs the same sweep automatically.

  To void or restore a duplicate or owner-excluded zero invoice during month reconciliation (admin only):
  dataops reconcile void-ledger <ledger-id> --period YYYY-MM --reason TEXT (--duplicate-of <ledger-id> | --owner-decision) [--yes]
  dataops reconcile restore-ledger <ledger-id> --period YYYY-MM --reason TEXT [--yes]

Bookkeeping writes print a dry run unless --apply is given. Reconciliation void
and restore print a dry run unless --yes is given. Run the preview first and read it.

Sanctioned sheet pull without a Google token in the environment (run from the
dapier checkout; the google-data-pull skill exports one <tab>.csv per tab):
  python3 .agents/skills/google-data-pull/gpull.py --agent admin-os \\
    --as "drive datatalks" drive sheet <spreadsheet-id> --out-dir <csv-dir>
  node <dataops>/cli/bin/dataops.mjs bookkeeping sync <csv-dir>
Keep any CSV export outside this repository: it is private finance data.
`;

async function transactions(api, includeVoided = false) {
  const result = await api.get("/api/bookkeeping/transactions", includeVoided ? { query: { includeVoided: "true" } } : {});
  return Array.isArray(result?.items) ? result.items : [];
}

const label = (item) => `${item.tab}:${item.row}`;
const describe = (changes) =>
  Object.entries(changes)
    .map(([field, value]) => `${field}=${JSON.stringify(value)}`)
    .join(" ");

async function eachWithLimit(items, limit, work) {
  const queue = [...items];
  const failures = [];
  let done = 0;
  async function worker() {
    for (;;) {
      const item = queue.shift();
      if (!item) return;
      try {
        await work(item);
        done += 1;
      } catch (error) {
        failures.push({ item, error: error.message });
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, Math.max(items.length, 1)) }, worker));
  return { done, failures };
}

async function sheetRows(args) {
  if (typeof args.sheet === "string" && args.sheet) {
    const token = process.env.DAPIER_ACCESS_TOKEN;
    if (!token) throw new UsageError('--sheet needs a Google access token in DAPIER_ACCESS_TOKEN. The sanctioned route with no token in the environment exports the sheet to CSVs with the dapier google-data-pull skill (gpull.py), then runs `bookkeeping sync <csv-dir>`.');
    return fetchSheet(args.sheet, token);
  }
  if (args._[0]) return readSheetDir(args._[0]);
  throw new UsageError("Pass --sheet <spreadsheet-id> or the directory holding a CSV export.");
}

export async function sync(args, io) {
  const rows = await sheetRows(args);
  const api = apiFor(args);
  const ledger = await transactions(api);
  const invoiceLinks = [];
  const unresolved = new Set(rows.filter((row) => row.record).flatMap((row) => dataOpsReferences(row.record).ids)
    .filter((id) => /^[a-f0-9]{64}$/.test(id) && !ledger.some((item) => item.id === id || item.invoiceId === id || (item.sourceType === "invoice" && item.sourceKey === id))));
  for (const id of unresolved) {
    try {
      const invoice = await api.get(`/api/bookkeeping/invoices/${encodeURIComponent(id)}`);
      if (invoice.id === id && invoice.status === "confirmed" && invoice.ledgerTransactionId) invoiceLinks.push({ id, ledgerTransactionId: invoice.ledgerTransactionId });
    } catch (error) {
      // A missing draft remains an explicit planning conflict; access/transport
      // failures must not masquerade as absent source evidence.
      if (error.status !== 404) throw error;
    }
  }
  const plan = planSync(rows, ledger, { invoiceLinks });
  const counts = {
    sheetRows: rows.filter((row) => row.record).length,
    create: plan.creates.length,
    update: plan.updates.length,
    locked: plan.locked.length,
    unchanged: plan.unchanged,
    orphans: plan.orphans.length,
    skipped: plan.skipped.length,
    referenced: plan.references.length,
    conflicts: plan.conflicts.length,
  };
  const result = { mode: args.apply ? "apply" : "dry-run", counts, plan };
  if (args.apply && plan.conflicts.length) throw new UsageError(`Sync has ${plan.conflicts.length} unresolved DataOps reference conflicts; no writes performed. Run without --apply to inspect the plan.`);
  if (args.apply) {
    const created = await eachWithLimit(plan.creates, 4, (item) => api.post("/api/bookkeeping/transactions", item.record));
    const updated = await eachWithLimit(plan.updates, 4, (item) =>
      api.put(`/api/bookkeeping/transactions/${encodeURIComponent(item.id)}`, item.changes),
    );
    result.applied = { created: created.done, updated: updated.done };
    result.failures = [...created.failures, ...updated.failures].map(({ item, error }) => ({ row: label(item), error }));
  }
  if (!args.json) {
    if (!args.quiet) {
      for (const item of plan.creates) io.print(`create  ${label(item)}  ${item.record.transactionDate}  ${item.record.counterparty}  ${item.record.amount} ${item.record.currency}`);
      for (const item of plan.updates) io.print(`update  ${label(item)}  ${describe(item.changes)}`);
      for (const item of plan.locked) io.print(`locked  ${label(item)}  ${describe(item.changes)}  (sponsor deal ${item.sponsorDealId} holds this payment; not changed)`);
      for (const item of plan.orphans) io.print(`orphan  ${item.sourceKey}  ${item.transactionDate}  ${item.counterparty}  ${item.amount} ${item.currency}  (in DataOps, no longer in the sheet; left alone)`);
      for (const item of plan.references) io.print(`linked  ${label(item)}  existing ledger ${item.id}  ([dataops:${item.reference}]; unchanged)`);
      for (const item of plan.conflicts) io.print(`conflict ${label(item)}  ${item.reason}  ${item.reference || ""}`);
      for (const item of plan.skipped) io.print(`skip    ${label(item)}  ${item.skip}`);
    }
    io.print(`${result.mode}: ${Object.entries(counts).map(([name, value]) => `${name} ${value}`).join(", ")}`);
    if (result.applied) io.print(`applied: created ${result.applied.created}, updated ${result.applied.updated}, failed ${result.failures.length}`);
    for (const failure of result.failures || []) io.print(`failed  ${failure.row}  ${failure.error}`);
  }
  if (result.failures?.length) throw new Error(`${result.failures.length} sheet rows could not be written; rerun to retry.`);
  return result;
}

export async function classify(args, io) {
  const since = args.since === undefined ? "2025-01-01" : String(args.since);
  if (since && !/^\d{4}-\d{2}-\d{2}$/.test(since)) throw new UsageError("--since takes YYYY-MM-DD (or an empty value for all years).");
  const api = apiFor(args);
  const plan = planClassification(await transactions(api), { since });
  const result = { mode: args.apply ? "apply" : "dry-run", counts: { fill: plan.fills.length, locked: plan.locked.length, unresolved: plan.unresolved.length }, plan };
  if (args.apply) {
    const applied = await eachWithLimit(plan.fills, 4, (item) =>
      api.put(`/api/bookkeeping/transactions/${encodeURIComponent(item.id)}`, item.changes),
    );
    result.applied = { updated: applied.done };
    result.failures = applied.failures.map(({ item, error }) => ({ id: item.id, error }));
  }
  if (!args.json) {
    if (!args.quiet) {
      for (const item of plan.fills) io.print(`fill  ${item.transactionDate}  ${item.counterparty}  ${describe(item.changes)}`);
      for (const item of plan.unresolved) io.print(`open  ${item.transactionDate}  ${item.counterparty}  (no agreeing history)`);
    }
    io.print(`${result.mode}: fill ${plan.fills.length}, locked ${plan.locked.length} (sponsor payments), unresolved ${plan.unresolved.length}`);
    if (result.applied) io.print(`applied: updated ${result.applied.updated}, failed ${result.failures.length}`);
  }
  if (result.failures?.length) throw new Error(`${result.failures.length} transactions could not be classified; rerun to retry.`);
  return result;
}

export async function pendingDocuments(args, io) {
  if (args.sourceRef !== undefined && typeof args.sourceRef !== "string")
    throw new UsageError("--source-ref must specify a source reference");
  const result = await apiFor(args).get("/api/bookkeeping/documents/pending", { query: { sourceRef: args.sourceRef } });
  if (!args.json) {
    table(io, result.items, [
      ["Document ID", (item) => item.id], ["Status", (item) => item.status], ["Type", (item) => item.documentType],
      ["Source reference", (item) => item.sourceRef], ["Upload lease expires", (item) => item.uploadAuthorizationExpiresAt],
      ["Can cancel", (item) => item.canCancel ? "yes" : "no"],
    ], "No pending or cleanup-required documents.");
  }
  return result;
}

export async function cancelDocument(args, io) {
  const id = positional(args, 0, "dataops bookkeeping cancel-document <document-id> [--apply]");
  const result = { id, mode: args.apply ? "apply" : "dry-run" };
  if (args.apply) {
    const response = await apiFor(args).post(`/api/bookkeeping/documents/${encodeURIComponent(id)}/cancel`, {});
    result.outcome = response.outcome;
  }
  if (!args.json) io.print(args.apply ? `${id}: ${result.outcome}` : `Would cancel document ${id}. Use --apply to submit.`);
  return result;
}

export async function facts(args, io) {
  const api = apiFor(args);
  const listed = await api.get("/api/bookkeeping/documents");
  const pending = (Array.isArray(listed?.items) ? listed.items : []).filter(
    (document) =>
      document.status === "active" &&
      ["invoice", "receipt"].includes(document.documentType) &&
      !Number(document.linkRefCount || 0) &&
      (!document.facts || (args.retry && document.facts.method === "unreadable")),
  );
  const result = { mode: args.apply ? "apply" : "dry-run", counts: { unread: pending.length } };
  if (args.apply) {
    const methods = {};
    const applied = await eachWithLimit(pending, 2, async (document) => {
      const read = await api.post(`/api/bookkeeping/documents/${encodeURIComponent(document.id)}/facts`, {});
      const method = read?.facts?.method || "unknown";
      methods[method] = (methods[method] || 0) + 1;
    });
    result.applied = { read: applied.done, methods };
    result.failures = applied.failures.map(({ item, error }) => ({ id: item.id, error }));
  }
  if (!args.json) {
    io.print(`${result.mode}: ${pending.length} unattached invoices or receipts not read yet`);
    if (result.applied)
      io.print(`applied: read ${result.applied.read} (${Object.entries(result.applied.methods).map(([name, count]) => `${name} ${count}`).join(", ") || "none"}), failed ${result.failures.length}`);
  }
  if (result.failures?.length) throw new Error(`${result.failures.length} documents could not be read; rerun to retry.`);
  return result;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
const AMOUNT = /^(0|[1-9]\d{0,11})(?:\.(\d{1,2}))?$/;
const CURRENCY = /^[A-Za-z]{3}$/;

function incomeText(args, name, max = 300) {
  const value = args[name];
  if (typeof value !== "string" || !value.trim()) throw new UsageError(`--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} is required.`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw new UsageError(`--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} must be at most ${max} characters.`);
  return trimmed;
}

function validDate(value) {
  if (!DATE.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function incomeAmount(args) {
  const rawAmount = incomeText(args, "amount", 20);
  const amountParts = rawAmount.match(AMOUNT);
  if (!amountParts || (amountParts[1] === "0" && !Number(amountParts[2] || 0)))
    throw new UsageError("--amount must be a positive amount with up to two decimal places.");
  return `${amountParts[1]}.${(amountParts[2] || "").padEnd(2, "0")}`;
}

function platformIncomeRecord(args) {
  const date = incomeText(args, "date", 10);
  if (!validDate(date)) throw new UsageError("--date must be a real date in YYYY-MM-DD format.");
  const amount = incomeAmount(args);
  const currency = incomeText(args, "currency", 3).toUpperCase();
  if (!CURRENCY.test(currency)) throw new UsageError("--currency must be a 3-letter ISO code.");
  const counterparty = incomeText(args, "counterparty");
  const reference = incomeText(args, "reference", 280);
  const incomePeriod = incomeText(args, "period", 7);
  if (!MONTH.test(incomePeriod)) throw new UsageError("--period must be YYYY-MM.");
  const category = incomeText(args, "category");
  const comment = incomeText(args, "comment", 2000);
  return {
    transactionDate: date,
    counterparty,
    description: comment.slice(0, 300),
    amount,
    currency,
    entryType: "income",
    statementRef: reference,
    comment,
    incomePeriod,
    category,
    sourceType: "platform-payout",
    sourceKey: `platform-payout:${reference}`,
  };
}

function creditNoteRecord(args) {
  const date = incomeText(args, "date", 10);
  if (!validDate(date)) throw new UsageError("--date must be a real date in YYYY-MM-DD format.");
  const amount = incomeAmount(args);
  const currency = incomeText(args, "currency", 3).toUpperCase();
  if (!CURRENCY.test(currency)) throw new UsageError("--currency must be a 3-letter ISO code.");
  const counterparty = incomeText(args, "counterparty");
  const number = incomeText(args, "reference", 280);
  const category = args.category === undefined ? "Refund" : incomeText(args, "category");
  const comment = incomeText(args, "comment", 2000);
  return {
    transactionDate: date,
    counterparty,
    description: comment.slice(0, 300),
    amount,
    currency,
    entryType: "expense",
    subtype: "Refund",
    statementRef: number,
    comment,
    category,
    sourceType: "credit-note",
    sourceKey: `credit-note:${number}`,
  };
}

const INCOME_IDENTITY_FIELDS = [
  "transactionDate", "counterparty", "description", "amount", "currency", "entryType",
  "statementRef", "comment", "incomePeriod", "category", "sourceType", "sourceKey",
];

function checkIncomeIdentity(existing, expected, reference, kind) {
  const fields = expected.sourceType === "credit-note" ? [...INCOME_IDENTITY_FIELDS, "subtype"] : INCOME_IDENTITY_FIELDS;
  const differences = fields.filter((field) => existing[field] !== expected[field]);
  if (differences.length) {
    throw new UsageError(`Reference ${reference} already belongs to a ${kind} with different details (${differences.join(", ")}); existing row ${existing.id} was left unchanged.`);
  }
}

function repeatable(args, name) {
  const value = args[name];
  if (value === undefined) return [];
  const listed = Array.isArray(value) ? value : [value];
  const cleaned = listed.map((item) => String(item).trim()).filter(Boolean);
  if (cleaned.length !== listed.length) throw new UsageError(`--${name} takes a non-empty value.`);
  return cleaned;
}

export async function addIncome(args, io) {
  const type = args.type === undefined ? "platform-payout" : String(args.type);
  if (!["platform-payout", "refund"].includes(type))
    throw new UsageError("--type must be platform-payout or refund.");
  if (type === "refund" && args.period !== undefined)
    throw new UsageError("--period only applies to platform payouts; a credit note is booked on its date.");
  const kind = type === "refund" ? "credit note" : "platform payout";
  const transaction = type === "refund" ? creditNoteRecord(args) : platformIncomeRecord(args);
  const reference = transaction.statementRef;
  const documents = repeatable(args, "document");
  const evidenceFiles = repeatable(args, "evidence");
  const api = apiFor(args);
  const rows = await transactions(api);
  const existing = rows.find((item) => item.sourceKey === transaction.sourceKey);
  if (existing) checkIncomeIdentity(existing, transaction, reference, kind);
  let result;
  if (existing) {
    result = { mode: args.apply ? "apply" : "dry-run", outcome: "existing", transaction: existing };
  } else if (args.apply) {
    const saved = await api.post("/api/bookkeeping/transactions", transaction);
    checkIncomeIdentity(saved, transaction, reference, kind);
    result = { mode: "apply", outcome: "created", transaction: saved };
  } else {
    result = { mode: "dry-run", outcome: "would-create", transaction };
  }
  if (args.apply) {
    const uploaded = [];
    for (const file of evidenceFiles)
      uploaded.push(await storeDocument(api, file, { documentType: "other-evidence", sourceRef: transaction.sourceKey.slice(0, 160) }));
    const documentIds = [...documents, ...uploaded.map((store) => store.documentId)];
    if (documentIds.length) {
      const linked = await linkEvidence(api, result.transaction.id, documentIds);
      result.documents = [
        ...uploaded.map(({ documentId, reused }) => ({ documentId, linked: true, uploaded: !reused })),
        ...linked.filter(({ documentId }) => !uploaded.some((store) => store.documentId === documentId)).map(({ documentId, outcome }) => ({ documentId, linked: outcome !== "existing" })),
      ];
    }
  } else if (documents.length || evidenceFiles.length) {
    result.documents = [
      ...documents.map((documentId) => ({ documentId })),
      ...evidenceFiles.map((file) => ({ file })),
    ];
  }
  if (!args.json) {
    const item = result.transaction;
    io.print(`${result.mode}: ${result.outcome} ${kind} ${item.transactionDate}  ${item.amount} ${item.currency}  ${item.counterparty}  ${type === "refund" ? "number" : "reference"} ${reference}${item.addedAt ? `  added ${item.addedAt}` : ""}`);
    for (const document of result.documents || []) {
      const state = args.apply ? (document.linked ? "linked" : "already linked") : "would link";
      io.print(`  ${state} ${document.file ? `${document.file} as ` : ""}document ${document.documentId || "(dry run: upload first)"}`);
    }
  }
  return result;
}

export async function list(args, io) {
  if (args._.length) throw new UsageError("Usage: dataops bookkeeping list [--search TEXT] [--month YYYY-MM] [--limit N] [--json]");
  const month = args.month === undefined ? "" : String(args.month);
  if (month && !MONTH_ARG.test(month)) throw new UsageError("--month must be YYYY-MM.");
  const limit = args.limit === undefined ? 50 : Number(args.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new UsageError("--limit must be an integer between 1 and 1000.");
  const needle = args.search === undefined ? "" : String(args.search).trim().toLowerCase();
  const api = apiFor(args);
  const [items, summary] = await Promise.all([
    transactions(api, Boolean(needle)),
    month ? api.get("/api/finance/summary", { query: { year: month.slice(0, 4) } }) : null,
  ]);
  const booked = summary?.months.find((row) => row.month === month);
  const totals = booked && {
    month, incomeNetOfVat: booked.incomeNetOfVat, expensesNetOfVat: booked.expensesNetOfVat,
    netProfitExVat: booked.netProfitExVat, unconvertedCount: booked.unconvertedCount,
  };
  const entries = new Map(summary?.entries?.map((row) => [row.id, row]));
  const date = (item) => entries.get(item.id)?.date || item.paidDate || item.transactionDate || "";
  // Include Finance's statement-only operating items without inventing ledger IDs.
  const posted = new Set(items.map((item) => item.id));
  const projections = [...entries.values()].filter((row) =>
    row.bankKey && row.line === "operating" && row.month === month && !posted.has(row.id)
  ).map((row) => ({
    ...row, transactionDate: row.date, period: row.month, amountEur: row.eur,
    entryType: row.direction === "in" ? "income" : "expense", reconciliationOnly: true,
  }));
  const matched = [...items, ...projections].filter((item) => {
    if (month && !date(item).startsWith(month)) return false;
    if (item.line === "owner-pay" || entries.get(item.id)?.line === "owner-pay") return false;
    if (needle) {
      const haystack = [item.counterparty, item.description, item.statementRef, item.comment, item.id].filter(Boolean).join(" ").toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  }).sort((a, b) => date(b).localeCompare(date(a)));
  const shown = month && args.limit === undefined ? matched : matched.slice(0, limit);
  const result = { total: matched.length, items: shown, ...(totals ? { totals } : {}) };
  if (!args.json) {
    for (const item of result.items) {
      const kind = [item.entryType, item.subtype, item.category].filter(Boolean).join(" / ");
      io.print(`${date(item) || "          "}  ${String(item.amount ?? "").padStart(10)} ${String(item.currency || "").padEnd(3)}  ${item.counterparty || "(no counterparty)"}  ${item.description || ""}${kind ? `  [${kind}]` : ""}  ${item.id}${item.reconciliationOnly ? "  [statement only]" : ""}${item.voidStatus === "voided" ? `  [voided] ${item.voidReason || ""}` : ""}`);
    }
    io.print(`${result.total} ${result.total === 1 ? "row" : "rows"}${result.total > result.items.length ? `, first ${result.items.length} shown` : ""}.`);
  }
  if (!args.json && totals) {
    io.print(`Full ${month} · EUR excl. VAT · Income ${totals.incomeNetOfVat.toFixed(2)} · Expenses after credits ${totals.expensesNetOfVat.toFixed(2)} · Profit ${totals.netProfitExVat.toFixed(2)}`);
    if (totals.unconvertedCount) io.print(`${totals.unconvertedCount} without EUR conversion`);
  }
  return result;
}

export async function show(args, io) {
  if (args._.length !== 1 || !String(args._[0]).trim())
    throw new UsageError("Usage: dataops bookkeeping show <transaction-id> [--json]");
  const api = apiFor(args);
  const transaction = await api.get(`/api/bookkeeping/transactions/${encodeURIComponent(args._[0])}`);
  const linked = await api.get("/api/bookkeeping/links");
  const result = { ...transaction, links: linked.items.filter((link) => link.transactionId === transaction.id) };
  if (!args.json) io.print(JSON.stringify(result, null, 2));
  return result;
}

export async function set(args, io) {
  if (args._.length !== 1 || !String(args._[0]).trim())
    throw new UsageError("Usage: dataops bookkeeping set <transaction-id> [--category CATEGORY] [--subtype SUBTYPE] [--amount-eur AMOUNT --rate-source TEXT] [--apply]");
  const changes = {};
  for (const name of ["category", "subtype", "rateSource"]) {
    if (args[name] !== undefined) {
      const value = String(args[name]).trim();
      if (!value || value.length > 300) throw new UsageError(`--${name.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)} needs a non-empty value up to 300 characters.`);
      changes[name] = value;
    }
  }
  if (args.amountEur !== undefined) {
    const amount = String(args.amountEur).trim();
    if (!/^(0|[1-9]\d{0,11})(\.\d{1,4})?$/.test(amount) || Number(amount) <= 0)
      throw new UsageError("--amount-eur must be a positive decimal amount with up to four decimal places.");
    const decimalPlaces = amount.split(".")[1]?.length || 0;
    changes.amountEur = decimalPlaces > 2
      ? Number(amount).toFixed(4).replace(/0+$/, "").replace(/\.$/, "")
      : Number(amount).toFixed(2);
  }
  if (changes.rateSource && !changes.amountEur)
    throw new UsageError("--rate-source requires --amount-eur.");
  if (!Object.keys(changes).length)
    throw new UsageError("Pass at least one of --category, --subtype or --amount-eur.");

  const api = apiFor(args);
  const transaction = await api.get(`/api/bookkeeping/transactions/${encodeURIComponent(args._[0])}`);
  const result = {
    mode: args.apply ? "apply" : "dry-run",
    transactionId: transaction.id,
    changes,
    previous: Object.fromEntries(Object.keys(changes).map((field) => [field, transaction[field] ?? null])),
  };
  if (args.apply) {
    if (transaction.sourceType === "sponsor-receipt" && changes.amountEur) {
      if (changes.category || changes.subtype)
        throw new UsageError("Sponsor receipt conversion updates only accept --amount-eur and --rate-source.");
      result.transaction = await api.put(
        `/api/sponsor-crm/finance/receipts/${encodeURIComponent(transaction.id)}/conversion`,
        { amountEur: changes.amountEur, rateSource: changes.rateSource },
      );
    } else {
      const { category, subtype, ...other } = changes;
      const classification = { ...(category ? { category } : {}), ...(subtype ? { subtype } : {}) };
      const route = `/api/bookkeeping/transactions/${encodeURIComponent(transaction.id)}`;
      if (Object.keys(other).length) result.transaction = await api.put(route, other);
      if (Object.keys(classification).length) result.transaction = await api.put(`${route}/classification`, classification);
    }
  }
  if (!args.json) {
    io.print(`${result.mode}: ${args.apply ? "updated" : "would update"} ${transaction.id}  ${describe(changes)}`);
  }
  return result;
}

export async function allocations(args, io) {
  const usage = "Usage: dataops bookkeeping allocations <transaction-id> [--file ROWS.json | --clear] --reason TEXT [--apply] [--json]";
  if (args._.length !== 1 || !String(args._[0]).trim()) throw new UsageError(usage);
  if (args.file !== undefined && args.clear) throw new UsageError("Pass --file or --clear, not both.");
  const api = apiFor(args);
  const route = `/api/bookkeeping/transactions/${encodeURIComponent(args._[0])}/allocations`;
  const current = await api.get(route);
  if (args.file === undefined && !args.clear) {
    if (!args.json) io.print(JSON.stringify(current, null, 2));
    return current;
  }
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";
  if (!reason) throw new UsageError("--reason TEXT is required when changing allocations.");
  let rows = [];
  if (!args.clear) {
    if (typeof args.file !== "string") throw new UsageError("--file needs a path to a JSON array of allocation rows.");
    try {
      rows = JSON.parse(readFileSync(args.file, "utf8"));
    } catch (error) {
      throw new UsageError(`Could not read ${args.file} as JSON: ${error.message}`);
    }
    if (!Array.isArray(rows) || !rows.length) throw new UsageError("The file must hold a non-empty JSON array; use --clear to remove all rows.");
  }
  const body = { allocations: rows, reason, expectedUpdatedAt: current.updatedAt };
  const result = {
    mode: args.apply ? "apply" : "dry-run",
    transactionId: current.transactionId,
    from: current.allocations,
    to: rows,
  };
  if (args.apply) result.transaction = args.clear ? await api.delete(route, { reason, expectedUpdatedAt: current.updatedAt }) : await api.put(route, body);
  if (!args.json)
    io.print(`${result.mode}: ${args.apply ? "replaced" : "would replace"} ${current.allocations.length} with ${rows.length} allocation row(s) on ${current.transactionId}`);
  return result;
}

export async function inventorySync(args, io) {
  const api = apiFor(args);
  const result = await api.post("/api/bookkeeping/inventory/sweep", {});
  const outcome = {
    matched: result.matched,
    created: result.created,
    items: result.items,
  };
  if (!args.json) {
    io.print(`${result.created} new ${result.created === 1 ? "item" : "items"} from ${result.matched} physical ${result.matched === 1 ? "purchase" : "purchases"}`);
    for (const item of result.items)
      io.print(`  ${item.acquisitionDate}  ${String(item.type || "").padEnd(10)}  ${item.name}${item.allocationId ? " (allocation)" : ""}`);
  }
  return outcome;
}

const MONTH_ARG = /^\d{4}-(0[1-9]|1[0-2])$/;
const rowsText = (count) => `${count} ${count === 1 ? "row" : "rows"}`;

function reviewLine(row) {
  const what = row.review === "pending"
    ? `pending review${row.classified === false ? ", no category" : ""}`
    : "no category";
  return `  ${row.date || "          "}  ${String(row.amount || "").padStart(10)} ${String(row.currency || "").padEnd(3)}  ${row.counterparty || "(no counterparty)"}  [${what}]  ${row.id}${row.needs ? `\n      ${row.needs}` : ""}`;
}

export async function review(args, io) {
  const period = String(args._[0] || "");
  if (args._.length !== 1 || !MONTH_ARG.test(period)) throw new UsageError("Usage: dataops bookkeeping review YYYY-MM [--json]");
  const state = await apiFor(args).get("/api/bookkeeping/review", { query: { period } });
  if (!args.json) {
    const blocking = state.rows.filter((row) => row.review === "pending" || row.classified === false);
    if (state.ready) io.print(`${period}: every row is reviewed and classified; the accountant outputs are available.`);
    else {
      io.print(`${period}: ${[state.pending ? `${rowsText(state.pending)} pending review` : "", state.unclassified ? `${rowsText(state.unclassified)} without a category` : ""].filter(Boolean).join(", ")}. The accountant outputs are refused until both are zero.`);
      for (const row of blocking) io.print(reviewLine(row));
    }
  }
  return state;
}

export async function accountantReport(args, io) {
  const period = String(args._[0] || "");
  const format = args.format === undefined ? "csv" : String(args.format);
  if (args._.length !== 1 || !MONTH_ARG.test(period) || !["csv", "tsv", "html"].includes(format))
    throw new UsageError("Usage: dataops bookkeeping accountant-report YYYY-MM [--format csv|tsv|html] [--json]");
  const result = await apiFor(args).get("/api/bookkeeping/reports/accountant", { query: { period, format } });
  if (args.json) return result;
  // Bare content, no header: the report is meant to be piped to a file.
  io.print(String(result.content ?? "").replace(/\n$/, ""));
  return result;
}

export async function vatReport(args, io) {
  const year = args.year === undefined ? "" : String(args.year);
  if (args._.length || (year && !/^\d{4}$/.test(year)))
    throw new UsageError("Usage: dataops bookkeeping vat-report [--year YYYY] [--json]");
  const result = await apiFor(args).get("/api/bookkeeping/reports/vat", { query: { year: year || undefined } });
  if (args.json) return result;
  const money = (value) => Number(value || 0).toFixed(2);
  table(io, result.months || [], [
    ["MONTH", (row) => row.month],
    ["CURRENCY", (row) => row.currency],
    ["OUTPUT VAT", (row) => money(row.outputVat)],
    ["INPUT VAT", (row) => money(row.inputVat)],
    ["NET", (row) => money(row.net)],
    ["ROWS", (row) => row.transactionCount],
  ], `No VAT rows${year ? ` in ${year}` : ""}.`);
  const transactions = result.transactions?.length ?? 0;
  io.print(`${transactions} ${transactions === 1 ? "transaction" : "transactions"} with VAT${year ? ` in ${year}` : ""}.`);
  return result;
}

export async function reports(args, io) {
  if (args._.length) throw new UsageError("Usage: dataops bookkeeping reports [--json]");
  const result = await apiFor(args).get("/api/bookkeeping/reports");
  if (args.json) return result;
  const items = [...(result.items || [])].sort((a, b) => String(b.month || "").localeCompare(String(a.month || "")));
  table(io, items, [
    ["MONTH", (item) => item.month],
    ["STATUS", (item) => item.status],
    ["TRANSACTIONS", (item) => item.reconciliation?.transactionCount ?? item.transactionIds?.length ?? ""],
    ["EXCLUDED", (item) => item.reconciliation?.excludedTransactionCount ?? ""],
    ["DOCUMENTS", (item) => item.reconciliation?.documentCount ?? item.documentIds?.length ?? ""],
    ["ARCHIVE", (item) => item.archiveDocumentId || ""],
    ["ID", (item) => item.id],
  ], "No monthly report snapshots yet.");
  io.print(`${items.length} ${items.length === 1 ? "snapshot" : "snapshots"}.`);
  return result;
}

async function changeReview(args, io, action) {
  const undo = action === "undo";
  const usage = undo
    ? "Usage: dataops bookkeeping unmark-reviewed YYYY-MM <row-id>... [--apply]"
    : "Usage: dataops bookkeeping mark-reviewed YYYY-MM (<row-id>... | --all) [--apply]";
  const [period, ...named] = args._.map(String);
  if (!MONTH_ARG.test(period || "") || (undo && args.all) || (args.all ? named.length > 0 : named.length === 0)) throw new UsageError(usage);
  const api = apiFor(args);
  const isPrefix = (id) => /^[0-9a-f]{8,63}$/.test(id);
  let ids = named;
  if (!args.all && named.some(isPrefix)) {
    const { rows } = await api.get("/api/bookkeeping/review", { query: { period } });
    const rowIds = new Set(rows.map((row) => row.id));
    ids = [...new Set(named.map((id) => {
      if (!isPrefix(id) || rowIds.has(id)) return id;
      const matches = [...rowIds].filter((full) => full.startsWith(id));
      if (!matches.length) throw new UsageError(`No review row matches "${id}" in ${period}.`);
      if (matches.length > 1) throw new UsageError(`Ambiguous review row "${id}" in ${period}. Use the full ID.`);
      return matches[0];
    }))];
  }
  if (args.all) {
    const state = await api.get("/api/bookkeeping/review", { query: { period } });
    ids = state.rows.filter((row) => row.kind === "transaction" && row.review === "pending").map((row) => row.id);
  }
  const result = { mode: args.apply ? "apply" : "dry-run", period, action: undo ? "unmark-reviewed" : "mark-reviewed", ids };
  if (args.apply && ids.length) {
    const saved = await api.post(`/api/bookkeeping/review/${undo ? "undo" : "mark"}`, { period, ids });
    result.changed = saved.changed;
    result.pending = saved.state.pending;
    result.unclassified = saved.state.unclassified;
    result.ready = saved.state.ready;
  }
  if (!args.json) {
    const verb = undo ? "set back to pending" : "marked reviewed";
    if (!ids.length) io.print(`${period}: no row is ready to be ${verb}.`);
    else if (!args.apply) io.print(`dry-run: would have ${rowsText(ids.length)} of ${period} ${verb}. Add --apply to write.`);
    else io.print(`${period}: ${rowsText(result.changed)} ${verb}. Still pending review: ${result.pending}; without a category: ${result.unclassified}.`);
  }
  return result;
}

export const markReviewed = (args, io) => changeReview(args, io, "mark");
export const unmarkReviewed = (args, io) => changeReview(args, io, "undo");

export const commands = { list, show, set, review, "accountant-report": accountantReport, "vat-report": vatReport, reports, "mark-reviewed": markReviewed, "unmark-reviewed": unmarkReviewed, allocations, sync, classify, "pending-documents": pendingDocuments, "cancel-document": cancelDocument, facts, "add-income": addIncome, "inventory-sync": inventorySync };

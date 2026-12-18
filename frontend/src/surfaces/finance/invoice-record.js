// One forwarded invoice as a record in the review queue's detail pane (dakit
// record detail). The pane head carries the provider as the title; the record
// starts at its context: what the invoice is for, one state badge with the
// amount, the date and the number, then the step that is left with its one
// filled button, the values to check, and publication and history closed.
import { recordLayout } from "../../core/record.js";

// name -> [label, input type]
export const INVOICE_FIELD_LABELS = Object.freeze({
  counterparty: ["Provider"],
  description: ["What it is for"],
  invoiceNumber: ["Invoice number or reference"],
  transactionDate: ["Date sent", "date"],
  amount: ["Amount", "number"],
  currency: ["Currency"],
  paidDate: ["Date paid", "date"],
  amountEur: ["Paid in EUR", "number"],
  paymentEvidence: ["Payment evidence"],
  statementRef: ["Statement reference"],
  accountContext: ["Merchant account"],
  netAmount: ["Net amount", "number"],
  vatAmount: ["VAT amount", "number"],
  vatRate: ["VAT rate, %", "number"],
  reverseCharge: ["Reverse charge"],
  grossAmountEur: ["Gross in EUR, estimate", "number"],
  netAmountEur: ["Net in EUR, estimate", "number"],
  vatAmountEur: ["VAT in EUR, estimate", "number"],
  subtype: ["Type"],
  category: ["Category"],
  period: ["Period"],
  quantity: ["Count", "number"],
  archiveRequired: ["Archive the original PDF"],
  archiveExceptionReason: ["Why the PDF is not archived"],
  comment: ["Comment"],
});

// What the reviewer checks first, then what is rarely touched (closed).
const FIELD_GROUPS = Object.freeze([
  { key: "invoice", title: "Invoice", fields: ["counterparty", "description", "invoiceNumber", "transactionDate", "amount", "currency"] },
  {
    key: "payment",
    title: "Payment",
    hint: "Enter what the bank took, in EUR, and where that shows. Amounts are positive; an estimate is not payment evidence.",
    fields: ["paidDate", "amountEur", "paymentEvidence", "statementRef", "accountContext"],
  },
  {
    key: "tax",
    title: "Tax and EUR estimate",
    closed: true,
    fields: ["netAmount", "vatAmount", "vatRate", "reverseCharge", "grossAmountEur", "netAmountEur", "vatAmountEur"],
  },
  {
    key: "filing",
    title: "Classification and archive",
    closed: true,
    fields: ["subtype", "category", "period", "quantity", "archiveRequired", "archiveExceptionReason", "comment"],
  },
]);

const DOCUMENT_KINDS = { invoice: "Invoice", receipt: "Receipt", credit_note: "Credit note", other: "Document" };
const DESTINATIONS = { sheets: "Expense sheet", dropbox: "Archive" };
const DESTINATION_STATES = { pending: "Waiting", unknown: "Not confirmed", verified: "Published", blocked: "Blocked", skipped: "Skipped" };
const AUDIT_ACTIONS = {
  staged: "Received",
  corrected: "Values corrected",
  "fields-verified": "Verified",
  verified: "Verified",
  confirmed: "Confirmed",
  "automatically-confirmed": "Confirmed automatically",
  "publication-attempt": "Publication attempted",
  published: "Published",
  "re-extracted": "Values re-extracted from the PDF",
  "re-extraction-failed": "Re-extraction failed",
  rejected: "Rejected",
  "document-replaced": "PDF replaced",
};
const BLANK_CONVERSION_ISSUE = /^blank conversion/i;

const plainWords = (value) => String(value || "").replace(/[-_]+/g, " ").replace(/^./, (first) => first.toUpperCase());

/** "2026-12-01" (or a timestamp) as "1 Dec 2026". */
export function invoiceDate(value) {
  const iso = String(value || "").slice(0, 10);
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso) || Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(parsed);
}

function invoiceDateTime(value) {
  const parsed = new Date(String(value || ""));
  if (Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC",
  }).format(parsed);
}

/** "1190.00", "EUR" as "1,190.00 EUR". */
export function invoiceMoney(amount, currency) {
  if (amount === undefined || amount === null || amount === "") return "";
  const number = Number(amount);
  const text = Number.isFinite(number)
    ? new Intl.NumberFormat("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(number)
    : String(amount);
  return `${text} ${currency || ""}`.trim();
}

const isDate = (value) => /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(value));
const isMoney = (value) => /^(0|[1-9]\d{0,9})(\.\d{1,2})?$/.test(value) && Number(value) > 0;

/** The values an invoice still needs before it can be verified (the server's rule). */
export function invoiceMissingFields(fields = {}) {
  const text = (name) => String(fields[name] ?? "").trim();
  const missing = ["counterparty", "description", "paymentEvidence", "invoiceNumber", "accountContext"].filter((name) => !text(name));
  for (const name of ["transactionDate", "paidDate"]) if (!isDate(text(name))) missing.push(name);
  for (const name of ["amount", "amountEur"]) if (!isMoney(text(name))) missing.push(name);
  if (!/^[A-Z]{3}$/.test(text("currency"))) missing.push("currency");
  if (fields.archiveRequired === false && !text("archiveExceptionReason")) missing.push("archiveExceptionReason");
  return missing;
}

/** One lifecycle badge; a second only for what blocks or needs a look. */
export function invoiceStateBadges(record) {
  if (record.status === "confirmed") {
    return record.publicationStatus === "complete"
      ? [{ label: "Published", tone: "success" }]
      : [{ label: "Verified", tone: "success" }, { label: "Not published", tone: "danger" }];
  }
  if (record.status === "rejected") return [{ label: "Rejected" }];
  const flag = record.extraction?.blankConversion === true
    ? { label: "Original needed", tone: "warning" }
    : record.duplicateInvoiceIds?.length ? { label: "Possible duplicate", tone: "warning" } : null;
  return [{ label: "To review", tone: "info" }, flag].filter(Boolean);
}

export function invoiceTitle(record) {
  return String(record.fields?.counterparty || "").trim() || "Unidentified provider";
}

/** Values can be re-read from the PDF once, before anyone corrected them. */
export function invoiceReextractEligible(record) {
  return record.status === "pending"
    && !(record.audit || []).some((item) => ["corrected", "re-extracted"].includes(item.action));
}

/** Who did it, as a name: never an account id. */
function actorName(actor, people) {
  if (!actor) return "";
  if (people?.[actor]) return people[actor];
  if (actor === "email-intake") return "Email intake";
  if (actor === "system") return "DataOps";
  return /^[0-9a-f-]{16,}$/i.test(actor) || actor === "authenticated-operator" ? "An operator" : actor;
}

/**
 * The step that is left. `missing` is the live list while the form is being
 * edited; `more` is how many other invoices still wait for review.
 */
export function invoiceNextMarkup(record, { missing = record.missingEvidence || [], dirty = false, nextId = "", more = 0 } = {}) {
  const base = { attributes: "data-invoice-next" };
  if (record.status === "pending") {
    const ready = missing.length === 0;
    return recordLayout.nextMarkup({
      ...base,
      text: ready ? "Check the values against the PDF, then verify" : "Fill in what is missing before verifying",
      meta: ready
        ? `Verifying ${dirty ? "saves your changes and " : ""}publishes to the expense sheet and the archive.`
        : missing.map((name) => INVOICE_FIELD_LABELS[name]?.[0] || plainWords(name)).join(", "),
      action: { label: "Verify and publish", variant: "primary", disabled: !ready, attributes: "data-invoice-verify" },
    });
  }
  if (record.status === "confirmed" && record.publicationStatus !== "complete") {
    const failed = Object.values(record.destinations || {}).find((destination) => destination?.error);
    return recordLayout.nextMarkup({
      ...base,
      text: "Publication did not finish",
      meta: failed?.error || record.publicationError || "Open Publication below to see what is left.",
      action: { label: "Retry publication", variant: "primary", attributes: 'data-invoice-action="retry"' },
    });
  }
  const done = record.status === "confirmed" ? "Published" : "Rejected";
  return recordLayout.nextMarkup({
    ...base,
    idle: true,
    text: more ? `${done}. ${more} more to review.` : `${done}. Nothing left to do.`,
    action: nextId ? { label: "Next invoice", attributes: `data-invoice-open="${nextId}"` } : null,
  });
}

const WIDE_FIELDS = new Set(["counterparty", "description", "paymentEvidence", "archiveExceptionReason", "comment"]);

function fieldControl(name, record, e) {
  const [label, type = "text"] = INVOICE_FIELD_LABELS[name];
  const value = record.fields?.[name];
  const needed = (record.missingEvidence || []).includes(name);
  // The marker follows the values while they are edited (invoices.js).
  const head = `<span class="dk-label">${label} <span class="invoice-field__needed" data-invoice-needed="${name}"${needed ? "" : " hidden"}>needed</span></span>`;
  if (name === "reverseCharge") {
    return `<label class="invoice-field">${head}<select class="dk-select" name="reverseCharge">
      <option value="false"${value !== true ? " selected" : ""}>No</option>
      <option value="true"${value === true ? " selected" : ""}>Yes</option></select></label>`;
  }
  if (name === "archiveRequired") {
    return `<label class="invoice-field">${head}<select class="dk-select" name="archiveRequired">
      <option value="true"${value !== false ? " selected" : ""}>Required</option>
      <option value="false"${value === false ? " selected" : ""}>Reviewed exception</option></select></label>`;
  }
  return `<label class="invoice-field${WIDE_FIELDS.has(name) ? " invoice-field--wide" : ""}">${head}<input class="dk-input${
    type === "number" ? " dk-mono" : ""}" name="${name}" type="${type}"${type === "number" ? ' step="any"' : ""} value="${e(value)}" /></label>`;
}

function factValue(name, record) {
  const value = record.fields?.[name];
  if (name === "reverseCharge") return value === true ? "Yes" : "";
  if (name === "archiveRequired") return value === false ? "Reviewed exception" : "";
  if (value === undefined || value === null || value === "") return "";
  const type = INVOICE_FIELD_LABELS[name][1];
  if (type === "date") return invoiceDate(value);
  if (name === "amountEur" || /Eur$/.test(name)) return { text: invoiceMoney(value, "EUR"), data: true };
  if (name === "netAmount" || name === "vatAmount") return { text: invoiceMoney(value, record.fields?.vatCurrency || record.fields?.currency), data: true };
  return type === "number" ? { text: String(value), data: true } : String(value);
}

function groupMeta(group, record) {
  const fields = record.fields || {};
  const parts = group.key === "tax"
    ? [
      fields.vatRate ? `VAT ${fields.vatRate}%` : "",
      fields.reverseCharge === true ? "Reverse charge" : "",
      fields.grossAmountEur ? `about ${invoiceMoney(fields.grossAmountEur, "EUR")}` : "",
    ]
    : [fields.category, fields.subtype, fields.period, fields.archiveRequired === false ? "PDF not archived" : ""];
  return parts.filter(Boolean).join(" · ") || "Not filled in";
}

function exchangeRateLine(record, e) {
  const fields = record.fields || {};
  if (!fields.exchangeRate) return "";
  return `<p class="invoice-record__quiet">Rate used: <span class="dk-mono">${e(fields.exchangeRate)}</span> ${e(fields.currency)} per EUR${
    fields.exchangeRateSource ? `, ${e(fields.exchangeRateSource)}` : ""}${
    fields.exchangeRateDate ? `, ${e(invoiceDate(fields.exchangeRateDate))}` : ""}</p>`;
}

// The head already states the provider, what it is for, the amount, the date
// and the number: a read-only record does not list them again.
const STATED_IN_HEAD = new Set(["counterparty", "description", "invoiceNumber", "transactionDate", "amount", "currency"]);

function groupBody(group, record, editable, e) {
  const extra = group.key === "tax" ? exchangeRateLine(record, e) : "";
  if (editable) {
    return `${group.hint ? `<p class="invoice-record__quiet">${group.hint}</p>` : ""}
      <div class="invoice-fields">${group.fields.map((name) => fieldControl(name, record, e)).join("")}</div>${extra}`;
  }
  const facts = recordLayout.factsMarkup(group.fields
    .filter((name) => !STATED_IN_HEAD.has(name))
    .map((name) => [INVOICE_FIELD_LABELS[name][0], factValue(name, record)]));
  return facts + extra;
}

function checkFirstMarkup(record, { siblings = {} } = {}, e) {
  if (record.status !== "pending") return "";
  const notes = [];
  if (record.extraction?.blankConversion === true) {
    notes.push("The PDF came through blank. Ask the sender for the original before completing this invoice.");
  }
  const duplicates = record.duplicateInvoiceIds || [];
  if (duplicates.length) {
    const links = duplicates.map((id, index) =>
      `<a href="/bookkeeping?view=invoices&amp;invoice=${e(id)}" data-invoice-open="${e(id)}">${e(siblings[id] || `draft ${index + 2}`)}</a>`);
    notes.push({ html: `Same provider and invoice number as ${links.join(", ")}. Both stay in the queue until one is rejected.` });
  }
  for (const issue of record.extraction?.issues || []) if (!BLANK_CONVERSION_ISSUE.test(issue)) notes.push(issue);
  if (!notes.length) return "";
  return `<div class="dk-callout dk-callout--warning invoice-record__check" role="note" data-invoice-check>
    <ul>${notes.map((note) => `<li>${typeof note === "string" ? e(note) : note.html}</li>`).join("")}</ul></div>`;
}

function publicationDisclosure(record, people, e, open) {
  const rows = Object.entries(record.destinations || {})
    .sort(([a], [b]) => (a === "sheets" ? -1 : b === "sheets" ? 1 : 0))
    .map(([name, destination]) => {
      const state = DESTINATION_STATES[destination.state] || plainWords(destination.state);
      return [DESTINATIONS[name] || plainWords(name), {
        html: `${e(state)}${destination.reference ? `: ${e(destination.reference)}` : ""}${
          destination.error ? `<p class="invoice-record__error" role="alert">${e(destination.error)}</p>` : ""}`,
      }, state];
    });
  const verified = record.verification
    ? `${actorName(record.verification.actor, people)}, ${invoiceDateTime(record.verification.at)}`
    : "";
  return recordLayout.disclosureMarkup({
    title: "Publication",
    meta: record.status === "pending"
      ? "Not published yet"
      : record.status === "rejected" ? "Not published" : rows.map(([name, , state]) => `${name}: ${state.toLowerCase()}`).join(" · "),
    open,
    attributes: 'data-invoice-section="publication"',
    bodyHtml: recordLayout.factsMarkup([["Values verified by", verified], ...rows.map(([name, value]) => [name, value])]),
  });
}

/** How the values were read, in plain words. */
function extractionMethod(method) {
  const name = String(method || "manual");
  if (name === "manual") return "Nothing read automatically";
  if (name === "email-hints") return "Taken from the email";
  if (name.startsWith("deterministic")) return "Read by the provider's layout";
  return /llm/i.test(name) ? "Read by the model" : plainWords(name);
}

function sourceDisclosure(record, e, open) {
  const evidence = record.extraction?.evidence || [];
  const method = extractionMethod(record.extraction?.method);
  const found = evidence.length
    ? `<ul class="invoice-record__list">${evidence.map((line) => `<li>${e(line)}</li>`).join("")}</ul>`
    : '<p class="invoice-record__quiet">Nothing was read from the PDF.</p>';
  return recordLayout.disclosureMarkup({
    title: "What was read from the PDF",
    meta: `${method}${evidence.length ? ` · ${evidence.length} ${evidence.length === 1 ? "value" : "values"} found` : ""}`,
    open,
    attributes: 'data-invoice-section="source"',
    bodyHtml: `${found}${record.source?.checksum
      ? '<div><button type="button" class="dk-button dk-button--secondary dk-button--sm" data-invoice-copy-checksum>Copy PDF checksum</button></div>'
      : ""}`,
  });
}

function historyDisclosure(record, people, e, open) {
  const audit = record.audit || [];
  if (!audit.length) return "";
  const line = (item) => `${AUDIT_ACTIONS[item.action] || plainWords(item.action)} by ${actorName(item.actor, people)}`;
  const last = audit[audit.length - 1];
  const rows = [...audit].reverse().map((item) => `<li class="invoice-record__event">
      <span>${e(line(item))}</span>
      <span class="invoice-record__event-meta"><span class="dk-mono">${e(invoiceDateTime(item.at))}</span> · revision ${e(item.revision)}</span>
    </li>`).join("");
  return recordLayout.disclosureMarkup({
    title: "History",
    meta: `Last: ${line(last).replace(/^./, (first) => first.toLowerCase())}, ${invoiceDate(last.at)}`,
    open,
    attributes: 'data-invoice-section="history"',
    bodyHtml: `<ul class="invoice-record__list invoice-record__events">${rows}</ul>`,
  });
}

/**
 * The invoice as a record. `siblings` names other drafts by id, `people`
 * names accounts by id, `isOpen(key, fallback)` remembers opened rows.
 */
export function invoiceRecordMarkup(record, escapeHtml, options = {}) {
  const e = (value) => escapeHtml(String(value ?? ""));
  const { people = {}, isOpen = (key, fallback) => fallback } = options;
  const fields = record.fields || {};
  const editable = record.status === "pending";
  const kind = DOCUMENT_KINDS[record.extraction?.documentType] || "Invoice";
  const description = String(fields.description || "").trim();
  const missing = record.missingEvidence || [];
  const sections = FIELD_GROUPS.filter((group) => !group.closed)
    .map((group) => ({ group, body: groupBody(group, record, editable, e) }))
    .filter(({ body }) => body)
    .map(({ group, body }) => recordLayout.sectionMarkup({ title: group.title, bodyHtml: body, attributes: `data-invoice-group="${group.key}"` }))
    .join("");
  const groups = FIELD_GROUPS.filter((group) => group.closed)
    .map((group) => ({ group, body: groupBody(group, record, editable, e) }))
    .filter(({ body }) => body)
    .map(({ group, body }) => recordLayout.disclosureMarkup({
      title: group.title,
      meta: groupMeta(group, record),
      // A value the invoice still needs is never hidden in a closed row.
      open: isOpen(group.key, editable && group.fields.some((name) => missing.includes(name))),
      attributes: `data-invoice-section="${group.key}"`,
      bodyHtml: body,
    })).join("");
  const disclosures = `<div class="dk-disclosures">${groups}${publicationDisclosure(record, people, e, isOpen("publication", false))}${
    sourceDisclosure(record, e, isOpen("source", false))}${historyDisclosure(record, people, e, isOpen("history", false))}</div>`;
  const save = editable
    ? `<div class="invoice-record__save"><button type="submit" class="dk-button dk-button--secondary" data-invoice-save disabled>Save changes</button>
        <span class="invoice-record__quiet" data-invoice-unsaved hidden>Not saved yet</span></div>`
    : "";
  const main = `${checkFirstMarkup(record, options, e)}${sections}${save}${disclosures}`;
  return recordLayout.markup({
    className: "invoice-record",
    attributes: `data-invoice-record="${e(record.id)}"`,
    headHtml: recordLayout.headMarkup({
      context: description ? `${kind} · ${description}` : kind,
      status: invoiceStateBadges(record),
      facts: [
        fields.amount ? { text: invoiceMoney(fields.amount, fields.currency), data: true } : "No amount yet",
        fields.transactionDate ? `Sent ${invoiceDate(fields.transactionDate)}` : "",
        fields.invoiceNumber ? { text: fields.invoiceNumber, data: true } : "",
      ],
      secondary: [{ label: "Open PDF", attributes: "data-invoice-document" }],
      more: [
        invoiceReextractEligible(record) ? { label: "Re-read values from the PDF", attributes: 'data-invoice-action="reextract"' } : null,
        editable ? { label: "Reject invoice…", danger: true, attributes: "data-invoice-reject" } : null,
      ],
    }),
    nextHtml: invoiceNextMarkup(record, options),
    mainHtml: editable ? `<form class="invoice-record__form" data-invoice-fields novalidate>${main}</form>` : main,
  });
}

/** The values the form holds, as the invoice API takes them. */
export function invoiceFormValues(form) {
  const values = Object.fromEntries(new FormData(form));
  for (const key of ["amount", "amountEur"]) values[key] = String(values[key] || "").trim() || null;
  values.quantity = values.quantity === "" || values.quantity === undefined ? null : Number(values.quantity);
  values.archiveRequired = values.archiveRequired === "true";
  values.reverseCharge = values.reverseCharge === "true";
  return values;
}

const QUEUE_RANK = { pending: 0, confirmed: 1, rejected: 2 };
/** Invoices to review first, oldest first inside each state. */
export function orderInvoiceQueue(items) {
  return [...items].sort((a, b) =>
    (QUEUE_RANK[a.status] ?? 3) - (QUEUE_RANK[b.status] ?? 3)
    || String(a.fields?.transactionDate || "9999").localeCompare(String(b.fields?.transactionDate || "9999")));
}

/** How one draft is named where another record points at it. */
export function invoiceShortName(record) {
  return [invoiceTitle(record), invoiceMoney(record.fields?.amount, record.fields?.currency), invoiceDate(record.fields?.transactionDate)]
    .filter(Boolean).join(", ");
}

/** The queue as list rows: provider, state, amount and date, then what it is for. */
export function invoiceQueueMarkup(items, escapeHtml, { selectedId = "" } = {}) {
  const e = (value) => escapeHtml(String(value ?? ""));
  if (!items.length) {
    return `<div class="dk-empty dk-empty--compact"><p class="dk-empty__title">No invoices received.</p>
      <p class="dk-empty__desc">Forward an invoice PDF to the intake address and it appears here with the values read from it.</p></div>`;
  }
  const rows = orderInvoiceQueue(items).map((record) => {
    const [state, flag] = invoiceStateBadges(record);
    const badge = (item) => `<span class="dk-badge dk-badge--${item.tone}">${e(item.label)}</span>`;
    const description = String(record.fields?.description || "").trim();
    return `<li><a class="dk-split__item invoice-queue__row" href="/bookkeeping?view=invoices&amp;invoice=${e(record.id)}"
        data-review-invoice="${e(record.id)}"${record.id === selectedId ? ' aria-current="true"' : ""}>
      <span class="dk-split__name">${e(invoiceTitle(record))}</span>
      <span class="dk-split__meta">${record.status === "pending" ? badge(state) : `<span>${e(state.label)}</span>`}${flag ? badge(flag) : ""}${
        record.fields?.amount ? `<span class="dk-mono">${e(invoiceMoney(record.fields.amount, record.fields.currency))}</span>` : ""}${
        record.fields?.transactionDate ? `<span class="dk-mono">${e(invoiceDate(record.fields.transactionDate))}</span>` : ""}</span>
      ${description ? `<span class="invoice-queue__what">${e(description)}</span>` : ""}
    </a></li>`;
  }).join("");
  return `<ul class="dk-split__items" aria-label="Forwarded invoices">${rows}</ul>`;
}

const CHECK_NAMES = { "source-storage": "Source storage", "publication-config": "Publication settings" };
/** Whether verified invoices can publish right now, as a closed row under the list. */
export function invoiceReadinessMarkup(readiness, escapeHtml) {
  const e = (value) => escapeHtml(String(value ?? ""));
  const checks = readiness?.checks || [];
  const blocked = checks.filter((check) => !check.ready).length;
  return `<details class="invoice-readiness" data-invoice-readiness>
    <summary>${readiness?.error ? "Publication could not be checked" : readiness?.ready
      ? "Publication is ready" : `Publication is blocked · ${blocked} ${blocked === 1 ? "check" : "checks"}`}</summary>
    ${readiness?.error ? `<p>${e(readiness.error)}</p>` : `<ul>${checks.map((check) =>
      `<li>${e(CHECK_NAMES[check.name] || plainWords(check.name))}: ${check.ready ? "ready" : "needs attention"}${
        check.ready ? "" : `<span class="invoice-readiness__why">${e(check.message)}</span>`}</li>`).join("")}</ul>`}
  </details>`;
}

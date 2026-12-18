// The two records of the Documents area on the shared record layout (dakit
// record detail): a library document and a signing request. Both open in a
// dialog over their list, so the dialog head carries the record's name and
// the record below starts at its context line: what kind of thing it is and
// where it belongs, one state badge with a few plain facts, the one step
// most people take, then the details. They read as siblings on purpose.
import { canOfferPath } from "../core/access.js";
import { recordLayout } from "../core/record.js";

export const DOC_TYPES = [
  ["certificate", "Certificate"],
  ["contract", "Contract"],
  ["filing", "Filing"],
  ["policy", "Policy"],
  ["report", "Report"],
  ["evidence", "Evidence"],
  ["other", "Other"],
];

export const LIFECYCLES = [
  ["long-lived", "Long-lived"],
  ["task-only", "Task-only"],
];

export const libraryRecordPath = (id) => `/documents?document=${encodeURIComponent(id)}`;
export const signingRecordPath = (id) => `/documents/signing?request=${encodeURIComponent(id)}`;

export function docTypeLabel(value) {
  return DOC_TYPES.find(([id]) => id === value)?.[1] || "Other";
}

export function lifecycleLabel(value) {
  return LIFECYCLES.find(([id]) => id === value)?.[1] || "";
}

const DAY = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", day: "numeric", month: "short", year: "numeric" });
const MINUTE = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Europe/Berlin", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit",
});

/** "18 Dec 2026": the one date format of both records. */
export function formatDay(value) {
  const date = new Date(value || "");
  return Number.isNaN(date.getTime()) ? "" : DAY.format(date);
}

function formatMinute(value) {
  const date = new Date(value || "");
  return Number.isNaN(date.getTime()) ? "" : MINUTE.format(date);
}

export function formatBytes(value) {
  const size = Number(value);
  if (!Number.isFinite(size) || size < 0 || value === null || value === undefined || value === "") return "";
  if (size < 1024) return `${size} B`;
  if (size < 1048576) return `${Math.round(size / 102.4) / 10} KB`;
  return `${Math.round(size / 104857.6) / 10} MB`;
}

export function canPreview(item) {
  const type = String(item?.contentType || "").split(";")[0].trim().toLowerCase();
  if (type) return type === "application/pdf" || type.startsWith("image/") || type.startsWith("text/");
  return /\.(pdf|png|jpe?g|gif|webp|svg|txt|md|csv)$/i.test(String(item?.filename || ""));
}

export function libraryTitle(item) {
  return String(item?.title || item?.filename || "Untitled document");
}

export function signingTitle(contract) {
  if (contract?.document?.title) return String(contract.document.title);
  return contract?.terms?.company ? `${contract.terms.company} sponsorship agreement` : "Signing request";
}

function node(doc, tag, className, text) {
  const element = doc.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined && text !== "") element.textContent = text;
  return element;
}

/** A record named as a link, or as plain text for an account that cannot open it. */
function recordLink(doc, label, href, canOffer) {
  if (!href || !canOffer(href)) return node(doc, "span", "", label);
  const link = node(doc, "a", "", label);
  link.href = href;
  return link;
}

/** A machine value the reader may have to copy: shortened in mono, with a Copy control. */
function copyValue(doc, value, shown, label) {
  const wrap = node(doc, "span", "documents-copy");
  const text = node(doc, "span", "dk-mono", shown);
  text.title = value;
  const button = node(doc, "button", "dk-button dk-button--secondary dk-button--sm", "Copy");
  button.type = "button";
  button.setAttribute("aria-label", label);
  button.addEventListener("click", async () => {
    try {
      await globalThis.navigator?.clipboard?.writeText(value);
      button.textContent = "Copied";
    } catch {
      button.textContent = "Copy failed";
    }
  });
  wrap.append(text, button);
  return wrap;
}

function fingerprint(doc, sha256, label) {
  const value = String(sha256 || "");
  return value ? copyValue(doc, value, `${value.slice(0, 12)}…`, label) : "";
}

function detailsSection(doc, rows) {
  const present = rows.filter(([, value]) => value !== "" && value !== null && value !== undefined);
  if (!present.length) return null;
  return recordLayout.section({ document: doc, title: "Details", level: "h3", body: recordLayout.facts(present, { document: doc }) });
}

function assemble(doc, { className, attrs, head, next, notice, main, disclosures }) {
  const rows = disclosures.filter(Boolean);
  let closed = null;
  if (rows.length) {
    closed = node(doc, "div", "dk-disclosures");
    closed.append(...rows);
  }
  return recordLayout.record({ document: doc, className, attrs, head, next, main: [notice, ...main, closed].filter(Boolean) });
}

const capitalized = (value) => value.charAt(0).toUpperCase() + value.slice(1);

function sourceLink(doc, source, canOffer) {
  if (!source?.id) return null;
  const href = source.kind === "task" ? `/tasks?taskId=${encodeURIComponent(source.id)}` : signingRecordPath(source.id);
  return [source.kind === "task" ? "Filed from" : "Signed through", recordLink(doc, source.name, href, canOffer)];
}

/**
 * A library document. `source` names the Task or signing request it was filed
 * from; `on` holds the handlers (download, preview, edit, verify, archive,
 * restore); `notice` is the node that reports an action's result.
 */
export function composeLibraryRecord(item, { documentRef = document, source = null, on = {}, notice = null, canOffer = canOfferPath } = {}) {
  const doc = documentRef;
  const archived = Boolean(item.archivedAt);
  const dossier = String(item.dossier || "general");
  const preview = canPreview(item) ? [{ label: "Preview", onClick: on.preview, attrs: { "data-document-preview": "" } }] : [];
  const download = { label: "Download", onClick: on.download, attrs: { "data-document-download": "" } };
  const edit = { label: "Edit", onClick: on.edit, attrs: { "data-document-edit": "" } };
  const verify = { label: "Verify file", onClick: on.verify, attrs: { "data-document-verify": "" } };
  const head = recordLayout.head({
    document: doc,
    context: [`${docTypeLabel(item.docType)} · `, recordLink(doc, `${capitalized(dossier)} dossier`, `/documents?dossier=${encodeURIComponent(dossier)}`, canOffer)],
    status: archived
      ? { label: "Archived", attrs: { "data-document-state": "archived" } }
      : { label: "Filed", tone: "success", attrs: { "data-document-state": "filed" } },
    facts: [`Stored ${formatDay(item.createdAt)}`, lifecycleLabel(item.lifecycle), formatBytes(item.sizeBytes)].filter(Boolean),
    ...(archived
      ? { secondary: [download, ...preview], more: [edit, verify] }
      : {
        primary: download,
        secondary: [...preview, edit],
        more: [verify, { label: "Archive…", danger: true, onClick: on.archive, attrs: { "data-document-archive": "" } }],
      }),
  });
  const next = archived
    ? recordLayout.next({
      document: doc,
      text: "Restore it to list it in the library again",
      meta: [`Taken out ${formatDay(item.archivedAt)}`, item.archivedReason].filter(Boolean).join(" · "),
      action: { label: "Restore", variant: "primary", onClick: on.restore, attrs: { "data-document-restore": "" } },
    })
    : null;
  const tags = Array.isArray(item.tags) ? item.tags.filter(Boolean).join(", ") : "";
  const details = detailsSection(doc, [
    ["File", String(item.filename || "")],
    ["Tags", tags],
    sourceLink(doc, source, canOffer) || ["", ""],
    ["Fingerprint", fingerprint(doc, item.sha256, "Copy the file's SHA-256 fingerprint")],
  ]);
  return assemble(doc, {
    className: "documents-record",
    attrs: { "data-document-record": item.id },
    head,
    next,
    notice,
    main: [details],
    disclosures: [],
  });
}

const STATE = {
  draft: { label: "Draft", tone: "warning" },
  awaiting: { label: "Awaiting signature", tone: "info" },
  expired: { label: "Link expired", tone: "warning" },
  signed: { label: "Signed", tone: "success" },
  declined: { label: "Declined", tone: "danger" },
  voided: { label: "Voided", tone: "danger" },
};

export function orderedSigners(contract) {
  return [...(Array.isArray(contract?.signers) ? contract.signers : [])].sort((left, right) => (left.order || 0) - (right.order || 0));
}

export const signerName = (signer) => String(signer?.name || signer?.email || "the signer");

/** The signer whose turn it is: the first in order who has neither signed nor declined. */
export function nextSigner(contract) {
  return orderedSigners(contract).find((signer) => !signer.signedAt && !signer.declinedAt) || null;
}

/** One lifecycle state for the badge: draft, awaiting, expired, signed, declined or voided. */
export function signingState(contract, now = Date.now()) {
  const status = String(contract?.status || "");
  if (status === "signed" || status === "declined" || status === "draft" || status === "voided") return status;
  if (status === "expired") return "expired";
  const pending = nextSigner(contract);
  const expires = Date.parse(pending?.tokenExpiresAt || "");
  return Number.isFinite(expires) && expires < now ? "expired" : "awaiting";
}

export function signingStateBadge(contract, now) {
  const key = signingState(contract, now);
  return { ...STATE[key], attrs: { "data-signing-state": key } };
}

function signerRole(signer, count) {
  const role = String(signer.role || "");
  if (role === "sponsor") return "Sponsor";
  if (role === "counter") return "Counter-signer";
  if (count < 2) return "Signer";
  const index = role === "external" ? 1 : Number(role.split("-")[1]) || 0;
  return index ? `Signer ${index}` : "Signer";
}

/** Where one signer stands, in words, and the day it happened. */
export function signerProgress(signer, contract, now = Date.now()) {
  if (signer.signedAt) return { text: "Signed", at: signer.signedAt };
  if (signer.declinedAt) return { text: "Declined", at: signer.declinedAt };
  if (contract.status === "draft") return { text: "Not sent yet", at: "" };
  const expires = Date.parse(signer.tokenExpiresAt || "");
  if (Number.isFinite(expires) && expires < now) return { text: "Link expired", at: signer.tokenExpiresAt };
  if (signer.viewedAt) return { text: "Opened", at: signer.viewedAt };
  if (signer.emailDeliveryState === "sent") return { text: "Link emailed", at: signer.emailSentAt || contract.sentAt };
  if (signer.emailDeliveryState === "deferred") return { text: "Email not sent", at: "" };
  if (signer.tokenExpiresAt) return { text: "Link created", at: contract.sentAt };
  return { text: "Waits for their turn", at: "" };
}

function signersSection(doc, contract, now) {
  const signers = orderedSigners(contract);
  if (!signers.length) return null;
  const list = node(doc, "ul", "documents-signers");
  for (const signer of signers) {
    const row = node(doc, "li", "documents-signers__row");
    row.dataset.signer = String(signer.role || "");
    const who = node(doc, "span", "documents-signers__who");
    who.append(node(doc, "span", "", signerName(signer)));
    if (signer.email && signer.email !== signer.name) who.append(node(doc, "span", "documents-signers__email", signer.email));
    const progress = signerProgress(signer, contract, now);
    row.append(
      who,
      node(doc, "span", "documents-signers__role", signerRole(signer, signers.length)),
      node(doc, "span", "documents-signers__state", progress.text),
      node(doc, "span", "documents-signers__date dk-mono", formatDay(progress.at)),
    );
    list.append(row);
  }
  return recordLayout.section({ document: doc, title: "Signers", level: "h3", body: list });
}

const PARENT_PATH = {
  deal: (id) => `/sponsors/deals/${encodeURIComponent(id)}`,
  organization: (id) => `/sponsors/companies/${encodeURIComponent(id)}`,
  contact: (id) => `/sponsors/people/${encodeURIComponent(id)}`,
  "tuition-agreement": (id) => `/bookkeeping?view=tuition&agreement=${encodeURIComponent(id)}`,
};

/** "Signing request · Northwind Labs": the kind, then the record it belongs to. */
function signingContext(doc, contract, canOffer) {
  const parent = contract.parent;
  if (!parent?.name) return ["Signing request"];
  return ["Signing request · ", recordLink(doc, parent.name, PARENT_PATH[parent.kind]?.(parent.id) || "", canOffer)];
}

const pdfHref = (id, which) => `/api/contracts/${encodeURIComponent(id)}/pdf?which=${which}`;
const NEW_TAB = { target: "_blank", rel: "noopener" };

/** The one step a signing request is waiting on, as the Next band's options. */
function signingNext(contract, state, { on, filed }) {
  const pending = nextSigner(contract);
  const who = signerName(pending);
  const linkOnly = Boolean(contract.linkOnly);
  if (state === "draft") {
    return {
      text: "Send it for signature",
      meta: linkOnly ? "Creates one signing link per signer; no email is sent." : "Each signer gets their own link by email.",
      action: { label: "Send for signature", variant: "primary", onClick: on.send, attrs: { "data-signing-send": "" } },
    };
  }
  if (state === "awaiting" || state === "expired") {
    const expires = formatDay(pending?.tokenExpiresAt);
    return {
      text: state === "expired" ? `${who}’s signing link expired` : `Waiting for ${who} to sign`,
      meta: [
        expires ? `${state === "expired" ? "Expired" : "Link expires"} ${expires}` : "",
        linkOnly ? "The link is handed over outside DataOps." : "",
      ].filter(Boolean).join(" · "),
      action: {
        label: linkOnly ? "Create new link" : state === "expired" ? "Send a new link" : "Send reminder",
        variant: "primary",
        onClick: on.remind,
        attrs: { "data-signing-remind": "" },
      },
    };
  }
  if (state === "signed") {
    if (filed?.id) {
      return {
        idle: true,
        text: "The signed copy is in the library",
        action: { label: "Open library record", href: libraryRecordPath(filed.id), attrs: { "data-signing-library-record": "" } },
      };
    }
    return {
      text: "Keep the signed copy with the other records",
      action: { label: "Save to library", onClick: on.saveToLibrary, attrs: { "data-signing-file": "" } },
    };
  }
  if (state === "declined") {
    // Who declined, and when, is in the Signers register below.
    return { idle: true, text: "Nothing is due: this request is closed", meta: "Create a new request to ask again." };
  }
  return null;
}

function signingFacts(contract, state) {
  const signers = orderedSigners(contract);
  const signed = signers.filter((signer) => signer.signedAt).length;
  // The badge already says Signed or Declined: the day alone follows it.
  const dated = state === "signed" ? ["", contract.signedAt]
    : state === "declined" ? ["", contract.declinedAt]
      : contract.sentAt ? ["Sent ", contract.sentAt] : ["Created ", contract.createdAt];
  const day = formatDay(dated[1]);
  return [
    day ? `${dated[0]}${day}` : "",
    signers.length > 1 && state !== "signed" ? `${signed} of ${signers.length} signed` : "",
  ].filter(Boolean);
}

const KEY_TERMS = [["option", "Option"], ["courseDates", "Course dates"], ["condition", "Condition"], ["nextSteps", "Next steps"]];

function signingDetails(doc, contract) {
  const file = contract.document || {};
  const pages = Number(file.pages) > 0 ? `${file.pages} ${Number(file.pages) === 1 ? "page" : "pages"}` : "";
  const terms = contract.terms || {};
  const keyTerms = file.keyTerms || {};
  let summary = "";
  if (keyTerms.summaryUrl) {
    summary = node(doc, "a", "", "Plain-language summary");
    summary.href = keyTerms.summaryUrl;
    summary.target = "_blank";
    summary.rel = "noopener noreferrer";
  }
  const already = Array.isArray(file.alreadySignedBy) ? file.alreadySignedBy.filter(Boolean).join(", ") : "";
  return detailsSection(doc, [
    ["File", [String(file.filename || ""), pages, formatBytes(file.sizeBytes)].filter(Boolean).join(" · ")],
    ["Already signed by", already],
    ["Scope", String(terms.scope || "")],
    ["Price", Number.isFinite(Number(terms.priceEur)) && terms.priceEur !== undefined ? `€${Number(terms.priceEur).toLocaleString("en-GB")}` : ""],
    ["Period", terms.startDate && terms.endDate ? `${formatDay(terms.startDate)} to ${formatDay(terms.endDate)}` : ""],
    ...KEY_TERMS.map(([key, label]) => [label, String(keyTerms[key] || "")]),
    ["Summary", summary],
    ["Signed copy fingerprint", fingerprint(doc, contract.signedPdf?.sha256, "Copy the signed copy's SHA-256 fingerprint")],
  ]);
}

/** "Last: signed, 18 Dec 2026" for the closed History row, from the request itself. */
export function signingHistorySummary(contract) {
  const last = [["signed", contract.signedAt], ["declined", contract.declinedAt], ["opened", contract.viewedAt], ["sent", contract.sentAt], ["created", contract.createdAt]]
    .filter(([, at]) => at)
    .sort((left, right) => String(right[1]).localeCompare(String(left[1])))[0];
  return last ? `Last: ${last[0]}, ${formatDay(last[1])}` : "";
}

const HISTORY = {
  created: () => "Request created",
  sent: (who) => `Signing link emailed to ${who}`,
  resent: (who) => `Reminder with a new link emailed to ${who}`,
  "link-minted": (who) => `Signing link created for ${who}`,
  "link-reminted": (who) => `New signing link created for ${who}`,
  "email-deferred": (who) => `Email to ${who} could not be sent`,
  "email-skipped": (who) => `Email to ${who} was skipped`,
  "signature-requested": (who) => `${who} asked for a new link`,
  "signature-uploaded": (who) => `${who} drew a signature on a phone`,
  "details-filled": (who) => `${who} filled in their details`,
  "signing-status-notice": (who) => `${who} was told the first signer has the document`,
  viewed: (who) => `Opened by ${who}`,
  signed: (who) => `Signed by ${who}`,
  declined: (who) => `Declined by ${who}`,
  completed: () => "Signed copy stored",
  signed_copy_sent: (who) => `Signed copy emailed to ${who}`,
  signed_copy_not_sent: (who) => `Signed copy could not be emailed to ${who}`,
  verified: () => "Signed copy checked: unchanged",
  "tamper-detected": () => "Signed copy checked: it no longer matches",
  "attach-failed": () => "Signed copy could not be attached to its record",
  "sow-record-failed": () => "Statement of Work could not be recorded on the deal",
  trashed: () => "Moved to trash",
  restored: () => "Restored from trash",
};

/** One audit event in plain words; the raw action name never shows. */
export function historyLabel(event, contract) {
  const signer = orderedSigners(contract).find((entry) => entry.role === event.role || (event.recipient && entry.email === event.recipient));
  const who = signer ? signerName(signer) : String(event.recipient || "the signer");
  const known = HISTORY[String(event.action || "")];
  if (known) return known(who);
  const words = String(event.action || "event").replace(/[-_]+/g, " ").trim();
  return capitalized(words || "Event");
}

/** The History rows: when, in mono, then what happened. */
export function historyList(doc, events, contract) {
  const list = node(doc, "ol", "documents-history");
  for (const event of events) {
    const row = node(doc, "li", "documents-history__row");
    row.append(node(doc, "span", "documents-history__when dk-mono", formatMinute(event.createdAt)), node(doc, "span", "", historyLabel(event, contract)));
    list.append(row);
  }
  return list;
}

/**
 * A signing request. `on` holds the handlers (send, remind, verify,
 * saveToLibrary); `filed` is the library record of its signed copy once it is
 * known; `history` is `{ body, open, onToggle }` for the closed History row.
 */
export function composeSigningRecord(contract, {
  documentRef = document, on = {}, notice = null, filed = null, history = {}, canOffer = canOfferPath, now = Date.now(),
} = {}) {
  const doc = documentRef;
  const state = signingState(contract, now);
  const signed = state === "signed";
  const head = recordLayout.head({
    document: doc,
    context: signingContext(doc, contract, canOffer),
    status: signingStateBadge(contract, now),
    facts: signingFacts(contract, state),
    ...(signed
      ? {
        primary: { label: "Download signed copy", href: pdfHref(contract.id, "signed"), attrs: { ...NEW_TAB, "data-signing-download": "" } },
        more: [
          { label: "Verify signed copy", onClick: on.verify, attrs: { "data-signing-verify": "" } },
          { label: "Open the original PDF", href: pdfHref(contract.id, "draft"), attrs: NEW_TAB },
        ],
      }
      : { secondary: [{ label: "Open PDF", href: pdfHref(contract.id, "draft"), attrs: { ...NEW_TAB, "data-signing-pdf": "" } }] }),
  });
  const step = signingNext(contract, state, { on, filed });
  const next = step ? recordLayout.next({ document: doc, ...step }) : null;
  const historyRow = recordLayout.disclosure({
    document: doc,
    title: "History",
    meta: signingHistorySummary(contract),
    body: history.body,
    open: Boolean(history.open),
    onToggle: history.onToggle,
    attrs: { "data-signing-section": "history" },
  });
  return assemble(doc, {
    className: "documents-record",
    attrs: { "data-signing-record": contract.id },
    head,
    next,
    notice,
    main: [signersSection(doc, contract, now), signingDetails(doc, contract)],
    disclosures: [historyRow],
  });
}

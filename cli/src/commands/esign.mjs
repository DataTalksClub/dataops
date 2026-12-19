import { readFile, writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { UsageError } from "../errors.mjs";
import { enc, fields, optionalString, positional, required, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Create agreement drafts from templates or send PDFs for ordered electronic signatures";

export const help = `dataops esign - electronic signatures for a PDF

Usage
  dataops esign template-create <template-id> <template.json>
      Create a reusable student agreement. JSON keys: title, text (Markdown
      with bracketed UI markers written inline where each element belongs:
      [field:name], [field:address], [field:email], [field:project],
      [field:tuition], [field:deadline], [field:company], [dropdown:option],
      [signature:student], [signature:instructor], [date:student],
      [date:instructor]; every marker is required at least once),
      countersigner {name,email}, tuitionByOption {"1":"…","2":"…","3":"…"}.
      An existing template ID is immutable.
  dataops esign template-show <template-id>
      Show the template state. Use --json to include its text and options.
  dataops esign template-delete <template-id>
      Delete a template (for retiring a superseded format). Copies already
      created from it are unaffected.
  dataops esign copy <template-id> [--record RECORD-ID]
      Create a blank draft. The template is reusable and keeps its countersigner.
  dataops esign fill <draft-id> <details.json>
      Fill or replace the draft fields: name, address (may be left empty; the
      student completes it on the signing page), email, project, option
      ("1", "2" or "3"), deadline (YYYY-MM-DD), company (name and country or
      "none"). Tuition comes from the template. An optional tuition value must
      match the selected option. Use pdf --original to preview before sending.
  dataops esign send <draft-id> --send | --link
      Snapshot the Markdown source with the prefill and start signing. --send
      emails the student first and emails the countersigner their link after
      the student signs. --link starts a link-only request and sends no email.
  dataops esign request <pdf> --signer EMAIL[,EMAIL...] [--name NAME[,NAME...]] [--title TEXT] [--record RECORD-ID]
                              [--owner-signs | --signed-by "Alexey Grigorev (DataTalks.Club)"] [--expires-days N]
                              [--option TEXT] [--course-dates TEXT] [--condition TEXT]
                              [--summary-url URL] [--next-steps TEXT] [--send | --link]
      Use --owner-signs with the two-party template and list the recipient first.
      For a PDF that was signed outside DataOps, --signed-by records that signer;
      each external signer adds a Simple Electronic Signature (eIDAS) on a
      tokenized web page. Up to five signers sign one after another in the order
      listed, each with their own link. With --owner-signs, DataOps emails the
      approver a status notice first, then the signing link after the recipient signs. DRY RUN by default: validates the PDF and
      signers and shows what would happen; nothing is created and no email goes out.
      --send creates the signing request, emails signing links and records delivery
      from orin@datatalks.club and prints the links and status.
      --link creates the request and prints the signing links WITHOUT sending any
      email (neither the links nor the signed copies): you pass the links on
      yourself, e.g. in a reply to the sponsor's thread.
      --record files the signed PDF on that CRM record or tuition agreement
      (deal id: attached to the deal; tuition agreement id: attached as signed
      PDF evidence on the tuition record; organization or contact id: linked
      on the signing request).
      --title is the heading the signer sees (default: the tuition agreement
      title + ": Student Agreement", else a readable form of the file name).
      Key terms shown to the signer in plain language, one line each; leave
      out what does not apply: --option (the chosen option), --course-dates,
      --condition (e.g. the equity or payment condition), --summary-url (https
      link to a plain-language summary) and --next-steps (what happens after
      signing, e.g. "We email you the payment link within a day.").
  dataops esign status <id>
      Status, signer progress, signed PDF hash, attachment and audit trail.
  dataops esign resend <id> --send [--expires-days N]
      Mint a fresh link and email the signer again (expired link, failed email).
  dataops esign pdf <id> [--out FILE] [--original]
      Download the signed PDF (original upload with --original). The signed PDF
      is the uploaded document plus a certificate page with the audit trail.
  dataops esign verify <id>
      Recompute the SHA-256 of the stored signed PDF against the recorded hash.
  dataops esign trash <id>
      Move a signing document to Trash. Signing links stop working while the
      document is in Trash. DataOps purges it after 60 days unless restored.
  dataops esign list --trash
      List signing documents in Trash and their scheduled purge dates.
  dataops esign restore <id>
      Restore a signing document from Trash without sending email.

Tests and rehearsals must use a test signer such as dev@... on a dev portal;
never a real signer address.
`;

const PATH = "/api/contracts";

/** --send is a boolean flag; when it swallows the next word (a positional), put that back. */
function takeSend(args) {
  if (args.send === undefined) return false;
  if (typeof args.send === "string" && args.send !== "true") { args._ = [args.send, ...args._]; }
  args.send = true;
  return true;
}

/** --link is a boolean flag; when it swallows the next word (a positional), put that back. */
function takeLink(args) {
  if (args.link === undefined) return false;
  if (typeof args.link === "string" && args.link !== "true") { args._ = [args.link, ...args._]; }
  args.link = true;
  return true;
}

/** `--signer a@x,b@y --name "A,B"` as the API's ordered signer list. */
export function signersFrom(args) {
  const emails = String(required(args, "signer", "signer")).split(",").map((item) => item.trim()).filter(Boolean);
  if (emails.length < 1 || emails.length > 5) throw new UsageError("--signer takes one to five email addresses, comma separated.");
  const names = optionalString(args, "name") ? optionalString(args, "name").split(",").map((item) => item.trim()) : [];
  if (names.length > emails.length) throw new UsageError("--name lists more names than --signer lists addresses.");
  return emails.map((email, index) => ({ email, ...(names[index] ? { name: names[index] } : {}) }));
}

function printStatus(io, result, audit) {
  const signer = (result.signers || [])[0] || {};
  fields(io, [
    ["id", result.id],
    ["status", result.status],
    ["document", result.document?.title],
    ["trashed at", result.trashedAt],
    ["purge after", result.purgeAfter],
    ["record", result.recordId ? (result.recordKind ? result.recordKind + " " + result.recordId : result.recordId) : undefined],
    ["signers", (result.signers || []).map((item) => item.name + " <" + item.email + ">" + (item.signedAt ? " signed " + item.signedAt : "")).join(", ") || undefined],
    ["email", signer.emailDeliveryState ? (result.linkOnly ? "none (link only)" : signer.emailDeliveryState + (signer.emailSentAt ? " " + signer.emailSentAt : "") + (signer.emailReason ? " (" + signer.emailReason + ")" : "")) : undefined],
    ["viewed", signer.viewedAt],
    ["signed", signer.signedAt],
    ["link expires", signer.tokenExpiresAt],
    ["signed pdf sha256", result.signedPdf?.sha256],
    ["record attachment", result.recordAttachmentId],
    ["updated", result.updatedAt],
  ]);
  if (audit) {
    table(io, audit.items || [], [
      ["at", (item) => item.createdAt || ""],
      ["action", (item) => item.action || ""],
      ["role", (item) => item.role || ""],
      ["detail", (item) => item.detail || ""],
      ["ip", (item) => item.ip || ""],
    ], "No audit events yet.");
  }
}

/** What a created request tells the operator: id, mail outcome and every signer's link. */
export function printCreated(io, result, label = "signing request") {
  if (result.linkOnly) io.print("Created " + label + " " + result.id + ": status " + result.status + ". No email was sent (link only).");
  else {
    const delivery = result.emailDelivery || {};
    io.print("Created " + label + " " + result.id + ": status " + result.status + ". Email " + (delivery.state || "unknown") + (delivery.to ? " to " + delivery.to : "") + (delivery.reason ? " (" + delivery.reason + ")" : "") + ".");
  }
  const links = result.links || [];
  for (const [index, item] of links.entries()) {
    if (item.link) io.print("Signing link " + (index + 1) + " (" + item.email + "): " + item.link);
    else if (item.waitingForTurn) io.print("DataOps will email " + item.email + " when it is their turn.");
    else io.print("No link for " + item.email + ". Retry with: dataops esign resend " + result.id + " --send");
  }
  io.print("Signers sign in the order listed. Check progress: dataops esign status " + result.id);
}

export async function request(args, io) {
  const send = takeSend(args);
  const link = takeLink(args);
  if (send && link) throw new UsageError("Choose --send or --link, not both.");
  const file = positional(args, 0, "dataops esign request <pdf> --signer EMAIL[,EMAIL...] [--record RECORD-ID] [--send | --link]");
  const signers = signersFrom(args);
  const bytes = await readFile(file).catch((error) => { throw new UsageError("Cannot read " + file + ": " + error.message); });
  const days = optionalString(args, "expiresDays");
  const body = {
    filename: basename(file),
    pdfBase64: bytes.toString("base64"),
    signers,
    send,
    ...(link ? { linkOnly: true } : {}),
  };
  if (optionalString(args, "title")) body.title = optionalString(args, "title");
  if (optionalString(args, "record")) body.recordId = optionalString(args, "record");
  if (args.ownerSigns === true) {
    if (signers.length !== 2 || optionalString(args, "signedBy")) throw new UsageError("--owner-signs requires the recipient first and the approver second.");
    body.ownerSigns = true;
  }
  if (optionalString(args, "signedBy")) body.alreadySignedBy = [optionalString(args, "signedBy")];
  const keyTerms = {};
  for (const field of ["option", "courseDates", "condition", "summaryUrl", "nextSteps"]) {
    if (optionalString(args, field)) keyTerms[field] = optionalString(args, field);
  }
  if (Object.keys(keyTerms).length) body.keyTerms = keyTerms;
  if (days !== undefined) {
    body.expiresDays = Number(days);
    if (!Number.isInteger(body.expiresDays) || body.expiresDays < 1 || body.expiresDays > 60) throw new UsageError("--expires-days must be a whole number from 1 to 60.");
  }
  const result = await apiFor(args).post(PATH + "/esign", body);
  if (!args.json) {
    if (result.dryRun) {
      const doc = result.document;
      io.print("DRY RUN - nothing created, no email sent.");
      fields(io, [
        ["document", doc.title + " (" + doc.pages + " pages, " + doc.sizeBytes + " bytes)"],
        ["sha256", doc.sha256],
        ["Prior signatures on source PDF", doc.alreadySignedBy.join(", ")],
        ["signers", doc.signers.map((item) => item.name + " <" + item.email + ">").join(" -> ")],
        ["record", doc.recordId ? doc.recordKind + " " + doc.recordId : undefined],
        ...Object.entries(doc.keyTerms || {}).map(([field, value]) => [field, value]),
      ]);
      io.print("Add --send to create the request and email " + doc.signers.map((item) => item.email).join(", ") + " their signing links, or --link to get the links without any email.");
    } else {
      printCreated(io, result);
    }
  }
  return result;
}

export async function status(args, io) {
  const id = positional(args, 0, "dataops esign status <id>");
  const api = apiFor(args);
  const result = await api.get(PATH + "/" + enc(id));
  const audit = await api.get(PATH + "/" + enc(id) + "/audit");
  if (!args.json) printStatus(io, result, audit);
  return { ...result, audit: audit.items || [] };
}

export async function resend(args, io) {
  const send = takeSend(args);
  const id = positional(args, 0, "dataops esign resend <id> --send");
  if (!send) throw new UsageError("Resending emails the signer. Add --send to confirm.");
  const body = {};
  const days = optionalString(args, "expiresDays");
  if (days !== undefined) {
    body.expiresDays = Number(days);
    if (!Number.isInteger(body.expiresDays) || body.expiresDays < 1 || body.expiresDays > 60) throw new UsageError("--expires-days must be a whole number from 1 to 60.");
  }
  const result = await apiFor(args).post(PATH + "/" + enc(id) + "/resend", body);
  if (!args.json) {
    const delivery = result.emailDelivery || {};
    io.print("Signing request " + id + ": " + (result.contract?.status || "sent") + ". Email " + (delivery.state || "unknown") + (delivery.to ? " to " + delivery.to : "") + (delivery.reason ? " (" + delivery.reason + ")" : "") + ".");
    for (const [role, url] of Object.entries(result.signingUrls || {})) io.print("Signing link (" + role + "): " + url);
  }
  return result;
}

export async function pdf(args, io) {
  const id = positional(args, 0, "dataops esign pdf <id> [--out FILE] [--original]");
  const bytes = await apiFor(args).get(PATH + "/" + enc(id) + "/pdf", { responseType: "bytes", query: args.original ? { which: "draft" } : undefined });
  const out = optionalString(args, "out") || "esign-" + id + (args.original ? "-original" : "-signed") + ".pdf";
  await writeFile(out, bytes);
  if (!args.json) io.print("Saved " + out + " (" + bytes.length + " bytes).");
  return { path: out, bytes: bytes.length };
}

export async function verify(args, io) {
  const id = positional(args, 0, "dataops esign verify <id>");
  const result = await apiFor(args).post(PATH + "/" + enc(id) + "/verify");
  if (!args.json) io.print(result.intact ? "Signing request " + id + ": signed PDF intact (sha256 " + result.expected + ")." : "Signing request " + id + ": TAMPER DETECTED (stored " + result.expected + ", actual " + result.actual + ").");
  return result;
}

export async function list(args, io) {
  if (args.trash !== true) throw new UsageError("Usage: dataops esign list --trash");
  const result = await apiFor(args).get(PATH + "/trash");
  if (!args.json) table(io, result.items, [
    ["ID", (item) => item.id],
    ["DOCUMENT", (item) => item.document?.title],
    ["TRASHED AT", (item) => item.trashedAt],
    ["PURGE AFTER", (item) => item.purgeAfter],
  ], "No signing documents in Trash.");
  return result;
}

export async function trash(args, io) {
  const id = positional(args, 0, "dataops esign trash <id>");
  const result = await apiFor(args).post(PATH + "/" + enc(id) + "/trash", {});
  if (!args.json) {
    io.print("Moved signing document " + id + " to Trash.");
    fields(io, [["purge after", result.contract.purgeAfter]]);
    io.print("Restore with: dataops esign restore " + id);
  }
  return result;
}

export async function restore(args, io) {
  const id = positional(args, 0, "dataops esign restore <id>");
  const result = await apiFor(args).post(PATH + "/" + enc(id) + "/restore", {});
  if (!args.json) io.print("Restored signing document " + id + " from Trash.");
  return result;
}

async function readJsonFile(file) {
  try {
    const value = JSON.parse(await readFile(file, "utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("expected a JSON object");
    return value;
  } catch (error) {
    throw new UsageError("Cannot read " + file + ": " + error.message);
  }
}

const templatePath = (id) => PATH + "/templates/" + enc(id);

function printTemplate(io, result) {
  fields(io, [["id", result.id], ["state", result.state], ["title", result.title], ["countersigner", result.countersigner.email]]);
}

export async function templateCreate(args, io) {
  const usage = "dataops esign template-create <template-id> <template.json>";
  const id = positional(args, 0, usage);
  const template = await readJsonFile(positional(args, 1, usage));
  const result = await apiFor(args).put(templatePath(id), template);
  if (!args.json) printTemplate(io, result);
  return result;
}

export async function templateShow(args, io) {
  const id = positional(args, 0, "dataops esign template-show <template-id>");
  const result = await apiFor(args).get(templatePath(id));
  if (!args.json) printTemplate(io, result);
  return result;
}

export async function templateDelete(args, io) {
  const id = positional(args, 0, "dataops esign template-delete <template-id>");
  const result = await apiFor(args).delete(templatePath(id));
  if (!args.json) io.print("Deleted template " + id);
  return result;
}

export async function copy(args, io) {
  const id = positional(args, 0, "dataops esign copy <template-id> [--record RECORD-ID]");
  const recordId = optionalString(args, "record");
  const result = await apiFor(args).post(templatePath(id) + "/copy", recordId ? { recordId } : {});
  if (!args.json) printStatus(io, result);
  return result;
}

export async function fill(args, io) {
  const usage = "dataops esign fill <draft-id> <details.json>";
  const id = positional(args, 0, usage);
  const details = await readJsonFile(positional(args, 1, usage));
  const result = await apiFor(args).patch(PATH + "/" + enc(id) + "/draft", details);
  if (!args.json) printStatus(io, result);
  return result;
}

export async function send(args, io) {
  const email = takeSend(args);
  const linkOnly = takeLink(args);
  const id = positional(args, 0, "dataops esign send <draft-id> --send | --link");
  if (email === linkOnly) throw new UsageError("Choose exactly one of --send or --link.");
  const result = await apiFor(args).post(PATH + "/" + enc(id) + "/send", { linkOnly });
  if (!args.json) {
    printStatus(io, result.contract);
    if (!result.contract.linkOnly) io.print("Email delivery: " + (result.emailDelivery?.state || "unknown"));
    const first = result.contract.signers?.[0];
    if (result.contract.linkOnly) {
      for (const [role, url] of Object.entries(result.signingUrls || {})) io.print("Signing link (" + role + "): " + url);
    } else if (first?.emailDeliveryState === "sent") {
      io.print("DataOps emails the countersigner their signing link after the student signs.");
    }
  }
  return result;
}

export const commands = { request, status, resend, pdf, verify, list, trash, restore,
  "template-create": templateCreate, "template-show": templateShow, "template-delete": templateDelete, copy, fill, send };

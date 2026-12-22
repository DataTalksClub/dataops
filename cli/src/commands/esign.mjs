import { readFile, writeFile } from "node:fs/promises";
import { UsageError } from "../errors.mjs";
import { enc, fields, optionalString, positional, required, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Issue agreements from YAML contract definitions and run their electronic signatures";

export const help = `dataops esign - agreements defined in YAML, signed electronically

A contract is a YAML definition (docs/contract-definitions/ has three
reference files): id, title, languages, layout (single or columns), prevailing
language, parties (structured: name, legal_form, brand, address
street/zip/city/country, email, vat_id, tax_id, each a literal, an {element:
id} reference or an input {filled_by: sender|signer, label}), elements (id,
type text|date|dropdown, filled_by sender|signer, label, items with their
data), sections (heading and body; bodies reference {{element}}, {{parties}},
{{date.signer}}, {{signature.signer}}), and signatures (roles in signing
order: signer, countersigner). With layout columns a section's heading and
body are maps by language and render as paired German-left/English-right
rows. The system validates no shape: it renders, fills and issues what the
definition declares.

Usage
  dataops esign issue <definition.yaml> <details.json> [--record RECORD-ID]
      Issue a one-off contract straight from a definition, no template.
      details.json: name and email of the signer, plus a value for every
      element the sender fills (and optionally for the ones the signer
      fills; a dropdown value is one of its items' values). Creates a draft:
      preview with pdf --original, then send.
  dataops esign template-create <template-id> <definition.yaml>
      Save a definition as a reusable template, for projects that issue many
      identical contracts (a student cohort). Not a required step. An existing
      template ID is immutable.
  dataops esign template-show <template-id>
      Show the template state. Use --json to include its YAML definition.
  dataops esign template-preview <template-id> [details.json] [--out FILE]
      Render the PDF this template would produce, without issuing anything:
      the eyeball pass before a copy goes out. Without details.json the proof
      values are used; with it, the given prefill (same shape as fill).
  dataops esign template-delete <template-id>
      Delete a template (for retiring a superseded format). Copies already
      created from it are unaffected.
  dataops esign copy <template-id> [--record RECORD-ID]
      Create a blank draft. The template is reusable and keeps its countersigner.
  dataops esign fill <draft-id> <details.json>
      Fill or replace the draft values: name and email always, then the
      elements by their ids (the ones the sender fills must be given; the
      signer completes the others on the signing page). Use pdf --original
      to preview before sending.
  dataops esign send <draft-id> --send | --link
      Snapshot the definition with the prefill and start signing. --send
      emails the student first and emails the countersigner their link after
      the student signs. --link starts a link-only request and sends no email.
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
  fields(io, [["id", result.id], ["state", result.state], ["title", result.title]]);
}

export async function templatePreview(args, io) {
  const usage = "dataops esign template-preview <template-id> [details.json] [--out FILE]";
  const id = positional(args, 0, usage);
  const detailsFile = args._?.[1];
  const body = detailsFile ? await readJsonFile(detailsFile) : {};
  const bytes = await apiFor(args).post(templatePath(id) + "/preview", body, { responseType: "bytes" });
  const out = optionalString(args, "out") || "esign-template-" + id + "-preview.pdf";
  await writeFile(out, bytes);
  if (!args.json) io.print("Saved " + out + " (" + bytes.length + " bytes). Nothing was issued.");
  return { path: out, bytes: bytes.length };
}

async function readYamlFile(file) {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    throw new UsageError("Cannot read " + file + ": " + error.message);
  }
}

export async function issue(args, io) {
  const usage = "dataops esign issue <definition.yaml> <details.json> [--record RECORD-ID]";
  const yaml = await readYamlFile(positional(args, 0, usage));
  const details = await readJsonFile(positional(args, 1, usage));
  const recordId = optionalString(args, "record");
  const result = await apiFor(args).post(PATH + "/issue", { ...details, yaml, ...(recordId ? { recordId } : {}) });
  if (!args.json) printStatus(io, result);
  return result;
}

export async function templateCreate(args, io) {
  const usage = "dataops esign template-create <template-id> <definition.yaml>";
  const id = positional(args, 0, usage);
  const yaml = await readYamlFile(positional(args, 1, usage));
  const result = await apiFor(args).put(templatePath(id), { yaml });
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

export const commands = { issue, status, resend, pdf, verify, list, trash, restore,
  "template-create": templateCreate, "template-show": templateShow, "template-delete": templateDelete, "template-preview": templatePreview, copy, fill, send };

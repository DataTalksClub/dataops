import { readFileSync } from "node:fs";

import { UsageError } from "../errors.mjs";
import { enc, fields, integer, optionalString, positional, required, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Email queue: the outbox where outgoing mail is reviewed, paced and sent";

export const help = `dataops email-queue - the email outbox

Every outgoing email is an outbox item bound to one immutable content revision:
recipients, cc, bcc, the sender identity, subject, text, html, thread and the
attachments. An email rendered from an active governed template approves itself;
anything else waits until its exact revision is reviewed and approved by the owner
account. An edit starts a new revision and the approval starts over. Importing
existing drafts always needs a review.

Attachments are references, never uploaded bytes: --attach names a stored private
file (a Task file or a library document) by id, or as ID=NAME to send it under
another filename. The item records the name, type, size and SHA-256 of each one,
the owner reviews exactly those, and the send reads the files and refuses any
that no longer match. An email with attachments always waits for the owner.

Nothing is sent by hand. The scheduled drain sends approved mail once it is
due, with separate caps per sender per Berlin calendar day, and keeps a single
Task for the backlog. The default sender's cap applies only to outreach.

Reviewing custom email, signed in as the owner account:
  dataops email-queue review <id>             shows the exact copy and a review token
  dataops email-queue approve <id> --token <token>

Usage
  dataops email-queue list [--status ST|review|scheduled|sent|problem|all] [--tag TAG]
      [--basis governed|custom] [--campaign ID] [--q TEXT] [--json]
  dataops email-queue show <id> [--json]
      The item and its content revisions.
  dataops email-queue review <id> [--json]
      The exact revision, and the token that approves it for this account.
  dataops email-queue create --key KEY --to ADDR[,ADDR...] [--from ADDR] [--kind outreach|transactional]
      [--cc ADDR,...] [--bcc ADDR,...] [--reply-to ADDR] [--thread ID] [--tags T1,T2]
      [--campaign ID] [--organization ID] [--contact ID] [--deal ID] [--task ID]
      [--send-after ISO] [--classification NAME] [--attach FILE-ID[=NAME] ...]
      custom: --subject S --text T [--text-file PATH] [--html H | --html-file PATH]
      governed: --template ID --section HEADING [--subject-variant V] [--values JSON|@file]
      --key names the email: repeating it returns the same item.
      --thread is the Gmail thread the email replies in: the id of the message being answered.
  dataops email-queue edit <id> [--revision N] [--subject S] [--text T | --text-file PATH]
      [--html H | --html-file PATH] [--to ADDR,...] [--cc ..] [--bcc ..] [--reply-to ADDR]
      [--thread ID] [--tags T1,T2] [--attach FILE-ID[=NAME] ... | --detach]
      A content edit starts a new revision that must be approved again.
      --attach replaces every attachment; --detach removes them all.
  dataops email-queue import --drafts JSON|@file [--json]
      {"drafts":[{"idempotencyKey","kind?","content":{"recipients","subject","text","html?"}}]}
  dataops email-queue approve <id> --token TOKEN [--revision N] [--json]
  dataops email-queue approve-batch --data JSON|@file [--json]
      {"items":[{"id","revision","reviewToken"}]}
  dataops email-queue reject <id> [--revision N] [--note TEXT] [--json]
  dataops email-queue request-changes <id> --note TEXT [--revision N] [--json]
  dataops email-queue hold <id> [--revision N] [--reason TEXT] [--json]
  dataops email-queue release <id> [--revision N] [--json]
  dataops email-queue retry <id> [--revision N] [--json]
      A failed or blocked item goes back in the queue.
  dataops email-queue rerender <id> [--revision N] [--values JSON|@file] [--json]
      Render a governed email again from the template's current revision.
  dataops email-queue receipt <id> [--json]
      What Gmail returned for a sent item.
  dataops email-queue forecast [--json]
      The Berlin send days, the cap, and what is left of it.
  dataops email-queue backlog-task [--json]
      The one Task for the sendable backlog.
  dataops email-queue drain [--dry-run] [--limit N] [--json]
      Send what is due now, or only report what would be sent.
  dataops email-queue settings [--json]
  dataops email-queue settings [--daily-limit N] [--sender-daily-limits JSON|@file] [--version N] [--json]
      --sender-daily-limits replaces the overrides for senders with separate caps.

Use a registered address with --from. The default is orin@datatalks.club.
Recipient addresses can be a@b.com or "Name <a@b.com>".

Examples
  dataops email-queue list --status review --json
  dataops email-queue create --key sponsor-ping-1 --to "Sam <sam@example.com>" --subject "Hello" --text "A one-off note." --campaign c-1
  dataops email-queue create --key governed-1 --template sponsor-followup --section "Template 1: Introduction" --values '{"COURSE":"DE Zoomcamp 2027"}' --to sam@example.com
  dataops email-queue drain --dry-run --json
  dataops email-queue create --key invoice-42 --kind transactional --thread 18c1a2b3c4d5e6f7 --to "Sam <sam@example.com>" --subject "Re: Invoice" --text-file reply.txt --html-file reply.html --attach 7f3c0d12-file-id=INVOICE-42.pdf --attach 9a1de5b6-file-id=W-8BEN.pdf
`;

const ROOT = "/api/email-queue";
const itemUrl = (id) => `${ROOT}/items/${enc(id)}`;

/** `a@b.com` or `Name <a@b.com>`, comma separated; a display name may itself hold commas. */
function parseAddresses(value, flag) {
  if (value === undefined) return undefined;
  const out = [];
  const pattern = /([^<>]*?)<([^<>]+)>|([^\s,<>]+@[^\s,<>]+)/g;
  const text = String(value);
  for (const match of text.matchAll(pattern)) {
    if (match[3] !== undefined) {
      out.push(match[3]);
      continue;
    }
    const name = match[1].replace(/^[,\s]+/, "").trim();
    out.push(name ? { name, email: match[2].trim() } : match[2].trim());
  }
  // Anything outside the matched addresses must be separation, not a malformed address.
  const rest = text.replace(pattern, "").replace(/[\s,]+/g, "");
  if (rest) throw new UsageError(`--${flag} has text that is not an address: "${rest.slice(0, 60)}".`);
  if (!out.length) throw new UsageError(`--${flag} needs at least one email address.`);
  return out;
}

/** `--attach FILE-ID[=NAME]`, repeated: the stored private files sent as attachments, each under its stored name unless renamed. */
function attachmentsFlag(args, flag) {
  const raw = args[flag];
  if (raw === undefined) return undefined;
  const out = [];
  for (const entry of Array.isArray(raw) ? raw : [raw]) {
    const text = entry === true ? "" : String(entry);
    const separator = text.indexOf("=");
    const fileId = (separator < 0 ? text : text.slice(0, separator)).trim();
    const name = separator < 0 ? undefined : text.slice(separator + 1).trim();
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(fileId)) {
      throw new UsageError(`--${flag} takes a stored file id, as FILE-ID or FILE-ID=NAME, got "${text.slice(0, 60)}".`);
    }
    if (name !== undefined && !name) throw new UsageError(`--${flag} ${fileId}= needs the name after the "=".`);
    out.push({ fileId, ...(name ? { name } : {}) });
  }
  return out;
}

/** One attachment reference as a reviewer checks it: name, type, size and the hash the send verifies. */
function attachmentText(attachment) {
  if (typeof attachment !== "object" || !attachment) return String(attachment);
  const name = attachment.name || attachment.filename || attachment.fileId;
  return `${name} (${attachment.contentType || "?"}, ${attachment.sizeBytes ?? "?"} bytes, sha256 ${String(attachment.sha256 || "").slice(0, 12)})`;
}

function splitList(value) {
  if (value === undefined) return undefined;
  return String(value).split(",").map((s) => s.trim()).filter(Boolean);
}

/** A JSON value given inline or as `@file`. */
function jsonValue(raw, flag) {
  const text = raw.startsWith("@") ? readFileSync(raw.slice(1), "utf8") : raw;
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new UsageError(`--${flag} is not valid JSON: ${error.message}`);
  }
}

function jsonFlag(args, flag) {
  const raw = optionalString(args, flag);
  if (raw === undefined) return undefined;
  return jsonValue(raw, flag);
}

function textFlag(args, flag) {
  const inline = optionalString(args, flag);
  const file = optionalString(args, `${flag}File`);
  if (inline !== undefined && file !== undefined) throw new UsageError(`Give --${flag} or --${flag}-file, not both.`);
  if (file !== undefined) return readFileSync(file, "utf8");
  return inline;
}

/** The revision to act on: the one given, or the item's current one. */
async function currentRevision(api, id, args) {
  const given = optionalString(args, "revision");
  if (given !== undefined) {
    const n = Number(given);
    if (!Number.isSafeInteger(n) || n < 1) throw new UsageError("--revision must be a positive integer.");
    return n;
  }
  return api.get(itemUrl(id)).then((d) => d.item.revision);
}

/** Fields shared by `create` and `edit` that describe where the email sits. */
function placement(body, args) {
  for (const [flag, key] of [
    ["campaign", "campaignId"], ["organization", "organizationId"], ["contact", "contactId"],
    ["deal", "dealId"], ["task", "taskId"], ["sendAfter", "sendAfter"], ["classification", "classification"],
  ]) {
    const v = optionalString(args, flag);
    if (v !== undefined) body[key] = v;
  }
}

function envelope(target, args, { withRecipients }) {
  for (const [flag, key] of [["cc", "cc"], ["bcc", "bcc"], ["replyTo", "replyTo"], ["thread", "threadId"]]) {
    const v = flag === "replyTo" || flag === "thread" ? optionalString(args, flag) : parseAddresses(args[flag], flag);
    if (v !== undefined) target[key] = v;
  }
  if (withRecipients) {
    const to = parseAddresses(args.to, "to");
    if (to !== undefined) target.recipients = to;
  }
}

const columns = [
  ["ID", (r) => r.id],
  ["STATUS", (r) => r.status],
  ["SENDS", (r) => (r.sendDate ? `${r.sendDate}${r.position ? ` #${r.position}` : ""}` : "")],
  ["TO", (r) => `${(r.recipients || []).map((p) => p.email).join(", ")}${(r.cc || []).length ? ` +cc` : ""}`],
  ["KIND", (r) => `${r.basis} ${r.kind}`],
  ["SUBJECT", (r) => r.subject],
];

function dayText(pacing) {
  if (!pacing) return "";
  const next = (pacing.subsequentSendDates || []).slice(0, 4).join(", ");
  return [
    `Today is ${pacing.today} in ${pacing.timezone}. Scheduled mail sends from ${String(pacing.sendHourBerlin).padStart(2, "0")}:00.`,
    pacing.firstSendDate
      ? `First send ${pacing.firstSendDate}${next ? `, then ${next}` : ""}.`
      : "Nothing is waiting to be sent.",
  ].join(" ");
}

function showFields(io, item) {
  fields(io, [
    ["id", item.id],
    ["status", item.status],
    ["revision", item.revision],
    ["basis", item.basisLabel || item.basis],
    ["kind", item.kind],
    ["from", item.from],
    ["to", (item.recipients || []).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email))],
    ["cc", item.cc],
    ["bcc", item.bcc],
    ["reply-to", item.replyTo],
    ["thread", item.threadId],
    ["subject", item.subject],
    ["attachments", (item.attachments || []).map((a) => (typeof a === "string" ? a : a?.name))],
    ["tags", item.tags],
    ["campaign", item.campaignId],
    ["organization", item.organizationId],
    ["contact", item.contactId],
    ["deal", item.dealId],
    ["task", item.taskId],
    ["sends", item.sendDate ? `${item.sendDate}${item.position ? ` (position ${item.position}${item.rollovers ? `, moved ${item.rollovers} day(s) by the cap` : ""})` : ""}` : ""],
    ["approved by", item.approval ? `${item.approval.reviewedBy} at ${item.approval.reviewedAt}` : ""],
    ["hold", item.hold ? `${item.hold.by}${item.hold.reason ? `: ${item.hold.reason}` : ""}` : ""],
    ["change request", item.changeRequest?.note],
    ["rejection", item.rejection ? `${item.rejection.by}${item.rejection.note ? `: ${item.rejection.note}` : ""}` : ""],
    ["failure", item.failure ? `${item.failure.reason}: ${item.failure.message}` : ""],
    ["next attempt", item.nextAttemptAt],
    ["attempts", item.attempts],
    ["gmail message", item.receipt?.messageId],
    ["sent at", item.receipt?.sentAt],
    ["content hash", item.contentHash],
    ["created", `${item.createdAt} by ${item.createdBy || ""}`],
    ["updated", item.updatedAt],
  ]);
}

function outcome(io, item, verb) {
  if (item) io.print(`${verb} ${item.id}: revision ${item.revision} is ${item.status}.`);
}

export async function list(args, io) {
  const query = {};
  for (const name of ["status", "tag", "basis", "q"]) {
    const v = optionalString(args, name);
    if (v !== undefined) query[name] = v;
  }
  const campaign = optionalString(args, "campaign");
  if (campaign !== undefined) query.campaignId = campaign;
  const result = await apiFor(args).get(ROOT, { query });
  if (!args.json) {
    table(io, result.items || [], columns, "No email in the queue.");
    io.print(dayText(result.pacing));
    if (result.backlogTask) io.print(`Backlog task: ${result.backlogTask.status} ${result.backlogTask.date} - ${result.backlogTask.description}`);
  }
  return result;
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops email-queue show <id>");
  const result = await apiFor(args).get(itemUrl(id));
  if (!args.json) {
    showFields(io, result.item);
    if (result.revisions?.length) {
      io.print("");
      table(io, result.revisions, [["REVISION", (r) => r.revision], ["BASIS", (r) => r.basis], ["BY", (r) => r.createdBy], ["AT", (r) => r.createdAt], ["HASH", (r) => r.contentHash]]);
    }
  }
  return result;
}

export async function review(args, io) {
  const id = positional(args, 0, "dataops email-queue review <id>");
  const result = await apiFor(args).get(`${itemUrl(id)}/review`);
  if (!args.json) {
    const c = result.content || {};
    const attachments = c.attachments || [];
    io.print(`Revision ${result.revision} of ${id}, exactly as it will be sent:`);
    fields(io, [
      ["from", c.from],
      ["to", (c.to || []).map((p) => (p.name ? `${p.name} <${p.email}>` : p.email))],
      ["cc", c.cc],
      ["bcc", c.bcc],
      ["reply-to", c.replyTo],
      ["thread", c.threadId],
      ["subject", c.subject],
    ]);
    if (attachments.length) {
      io.print("Attachments:");
      for (const attachment of attachments) io.print(`  - ${attachmentText(attachment)}`);
    }
    io.print("");
    io.print("--- text ---");
    io.print(String(c.text || ""));
    io.print("--- end ---");
    io.print(`Review token: ${result.reviewToken}`);
    io.print(`Approve it with: dataops email-queue approve ${id} --token ${result.reviewToken}`);
  }
  return result;
}

export async function create(args, io) {
  const key = required(args, "key", "key");
  const kind = optionalString(args, "kind") ?? "outreach";
  if (kind !== "outreach" && kind !== "transactional") throw new UsageError("--kind must be outreach or transactional.");
  const body = { idempotencyKey: key, kind };
  placement(body, args);
  const tags = splitList(args.tags);
  if (tags !== undefined) body.tags = tags;
  const template = optionalString(args, "template");
  const governed = template !== undefined || args.section !== undefined || args.values !== undefined;
  const content = {};
  envelope(content, args, { withRecipients: true });
  if (args.from !== undefined) content.from = required(args, "from", "from");
  if (content.recipients === undefined) throw new UsageError("--to is required: one or more email addresses.");
  const attachments = attachmentsFlag(args, "attach");
  if (attachments !== undefined) content.attachments = attachments;
  if (governed) {
    if (args.subject !== undefined || args.text !== undefined || args.textFile !== undefined || args.html !== undefined || args.htmlFile !== undefined) {
      throw new UsageError("A governed email is written by its template; drop --subject, --text and --html.");
    }
    if (!template) throw new UsageError("--template ID is required for a governed email.");
    const section = required(args, "section", "section");
    const values = jsonFlag(args, "values");
    if (values !== undefined && (!values || typeof values !== "object" || Array.isArray(values))) {
      throw new UsageError("--values must be a JSON object.");
    }
    body.basis = "governed";
    body.template = {
      id: template,
      sectionHeading: section,
      ...(args.subjectVariant !== undefined ? { subjectVariant: String(args.subjectVariant) } : {}),
      ...(values !== undefined ? { values } : {}),
    };
  } else {
    body.basis = "custom";
    const subject = required(args, "subject", "subject");
    const text = textFlag(args, "text");
    if (text === undefined) throw new UsageError("--text is required for a custom email (or --text-file).");
    const html = textFlag(args, "html");
    Object.assign(content, { subject, text, ...(html !== undefined ? { html } : {}) });
  }
  body.content = content;
  const result = await apiFor(args).post(`${ROOT}/items`, body);
  if (!args.json) {
    outcome(io, result.item, result.duplicate ? "Already queued" : "Queued");
    if (result.item?.sendDate) io.print(`It is due on ${result.item.sendDate} (Berlin).`);
    else if (result.item?.status === "pending-approval") io.print("It waits for the owner's review: dataops email-queue review <id>.");
  }
  return result;
}

export async function edit(args, io) {
  const id = positional(args, 0, "dataops email-queue edit <id> [fields]");
  const api = apiFor(args);
  const patch = {};
  envelope(patch, args, { withRecipients: true });
  const subject = optionalString(args, "subject");
  if (subject !== undefined) patch.subject = subject;
  const text = textFlag(args, "text");
  if (text !== undefined) patch.text = text;
  const html = textFlag(args, "html");
  if (html !== undefined) patch.html = html;
  const tags = splitList(args.tags);
  if (tags !== undefined) patch.tags = tags;
  const attachments = attachmentsFlag(args, "attach");
  if (attachments !== undefined && args.detach === true) throw new UsageError("Give --attach or --detach, not both.");
  if (attachments !== undefined) patch.attachments = attachments;
  else if (args.detach === true) patch.attachments = null;
  if (!Object.keys(patch).length) throw new UsageError("Nothing to edit.");
  const result = await api.put(itemUrl(id), { revision: await currentRevision(api, id, args), patch });
  if (!args.json) {
    outcome(io, result.item, "Edited");
    io.print("A content change starts a new revision; it is approved again before it can be sent.");
  }
  return result;
}

export async function importDrafts(args, io) {
  const raw = required(args, "drafts", "drafts");
  let drafts = jsonValue(String(raw), "drafts");
  if (drafts && !Array.isArray(drafts) && Array.isArray(drafts.drafts)) drafts = drafts.drafts;
  if (!Array.isArray(drafts)) throw new UsageError("--drafts must be a JSON array, or an object with a drafts array.");
  const result = await apiFor(args).post(`${ROOT}/import`, { drafts });
  if (!args.json) {
    io.print(`Imported ${result.created} draft(s) for review${result.duplicates ? `; ${result.duplicates} already queued` : ""}.`);
  }
  return result;
}

export async function approve(args, io) {
  const id = positional(args, 0, "dataops email-queue approve <id> --token TOKEN");
  const api = apiFor(args);
  const token = required(args, "token", "token");
  const result = await api.post(`${itemUrl(id)}/approve`, { revision: await currentRevision(api, id, args), reviewToken: token });
  if (!args.json) outcome(io, result.item, "Approved");
  return result;
}

export async function approveBatch(args, io) {
  const data = jsonFlag(args, "data");
  if (!data || !Array.isArray(data.items)) throw new UsageError("--data must be a JSON object with an items array.");
  const result = await apiFor(args).post(`${ROOT}/approve-batch`, data);
  if (!args.json) {
    io.print(`Approved ${(result.approved || []).length}; not approved: ${(result.failed || []).length}.`);
    for (const failure of result.failed || []) io.print(`  ${failure.id}: ${failure.code} - ${failure.message}`);
  }
  return result;
}

/** One item action that takes the revision it was seen at: reject, request-changes, hold, release, retry. */
async function revise(args, io, action, { noteFlag, noteRequired } = {}) {
  const note = noteFlag ? optionalString(args, noteFlag) : undefined;
  if (noteRequired && !note) throw new UsageError(`--${noteFlag} is required.`);
  const id = positional(args, 0, `dataops email-queue ${action} <id>`);
  const api = apiFor(args);
  const body = { revision: await currentRevision(api, id, args), ...(note !== undefined ? { [noteFlag]: note } : {}) };
  const result = await api.post(`${itemUrl(id)}/${action}`, body);
  if (!args.json) outcome(io, result.item, action === "retry" ? "Requeued" : action === "release" ? "Released" : "Updated");
  return result;
}

async function rerender(args, io) {
  const id = positional(args, 0, "dataops email-queue rerender <id>");
  const api = apiFor(args);
  const values = jsonFlag(args, "values");
  const result = await api.post(`${itemUrl(id)}/rerender`, { revision: await currentRevision(api, id, args), ...(values !== undefined ? { values } : {}) });
  if (!args.json) outcome(io, result.item, "Re-rendered");
  return result;
}

async function receipt(args, io) {
  const id = positional(args, 0, "dataops email-queue receipt <id>");
  const result = await apiFor(args).get(`${itemUrl(id)}/receipt`);
  if (!args.json) fields(io, [["status", result.status], ["gmail message", result.receipt?.messageId], ["thread", result.receipt?.threadId], ["sent at", result.receipt?.sentAt], ["failure", result.failure?.message]]);
  return result;
}

async function forecast(args, io) {
  const result = await apiFor(args).get(`${ROOT}/forecast`);
  if (!args.json) {
    io.print(dayText(result));
    const days = Object.entries(result.bySender).flatMap(([sender, cap]) => cap.days.map((day) => ({ sender, ...day })));
    table(io, days, [["SENDER", (d) => d.sender], ["DATE", (d) => d.date], ["LIMIT", (d) => d.limit], ["USED", (d) => d.used], ["REMAINING", (d) => d.remaining]], "No send days.");
  }
  return result;
}

async function backlogTask(args, io) {
  const result = await apiFor(args).get(`${ROOT}/backlog-task`);
  if (!args.json) {
    const t = result.backlogTask;
    io.print(t ? `Backlog task ${t.taskId}: ${t.status} ${t.date} - ${t.description}` : "No backlog task.");
  }
  return result;
}

async function drain(args, io) {
  const limit = integer(args.limit, "limit");
  const result = await apiFor(args).post(`${ROOT}/drain`, { ...(args.dryRun === true ? { dryRun: true } : {}), ...(limit !== undefined ? { limit } : {}) });
  if (!args.json) {
    const head = result.dryRun ? "Would send" : "Sent";
    io.print(`${head} ${result.dryRun ? result.wouldSend.length : result.sent}; ${result.claimed} claimed, ${result.failed} deferred, ${result.unknown} unknown, ${result.blocked} blocked.`);
    for (const [sender, remaining] of Object.entries(result.remainingTodayBySender)) {
      io.print(`${sender} has ${remaining} slots left today.`);
    }
    if (result.capReached) io.print("Some items rolled to a later day because their sender reached its cap.");
  }
  return result;
}

async function settings(args, io) {
  const api = apiFor(args);
  const limit = optionalString(args, "dailyLimit");
  const senderLimits = jsonFlag(args, "senderDailyLimits");
  if (limit !== undefined && (!Number.isInteger(Number(limit)) || Number(limit) < 1 || Number(limit) > 100)) {
    throw new UsageError("--daily-limit must be a whole number from 1 to 100.");
  }
  if (senderLimits !== undefined && (!senderLimits || typeof senderLimits !== "object" || Array.isArray(senderLimits))) {
    throw new UsageError("--sender-daily-limits must be a JSON object mapping addresses to limits.");
  }
  const url = `${ROOT}/settings`;
  const version = integer(args.version, "version");
  const current = limit === undefined || version === undefined ? await api.get(url) : null;
  const result = limit === undefined && senderLimits === undefined
    ? current
    : await api.put(url, {
      dailyLimit: limit === undefined ? current.dailyLimit : Number(limit),
      version: version ?? current.version,
      ...(senderLimits === undefined ? {} : { senderDailyLimits: senderLimits }),
    });
  if (!args.json) {
    io.print(`Default sender outreach limit is ${result.dailyLimit} per day (version ${result.version}).`);
    for (const [sender, dailyLimit] of Object.entries(result.senderDailyLimits)) io.print(`${sender} can send ${dailyLimit} per day.`);
  }
  return result;
}

export const commands = {
  list, show, review, create, edit, import: importDrafts, approve, "approve-batch": approveBatch,
  reject: (args, io) => revise(args, io, "reject", { noteFlag: "note" }),
  "request-changes": (args, io) => revise(args, io, "request-changes", { noteFlag: "note", noteRequired: true }),
  hold: (args, io) => revise(args, io, "hold", { noteFlag: "reason" }),
  release: (args, io) => revise(args, io, "release"),
  retry: (args, io) => revise(args, io, "retry"),
  rerender, receipt, forecast, "backlog-task": backlogTask, drain, settings,
};

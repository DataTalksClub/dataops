import { UsageError } from "../errors.mjs";
import { enc, fields, isoDate, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";
import { rewriteVerificationUri } from "./auth.mjs";
import { exportDocument } from "./documents-transfer.mjs";

export const TEMPLATES = [
  "newsletter-main",
  "newsletter-secondary",
  "newsletter-standalone",
  "webinar",
  "workshop",
  "podcast",
];

/** Domains whose form the event speaker fills, one template each. */
const SPEAKER_DOMAINS = ["webinar", "workshop"];

export const PODCAST_TEMPLATES = [
  "podcast",
];

export const newsletterDocHelp = `dataops newsletter doc - portal-hosted newsletter sponsor content documents

Usage
  dataops newsletter doc create <issue-id|card-id> [--slot primary|secondary] [--standalone]
      [--from DOC-ID] [--title T] [--sponsor NAME] [--date YYYY-MM-DD] [--link-type NAME]
      [--recipient EMAIL] [--recipient-name NAME] [--task TASK-ID] [--cc-reviewer true|false] [--email]
  dataops newsletter doc show <doc-id>
  dataops newsletter doc history <doc-id>
  dataops newsletter doc diff <doc-id> [--rev N]
  dataops newsletter doc export <doc-id> [--format md|docx|txt] [--output PATH]
  dataops newsletter doc delete <doc-id> --yes
  dataops newsletter doc list [--card <card-id>]
  dataops newsletter doc update <doc-id> [--status draft|submitted] [--field KEY=VALUE ...]
  dataops newsletter doc submit <doc-id>
  dataops newsletter doc reopen <doc-id>
  dataops newsletter doc email <doc-id>
  dataops newsletter doc send-email <doc-id> [--recipient EMAIL] [--recipient-name NAME] [--task TASK-ID]
      [--cc-reviewer true|false]
  dataops newsletter doc email-record <doc-id> --clear | --rebuild [--cc-reviewer true|false]
  dataops newsletter doc rotate-code <doc-id>

The email goes to the slot's current booking contact (the contact on the booked
deal, else the organization's primary contact), or to --recipient; never to
another contact of the organization. A slot booked for DataTalks.Club is one of
our own courses: the advertiser is Alexey, no sponsor email is prepared on
create, and Valeriia is not copied. Valeriia is copied on other sponsor emails
unless --cc-reviewer false (or --no-cc).
\`email\` previews the email (From/To/Cc/Subject/body) and sends nothing.
\`email-record --clear\` removes an unsent email record (e.g. after the slot was
rebooked); \`--rebuild\` replaces it with one prepared from the current booking,
without sending. A sent record is evidence and is never cleared.
`;

export const podcastDocHelp = `dataops podcast doc - portal-hosted podcast guest document (one per podcast card)

Usage
  dataops podcast doc create <card-id> [--from DOC-ID] [--title T] [--guest NAME] [--date YYYY-MM-DD] [--link-type NAME] [--email]
  dataops podcast doc show <doc-id>
  dataops podcast doc history <doc-id>
  dataops podcast doc diff <doc-id> [--rev N]
  dataops podcast doc export <doc-id> [--format md|docx|txt] [--output PATH]
  dataops podcast doc delete <doc-id> --yes
  dataops podcast doc list [--card <card-id>]
  dataops podcast doc update <doc-id> [--status draft|submitted] [--field KEY=VALUE ...]
  dataops podcast doc submit <doc-id>
  dataops podcast doc reopen <doc-id>
  dataops podcast doc email <doc-id>
  dataops podcast doc rotate-code <doc-id>
  dataops podcast doc templates

Each podcast card has at most one document (template: podcast) at /podcast-docs/sdoc-*.
`;

export const webinarDocHelp = `dataops webinar doc - webinar speaker materials

Usage
  dataops webinar doc create <card-id> [--from DOC-ID] [--speaker NAME] [--date YYYY-MM-DD] [--email]
  dataops webinar doc show <doc-id>
  dataops webinar doc history <doc-id>
  dataops webinar doc diff <doc-id> [--rev N]
  dataops webinar doc list [--card <card-id>]
  dataops webinar doc update <doc-id> [--field KEY=VALUE ...]
  dataops webinar doc submit <doc-id>
  dataops webinar doc reopen <doc-id>
  dataops webinar doc export <doc-id> [--format md|docx|txt] [--output PATH]
  dataops webinar doc email <doc-id>
  dataops webinar doc rotate-code <doc-id>
  dataops webinar doc delete <doc-id> --yes
  dataops webinar doc templates

Required to submit: talkTitle, outline (3–4 newline-separated bullets), bio.
Optional: summary, linkedinUrl, twitterUrl, githubUrl, websiteUrl, sponsorNotes.
Create links the form to the webinar card. Copy the share link or invitation
with email; these commands do not send messages.
`;

export const workshopDocHelp = `dataops workshop doc - workshop document (speaker materials + internal prep)

Usage
  dataops workshop doc create <card-id> [--from DOC-ID] [--speaker NAME] [--date YYYY-MM-DD] [--email]
  dataops workshop doc show <doc-id>
  dataops workshop doc history <doc-id>
  dataops workshop doc diff <doc-id> [--rev N]
  dataops workshop doc list [--card <card-id>]
  dataops workshop doc update <doc-id> [--field KEY=VALUE ...] [--template workshop]
  dataops workshop doc submit <doc-id>
  dataops workshop doc reopen <doc-id>
  dataops workshop doc export <doc-id> [--format md|docx|txt] [--output PATH]
  dataops workshop doc email <doc-id>
  dataops workshop doc rotate-code <doc-id>
  dataops workshop doc delete <doc-id> --yes
  dataops workshop doc templates

Required to submit: talkTitle, description, outline (3–6 newline-separated bullets), bio.
Optional: summary, dateTime, prerequisites, takeaway, linkedinUrl, twitterUrl,
githubUrl, websiteUrl, sponsorNotes.
Internal, never shown to the speaker: prepNotes, partnerQuestions.
Create links "Workshop document" on the workshop card. \`update --template workshop\`
switches an existing webinar form to the workshop type, keeping its content.
Copy the share link or invitation with email; these commands do not send messages.
`;

export function extractDocId(raw) {
  const text = String(raw || "").trim();
  const match = text.match(/\/(?:sponsor-docs|podcast-docs|guest-docs|webinar-docs|workshop-docs)\/([^/?#]+)/);
  if (match) return decodeURIComponent(match[1]);
  return text;
}

function commandPrefix(args) {
  return args?._commandPrefix || "dataops newsletter doc";
}

function normalizeDocUrls(doc, baseUrl) {
  if (!doc || !baseUrl) return doc;
  const next = { ...doc };
  if (next.docUrl) {
    next.docUrl = rewriteVerificationUri(next.docUrl, baseUrl);
  }
  if (next.shareUrl) {
    const rawShare = next.shareUrl;
    const rewrittenShare = rewriteVerificationUri(rawShare, baseUrl);
    next.shareUrl = rewrittenShare;
    if (next.emailDraft && typeof next.emailDraft.body === "string" && rawShare !== rewrittenShare) {
      next.emailDraft = {
        ...next.emailDraft,
        body: next.emailDraft.body.split(rawShare).join(rewrittenShare),
      };
    }
  }
  return next;
}

function parseFieldFlags(rawFieldFlag) {
  if (rawFieldFlag === undefined) return undefined;
  const entries = Array.isArray(rawFieldFlag) ? rawFieldFlag : [rawFieldFlag];
  const content = {};
  for (const raw of entries) {
    const text = String(raw);
    const eq = text.indexOf("=");
    if (eq < 1) {
      throw new UsageError(`--field takes KEY=VALUE, got "${text}".`);
    }
    const key = text.slice(0, eq).trim();
    const value = text.slice(eq + 1);
    content[key] = value;
  }
  return content;
}

export async function create(args, io) {
  const domain = args._domain;
  const prefix = commandPrefix(args);
  const createUsage =
    SPEAKER_DOMAINS.includes(domain)
      ? `${prefix} create <card-id> [--from DOC-ID] [--speaker NAME] [--date YYYY-MM-DD] [--email]`
      : domain === "podcast"
      ? `${prefix} create <card-id> [--template ${PODCAST_TEMPLATES.join("|")}] [--from DOC-ID] [--sponsor NAME] [--date YYYY-MM-DD] [--email]`
      : `${prefix} create <issue-id|card-id> [--slot primary|secondary] [--standalone] [--from DOC-ID] [--email]`;

  // Defensive recovery if a boolean flag (--standalone or --email) was placed immediately before the positional ID
  const positionals = [...(args._ || [])];
  let standalone = false;
  if (args.standalone !== undefined) {
    if (args.standalone === true || args.standalone === "true") {
      standalone = true;
    } else if (args.standalone === false || args.standalone === "false") {
      standalone = false;
    } else if (typeof args.standalone === "string") {
      standalone = true;
      positionals.unshift(args.standalone);
    }
  }
  let wantsEmail = false;
  if (args.email !== undefined) {
    if (args.email === true || args.email === "true") {
      wantsEmail = true;
    } else if (args.email === false || args.email === "false") {
      wantsEmail = false;
    } else if (typeof args.email === "string") {
      wantsEmail = true;
      positionals.unshift(args.email);
    }
  }

  const targetId = positional({ _: positionals }, 0, createUsage);
  const api = apiFor(args);
  const body = { cardId: targetId };
  const from = optionalString(args, "from");
  if (from !== undefined) body.from = extractDocId(from);

  const template = optionalString(args, "template");
  const slot = optionalString(args, "slot");

  if (SPEAKER_DOMAINS.includes(domain)) {
    if (slot !== undefined || standalone || (template !== undefined && template !== domain)) {
      throw new UsageError(`${prefix} uses the ${domain} template; newsletter slot flags do not apply.`);
    }
    body.template = domain;
  } else if (domain === "podcast") {
    if (slot !== undefined || standalone) {
      throw new UsageError(`--slot and --standalone apply to \`dataops newsletter doc create\`, not \`${prefix} create\`.`);
    }
    if (template !== undefined && !PODCAST_TEMPLATES.includes(template)) {
      throw new UsageError(`--template must be one of: ${PODCAST_TEMPLATES.join(", ")}.`);
    }
    if (template !== undefined || !from) body.template = template || "podcast";
  } else {
    if (slot !== undefined) {
      if (!["primary", "secondary", "main", "standalone"].includes(slot)) {
        throw new UsageError("--slot must be primary or secondary.");
      }
      body.slot = slot;
    }
    if (standalone) {
      if (slot === "secondary") {
        throw new UsageError("--standalone cannot be combined with --slot secondary.");
      }
      body.standalone = true;
      body.template = "newsletter-standalone";
    } else if (template !== undefined) {
      if (!TEMPLATES.includes(template)) {
        throw new UsageError(`--template must be one of: ${TEMPLATES.join(", ")}.`);
      }
      body.template = template;
    } else if (slot === "secondary") {
      body.template = "newsletter-secondary";
    } else if (slot === "standalone") {
      body.template = "newsletter-standalone";
    }
  }

  const title = optionalString(args, "title");
  if (title !== undefined) body.title = title;

  const sponsorName = optionalString(args, SPEAKER_DOMAINS.includes(domain) ? "speaker" : domain === "podcast" ? "guest" : "sponsor")
    ?? (domain === "podcast" ? optionalString(args, "sponsor") : undefined);
  if (sponsorName !== undefined) body.sponsorName = sponsorName;

  const date = isoDate(optionalString(args, "date"), "date");
  if (date !== undefined) body.publicationDate = date;

  const linkType = optionalString(args, "linkType");
  if (linkType !== undefined) body.linkType = linkType;

  const recipientEmail = optionalString(args, "recipient") ?? optionalString(args, "recipientEmail");
  if (recipientEmail !== undefined) body.recipientEmail = recipientEmail;

  const recipientName = optionalString(args, "recipientName");
  if (recipientName !== undefined) body.recipientName = recipientName;
  const taskId = optionalString(args, "task");
  if (taskId !== undefined) body.taskId = taskId;

  if (args.autoSendEmail === false || args.autoSendEmail === "false" || args.noAutoSend === true) {
    body.autoSendEmail = false;
  }
  const ccReviewer = ccReviewerFlag(args);
  if (ccReviewer !== undefined) body.ccReviewer = ccReviewer;

  const content = parseFieldFlags(args.field);
  if (content !== undefined) body.content = content;

  const result = await api.post("/api/sponsor-docs", body);
  if (result?.doc) {
    result.doc = normalizeDocUrls(result.doc, api.base);
  }
  if (args.json) return result;

  const doc = result.doc;
  const card = result.card;
  const targetLabel = card?.title
    ? `Card "${card.title}"`
    : result.issue?.publicationDate
      ? `issue ${result.issue.publicationDate} (${targetId})`
      : targetId;
  io.print(`Created ${domain === "workshop" ? "workshop document" : domain === "webinar" ? "speaker materials" : "sponsor doc"} ${doc.id} (${doc.template}) for ${targetLabel}.`);
  io.print(`Card link (${doc.linkType}): ${doc.docUrl}`);
  io.print(`Shareable link (with code): ${doc.shareUrl}`);
  io.print(`Access code: ${doc.accessCode}`);
  const delivery = result.emailDelivery || doc.emailDelivery;
  if (delivery) {
    if (delivery.state === "sent") {
      io.print(`Email delivery: sent from ${delivery.from} to ${delivery.to} (Gmail message ${delivery.messageId || "ok"}).`);
    } else if (delivery.state === "deferred" || delivery.state === "skipped") {
      io.print(`Email delivery (${delivery.from}): ${delivery.state} (${delivery.reason || delivery.state}) — ${delivery.message || ""}`);
    }
  }
  if (wantsEmail && doc.emailDraft) {
    io.print("");
    io.print(`Subject: ${doc.emailDraft.subject}`);
    io.print("");
    io.print(doc.emailDraft.body);
  }
  return result;
}

export async function list(args, io) {
  const api = apiFor(args);
  const cardId = optionalString(args, "card");
  const query = cardId ? { cardId } : {};
  const result = await api.get("/api/sponsor-docs", { query });
  let docs = (result.docs || []).map((d) => normalizeDocUrls(d, api.base));
  if (SPEAKER_DOMAINS.includes(args._domain)) {
    docs = docs.filter((d) => d.template === args._domain);
  } else if (args._domain === "podcast") {
    docs = docs.filter((d) => d.template === "podcast" || String(d.template || "").startsWith("podcast-"));
  } else if (args._domain === "newsletter") {
    docs = docs.filter((d) => !SPEAKER_DOMAINS.includes(d.template) && d.template !== "podcast" && !String(d.template || "").startsWith("podcast-"));
  }
  const payload = { ...result, docs };
  if (args.json) return payload;

  const whoCol = args._domain === "podcast" ? "GUEST" : SPEAKER_DOMAINS.includes(args._domain) ? "SPEAKER" : "SPONSOR";
  const emptyMsg = args._domain === "podcast" ? "No podcast documents found." : "No sponsor documents found.";
  table(
    io,
    docs,
    [
      ["ID", (doc) => doc.id],
      ["STATUS", (doc) => doc.status],
      ["TEMPLATE", (doc) => doc.template],
      ["DATE", (doc) => doc.publicationDate || ""],
      [whoCol, (doc) => doc.sponsorName || ""],
      ["LAST EDITED", (doc) => (doc.lastEditedAt ? `${doc.lastEditedAt.slice(0, 16).replace("T", " ")} (${doc.lastEditedBy || "staff"})` : "never")],
      ["TITLE", (doc) => doc.title],
    ],
    emptyMsg,
  );
  return payload;
}

export async function show(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} show <doc-id>`));
  const api = apiFor(args);
  const result = await api.get(`/api/sponsor-docs/${enc(id)}`);
  const doc = normalizeDocUrls(result.doc, api.base);
  const payload = { ...result, doc };
  if (args.json) return payload;

  const whoLabel = doc.template === "podcast" || String(doc.template || "").startsWith("podcast-")
    ? "guest"
    : SPEAKER_DOMAINS.includes(doc.template) ? "speaker" : "sponsor";
  fields(io, [
    ["id", doc.id],
    ["card", doc.cardId],
    ["title", doc.title],
    ["template", `${doc.template} (${doc.templateDefinition?.label || ""})`],
    ["status", doc.status === "submitted" ? "submitted (ready)" : "draft"],
    [whoLabel, doc.sponsorName],
    ["publication date", doc.publicationDate],
    ["card link slot", doc.linkType],
    ["canonical url", doc.docUrl],
    ["shareable url", doc.shareUrl],
    ["access code", doc.accessCode],
    ["last edited at", doc.lastEditedAt || "never"],
    ["last edited by", doc.lastEditedBy ? `${doc.lastEditedBy}${doc.lastEditedByName ? ` (${doc.lastEditedByName})` : ""}` : "never"],
    ["submitted at", doc.submittedAt],
    ["version", doc.version],
  ]);
  io.print("");
  const showFields = (doc.templateDefinition?.sections || [])
    .flatMap((s) => s.fields || [])
    .concat(doc.templateDefinition?.fields || []);
  for (const field of showFields) {
    const val = doc.content?.[field.key] || "";
    io.print(`${field.label} (${field.key}): ${val ? val : "(empty)"}`);
  }
  return payload;
}

export async function update(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} update <doc-id> [--status draft|submitted] [--field KEY=VALUE ...]`));
  const api = apiFor(args);
  const body = {};

  const title = optionalString(args, "title");
  if (title !== undefined) body.title = title;

  const sponsor = optionalString(args, SPEAKER_DOMAINS.includes(args._domain) ? "speaker" : "sponsor");
  if (sponsor !== undefined) body.sponsorName = sponsor === "none" ? null : sponsor;

  const template = optionalString(args, "template");
  if (template !== undefined) {
    if (!TEMPLATES.includes(template)) throw new UsageError(`--template must be one of: ${TEMPLATES.join(", ")}.`);
    body.template = template;
  }

  const date = optionalString(args, "date");
  if (date !== undefined) {
    body.publicationDate = date === "none" ? null : isoDate(date, "date");
  }

  const status = optionalString(args, "status");
  if (status !== undefined) {
    if (!["draft", "submitted"].includes(status)) {
      throw new UsageError("--status must be draft or submitted.");
    }
    body.status = status;
  }

  const content = parseFieldFlags(args.field);
  if (content !== undefined) body.content = content;

  if (!Object.keys(body).length) {
    throw new UsageError("Nothing to change. Pass --status, --field KEY=VALUE, --title, --sponsor, --date, or --template.");
  }

  const result = await api.put(`/api/sponsor-docs/${enc(id)}`, body);
  const doc = normalizeDocUrls(result.doc, api.base);
  const payload = { ...result, doc };
  if (args.json) return payload;

  io.print(`Updated sponsor doc ${doc.id} [${doc.status}] (version ${doc.version}).`);
  for (const warning of doc.warnings || []) io.print(`Warning: ${warning}`);
  return payload;
}

export async function submit(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} submit <doc-id>`));
  return update({ ...args, _: [id], status: "submitted" }, io);
}

export async function reopen(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} reopen <doc-id>`));
  return update({ ...args, _: [id], status: "draft" }, io);
}

export async function exportMarkdown(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} export <doc-id>`));
  if (args.format !== undefined || args.output !== undefined) {
    return exportDocument(args, io, `/api/sponsor-docs/${enc(id)}/export`, id);
  }
  const api = apiFor(args);
  const result = await api.get(`/api/sponsor-docs/${enc(id)}/export`);
  if (args.json) return result;
  io.print(result.markdown || "");
  return result;
}

function ccReviewerFlag(args) {
  if (args.noCc === true) return false;
  if (args.ccReviewer === undefined) return undefined;
  if (args.ccReviewer === true || args.ccReviewer === "true") return true;
  if (args.ccReviewer === false || args.ccReviewer === "false") return false;
  throw new UsageError("--cc-reviewer must be true or false.");
}

function describeDelivery(delivery) {
  if (!delivery) return "none";
  const to = delivery.to ? ` to ${delivery.to}` : "";
  const cc = delivery.cc?.length ? ` cc ${delivery.cc.join(", ")}` : "";
  return `${delivery.state}${delivery.reason ? ` (${delivery.reason})` : ""}${to}${cc}${delivery.subject ? ` — "${delivery.subject}"` : ""}`;
}

export async function email(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} email <doc-id>`));
  const api = apiFor(args);
  const result = await api.get(`/api/sponsor-docs/${enc(id)}`);
  const doc = normalizeDocUrls(result.doc, api.base);
  const preview = {
    id: doc.id,
    shareUrl: doc.shareUrl,
    accessCode: doc.accessCode,
    emailDraft: doc.emailDraft,
    emailDelivery: doc.emailDelivery || null,
    ...(doc.emailRecordStale ? { emailRecordStale: true } : {}),
  };
  if (args.json) return preview;
  if (!doc.emailDraft) {
    io.print(`Shareable link: ${doc.docUrl}`);
    return result;
  }
  const draft = doc.emailDraft;
  if (draft.from) io.print(`From: ${draft.from}`);
  if ("to" in draft) {
    io.print(`To: ${draft.to ? `${draft.recipientName ? `${draft.recipientName} ` : ""}<${draft.to}>` : "(no booking contact; pass --recipient to send-email)"}`);
  }
  if (Array.isArray(draft.cc)) io.print(`Cc: ${draft.cc.length ? draft.cc.join(", ") : "(none)"}`);
  if (draft.ownCourse) io.print("Own-course slot: the advertiser is Alexey; no sponsor email is sent automatically.");
  io.print(`Subject: ${draft.subject}`);
  io.print("");
  io.print(draft.body);
  if (doc.emailRecordStale) {
    io.print("");
    io.print(`Stale email record from an earlier booking: ${describeDelivery(doc.emailDelivery)}`);
    io.print(`Clear it with: ${prefix} email-record ${doc.id} --clear`);
  }
  return preview;
}

export async function emailRecord(args, io) {
  const prefix = commandPrefix(args);
  const usage = `${prefix} email-record <doc-id> --clear | --rebuild [--cc-reviewer true|false]`;
  const id = extractDocId(positional(args, 0, usage));
  if (Boolean(args.clear) === Boolean(args.rebuild)) throw new UsageError(`Pass exactly one of --clear or --rebuild. Usage: ${usage}`);
  const body = { action: args.clear ? "clear" : "rebuild" };
  const ccReviewer = ccReviewerFlag(args);
  if (ccReviewer !== undefined) body.ccReviewer = ccReviewer;
  const api = apiFor(args);
  const result = await api.post(`/api/sponsor-docs/${enc(id)}/email-record`, body);
  if (result?.doc) result.doc = normalizeDocUrls(result.doc, api.base);
  if (args.json) return result;
  io.print(`Previous email record: ${describeDelivery(result.previous)}`);
  io.print(result.action === "clear"
    ? `Cleared the email record of ${id}. Nothing was sent.`
    : `Rebuilt the email record of ${id} from the current booking (not sent): ${describeDelivery(result.emailDelivery)}`);
  return result;
}

export async function sendEmail(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} send-email <doc-id> [--recipient EMAIL] [--recipient-name NAME] [--task TASK-ID]`));
  const api = apiFor(args);
  const body = {};
  const recipientEmail = optionalString(args, "recipient") ?? optionalString(args, "recipientEmail");
  if (recipientEmail !== undefined) body.recipientEmail = recipientEmail;
  const recipientName = optionalString(args, "recipientName");
  if (recipientName !== undefined) body.recipientName = recipientName;
  const taskId = optionalString(args, "task");
  if (taskId !== undefined) body.taskId = taskId;
  const ccReviewer = ccReviewerFlag(args);
  if (ccReviewer !== undefined) body.ccReviewer = ccReviewer;

  const result = await api.post(`/api/sponsor-docs/${enc(id)}/send-email`, body);
  if (result?.doc) {
    result.doc = normalizeDocUrls(result.doc, api.base);
  }
  if (args.json) return result;
  const delivery = result.emailDelivery || result.doc?.emailDelivery;
  if (delivery?.state === "sent") {
    io.print(`Sent sponsor form email from ${delivery.from} to ${delivery.to} (Gmail message ${delivery.messageId || "ok"}).`);
  } else {
    io.print(`Email delivery (${delivery?.from || "orin@datatalks.club"}): ${delivery?.state || "unknown"} (${delivery?.reason || "unknown"}) — ${delivery?.message || ""}`);
  }
  return result;
}

export async function rotateCode(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} rotate-code <doc-id>`));
  const api = apiFor(args);
  const result = await api.post(`/api/sponsor-docs/${enc(id)}/rotate-code`, {});
  const doc = normalizeDocUrls(result.doc, api.base);
  const payload = { ...result, doc };
  if (args.json) return payload;
  io.print(`Rotated access code for ${doc.id}.`);
  io.print(`Shareable link (with code): ${doc.shareUrl}`);
  io.print(`Access code: ${doc.accessCode}`);
  return payload;
}

export async function templates(args, io) {
  const api = apiFor(args);
  const result = await api.get("/api/sponsor-docs/templates");
  if (args.json) return result;
  table(
    io,
    result.templates || [],
    [
      ["TEMPLATE", (t) => t.key],
      ["LINK SLOT", (t) => t.defaultLinkType],
      [
        "FIELDS",
        (t) =>
          (t.sections || [])
            .flatMap((s) => s.fields || [])
            .concat(t.fields || [])
            .map((f) => f.key)
            .join(", "),
      ],
      ["LABEL", (t) => t.label],
    ],
    "No templates.",
  );
  return result;
}

function formatActor(rev) {
  if (!rev) return "unknown";
  const kind = rev.actorKind || "staff";
  return rev.actorName ? `${kind} (${rev.actorName})` : kind;
}

export function formatLineDiff(beforeText, afterText) {
  const a = String(beforeText ?? "").split("\n");
  const b = String(afterText ?? "").split("\n");
  // Fallback to simple -/+ if very large to avoid O(N*M) memory blowup
  if (a.length * b.length > 250000) {
    return [
      ...a.map((line) => `- ${line}`),
      ...b.map((line) => `+ ${line}`),
    ];
  }
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Uint32Array(n + 1));
  for (let i = m - 1; i >= 0; i -= 1) {
    for (let j = n - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const lines = [];
  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) {
      lines.push(`  ${a[i]}`);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      lines.push(`- ${a[i]}`);
      i += 1;
    } else {
      lines.push(`+ ${b[j]}`);
      j += 1;
    }
  }
  while (i < m) {
    lines.push(`- ${a[i]}`);
    i += 1;
  }
  while (j < n) {
    lines.push(`+ ${b[j]}`);
    j += 1;
  }
  return lines;
}

export async function history(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} history <doc-id>`));
  const api = apiFor(args);
  const result = await api.get(`/api/sponsor-docs/${enc(id)}/history`);
  if (args.json) return result;

  const revisions = result.revisions || [];
  table(
    io,
    revisions,
    [
      ["REV", (rev) => String(rev.revision)],
      ["TIMESTAMP", (rev) => rev.createdAt ? rev.createdAt.slice(0, 19).replace("T", " ") : ""],
      ["AUTHOR", (rev) => formatActor(rev)],
      ["STATUS", (rev) => (rev.beforeStatus !== rev.afterStatus ? `${rev.beforeStatus} -> ${rev.afterStatus}` : rev.afterStatus || "")],
      ["CHANGED", (rev) => (rev.changedFields?.length ? rev.changedFields.join(", ") : "(no changes)")],
    ],
    `No revisions recorded for ${id}.`,
  );
  return result;
}

export async function diff(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} diff <doc-id> [--rev N]`));
  let revTarget = "latest";
  if (args.rev !== undefined) {
    const rawRev = String(args.rev).trim();
    if (!/^[1-9]\d*$/.test(rawRev)) {
      throw new UsageError(`--rev must be a positive integer, got "${args.rev}".`);
    }
    revTarget = rawRev;
  }
  const api = apiFor(args);
  const result = await api.get(`/api/sponsor-docs/${enc(id)}/history/${enc(revTarget)}`);
  if (args.json) return result;

  const rev = result.revision;
  io.print(`Revision ${rev.revision} of ${id} (doc version ${rev.docVersion})`);
  io.print(`Author: ${formatActor(rev)}`);
  io.print(`Timestamp: ${rev.createdAt}`);

  const before = rev.before || {};
  const after = rev.after || {};
  let printedAny = false;

  for (const [key, label] of [
    ["title", "Title"],
    ["sponsorName", "Sponsor"],
    ["publicationDate", "Publication date"],
    ["template", "Template"],
    ["status", "Status"],
  ]) {
    const prev = before[key] ?? null;
    const next = after[key] ?? null;
    if (prev !== next) {
      printedAny = true;
      io.print("");
      io.print(`--- ${label} (${key}) [before]`);
      io.print(`+++ ${label} (${key}) [after]`);
      io.print(`- ${prev ?? "(empty)"}`);
      io.print(`+ ${next ?? "(empty)"}`);
    }
  }

  const templateFields = (result.templateDefinition?.sections || [])
    .flatMap((s) => s.fields || [])
    .concat(result.templateDefinition?.fields || []);
  const labelByKey = new Map(templateFields.map((f) => [f.key, f.label]));
  const beforeContent = before.content || {};
  const afterContent = after.content || {};
  const orderedKeys = [
    ...templateFields.map((f) => f.key),
    ...[...new Set([...Object.keys(beforeContent), ...Object.keys(afterContent)])]
      .filter((k) => !labelByKey.has(k)),
  ];

  for (const key of orderedKeys) {
    const prev = String(beforeContent[key] ?? "");
    const next = String(afterContent[key] ?? "");
    if (prev === next) continue;
    printedAny = true;
    const label = labelByKey.get(key) || key;
    io.print("");
    io.print(`--- ${label} (${key}) [before]`);
    io.print(`+++ ${label} (${key}) [after]`);
    for (const line of formatLineDiff(prev, next)) {
      io.print(line);
    }
  }

  if (!printedAny) {
    io.print("");
    io.print("(No content or metadata changes in this revision.)");
  }
  return result;
}

export async function remove(args, io) {
  const prefix = commandPrefix(args);
  const id = extractDocId(positional(args, 0, `${prefix} delete <doc-id> --yes`));
  if (!args.yes) {
    throw new UsageError(`Re-run with --yes to confirm deletion: ${prefix} delete ${id} --yes`);
  }
  const api = apiFor(args);
  const result = await api.delete(`/api/sponsor-docs/${enc(id)}`);
  if (args.json) return result;
  io.print(`Deleted sponsor doc ${id} (${result.deleted?.title || ""}).`);
  return result;
}

export const commands = {
  create,
  list,
  show,
  history,
  diff,
  update,
  submit,
  reopen,
  export: exportMarkdown,
  email,
  "send-email": sendEmail,
  "email-record": emailRecord,
  "rotate-code": rotateCode,
  templates,
  delete: remove,
};

/**
 * Handler for `dataops newsletter doc <action> ...` and `dataops podcast doc <action> ...`.
 */
export function domainDocCommand(domain) {
  const prefix = `dataops ${domain} doc`;
  return async function docHandler(args, io) {
    const [action, ...rest] = args._ || [];
    if (!action || action === "help") {
      if (!action) {
        const usageLine =
          domain === "podcast"
            ? `${prefix} <create|show|export|delete|list|update|submit|reopen|email|rotate-code> ...`
            : `${prefix} <create|show|export|delete|list|update|submit|reopen|email|rotate-code> ...`;
        throw new UsageError(`Missing doc action. Usage: ${usageLine}`);
      }
      io.print(domain === "workshop" ? workshopDocHelp : domain === "webinar" ? webinarDocHelp : domain === "podcast" ? podcastDocHelp : newsletterDocHelp);
      return undefined;
    }
    const fn = commands[action];
    if (!fn) {
      throw new UsageError(
        `Unknown subcommand: ${prefix} ${action}. One of: ${Object.keys(commands).join(", ")}.`,
      );
    }
    return fn(
      {
        ...args,
        _: rest,
        _domain: domain,
        _commandPrefix: prefix,
      },
      io,
    );
  };
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "./case-store.mjs";
import { sha } from "./erasure-adapters.mjs";
import { agreedTemplateDigest, renderEmail, templateDigest } from "./erasure-mail.mjs";
import { FlowError } from "./erasure-flow.mjs";

/**
 * Original-thread reply to the verified person with the receipt wording and
 * the protected export. The email goes through the email queue: the owner
 * reviews and approves the exact revision, and the queue's own drain sends
 * it once. Nothing here sends mail directly.
 */

const itemUrl = (id) => `/api/email-queue/items/${encodeURIComponent(id)}`;

/** The mail as the case defines it, before the queue sees it. */
export function buildMail(state, { thread, originalSubject, fileId, now }) {
  const deleted = [];
  const kept = [];
  for (const entry of Object.values(state.sources)) {
    if (entry.status === "erased_verified") {
      deleted.push({ label: entry.label });
      for (const item of entry.retained ?? []) kept.push({ label: item.name, note: item.note });
    } else if (entry.status === "retained_disposition") {
      kept.push({ label: entry.label, note: entry.reason });
    }
  }
  const expires = state.plan?.expiresAt ?? new Date(now).toISOString();
  return { thread, fileId, ...renderEmail({ originalSubject, deleted, kept, expires: expires.slice(0, 10) }) };
}

function requireDeliverable(state, store, { live, agreed }) {
  if (!state.completedAt) throw new FlowError("scope_unresolved_or_unconfirmed");
  if (state.mail?.sentAt) throw new FlowError("already_sent");
  if (live && agreed !== templateDigest()) throw new FlowError("template_not_agreed");
  if (!store.exists("recipient", "receipt.md") || !store.exists("recipient", "data.json")) throw new FlowError("receipt_or_export_missing");
}

/** Upload the protected export as a private Task file, once, and remember its hash. */
export async function uploadExport(root, { api, taskId, upload }) {
  const store = openStore(root);
  return store.locked(async () => {
    const state = store.read("operator", "case.json");
    requireDeliverable(state, store, { live: false });
    if (state.mode !== "live") throw new FlowError("synthetic_cases_never_upload");
    if (state.mail?.fileId) return { fileId: state.mail.fileId, deduplicated: true };
    const path = join(root, "recipient", "data.json");
    const expected = sha(readFileSync(path));
    const result = await upload(api, taskId, path, "document");
    const file = result.file ?? result;
    const checksum = String(file.checksum ?? file.sha256 ?? "").replace(/^sha256:/, "");
    if (!file.id || checksum !== expected) throw new FlowError("uploaded_export_does_not_match");
    state.mail = { ...(state.mail ?? {}), fileId: file.id, exportSha256: expected, taskId };
    store.write("operator", "case.json", state);
    return { fileId: file.id, deduplicated: false };
  });
}

/** Render the draft; in a live case also create the queue item (deduplicated by case key). */
export async function draftMail(root, { api, thread, originalSubject, now = Date.now(), agreed = agreedTemplateDigest }) {
  const store = openStore(root);
  return store.locked(async () => {
    const state = store.read("operator", "case.json");
    requireDeliverable(state, store, { live: state.mode === "live", agreed });
    if (!thread || !originalSubject) throw new FlowError("original_thread_and_subject_required");
    const mail = buildMail(state, { thread, originalSubject, fileId: state.mail?.fileId, now });
    store.write("operator", "mail-preview.txt", `${mail.subject}\n\n${mail.text}`);
    store.write("operator", "mail-preview.html", mail.html);
    const contentHash = sha(JSON.stringify([state.subject.email, mail.thread, mail.subject, mail.text, mail.html, state.mail?.exportSha256 ?? null]));
    if (state.mode === "synthetic") return { queued: false, contentHash, subject: mail.subject };
    if (!mail.fileId) throw new FlowError("export_not_uploaded");
    const key = `privacy-erasure-${state.caseId}`;
    const result = await api.post("/api/email-queue/items", {
      idempotencyKey: key, kind: "transactional", basis: "custom", taskId: state.mail.taskId,
      content: {
        recipients: [state.subject.email], threadId: mail.thread, subject: mail.subject, text: mail.text, html: mail.html,
        attachments: [{ fileId: mail.fileId, name: "your-data.json" }],
      },
    });
    state.mail = { ...state.mail, itemId: result.item.id, key, contentHash, thread: mail.thread, subject: mail.subject };
    store.write("operator", "case.json", state);
    return { queued: true, itemId: result.item.id, deduplicated: result.duplicate === true, status: result.item.status, contentHash };
  });
}

/** Compare the queued item with the approved case content; record the receipt once it is sent. */
export async function mailStatus(root, { api }) {
  const store = openStore(root);
  return store.locked(async () => {
    const state = store.read("operator", "case.json");
    if (!state.mail?.itemId) throw new FlowError("no_draft");
    const { item } = await api.get(itemUrl(state.mail.itemId));
    const attachment = item.attachments?.[0];
    const recipients = (item.recipients ?? []).map((entry) => String(entry.email ?? entry).toLowerCase());
    const expected = sha(JSON.stringify([state.subject.email, state.mail.thread, state.mail.subject, item.text, item.html, state.mail.exportSha256]));
    const matches = recipients.length === 1 && recipients[0] === state.subject.email && item.threadId === state.mail.thread &&
      item.subject === state.mail.subject && (item.cc ?? []).length === 0 && (item.bcc ?? []).length === 0 &&
      item.attachments?.length === 1 && attachment.fileId === state.mail.fileId && attachment.sha256 === state.mail.exportSha256 &&
      expected === state.mail.contentHash;
    if (!matches) return { status: "content_drift", itemStatus: item.status, sendAllowed: false };
    if (item.status === "sent" && item.receipt?.messageId && !state.mail.sentAt) {
      state.mail.sentAt = item.receipt.sentAt;
      state.mail.messageId = item.receipt.messageId;
      state.audit.push({ at: new Date().toISOString(), event: "recipient_mail_sent" });
      store.write("operator", "case.json", state);
    }
    return { status: item.status, itemId: item.id, revision: item.revision, approvedBy: item.approval?.reviewedBy ?? null, sendAllowed: true, sentAt: state.mail.sentAt ?? null };
  });
}

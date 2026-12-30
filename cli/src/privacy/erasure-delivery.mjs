import { createCipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openStore } from "./case-store.mjs";
import { sha } from "./erasure-adapters.mjs";
import { agreedTemplateDigest, renderEmail, templateDigest } from "./erasure-mail.mjs";
import { blanketStatus, FlowError } from "./erasure-flow.mjs";

const itemUrl = (id) => `/api/email-queue/items/${encodeURIComponent(id)}`;
const outbox = "pending-download-mail.json";
const CHUNK_BYTES = 1024 * 1024;
const MAX_EXPORT_BYTES = 20 * CHUNK_BYTES;
const textPlaceholder = "<DOWNLOAD LINK>";
const htmlPlaceholder = "&lt;DOWNLOAD LINK&gt;";

export function downloadLinkFromMail({ text }) {
  const match = text.match(/https:\/\/datatalks\.club\/privacy\/export\/#[-_A-Za-z0-9]{43}(?![-_A-Za-z0-9])|http:\/\/127\.0\.0\.1:[0-9]+\/privacy\/export\/#[-_A-Za-z0-9]{43}(?![-_A-Za-z0-9])/);
  if (!match) throw new FlowError("delivery_link_failed");
  return match[0];
}

/** Compose the fixed template and its case-specific download parameter. */
function buildMail({ thread, originalSubject, downloadLink }) {
  const { subject, text, html } = renderEmail({ originalSubject });
  if (text.split(textPlaceholder).length !== 2 || html.split(htmlPlaceholder).length !== 2) {
    throw new FlowError("download_placeholder_missing");
  }
  return {
    thread, subject,
    text: text.replace(textPlaceholder, downloadLink),
    html: html.replace(htmlPlaceholder, `<a href="${downloadLink}">${downloadLink}</a>`),
  };
}

function requireDeliverable(state, store, agreed) {
  if (!state.completedAt || state.pendingTaskNote || !blanketStatus(state).allowed) throw new FlowError("scope_unresolved_or_unconfirmed");
  if (state.mail?.sentAt) throw new FlowError("already_sent");
  if (!Object.values(state.sources).some((entry) => entry.status === "erased_verified")) {
    throw new FlowError("nothing_deleted_to_report");
  }
  if (state.mode === "live" && agreed !== templateDigest()) throw new FlowError("template_not_agreed");
  if (!store.exists("recipient", "receipt.md") || !store.exists("recipient", "data.json")) throw new FlowError("receipt_or_export_missing");
}

const mailHash = (state, mail) => sha(JSON.stringify([
  state.subject.email, mail.thread, mail.subject, mail.text, mail.html, state.delivery.tokenDigest,
]));

export async function draftMail(root, { api, website, taskId, thread, originalSubject, agreed = agreedTemplateDigest, now = Date.now() }) {
  const store = openStore(root);
  return store.locked(async () => {
    const state = store.read("operator", "case.json");
    requireDeliverable(state, store, agreed);
    const live = state.mode === "live";
    if (!thread || !originalSubject || (live && !taskId)) throw new FlowError("original_thread_and_subject_required");
    if (live && state.requestRef !== taskId) throw new FlowError("erasure_task_binding_mismatch");
    if (!website) throw new FlowError("delivery_credential_required");
    const expiresAt = live ? state.plan.copyExpiresAt : state.plan.expiresAt;
    if (!expiresAt || Date.parse(expiresAt) <= now) throw new FlowError("delivery_expired");
    if (live && state.mail?.fileId) throw new FlowError("legacy_attachment_requires_review");
    if (state.mail?.itemId) {
      if (!state.delivery || state.mail.thread !== thread || state.mail.taskId !== taskId ||
          state.mail.subject !== renderEmail({ originalSubject }).subject) throw new FlowError("mail_case_conflict");
      if (store.exists("operator", outbox)) store.remove("operator", outbox);
      return { queued: true, itemId: state.mail.itemId, deduplicated: true, status: "already_queued" };
    }
    const bytes = readFileSync(join(root, "recipient", "data.json"));
    if (bytes.length > MAX_EXPORT_BYTES) throw new FlowError("export_too_large");
    const savedExport = JSON.parse(bytes.toString("utf8"));
    if (sha(JSON.stringify(savedExport)) !== state.plan.exportHash) throw new FlowError("prepared_export_missing_or_changed");
    const exportDigest = sha(bytes);
    // Keep the link only inside a private pending email. Keep the pending email
    // until the queue acknowledges it so retries reuse the same case token.
    if (!store.exists("operator", outbox)) {
      if (state.delivery) throw new FlowError("mail_case_conflict");
      const downloadLink = website.linkFor(randomBytes(32).toString("base64url"));
      const mail = buildMail({ thread, originalSubject, downloadLink });
      store.write("operator", outbox, { mail, taskId, exportDigest, nonce: randomBytes(12).toString("base64") });
    }
    const pending = store.read("operator", outbox);
    const { mail } = pending;
    const link = downloadLinkFromMail(mail);
    const token = new URL(link).hash.slice(1);
    const tokenDigest = sha(token);
    const expected = buildMail({ thread, originalSubject, downloadLink: link });
    if (pending.taskId !== taskId || pending.exportDigest !== exportDigest ||
        JSON.stringify(mail) !== JSON.stringify(expected) || (state.delivery && state.delivery.tokenDigest !== tokenDigest)) {
      throw new FlowError("mail_case_conflict");
    }
    state.delivery ??= { tokenDigest, expiresAt, downloads: [], restoreRequestedAt: null, deletedAt: null };
    store.write("operator", "case.json", state);
    // The website only receives the sealed copy. Backups of its database
    // contain neither the plaintext nor the key needed to recover it.
    const nonce = Buffer.from(pending.nonce, "base64");
    const cipher = createCipheriv("aes-256-gcm", Buffer.from(token, "base64url"), nonce);
    cipher.setAAD(Buffer.from(state.caseId, "ascii"));
    const sealed = Buffer.concat([nonce, cipher.update(bytes), cipher.final(), cipher.getAuthTag()]);
    const fileDigest = sha(sealed);
    let ready = false;
    for (let offset = 0; offset < sealed.length && !ready; offset += CHUNK_BYTES) {
      const stored = await website.admin("store", state.caseId, {
        token_digest: tokenDigest, expires_at: expiresAt, file_digest: fileDigest, sealed_size: sealed.length, offset,
        sealed_file: sealed.subarray(offset, offset + CHUNK_BYTES).toString("base64"),
      });
      if (stored.file_digest !== fileDigest || Date.parse(stored.expires_at) !== Date.parse(expiresAt)) {
        throw new FlowError("uploaded_export_does_not_match");
      }
      ready = stored.ready === true;
    }
    if (!ready) throw new FlowError("uploaded_export_does_not_match");
    await website.verify(link, bytes.length);
    const contentHash = mailHash(state, mail);
    if (!live) return { queued: false, contentHash };

    const key = `privacy-erasure-${state.caseId}`;
    const result = await api.post("/api/email-queue/items", {
      idempotencyKey: key, kind: "transactional", basis: "custom", taskId,
      content: { recipients: [state.subject.email], threadId: mail.thread, subject: mail.subject, text: mail.text, html: mail.html },
    }).catch(() => { throw new FlowError("delivery_queue_unavailable"); });
    state.mail = { itemId: result.item.id, key, contentHash, thread, subject: mail.subject, taskId };
    store.write("operator", "case.json", state);
    store.remove("operator", outbox);
    return { queued: true, itemId: result.item.id, deduplicated: result.duplicate === true, status: result.item.status, contentHash };
  });
}

/** Read the website audit into the operator case without reading file contents. */
export async function syncDelivery(root, { website, expire = false, now = Date.now() }) {
  const store = openStore(root);
  return store.locked(async () => {
    const state = store.read("operator", "case.json");
    if (!state.delivery) return null;
    const record = await website.admin(expire ? "expire" : "status", state.caseId);
    if (record) {
      if (Date.parse(record.expires_at) !== Date.parse(state.delivery.expiresAt)) throw new FlowError("mail_case_conflict");
      state.delivery.downloads = record.downloads;
      state.delivery.restoreRequestedAt = record.restore_requested_at;
      state.delivery.deletedAt = record.deleted_at;
    } else if (expire && Date.parse(state.delivery.expiresAt) <= now) {
      // A failure before the store request reached the website left no server copy.
      state.delivery.deletedAt ??= new Date(now).toISOString();
    }
    if (state.delivery.deletedAt && store.exists("operator", outbox)) store.remove("operator", outbox);
    store.write("operator", "case.json", state);
    return state.delivery;
  });
}

/** Compare the queued item with the case and record the original threaded send. */
export async function mailStatus(root, { api, website, now = Date.now() }) {
  await syncDelivery(root, { website });
  const store = openStore(root);
  return store.locked(async () => {
    const state = store.read("operator", "case.json");
    if (!state.delivery || !state.mail?.itemId) throw new FlowError("no_draft");
    const { item } = await api.get(itemUrl(state.mail.itemId))
      .catch(() => { throw new FlowError("delivery_queue_unavailable"); });
    const recipients = (item.recipients ?? []).map((entry) => String(entry.email ?? entry).toLowerCase());
    const matches = recipients.length === 1 && recipients[0] === state.subject.email && item.threadId === state.mail.thread &&
      item.subject === state.mail.subject && (item.cc ?? []).length === 0 && (item.bcc ?? []).length === 0 &&
      (item.attachments ?? []).length === 0 &&
      mailHash(state, { ...item, thread: item.threadId }) === state.mail.contentHash;
    if (!matches) return { status: "content_drift", itemStatus: item.status, sendAllowed: false };
    if (item.status === "sent" && item.receipt?.messageId && !state.mail.sentAt) {
      state.mail.sentAt = item.receipt.sentAt;
      state.mail.messageId = item.receipt.messageId;
      state.audit.push({ at: new Date(now).toISOString(), event: "recipient_mail_sent" });
      store.write("operator", "case.json", state);
    }
    const sendAllowed = !state.delivery.deletedAt && Date.parse(state.delivery.expiresAt) > now;
    return { status: item.status, itemId: item.id, revision: item.revision, approvedBy: item.approval?.reviewedBy ?? null, sendAllowed, sentAt: state.mail.sentAt ?? null };
  });
}

export function readSyntheticDraft(root) {
  const store = openStore(root);
  if (store.read("operator", "case.json").mode !== "synthetic") throw new FlowError("synthetic_subject_only");
  return store.read("operator", outbox).mail;
}

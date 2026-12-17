import { createHash } from "node:crypto";

/**
 * The recipient email for a completed erasure.
 *
 * Alexey must agree to this exact wording before any send. Agreement is
 * recorded by committing the digest below as `agreedTemplateDigest`; until
 * then a live draft is refused. Changing any template line changes the digest
 * and withdraws the agreement.
 */

export const templateVersion = 1;

// Set to the value `dataops erasure template` prints once Alexey has agreed.
export const agreedTemplateDigest = null;

const lines = {
  subject: "Re: {SUBJECT}",
  greeting: "Hello,",
  done: "We have completed your request to delete your personal data from DataTalks.Club systems.",
  covered: "What we deleted, checked afterwards by a separate read of each system:",
  retained: "What we kept, and why:",
  attached: "The attached file is a copy of all the data we held about you. It contains only your own records.",
  restore: "As a safeguard against accidental deletion we keep an encrypted recovery copy that nothing reads unless a mistake has to be undone. It is deleted for good on {EXPIRES}.",
  closing: "If anything here looks wrong, reply in this thread.",
  signoff: "DataTalks.Club",
};

export function templateDigest() {
  return createHash("sha256").update(JSON.stringify([templateVersion, lines])).digest("hex");
}

const escapeHtml = (value) => String(value)
  .replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

/**
 * Render subject, plain text and HTML from fixed wording plus the receipt.
 * `deleted` and `kept` are lists of {label, note?}; only labels and notes the
 * flow itself wrote go in, never subject records.
 */
export function renderEmail({ originalSubject, deleted, kept, expires }) {
  if (!deleted.length) throw new Error("nothing_deleted_to_report");
  const subject = lines.subject.replace("{SUBJECT}", String(originalSubject).replace(/^\s*re:\s*/i, ""));
  const restore = lines.restore.replace("{EXPIRES}", expires);
  const item = (entry) => (entry.note ? `${entry.label}: ${entry.note}` : entry.label);
  const text = [
    lines.greeting, "", lines.done, "", lines.covered, ...deleted.map((entry) => `- ${item(entry)}`), "",
    ...(kept.length ? [lines.retained, ...kept.map((entry) => `- ${item(entry)}`), ""] : []),
    lines.attached, "", restore, "", lines.closing, "", lines.signoff, "",
  ].join("\n");
  const list = (entries) => `<ul>${entries.map((entry) => `<li>${escapeHtml(item(entry))}</li>`).join("")}</ul>`;
  const html = [
    "<!doctype html><html><body>",
    `<p>${escapeHtml(lines.greeting)}</p>`, `<p>${escapeHtml(lines.done)}</p>`,
    `<p>${escapeHtml(lines.covered)}</p>`, list(deleted),
    ...(kept.length ? [`<p>${escapeHtml(lines.retained)}</p>`, list(kept)] : []),
    `<p>${escapeHtml(lines.attached)}</p>`, `<p>${escapeHtml(restore)}</p>`,
    `<p>${escapeHtml(lines.closing)}</p>`, `<p>${escapeHtml(lines.signoff)}</p>`,
    "</body></html>",
  ].join("\n");
  return { subject, text, html };
}

/** The wording with placeholders, for the template review before any send. */
export function templatePreview() {
  return renderEmail({
    originalSubject: "{SUBJECT}",
    deleted: [{ label: "{SOURCE}", note: "{OUTCOME}" }],
    kept: [{ label: "{SOURCE}", note: "{REASON}" }],
    expires: "{EXPIRES}",
  });
}

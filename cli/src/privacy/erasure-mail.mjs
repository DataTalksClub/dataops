import { createHash } from "node:crypto";

/** The operator must record the owner's agreement to this wording before a live draft. */
export const templateVersion = 2;
export const agreedTemplateDigest = null;

const lines = {
  subject: "Re: {SUBJECT}",
  greeting: "Hi,",
  body: "We deleted the personal data listed in the attached file. The file contains a copy of the information we held about you before deletion.",
  signoff: "Best,",
  sender: "DataTalks.Club",
};

export function templateDigest() {
  return createHash("sha256").update(JSON.stringify([templateVersion, lines])).digest("hex");
}

export function renderEmail({ originalSubject }) {
  const subject = lines.subject.replace("{SUBJECT}", String(originalSubject).replace(/^\s*re:\s*/i, ""));
  const text = `${lines.greeting}\n\n${lines.body}\n\n${lines.signoff}\n${lines.sender}\n`;
  const html = `<p>${lines.greeting}</p><p>${lines.body}</p><p>${lines.signoff}<br>${lines.sender}</p>`;
  return { subject, text, html };
}

export function templatePreview() {
  return renderEmail({ originalSubject: "{SUBJECT}" });
}

import { createHash } from "node:crypto";

/** The operator must record the owner's agreement to this wording before a live draft. */
export const templateVersion = 3;
export const agreedTemplateDigest = null;

const lines = {
  subject: "Re: {SUBJECT}",
  greeting: "Hi,",
  body: "We have deleted all your data from our systems. The attached file lists the data we held about you before the deletion.",
  retention: "We keep a copy of this file for 7 days, in case you want your data restored. After those 7 days the copy is deleted too, and your data is completely gone from our systems.",
  signoff: "Best,",
  sender: "DataTalks.Club",
};

export function templateDigest() {
  return createHash("sha256").update(JSON.stringify([templateVersion, lines])).digest("hex");
}

export function renderEmail({ originalSubject }) {
  const subject = lines.subject.replace("{SUBJECT}", String(originalSubject).replace(/^\s*re:\s*/i, ""));
  const text = `${lines.greeting}\n\n${lines.body}\n\n${lines.retention}\n\n${lines.signoff}\n${lines.sender}`;
  const html = `<p>${lines.greeting}</p><p>${lines.body}</p><p>${lines.retention}</p><p>${lines.signoff}<br>${lines.sender}</p>`;
  return { subject, text, html };
}

export function templatePreview() {
  return renderEmail({ originalSubject: "{SUBJECT}" });
}

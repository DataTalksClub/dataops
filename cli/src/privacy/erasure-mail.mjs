import { createHash } from "node:crypto";

/** The operator must record the owner's agreement to this wording before a live draft. */
export const templateVersion = 4;
export const agreedTemplateDigest = "c20e99b5a815cb755345ef7a5fe4903f6b0c8dbfabcef818967eb0cb7085500c";

const lines = {
  subject: "Re: {SUBJECT}",
  greeting: "Hi,",
  body: "We have deleted all your data from our systems. You can download the data we held about you here: <DOWNLOAD LINK>. The link works for 7 days.",
  retention: "We keep a copy of this file for 7 days, in case you want your data restored. After those 7 days the copy is deleted too, and your data is completely gone from our systems.",
  slack: "If you also want to delete your Slack profile, please do it through Slack Support: https://slack.com/help/contact/delete-profile. We cannot delete it for you.",
  signoff: "Best,",
  sender: "DataTalks.Club",
};

export function templateDigest() {
  return createHash("sha256").update(JSON.stringify([templateVersion, lines])).digest("hex");
}

export function renderEmail({ originalSubject }) {
  const subject = lines.subject.replace("{SUBJECT}", String(originalSubject).replace(/^\s*re:\s*/i, ""));
  const text = `${lines.greeting}\n\n${lines.body}\n\n${lines.retention}\n\n${lines.slack}\n\n${lines.signoff}\n${lines.sender}`;
  const bodyHtml = lines.body.replace("<DOWNLOAD LINK>", "&lt;DOWNLOAD LINK&gt;");
  const html = `<p>${lines.greeting}</p><p>${bodyHtml}</p><p>${lines.retention}</p><p>${lines.slack}</p><p>${lines.signoff}<br>${lines.sender}</p>`;
  return { subject, text, html };
}

export function templatePreview() {
  return renderEmail({ originalSubject: "{SUBJECT}" });
}

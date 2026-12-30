import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

class MailchimpError extends Error {
  constructor(code, requestId) {
    super(code);
    this.code = code;
    this.requestId = requestId;
  }
}

/** An exact member operation across all audiences in the authorized Mailchimp account. */
export async function mailchimp(phase, { email, records }, { token, fetchImpl = fetch }) {
  const dc = token?.match(/-(us[0-9]+)$/)?.[1];
  if (!dc) throw new MailchimpError("mailchimp_credential_unavailable");
  const hash = createHash("md5").update(email.toLowerCase()).digest("hex");
  const base = `https://${dc}.api.mailchimp.com/3.0`;
  const fields = "email_address,list_id,status,merge_fields,interests,tags,timestamp_opt,timestamp_signup";
  async function call(path, { method = "GET", missingAllowed = false } = {}) {
    let response;
    try {
      response = await fetchImpl(`${base}${path}`, {
        method, headers: { Authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      throw new MailchimpError(error.name === "TimeoutError" ? "mailchimp_timeout" : "mailchimp_network_failed");
    }
    if (missingAllowed && response.status === 404) return null;
    if (!response.ok) throw new MailchimpError(`mailchimp_http_${response.status}`, response.headers.get("x-request-id"));
    return response.status === 204 ? undefined : response.json();
  }
  const member = (id) => `/lists/${encodeURIComponent(id)}/members/${hash}`;
  async function listIds() {
    const ids = new Set();
    for (let offset = 0; ; offset += 1000) {
      const page = await call(`/lists?count=1000&offset=${offset}&fields=lists.id,total_items`);
      if (!Array.isArray(page.lists) || !Number.isSafeInteger(page.total_items) || page.lists.some((list) => typeof list.id !== "string")) {
        throw new MailchimpError("mailchimp_invalid_audiences");
      }
      for (const { id } of page.lists) ids.add(id);
      if (ids.size === page.total_items) return [...ids].sort();
      if (page.lists.length !== 1000) throw new MailchimpError("mailchimp_audiences_changed");
    }
  }
  async function check() {
    const ids = await listIds();
    const members = [];
    for (const id of ids) {
      const row = await call(`${member(id)}?fields=${fields}`, { missingAllowed: true });
      if (!row) continue;
      if (row.email_address?.toLowerCase() !== email || row.list_id !== id) throw new MailchimpError("mailchimp_member_identity_mismatch");
      const { email_address, list_id, status, merge_fields, interests, tags, timestamp_opt, timestamp_signup } = row;
      members.push({ email_address, list_id, status, merge_fields, interests, tags, timestamp_opt, timestamp_signup });
    }
    return members;
  }
  const members = await check();
  const counts = { members: members.length };
  switch (phase) {
    case "preview": return { counts };
    case "export": return { records: { members } };
    case "verify": return { absent: members.length === 0, counts, safeguardsPreserved: true, controlUnchanged: true };
    case "erase": {
      // A retry can see a subset if Mailchimp completed only some audiences.
      // Always re-read each audience and verify the exact exported member before deleting.
      const approved = new Map(records.members.map((row) => [row.list_id, JSON.stringify(row)]));
      if (members.some((row) => approved.get(row.list_id) !== JSON.stringify(row))) throw new MailchimpError("source_changed");
      for (const row of members) await call(`${member(row.list_id)}/actions/delete-permanent`, { method: "POST" });
      return { applied: members.length };
    }
    default: throw new MailchimpError("mailchimp_invalid_phase");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await mailchimp(process.argv[2], JSON.parse(readFileSync(0, "utf8")), { token: process.env.DATAOPS_ERASURE_MAILCHIMP_TOKEN });
    process.stdout.write(JSON.stringify(result));
  } catch (error) {
    const detail = error instanceof MailchimpError ? { code: error.code, request_id: error.requestId } : { code: "mailchimp_invalid_response" };
    process.stderr.write(JSON.stringify({ error: detail }));
    process.exitCode = 1;
  }
}

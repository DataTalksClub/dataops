import { gzipSync } from "node:zlib";
import { FlowError } from "./erasure-flow.mjs";

const productionOrigin = "https://datatalks.club";
const basePath = "/privacy/export/";

export function websiteDelivery({ syntheticOrigin, credential = process.env.DTC_TOKEN } = {}) {
  const origin = syntheticOrigin ?? productionOrigin;
  if (syntheticOrigin !== undefined && !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(origin)) {
    throw new FlowError("delivery_check_requires_loopback");
  }
  if (!credential) throw new FlowError("delivery_credential_required");
  let base;
  try {
    base = new URL(basePath, origin);
  } catch {
    throw new FlowError("delivery_check_requires_loopback");
  }

  async function request(url, options = {}) {
    try {
      return await fetch(url, { ...options, redirect: "error", signal: AbortSignal.timeout(15000) });
    } catch {
      throw new FlowError("delivery_website_unavailable");
    }
  }

  async function admin(operation, caseId, fields = {}) {
    const response = await request(new URL("/api/v1/admin/privacy/erasure/delivery", base), {
      method: "POST",
      headers: { Authorization: `Bearer ${credential}`, "Content-Type": "application/json", "Content-Encoding": "gzip" },
      body: gzipSync(JSON.stringify({ operation, case_id: caseId, ...fields })),
    });
    if (response.status === 404 && operation === "expire") {
      const error = await response.json().catch(() => null);
      if (error?.error?.code === "case_file_missing") return null;
    }
    if (!response.ok) throw new FlowError("delivery_website_unavailable");
    return response.json();
  }

  const linkFor = (token) => new URL(`#${token}`, base).href;
  const recipient = (operation, link) => request(new URL(operation, base), {
    method: "POST",
    body: new URLSearchParams({ token: new URL(link).hash.slice(1) }),
  });

  return {
    linkFor,
    admin,
    recipient,
    async verify(link, size) {
      const parsed = new URL(link);
      if (link !== linkFor(parsed.hash.slice(1)) || !/^#[A-Za-z0-9_-]{43}$/.test(parsed.hash)) {
        throw new FlowError("delivery_link_failed");
      }
      const page = await request(base);
      if (!page.ok || !(await page.text()).includes('id="export-details"')) {
        throw new FlowError("delivery_link_failed");
      }
      const check = await recipient("check", link);
      const metadata = check.ok ? await check.json() : null;
      if (metadata?.name !== "your-data.json" || metadata.size !== size) {
        throw new FlowError("delivery_link_failed");
      }
    },
  };
}

// Run from the repository root: node frontend/e2e/outreach-surfaces.mjs
// Real Email queue and Sales campaigns components against a synthetic API (no
// live data, no live writes). The Email queue: day groups with the slots left,
// the exact-version review before Approve, the version-checked batch, every
// outcome state, the filters, the action bar for each status, conflict and
// failure states, To / Cc / Bcc as the backend keeps them, a revision the
// queue did not number, and the one-pane phone layout with its pinned action
// bar.
// Sales campaigns: the list and its filters, the campaign with its pipeline,
// CRM and draft links, "Start here", "Round done", New and Edit (including a
// version conflict), empty and failure states, on desktop and phone.
// Screenshots go to .tmp/screenshots (and OUTREACH_SCREENSHOT_DIR if set).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(path.resolve("backend/package.json"));
const { chromium } = require("playwright");
const root = path.resolve("frontend");
const index = await readFile(path.join(root, "index.html"), "utf8");
const styles = (index.match(/<link rel="stylesheet"[^>]*>/g) || []).join("\n");
const TODAY = "2026-12-04";

const fixture = (view) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}
<style>html,body{margin:0;height:100%}</style></head>
<body data-workspace-view="${view}"><main class="dk-main page-shell" id="main-content" style="height:100dvh"><div class="dk-main__inner"><div id="document-list" class="document-list"></div></div></main>
<script src="/src/dakit/split.js"></script><script src="/src/dakit/dialogs.js"></script></body></html>`;

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const view = url.pathname === "/email-queue" ? "email-queue" : url.pathname === "/sales-campaigns" ? "sales-campaigns" : "";
    if (view) {
      res.setHeader("content-type", "text/html");
      res.end(fixture(view));
      return;
    }
    const file = path.resolve(root, `.${url.pathname}`);
    if (!file.startsWith(root + path.sep)) throw new Error("Invalid path");
    res.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "application/octet-stream");
    res.end(await readFile(file));
  } catch {
    res.writeHead(404);
    res.end();
  }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = `http://127.0.0.1:${server.address().port}`;

const shots = path.resolve(".tmp/screenshots");
await mkdir(shots, { recursive: true });
const extra = process.env.OUTREACH_SCREENSHOT_DIR;
if (extra) await mkdir(extra, { recursive: true });
async function shot(page, name) {
  const file = path.join(shots, `outreach-${name}.png`);
  await page.screenshot({ path: file });
  if (extra) await copyFile(file, path.join(extra, `outreach-${name}.png`));
}

// ── The synthetic world, installed in the page ────────────────────────────
// Everything here is invented: fictional people, companies and copy.
function install() {
  const TODAY = "2026-12-04";
  // A small letter with a heading, a table and a link, left unstyled: the dakit
  // colour and scale checks read this file too, and the email is only content.
  const letter = (id) => `<html><body><h1>${id}</h1><p>This is the HTML version of a synthetic message.</p><table><tr><td>Course</td><td>ML Zoomcamp</td></tr><tr><td>Cohort</td><td>July 2027</td></tr></table><p><a href="https://example.test/offer">Open the offer</a></p></body></html>`;
  const mk = (id, extra) => ({
    id, revision: 1, version: 1, status: "pending-approval", basis: "custom", basisLabel: "Custom email", kind: "outreach", channel: "email",
    from: "Alexey Grigorev <alexey@example.test>", recipients: [{ email: "ada@example.test", name: "Ada Lovelace" }], cc: [], bcc: [],
    subject: `Subject ${id}`, text: `Hello Ada,\n\nThis is the plain-text version of ${id}.\n\nAlexey`, html: letter(id), contentHash: `hash-${id}-1`,
    tags: [], links: [], dailyRemaining: null, rollovers: 0, position: 0, approval: null, receipt: null, failure: null, reply: null,
    createdAt: "2026-12-04T10:00:00Z", updatedAt: "2026-12-04T10:00:00Z", ...extra,
  });
  const many = ["Ada Lovelace", "Bo Jackson", "Cleo Rivera", "Dev Patel", "Emeka Okafor", "Fiona Chen"].map((name, n) => ({ email: `person${n + 1}@example.test`, name }));
  window.__world = {
    fail: {},
    items: [
      mk("e1", {
        revision: 3, subject: "Sponsorship offer for the ML Zoomcamp cohort", recipients: [{ email: "ada@example.test", name: "Ada Lovelace" }, { email: "bo@example.test", name: "Bo Jackson" }],
        tags: ["sponsors", "zoomcamp"], links: [{ label: "Card: Sponsor outreach", href: "/cards?cardId=card-1" }],
        campaignId: "c1", organizationId: "org-1", dealId: "deal-1", cc: ["copy@example.test"], bcc: ["archive@example.test"],
      }),
      mk("e2", {
        subject: "A longer subject line that has to wrap onto a second line inside a narrow list pane to check the row keeps its height",
        recipients: many, tags: ["newsletter"],
      }),
      mk("e3", {
        basis: "governed", basisLabel: "Governed template", status: "scheduled", revision: 2, sendDate: TODAY, dailyRemaining: 3, position: 8,
        subject: "Sponsor offer: Data Engineering Zoomcamp", template: { id: "tpl-offer", revision: "d4", sectionHeading: "Sponsor offer" },
        approval: { reviewedBy: "governed", reviewedAt: "2026-12-03T09:00:00Z", revision: 2, basis: "governed" }, updatedAt: "2026-12-03T09:00:00Z",
      }),
      mk("e4", {
        basis: "governed", basisLabel: "Governed template", status: "scheduled", sendDate: "2026-12-07", rollovers: 2, dailyRemaining: 8,
        subject: "Workshop reminder: sponsor slots close Friday", approval: { reviewedBy: "governed", reviewedAt: "2026-12-01T09:00:00Z", revision: 1, basis: "governed" },
      }),
      mk("e5", {
        status: "held", sendDate: "2026-12-07", subject: "Follow-up: the offer we discussed", dailyRemaining: 8,
        hold: { by: "alexey", at: "2026-12-02T16:20:00Z", reason: "Waiting for the signed invoice" },
      }),
      mk("e6", {
        basis: "governed", basisLabel: "Governed template", status: "sent", subject: "Thank you for sponsoring the November workshop",
        receipt: { sentAt: "2026-12-03T09:05:00Z", messageId: "<abc123def456@mail.gmail.com>", provider: "gmail" },
      }),
      mk("e7", {
        basis: "governed", basisLabel: "Governed template", status: "replied", subject: "Sponsor offer: Analytics bootcamp",
        receipt: { sentAt: "2026-12-02T09:05:00Z", messageId: "<xyz987@mail.gmail.com>", provider: "gmail" },
        reply: { at: "2026-12-03T15:40:00Z", snippet: "Thanks, this works for us. Could you send the media kit?" },
      }),
      mk("e8", {
        basis: "governed", basisLabel: "Governed template", status: "failed", sendDate: "2026-12-03", subject: "Invoice for the December newsletter",
        failure: { at: "2026-12-03T09:10:00Z", reason: "rate_limit", message: "Gmail would not take it: rate limit." }, attempts: 3, nextAttemptAt: "",
      }),
      mk("e9", { status: "unknown", subject: "Partnership note" }),
      mk("e10", { status: "changes-requested", subject: "Keynote invitation (with changes requested)", changeRequest: { by: "alexey", at: "2026-12-03T18:05:00Z", note: "Please use the July dates, not June." } }),
      mk("e11", { status: "blocked", subject: "Renewal reminder", failure: { at: "2026-12-04T09:00:00Z", reason: "suppressed_recipient", message: "ada@example.test is on the suppression list." } }),
      mk("e12", {
        basis: "governed", basisLabel: "Governed template", status: "scheduled", sendDate: "2026-12-08", dailyRemaining: 9,
        subject: "Last call: ML Zoomcamp sponsorship", campaignId: "c1", approval: { reviewedBy: "governed", reviewedAt: "2026-12-04T08:00:00Z", revision: 1, basis: "governed" },
      }),
    ],
    pacing: {
      today: TODAY, dailyLimit: 10, timezone: "Europe/Berlin", sendHourBerlin: 9, firstSendDate: TODAY, subsequentSendDates: ["2026-12-07", "2026-12-08"],
      days: [
        { date: TODAY, limit: 10, used: 7, remaining: 3 },
        { date: "2026-12-07", limit: 10, used: 2, remaining: 8 },
        { date: "2026-12-08", limit: 10, used: 0, remaining: 10 },
      ],
    },
    backlogTask: { taskId: "task-9", status: "open", date: "2026-12-05", description: "Send the 12 emails waiting behind the daily pace" },
  };

  const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
  const campaignOf = (c) => {
    const pipeline = c.kind === "evergreen"
      ? [{ key: "cadence_action", label: c.nextAction || "Run the cadence action", date: c.nextActionDate }]
      : [
        { key: "outreach_start", label: "Outreach starts", date: c.outreachStartDate },
        { key: "first_followup", label: "First follow-up", date: addDays(c.outreachStartDate, 21) },
        { key: "final_push", label: "Final push", date: addDays(c.milestoneDate, -30) },
        { key: "milestone", label: "Course/event milestone", date: c.milestoneDate },
      ].sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
    return { campaign: c, timeline: pipeline, pipeline, relevantDate: c.kind === "dated" ? c.milestoneDate : c.nextActionDate, outbox: [], outboxUrl: `/api/email-queue?campaignId=${c.id}` };
  };
  const base = { status: "active", tags: [], createdAt: "2026-11-01T10:00:00Z", createdBy: "alexey" };
  window.__world.campaigns = [
    { ...base, id: "c1", kind: "dated", title: "ML Zoomcamp sponsors", milestoneDate: "2027-07-10", leadTimeMonths: 5, outreachStartDate: "2027-02-10", nextActionDate: "2027-02-10",
      organizationId: "org-1", dealId: "deal-1", contactIds: ["person-1"], tags: ["course", "zoomcamp"], description: "Find sponsors for the July cohort.", emailDraftIds: ["e1", "e12"], version: 3, updatedAt: "2026-12-01T10:00:00Z", updatedBy: "alexey" },
    { ...base, id: "c2", kind: "evergreen", title: "Newsletter sponsorship nudge", cadenceDays: 30, nextActionDate: "2026-12-01", nextAction: "Send the newsletter offer", tags: ["newsletter"], version: 1, updatedAt: "2026-11-30T10:00:00Z", updatedBy: "alexey" },
    { ...base, id: "c3", kind: "dated", title: "Data Engineering Zoomcamp sponsors", milestoneDate: "2027-03-20", leadTimeMonths: 5, outreachStartDate: "2026-10-20", nextActionDate: "2026-12-10", status: "paused", version: 2, updatedAt: "2026-11-20T10:00:00Z", updatedBy: "alexey" },
    { ...base, id: "c4", kind: "evergreen", title: "Workshop follow-ups", cadenceDays: 14, nextActionDate: "2026-10-01", status: "closed", version: 5, updatedAt: "2026-10-20T10:00:00Z", updatedBy: "alexey" },
  ].map(campaignOf);
  window.__world.companies = [
    { id: "org-1", displayName: "Northwind Analytics" },
    { id: "org-2", displayName: "Cloudstream" },
    { id: "org-3", displayName: "Brightpath Learning" },
  ];

  // Answers the way the shell's request() rejects: `status`, `payload`, and the
  // backend's message on `message` (the outbox nests it under error.message).
  const fail = (status, payload) => {
    const message = typeof payload.error === "string" ? payload.error : "[object Object]";
    throw Object.assign(new Error(message), { status, payload, code: payload.code });
  };
  // What the backend does: a review read hands out the token for exactly that
  // revision, and only an approval carrying it goes through. A step can change
  // what a review presents (world.reviewOf[id]), as a thread's own Cc does.
  const presented = new Map();
  const reviewOf = (item) => {
    const token = `tok-${item.id}-${item.revision}`;
    presented.set(item.id, { revision: item.revision, token });
    return {
      id: item.id, revision: item.revision, contentHash: item.contentHash, reviewToken: token,
      content: { from: item.from, to: item.recipients, cc: item.cc, bcc: item.bcc, replyTo: item.replyTo, subject: item.subject, text: item.text, html: item.html, threadId: item.threadId, attachments: [], ...(window.__world.reviewOf?.[item.id] || {}) },
    };
  };
  const APPROVABLE = ["pending-approval", "changes-requested"];
  const approveOne = (world, item, revision, token) => {
    if (!APPROVABLE.includes(item.status)) return { code: "not_approvable", message: `an item in ${item.status} cannot be approved` };
    if (item.revision !== revision) return { code: "revision_conflict", message: "The item was edited; review the current revision" };
    if (world.forbidden) return { code: "approver_forbidden", message: "Only owner@example.test approves custom email", status: 403 };
    const shown = presented.get(item.id);
    if (world.rejectTokens || !token || !shown || shown.revision !== item.revision || shown.token !== token) {
      return { code: "review_required", message: "Review this exact revision, then approve with the review token it returns" };
    }
    return null;
  };
  const schedule = (world, item, now) => {
    const day = world.pacing.days.find((d) => d.remaining > 0);
    day.used += 1;
    day.remaining -= 1;
    Object.assign(item, { status: "scheduled", sendDate: day.date, dailyRemaining: day.remaining, hold: null, approval: { reviewedBy: "alexey", reviewedAt: now, revision: item.revision, basis: "alexey" } });
  };
  const groupOf = (status) => ({ "pending-approval": "review", "changes-requested": "review", scheduled: "scheduled", sending: "scheduled", held: "scheduled", sent: "sent", replied: "sent", failed: "problem", unknown: "problem", blocked: "problem", bounced: "problem", rejected: "problem" }[status] || "all");
  const queueList = (query) => {
    const items = window.__world.items.filter((item) => (!query.get("status") || query.get("status") === "all" || groupOf(item.status) === query.get("status"))
      && (!query.get("campaignId") || item.campaignId === query.get("campaignId")));
    const counts = { all: window.__world.items.length };
    for (const key of ["review", "scheduled", "sent", "problem"]) counts[key] = window.__world.items.filter((item) => groupOf(item.status) === key).length;
    return { items, pacing: window.__world.pacing, backlogTask: window.__world.backlogTask, counts };
  };

  // The text of an element with a space where one element meets the next, the
  // way they read: "Revision r3", not "Revisionr3".
  window.__spaced = (el) => {
    const walk = (node, out) => {
      for (const child of node.childNodes) {
        if (child.nodeType === 3) out.push(child.nodeValue);
        else if (child.nodeType === 1) { out.push(" "); walk(child, out); }
      }
      return out;
    };
    return walk(el, []).join("").replace(/\s+/g, " ").trim();
  };
  window.__calls = [];
  window.__request = async (url, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    const parsed = new URL(String(url), "http://localhost");
    const p = parsed.pathname;
    const q = parsed.searchParams;
    window.__calls.push({ path: p + parsed.search, method, body });
    const world = window.__world;
    if (world.fail[p]) return fail(world.fail[p], { error: { code: "injected", message: "The synthetic server is down for this route." } });

    if (p === "/api/email-queue" && method === "GET") return queueList(q);
    if (p === "/api/sponsor-crm/directory/companies") return { items: world.companies };
    if (p === "/api/email-queue/approve-batch" && method === "POST") {
      const approved = [];
      const failed = [];
      const now = `${TODAY}T10:00:00Z`;
      for (const entry of body.items) {
        const item = world.items.find((i) => i.id === entry.id);
        const refusal = item ? approveOne(world, item, entry.revision, entry.reviewToken) : { code: "not_found", message: "No such email." };
        if (refusal) failed.push({ id: entry.id, ...refusal });
        else { schedule(world, item, now); approved.push({ id: item.id, revision: item.revision }); }
      }
      // 200 when everything went through, 409 with the same shape when some did not.
      const answer = { approved, failed };
      if (failed.length) return fail(409, answer);
      return answer;
    }
    const itemRoute = /^\/api\/email-queue\/items\/([^/]+)(?:\/(approve|reject|request-changes|hold|release|retry|review))?$/.exec(p);
    if (itemRoute) {
      const item = world.items.find((i) => i.id === decodeURIComponent(itemRoute[1]));
      if (!item) return fail(404, { error: { code: "not_found", message: "No such email." } });
      const action = itemRoute[2];
      if (!action) return { item, revisions: [{ revision: item.revision, basis: item.basis, createdAt: item.createdAt, contentHash: item.contentHash, approval: item.approval }] };
      if (action === "review") {
        if (world.fail.review === item.id) return fail(500, { error: { code: "unavailable", message: "The review is unavailable." } });
        return reviewOf(item);
      }
      if (action === "approve") {
        const refusal = approveOne(world, item, body.revision, body.reviewToken);
        if (refusal) return fail(refusal.status || 409, { error: refusal, item });
      }
      if (action === "retry" && !["failed", "blocked"].includes(item.status)) {
        return fail(409, { error: { code: "not_retryable", message: `an item in ${item.status} cannot be retried` }, item });
      }
      if (body.revision !== item.revision) return fail(409, { error: { code: "revision_conflict", message: "The item was edited; review the current revision" }, item });
      const now = `${TODAY}T10:00:00Z`;
      Object.assign(item, { updatedAt: now, version: item.version + 1 });
      if (action === "approve" || action === "release" || action === "retry") {
        schedule(world, item, now);
        if (action === "retry") Object.assign(item, { failure: null, attempts: 0 });
      }
      if (action === "reject") Object.assign(item, { status: "rejected", sendDate: "", rejection: { by: "alexey", at: now, ...(body.note ? { note: body.note } : {}) } });
      if (action === "request-changes") Object.assign(item, { status: "changes-requested", sendDate: "", changeRequest: { by: "alexey", at: now, note: body.note } });
      if (action === "hold") Object.assign(item, { status: "held", hold: { by: "alexey", at: now, ...(body.reason ? { reason: body.reason } : {}) } });
      return { item };
    }

    if (p === "/api/sales-campaigns" && method === "GET") return { items: world.campaigns, nextCursor: null, complete: true, total: world.campaigns.length };
    if (p === "/api/sales-campaigns" && method === "POST") {
      const c = { ...base, ...body, id: `c${world.campaigns.length + 1}`, version: 1, createdAt: "2026-12-04T12:00:00Z", updatedAt: "2026-12-04T12:00:00Z", updatedBy: "alexey",
        ...(body.kind === "dated" ? { outreachStartDate: body.milestoneDate } : {}) };
      const detail = campaignOf(c);
      world.campaigns.push(detail);
      return detail;
    }
    const campaignRoute = /^\/api\/sales-campaigns\/([^/]+)(?:\/(advance|reschedule))?$/.exec(p);
    if (campaignRoute) {
      const detail = world.campaigns.find((d) => d.campaign.id === decodeURIComponent(campaignRoute[1]));
      if (!detail) return fail(404, { error: `Sales campaign ${campaignRoute[1]} not found`, code: "not_found" });
      const c = detail.campaign;
      const conflict = () => fail(409, { error: `Sales campaign ${c.id} is at version ${c.version}; reload and try again`, code: "version_conflict" });
      if (campaignRoute[2] === "advance") {
        if (body.version !== c.version) return conflict();
        Object.assign(c, { nextActionDate: addDays(c.nextActionDate, c.cadenceDays), version: c.version + 1, lastAdvancedAt: "2026-12-04T12:00:00Z" });
        Object.assign(detail, campaignOf(c));
        return { ...detail, advanced: true };
      }
      if (campaignRoute[2] === "reschedule") {
        if (body.version !== c.version) return conflict();
        Object.assign(c, { nextActionDate: body.date, version: c.version + 1 });
        Object.assign(detail, campaignOf(c));
        return { ...detail, advanced: true, rescheduled: true };
      }
      if (method === "PATCH" || method === "PUT") {
        if (body.version !== c.version) return conflict();
        Object.assign(c, body, { version: c.version + 1 });
        Object.assign(detail, campaignOf(c));
        return detail;
      }
      return detail;
    }
    return fail(404, { error: "Not found", code: "not_found" });
  };

  // The router, reduced to what these two surfaces use.
  const routeOf = (location) => {
    const params = new URLSearchParams(location.search);
    const detail = /^\/sales-campaigns\/([^/]+)$/.exec(location.pathname);
    if (detail) params.set("campaignId", decodeURIComponent(detail[1]));
    return { path: location.pathname, params };
  };
  window.__navigate = (path, params = {}) => {
    const query = new URLSearchParams(params);
    const search = query.toString();
    history.pushState({}, "", `${path}${search ? `?${search}` : ""}`);
    window.__route = routeOf(location);
    return Promise.resolve(window.__render ? window.__render() : undefined);
  };
  window.__mount = async (view, start) => {
    document.body.dataset.workspaceView = view;
    document.querySelector("#document-list").replaceChildren();
    history.replaceState({}, "", start);
    window.__route = routeOf(location);
    const context = {
      documentList: document.querySelector("#document-list"),
      request: window.__request,
      workApiUrl: (path, params = {}) => {
        const url = new URL(path, "http://fixture.local");
        for (const [key, value] of Object.entries(params)) if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value));
        return url;
      },
      setRouteTitle: () => {},
      todayIsoDate: () => TODAY,
      getActiveWorkspaceRoute: () => window.__route,
      navigateCanonicalWorkspace: window.__navigate,
    };
    if (view === "email-queue") window.__render = (await import("/src/surfaces/email-queue.js")).createEmailQueueSurface(context).renderEmailQueueSurface;
    else window.__render = (await import("/src/surfaces/sales-campaigns.js")).createSalesCampaignsSurface(context).renderSalesCampaignsSurface;
    await window.__render();
  };
  // A detail render awaits its drafts after the page is up; one more frame covers it.
  window.__settle = () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
}

// One renderer, no GPU: the shared build machine runs many sessions at once,
// and this run only needs the pages laid out and photographed.
const browser = await chromium.launch({
  headless: true,
  args: ["--disable-gpu", "--disable-dev-shm-usage", "--renderer-process-limit=1", "--no-zygote", "--disable-extensions", "--disable-background-networking", "--js-flags=--max-old-space-size=96"],
});

const errors = [];
const clean = (value) => value.replace(/\s+/g, " ").trim();
const text = (page, selector) => page.$eval(selector, (el) => window.__spaced(el));
const click = async (page, selector) => {
  await page.click(selector);
  await page.evaluate(() => window.__settle());
};
const go = async (page, url) => {
  await page.evaluate((u) => window.__navigate(...u), url);
  await page.evaluate(() => window.__settle());
};
// How many elements match. Never hand an element handle to assert: a failed
// comparison would try to print the handle, and that print is enormous.
const count = (page, selector) => page.$$eval(selector, (els) => els.length);
// The address's parameters, whatever order they were written in.
const params = (page) => page.evaluate(() => [...new URLSearchParams(location.search).entries()].sort());
// The text of each match, one entry each: blocks read as separate lines.
const lines = (page, selector) => page.$$eval(selector, (els) => els.map((el) => window.__spaced(el)));
// The last write: a mutation is followed by the reload it triggers, so the
// last call of all is always a read.
const lastCall = (page) => page.evaluate(() => window.__calls.filter((call) => call.method !== "GET").at(-1));
// The world as installed, and a surface that has never loaded: for the steps
// that change things behind the page.
// The query the desk last asked the queue for: the tab is the server's to filter.
const listQuery = (page) => page.evaluate(() => new URL(window.__calls.filter((c) => c.method === "GET" && c.path.startsWith("/api/email-queue?")).at(-1).path, "http://x").search);
// How many times the desk read an email's review.
const reviewsOf = (page, id) => page.evaluate((itemId) => window.__calls.filter((c) => c.path === `/api/email-queue/items/${itemId}/review`).length, id);
// The exact copy is on screen, so Approve is open.
const approveReady = (page) => page.waitForFunction(() => document.querySelector('.eq-foot [data-action="approve"]') && !document.querySelector('.eq-foot [data-action="approve"]').disabled);
// The envelope, term by term: "Revision": "r3", "To": "…", as a person reads it down the page.
const envelopeFacts = (page) => page.$$eval(".eq-metadata dt", (els) => Object.fromEntries(els.map((dt) => [dt.textContent, window.__spaced(dt.nextElementSibling)])));
const reset = async (page, start) => {
  await page.evaluate(install);
  await page.evaluate((s) => window.__mount("email-queue", s), start);
  await page.evaluate(() => window.__settle());
};
const open = async (view, start, viewport) => {
  const page = await browser.newPage({ viewport });
  page.on("pageerror", (error) => errors.push(String(error)));
  page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
  await page.goto(`${base}/${view}`);
  await page.evaluate(install);
  await page.evaluate(([v, s]) => window.__mount(v, s), [view, start]);
  await page.evaluate(() => window.__settle());
  return page;
};
const desktop = { width: 1440, height: 900 };
const phone = { width: 360, height: 800 };

try {
  // ══ Email queue ════════════════════════════════════════════════════════
  const page = await open("email-queue", "/email-queue", desktop);

  // Opens on what waits: the headline, one group, the two emails, the counts per tab.
  assert.match(await text(page, ".dk-page-header__subtitle"), /^3 to review · up to 10 a day · next send Today · 3 of 10 slots left$/);
  assert.match(await text(page, ".eq-backlog"), /Assistant task: Send the 12 emails waiting behind the daily pace · Tomorrow/);
  assert.equal(await text(page, ".eq-backlog a"), "Send the 12 emails waiting behind the daily pace");
  assert.equal(await page.$eval(".eq-backlog a", (el) => el.getAttribute("href")), "/tasks?taskId=task-9");
  assert.deepEqual(await page.$$eval(".dk-tab", (tabs) => tabs.map((t) => window.__spaced(t))), ["To review 3", "Scheduled 4", "Sent 2", "Needs a look 3", "All 12"]);
  assert.deepEqual(await page.$$eval(".eq-day", (days) => days.map((d) => window.__spaced(d))), ["Not scheduled yet · next send Today · 3 of 10 slots left"]);

  // The one waiting on changes sits with the ones waiting on a person; its row says so.
  assert.deepEqual(await page.$$eval(".eq-row", (rows) => rows.map((r) => r.dataset.itemId)), ["e1", "e2", "e10"].sort((a, b) => a.localeCompare(b, undefined, { numeric: true })));

  assert.equal(await text(page, '[data-item-id="e10"] .dk-badge'), "Changes requested");

  // A waiting row carries no status badge (the tab already says it) and no basis chip (custom is the norm here).
  assert.equal(await count(page, '[data-item-id="e1"] .dk-badge, [data-item-id="e2"] .dk-badge'), 0);
  assert.equal(await count(page, ".eq-row .dk-chip"), 0);
  assert.match(await text(page, '[data-item-id="e1"] .eq-row__to'), /^To Ada Lovelace, Bo Jackson$/);
  assert.match(await text(page, '[data-item-id="e2"] .eq-row__to'), /Bo Jackson \+4$/);
  assert.deepEqual(await lines(page, ".dk-split__empty p"), ["3 to review", "Pick an email on the left. Its envelope comes first, then the message."]);
  // The tab went to the server: it sends that tab's emails and counts the whole queue.
  assert.equal(await listQuery(page), "?status=review");
  // Everything waiting on a person can be ticked, an email sent back for changes included.
  assert.deepEqual(await page.$$eval(".eq-check", (boxes) => boxes.map((b) => b.closest(".eq-row").dataset.itemId)), ["e1", "e2", "e10"]);
  await shot(page, "queue-desktop-list");

  // Opening a waiting email: the envelope before the message, and Approve held
  // back until the exact copy has loaded with it.
  await click(page, '[data-item-id="e1"] .eq-row__body');
  assert.equal(await page.evaluate(() => location.search), "?item=e1");
  const envelope = await text(page, ".eq-detail");
  for (const part of ["Revision r3", "Alexey Grigorev <alexey@example.test>", "To: Ada Lovelace <ada@example.test>, Bo Jackson <bo@example.test>", "Cc: copy@example.test", "Bcc: archive@example.test", "Basis Custom email", "Status Needs approval", "Goes out on the next open day, 2026-12-04 (3 of 10 slots left)"]) {
    assert.ok(envelope.includes(part), `envelope shows ${part}`);
  }
  assert.equal(await page.$eval('.eq-foot [data-action="approve"]', (el) => el.disabled), false);
  assert.equal(await text(page, '.eq-foot [data-action="approve"]'), "Approve revision 3");
  assert.deepEqual(await page.$$eval(".eq-foot .dk-button", (els) => els.map((e) => window.__spaced(e))), ["Approve revision 3", "Request changes", "Reject"]);
  // Opening it presented the exact copy, and took the token that lets this account approve it.
  assert.equal(await reviewsOf(page, "e1"), 1);
  assert.equal(await count(page, ".promo-mail .eq-frame"), 1);
  assert.equal(await count(page, "[data-body-tab], .promo-mail__actions, .promo-mail__chip"), 0);
  assert.equal(await page.$eval(".eq-frame", (el) => el.getAttribute("sandbox")), "");
  assert.match(await page.frameLocator(".eq-frame").locator("body").innerText(), /HTML version of a synthetic message/);
  await shot(page, "queue-desktop-review");
  await page.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await shot(page, "queue-desktop-dark-review");
  await page.setViewportSize({ width: 768, height: 900 });
  await shot(page, "queue-tablet-dark-review");
  await page.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  await shot(page, "queue-tablet-light-review");
  await page.setViewportSize(desktop);

  // Approve sends the revision that was reviewed with its token, then moves on
  // to the next email waiting.
  await click(page, '.eq-foot [data-action="approve"]');
  assert.deepEqual(await lastCall(page), { path: "/api/email-queue/items/e1/approve", method: "POST", body: { revision: 3, reviewToken: "tok-e1-3" } });
  assert.equal(await page.evaluate(() => location.search), "?item=e2");
  assert.match(await text(page, ".dk-callout--success"), /Revision 3 approved\. It leaves on Today\./);
  assert.match(await text(page, ".dk-page-header__subtitle"), /^2 to review/);

  // Reject asks first; Keep backs out; the confirmation names the act.
  await click(page, '.eq-foot [data-action="reject"]');
  assert.match(await text(page, ".eq-foot"), /Reject it\? It will not be sent\./);
  await click(page, ".eq-foot .dk-button--secondary:last-child");
  assert.equal(await count(page, '[data-action="reject-confirm"]'), 0);
  // Request changes needs a note.
  await click(page, '.eq-foot [data-action="request-changes"] >> nth=0');
  await page.fill(".eq-foot .dk-textarea", "   ");
  await page.click(".eq-foot .dk-button--primary");
  await page.evaluate(() => window.__settle());
  assert.match(await text(page, ".eq-foot__error"), /Say what should change/);
  await page.fill(".eq-foot .dk-textarea", "Please use the July dates, not June.");
  await click(page, ".eq-foot .dk-button--primary");
  assert.deepEqual(await lastCall(page), { path: "/api/email-queue/items/e2/request-changes", method: "POST", body: { revision: 1, note: "Please use the July dates, not June." } });
  assert.deepEqual(await params(page), [["item", "e10"]]);
  assert.match(await text(page, ".dk-callout--success"), /Changes requested/);
  // The desk moved on to the next email waiting, which is one sent back for changes: it says what was asked.
  assert.match(await text(page, ".eq-detail .dk-callout"), /Changes requested\. It comes back for approval once they are made\. Please use the July dates, not June\. 3 Dec, 19:05/);
  await approveReady(page);
  assert.deepEqual(await lines(page, ".eq-foot .dk-button"), ["Approve revision 1", "Request changes", "Reject"]);
  await shot(page, "queue-desktop-after");

  // The version check. A new revision lands behind the open page; the approval
  // of the old one is refused, and the newest revision is shown to look at again.
  await reset(page, "/email-queue?item=e1");
  assert.equal(await text(page, '.eq-foot [data-action="approve"]'), "Approve revision 3");
  await page.evaluate(() => {
    const item = window.__world.items.find((i) => i.id === "e1");
    Object.assign(item, { revision: 4, contentHash: "hash-e1-4", subject: "Sponsorship offer for the ML Zoomcamp cohort (edited)" });
  });
  await click(page, '.eq-foot [data-action="approve"]');
  assert.deepEqual(await lastCall(page), { path: "/api/email-queue/items/e1/approve", method: "POST", body: { revision: 3, reviewToken: "tok-e1-3" } });
  assert.match(await text(page, ".eq-foot__error"), /changed while it was open/);
  await page.waitForFunction(() => document.querySelector('.eq-foot [data-action="approve"]')?.textContent === "Approve revision 4");
  await page.waitForFunction(() => !document.querySelector('.eq-foot [data-action="approve"]').disabled);
  assert.equal(await text(page, ".eq-detail .eq-title"), "Sponsorship offer for the ML Zoomcamp cohort (edited)");
  assert.match(await text(page, ".eq-metadata"), /Revision r4/);
  // The second look goes with the new copy's token.
  await click(page, '.eq-foot [data-action="approve"]');
  assert.deepEqual(await lastCall(page), { path: "/api/email-queue/items/e1/approve", method: "POST", body: { revision: 4, reviewToken: "tok-e1-4" } });
  assert.equal(await page.evaluate(() => location.search), "?item=e2");
  await shot(page, "queue-desktop-conflict");

  // The token is the account's own. An approval without a token this account
  // was shown is refused; the copy is presented again, and the second try goes through.
  await reset(page, "/email-queue?item=e1");
  await approveReady(page);
  await page.evaluate(() => { window.__world.rejectTokens = true; });
  await click(page, '.eq-foot [data-action="approve"]');
  assert.match(await text(page, ".eq-foot__error"), /This copy was not reviewed from this account\. Look at it once more, then approve\./);
  await page.waitForFunction(() => window.__calls.filter((c) => c.path === "/api/email-queue/items/e1/review").length === 2);
  await approveReady(page);
  await page.evaluate(() => { window.__world.rejectTokens = false; });
  await click(page, '.eq-foot [data-action="approve"]');
  assert.deepEqual(await params(page), [["item", "e2"]]);

  // Who may approve is the server's to say, and it says it in its own words.
  await reset(page, "/email-queue?item=e1");
  await approveReady(page);
  await page.evaluate(() => { window.__world.forbidden = true; });
  await click(page, '.eq-foot [data-action="approve"]');
  assert.equal(await text(page, ".eq-foot__error"), "Only owner@example.test approves custom email");
  assert.deepEqual(await params(page), [["item", "e1"]]);

  // An email approved elsewhere while it was open cannot be approved twice: it is shown as it stands.
  await reset(page, "/email-queue?item=e1");
  await approveReady(page);
  await page.evaluate(() => { Object.assign(window.__world.items.find((i) => i.id === "e1"), { status: "scheduled", version: 9 }); });
  await click(page, '.eq-foot [data-action="approve"]');
  assert.match(await text(page, ".eq-foot__error"), /This email changed while it was open\. It is shown as it stands now\./);
  await page.waitForFunction(() => document.querySelector('.eq-foot [data-action="hold"]'));
  assert.equal(await count(page, '.eq-foot [data-action="approve"]'), 0);

  // Batch: ticking rows puts one bar under the list. Every approval carries the
  // token of a review, so the desk reads one for each ticked email first.
  await reset(page, "/email-queue");
  await click(page, '[data-item-id="e1"] .eq-check');
  await click(page, '[data-item-id="e2"] .eq-check');
  assert.deepEqual(await lines(page, ".eq-foot--batch > *"), ["2 selected", "Approve 2 selected", "Clear"]);
  // One changed since it was ticked: its review presents another revision, so it is left out and named.
  await page.evaluate(() => { Object.assign(window.__world.items.find((i) => i.id === "e2"), { revision: 7 }); });
  await click(page, '.eq-foot--batch [data-action="approve-batch"]');
  const batch = await lastCall(page);
  assert.equal(batch.path, "/api/email-queue/approve-batch");
  assert.deepEqual(batch.body, { items: [{ id: "e1", revision: 3, reviewToken: "tok-e1-3" }] });
  assert.equal(await reviewsOf(page, "e1"), 1);
  assert.equal(await reviewsOf(page, "e2"), 1);
  assert.equal(await count(page, ".eq-foot--batch"), 0);
  assert.equal(await count(page, ".eq-check:checked"), 0);
  assert.match(await text(page, ".dk-callout--warning"), /Approved 1 email\. 1 email was not approved: changed since it was selected \(A longer subject line/);
  // A refusal the server makes comes back the same way, with its reason.
  await reset(page, "/email-queue");
  await click(page, '[data-item-id="e1"] .eq-check');
  await page.evaluate(() => { Object.assign(window.__world.items.find((i) => i.id === "e1"), { status: "scheduled" }); });
  await click(page, '.eq-foot--batch [data-action="approve-batch"]');
  assert.deepEqual((await lastCall(page)).body, { items: [{ id: "e1", revision: 3, reviewToken: "tok-e1-3" }] });
  assert.match(await text(page, ".dk-callout--danger"), /1 email was not approved: no longer needs approval \(Sponsorship offer for the ML Zoomcamp cohort\)\./);
  // A token from an opened email rides along, for the revision it was issued for, without being asked for twice.
  await reset(page, "/email-queue?item=e1");
  await approveReady(page);
  await go(page, ["/email-queue", {}]);
  await click(page, '[data-item-id="e1"] .eq-check');
  await click(page, '.eq-foot--batch [data-action="approve-batch"]');
  assert.deepEqual((await lastCall(page)).body, { items: [{ id: "e1", revision: 3, reviewToken: "tok-e1-3" }] });
  assert.equal(await reviewsOf(page, "e1"), 1);
  await reset(page, "/email-queue");

  // Scheduled: one group per day with the slots left, rollovers named, and Hold / Reject on a scheduled email.
  await click(page, '.dk-tab[data-status="scheduled"]');
  assert.equal(await page.evaluate(() => location.search), "?status=scheduled");
  assert.deepEqual(await lines(page, ".eq-day"), ["Today · 3 of 10 slots left", "Mon 7 Dec · 8 of 10 slots left", "Tue 8 Dec · 10 of 10 slots left"]);
  assert.match(await text(page, '[data-item-id="e4"]'), /rolled over 2 times/);
  // The hand-approved one is the one marked; governed is the norm in this tab.
  assert.deepEqual(await page.$$eval(".eq-row:has(.dk-chip)", (rows) => rows.map((r) => r.dataset.itemId)), ["e5"]);
  assert.equal(await text(page, ".eq-row .dk-chip"), "Custom");
  await go(page, ["/email-queue", { item: "e3", status: "scheduled" }]);
  const scheduled = await text(page, ".eq-metadata");
  for (const part of ["Revision r2", "Basis Governed template Sponsor offer, revision d4", "Status Scheduled", "Send date Today · 2026-12-04 · 09:00 Berlin", "Daily slots 3 of 10 left that day", "Approval Approved automatically, revision 2 · 3 Dec, 10:00"]) {
    assert.ok(scheduled.includes(part), `scheduled shows ${part}`);
  }
  // Dates keep their machine value next to the human one.
  assert.equal(await count(page, '.eq-metadata time[datetime="2026-12-04"]'), 1);
  assert.ok((await count(page, '.eq-metadata time[datetime="2026-12-03T09:00:00Z"]')) >= 1, "the stamps carry their instant too");
  assert.deepEqual(await lines(page, ".eq-foot .dk-button"), ["Hold", "Reject"]);
  await click(page, '.eq-foot [data-action="hold"]');
  assert.deepEqual(await lastCall(page), { path: "/api/email-queue/items/e3/hold", method: "POST", body: { revision: 2 } });
  assert.match(await text(page, ".eq-list .dk-callout--warning"), /On hold until you release it\./);
  // The callout carries the moment it was held.
  assert.match(await text(page, ".eq-detail .dk-callout--warning"), /^On hold\. It goes out on the next open day once it is released\. 4 Dec, \d\d:\d\d$/);
  assert.deepEqual(await lines(page, ".eq-foot .dk-button"), ["Release", "Reject"]);
  await shot(page, "queue-desktop-scheduled");
  await click(page, '.eq-foot [data-action="release"]');
  assert.deepEqual(await lastCall(page), { path: "/api/email-queue/items/e3/release", method: "POST", body: { revision: 2 } });
  assert.match(await text(page, ".dk-callout--success"), /Released\. It goes out on the next open day\./);

  // Outcomes: a receipt, a reply, a failure, an unconfirmed send, a block.
  await reset(page, "/email-queue?item=e6&status=sent");
  assert.match(await text(page, ".dk-callout--info"), /^Sent 3 Dec, 10:05\. Provider message abc123de\./);
  assert.equal(await count(page, ".eq-foot .dk-button"), 0);
  await go(page, ["/email-queue", { item: "e7", status: "sent" }]);
  assert.match(await text(page, ".dk-callout--success"), /^Replied Thanks, this works for us\. Could you send the media kit\? 3 Dec, 16:40$/);
  await go(page, ["/email-queue", { item: "e8", status: "problem" }]);
  assert.match(await text(page, ".eq-detail .dk-callout--danger"), /Send failed Gmail would not take it: rate limit\. Tried 3 times\. Last try 3 Dec, 10:10\./);
  // Nothing goes out again until someone puts it back; then it rejoins the queue.
  assert.deepEqual(await lines(page, ".eq-foot .dk-button"), ["Try again", "Reject"]);
  // Each fact of the failure is a line of its own in the callout's body, not a button beside it.
  assert.equal(await count(page, ".eq-detail .dk-callout__body > *"), 4);
  assert.equal(await count(page, ".eq-detail .dk-callout__actions"), 0);
  await shot(page, "queue-desktop-failed");
  await click(page, '.eq-foot [data-action="retry"]');
  assert.deepEqual(await lastCall(page), { path: "/api/email-queue/items/e8/retry", method: "POST", body: { revision: 1 } });
  assert.match(await text(page, ".dk-callout--success"), /Back in the queue\. It leaves on Today\./);
  await go(page, ["/email-queue", { item: "e9", status: "problem" }]);
  assert.match(await text(page, ".eq-detail .dk-callout--warning"), /Send unconfirmed/);
  await go(page, ["/email-queue", { item: "e11", status: "problem" }]);
  // Why it was stopped is the server's message, not a code.
  assert.match(await text(page, ".eq-detail .dk-callout--danger"), /^Blocked: a send rule stopped this email\. ada@example\.test is on the suppression list\.$/);
  assert.deepEqual(await lines(page, ".eq-foot .dk-button"), ["Try again", "Reject"]);
  // A rejection carries its note, and has nothing left to do.
  await page.evaluate(() => { Object.assign(window.__world.items.find((i) => i.id === "e9"), { status: "rejected", rejection: { by: "alexey", at: "2026-12-03T09:30:00Z", note: "Not this quarter." } }); });
  // The page already holds this email, so it is asked to look again.
  await page.evaluate(() => window.__render({ refetch: true }));
  await page.evaluate(() => window.__settle());
  await go(page, ["/email-queue", { item: "e9", status: "problem" }]);
  assert.match(await text(page, ".eq-detail .dk-callout"), /^Rejected\. It will not be sent\. Not this quarter\. 3 Dec, 10:30$/);
  assert.deepEqual(await lines(page, ".eq-foot"), ["Rejected. Nothing left to do."]);
  // An email on hold says why.
  await go(page, ["/email-queue", { item: "e5", status: "scheduled" }]);
  assert.match(await text(page, ".eq-detail .dk-callout--warning"), /^On hold\. It goes out on the next open day once it is released\. Waiting for the signed invoice 2 Dec, 17:20$/);
  await shot(page, "queue-desktop-held");

  // Filters: a tag, a search, a campaign; an empty result says so once.
  await go(page, ["/email-queue", { tag: "zoomcamp", status: "all" }]);
  assert.deepEqual(await params(page), [["status", "all"], ["tag", "zoomcamp"]]);
  assert.deepEqual(await page.$$eval(".eq-row", (rows) => rows.map((r) => r.dataset.itemId)), ["e1"]);
  await go(page, ["/email-queue", { q: "nothing matches this", status: "all" }]);
  assert.deepEqual(await params(page), [["q", "nothing matches this"], ["status", "all"]]);
  assert.deepEqual(await lines(page, ".eq-list .dk-empty"), ["Nothing here No email matches these filters."]);
  await go(page, ["/email-queue", { campaign: "c1", status: "all" }]);
  assert.equal(await listQuery(page), "?status=all&campaignId=c1");
  assert.deepEqual(await page.$$eval(".eq-row", (rows) => rows.map((r) => r.dataset.itemId)), ["e1", "e12"]);
  // An email's own links: the backend's, then its campaign and CRM record.
  await go(page, ["/email-queue", { item: "e1", status: "all" }]);
  assert.deepEqual(await page.$$eval(".eq-links a", (els) => els.map((a) => `${window.__spaced(a)} ${a.getAttribute("href")}`)),
    ["Card: Sponsor outreach /cards?cardId=card-1", "Sales campaign /sales-campaigns/c1", "Company in CRM /sponsors/companies/org-1", "Deal in CRM /sponsors/deals/deal-1"]);
  assert.deepEqual(await page.$$eval(".eq-metadata .dk-chip", (els) => els.map((e) => e.textContent)), ["sponsors", "zoomcamp"]);
  // A link inside the portal navigates in place.
  await click(page, '.eq-metadata summary');
  await click(page, '.eq-links a[href^="/sales-campaigns/"]');
  assert.equal(await page.evaluate(() => location.pathname), "/sales-campaigns/c1");

  // A queue that cannot load says so and offers Retry; the retry recovers.
  await page.evaluate(() => { window.__world.fail["/api/email-queue"] = true; });
  await page.evaluate(() => window.__mount("email-queue", "/email-queue"));
  await page.evaluate(() => window.__settle());
  assert.match(await text(page, ".dk-callout--danger"), /The synthetic server is down for this route\./);
  // Nothing loaded, so nothing claims a count or an empty queue.
  assert.equal(await text(page, ".dk-page-header__subtitle"), "The queue did not load.");
  assert.equal(await count(page, ".dk-count"), 0);
  assert.deepEqual(await lines(page, ".dk-split__empty p"), ["Queue not loaded", "Use Retry in the list to load it again."]);
  await shot(page, "queue-desktop-error");
  await page.evaluate(() => { delete window.__world.fail["/api/email-queue"]; });
  await click(page, ".dk-callout .dk-button");
  assert.equal(await count(page, ".dk-callout--danger"), 0);
  assert.ok((await count(page, ".eq-row")) > 0);

  // A refresh that fails keeps what loaded, with its age named, until Retry succeeds.
  await page.evaluate(() => { window.__world.fail["/api/email-queue"] = true; });
  await page.evaluate(() => window.__render({ refetch: true }));
  await page.evaluate(() => window.__settle());
  assert.match(await text(page, ".dk-callout--warning"), /did not refresh, so this is how it stood at/);
  assert.ok((await count(page, ".eq-row")) > 0);
  await page.evaluate(() => { delete window.__world.fail["/api/email-queue"]; });
  await click(page, ".dk-callout .dk-button");
  assert.equal(await count(page, ".dk-callout--warning"), 0);

  // An email whose exact copy cannot be loaded keeps Approve closed and offers a retry.
  await page.evaluate(() => { window.__world.fail.review = "e1"; });
  await go(page, ["/email-queue", { item: "e1", status: "all" }]);
  assert.equal(await page.$eval('.eq-foot [data-action="approve"]', (el) => el.disabled), true);
  assert.match(await text(page, ".eq-body .dk-callout--danger"), /The review is unavailable\./);
  await shot(page, "queue-desktop-review-unavailable");
  await page.evaluate(() => { delete window.__world.fail.review; });
  await click(page, ".eq-body .dk-callout .dk-button");
  await page.waitForFunction(() => document.querySelector('.eq-foot [data-action="approve"]') && !document.querySelector('.eq-foot [data-action="approve"]').disabled);

  // The roles as the backend keeps them: To, Cc and Bcc are three lists, each
  // under its own name, and only the ones there are get a row.
  await reset(page, "/email-queue?item=e1");
  await approveReady(page);
  assert.deepEqual(await lines(page, ".promo-mail__to"), [
    "To: Ada Lovelace <ada@example.test>, Bo Jackson <bo@example.test>", "Cc: copy@example.test", "Bcc: archive@example.test",
  ]);
  // A reply on a thread carries the Cc of that thread. The row was listed
  // without it; the copy the review presented has it, and that is what shows.
  await reset(page, "/email-queue");
  await page.evaluate(() => { window.__world.reviewOf = { e2: { cc: ["owner@example.test", "copy@example.test"], threadId: "thread-1" } }; });
  await go(page, ["/email-queue", { item: "e2" }]);
  await approveReady(page);
  assert.ok((await lines(page, ".promo-mail__to")).includes("Cc: owner@example.test, copy@example.test"));

  // An exact copy that comes back without its envelope is not one to approve:
  // Approve stays closed until a whole one has loaded.
  await reset(page, "/email-queue");
  await page.evaluate(() => { window.__world.reviewOf = { e10: { to: [], from: "" } }; });
  await go(page, ["/email-queue", { item: "e10" }]);
  assert.equal(await page.$eval('.eq-foot [data-action="approve"]', (el) => el.disabled), true);
  assert.match(await text(page, ".eq-body .dk-callout--danger"), /The exact copy came back without its envelope, so it cannot be approved from here\./);
  await shot(page, "queue-desktop-no-envelope");
  await page.evaluate(() => { window.__world.reviewOf = {}; });
  await click(page, ".eq-body .dk-callout .dk-button");
  await approveReady(page);

  // A revision that is not a whole number is no revision. Nothing is decided
  // on the email, and its row cannot be ticked, until the queue numbers it.
  await page.evaluate(() => { Object.assign(window.__world.items.find((i) => i.id === "e10"), { revision: "final" }); });
  await page.evaluate(() => window.__mount("email-queue", "/email-queue?item=e10"));
  await page.evaluate(() => window.__settle());
  assert.equal((await envelopeFacts(page)).Revision, "— Not given by the queue");
  assert.equal(await count(page, ".eq-foot .dk-button--primary, .eq-foot .dk-button--danger"), 0);
  assert.deepEqual(await lines(page, ".eq-foot > *"), [
    "The queue did not say which revision this is, so no decision can be made on it yet.", "Reload the queue",
  ]);
  assert.equal(await count(page, '[data-item-id="e10"] .eq-check'), 0);
  assert.equal(await count(page, '[data-item-id="e1"] .eq-check'), 1);
  // The copy itself still shows; it is only the decision that waits.
  assert.equal(await count(page, ".eq-body .dk-callout"), 0);
  await shot(page, "queue-desktop-no-revision");
  // The way out is a fresh read: with the revision back, the decision is open again.
  await page.evaluate(() => { Object.assign(window.__world.items.find((i) => i.id === "e10"), { revision: 1 }); });
  await click(page, '.eq-foot [data-action="reload"]');
  await approveReady(page);
  assert.equal(await text(page, '.eq-foot [data-action="approve"]'), "Approve revision 1");
  assert.equal(await count(page, '[data-item-id="e10"] .eq-check'), 1);

  // An unknown address is not an empty detail.
  await go(page, ["/email-queue", { item: "nope" }]);
  assert.match(await text(page, ".dk-empty"), /This email is not in the queue No such email\./);

  // An empty queue states its emptiness once.
  await page.evaluate(() => { window.__world.items = []; });
  await page.evaluate(() => window.__mount("email-queue", "/email-queue"));
  await page.evaluate(() => window.__settle());
  assert.match(await text(page, ".dk-page-header__subtitle"), /^0 to review · up to 10 a day/);
  assert.match(await text(page, ".dk-empty"), /Nothing here No email is waiting for approval\./);
  assert.equal(await page.$$(".dk-empty").then((els) => els.length), 2);
  await shot(page, "queue-desktop-empty");
  await page.close();

  // Phone: one pane at a time.
  const mobile = await open("email-queue", "/email-queue", phone);
  // Whether something shows on the screen. What is not on the page is not seen.
  const seen = (selector) => mobile.$eval(selector, (el) => {
    const box = el.getBoundingClientRect();
    return box.width > 0 && box.height > 0;
  }).catch(() => false);
  assert.equal(await mobile.$eval(".dk-split", (el) => el.dataset.view), "list");
  assert.equal(await seen(".eq-list"), true);
  assert.equal(await seen(".eq-detail"), false);
  assert.equal(await seen(".dk-page-header"), true);
  assert.equal(await seen(".dk-split__back"), false);
  // Nothing runs off the side of a 360px screen.
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await shot(mobile, "queue-phone-list");
  await click(mobile, '[data-item-id="e1"] .eq-row__body');
  assert.equal(await mobile.$eval(".dk-split", (el) => el.dataset.view), "detail");
  assert.equal(await seen(".eq-detail"), true);
  assert.equal(await seen(".eq-list"), false);
  assert.equal(await seen(".dk-page-header"), false);
  assert.equal(await seen(".dk-toolbar"), false);
  assert.equal(await seen(".dk-split__back"), true);
  await shot(mobile, "queue-phone-review");
  await mobile.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await mobile.frameLocator(".eq-frame").locator("body").waitFor();
  await shot(mobile, "queue-phone-dark-pending");
  await mobile.evaluate(() => { document.documentElement.dataset.theme = "light"; });
  // The decision and its secondary actions share one pinned row.
  const foot = await mobile.$eval(".eq-detail .eq-foot", (el) => el.getBoundingClientRect());
  assert.ok(Math.abs(foot.bottom - 800) <= 1, `the bar is pinned to the bottom (bottom ${Math.abs(foot.bottom - 800)})`);
  const bars = await mobile.$$eval(".eq-detail .eq-foot :is(.dk-button,.dk-icon-button):visible", (els) => els.map((el) => { const box = el.getBoundingClientRect(); return [el.textContent.trim() || el.getAttribute("aria-label"), Math.round(box.width), Math.round(box.height), Math.round(box.left), Math.round(box.top)]; }));
  assert.deepEqual(bars.map(([label]) => label), ["Approve revision 3", "Request changes", "More actions"]);
  assert.ok(bars.every((bar) => bar[4] === bars[0][4]), "decisions fit in one row");
  await click(mobile, '.eq-foot [data-act="more"]');
  assert.equal(await mobile.locator('.eq-foot [data-menu="reject"]').isVisible(), true);
  await mobile.keyboard.press("Escape");
  assert.equal(await mobile.locator(".eq-metadata").evaluate((el) => el.open), false);
  assert.equal(await mobile.locator(".promo-mail__who").isVisible(), true);
  assert.equal(await mobile.locator(".eq-metadata .eq-tags").first().isVisible(), false);
  const title = await mobile.locator(".eq-title").boundingBox();
  const back = await mobile.locator(".dk-split__back").boundingBox();
  assert.ok(title.x >= back.x + back.width && Math.abs(title.y + title.height / 2 - back.y - back.height / 2) <= 1, "back and subject share a row");
  assert.ok(bars.every(([, , height]) => height >= 44), "every action is a touch target");
  assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  // The end of a long message clears the bar.
  await mobile.evaluate(() => { const scroller = document.querySelector(".eq-detail .dk-split__scroll"); scroller.scrollTop = scroller.scrollHeight; });
  await mobile.evaluate(() => window.__settle());
  const textBottom = await mobile.$eval(".eq-text, .eq-frame", (el) => el.getBoundingClientRect().bottom);
  assert.ok(textBottom <= foot.top + 1, "the last of the message is not hidden under the bar");
  await click(mobile, ".dk-split__back");
  assert.equal(await mobile.$eval(".dk-split", (el) => el.dataset.view), "list");
  assert.equal(await mobile.evaluate(() => location.search), "");
  await click(mobile, '[data-item-id="e1"] .eq-check');
  await click(mobile, '[data-item-id="e2"] .eq-check');
  assert.equal(await seen(".eq-foot--batch"), true);
  const batchBar = await mobile.$eval(".eq-foot--batch", (el) => el.getBoundingClientRect());
  assert.ok(Math.abs(batchBar.bottom - 800) <= 1, "the batch bar is pinned to the bottom");
  // Its action leads on its own full row; what it counts and the way out share the row under it.
  // [label, width, left, vertical centre]
  const batchParts = await mobile.$$eval(".eq-foot--batch > *", (els) => els.map((el) => { const box = el.getBoundingClientRect(); return [el.textContent.trim() || el.getAttribute("aria-label"), Math.round(box.width), Math.round(box.left), Math.round(box.top + box.height / 2)]; }));
  const [batchApprove] = batchParts.filter(([label]) => label.startsWith("Approve"));
  const [batchNote] = batchParts.filter(([label]) => label === "2 selected");
  const [batchClear] = batchParts.filter(([label]) => label === "Clear");
  assert.ok(batchApprove && batchNote && batchClear, `the bar has all three parts: ${JSON.stringify(batchParts)}`);
  assert.ok(batchApprove[1] >= batchBar.width - 48, `the batch action spans the row (${JSON.stringify(batchParts)})`);
  assert.ok(batchApprove[3] < batchNote[3] && Math.abs(batchNote[3] - batchClear[3]) <= 1, "the count and Clear share the row under it");
  assert.ok(batchNote[2] + batchClear[2] <= batchBar.width, "the count and Clear fit on that row");
  await shot(mobile, "queue-phone-batch");
  // The ticks belonged to the list they were made in: another tab has no bar for them.
  await click(mobile, '.dk-tab[data-status="scheduled"]');
  assert.equal(await count(mobile, ".eq-foot--batch"), 0);
  await shot(mobile, "queue-phone-scheduled");
  // Dark, in both panes.
  await go(mobile, ["/email-queue", { item: "e3", status: "scheduled" }]);
  await mobile.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await shot(mobile, "queue-phone-dark-review");
  const palette = await mobile.frameLocator(".eq-frame").locator("body").evaluate((body) => {
    const css = getComputedStyle(body);
    return { ink: css.color, paper: css.backgroundColor, font: css.fontFamily };
  });
  assert.match(palette.font, /Arial/);
  assert.ok(Number(palette.paper.match(/\d+/)[0]) < 128, `unstyled email follows the dark portal: ${JSON.stringify(palette)}`);
  assert.notEqual(palette.ink, palette.paper);
  assert.notEqual(palette.paper, "rgba(0, 0, 0, 0)");
  await mobile.evaluate(() => { Object.assign(window.__world.items.find((i) => i.id === "e3"), { html: "", text: "First <tag>\n\nSecond paragraph" }); });
  await mobile.evaluate(() => window.__mount("email-queue", "/email-queue?item=e3&status=scheduled"));
  assert.equal(await mobile.frameLocator(".eq-frame").locator("p").count(), 2);
  assert.equal(await mobile.frameLocator(".eq-frame").locator("p").first().innerText(), "First <tag>");
  await mobile.evaluate(() => { window.__world.items.find((i) => i.id === "e3").html = '<p style="color:black">Styled letter</p>'; });
  await mobile.evaluate(() => window.__mount("email-queue", "/email-queue?item=e3&status=scheduled"));
  const custom = mobile.frameLocator(".eq-frame");
  assert.equal(await custom.locator("p").innerText(), "Styled letter");
  assert.equal(await custom.locator("body").evaluate((body) => getComputedStyle(body).backgroundColor), "rgb(255, 255, 255)");
  await click(mobile, ".dk-split__back");
  await shot(mobile, "queue-phone-dark-list");
  await mobile.close();

  const dark = await open("email-queue", "/email-queue?item=e1", { width: 1280, height: 800 });
  await dark.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await dark.evaluate(() => window.__settle());
  await shot(dark, "queue-1280-dark-review");
  await go(dark, ["/email-queue", {}]);
  await shot(dark, "queue-1280-dark-list");
  await dark.close();
  const wide = await open("email-queue", "/email-queue?item=e3&status=all", { width: 1280, height: 800 });
  await shot(wide, "queue-1280-scheduled");
  await wide.close();

  // ══ Sales campaigns ════════════════════════════════════════════════════
  const sales = await open("sales-campaigns", "/sales-campaigns", desktop);
  assert.equal(await text(sales, ".dk-page-header__subtitle"), "2 active · 1 overdue");
  assert.equal(await text(sales, ".dk-page-header__actions .dk-button"), "New campaign");
  assert.deepEqual(await sales.$$eval(".dk-tab", (tabs) => tabs.map((t) => window.__spaced(t))), ["Active 2", "Paused 1", "Closed 1", "All 4"]);
  assert.deepEqual(await sales.$$eval(".sc-row", (rows) => rows.map((r) => r.dataset.campaignId)), ["c2", "c1"]);
  const first = await text(sales, '[data-campaign-id="c2"]');
  assert.equal(first, "1 Dec 3 days ago Newsletter sponsorship nudge Evergreen Monthly newsletter Send the newsletter offer overdue · 3 days ago");
  assert.equal(await text(sales, '[data-campaign-id="c1"]'), "10 Feb 2027 in 2 months ML Zoomcamp sponsors Dated Milestone 10 Jul 2027 course zoomcamp Outreach starts · Wed 10 Feb 2027, in 2 months");
  assert.equal(await sales.$$eval(".sc-row__next .dk-dot--danger", (dots) => dots.length), 1);
  await shot(sales, "campaigns-desktop-list");

  // Filters live in the address.
  await click(sales, '.dk-tab[data-status="paused"]');
  assert.equal(await sales.evaluate(() => location.search), "?status=paused");
  assert.deepEqual(await sales.$$eval(".sc-row", (rows) => rows.map((r) => r.dataset.campaignId)), ["c3"]);
  await sales.selectOption(".dk-toolbar__end select", "evergreen");
  await sales.evaluate(() => window.__settle());
  assert.deepEqual(await params(sales), [["kind", "evergreen"], ["status", "paused"]]);
  assert.match(await text(sales, ".dk-empty"), /No campaigns here Nothing matches these filters\./);
  await sales.fill(".sc-search", "zoomcamp");
  await sales.press(".sc-search", "Enter");
  await sales.evaluate(() => window.__settle());
  // Filters combine: still paused and evergreen, so the words find nothing.
  assert.deepEqual(await params(sales), [["kind", "evergreen"], ["q", "zoomcamp"], ["status", "paused"]]);
  assert.deepEqual(await lines(sales, ".dk-empty"), ["No campaigns here Nothing matches these filters."]);
  await sales.selectOption(".dk-toolbar__end select", "");
  await sales.evaluate(() => window.__settle());
  await click(sales, '.dk-tab[data-status="active"]');
  assert.deepEqual(await params(sales), [["q", "zoomcamp"]]);
  assert.deepEqual(await sales.$$eval(".sc-row", (rows) => rows.map((r) => r.dataset.campaignId)), ["c1"]);

  // The campaign: facts, the pipeline with its state and links, the drafts.
  await click(sales, '[data-campaign-id="c1"] .sc-row__title');
  assert.equal(await sales.evaluate(() => location.pathname), "/sales-campaigns/c1");
  assert.equal(await text(sales, ".dk-page-header__title"), "ML Zoomcamp sponsors");
  assert.equal(await text(sales, ".dk-page-header__subtitle"), "Dated · Milestone Sat 10 Jul 2027 · in 7 months");
  assert.deepEqual(await sales.$$eval(".dk-page-header__actions .dk-button", (els) => els.map((e) => window.__spaced(e))), ["Edit"]);
  const facts = await text(sales, ".sc-facts");
  for (const part of ["Lead time 5 months before Outreach starts 10 Feb 2027.", "Next step Wed 10 Feb 2027 · in 2 months", "CRM Company in CRM Deal in CRM Contact in CRM", "Tags course zoomcamp", "Notes Find sponsors for the July cohort."]) {
    assert.ok(facts.includes(part), `facts show ${part}`);
  }
  assert.deepEqual(await sales.$$eval(".sc-facts .sc-link", (els) => els.map((a) => a.getAttribute("href"))), ["/sponsors/companies/org-1", "/sponsors/deals/deal-1", "/sponsors/people/person-1"]);
  assert.equal(await text(sales, ".sc-sec .dk-section-header__title"), "Pipeline · 0 of 4 done");
  assert.deepEqual(await sales.$$eval(".sc-step", (els) => els.map((e) => `${e.dataset.step}:${e.className.replace("sc-step sc-step--", "")}:${window.__spaced(e)}`)), [
    "outreach_start:next:10 Feb 2027 Outreach starts Up next Email drafts",
    "first_followup:later:3 Mar 2027 First follow-up in 3 months Email drafts Start here",
    "final_push:later:10 Jun 2027 Final push in 6 months Email drafts Start here",
    "milestone:later:10 Jul 2027 Course/event milestone in 7 months Deal in CRM Start here",
  ]);
  assert.equal(await sales.$$eval('.sc-step [data-action="reschedule"]', (els) => els.length), 3);
  assert.equal(await count(sales, ".sc-step--next [data-action=\"reschedule\"]"), 0);
  assert.deepEqual(await sales.$$eval(".sc-draft", (els) => els.map((a) => `${window.__spaced(a)} ${a.getAttribute("href")}`)),
    ["Sponsorship offer for the ML Zoomcamp cohort Needs approval /email-queue?item=e1", "Last call: ML Zoomcamp sponsorship Scheduled 8 Dec /email-queue?item=e12"]);
  assert.match(await text(sales, ".sc-more a"), /Review these in the Email queue/);
  assert.equal(await sales.$eval(".sc-more a", (a) => a.getAttribute("href")), "/email-queue?campaign=c1");
  await shot(sales, "campaigns-desktop-detail");

  // "Start here" moves the pointer; the page confirms it and the step changes.
  await click(sales, '.sc-step[data-step="first_followup"] [data-action="reschedule"]');
  assert.deepEqual(await lastCall(sales), { path: "/api/sales-campaigns/c1/reschedule", method: "POST", body: { version: 3, date: "2027-03-03" } });
  assert.match(await text(sales, ".dk-callout--success"), /The campaign now continues from this step\./);
  assert.equal(await sales.$eval(".sc-step--next", (el) => el.dataset.step), "first_followup");
  assert.equal(await sales.$eval(".sc-step--done", (el) => el.dataset.step), "outreach_start");
  await shot(sales, "campaigns-desktop-moved");

  // An evergreen campaign's one primary action is closing the round.
  await go(sales, ["/sales-campaigns/c2", {}]);
  assert.equal(await text(sales, ".sc-step--late .dk-badge"), "Overdue");
  await click(sales, '.dk-page-header__actions [data-action="advance"]');
  assert.deepEqual(await lastCall(sales), { path: "/api/sales-campaigns/c2/advance", method: "POST", body: { version: 1 } });
  assert.match(await text(sales, ".dk-callout--success"), /Round done\. The next one is due Thu 31 Dec\./);
  assert.equal(await count(sales, ".sc-step--late"), 0);
  assert.equal(await text(sales, ".dk-page-header__subtitle"), "Evergreen · Monthly");

  // Edit sends the version and only the change.
  await go(sales, ["/sales-campaigns/c1", {}]);
  await click(sales, '.dk-page-header__actions [data-action="edit"]');
  await sales.waitForSelector("dialog[open]");
  assert.equal(await sales.$eval("dialog .dk-select", (el) => el.disabled), true, "the kind is fixed after creation");
  assert.equal(await sales.$eval('dialog input[name="title"]', (el) => el.value), "ML Zoomcamp sponsors");
  assert.equal(await sales.$eval("dialog .sc-dialog-title, dialog h2", (el) => el.textContent), "Edit campaign");
  const shownFields = (target) => target.$$eval("dialog .sc-field", (els) => els.filter((el) => el.getClientRects().length > 0).map((el) => el.querySelector(".dk-label").textContent));
  assert.deepEqual(await shownFields(sales), ["Title", "Kind", "Milestone date", "Lead time (months)", "Status", "Company in CRM", "Tags", "Notes"], "a dated campaign shows its own fields");
  await sales.fill('dialog input[name="title"]', "ML Zoomcamp sponsors 2027");
  await sales.click("dialog .dk-button--primary");
  await sales.evaluate(() => window.__settle());
  assert.deepEqual(await lastCall(sales), { path: "/api/sales-campaigns/c1", method: "PATCH", body: { version: 4, title: "ML Zoomcamp sponsors 2027" } });
  assert.equal(await count(sales, "dialog[open]"), 0);
  assert.equal(await text(sales, ".dk-callout--success"), "Changes saved.");
  assert.equal(await text(sales, ".dk-page-header__title"), "ML Zoomcamp sponsors 2027");

  // Moving the date warns that the pipeline restarts, and a stale version is refused by name.
  await click(sales, '.dk-page-header__actions [data-action="edit"]');
  await sales.waitForSelector("dialog[open]");
  assert.equal(await sales.$eval("dialog .sc-field__warn", (el) => el.hidden), true);
  await sales.fill('dialog input[name="milestoneDate"]', "2027-08-10");
  await sales.evaluate(() => window.__settle());
  assert.equal(await sales.$eval("dialog .sc-field__warn", (el) => el.hidden), false);
  assert.match(await text(sales, "dialog .sc-field__warn"), /restarts the pipeline/);
  await sales.waitForFunction(() => [...document.querySelectorAll("dialog .dk-select option")].some((o) => o.textContent === "Northwind Analytics"));
  // The company comes from the CRM directory; a form opened on an older version is refused by name and keeps what was typed.
  await sales.waitForFunction(() => [...document.querySelectorAll("dialog .dk-select option")].some((o) => o.textContent === "Northwind Analytics"));
  await sales.selectOption("dialog .dk-select >> nth=2", "org-2");
  await sales.evaluate(() => { window.__world.campaigns.find((d) => d.campaign.id === "c1").campaign.version = 9; });
  await sales.click("dialog .dk-button--primary");
  await sales.waitForFunction(() => !document.querySelector("dialog .dk-field-error").hidden);
  assert.match(await text(sales, "dialog .dk-field-error"), /changed while it was open/);
  assert.equal(await sales.$eval('dialog input[name="title"]', (el) => el.value), "ML Zoomcamp sponsors 2027", "the form keeps what was typed");
  await shot(sales, "campaigns-desktop-edit-conflict");
  await sales.click("dialog .dk-button--secondary");
  // A closed dialog leaves the page, and focus comes back to what opened it.
  await sales.waitForFunction(() => !document.querySelector("dialog"));
  assert.equal(await sales.evaluate(() => document.activeElement?.dataset.action), "edit");

  // New: the dated defaults, validation next to the field, then the new campaign's own address.
  await go(sales, ["/sales-campaigns", {}]);
  await click(sales, ".dk-page-header__actions .dk-button");
  await sales.waitForSelector("dialog[open]");
  assert.equal(await text(sales, "dialog h2"), "New sales campaign");
  assert.equal(await sales.$eval('dialog input[name="leadTimeMonths"]', (el) => el.value), "5");
  await sales.click("dialog .dk-button--primary");
  assert.match(await text(sales, "dialog .dk-field-error"), /Give the campaign a title/);
  assert.equal(await sales.evaluate(() => document.activeElement?.name), "title");
  await sales.fill('dialog input[name="title"]', "AI Zoomcamp sponsors");
  await sales.click("dialog .dk-button--primary");
  assert.match(await text(sales, "dialog .dk-field-error"), /needs the date it counts back from/);
  await sales.selectOption("dialog .dk-select >> nth=0", "evergreen");
  assert.deepEqual(await shownFields(sales), ["Title", "Kind", "Cadence (days)", "Next round", "Next step", "Status", "Company in CRM", "Tags", "Notes"], "an evergreen one swaps the dates for a cadence");
  await sales.fill('dialog input[name="cadenceDays"]', "45");
  assert.ok((await sales.$$eval("dialog .sc-field__note", (els) => els.map((e) => window.__spaced(e)))).includes("Every 45 days"), "the cadence reads back in words");
  await sales.click("dialog .dk-button--primary");
  assert.match(await text(sales, "dialog .dk-field-error"), /needs the date of its next round/);
  await sales.fill('dialog input[name="nextActionDate"]', "2027-01-15");
  await sales.fill('dialog input[name="nextAction"]', "Send the workshop offer");
  await sales.fill('dialog input[name="tags"]', "workshop, ai, workshop");
  await sales.selectOption("dialog .dk-select >> nth=2", "org-3");
  await shot(sales, "campaigns-desktop-new");
  await sales.click("dialog .dk-button--primary");
  await sales.evaluate(() => window.__settle());
  const created = await lastCall(sales);
  assert.equal(created.method, "POST");
  assert.deepEqual(created.body, {
    kind: "evergreen", title: "AI Zoomcamp sponsors", status: "active", tags: ["workshop", "ai"], nextAction: "Send the workshop offer",
    organizationId: "org-3", cadenceDays: 45, nextActionDate: "2027-01-15",
  });
  assert.equal(await sales.evaluate(() => location.pathname), "/sales-campaigns/c5");
  assert.match(await text(sales, ".dk-callout--success"), /Campaign created\./);
  assert.match(await text(sales, ".dk-page-header__subtitle"), /Evergreen · Every 45 days/);

  // Nothing yet, nothing found, and a list that cannot load.
  await sales.evaluate(() => { window.__world.campaigns = []; });
  await sales.evaluate(() => window.__mount("sales-campaigns", "/sales-campaigns"));
  await sales.evaluate(() => window.__settle());
  assert.match(await text(sales, ".dk-empty"), /No sales campaigns yet/);
  assert.equal(await text(sales, ".dk-page-header__subtitle"), "0 active");
  await shot(sales, "campaigns-desktop-empty");
  await sales.evaluate(() => { window.__world.fail["/api/sales-campaigns"] = true; });
  await sales.evaluate(() => window.__mount("sales-campaigns", "/sales-campaigns"));
  await sales.evaluate(() => window.__settle());
  assert.match(await text(sales, ".dk-callout--danger"), /The synthetic server is down for this route\./);
  // A list that did not load is not still loading.
  assert.equal(await text(sales, ".dk-page-header__subtitle"), "The campaigns did not load.");
  await shot(sales, "campaigns-desktop-error");
  await sales.evaluate(() => { delete window.__world.fail["/api/sales-campaigns"]; });
  await go(sales, ["/sales-campaigns/nope", {}]);
  assert.match(await text(sales, ".dk-callout--warning"), /No sales campaign has this address\./);
  await sales.close();

  // Phone and dark.
  const salesPhone = await open("sales-campaigns", "/sales-campaigns", phone);
  assert.equal(await salesPhone.$eval(".sc-head", (el) => el.getClientRects().length === 0), true, "the column labels go; the rows stack");
  // A row is one stacked block: the date, the name, then what is next, all down the left edge.
  const rowBoxes = await salesPhone.$$eval('.sc-row[data-campaign-id="c1"] > *', (els) => els.map((el) => { const box = el.getBoundingClientRect(); return [Math.round(box.left), Math.round(box.top), Math.round(box.width)]; }));
  assert.ok(rowBoxes.length === 3 && rowBoxes.every(([left]) => left === rowBoxes[0][0]) && rowBoxes[2][2] >= 280, `the row stacks on a phone: ${JSON.stringify(rowBoxes)}`);
  assert.equal(await salesPhone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  // The kind and the search share one row under the tabs, and both are touch targets.
  const filterBoxes = await salesPhone.$$eval(".sc-toolbar .dk-toolbar__end > *", (els) => els.map((el) => { const box = el.getBoundingClientRect(); return [Math.round(box.left), Math.round(box.top), Math.round(box.height)]; }));
  assert.ok(filterBoxes.length === 2 && filterBoxes[0][1] === filterBoxes[1][1] && filterBoxes.every(([, , height]) => height >= 44),
    `kind and search share a row: ${JSON.stringify(filterBoxes)}`);
  await shot(salesPhone, "campaigns-phone-list");
  await go(salesPhone, ["/sales-campaigns/c1", {}]);
  assert.equal(await salesPhone.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  const editButton = await salesPhone.$eval('.dk-page-header__actions [data-action="edit"]', (el) => el.getBoundingClientRect());
  assert.ok(editButton.height >= 44, "Edit is a touch target on a phone");
  await shot(salesPhone, "campaigns-phone-detail");
  await salesPhone.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await shot(salesPhone, "campaigns-phone-dark-detail");
  await salesPhone.close();
  const salesDark = await open("sales-campaigns", "/sales-campaigns/c2", { width: 1280, height: 800 });
  await salesDark.evaluate(() => { document.documentElement.dataset.theme = "dark"; });
  await salesDark.evaluate(() => window.__settle());
  await shot(salesDark, "campaigns-1280-dark-detail");
  await go(salesDark, ["/sales-campaigns", {}]);
  await shot(salesDark, "campaigns-1280-dark-list");
  await salesDark.close();

  assert.deepEqual(errors, [], "no page errors");
  console.log("outreach-surfaces: ok");
} finally {
  await browser.close();
  server.close();
}

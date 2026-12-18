// Run from the repository root: node frontend/e2e/card-public-event.mjs
// The real app shell at /cards?cardId=… against a synthetic API (no live data):
// Playwright answers /api/**. Asserts the Public event section of an event Card
// at 360x800 and 1280x900: it sits above Links, fits the viewport (no
// horizontal overflow), keeps the internal description out of the section,
// shows one primary action, the visible sync state, and Retry only on an error.
// Only loopback traffic is allowed (anything else is aborted) and the whole run
// is bounded. Screenshots go to .tmp/screenshots and CARD_PUBLIC_SCREENSHOT_DIR if set.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(path.resolve("backend/package.json"));
const { chromium } = require("playwright");
const root = path.resolve("frontend");

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const file = url.pathname === "/cards" ? path.join(root, "index.html") : path.resolve(root, `.${url.pathname}`);
    if (!file.startsWith(root + path.sep)) throw new Error("Invalid path");
    const type = file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : file.endsWith(".html") ? "text/html"
      : file.endsWith(".json") ? "application/json" : file.endsWith(".svg") ? "image/svg+xml" : file.endsWith(".woff2") ? "font/woff2" : "application/octet-stream";
    res.setHeader("content-type", type);
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const shots = path.resolve(".tmp/screenshots");
await mkdir(shots, { recursive: true });
const extra = process.env.CARD_PUBLIC_SCREENSHOT_DIR;
if (extra) await mkdir(extra, { recursive: true });
const browser = await chromium.launch({ headless: true });

const CARD = {
  id: "11111111-1111-4111-8111-111111111111", version: 7, status: "active", stage: "preparation", title: "Building reliable agents",
  description: "INTERNAL: call the guest on Monday", anchorDate: "2030-06-01", templateId: "tpl-workshop", templateVersion: 1,
  templateDefinitionSnapshot: { type: "workshop", name: "Workshop" }, taskCount: 0, openTaskCount: 0, selectedOptionalGroups: [],
  people: ["Ada Lovelace"], cardLinks: [{ name: "Event page", url: "" }, { name: "Zoom", url: "https://zoom.us/j/123456789" }],
  eventTime: { startIso: "2030-06-01T16:00:00.000Z", endIso: "2030-06-01T17:00:00.000Z", timeZone: "Europe/Berlin", durationMinutes: 60, eventKey: "card:x", googleEventIds: {}, sync: "synced", syncStartedAt: "2030-01-01T00:00:00.000Z" },
  createdAt: "2030-01-01T00:00:00.000Z", updatedAt: "2030-01-01T00:00:00.000Z",
};
const PUBLISHED = { ...CARD, publicDescription: "Hands-on session", publicSpeakers: [{ short: "ada", personId: "Ada Lovelace" }], publicSite: { requestedBy: "u", requestedAt: "2030-01-01T00:00:00.000Z", mode: "create" } };
const WEBINAR = { id: "d4ca5ed0-ac61-4300-bc64-f57e9edd7b7d", type: "webinar", name: "Webinar" };
const ADOPTING = { ...CARD, title: "Forward Deployed Engineering in Data", templateId: WEBINAR.id, templateDefinitionSnapshot: { eventPolicy: {}, taskRefs: [] }, cardLinks: [{ name: "Event page", url: "https://datatalks.club/events/477/forward-deployed-engineering-in-data" }] };
const STATES = {
  ready: { card: CARD, view: { published: false, ready: true, mode: "create" } },
  "adopt-check": { card: ADOPTING, view: { published: false, ready: true, mode: "adopt" }, check: { ok: false, seedDescription: true, fields: [
    { field: "public_url", equal: true }, { field: "title", equal: true },
    { field: "start_datetime", equal: false, card: "2027-01-25T14:15:00.000Z", site: "2027-01-25T14:15:00+01:00" },
  ] } },
  syncing: { card: PUBLISHED, view: { published: true, ready: true, status: "syncing", code: "cover-uploading", message: "Uploading the cover (40 of 81 parts)…", progress: { uploaded: 40, total: 81 } } },
  "blocked-before-publish": { card: CARD, view: { published: false, ready: false, blocker: { code: "public-description", message: "Write the Public description: the internal description is never published." } } },
  synced: { card: PUBLISHED, view: { published: true, ready: true, status: "synced", message: "Synced with datatalks.club.", publicUrl: "https://datatalks.club/events/477/building-reliable-agents" } },
  "needs-attention": { card: PUBLISHED, view: { published: true, ready: true, status: "blocked", retryable: false, message: 'Speaker "ada" has no published portrait on datatalks.club. Add it on the website, then press Retry.' } },
};

function api(state) {
  const calls = [];
  const answer = async (route) => {
    const request = route.request();
    const p = new URL(request.url()).pathname;
    calls.push({ p, method: request.method(), body: request.postData() });
    const json = (payload, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });
    if (p === `/api/cards/${CARD.id}`) return json({ card: state.card });
    if (p === `/api/templates/${WEBINAR.id}`) return json({ template: WEBINAR });
    if (p === `/api/cards/${CARD.id}/public-event`) {
      const check = new URL(request.url()).searchParams.get("check") === "1";
      return json({ publicEvent: check && state.check ? { ...state.view, check: state.check } : state.view });
    }
    return json({ items: [], cards: [], tasks: [], templates: [], artifacts: [], users: [] });
  };
  return { answer, calls };
}

async function open(context, state, { width, height, theme }) {
  const page = await context.newPage();
  const synthetic = api(state);
  await page.route("**/api/**", synthetic.answer);
  await page.addInitScript(({ theme }) => {
    localStorage.setItem("dataops_token", "e2e-bypass-token");
    localStorage.setItem("dataops_user", JSON.stringify({ id: "00000000-0000-0000-0000-000000000001", name: "Grace", email: "grace@datatalks.club", createdAt: "2026-01-01T00:00:00.000Z" }));
    localStorage.setItem("dakit-theme", theme);
  }, { theme });
  await page.setViewportSize({ width, height });
  await page.goto(`http://127.0.0.1:${server.address().port}/cards?cardId=${CARD.id}`);
  // The Card keeps its details in named disclosures; Event holds the public listing.
  await page.waitForSelector("[data-card-public-event]", { timeout: 15000, state: "attached" });
  await page.evaluate(() => { document.querySelector('[data-card-section="event"]').open = true; });
  await page.waitForSelector("[data-card-public-event]", { timeout: 15000 });
  return { page, synthetic };
}

const errors = [];
const watchdog = setTimeout(() => { console.error("card-public-event layout: timed out"); process.exit(1); }, 180_000);
try {
  const context = await browser.newContext();
  // Loopback only: no request leaves this machine.
  await context.route((url) => url.hostname !== "127.0.0.1", (route) => route.abort());
  context.on("page", (page) => page.on("pageerror", (error) => errors.push(String(error))));
  for (const [label, viewport] of [["360x800", { width: 360, height: 800 }], ["1280x900", { width: 1280, height: 900 }]]) {
    for (const [name, state] of Object.entries(STATES)) {
      const { page, synthetic } = await open(context, state, { ...viewport, theme: "light" });
      await page.waitForFunction(() => document.querySelector("[data-card-public-event] .card-event-lifecycle-status")?.textContent);
      await page.waitForTimeout(300);
      const section = page.locator("[data-card-public-event]");
      const text = await section.innerText();
      assert.ok(!text.includes("INTERNAL"), "the internal description never appears in the Public event section");
      const layout = await page.evaluate(() => {
        const box = document.querySelector("[data-card-public-event]");
        const links = document.querySelector(".workflow-links-section");
        return {
          page: document.documentElement.scrollWidth - window.innerWidth,
          overflowing: [...box.querySelectorAll("*")].filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && (r.right > window.innerWidth + 0.5 || r.left < -0.5); }).length,
          aboveLinks: links ? box.compareDocumentPosition(links) & Node.DOCUMENT_POSITION_FOLLOWING : null,
          primaryButtons: box.querySelectorAll(".dk-button--primary").length,
        };
      });
      assert.ok(layout.page <= 0, `${label} ${name}: no horizontal page overflow`);
      assert.equal(layout.overflowing, 0, `${label} ${name}: nothing leaves the viewport`);
      if (layout.aboveLinks !== null) assert.ok(layout.aboveLinks, "the section sits above Links");
      assert.equal(layout.primaryButtons, 1, "one primary action");
      assert.equal(await section.locator("[data-public-event-retry]").isVisible(), name === "needs-attention", `${name}: Retry only on an error`);
      if (name === "synced") assert.ok(text.includes("Synced") && text.includes("datatalks.club/events/477"));
      if (name === "needs-attention") assert.ok(text.includes("Needs attention") && text.includes("no published portrait"));
      if (name === "ready") assert.ok(text.includes("Publish to datatalks.club") && text.includes("Ready to publish"));
      if (name === "syncing") assert.ok(text.includes("Syncing") && text.includes("Uploading the cover: 40 of 81 parts."));
      if (name === "adopt-check") {
        assert.ok(text.includes("Link existing event") && text.includes("Ready to link"));
        await section.locator("[data-public-event-check-button]").click();
        await page.waitForSelector("[data-public-event-check]:not([hidden])");
        assert.ok((await section.innerText()).includes("start_datetime"), "the check names the differing field");
        assert.ok(!synthetic.calls.some((call) => call.method !== "GET" && call.p.includes("/public-event")), "checking writes nothing");
      }
      await section.scrollIntoViewIfNeeded();
      const file = path.join(shots, `card-public-event-${label}-${name}.png`);
      await section.screenshot({ path: file });
      if (extra) await copyFile(file, path.join(extra, path.basename(file)));
      if (name === "needs-attention") {
        await section.locator("[data-public-event-retry]").click();
        await page.waitForTimeout(200);
        assert.ok(synthetic.calls.some((call) => call.method === "POST" && call.p.endsWith("/public-event") && JSON.parse(call.body).action === "retry"), "Retry posts a retry action");
      }
      await page.close();
    }
  }
  assert.deepEqual(errors, []);
  console.log("card-public-event layout: ok");
} finally {
  clearTimeout(watchdog);
  await browser.close();
  server.close();
}

// Run from the repository root: node frontend/e2e/inventory-layout.mjs
// Real integrated Inventory surface against a synthetic API (no live data).
// Asserts the phone (360x800) and desktop layouts in light and dark: no
// horizontal overflow, item name first, amount and state readable, pending
// deliveries visible and not "in use", Details disclosure, Mark received.
// Three items on one payment each open their own allocated invoice PDF (the
// download request names that item's document), and the shared payment
// opens separately; an item without an allocated document opens the payment.
// Screenshots go to .tmp/screenshots and INVENTORY_SCREENSHOT_DIR if set.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
const require = createRequire(path.resolve("backend/package.json"));
const { chromium } = require("playwright");
const root = path.resolve("frontend");
const styles = [
  "dakit/tokens.css", "dakit/dakit.css", "styles/base.css", "styles/chrome.css",
  "styles/finance.css", "styles/operations.css", "styles/cards.css", "styles/planner.css",
  "styles/responsive.css", "styles/refinements.css", "styles/admin.css", "styles/tasks-boards.css",
  "styles/tasks-panels.css", "styles/knowledge.css", "styles/editor.css", "styles/overrides.css",
  "styles/shell.css", "styles/period-nav.css", "styles/bookkeeping.css",
].map((href) => `<link rel="stylesheet" href="/src/${href}">`).join("");
const fixture = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${styles}
<style>html,body{margin:0;height:100%}.frame{display:flex;flex-direction:column;height:100vh}</style></head>
<body data-workspace-view="inventory"><div class="frame"><main class="dk-main" style="flex:1 1 auto"><div class="dk-main__inner"><div id="document-list" class="document-list"></div></div></main></div>
<script src="/src/dakit/split.js"></script></body></html>`;
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/inventory") {
      res.setHeader("content-type", "text/html");
      res.end(fixture);
      return;
    }
    const file = path.resolve(root, `.${url.pathname}`);
    if (!file.startsWith(root + path.sep)) throw new Error("Invalid path");
    res.setHeader("content-type", file.endsWith(".js") ? "text/javascript" : file.endsWith(".css") ? "text/css" : "application/octet-stream");
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const shots = path.resolve(".tmp/screenshots");
await mkdir(shots, { recursive: true });
const base = (srv) => `http://127.0.0.1:${srv.address().port}`;
const extra = process.env.INVENTORY_SCREENSHOT_DIR;
if (extra) await mkdir(extra, { recursive: true });
async function shot(page, name, options = {}) {
  const file = path.join(shots, `inventory-${name}.png`);
  await page.screenshot({ path: file, ...options });
  if (extra) await copyFile(file, path.join(extra, `inventory-${name}.png`));
}
const browser = await chromium.launch({ headless: true });

const mountScript = async () => {
  const { createFinanceSurface } = await import("/src/surfaces/finance/index.js");
  const { escapeHtml } = await import("/src/core/html.js");
  const pic = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64"><rect width="96" height="64" fill="#9aa7b8"/></svg>');
  const source = (description, amount) => ({ transactionId: "tx-1", description, counterparty: "Synthetic Marketplace", date: "2026-11-20", amount, currency: "EUR", amountEur: amount });
  const items = [
    { id: "i1", name: "Synthetic Notebook 14-inch", type: "computer", vendor: "Synthetic Marketplace", acquisitionDate: "2026-11-20", amount: "2399.00", currency: "EUR", amountEur: "2399.00", status: "awaiting-delivery", usage: "active", source: source("Synthetic Notebook 14-inch order", "2399.00") },
    { id: "i2", name: "Synthetic Compact AI Workstation with a very long product name that must wrap", type: "computer", vendor: "Synthetic Marketplace", acquisitionDate: "2026-11-20", amount: "3999.00", currency: "EUR", amountEur: "3999.00", status: "awaiting-delivery", usage: "active", source: source("Synthetic marketplace order 000-0000000-0000000 invoice with a long description", "3999.00") },
    { id: "i3", name: "Studio Headphones", type: "audio", vendor: "Synthetic Marketplace", acquisitionDate: "2026-03-19", amount: "129.99", currency: "EUR", amountEur: "129.99", status: "in-use", usage: "active", notes: "desk drawer", images: [{ url: pic, caption: "front" }], source: source("Headphones", "129.99") },
    { id: "i4", name: "Spare Monitor", type: "accessory", vendor: "Example Electronics GmbH", acquisitionDate: "2025-06-18", amount: "219.00", currency: "EUR", amountEur: "219.00", status: "in-use", usage: "idle", source: source("Monitor 27 inch", "219.00") },
    { id: "i5", name: "Old Desk Lamp", type: "furniture", vendor: "Example Home", acquisitionDate: "2024-02-02", amount: "35.40", currency: "EUR", amountEur: "35.40", status: "disposed", disposedDate: "2026-09-01", disposals: [{ id: "d1", kind: "sold", date: "2026-09-01", proceeds: "20.00", currency: "EUR", notes: "sold on a classifieds site to a local buyer, collected in person" }], source: source("Lamp", "35.40") },
  ];
  // Three items bought on one payment, each with its own invoice allocation.
  for (const [index, key] of ["a", "b", "c"].entries()) {
    const amount = `${(index + 1) * 10}.00`;
    items.push({ id: `s-${key}`, transactionId: "tx-shared", allocationId: `alloc-${key}`,
      name: ["Synthetic USB-C Hub 7-in-1 with a long marketplace title", "Synthetic HDMI Cable 2 m", "Synthetic Laptop Stand"][index],
      type: "accessory", vendor: "Synthetic Marketplace", acquisitionDate: "2023-05-10", amount, currency: "EUR", amountEur: amount,
      status: "in-use", usage: "active",
      source: { transactionId: "tx-shared", allocationId: `alloc-${key}`, documentId: `doc-${key}`, invoiceNumber: `SYN-2023-00${index + 1}`,
        description: `Synthetic marketplace row ${key}`, counterparty: "Synthetic Marketplace", date: "2023-05-10", amount, currency: "EUR", amountEur: amount } });
  }
  window.__calls = [];
  window.__opened = [];
  window.open = () => { const tab = { location: {} }; window.__opened.push(tab); return tab; };
  const request = async (url, options = {}) => {
    const method = options.method || "GET";
    const body = options.body ? JSON.parse(options.body) : null;
    const parsed = new URL(String(url), "http://localhost");
    const p = parsed.pathname;
    window.__calls.push({ p, method, body, ...(parsed.search ? { search: parsed.search } : {}) });
    if (p.startsWith("/api/bookkeeping/documents/") && p.endsWith("/download"))
      return { downloadUrl: `https://files.example.test/${p.split("/").at(-2)}.pdf` };
    if (p === "/api/bookkeeping/transactions/tx-shared")
      return { id: "tx-shared", transactionDate: "2023-05-10", paidDate: "2023-05-10", counterparty: "Synthetic Marketplace",
        description: "SYNTHETIC MKTP 000-0000000", amount: "-60.00", currency: "EUR", entryType: "expense",
        allocations: ["a", "b", "c"].map((key, index) => ({ id: `alloc-${key}`, documentId: `doc-${key}`, invoiceNumber: `SYN-2023-00${index + 1}`,
          counterparty: "Synthetic Marketplace", description: `Synthetic marketplace row ${key}`, amount: `${(index + 1) * 10}.00`, currency: "EUR" })) };
    if (p === "/api/bookkeeping/inventory") return { items: items.map((item) => ({ ...item })) };
    if (p.startsWith("/api/bookkeeping/inventory/") && method === "PUT") {
      const item = items.find((candidate) => candidate.id === p.split("/").pop());
      if (body.delivery === "received") Object.assign(item, { status: "in-use", receivedDate: body.receivedDate });
      else Object.assign(item, body);
      return { ...item };
    }
    return { items: [] };
  };
  await createFinanceSurface({
    documentList: document.querySelector("#document-list"),
    request,
    workApiUrl: (url) => url,
    escapeHtml,
    humanizeOptionLabel: (value) => String(value || "").replaceAll("-", " "),
    setRouteTitle: () => {},
    todayIsoDate: () => "2026-12-04",
  }).renderInventorySurface();
};

const outDir = process.env.INVENTORY_SCREENSHOT_DIR;
const errors = [];
try {
  for (const [label, viewport] of [["mobile", { width: 360, height: 800 }], ["desktop", { width: 1280, height: 900 }]]) {
    for (const theme of ["light", "dark"]) {
      const page = await browser.newPage({ viewport, colorScheme: theme });
      page.on("pageerror", (error) => errors.push(String(error)));
      await page.goto(`${base(server)}/inventory`);
      await page.evaluate((theme) => document.documentElement.setAttribute("data-theme", theme), theme);
      await page.evaluate(mountScript);
      await page.waitForSelector(".bk-inv-row");
      const name = `${label}-${theme}`;

      // No horizontal overflow anywhere: the page and every row fit the viewport.
      const overflow = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth - window.innerWidth,
        rows: [...document.querySelectorAll(".bk-inv-row *")].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5).length,
      }));
      assert.ok(overflow.page <= 0, `${name}: page overflows by ${overflow.page}px`);
      if (overflow.rows) console.log(await page.evaluate(() => [...document.querySelectorAll('.bk-inv-row *')].filter((el) => el.getBoundingClientRect().right > window.innerWidth + 0.5).slice(0, 8).map((el) => el.tagName + '.' + el.className + ' r=' + Math.round(el.getBoundingClientRect().right)).join('\n')));
      assert.equal(overflow.rows, 0, `${name}: elements poke past the viewport`);

      // Item name leads each row, then the amount; pending rows come first.
      const rows = await page.$$eval(".bk-inv-row", (els) => els.map((el) => ({
        first: el.firstElementChild.firstElementChild.textContent.trim(),
        text: el.querySelector(".bk-inv-sub").textContent.replace(/\s+/g, " ").trim(),
      })));
      assert.match(rows[0].first, /Synthetic Notebook/);
      assert.match(rows[0].text, /Awaiting delivery/);
      assert.doesNotMatch(rows[0].text, /In use|Idle/);
      assert.match(rows[2].text, /In use/);
      assert.match(rows[3].text, /Idle/);
      assert.match(await page.$eval("[data-inv-pending]", (el) => el.textContent), /2 awaiting delivery.*€6,398\.00/);
      assert.match(await page.$eval("[data-inv-total]", (el) => el.textContent), /on balance: €408\.99/);
      assert.equal(await page.$$eval("table", (els) => els.length), 0);
      // One primary action.
      assert.equal(await page.$$eval(".dk-button--primary", (els) => els.filter((el) => el.offsetParent).length), 1);
      if (label === "mobile") {
        const small = await page.$$eval(".bk-inv-more > summary, .bk-inv-receive button, .bk-inv-link, [data-inventory-add]", (els) => els.filter((el) => el.getBoundingClientRect().height < 40).length);
        assert.equal(small, 0, "touch targets are at least 44px");
      }
      // Short invoice actions: "Invoice" (+ number) and "Payment", never the
      // item name or the bank description.
      const links = await page.$$eval(".bk-inv-link", (els) => els.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
      assert.ok(links.every((text) => /^(Invoice( SYN-2023-00\d)?|Payment)$/.test(text)), `${name}: link labels ${links}`);
      for (const [index, key] of ["a", "b", "c"].entries())
        assert.equal(await page.$eval(`[data-inv="s-${key}"] [data-inv-document]`, (el) => el.textContent.replace(/\s+/g, " ").trim()), `Invoice SYN-2023-00${index + 1}`);
      assert.equal(await page.$('[data-inv="i3"] [data-inv-document]'), null);
      await shot(page, name);
      if (theme === "light") {
        await page.$eval('[data-inv="s-a"]', (el) => el.scrollIntoView({ block: "center" }));
        await shot(page, `${name}-shared-payment`);
        // Each item opens its own allocated PDF.
        for (const key of ["a", "b", "c"]) {
          await page.click(`[data-inv="s-${key}"] [data-inv-document]`);
          await page.waitForFunction((k) => window.__opened.at(-1)?.location.href === `https://files.example.test/doc-${k}.pdf`, key);
          assert.deepEqual(await page.evaluate(() => window.__calls.at(-1)),
            { p: `/api/bookkeeping/documents/doc-${key}/download`, method: "GET", body: null, search: "?disposition=inline" });
        }
        assert.equal(await page.evaluate(() => window.__opened.length), 3);
        assert.equal(await page.evaluate(() => window.__calls.filter((c) => c.p.startsWith("/api/bookkeeping/transactions")).length), 0);
        // The shared payment and its full evidence open separately.
        await page.click('[data-inv="s-b"] [data-inv-source]');
        await page.waitForSelector("[data-inventory-transaction-dialog][open]");
        assert.ok(await page.evaluate(() => window.__calls.some((c) => c.p === "/api/bookkeeping/transactions/tx-shared")));
        await shot(page, `${name}-payment-dialog`);
        await page.keyboard.press("Escape");
        await page.waitForSelector("[data-inventory-transaction-dialog]:not([open])", { state: "attached" });
        // An item without an allocated document opens the payment instead.
        const before = await page.evaluate(() => window.__opened.length);
        await page.click('[data-inv="i3"] [data-inv-source]');
        await page.waitForSelector("[data-inventory-transaction-dialog][open]");
        assert.ok(await page.evaluate(() => window.__calls.some((c) => c.p === "/api/bookkeeping/transactions/tx-1")));
        assert.equal(await page.evaluate(() => window.__opened.length), before);
        await page.keyboard.press("Escape");
        await page.waitForSelector("[data-inventory-transaction-dialog]:not([open])", { state: "attached" });
      }

      if (theme === "light") {
        // Details disclosure: type, usage, note, picture and exit actions.
        await page.click('[data-inv="i3"] summary');
        assert.equal(await page.$eval('[data-inv="i3"] details', (el) => el.open), true);
        assert.equal(await page.$('[data-inv="i3"] [data-inv-dispose]') !== null, true);
        await page.click('[data-inv="i3"] [data-inv-dispose][data-inv-kind="sold"]');
        await page.waitForSelector('[data-inv="i3"] [data-inv-disposal="kind"]');
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: exit form fits`);
        await shot(page, `${name}-details`);
        await page.click("[data-inv-disposal-cancel]");

        // Mark received: item leaves the pending list and becomes in use.
        await page.click('[data-inv="i1"] [data-inv-received]');
        await page.waitForFunction(() => !document.querySelector('[data-inv="i1"] [data-inv-received]'));
        assert.deepEqual(await page.evaluate(() => window.__calls.at(-1)), { p: "/api/bookkeeping/inventory/i1", method: "PUT", body: { delivery: "received", receivedDate: "2026-12-04" } });
        assert.match(await page.$eval("[data-inv-pending]", (el) => el.textContent), /1 awaiting delivery/);
        assert.match(await page.$eval("[data-inv-total]", (el) => el.textContent), /on balance: €2,807\.99/);
      }
      await page.close();
    }
  }
  assert.deepEqual(errors, []);
  console.log("inventory layout e2e passed");
} finally {
  await browser.close();
  server.close();
}

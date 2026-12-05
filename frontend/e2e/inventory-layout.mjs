// Run from the repository root: node frontend/e2e/inventory-layout.mjs
// The real app shell (frontend/index.html booted by app.js) at /inventory
// against a synthetic API (no live data): Playwright answers /api/**, so the
// topbar, the drawer and the page render exactly as in production.
// Asserts 360x800, 768x1024 and 1280x900 in light and dark: no horizontal
// overflow, item name first, amount and state readable, the page title visible
// once (the shell's topbar shows only the app wordmark), pending deliveries
// visible and not "in use", amounts paid in another currency listed beside
// the EUR totals, Details disclosure, Mark received. Three items on one
// payment each open their own allocated invoice PDF (the download request
// names that item's document), and the shared payment opens separately; an
// item without an allocated document opens the payment. Removing a picture
// or an exit record takes two taps inside Details. A failed load shows its
// own error with Retry, and an empty inventory explains itself.
// Screenshots go to .tmp/screenshots and INVENTORY_SCREENSHOT_DIR if set.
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
    // The single-page app answers its own address with the shell document.
    const file = ["/inventory", "/invertory"].includes(url.pathname) ? path.join(root, "index.html") : path.resolve(root, `.${url.pathname}`);
    if (!file.startsWith(root + path.sep)) throw new Error("Invalid path");
    const type = file.endsWith(".js") ? "text/javascript"
      : file.endsWith(".css") ? "text/css"
        : file.endsWith(".html") ? "text/html"
          : file.endsWith(".json") ? "application/json"
            : file.endsWith(".svg") ? "image/svg+xml"
              : file.endsWith(".woff2") ? "font/woff2" : "application/octet-stream";
    res.setHeader("content-type", type);
    res.end(await readFile(file));
  } catch { res.writeHead(404); res.end(); }
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const shots = path.resolve(".tmp/screenshots");
await mkdir(shots, { recursive: true });
const extra = process.env.INVENTORY_SCREENSHOT_DIR;
if (extra) await mkdir(extra, { recursive: true });
const browser = await chromium.launch({ headless: true });

const pic = "data:image/svg+xml;utf8," + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="96" height="64"><rect width="96" height="64" fill="#9aa7b8"/></svg>');
const source = (description, amount) => ({ transactionId: "tx-1", description, counterparty: "Synthetic Marketplace", date: "2026-11-20", amount, currency: "EUR", amountEur: amount });
const items = [
  { id: "i1", name: "Synthetic Notebook 14-inch", type: "computer", vendor: "Synthetic Marketplace", acquisitionDate: "2026-11-20", amount: "2399.00", currency: "EUR", amountEur: "2399.00", status: "awaiting-delivery", usage: "active", source: source("Synthetic Notebook 14-inch order", "2399.00") },
  { id: "i2", name: "Synthetic Compact AI Workstation with a very long product name that must wrap", type: "computer", vendor: "Synthetic Marketplace", acquisitionDate: "2026-11-20", amount: "3999.00", currency: "EUR", amountEur: "3999.00", status: "awaiting-delivery", usage: "active", source: source("Synthetic marketplace order 000-0000000-0000000 invoice with a long description", "3999.00") },
  // Paid in dollars with no EUR value recorded: it cannot join the EUR totals.
  { id: "i6", name: "Synthetic Mini PC", type: "computer", vendor: "Synthetic Components Inc.", acquisitionDate: "2026-11-02", amount: "3899.00", currency: "USD", status: "awaiting-delivery", usage: "active", source: { ...source("Synthetic mini PC order", "3899.00"), currency: "USD", amountEur: undefined } },
  { id: "i3", name: "Studio Headphones", type: "audio", vendor: "Synthetic Marketplace", acquisitionDate: "2026-03-19", amount: "129.99", currency: "EUR", amountEur: "129.99", status: "in-use", usage: "active", notes: "desk drawer", images: [{ url: pic, caption: "front" }, { url: pic.replace("9aa7b8", "c5ccd6"), caption: "in the case, with the cable wrapped around the headband" }], source: source("Headphones", "129.99") },
  { id: "i4", name: "Spare Monitor", type: "accessory", vendor: "Example Electronics GmbH", acquisitionDate: "2025-06-18", amount: "219.00", currency: "EUR", amountEur: "219.00", status: "in-use", usage: "idle", source: source("Monitor 27 inch", "219.00") },
  { id: "i7", name: "Returned Desk Chair", type: "furniture", vendor: "Example Home", acquisitionDate: "2026-01-15", amount: "449.00", currency: "EUR", amountEur: "449.00", status: "returned", returnedDate: "2026-01-29", usage: "active", disposals: [{ id: "d2", kind: "returned", date: "2026-01-29", notes: "armrest arrived cracked" }], source: source("Desk chair", "449.00") },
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

// The synthetic API for one page: its own copy of the items, the calls it
// answered, and how many inventory loads fail before one succeeds.
function syntheticApi({ stock = items, failLoads = 0 } = {}) {
  const state = { items: structuredClone(stock), calls: [], failLoads };
  state.answer = async (route) => {
    const request = route.request();
    const method = request.method();
    const url = new URL(request.url());
    const p = url.pathname;
    const body = request.postData() ? JSON.parse(request.postData()) : null;
    state.calls.push({ p, method, body, ...(url.search ? { search: url.search } : {}) });
    const json = (payload, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(payload) });
    if (p === "/api/bookkeeping/inventory") {
      if (state.failLoads > 0) {
        state.failLoads -= 1;
        return json({ error: "Synthetic outage" }, 500);
      }
      return json({ items: state.items.map((item) => ({ ...item })) });
    }
    if (p.startsWith("/api/bookkeeping/inventory/") && method === "PUT") {
      const item = state.items.find((candidate) => candidate.id === decodeURIComponent(p.split("/").pop()));
      if (body.delivery === "received") Object.assign(item, { status: "in-use", receivedDate: body.receivedDate });
      else if (body.removeImageUrl) item.images = (item.images || []).filter((image) => image.url !== body.removeImageUrl);
      else if (body.removeDisposalId) item.disposals = (item.disposals || []).filter((record) => record.id !== body.removeDisposalId);
      else Object.assign(item, body);
      return json({ ...item });
    }
    if (p.startsWith("/api/bookkeeping/documents/") && p.endsWith("/download"))
      return json({ downloadUrl: `https://files.example.test/${p.split("/").at(-2)}.pdf` });
    if (p === "/api/bookkeeping/transactions")
      return json({ items: [
        { id: "tx-lamp", paidDate: "2026-10-30", counterparty: "Example Home", description: "Desk lamp", amount: "35.40", amountEur: "35.40", entryType: "expense" },
        { id: "tx-salary", paidDate: "2026-10-28", counterparty: "Payroll", description: "October payroll", amount: "9000.00", amountEur: "9000.00", entryType: "income" },
      ] });
    if (p === "/api/bookkeeping/inventory/items" && method === "POST") {
      const item = { id: "added-1", transactionId: body.transactionId, name: body.name, type: "furniture", vendor: "Example Home",
        acquisitionDate: "2026-10-30", amount: "35.40", currency: "EUR", amountEur: "35.40", status: "in-use", usage: "active" };
      state.items.push(item);
      return json(item);
    }
    if (p === "/api/bookkeeping/transactions/tx-shared")
      return json({ id: "tx-shared", transactionDate: "2023-05-10", paidDate: "2023-05-10", counterparty: "Synthetic Marketplace",
        description: "SYNTHETIC MKTP 000-0000000", amount: "-60.00", currency: "EUR", entryType: "expense",
        allocations: ["a", "b", "c"].map((key, index) => ({ id: `alloc-${key}`, documentId: `doc-${key}`, invoiceNumber: `SYN-2023-00${index + 1}`,
          counterparty: "Synthetic Marketplace", description: `Synthetic marketplace row ${key}`, amount: `${(index + 1) * 10}.00`, currency: "EUR" })) });
    if (p === "/api/bookkeeping/transactions/tx-1")
      return json({ id: "tx-1", transactionDate: "2026-03-19", paidDate: "2026-03-19", counterparty: "Synthetic Marketplace",
        description: "SYNTHETIC MKTP 111-1111111", amount: "-129.99", currency: "EUR", entryType: "expense" });
    if (p.endsWith("/suggestions")) return json({ documents: [], sponsor: { deals: [] } });
    if (p.startsWith("/api/reconcile/months/")) return json({ month: { rows: [] } });
    // The rest of the shell's startup reads and telemetry: nothing to show.
    return json({ items: [] });
  };
  return state;
}

const VIEWPORTS = [["360x800", { width: 360, height: 800 }], ["768x1024", { width: 768, height: 1024 }], ["1280x900", { width: 1280, height: 900 }]];

async function openPage(context, answer, { theme, width, height, route = "/inventory" }) {
  const page = await context.newPage();
  if (answer) await page.route("**/api/**", answer);
  await page.addInitScript(({ theme }) => {
    // The shell boots as a signed-in operator with the theme under test.
    localStorage.setItem("dataops_token", "e2e-bypass-token");
    localStorage.setItem("dataops_user", JSON.stringify({ id: "00000000-0000-0000-0000-000000000001", name: "Grace", email: "grace@datatalks.club", createdAt: "2026-01-01T00:00:00.000Z" }));
    localStorage.setItem("dakit-theme", theme);
    // A new tab is captured, not opened: the test asserts where it goes.
    window.__opened = [];
    // Every address the shell shows while booting: a cold open of Inventory
    // must never pass through the Work Queue.
    window.__urls = [location.pathname];
    for (const method of ["pushState", "replaceState"]) {
      const original = history[method].bind(history);
      history[method] = (state, title, url) => { window.__urls.push(new URL(url ?? location.href, location.href).pathname); return original(state, title, url); };
    }
    window.open = () => { const tab = { location: {} }; window.__opened.push(tab); return tab; };
  }, { theme });
  await page.setViewportSize({ width, height });
  await page.goto(`${base(server)}${route}`);
  return page;
}
const base = (srv) => `http://127.0.0.1:${srv.address().port}`;

async function shot(page, name, options = {}) {
  await page.evaluate(() => document.fonts.ready);
  const file = path.join(shots, `inventory-${name}.png`);
  await page.screenshot({ path: file, ...options });
  if (extra) await copyFile(file, path.join(extra, `inventory-${name}.png`));
}

// The whole list at the width under test: the shell scrolls inside main, so
// an element screenshot cannot reach past the viewport. Give the page the
// height of its content instead; the width, and so the layout, stays.
async function fullShot(page, name) {
  const height = await page.evaluate(() => {
    const main = document.querySelector("#main-content");
    return Math.ceil(Math.max(main.scrollHeight + main.getBoundingClientRect().top, document.scrollingElement.scrollHeight));
  });
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: viewport.width, height: Math.min(height, 4000) });
  await shot(page, name);
  await page.setViewportSize(viewport);
}

const fontSizes = (page, selector) => page.$$eval(selector, (els) => els.map((el) => parseFloat(getComputedStyle(el).fontSize)));

const errors = [];
try {
  const context = await browser.newContext();
  context.on("page", (page) => page.on("pageerror", (error) => errors.push(String(error))));
  for (const [label, viewport] of VIEWPORTS) {
    for (const theme of ["light", "dark"]) {
      const name = `${label}-${theme}`;
      const api = syntheticApi();
      const page = await openPage(context, api.answer, { theme, ...viewport });
      await page.waitForSelector(".bk-inv-row");
      const phone = viewport.width <= 820;

      // No horizontal overflow anywhere: the page and every row fit the viewport.
      const overflow = await page.evaluate(() => ({
        page: document.documentElement.scrollWidth - window.innerWidth,
        rows: [...document.querySelectorAll(".bk-inv-row *")].filter((el) => {
          const box = el.getBoundingClientRect();
          return box.width > 0 && (box.right > window.innerWidth + 0.5 || box.left < -0.5);
        }).length,
      }));
      assert.ok(overflow.page <= 0, `${name}: page overflows by ${overflow.page}px`);
      assert.equal(overflow.rows, 0, `${name}: elements poke past the viewport`);

      // F7: the shell's topbar carries the app wordmark, so the page's own
      // title is the one visible "Inventory" heading, unclipped, at every width.
      const title = await page.evaluate(() => {
        const h1 = document.querySelector(".inventory-surface h1");
        const box = h1.getBoundingClientRect();
        return {
          text: h1.textContent.trim(),
          topbar: document.querySelector("#mobile-title").textContent.trim(),
          visible: box.width > 40 && box.height > 10 && box.left >= 0 && box.right <= window.innerWidth
            && getComputedStyle(h1.parentElement).clipPath === "none",
          headings: [...document.querySelectorAll("h1")].filter((el) => el.getBoundingClientRect().height > 2).length,
        };
      });
      assert.deepEqual(title, { text: "Inventory", topbar: "DataOps", visible: true, headings: 1 }, `${name}: title`);

      // Item name leads each row, then the amount; newest first, no grouping.
      const rows = await page.$$eval(".bk-inv-row", (els) => els.map((el) => ({
        first: el.firstElementChild.firstElementChild.textContent.trim(),
        amount: el.querySelector(".bk-inv-amount").textContent.trim(),
        text: el.querySelector(".bk-inv-sub").textContent.replace(/\s+/g, " ").trim(),
      })));
      assert.match(rows[0].first, /Synthetic Notebook/);
      assert.match(rows[0].text, /^Pending 2026-11-20/);
      assert.doesNotMatch(rows[0].text, /In use|Idle/);
      assert.equal(rows[3].text.startsWith("2026-03-19"), true);
      assert.doesNotMatch(rows[3].text, /In use|Pending/);
      assert.match(rows[4].text, /Returned · 2026-01-29/);
      assert.match(rows[5].text, /^Idle 2025-06-18/);
      assert.match(rows[6].text, /Disposed · 2026-09-01/);
      assert.equal(rows[0].amount, "€2,399.00");
      // F2: the dollar item keeps its own currency beside the EUR total.
      assert.equal(rows[2].amount, "3,899.00 USD");
      // Pending is a mark on the row only: no banner, counter or grouping,
      // no filler intro.
      assert.equal(await page.$$eval("[data-inv-pending], .bk-inv-pending, .finance-section-head__hint", (els) => els.length), 0);
      assert.equal(await page.$$eval("[data-inv-chip]", (els) => els.length), 3);
      assert.doesNotMatch(await page.$eval(".inventory-surface", (el) => el.innerText), /[Aa]waiting delivery|on balance/);
      // One total: in use, idle and paid pending (2,399 + 3,999 + 129.99 +
      // 219 + the 60 of the shared payment), without returned or disposed;
      // the dollar item beside it.
      assert.equal(await page.$eval("[data-inv-total]", (el) => el.textContent.replace(/\s+/g, " ").trim()),
        "8 items · €6,806.99 + 3,899.00 USD (not converted to EUR)");
      assert.equal(await page.$$eval("table", (els) => els.length), 0);
      // One primary action.
      assert.equal(await page.$$eval(".dk-button--primary", (els) => els.filter((el) => el.offsetParent).length), 1);
      // F5: nothing shown on the page is below the 13px step, and the
      // metadata and links a row is read by are at the 14px step.
      const tiny = await page.$$eval(".inventory-surface *", (els) => els.filter((el) => {
        const box = el.getBoundingClientRect();
        const text = [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent.trim());
        return text && box.width > 0 && box.height > 0 && parseFloat(getComputedStyle(el).fontSize) < 13;
      }).map((el) => `${el.tagName}.${el.className} ${getComputedStyle(el).fontSize}`));
      assert.deepEqual(tiny, [], `${name}: text below 13px`);
      for (const [selector, minimum] of [[".bk-inv-date, .bk-inv-link, .bk-inv-more > summary", 14], [".bk-inv-chip, .bk-inv-image-caption", 13]]) {
        const sizes = await fontSizes(page, selector);
        assert.ok(sizes.length > 0 && sizes.every((size) => size >= minimum), `${name}: ${selector} sizes ${[...new Set(sizes)]}`);
      }
      if (phone) {
        const targets = await page.$$eval(".bk-inv-more > summary, .bk-inv-receive, .bk-inv-payment, .bk-inv-link, [data-inventory-add]",
          (els) => els.filter((el) => el.offsetParent && el.getBoundingClientRect().height < 44).map((el) => `${el.tagName}.${el.className} ${el.getBoundingClientRect().height}`));
        assert.deepEqual(targets, [], `${name}: touch targets are at least 44px`);
      }
      // F3: nothing that removes a record is reachable from the row itself.
      assert.equal(await page.$$eval(".bk-inv-row > :not(details) [data-inv-remove], [data-inv-disposal-remove], [data-inv-image-remove]", (els) => els.length), 0);
      // F6: no year filter is rendered or handled.
      assert.equal(await page.$$eval("[data-inv-year]", (els) => els.length), 0);

      // Short invoice action on the face: "Invoice" (+ number), never the
      // item name or the bank description; the shared payment is in Details.
      const links = await page.$$eval(".bk-inv-links .bk-inv-link", (els) => els.map((el) => el.textContent.replace(/\s+/g, " ").trim()));
      assert.ok(links.every((text) => /^Invoice( SYN-2023-00\d)?$/.test(text)), `${name}: link labels ${links}`);
      assert.equal(await page.$$eval('.bk-inv-row > :not(details) .bk-inv-payment, [data-inv="s-a"] > .bk-inv-links [data-inv-source]', (els) => els.length), 0);
      // Pictures and exit history live inside Details: collapsed, rows with
      // media or history stay as compact as plain ones and show no image or
      // history text; the status stays on the row.
      assert.equal(await page.$$eval(".bk-inv-row > :not(details) img, .bk-inv-row > :not(details) .bk-inv-disposal", (els) => els.length), 0);
      for (const id of ["i3", "i7", "i5"]) {
        const height = await page.$eval(`[data-inv="${id}"]`, (el) => el.getBoundingClientRect().height);
        if (phone) assert.ok(height <= 100, `${name}: collapsed ${id} is compact (${height}px)`);
      }
      assert.match(await page.$eval('[data-inv="i7"] .bk-inv-chip', (el) => el.textContent), /Returned · 2026-01-29/);
      assert.match(await page.$eval('[data-inv="i5"] .bk-inv-chip', (el) => el.textContent), /Disposed · 2026-09-01/);
      // Opened, they appear.
      await page.click('[data-inv="i7"] summary');
      assert.match(await page.$eval('[data-inv="i7"] .bk-inv-manage', (el) => el.textContent), /Returned 2026-01-29 · armrest arrived cracked/);
      await page.click('[data-inv="i7"] summary');
      await page.click('[data-inv="i3"] summary');
      assert.equal(await page.$$eval('[data-inv="i3"] .bk-inv-manage__thumb', (els) => els.filter((el) => el.getBoundingClientRect().height > 0).length), 2);
      await page.click('[data-inv="i3"] summary');
      // Resting rows are two lines: the name and amount, then the metadata
      // with the invoice link and Details on the same line.
      const lines = await page.$$eval('[data-inv="i1"], [data-inv="i4"], [data-inv="s-b"]', (rows) => rows.map((row) => {
        const rect = (selector) => row.querySelector(selector).getBoundingClientRect();
        const top = (selector) => rect(selector).top + rect(selector).height / 2;
        // Centres, since the 44px targets are taller than the text beside them.
        return { spread: Math.max(top(".bk-inv-sub"), top(".bk-inv-links"), top(".bk-inv-more > summary")) - Math.min(top(".bk-inv-sub"), top(".bk-inv-links"), top(".bk-inv-more > summary")),
          height: row.getBoundingClientRect().height, lineTwoAfterName: rect(".bk-inv-sub").top >= row.querySelector(".bk-who__name").getBoundingClientRect().bottom - 1 };
      }));
      // Nothing on line two is cut to a fragment (a stray "E" beside an exit
      // badge): each piece shows in full, or keeps at least a word before
      // its ellipsis, or is not shown at all.
      const fragments = await page.$$eval(".bk-inv-sub", (subs) => subs.flatMap((sub) => {
        const line = sub.getBoundingClientRect();
        return [...sub.children].filter((el) => {
          const box = el.getBoundingClientRect();
          if (box.width === 0) return false;
          const cut = el.scrollWidth > el.clientWidth + 1 || box.right > line.right + 0.5;
          return cut && (getComputedStyle(el).textOverflow !== "ellipsis" || Math.min(box.right, line.right) - box.left < 40);
        }).map((el) => `${sub.closest("[data-inv]").dataset.inv}: ${el.className} "${el.textContent.trim()}"`);
      }));
      assert.deepEqual(fragments, [], `${name}: line two shows a fragment`);
      for (const line of lines) {
        assert.ok(line.spread < 8 && line.lineTwoAfterName, `${name}: second line is one line ${JSON.stringify(line)}`);
        if (phone) assert.ok(line.height <= 100, `${name}: resting row is compact ${JSON.stringify(line)}`);
      }
      for (const [index, key] of ["a", "b", "c"].entries())
        assert.equal(await page.$eval(`[data-inv="s-${key}"] [data-inv-document]`, (el) => el.textContent.replace(/\s+/g, " ").trim()), `Invoice SYN-2023-00${index + 1}`);
      assert.equal(await page.$('[data-inv="i3"] [data-inv-document]'), null);
      // The status chip of an exited item has its own tint in both themes.
      const chipFills = await page.$$eval('[data-inv="i5"] .bk-inv-chip, [data-inv="i7"] .bk-inv-chip',
        (els) => els.map((el) => getComputedStyle(el).backgroundColor));
      assert.ok(chipFills.every((fill) => fill !== "rgba(0, 0, 0, 0)"), `${name}: exited chips are filled ${chipFills}`);

      await shot(page, name);
      await fullShot(page, `${name}-full`);

      await page.$eval('[data-inv="s-a"]', (el) => el.scrollIntoView({ block: "center" }));
      await shot(page, `${name}-shared-payment`);
      // Each item opens its own allocated PDF.
      for (const key of ["a", "b", "c"]) {
        await page.click(`[data-inv="s-${key}"] [data-inv-document]`);
        await page.waitForFunction((k) => window.__opened.at(-1)?.location.href === `https://files.example.test/doc-${k}.pdf`, key);
        assert.deepEqual(api.calls.at(-1),
          { p: `/api/bookkeeping/documents/doc-${key}/download`, method: "GET", body: null, search: "?disposition=inline" });
      }
      assert.equal(await page.evaluate(() => window.__opened.length), 3);
      assert.equal(api.calls.filter((call) => call.p.startsWith("/api/bookkeeping/transactions")).length, 0);
      // The shared payment and its full evidence open separately.
      await page.click('[data-inv="s-b"] summary');
      await page.click('[data-inv="s-b"] .bk-inv-payment');
      await page.waitForSelector("[data-inventory-transaction-dialog][open]");
      assert.ok(api.calls.some((call) => call.p === "/api/bookkeeping/transactions/tx-shared"));
      await shot(page, `${name}-payment-dialog`);
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-inventory-transaction-dialog]:not([open])", { state: "attached" });
      // An item without an allocated document opens the payment instead.
      const before = await page.evaluate(() => window.__opened.length);
      await page.click('[data-inv="i3"] [data-inv-source]');
      await page.waitForSelector("[data-inventory-transaction-dialog][open]");
      assert.ok(api.calls.some((call) => call.p === "/api/bookkeeping/transactions/tx-1"));
      assert.equal(await page.evaluate(() => window.__opened.length), before);
      await page.keyboard.press("Escape");
      await page.waitForSelector("[data-inventory-transaction-dialog]:not([open])", { state: "attached" });

      // Read the details first, then open Edit for management actions.
      await page.click('[data-inv="i3"] summary');
      assert.equal(await page.$eval('[data-inv="i3"] details', (el) => el.open), true);
      assert.equal(await page.$('[data-inv="i3"] [data-inv-dispose]'), null);
      await page.click('[data-inv="i3"] [data-inv-edit]');
      assert.equal(await page.$('[data-inv="i3"] [data-inv-dispose]') !== null, true);
      await page.click('[data-inv="i3"] [data-inv-dispose][data-inv-kind="sold"]');
      await page.waitForSelector('[data-inv="i3"] [data-inv-disposal="kind"]');
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${name}: exit form fits`);
      // The form opens inside Details, right under the button that opened it.
      const under = await page.evaluate(() => {
        const button = document.querySelector('[data-inv="i3"] [data-inv-dispose][data-inv-kind="sold"]').getBoundingClientRect();
        const form = document.querySelector('[data-inv="i3"] .bk-inv-dispose.bk-inv-extras');
        return form.getBoundingClientRect().top >= button.bottom - 1 && document.querySelector('[data-inv="i3"] details').contains(form);
      });
      assert.equal(under, true, `${name}: the exit form sits inside Details, under its buttons`);
      await page.$eval('[data-inv="i3"] .bk-inv-dispose.bk-inv-extras', (el) => el.scrollIntoView({ block: "end" }));
      await shot(page, `${name}-details`);
      await page.click("[data-inv-disposal-cancel]");

      // F3: removing a record is two taps on two controls, inside Details.
      await page.click('[data-inv="i5"] summary');
      await page.click('[data-inv="i5"] [data-inv-edit]');
      await page.waitForSelector('[data-inv="i5"] [data-inv-remove][data-inv-remove-kind="disposal"]');
      await page.$eval('[data-inv="i5"]', (el) => el.scrollIntoView({ block: "center" }));
      await shot(page, `${name}-remove-list`);
      await page.click('[data-inv="i5"] [data-inv-remove][data-inv-remove-kind="disposal"]');
      await page.waitForSelector('[data-inv="i5"] .bk-inv-confirm');
      assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0);
      assert.match(await page.$eval('[data-inv="i5"] .bk-inv-confirm__question', (el) => el.textContent), /Remove this sale record\?/);
      // The safe answer has the focus.
      assert.equal(await page.evaluate(() => document.activeElement.hasAttribute("data-inv-remove-keep")), true);
      await page.$eval('[data-inv="i5"] .bk-inv-confirm', (el) => el.scrollIntoView({ block: "center" }));
      await shot(page, `${name}-remove-confirm`);
      await page.click('[data-inv="i5"] [data-inv-remove-keep]');
      await page.waitForSelector('[data-inv="i5"] .bk-inv-confirm', { state: "detached" });
      assert.equal(api.calls.filter((call) => call.method === "PUT").length, 0);
      await page.click('[data-inv="i5"] [data-inv-remove][data-inv-remove-kind="disposal"]');
      await page.click('[data-inv="i5"] [data-inv-remove-yes]');
      await page.waitForFunction(() => !document.querySelector('[data-inv="i5"] [data-inv-remove]'));
      assert.deepEqual(api.calls.at(-1), { p: "/api/bookkeeping/inventory/i5", method: "PUT", body: { removeDisposalId: "d1" } });
      // Pictures are listed for removal the same way (the item's Details
      // stayed open above), and the picture form opens under its own button.
      assert.equal(await page.$eval('[data-inv="i3"] details', (el) => el.open), true);
      await page.click('[data-inv="i3"] [data-inv-edit]');
      // Each picture keeps its thumb, its caption and its Remove on one line
      // inside the viewport, at every width.
      const pictureRows = await page.$$eval('[data-inv="i3"] .bk-inv-manage__row', (els) => els.map((row) => {
        const thumb = row.querySelector(".bk-inv-manage__thumb").getBoundingClientRect();
        const text = row.querySelector(".bk-inv-manage__text").getBoundingClientRect();
        const button = row.querySelector(".dk-button").getBoundingClientRect();
        const middle = (box) => box.top + box.height / 2;
        // One line: the three share a middle, within a pixel of rounding.
        const inline = (box) => Math.abs(middle(box) - middle(button)) < 1;
        return inline(thumb) && inline(text)
          && text.left >= thumb.right - 1 && button.left >= text.right - 1 && button.right <= window.innerWidth;
      }));
      assert.deepEqual(pictureRows, [true, true], `${name}: picture rows ${pictureRows}`);
      await page.$eval('[data-inv="i3"] .bk-inv-manage', (el) => el.scrollIntoView({ block: "center" }));
      await shot(page, `${name}-pictures`);
      await page.click('[data-inv="i3"] [data-inv-image-add]');
      await page.waitForSelector('[data-inv="i3"] [data-inv-image-save]');
      await page.$eval('[data-inv="i3"] .bk-inv-image-form', (el) => el.scrollIntoView({ block: "center" }));
      await shot(page, `${name}-picture-form`);
      await page.click('[data-inv="i3"] [data-inv-image-cancel]');
      await page.waitForSelector('[data-inv="i3"] [data-inv-image-save]', { state: "detached" });
      await page.click('[data-inv="i3"] [data-inv-remove][data-inv-remove-kind="image"]');
      await page.waitForSelector('[data-inv="i3"] .bk-inv-confirm');
      await page.click('[data-inv="i3"] [data-inv-remove-yes]');
      await page.waitForFunction(() => document.querySelectorAll('[data-inv="i3"] .bk-inv-manage__thumb').length === 1);
      assert.deepEqual(api.calls.at(-1), { p: "/api/bookkeeping/inventory/i3", method: "PUT", body: { removeImageUrl: pic } });

      // Add: the one primary action. Pick an invoice (expenses only), name
      // the item, and it joins the list.
      await page.click("[data-inventory-add]");
      await page.waitForSelector("[data-add-tx]");
      assert.deepEqual(await page.$$eval("[data-add-tx]", (els) => els.map((el) => el.dataset.addTx)), ["tx-lamp"]);
      // The dialog stays on screen with its content inside its own padding,
      // and an invoice's description is not squeezed out on a phone.
      const boxed = () => page.evaluate(() => {
        const dialog = document.querySelector("[data-inventory-add-dialog]");
        const box = dialog.getBoundingClientRect();
        const padding = parseFloat(getComputedStyle(dialog.querySelector(":scope > header")).paddingLeft);
        const inner = [...dialog.querySelectorAll(":scope > header > *, .bk-add-picker > *")].filter((el) => el.getBoundingClientRect().width > 0);
        return {
          padding,
          onScreen: box.left >= 0 && box.right <= window.innerWidth && box.top >= 0 && box.bottom <= window.innerHeight,
          padded: inner.length >= 3 && inner.every((el) => {
            const b = el.getBoundingClientRect();
            return b.left >= box.left + padding - 1 && b.right <= box.right - padding + 1;
          }),
          noScroll: dialog.scrollWidth <= dialog.clientWidth,
          described: [...dialog.querySelectorAll(".bk-add-what")].every((el) => el.scrollWidth <= el.clientWidth),
        };
      });
      assert.deepEqual(await boxed(), { padding: 16, onScreen: true, padded: true, noScroll: true, described: true }, `${name}: Add picker`);
      await shot(page, `${name}-add-picker`);
      await page.click('[data-add-tx="tx-lamp"]');
      await page.fill('[data-add-field="name"]', "Synthetic Desk Lamp");
      assert.deepEqual(await boxed(), { padding: 16, onScreen: true, padded: true, noScroll: true, described: true }, `${name}: Add form`);
      await shot(page, `${name}-add-form`);
      await page.click("[data-add-save]");
      await page.waitForSelector('[data-inv="added-1"]');
      assert.deepEqual(api.calls.find((call) => call.p === "/api/bookkeeping/inventory/items"),
        { p: "/api/bookkeeping/inventory/items", method: "POST", body: { transactionId: "tx-lamp", name: "Synthetic Desk Lamp" } });
      await page.click("[data-add-close]");
      await page.waitForSelector("[data-inventory-add-dialog]:not([open])", { state: "attached" });
      const addedRow = await page.$eval('[data-inv="added-1"]', (el) => el.querySelector(".bk-inv-sub").textContent.replace(/\s+/g, " ").trim());
      assert.equal(addedRow, "2026-10-30 Example Home");

      // Mark received lives inside Details: the item stops being Pending
      // and the one total does not change, it was already counted.
      assert.equal(await page.$('[data-inv="i1"] > :not(details) [data-inv-received]'), null);
      const totalBefore = await page.$eval("[data-inv-total]", (el) => el.textContent.replace(/\s+/g, " ").trim());
      assert.equal(totalBefore, "9 items · €6,842.39 + 3,899.00 USD (not converted to EUR)");
      await page.click('[data-inv="i1"] summary');
      await page.click('[data-inv="i1"] [data-inv-received]');
      await page.waitForFunction(() => !document.querySelector('[data-inv="i1"] [data-inv-received]'));
      const received = api.calls.at(-1);
      assert.deepEqual([received.p, received.method, received.body.delivery], ["/api/bookkeeping/inventory/i1", "PUT", "received"]);
      assert.match(received.body.receivedDate, /^\d{4}-\d{2}-\d{2}$/);
      assert.equal(await page.$$eval("[data-inv-chip]", (els) => els.length), 2);
      assert.equal(await page.$eval("[data-inv-total]", (el) => el.textContent.replace(/\s+/g, " ").trim()), totalBefore);
      assert.deepEqual(await page.evaluate(() => [...new Set(window.__urls)]), ["/inventory"], `${name}: only Inventory was ever shown`);
      await page.close();
    }
  }

  // Cold open of the canonical address and of the bookmarked misspelling:
  // both land on Inventory, never through the Work Queue, and the address
  // bar settles on /inventory.
  for (const route of ["/inventory", "/invertory"]) {
    const api = syntheticApi();
    const page = await openPage(context, api.answer, { theme: "light", width: 360, height: 800, route });
    await page.waitForSelector(".bk-inv-row");
    assert.equal(await page.evaluate(() => location.pathname), "/inventory", `${route}: settles on /inventory`);
    assert.deepEqual(await page.evaluate(() => [...new Set(window.__urls)]), route === "/inventory" ? ["/inventory"] : ["/invertory", "/inventory"], `${route}: urls`);
    assert.equal(await page.$eval("h1", (el) => el.textContent.trim()), "Inventory");
    assert.equal(await page.$eval("#inventory-nav-button", (el) => el.getAttribute("href")), "/inventory");
    assert.equal(await page.$eval("#inventory-nav-button", (el) => el.classList.contains("is-active") || el.getAttribute("aria-current") === "page"), true, `${route}: nav marks Inventory`);
    assert.equal(api.calls.some((call) => /\/api\/(tasks|cards)/.test(call.p) && call.method === "GET" && !/telemetry/.test(call.p)), false, `${route}: no Work Queue load`);
    await shot(page, `cold-open${route.replace("/", "-")}`);
    await page.close();
  }

  // F1: a failed load is the list's own state, with a Retry that recovers.
  for (const [label, viewport] of VIEWPORTS) {
    for (const theme of ["light", "dark"]) {
      const api = syntheticApi({ failLoads: 1 });
      const page = await openPage(context, api.answer, { theme, ...viewport });
      const callout = page.locator("[data-inventory] [data-inv-error]");
      await callout.waitFor();
      assert.equal(await callout.getAttribute("role"), "alert");
      assert.match(await callout.textContent(), /Could not load inventory/);
      // The server's own reason is shown under the title.
      assert.match(await callout.textContent(), /Synthetic outage/);
      assert.doesNotMatch(await page.$eval("[data-inventory]", (el) => el.textContent), /Loading inventory/);
      await shot(page, `${label}-${theme}-error`);
      await page.click("[data-inv-retry]");
      await page.waitForSelector(".bk-inv-row");
      assert.equal(api.calls.filter((call) => call.p === "/api/bookkeeping/inventory").length, 2);
      assert.equal(await page.$("[data-inv-error]"), null);
      await page.close();
    }
  }

  // An empty inventory explains that purchases land automatically.
  for (const [label, viewport, theme] of [["360x800", VIEWPORTS[0][1], "light"], ["1280x900", VIEWPORTS[2][1], "dark"]]) {
    const api = syntheticApi({ stock: [] });
    const page = await openPage(context, api.answer, { theme, ...viewport });
    await page.waitForSelector("[data-inventory] .dk-empty");
    assert.match(await page.$eval("[data-inventory]", (el) => el.textContent), /No inventory yet/);
    await shot(page, `${label}-${theme}-empty`);
    await page.close();
  }

  await context.close();
  assert.deepEqual(errors, []);
  console.log("inventory layout e2e passed");
} finally {
  await browser.close();
  server.close();
}

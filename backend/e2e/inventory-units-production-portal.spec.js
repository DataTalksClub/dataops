const { test, expect } = require("@playwright/test");
const fs = require("fs");
const path = require("path");
const zlib = require("zlib");
const { createDocsCacheRoot } = require("./helpers/docs-content-root");
const {
  assertOwnedServerResponse,
  startOwnedTestServer,
  stopOwnedTestServer,
} = require("./helpers/isolated-capability-server");

// The Inventory page against the real shell and a synthetic, stateful API:
// one item per physical unit, a cancelled order waiting for and then settled
// by its credit note, what is not held in one closed section under the list,
// the page at a readable width, and a photo per item.
// INVENTORY_UNITS_SHOTS names a directory to also write screenshots to.
const SHOTS = process.env.INVENTORY_UNITS_SHOTS || "";
let server;

// A real PNG drawn from two colours, so a photo is a photo in every browser.
function png(width, height, [r1, g1, b1], [r2, g2, b2]) {
  const crcTable = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const head = Buffer.alloc(4);
    head.writeUInt32BE(data.length);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(crc(body));
    return Buffer.concat([head, body, tail]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const inside = Math.hypot(x - width / 2, y - height / 2) < Math.min(width, height) / 3;
      rows.set(inside ? [r2, g2, b2] : [r1, g1, b1], y * (width * 3 + 1) + 1 + x * 3);
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header), chunk("IDAT", zlib.deflateSync(rows)), chunk("IEND", Buffer.alloc(0)),
  ]);
}
const PHOTOS = {
  lamp: png(320, 240, [214, 221, 230], [233, 178, 92]),
  chair: png(320, 240, [205, 214, 208], [96, 128, 116]),
  upload: png(240, 240, [222, 216, 232], [118, 104, 168]),
};

const source = (transactionId, amount, extra = {}) => ({ transactionId, counterparty: "Synthetic Home", date: "2026-11-20", amount, currency: "EUR", amountEur: amount, ...extra });
function inventory() {
  const desk = (number) => ({
    id: `desk-${number}`, transactionId: "tx-desks", name: "Synthetic Standing Desk 160", type: "furniture", vendor: "Synthetic Home",
    acquisitionDate: "2026-11-20", amount: "449.50", currency: "EUR", amountEur: "449.50", status: "awaiting-delivery",
    awaitingDelivery: true, usage: "active", unit: number, units: 2, source: source("tx-desks", "899.00"),
  });
  return [
    desk(1), desk(2),
    { id: "lamp", transactionId: "tx-lamp", name: "Synthetic Desk Lamp", type: "furniture", vendor: "Synthetic Home", acquisitionDate: "2026-10-02",
      amount: "35.40", currency: "EUR", amountEur: "35.40", status: "in-use", usage: "active", photo: { contentType: "image/png", sizeBytes: PHOTOS.lamp.length, version: "lamp-1" },
      source: source("tx-lamp", "35.40", { documentId: "doc-lamp", invoiceNumber: "SYN-0931", date: "2026-10-02" }) },
    { id: "monitor", transactionId: "tx-monitor", name: "Synthetic Monitor 27", type: "accessory", vendor: "Synthetic Electronics", acquisitionDate: "2026-06-11",
      amount: "219.00", currency: "EUR", amountEur: "219.00", status: "in-use", usage: "active", source: source("tx-monitor", "219.00", { counterparty: "Synthetic Electronics", date: "2026-06-11" }) },
    { id: "chair", transactionId: "tx-chair", name: "Synthetic Desk Chair", type: "furniture", vendor: "Synthetic Home", acquisitionDate: "2026-01-15",
      amount: "449.00", currency: "EUR", amountEur: "449.00", status: "returned", returnedDate: "2026-01-29", usage: "active",
      photo: { contentType: "image/png", sizeBytes: PHOTOS.chair.length, version: "chair-1" },
      credit: { ref: "tx-chair-credit", state: "booked", transactionId: "tx-chair-credit", invoiceNumber: "SYN-CN-0007", amountEur: "449.00", balanced: true },
      source: source("tx-chair", "449.00", { documentId: "doc-chair", invoiceNumber: "SYN-0111", date: "2026-01-15" }) },
  ];
}

// The synthetic backend. `world.creditNote` is where the seller's credit note
// stands: absent, "in-review" (a draft in the invoice review) or "booked".
async function routeInventory(page, world) {
  const note = () => ({
    ref: "draft-desks", state: world.creditNote, invoiceId: "draft-desks", invoiceNumber: "SYN-CN-0042", amountEur: "449.50",
    ...(world.creditNote === "booked" ? { transactionId: "draft-desks", balanced: true } : {}),
  });
  const shown = (item) => (item.creditRef ? { ...item, credit: note() } : item);
  await page.route("**/api/bookkeeping/**", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    const method = request.method();
    world.requests.push(`${method} ${pathname.replace("/api/bookkeeping", "")}`);
    if (pathname.endsWith("/inventory")) return route.fulfill({ json: { items: world.items.map(shown) } });
    if (pathname.endsWith("/inventory/credit-note-matches")) {
      const waiting = world.items.filter((item) => item.status === "cancelled" && !item.creditRef);
      return route.fulfill({ json: { matches: world.creditNote && waiting.length
        ? [{ creditNote: { ...note(), counterparty: "Synthetic Home EU" }, itemIds: waiting.map((item) => item.id) }] : [] } });
    }
    const photo = pathname.match(/\/inventory\/([^/]+)\/photo$/);
    if (photo) {
      const item = world.items.find((candidate) => candidate.id === photo[1]);
      if (method === "GET") return route.fulfill({ contentType: "image/png", body: world.photoBytes[item.id] || PHOTOS[item.id] });
      if (method === "PUT") {
        const body = request.postDataJSON();
        world.uploads.push({ id: item.id, contentType: body.contentType, bytes: Buffer.from(body.contentBase64, "base64").length });
        world.photoBytes[item.id] = Buffer.from(body.contentBase64, "base64");
        item.photo = { contentType: body.contentType, sizeBytes: world.photoBytes[item.id].length, version: `up-${world.uploads.length}` };
      } else delete item.photo;
      return route.fulfill({ json: shown(item) });
    }
    const put = pathname.match(/\/inventory\/([^/]+)$/);
    if (put && method === "PUT") {
      const item = world.items.find((candidate) => candidate.id === put[1]);
      const body = request.postDataJSON();
      world.writes.push({ id: item.id, body });
      if (body.disposal?.kind === "cancelled") Object.assign(item, { status: "cancelled", cancelledDate: body.disposal.date });
      if (body.creditNote) item.creditRef = body.creditNote;
      return route.fulfill({ json: shown(item) });
    }
    if (/\/transactions\/[^/]+$/.test(pathname))
      return route.fulfill({ json: { id: pathname.split("/").pop(), transactionDate: "2026-12-02", counterparty: "Synthetic Home EU", description: "Credit note for the cancelled desk", amount: "449.50", currency: "EUR", entryType: "expense", subtype: "Refund" } });
    return route.fulfill({ json: { items: [] } });
  });
}
const newWorld = (overrides = {}) => ({ items: inventory(), creditNote: "", requests: [], writes: [], uploads: [], photoBytes: {}, ...overrides });

async function setTheme(page, dark) {
  await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
  await page.evaluate((enabled) => {
    document.documentElement.dataset.theme = enabled ? "dark" : "light";
    localStorage.setItem("dakit-theme", enabled ? "dark" : "light");
  }, dark);
}
async function shot(page, name) {
  if (!SHOTS) return;
  for (const dark of [false, true]) {
    await setTheme(page, dark);
    await page.screenshot({ path: path.join(SHOTS, `${name}-${dark ? "dark" : "light"}.png`) });
  }
  await setTheme(page, false);
}
const total = async (page) => (await page.locator("[data-inv-total]").innerText()).replace(/\s+/g, " ").trim();
const box = async (locator) => locator.boundingBox();

test.describe("Inventory: units, a cancelled order and its credit note, what is not held, photos", () => {
  test.beforeAll(async () => {
    if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
    server = await startOwnedTestServer({
      environment: { DTC_CACHE_ROOT: createDocsCacheRoot("inventory-units-production-portal") },
    });
  });
  test.afterAll(async () => {
    await stopOwnedTestServer(server);
  });

  // The journey runs on a phone and a desktop; the screenshot pass adds a wide desktop.
  const journeys = [{ name: "390", width: 390, height: 844 }, { name: "1440", width: 1440, height: 900 }];
  if (SHOTS) journeys.push({ name: "1920", width: 1920, height: 1080 });
  for (const viewport of journeys) {
    test(`two units are two items; a cancelled one waits for its credit note and ends credited (${viewport.name})`, async ({ browser }) => {
      // One journey through every state; the screenshot pass adds a theme switch per step.
      test.setTimeout(120_000);
      const context = await browser.newContext({ baseURL: server.baseURL, viewport });
      const page = await context.newPage();
      const world = newWorld();
      await routeInventory(page, world);
      assertOwnedServerResponse(server, await page.goto("/inventory"), "inventory root");
      const list = page.locator("[data-inventory]");
      const held = list.locator('[data-inv-list="in"] .bk-inv-row');
      const out = list.locator("details[data-inv-out]");
      const editor = page.locator("dialog[data-inventory-editor]");

      // A two-unit purchase is two items at the unit price, numbered, with no count in the name.
      await expect(held).toHaveCount(4, { timeout: 20_000 });
      for (const number of [1, 2]) {
        const row = list.locator(`[data-inv="desk-${number}"]`);
        await expect(row.locator(".bk-inv-open")).toHaveText("Synthetic Standing Desk 160");
        await expect(row.locator(".bk-inv-unit")).toHaveText(`${number} of 2`);
        await expect(row.locator(".bk-inv-amount")).toHaveText("€449.50");
      }
      await expect(list.getByText(/\d\s*x\s+Synthetic/)).toHaveCount(0);
      // The header counts exactly the rows above: the pending units are expected inventory.
      expect(await total(page)).toBe("4 items · €1,153.40");

      // The returned chair is only inside the bottom section, which starts closed and says what it holds.
      await expect(held.filter({ hasText: "Synthetic Desk Chair" })).toHaveCount(0);
      await expect(out).not.toHaveAttribute("open", "");
      await expect(out.locator(".dk-disclosure__title")).toHaveText("Not in inventory");
      await expect(out.locator(".dk-disclosure__meta")).toHaveText("1 returned");
      await expect(out.locator('[data-inv="chair"]')).toBeHidden();
      await shot(page, `${viewport.name}-list-two-units-section-closed`);

      // Photos: one slot per row at the same place; a photo where there is one, a quiet glyph where not.
      await expect(list.locator('[data-inv="lamp"] .bk-inv-thumb img')).toBeVisible();
      await expect(list.locator('[data-inv="monitor"] .bk-inv-thumb svg')).toBeVisible();
      await expect(list.locator('[data-inv="monitor"] .bk-inv-thumb img')).toHaveCount(0);
      const lampThumb = await box(list.locator('[data-inv="lamp"] .bk-inv-thumb'));
      const monitorThumb = await box(list.locator('[data-inv="monitor"] .bk-inv-thumb'));
      expect([monitorThumb.x, monitorThumb.width, monitorThumb.height]).toEqual([lampThumb.x, lampThumb.width, lampThumb.height]);
      expect((await box(list.locator('[data-inv-open="lamp"]'))).x).toBe((await box(list.locator('[data-inv-open="monitor"]'))).x);

      // The page stops at a readable width and centres; on a phone it fills the screen.
      const surface = await box(page.locator(".inventory-surface"));
      const row = await box(list.locator('[data-inv="lamp"]'));
      const header = await box(page.locator(".inv-header"));
      const add = await box(page.locator("[data-inventory-add]"));
      expect(surface.width).toBeLessThanOrEqual(896);
      // The title, the photo slots and the prices share two edges, inset from the row's own
      // area, so the hover band and the focus ring have room around the photo slot and the price.
      const amountBox = await box(list.locator('[data-inv="lamp"] .bk-inv-amount'));
      const title = await box(page.locator(".inv-header .dk-page-header__title"));
      const inset = viewport.width > 640 ? 12 : 8;
      expect(Math.round(lampThumb.x)).toBe(Math.round(title.x));
      expect(Math.round(amountBox.x + amountBox.width)).toBe(Math.round(add.x + add.width));
      expect(Math.round(row.x)).toBe(Math.round(header.x));
      expect(Math.round(lampThumb.x - row.x)).toBe(inset);
      expect(Math.round(row.x + row.width - amountBox.x - amountBox.width)).toBe(inset);
      await list.locator('[data-inv="monitor"]').hover();
      const band = await list.locator('[data-inv="monitor"]').evaluate((node) => getComputedStyle(node).backgroundColor);
      const tile = await list.locator('[data-inv="monitor"] .bk-inv-thumb').evaluate((node) => getComputedStyle(node).backgroundColor);
      expect(tile).not.toBe(band);
      await shot(page, `${viewport.name}-list-row-hover`);
      await list.locator('[data-inv-open="monitor"]').focus();
      await page.keyboard.press("Shift+Tab");
      await page.keyboard.press("Tab");
      await expect(list.locator('[data-inv="monitor"]')).toHaveCSS("outline-style", "solid");
      await shot(page, `${viewport.name}-list-row-focus`);
      await page.mouse.move(0, 0);
      if (viewport.width > 1000) expect(surface.width).toBe(896);
      else expect(surface.width).toBeGreaterThan(viewport.width - 48);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(viewport.width);

      // Opening the section shows the chair with its state once, not struck through.
      await out.locator("summary").click();
      await expect(out.locator('[data-inv="chair"]')).toBeVisible();
      await expect(out.locator('[data-inv="chair"] .dk-badge')).toHaveText("Credited");
      await expect(out.locator('[data-inv="chair"] .bk-inv-open')).not.toHaveCSS("text-decoration-line", "line-through");
      await expect(editor).toBeHidden();
      await out.locator('[data-inv="chair"]').hover();
      await shot(page, `${viewport.name}-list-section-open-row-hover`);
      await page.mouse.move(0, 0);
      await shot(page, `${viewport.name}-list-section-open`);

      // The pending unit: Mark received is the one filled button; the cancellation is in More and asks first.
      await list.locator('[data-inv-open="desk-2"]').click();
      await expect(page.getByRole("dialog", { name: "Synthetic Standing Desk 160" })).toBeVisible();
      await expect(editor.locator(".dk-record__context")).toHaveText("Furniture · Synthetic Home · 2 of 2");
      await expect(editor.locator(".dk-button--primary")).toHaveText("Mark received");
      await shot(page, `${viewport.name}-record-pending`);
      await editor.getByRole("button", { name: "More actions" }).click();
      await editor.getByRole("menuitem", { name: "Order cancelled" }).click();
      await expect(editor.locator(".dk-next__text")).toHaveText("Cancel this order?");
      await expect(editor.locator(".dk-button--primary")).toHaveText("Order cancelled");
      expect(world.writes).toEqual([]);
      await editor.getByRole("button", { name: "Order cancelled" }).click();

      // It left the inventory at once; its record says what is awaited.
      await expect(editor.locator(".dk-badge")).toHaveText("Cancelled");
      await expect(editor.locator(".dk-next__text")).toHaveText("Waiting for the credit note from Synthetic Home");
      await expect(editor.locator(".dk-button--primary, .dk-next__meta")).toHaveCount(0);
      expect(world.writes).toEqual([{ id: "desk-2", body: { disposal: { kind: "cancelled", date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) } } }]);
      await shot(page, `${viewport.name}-record-cancelled-awaiting-credit-note`);
      await editor.getByRole("button", { name: "Close" }).click();
      await expect(page).toHaveURL(/\/inventory$/);
      await expect(held).toHaveCount(3);
      await expect(held.filter({ hasText: "2 of 2" })).toHaveCount(0);
      await expect(list.locator('[data-inv="desk-1"] .bk-inv-unit')).toHaveText("1 of 2");
      expect(await total(page)).toBe("3 items · €703.90");
      // The section the visitor opened stays open, and now holds the cancelled unit too.
      await expect(out).toHaveAttribute("open", "");
      await expect(out.locator(".dk-disclosure__meta")).toHaveText("2 · 1 cancelled, 1 returned");
      await expect(out.locator('[data-inv="desk-2"] .dk-badge')).toContainText("Cancelled");
      await expect(out.locator('[data-inv="desk-2"] .bk-inv-open')).not.toHaveCSS("text-decoration-line", "line-through");
      await shot(page, `${viewport.name}-list-cancelled-item`);

      // The credit note arrives as a draft: it is offered on the waiting item, and linking is the visitor's step.
      world.creditNote = "in-review";
      await page.reload();
      await expect(page.locator("details[data-inv-out]")).not.toHaveAttribute("open", "");
      expect(world.writes).toHaveLength(1);
      await page.locator("details[data-inv-out] summary").click();
      await page.locator('[data-inv-open="desk-2"]').click();
      await expect(editor.locator(".dk-next__text")).toHaveText("Credit note SYN-CN-0042 matches");
      await editor.getByRole("button", { name: "Link credit note" }).click();
      await expect(editor.locator(".dk-next__text")).toHaveText("Review the credit note");
      expect(world.writes[1]).toEqual({ id: "desk-2", body: { creditNote: "draft-desks" } });
      await expect(editor.getByRole("link", { name: "Credit note SYN-CN-0042" })).toHaveAttribute("href", "/bookkeeping?view=invoices&invoice=draft-desks");
      await expect(editor.locator(".dk-badge")).toHaveText("Cancelled");
      await editor.getByRole("button", { name: "Close" }).click();
      await expect(page).toHaveURL(/\/inventory$/);

      // Once the note is in the ledger the item is credited, with a link to the note and nothing left to do.
      world.creditNote = "booked";
      await page.reload();
      await page.locator("details[data-inv-out] summary").click();
      await expect(page.locator('[data-inv="desk-2"] .dk-badge')).toHaveText("Credited");
      await page.locator('[data-inv-open="desk-2"]').click();
      await expect(editor.locator(".dk-record__state .dk-badge")).toHaveText("Credited");
      await expect(editor.locator(".dk-next")).toHaveCount(0);
      await expect(editor.getByRole("button", { name: "Credit note SYN-CN-0042" })).toBeVisible();
      await shot(page, `${viewport.name}-record-credited`);
      expect(await total(page)).toBe("3 items · €703.90");
      await editor.getByRole("button", { name: "Close" }).click();

      // A photo is added from the record through the file picker, replaces the glyph in the row, and can be removed.
      await page.locator('[data-inv-open="monitor"]').click();
      await expect(editor.locator(".inv-photo__frame svg")).toBeVisible();
      await expect(editor.getByRole("button", { name: "Add photo" })).toBeVisible();
      await shot(page, `${viewport.name}-record-without-photo`);
      await editor.locator("[data-inv-photo-input]").setInputFiles({ name: "monitor.png", mimeType: "image/png", buffer: PHOTOS.upload });
      await expect(editor.locator(".inv-photo__frame img")).toBeVisible();
      await expect(editor.getByRole("button", { name: "Replace photo" })).toBeVisible();
      expect(world.uploads).toEqual([{ id: "monitor", contentType: "image/png", bytes: PHOTOS.upload.length }]);
      await shot(page, `${viewport.name}-record-with-photo`);
      await editor.getByRole("button", { name: "Close" }).click();
      await expect(page.locator('[data-inv="monitor"] .bk-inv-thumb img')).toBeVisible();
      await shot(page, `${viewport.name}-list-photos`);
      await page.locator('[data-inv-open="monitor"]').click();
      await editor.getByRole("button", { name: "Remove photo" }).click();
      await expect(editor.locator(".inv-photo__frame img")).toHaveCount(0);
      await expect(editor.getByRole("button", { name: "Add photo" })).toBeVisible();
      expect(world.requests).toContain("DELETE /inventory/monitor/photo");
      // The chair in the bottom section kept its photo.
      await editor.getByRole("button", { name: "Close" }).click();
      await expect(page.locator('[data-inv="chair"] .bk-inv-thumb img')).toBeVisible();
      await context.close();
    });
  }

  // Add to inventory on a phone: a full-screen sheet that can be closed from
  // its head, a list of invoices that are rows and not boxed buttons, and a
  // form with one filled button. Nothing scrolls sideways.
  for (const viewport of [{ width: 412, height: 915 }, { width: 360, height: 800 }]) {
    test(`Add to inventory is a sheet with Close and one filled button on a ${viewport.width}px phone`, async ({ browser }) => {
      const context = await browser.newContext({ baseURL: server.baseURL, viewport, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
      const page = await context.newPage();
      await routeInventory(page, newWorld());
      await page.route("**/api/bookkeeping/transactions", (route) => route.fulfill({ json: { items: [
        { id: "tx-display", transactionDate: "2026-12-02", counterparty: "Synthetic Electronics And Office Supplies International",
          description: "Ultra-wide curved conference display with integrated speakerphone", amount: "12499.99", currency: "EUR", entryType: "expense" },
        { id: "tx-lamp", transactionDate: "2026-10-02", counterparty: "Synthetic Home", description: "Desk lamp", amount: "35.40", currency: "EUR", entryType: "expense" },
      ] } }));
      await page.goto("/inventory");
      await expect(page.locator('[data-inv="lamp"]')).toBeVisible();
      const fits = async () => expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await fits();
      await page.locator("[data-inventory-add]").tap();
      const dialog = page.locator("dialog[data-inventory-add-dialog]");
      const options = dialog.locator(".bk-add-option");
      await expect(options).toHaveCount(2);
      const sheet = await box(dialog);
      expect(sheet.width).toBe(viewport.width);
      expect(sheet.height).toBe(viewport.height);
      await fits();
      const close = dialog.getByRole("button", { name: "Close" });
      const closeBox = await box(close);
      expect(Math.min(closeBox.width, closeBox.height)).toBeGreaterThanOrEqual(44);
      // Rows, not boxes: one divider under a row, regular weight, at least 44px tall, inside the sheet.
      const rows = await options.evaluateAll((nodes) => nodes.map((node) => {
        const style = getComputedStyle(node);
        const rect = node.getBoundingClientRect();
        return { top: style.borderTopWidth, left: style.borderLeftWidth, weight: style.fontWeight, height: rect.height, right: rect.right };
      }));
      for (const row of rows) {
        expect([row.top, row.left]).toEqual(["0px", "0px"]);
        expect(row.weight).toBe("400");
        expect(row.height).toBeGreaterThanOrEqual(44);
        expect(row.right).toBeLessThanOrEqual(viewport.width);
      }
      await options.first().tap();
      await expect(dialog.locator('[data-add-field="name"]')).toBeVisible();
      await expect(dialog.locator(".dk-button--primary")).toHaveText(["Add item"]);
      expect(await dialog.locator(".dk-button--primary").evaluate((node) => getComputedStyle(node).backgroundColor))
        .not.toBe(await dialog.locator("[data-add-back]").evaluate((node) => getComputedStyle(node).backgroundColor));
      await expect(dialog.locator('[data-add-field="quantity"]')).toHaveAttribute("inputmode", "numeric");
      await fits();
      await close.tap();
      await expect(dialog).toBeHidden();
      await context.close();
    });
  }

  // The same page at wide windows: the column keeps its width and the row stays one row.
  for (const width of [1920, 2400]) {
    test(`the list keeps a readable width in a ${width}px window`, async ({ browser }) => {
      const context = await browser.newContext({ baseURL: server.baseURL, viewport: { width, height: 1000 } });
      const page = await context.newPage();
      const items = inventory();
      Object.assign(items[1], { status: "cancelled", cancelledDate: "2026-11-28" });
      await routeInventory(page, newWorld({ items }));
      await page.goto("/inventory");
      const row = page.locator('[data-inv="lamp"]');
      await expect(row).toBeVisible();
      const surface = await box(page.locator(".inventory-surface"));
      // The content area without the strip reserved for its scrollbar.
      const main = await page.locator("#main-content").evaluate((element) => ({
        x: element.getBoundingClientRect().x + element.clientLeft, width: element.clientWidth,
      }));
      expect(surface.width).toBe(896);
      // Centred in the content area, like the app's other constrained pages.
      expect(Math.abs((surface.x - main.x) - (main.x + main.width - surface.x - surface.width))).toBeLessThanOrEqual(2);
      const name = await box(row.locator(".bk-inv-open"));
      const amount = await box(row.locator(".bk-inv-amount"));
      const invoice = await box(row.locator(".bk-inv-link"));
      expect(amount.x + amount.width - name.x).toBeLessThanOrEqual(896);
      // One right edge for the price and the invoice link, and the one word on every row.
      expect(Math.round(amount.x + amount.width)).toBe(Math.round(invoice.x + invoice.width));
      await expect(page.locator(".bk-inv-link")).toHaveText(["Invoice", "Invoice", "Invoice", "Invoice", "Invoice"]);
      await shot(page, `${width}-list-section-closed`);
      await page.locator("details[data-inv-out] summary").click();
      await expect(page.locator('[data-inv="desk-2"]')).toBeVisible();
      await shot(page, `${width}-list-section-open`);
      await context.close();
    });
  }
});

import { setAccessRole } from "../src/core/access.js";
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";

import { createPlanningSurface } from "../src/surfaces/planning.js";
import { escapeHtml } from "../src/core/html.js";
import { calendarDisplayEntries, calendarTileLabel, formatCalendarTimeRanges } from "../src/core/calendar-display.js";
import { setupCalendarSettingsDialog, setupDayScheduleDialog } from "../src/surfaces/planning-calendar-dialogs.js";

const originalDocument = globalThis.document;
const originalFormData = globalThis.FormData;

afterEach(() => {
  if (originalDocument === undefined) delete globalThis.document;
  else globalThis.document = originalDocument;
  if (originalFormData === undefined) delete globalThis.FormData;
  else globalThis.FormData = originalFormData;
});

class TestElement {
  constructor(tagName = "div") {
    this.tagName = tagName.toUpperCase();
    this.attributes = new Map();
    this.children = [];
    this.checked = false;
    this.className = "";
    this.classList = {
      classes: new Set(),
      add: (...tokens) => tokens.forEach((t) => this.classList.classes.add(t)),
      remove: (...tokens) => tokens.forEach((t) => this.classList.classes.delete(t)),
      toggle: (token, force) => {
        const has = this.classList.classes.has(token);
        const should = force !== undefined ? Boolean(force) : !has;
        if (should) this.classList.classes.add(token);
        else this.classList.classes.delete(token);
        return should;
      },
      contains: (token) => this.classList.classes.has(token),
    };
    this.dataset = {};
    this.disabled = false;
    this.hidden = false;
    this.innerHTML = "";
    this.style = {};
    this.listeners = new Map();
    this.open = false;
    this.queries = new Map();
    this.queryLists = new Map();
    this.textContent = "";
    this.value = "";
    if (this.tagName === "FORM") this.initializeForm();
  }

  initializeForm() {
    const values = [];
    const named = new Map();
    this.elements = new Proxy(values, {
      get(target, property, receiver) {
        if (typeof property !== "string" || property in target) {
          return Reflect.get(target, property, receiver);
        }
        if (!named.has(property)) {
          const input = new TestElement("input");
          input.name = property;
          named.set(property, input);
          target.push(input);
        }
        return named.get(property);
      },
    });
    this.formEntries = [];
  }

  addEventListener(type, listener) {
    const listeners = this.listeners.get(type) || [];
    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  append(...values) {
    this.children.push(...values);
  }

  prepend(...values) {
    this.children.unshift(...values);
  }

  before(...values) {
    this.insertedBefore = values;
  }

  click() {
    for (const listener of this.listeners.get("click") || []) listener({ target: this });
  }

  close() {
    this.open = false;
  }

  getAttribute(name) {
    return this.attributes.get(name) ?? null;
  }

  querySelector(selector) {
    if (!this.queries.has(selector)) {
      this.queries.set(selector, new TestElement(selector === "form" ? "form" : "div"));
    }
    return this.queries.get(selector);
  }

  querySelectorAll(selector) {
    return this.queryLists.get(selector) || [];
  }

  replaceChildren(...values) {
    this.children = values;
    this.innerHTML = "";
    this.textContent = "";
  }

  reset() {
    this.formEntries = [];
    for (const field of this.elements || []) field.value = "";
  }

  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }

  removeAttribute(name) {
    this.attributes.delete(name);
  }

  setQuery(selector, value) {
    this.queries.set(selector, value);
    return value;
  }

  setQueryAll(selector, values) {
    this.queryLists.set(selector, values);
    return values;
  }

  showModal() {
    this.open = true;
  }
}

class TestFormData {
  constructor(form) {
    if (form.formEntries && form.formEntries.length > 0) {
      this.entries = form.formEntries;
    } else {
      this.entries = (form.elements || [])
        .filter((field) => field.name && field.value !== undefined)
        .map((field) => [field.name, field.value]);
    }
  }

  [Symbol.iterator]() {
    return this.entries[Symbol.iterator]();
  }
}

function nextTicks(count = 3) {
  return new Promise((resolve) => {
    const tick = (remaining) => {
      if (remaining <= 0) resolve();
      else setImmediate(() => tick(remaining - 1));
    };
    tick(count);
  });
}

function createCalendarDom() {
  const surface = new TestElement("section");
  const status = surface.setQuery('[role="status"]', new TestElement("p"));
  const grid = surface.setQuery("[data-calendar]", new TestElement("div"));
  const alerts = surface.setQuery("[data-alerts]", new TestElement("div"));
  const view = surface.setQuery("[data-view]", new TestElement("select"));
  view.value = "month";
  const type = surface.setQuery("[data-type]", new TestElement("select"));
  type.value = "";
  const layers = ["activities", "public", "school", "overlay", "available"].map((name) => {
    const layer = new TestElement("input");
    layer.dataset.layer = name;
    layer.checked = true;
    surface.setQuery(`[data-layer="${name}"]`, layer);
    return layer;
  });
  surface.setQueryAll("[data-layer]", layers);
  surface.setQuery("[data-calendar-indicator]", new TestElement("span"));
  for (const selector of ["[data-prev]", "[data-today]", "[data-next]", "[data-controls-toggle]"]) {
    surface.setQuery(selector, new TestElement("button"));
  }
  const pickerToggle = surface.setQuery("[data-picker-toggle]", new TestElement("button"));
  const pickerPopover = surface.setQuery("[data-picker-popover]", new TestElement("div"));
  pickerPopover.hidden = true;
  const pickerYear = surface.setQuery("[data-picker-year]", new TestElement("span"));
  pickerYear.textContent = "2026";
  const pickerPrevYear = surface.setQuery("[data-picker-prev-year]", new TestElement("button"));
  const pickerNextYear = surface.setQuery("[data-picker-next-year]", new TestElement("button"));
  const pickerCurrentMonth = surface.setQueryAll("[data-picker-shortcut]", [Object.assign(new TestElement("button"), { dataset: { pickerShortcut: "current" } })])[0];
  const monthBtns = Array.from({ length: 12 }, (_, i) => {
    const btn = new TestElement("button");
    btn.dataset.pickerMonth = String(i);
    return btn;
  });
  surface.setQueryAll("[data-picker-month]", monthBtns);
  const settingsBtn = surface.setQuery("[data-calendar-settings]", new TestElement("button"));
  const settingsDialog = surface.setQuery("[data-settings-dialog]", new TestElement("dialog"));
  const settingsForm = settingsDialog.setQuery("form", new TestElement("form"));
  settingsForm.setQuery('[data-settings-error]', new TestElement("p"));
  const settingsCancel = settingsDialog.setQuery("[data-settings-cancel]", new TestElement("button"));
  const connectionsPicker = settingsDialog.setQuery("#dapier-calendar-connections", new TestElement("select"));
  const dayDialog = surface.setQuery("[data-day-dialog]", new TestElement("dialog"));
  const dayTitle = dayDialog.setQuery("[data-day-title]", new TestElement("h2"));
  const daySubtitle = dayDialog.setQuery("[data-day-subtitle]", new TestElement("p"));
  const dayBody = dayDialog.setQuery("[data-day-body]", new TestElement("div"));
  const dayClose = dayDialog.setQuery("[data-day-close]", new TestElement("button"));
  const dayCloseFoot = dayDialog.setQuery("[data-day-close-foot]", new TestElement("button"));
  return {
    alerts,
    dayBody,
    dayClose,
    dayCloseFoot,
    dayDialog,
    daySubtitle,
    dayTitle,
    grid,
    layers,
    pickerCurrentMonth,
    pickerMonthBtns: monthBtns,
    pickerNextYear,
    pickerPopover,
    pickerPrevYear,
    pickerToggle,
    pickerYear,
    settingsBtn,
    settingsCancel,
    settingsDialog,
    settingsForm,
    status,
    surface,
    type,
    view,
  };
}

function createNewsletterDom() {
  const surface = new TestElement("section");
  const status = surface.setQuery('[role="status"]', new TestElement("p"));
  const alerts = surface.setQuery("[data-alerts]", new TestElement("div"));
  const slots = surface.setQuery("[data-slots]", new TestElement("div"));
  const dialog = surface.setQuery("dialog", new TestElement("dialog"));
  const form = dialog.setQuery("form", new TestElement("form"));
  form.setQuery('[role="alert"]', new TestElement("p"));

  dialog.setQuery("[data-dialog-title]", new TestElement("h2"));
  dialog.setQuery("[data-campaign-link]", new TestElement("a"));
  surface.setQuery("[data-newsletter-add]", new TestElement("button"));
  surface.setQuery("[data-save]", new TestElement("button"));

  const viewUpcoming = new TestElement("button");
  viewUpcoming.dataset = { newsletterView: "upcoming" };
  const viewPast = new TestElement("button");
  viewPast.dataset = { newsletterView: "past" };
  const viewButtons = [viewUpcoming, viewPast];
  surface.setQueryAll("[data-newsletter-view]", viewButtons);

  return {
    alerts,
    dialog,
    form,
    slots,
    status,
    surface,
    viewButtons,
    viewPast,
    viewUpcoming,
  };
}

function createPlanningHarness({
  calendar,
  newsletter,
  request,
  route = null,
  today = "2026-08-13",
} = {}) {
  const documentList = new TestElement("main");
  const created = [];
  globalThis.document = {
    createElement(tagName) {
      if (tagName !== "section") return new TestElement(tagName);
      const value = created.length === 0 && calendar ? calendar.surface : newsletter.surface;
      created.push(value);
      return value;
    },
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.FormData = TestFormData;
  const requests = [];
  const routeTitles = [];
  const surface = createPlanningSurface({
    documentList,
    escapeHtml,
    getActiveWorkspaceRoute: () => route,
    request: async (url, options = {}) => {
      const entry = { options, url: String(url) };
      requests.push(entry);
      return request(url, options, entry);
    },
    setRouteTitle: (title) => routeTitles.push(title),
    todayIsoDate: () => today,
    viewportWidth: () => 1280,
    workApiUrl: (path) => new URL(path, "http://portal.test"),
  });
  return { documentList, requests, routeTitles, surface };
}

// A calendar entry as the API projects it from an entity.
function calendarEntry({ id, title, date, kind = "webinar", kindLabel = "Webinar", status = "announced" }) {
  return {
    id: `card:${id}`, kind, kindLabel, title, date, status,
    entity: { type: "card", id }, href: `/cards?cardId=${id}`,
  };
}

// These tests run as an admin account, which is offered links into the
// admin-only areas; the cases that say otherwise switch the role themselves.
setAccessRole("admin");

describe("Planning surface production behavior", () => {
  test("calendar tile cleanup is display-only and keeps linked source entries available", () => {
    const source = {
      title: "[Webinar] 2026-NOV-07-Build a Media Agent · 12345678-1234-1234-1234-123456789012, 87654321-4321-4321-4321-210987654321",
    };
    const before = JSON.stringify(source);
    assert.equal(calendarTileLabel(source.title), "Build a Media Agent");
    assert.equal(calendarTileLabel("[Proposed] Finding a Job in Computer Vision · 12:30–13:30"), "Finding a Job in Computer Vision · 12:30-13:30");
    assert.equal(formatCalendarTimeRanges("16:30–18:00 and 12:30\u201413:30"), "16:30-18:00 and 12:30-13:30");
    assert.equal(JSON.stringify(source), before, "the source title remains unchanged");
    const entries = [
      { id: "card:course", displayDuplicateOf: "card:webinar" },
      { id: "card:webinar" },
      { id: "card:unlinked" },
    ];
    assert.deepEqual(calendarDisplayEntries(entries).map((entry) => entry.id), ["card:webinar", "card:unlinked"]);
    assert.equal(entries[0].displayDuplicateOf, "card:webinar");
  });

  test("renders proposed status on the event tile header, suppresses separate hold tiles, and opens the Card directly from a newsletter tile", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => String(url).includes("/overlays")
        ? {
          items: [
            { provider: "calendar-holds", id: "calendar-hold:proposed", startDate: "2026-08-12", endDate: "2026-08-12",
              label: "[Proposed] Finding a Job in Computer Vision · 12:30–13:30", status: "tentative" },
            { provider: "newsletter-issues-readonly", id: "issue-303", startDate: "2026-08-13", endDate: "2026-08-13",
              label: "Weekly #303 · Astronomer", isAvailableSlot: false, href: "/cards?cardId=newsletter-card-303",
              newsletter: { cardId: "newsletter-card-303" } },
          ],
          sources: {},
        }
        : {
          items: [
            {
              ...calendarEntry({
                id: "card-cv",
                title: "Finding a Job in Computer Vision · Stacy Sand",
                date: "2026-08-12",
                kind: "podcast-recording",
                kindLabel: "Podcast recording",
                status: "preparation",
              }),
              timeStatus: "proposed",
            },
          ],
          holidays: [],
          alerts: [],
        },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    const html = dom.grid.innerHTML;
    assert.match(html, /class="calendar-tile-head"><small>Podcast recording<\/small><span class="calendar-proposed-icon"[^>]*aria-label="Proposed, not confirmed" title="Proposed, not confirmed"/);
    assert.match(html, /Finding a Job in Computer Vision · Stacy Sand/);
    assert.doesNotMatch(html, /Calendar hold|\[Proposed\]|12:30–13:30|\+ open/);
    assert.match(html, /class="calendar-overlay is-newsletter" href="\/cards\?cardId=newsletter-card-303" title="Weekly #303 · Astronomer"/);
    assert.doesNotMatch(html, /calendar-overlay-with-card|calendar-overlay-card|Open Card/);
  });

  test("day schedule exposes a deferred Google sync reason on its saved hold", async () => {
    const dom = createCalendarDom();
    const dialog = setupDayScheduleDialog({
      surface: dom.surface, api: async () => ({ items: [] }), escapeHtml,
      todayIsoDate: () => '2026-08-13', getCalendarState: () => ({ items: [] }),
      holdsApi: async () => ({ holds: [{ id: 'proof', title: 'Test', status: 'tentative', window: 'evening', durationMinutes: 60, googleSync: { state: 'deferred', reason: 'No Dapier calendar connection selected' } }] }),
    });
    await dialog.openDayDialog('2026-08-13');
    await nextTicks();
    assert.match(dom.dayBody.innerHTML, /role="alert">Google sync deferred: No Dapier calendar connection selected/);
  });

  test("calendar settings exposes discovery failures and preserves an unavailable selection without inventing one", async () => {
    const dom = createCalendarDom();
    const error = dom.settingsDialog.querySelector("[data-settings-error]");
    const picker = dom.settingsDialog.querySelector("#dapier-calendar-connections");
    let selected = "";
    let saved;
    setupCalendarSettingsDialog({ surface: dom.surface, escapeHtml, api: async (_path, options) => {
      if (options?.method === "PUT") { saved = JSON.parse(options.body); return {}; }
      return { settings: { connectionId: selected }, connections: [], connectionProblem: "Calendar connection needs a Dapier use grant" };
    } });
    await dom.settingsBtn.onclick();
    assert.equal(dom.settingsForm.elements.connectionId.value, "");
    assert.match(error.textContent, /Dapier use grant/);
    assert.doesNotMatch(picker.innerHTML, /value="google-calendar"/);
    await dom.settingsForm.onsubmit({ preventDefault() {} });
    assert.equal(saved.connectionId, "");
    selected = "selected-calendar";
    await dom.settingsBtn.onclick();
    assert.equal(dom.settingsForm.elements.connectionId.value, selected);
    assert.match(picker.innerHTML, /unavailable: check Dapier grant/);
  });

  test("renders Calendar activities, holiday layers, overlays, and alerts honestly", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => {
        const value = new URL(url);
        if (value.pathname.endsWith("/overlays")) {
          return {
            items: [
              {
                category: "Newsletter",
                endDate: "2026-08-13",
                href: "/newsletter",
                label: "Newsletter 42",
                provider: "newsletter-issues-readonly",
                startDate: "2026-08-13",
              },
              {
                category: "Alexey",
                endDate: "2026-08-13",
                label: "12:25–13:30 Tejas at DataTalks.Club Podcast",
                provider: "owner-calendar",
                startDate: "2026-08-13",
              },
            ],
          };
        }
        return {
          alerts: [
            {
              fingerprint: "alert-1",
              reasonCode: "public-holiday-overlap",
              severity: "warning",
            },
          ],
          holidayMetadata: { outOfHorizon: true, stale: true },
          holidays: [
            {
              endDate: "2026-08-13",
              kind: "berlin-public-holiday",
              name: "Example Holiday",
              startDate: "2026-08-13",
            },
          ],
          items: [
            {
              id: "podcast-recording:episode-1", kind: "podcast-recording", kindLabel: "Podcast recording",
              title: "Community podcast · Ada Example", date: "2026-08-13", status: "booked",
              entity: { type: "podcast-episode", id: "episode-1" }, href: "/podcast/episode-1",
            },
          ],
        };
      },
    });
    await harness.surface.renderCalendarSurface();
    const header = dom.surface.children[0];
    assert.equal(header.className, "dk-page-header calendar-page-header");
    assert.equal(header.children[0].children[0].textContent, "Calendar");
    assert.equal(header.children[0].children[0].id, "calendar-surface-title");
    await nextTicks();
    assert.deepEqual(harness.routeTitles, ["Calendar"]);
    assert.match(dom.status.textContent, /Holiday information may be out of date/);
    assert.match(dom.status.textContent, /outside the verified holiday window/);
    // An event is its entity: the chip links to the episode it comes from.
    assert.match(dom.grid.innerHTML, /<a\s+class="calendar-activity "\s+href="\/podcast\/episode-1"\s+title="Community podcast · Ada Example \(Podcast recording\)"/);
    assert.match(dom.grid.innerHTML, /<small>Podcast recording<\/small>/);
    assert.doesNotMatch(dom.grid.innerHTML, /data-edit/);
    assert.match(dom.grid.innerHTML, /Example Holiday/);
    // The holiday marks its whole day cell, not just a chip inside it.
    assert.match(dom.grid.innerHTML, /class="calendar-day[^"]*has-public-holiday"[^>]*aria-label="Thursday, August 13, 2026, public holiday"/);
    assert.equal((dom.grid.innerHTML.match(/has-public-holiday/g) || []).length, 1);
    assert.match(dom.grid.innerHTML, /Newsletter 42/);
    // Alexey's personal events only feed slot availability; they are never items.
    assert.doesNotMatch(dom.grid.innerHTML, /Tejas at DataTalks\.Club Podcast/);
    assert.doesNotMatch(dom.grid.innerHTML, /is-owner-calendar/);
    assert.match(dom.alerts.innerHTML, /Event falls on a public holiday/);
    assert.match(dom.grid.innerHTML, /calendar-week-heading/);
    assert.match(dom.grid.innerHTML, /calendar-week-number/);
    assert.match(dom.grid.innerHTML, /<small class="iso-week">\d+<\/small>/);
    assert.match(dom.grid.innerHTML, /calendar-week is-current-week/);
    assert.match(dom.grid.innerHTML, /calendar-week-number is-current-week/);
    assert.match(dom.grid.innerHTML, /calendar-day[^"]*is-current-week/);
    expectCalendarRange(harness.requests[0], "2026-08-01", "2026-09-06");
  });

  test("renders owned Calendar planning data while an external overlay is pending", async () => {
    const dom = createCalendarDom();
    const indicator = dom.surface.setQuery("[data-calendar-indicator]", new TestElement("span"));
    let finishOverlay;
    const overlay = new Promise((resolve) => { finishOverlay = resolve; });
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => String(url).includes("/overlays") ? overlay : {
        items: [calendarEntry({ id: "pending-overlay", title: "Ready planning activity", date: "2026-08-13" })],
        holidays: [], alerts: [],
      },
    });
    const loading = harness.surface.renderCalendarSurface();
    await nextTicks();
    assert.match(dom.grid.innerHTML, /Ready planning activity/);
    // Loading shows in the fixed toolbar slot and aria-busy, not as a status line.
    assert.equal(dom.status.textContent, "");
    assert.equal(indicator.dataset.state, "loading");
    assert.equal(indicator.title, "Loading open event slots…");
    assert.equal(dom.grid.getAttribute("aria-busy"), "true");
    finishOverlay({ items: [] });
    await loading;
    assert.equal(dom.status.textContent, "");
    assert.equal(indicator.dataset.state, "idle");
    assert.equal(dom.grid.getAttribute("aria-busy"), "false");
  });

  test("shows open slots on their own layer and flags those on holidays", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      today: "2026-08-10",
      request: async (url) => String(url).includes("/overlays")
        ? {
          items: [
            { provider: "owner-calendar", id: "owner-slot:2026-08-12:midday", startDate: "2026-08-12", endDate: "2026-08-12",
              label: "12:30 Available", category: "Available slot", isAvailableSlot: true },
            { provider: "newsletter-issues-readonly", id: "slot-open", startDate: "2026-08-13", endDate: "2026-08-13",
              label: "Issue 99", status: "planned", isAvailableSlot: true, href: "/newsletter?slotId=slot-open" },
            { provider: "newsletter-issues-readonly", id: "slot-booked", startDate: "2026-08-14", endDate: "2026-08-14",
              label: "Booked issue", status: "scheduled", isAvailableSlot: false, href: "/newsletter?slotId=slot-booked" },
          ],
          sources: {},
        }
        : {
          items: [], alerts: [],
          holidays: [{ startDate: "2026-08-13", endDate: "2026-08-13", kind: "berlin-public-holiday", name: "Example Holiday" }],
        },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    const html = dom.grid.innerHTML;
    assert.match(html, /class="calendar-overlay is-owner-calendar is-available-slot"\s+data-open-day="2026-08-12" title="Open event slot: 12:30 Available"/);
    assert.match(html, /class="calendar-overlay is-newsletter is-available-slot is-holiday-conflict" href="\/newsletter\?slotId=slot-open" title="Free newsletter slot: Issue 99 \(conflicts with Example Holiday\)"/);
    assert.match(html, /<small>Blocked<\/small>/);
    assert.match(html, /class="calendar-overlay is-newsletter" href="\/newsletter\?slotId=slot-booked"/);

    // The Available slots chip hides open slots only; booked dates stay.
    dom.surface.querySelector('[data-layer="available"]').checked = false;
    dom.surface.querySelector('[data-layer="available"]').onchange();
    assert.doesNotMatch(dom.grid.innerHTML, /12:30 Available|Issue 99/);
    assert.match(dom.grid.innerHTML, /Booked issue/);
  });

  test("school holidays block open event slots but never a newsletter slot", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      today: "2026-08-10",
      request: async (url) => String(url).includes("/overlays")
        ? {
          items: [
            { provider: "newsletter-issues-readonly", id: "school-open", startDate: "2026-08-10", endDate: "2026-08-10",
              label: "Weekly #1 · open", status: "planned", isAvailableSlot: true, href: "/newsletter?issueId=school-open" },
            { provider: "newsletter-issues-readonly", id: "school-booked", startDate: "2026-08-11", endDate: "2026-08-11",
              label: "Weekly #2 · Example Sponsor", status: "planned", isAvailableSlot: false, href: "/newsletter?issueId=school-booked" },
            { provider: "owner-calendar", id: "owner-slot:2026-08-11:midday", startDate: "2026-08-11", endDate: "2026-08-11",
              label: "12:30 Available", category: "Available slot", isAvailableSlot: true },
            { provider: "newsletter-issues-readonly", id: "free-day-open", startDate: "2026-08-12", endDate: "2026-08-12",
              label: "Weekly #3 · open", status: "planned", isAvailableSlot: true, href: "/newsletter?issueId=free-day-open" },
            // A day that is both a school and a public holiday: the public holiday still blocks.
            { provider: "newsletter-issues-readonly", id: "public-open", startDate: "2026-08-13", endDate: "2026-08-13",
              label: "Weekly #4 · open", status: "planned", isAvailableSlot: true, href: "/newsletter?issueId=public-open" },
            { provider: "owner-calendar", id: "owner-slot:2026-08-13:midday", startDate: "2026-08-13", endDate: "2026-08-13",
              label: "13:00 Available", category: "Available slot", isAvailableSlot: true },
          ],
          sources: {},
        }
        : {
          items: [], alerts: [],
          holidays: [
            { startDate: "2026-08-10", endDate: "2026-08-11", kind: "berlin-school-holiday", name: "Example school holidays" },
            { startDate: "2026-08-12", endDate: "2026-08-12", kind: "school-free-day", name: "School-free day" },
            { startDate: "2026-08-13", endDate: "2026-08-13", kind: "berlin-school-holiday", name: "Example school break" },
            { startDate: "2026-08-13", endDate: "2026-08-13", kind: "berlin-public-holiday", name: "Example Holiday" },
          ],
        },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    const html = dom.grid.innerHTML;
    const tile = (id) => html.match(new RegExp(`<(a|button)[^>]*class="calendar-overlay[^>]*${id}[^>]*>[\\s\\S]*?</\\1>`))?.[0] || "";

    // A newsletter slot in the school holidays is an ordinary free slot.
    for (const [id, label] of [["school-open", "Weekly #1 · open"], ["free-day-open", "Weekly #3 · open"]]) {
      assert.match(tile(id), new RegExp(`class="calendar-overlay is-newsletter is-available-slot" href="/newsletter\\?issueId=${id}" title="Free newsletter slot: ${label}"`));
      assert.match(tile(id), /<small>Free newsletter slot<\/small>/);
      assert.doesNotMatch(tile(id), /is-holiday-conflict|Blocked|conflicts with/);
    }
    assert.match(tile("school-booked"), /class="calendar-overlay is-newsletter" href="\/newsletter\?issueId=school-booked" title="Weekly #2 · Example Sponsor"/);
    assert.doesNotMatch(tile("school-booked"), /is-holiday-conflict|Blocked/);

    // An open event slot in the school holidays stays blocked, as before.
    assert.match(html, /class="calendar-overlay is-owner-calendar is-available-slot is-holiday-conflict"\s+data-open-day="2026-08-11" title="Open event slot: 12:30 Available \(conflicts with Example school holidays\)"/);

    // A public holiday blocks both kinds of slot, as before, and is the holiday named.
    assert.match(tile("public-open"), /is-available-slot is-holiday-conflict" href="\/newsletter\?issueId=public-open" title="Free newsletter slot: Weekly #4 · open \(conflicts with Example Holiday\)"/);
    assert.match(tile("public-open"), /<small>Blocked<\/small>/);
    assert.match(html, /is-owner-calendar is-available-slot is-holiday-conflict"\s+data-open-day="2026-08-13" title="Open event slot: 13:00 Available \(conflicts with Example Holiday\)"/);

    // The rule does not depend on the School holidays layer being shown.
    dom.surface.querySelector('[data-layer="school"]').checked = false;
    dom.surface.querySelector('[data-layer="school"]').onchange();
    const hidden = dom.grid.innerHTML;
    assert.match(hidden, /class="calendar-overlay is-newsletter is-available-slot" href="\/newsletter\?issueId=school-open"/);
    assert.match(hidden, /is-owner-calendar is-available-slot is-holiday-conflict"\s+data-open-day="2026-08-11"/);
  });

  test("never renders personal calendar events, even vacations and flights", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      today: "2026-08-10",
      request: async (url) => String(url).includes("/overlays")
        ? {
          items: [
            { provider: "owner-calendar", id: "owner-calendar:vacation", startDate: "2026-08-10", endDate: "2026-08-11",
              label: "Vacation", category: "Alexey", slot: "all-day", isAvailableSlot: false },
            { provider: "owner-calendar", id: "owner-calendar:flight", startDate: "2026-08-13", endDate: "2026-08-13",
              label: "Flight to Lisbon", category: "Alexey", slot: "all-day", isAvailableSlot: false },
            { provider: "owner-calendar", id: "owner-slot:2026-08-12:midday", startDate: "2026-08-12", endDate: "2026-08-12",
              label: "12:30 Available", category: "Available slot", isAvailableSlot: true },
          ],
          sources: { "owner-calendar": { state: "connected" } },
        }
        : { items: [], holidays: [], alerts: [] },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    const html = dom.grid.innerHTML;
    assert.doesNotMatch(html, /Vacation|Flight to Lisbon/);
    assert.match(html, /data-day="2026-08-12"[\s\S]*?12:30 Available/);
    assert.equal((html.match(/class="calendar-overlay /g) || []).length, 1);
  });

  test("shows open event slots only from today, never on past days", async () => {
    const dom = createCalendarDom();
    dom.view.value = "week";
    const slot = (date) => ({ provider: "owner-calendar", id: `owner-slot:${date}:midday`, startDate: date, endDate: date,
      label: "12:30 Available", category: "Available slot", isAvailableSlot: true });
    const harness = createPlanningHarness({
      calendar: dom,
      today: "2026-10-14",
      // Even a slot for a past day in the response (a page left open past
      // midnight) stays off the grid.
      request: async (url) => String(url).includes("/overlays")
        ? { items: ["2026-10-12", "2026-10-13", "2026-10-14", "2026-10-16"].map(slot), sources: { "owner-calendar": { state: "connected" } } }
        : { items: [], holidays: [], alerts: [] },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    const html = dom.grid.innerHTML;
    const slotDays = [...html.matchAll(/data-open-day="([^"]+)" title="Open event slot/g)].map((match) => match[1]);
    assert.deepEqual(slotDays, ["2026-10-14", "2026-10-16"]);
  });

  test("a past week shows real items, no open slots and no slot spinner", async () => {
    const dom = createCalendarDom();
    dom.view.value = "week";
    const indicator = dom.surface.setQuery("[data-calendar-indicator]", new TestElement("span"));
    let finishOverlay;
    const harness = createPlanningHarness({
      calendar: dom,
      today: "2026-10-14",
      request: async (url) => {
        if (!String(url).includes("/overlays")) {
          return { items: [calendarEntry({ id: "past-webinar", title: "Past webinar", date: "2026-09-08" })], holidays: [], alerts: [] };
        }
        return new Promise((resolve) => { finishOverlay = resolve; });
      },
    });
    const opening = harness.surface.renderCalendarSurface();
    await nextTicks();
    finishOverlay({ items: [] });
    await opening;
    // Navigate back to the week of Monday 7 September 2026, wholly past.
    for (let week = 0; week < 4; week++) {
      const moving = dom.surface.querySelector("[data-prev]").onclick();
      await nextTicks();
      finishOverlay({ items: [] });
      await moving;
      await nextTicks();
    }
    const pastLoad = dom.surface.querySelector("[data-prev]").onclick();
    await nextTicks();
    assert.match(dom.surface.querySelector("[data-period-heading]").textContent, /Week of September 7, 2026/);
    assert.match(dom.grid.innerHTML, /Past webinar/);
    // Only the newsletter issues are still loading; there is no slot spinner.
    assert.notEqual(indicator.dataset.state, "loading");
    assert.equal(dom.grid.getAttribute("aria-busy"), "false");
    finishOverlay({ items: [
      { provider: "newsletter-issues-readonly", id: "past-issue", startDate: "2026-09-08", endDate: "2026-09-08",
        label: "Weekly #290 · Sponsor", status: "sent", isAvailableSlot: false, href: "/newsletter/past-issue" },
    ], sources: { "newsletter-issues-readonly": { state: "connected" } } });
    await pastLoad;
    await nextTicks();
    assert.match(dom.grid.innerHTML, /Weekly #290 · Sponsor/);
    assert.doesNotMatch(dom.grid.innerHTML, /Open event slot|Available/);
    assert.equal(indicator.dataset.state, "idle");
  });

  test("marks the open-slot source as not connected instead of showing an empty layer", async () => {
    const dom = createCalendarDom();
    const chip = dom.surface.setQuery('[data-layer-chip="available"]', new TestElement("label"));
    const indicator = dom.surface.setQuery("[data-calendar-indicator]", new TestElement("span"));
    const chipStatus = chip.setQuery("[data-layer-chip-status]", new TestElement("span"));
    const reason = "No calendar broker credential is available in this environment.";
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => String(url).includes("/overlays")
        ? { items: [], sources: { "owner-calendar": { state: "not-configured", reason } } }
        : { items: [], holidays: [], alerts: [] },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    assert.equal(chip.classList.contains("is-disconnected"), true);
    assert.equal(chip.title, `Alexey's calendar is not connected, so open event slots are unknown: ${reason}`);
    assert.equal(chipStatus.textContent, ` (not connected: ${reason})`);
    assert.equal(indicator.dataset.state, "warning");
    assert.equal(indicator.title, `Alexey's calendar is not connected: ${reason}`);
    assert.equal(dom.status.textContent, `Alexey's calendar is not connected: ${reason}`);

    // Hiding the layer drops the notice; the chip keeps its disconnected state.
    dom.surface.querySelector('[data-layer="available"]').checked = false;
    dom.surface.querySelector('[data-layer="available"]').onchange();
    assert.equal(dom.status.textContent, "");
    assert.equal(chip.classList.contains("is-disconnected"), true);
  });

  test("keeps Calendar usable when overlays fail and exposes filter and period controls", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => {
        const value = new URL(url);
        if (value.pathname.endsWith("/overlays")) throw new Error("Overlay unavailable");
        return { alerts: [], holidays: [], items: [] };
      },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    assert.match(dom.status.textContent, /Calendar overlays are temporarily unavailable/);
    assert.match(dom.surface.innerHTML, /Europe\/Berlin time/);

    dom.type.value = "webinar";
    dom.type.onchange();
    assert.equal(dom.grid.querySelectorAll(".calendar-item").length, 0);
    dom.layers[0].checked = false;
    dom.layers[0].onchange();
    assert.equal(dom.grid.querySelectorAll(".calendar-item").length, 0);

    dom.view.value = "week";
    await dom.view.onchange();
    await nextTicks();
    assert.match(dom.surface.querySelector("[data-period-heading]").textContent, /Week of/);
    await dom.surface.querySelector("[data-next]").onclick();
    await nextTicks();
    await dom.surface.querySelector("[data-prev]").onclick();
    await nextTicks();
    await dom.surface.querySelector("[data-next]").onclick();
    await nextTicks();
    await dom.surface.querySelector("[data-next]").onclick();
    await nextTicks();
    await dom.surface.querySelector("[data-today]").onclick();
    await nextTicks();
    assert.equal(
      harness.requests.filter((entry) => entry.url.includes("calendar-items?")).length >= 4,
      true,
    );
    expectCalendarRange(
      harness.requests.filter(
        (entry) => new URL(entry.url).pathname === "/api/calendar-items",
      ).at(-1),
      "2026-08-10",
      "2026-08-16",
    );

    assert.equal(dom.pickerPopover.hidden, true);
    dom.pickerToggle.onclick({ stopPropagation() {} });
    assert.equal(dom.pickerPopover.hidden, false);
    assert.equal(dom.pickerToggle.getAttribute("aria-expanded"), "true");

    dom.pickerNextYear.onclick({ stopPropagation() {} });
    assert.equal(dom.pickerYear.textContent, "2027");

    dom.pickerPrevYear.onclick({ stopPropagation() {} });
    assert.equal(dom.pickerYear.textContent, "2026");

    dom.pickerMonthBtns[11].onclick({ stopPropagation() {} });
    assert.equal(dom.pickerPopover.hidden, true);
    await nextTicks();
    assert.equal(dom.surface.querySelector("[data-period-heading]").textContent, "December 2026");
    assert.match(dom.grid.innerHTML, /December 1, 2026/);

    // Nov 1 2026 is a Sunday: the month opens on its first workday, so the
    // previous-month week (Mon Oct 26 - Fri Oct 30) is not shown.
    dom.pickerToggle.onclick({ stopPropagation() {} });
    dom.pickerMonthBtns[10].onclick({ stopPropagation() {} });
    await nextTicks();
    assert.equal(dom.surface.querySelector("[data-period-heading]").textContent, "November 2026");
    assert.doesNotMatch(dom.grid.innerHTML, /Monday, October 26, 2026/);
    assert.doesNotMatch(dom.grid.innerHTML, /Sunday, November 1, 2026/);
    assert.doesNotMatch(dom.grid.innerHTML, /Saturday, November 7, 2026/);
    assert.match(dom.grid.innerHTML, /Monday, November 2, 2026/);
  });

  // Regression guard: weekends were removed from the calendar on purpose and
  // came back once by accident (e7642faf). Both views must stay Monday-Friday.
  test("shows exactly five weekday columns and folds weekend entries into a Friday note", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => {
        const value = new URL(url);
        if (value.pathname.endsWith("/overlays")) return { items: [] };
        return {
          alerts: [],
          holidays: [{ kind: "school-holiday", name: "Weekend school holiday", startDate: "2026-08-15", endDate: "2026-08-16" }],
          items: [
            calendarEntry({ id: "sat", title: "Cohort kickoff", date: "2026-08-15" }),
            calendarEntry({ id: "sun", title: "Hackathon demo", date: "2026-08-16" }),
          ],
        };
      },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    const expectWeekdaysOnly = () => {
      const html = dom.grid.innerHTML;
      const headings = [...html.matchAll(/<strong>([^<]+)<\/strong>/g)].map((match) => match[1]);
      assert.deepEqual(headings, ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]);
      assert.doesNotMatch(html, /Saturday|Sunday/);
      const weeks = html.split(/<div class="calendar-week(?: is-current-week)?">/).slice(1);
      assert.ok(weeks.length > 0);
      for (const week of weeks) {
        assert.equal((week.match(/<section/g) || []).length, 5);
      }
      for (const [, date] of html.matchAll(/data-day="(\d{4}-\d{2}-\d{2})"/g)) {
        const day = new Date(`${date}T00:00:00Z`).getUTCDay();
        assert.ok(day >= 1 && day <= 5, `${date} is a weekend day`);
      }
      // Weekend entries are not dropped: they collapse into a note on Friday.
      assert.match(html, /data-day="2026-08-14"[\s\S]*?calendar-weekend-note" data-open-day="2026-08-15"[\s\S]*?\+ weekend · 2/);
      assert.match(html, /Sat, Aug 15: Cohort kickoff/);
      assert.match(html, /Sun, Aug 16: Hackathon demo/);
      assert.doesNotMatch(html, /Weekend school holiday/);
    };
    expectWeekdaysOnly();
    dom.view.value = "week";
    await dom.view.onchange();
    await nextTicks();
    expectWeekdaysOnly();
    assert.equal((dom.grid.innerHTML.match(/<section/g) || []).length, 5);
  });

  // Aug 1 2026 is a Saturday. The grid starts on Monday Aug 3, so there is no
  // Friday in it to carry that weekend; the note goes on the first Monday.
  test("shows a month's leading weekend as a note on its first Monday", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => {
        const value = new URL(url);
        if (value.pathname.endsWith("/overlays")) return { items: [] };
        return {
          alerts: [],
          holidays: [],
          items: [
            calendarEntry({ id: "sat", title: "Saturday stream", date: "2026-08-01" }),
            calendarEntry({ id: "sun", title: "Sunday demo", date: "2026-08-02" }),
            calendarEntry({ id: "mid", title: "Mid-month weekend", date: "2026-08-08" }),
          ],
        };
      },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    expectCalendarRange(harness.requests.find((entry) => new URL(entry.url).pathname === "/api/calendar-items"), "2026-08-01", "2026-09-06");
    const html = dom.grid.innerHTML;
    assert.doesNotMatch(html, /data-day="2026-08-0[12]"/);
    const monday = html.split('data-day="2026-08-03"')[1].split("<section")[0];
    assert.match(monday, /calendar-weekend-note" data-open-day="2026-08-01"[\s\S]*?\+ weekend · 2/);
    assert.match(monday, /Sat, Aug 1: Saturday stream; Sun, Aug 2: Sunday demo/);
    // Later weekends stay on their Friday; later Mondays carry no note.
    const friday = html.split('data-day="2026-08-07"')[1].split("<section")[0];
    assert.match(friday, /data-open-day="2026-08-08"[\s\S]*?\+ weekend · 1/);
    const nextMonday = html.split('data-day="2026-08-10"')[1].split("<section")[0];
    assert.doesNotMatch(nextMonday, /calendar-weekend-note/);
  });

  test("is read-only: no create or edit, events link to their entities, alerts dismiss", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url, options) => {
        const value = new URL(url);
        if (options.method) return {};
        if (value.pathname.endsWith("/overlays")) return { items: [] };
        return {
          alerts: [{ fingerprint: "calendar-alert", reasonCode: "school-holiday-overlap", severity: "warning", affectedIds: ["card:card-1"] }],
          holidays: [],
          items: [calendarEntry({ id: "card-1", title: "Community webinar · Ada Example", date: "2026-08-13" })],
        };
      },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    // No Add activity button and no activity dialog.
    assert.deepEqual(dom.surface.querySelector("[data-calendar-indicator]").insertedBefore || [], []);
    assert.doesNotMatch(dom.surface.innerHTML, /data-activity-dialog|Add activity|data-day-add-activity/);
    assert.match(dom.grid.innerHTML, /href="\/cards\?cardId=card-1"/);
    assert.match(dom.alerts.innerHTML, /Event falls in the school holidays/);
    assert.match(dom.alerts.innerHTML, /Community webinar · Ada Example \(/);

    await dom.alerts.onclick({ target: { closest: () => ({ dataset: { dismiss: "calendar-alert" } }) } });
    await nextTicks();
    assert.ok(harness.requests.some((entry) => entry.options.method === "POST" && entry.url.endsWith("/alerts/calendar-alert/dismiss")));
    assert.equal(harness.requests.some((entry) => ["PUT", "DELETE"].includes(entry.options.method)), false);
  });

  test("renders load failure recovery", async () => {
    const dom = createCalendarDom();
    let failLoad = false;
    createPlanningHarness({
      calendar: dom,
      request: async (url) => {
        const value = new URL(url);
        if (value.pathname.endsWith("/overlays")) return { items: [] };
        if (failLoad) throw new Error("Calendar offline");
        return { alerts: [], holidays: [], items: [] };
      },
    }).surface.renderCalendarSurface();
    await nextTicks();
    failLoad = true;
    await dom.view.onchange();
    await nextTicks();
    assert.match(dom.status.textContent, /Calendar offline/);
    assert.match(dom.grid.innerHTML, /Calendar unavailable/);
  });

  test("configures and saves calendar overlay settings and connection", async () => {
    const dom = createCalendarDom();
    const calls = [];
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url, options = {}) => {
        const u = String(url);
        calls.push({ url: u, method: options.method || "GET", body: options.body });
        if (u.includes("/api/calendar-items/settings") && options.method === "PUT") {
          return {
            settings: JSON.parse(options.body),
          };
        }
        if (u.includes("/api/calendar-items/settings")) {
          return {
            settings: {
              connectionId: "google-calendar",
              filterNonSlotHours: true,
              filterDtcPlaceholders: true,
              filterTransparent: true,
              filterLunch: true,
              filterRoutines: true,
              filterFitness: true,
              filterCampaigns: true,
              filterBusy: true,
              customKeywords: ["dentist"],
            },
            connections: [
              { connectionId: "google-calendar", title: "google-calendar (primary)" },
              { connectionId: "work-calendar", title: "work-calendar (work)" },
            ],
          };
        }
        if (u.includes("/overlays")) {
          return { items: [] };
        }
        return {
          alerts: [],
          holidays: [],
          items: [],
        };
      },
    });

    await harness.surface.renderCalendarSurface();
    await nextTicks();

    // Click settings button
    await dom.settingsBtn.onclick();
    await nextTicks();

    assert.equal(dom.settingsDialog.open, true);
    assert.equal(dom.settingsForm.elements.connectionId.value, "google-calendar");
    assert.equal(dom.settingsForm.elements.filterNonSlotHours.checked, true);
    assert.equal(dom.settingsForm.elements.filterDtcPlaceholders.checked, true);
    assert.equal(dom.settingsForm.elements.filterTransparent.checked, true);
    assert.equal(dom.settingsForm.elements.filterLunch.checked, true);
    assert.equal(dom.settingsForm.elements.filterBusy.checked, true);
    assert.equal(dom.settingsForm.elements.customKeywords.value, "dentist");

    // Modify settings and submit
    dom.settingsForm.elements.connectionId.value = "work-calendar";
    dom.settingsForm.elements.filterNonSlotHours.checked = false;
    dom.settingsForm.elements.filterDtcPlaceholders.checked = false;
    dom.settingsForm.elements.filterTransparent.checked = false;
    dom.settingsForm.elements.filterLunch.checked = false;
    dom.settingsForm.elements.filterBusy.checked = false;
    dom.settingsForm.elements.customKeywords.value = "dentist\nhaircut";

    await dom.settingsForm.onsubmit({ preventDefault() {} });
    await nextTicks();

    assert.equal(dom.settingsDialog.open, false);
    const putCall = calls.find((c) => c.method === "PUT" && c.url.includes("/api/calendar-items/settings"));
    assert.ok(putCall);
    const sent = JSON.parse(putCall.body);
    assert.equal(sent.connectionId, "work-calendar");
    assert.equal("showAvailableSlots" in sent, false);
    assert.equal(sent.filterNonSlotHours, false);
    assert.equal(sent.filterDtcPlaceholders, false);
    assert.equal(sent.filterTransparent, false);
    assert.equal(sent.filterLunch, false);
    assert.equal(sent.filterBusy, false);
    assert.deepEqual(sent.customKeywords, ["dentist", "haircut"]);
  });

  test("opens day schedule dialog displaying full day schedule, slot availability, and other events", async () => {
    const dom = createCalendarDom();
    const requests = [];
    const harness = createPlanningHarness({
      calendar: dom,
      request: async (url) => {
        const u = String(url);
        requests.push(u);
        if (u.includes("/overlays?from=2026-08-13&to=2026-08-13")) {
          return {
            items: [
              {
                provider: "owner-calendar",
                id: "owner-calendar:evt-morning",
                category: "Alexey",
                label: "09:30–10:30 Team sync",
                startDate: "2026-08-13",
                endDate: "2026-08-13",
                slot: "outside",
                isSlotEvent: false,
              },
              {
                provider: "owner-calendar",
                id: "owner-calendar:evt-podcast",
                category: "Alexey",
                label: "12:30–13:30 Podcast with Guest",
                startDate: "2026-08-13",
                endDate: "2026-08-13",
                slot: "midday",
                isSlotEvent: true,
              },
              {
                provider: "owner-calendar",
                id: "owner-calendar:evt-call",
                category: "Alexey",
                label: "15:00–15:45 Partner discussion",
                startDate: "2026-08-13",
                endDate: "2026-08-13",
                slot: "outside",
                isSlotEvent: false,
              },
            ],
          };
        }
        if (u.includes("/overlays")) {
          return {
            items: [
              {
                provider: "owner-calendar",
                id: "owner-calendar:evt-podcast",
                category: "Alexey",
                label: "12:30–13:30 Podcast with Guest",
                startDate: "2026-08-13",
                endDate: "2026-08-13",
                slot: "midday",
                isSlotEvent: true,
              },
            ],
          };
        }
        return {
          alerts: [],
          holidays: [],
          items: [
            calendarEntry({ id: "activity-1", title: "Community webinar", date: "2026-08-13" }),
          ],
        };
      },
    });

    await harness.surface.renderCalendarSurface();
    await nextTicks();

    // Click on day button for 2026-08-13
    await dom.grid.onclick({
      target: {
        closest: (sel) => {
          if (sel === "[data-open-day]") return { dataset: { openDay: "2026-08-13" } };
          return null;
        },
      },
    });
    await nextTicks();

    assert.equal(dom.dayDialog.open, true);
    assert.match(dom.dayTitle.textContent, /13 August 2026/);
    assert.equal(dom.daySubtitle.textContent, "Berlin time");

    // Verify dayBody contains unified chronological rows & collapsed other calendar events
    assert.match(dom.dayBody.innerHTML, /Midday slot · busy/);
    assert.match(dom.dayBody.innerHTML, /Evening slot · free/);
    assert.match(dom.dayBody.innerHTML, /Podcast with Guest/);
    assert.match(dom.dayBody.innerHTML, /2 other calendar events/);
    assert.match(dom.dayBody.innerHTML, /Team sync/);
    assert.match(dom.dayBody.innerHTML, /Partner discussion/);
    // The event links to its Card in the same tab; owner-calendar events open Google in a new one.
    assert.match(dom.dayBody.innerHTML, /<a class="calendar-day-timeline-title" href="\/cards\?cardId=activity-1">Community webinar<\/a>/);
    assert.doesNotMatch(dom.dayBody.innerHTML, /data-edit|Edit<\/button>/);

    // Click close
    dom.dayClose.onclick();
    assert.equal(dom.dayDialog.open, false);
  });

  test("a past day's schedule lists what happened, with no slots and no calendar request", async () => {
    const dom = createCalendarDom();
    const harness = createPlanningHarness({
      calendar: dom,
      today: "2026-08-14",
      request: async (url) => String(url).includes("/overlays") ? { items: [] } : {
        alerts: [], holidays: [],
        items: [calendarEntry({ id: "past-webinar", title: "Past webinar", date: "2026-08-13" })],
      },
    });
    await harness.surface.renderCalendarSurface();
    await nextTicks();
    const overlayRequests = () => harness.requests.filter((url) => String(url).includes("/overlays")).length;
    const before = overlayRequests();
    await dom.grid.onclick({ target: { closest: (sel) => sel === "[data-open-day]" ? { dataset: { openDay: "2026-08-13" } } : null } });
    await nextTicks();
    assert.equal(dom.dayDialog.open, true);
    assert.equal(overlayRequests(), before, "a past day makes no overlay request");
    assert.match(dom.dayBody.innerHTML, /Past webinar/);
    assert.doesNotMatch(dom.dayBody.innerHTML, /Event Slot|Available/);
  });

  const weeklyIssue = (overrides = {}) => ({
    kind: "weekly",
    label: "Weekly #42",
    issueNumber: 42,
    slots: { primary: { sponsor: "Example Sponsor" }, secondary: {} },
    ...overrides,
  });

  test("renders one row per Newsletter issue with its slot ticks, card, links, and alerts", async () => {
    const dom = createNewsletterDom();
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async () => ({
        alerts: [{ reasonCode: "near-term-open-slot", severity: "warning", issueId: "issue-2" }],
        items: [
          weeklyIssue({
            id: "issue-1",
            planningNote: "Materials confirmed",
            publicUrl: "https://example.invalid/campaign/42",
            publicationDate: "2026-08-21",
            status: "scheduled",
            slots: { primary: { sponsor: "Example Sponsor" }, secondary: { sponsor: "Second <Sponsor>" } },
            cardId: "card-1",
            card: { id: "card-1", title: "21 Aug · #42", stage: "preparation", status: "active", anchorDate: "2026-08-20", taskCount: 6, openTaskCount: 4 },
          }),
          weeklyIssue({
            id: "issue-2",
            label: "Weekly #43",
            issueNumber: 43,
            publicationDate: "2026-08-28",
            status: "planned",
            slots: { primary: {}, secondary: {} },
            card: null,
            cardDueDate: "2026-08-20",
          }),
          {
            id: "issue-3",
            kind: "standalone",
            label: "Stand-alone newsletter",
            publicationDate: "2026-08-26",
            status: "planned",
            slots: { primary: { sponsor: "Solo Sponsor" } },
            cardId: "card-gone",
            card: null,
          },
        ],
      }),
    });
    await harness.surface.renderNewsletterSurface();
    assert.deepEqual(harness.routeTitles, ["Newsletter"]);
    assert.equal(dom.status.textContent, "");
    assert.match(dom.alerts.innerHTML, /A slot needs a sponsor soon/);
    assert.match(dom.alerts.innerHTML, /Weekly #43 \(28 Aug\)/);
    const html = dom.slots.innerHTML;
    assert.match(
      html,
      /<h4><a class="newsletter-issue-link" href="\/newsletter\/issue-1"\s*title="Open issue page"><span>Weekly #42<\/span><\/a>\s*<button type="button" class="newsletter-issue-edit dk-hit" data-edit="issue-1"\s*title="Edit issue details">Edit<\/button><\/h4>/,
    );
    // Every row's date column: the date, then kind and distance from today.
    assert.equal(html.match(/class="newsletter-relative-badge"/g).length, 3);
    for (const [kind, distance] of [["Weekly", "in 8d"], ["Weekly", "in 2w"], ["Stand-alone", "in 13d"]]) {
      assert.match(html, new RegExp(`newsletter-kind-badge">${kind}</small>\\s*<span class="newsletter-relative-badge">${distance}</span>`));
    }
    // A scheduled issue's booked slots: the sponsor (click to change) and a remove button.
    assert.match(html, /data-slot-book="primary" data-issue-id="issue-1"[^>]*title="Change sponsor"[^>]*><strong>Primary:<\/strong> Example Sponsor<\/button>/);
    assert.match(html, /<strong>Secondary:<\/strong> Second &lt;Sponsor&gt;<\/button>/);
    assert.match(html, /data-slot-release="secondary" data-issue-id="issue-1"\s+aria-label="Remove Second &lt;Sponsor&gt; from the secondary slot of Weekly #42"/);
    // Open slots are booking buttons.
    assert.match(html, /data-slot-book="primary" data-issue-id="issue-2"[^>]*><strong>Primary:<\/strong> \+ sponsor<\/button>/);
    assert.match(html, /data-slot-book="secondary" data-issue-id="issue-2"[^>]*><strong>Secondary:<\/strong> \+ sponsor<\/button>/);
    assert.doesNotMatch(html, /data-slot-release="[a-z]+" data-issue-id="issue-2"/);
    // A stand-alone issue has one slot, named Sponsor.
    assert.match(html, /data-slot-book="primary" data-issue-id="issue-3"[^>]*><strong>Sponsor:<\/strong> Solo Sponsor<\/button>/);
    assert.doesNotMatch(html, /data-slot-book="secondary" data-issue-id="issue-3"/);
    assert.doesNotMatch(html, /type="checkbox"/, "slots are buttons, not ticks");
    assert.match(html, /href="\/cards\?cardId=card-1"\s+title="Open card: 21 Aug · #42">/);
    assert.doesNotMatch(html, />21 Aug · #42</, "the chip does not repeat the Card title the row already shows");
    assert.match(html, /Preparation ·\s+<span class="dk-mono">4\/6<\/span> open/);
    assert.match(html, /data-card-date-mismatch><span class="newsletter-card-chip__warning-label">Card dated <\/span>\s*20 Aug/);
    assert.match(html, /Card unavailable/);
    assert.doesNotMatch(html, /Open campaign|More actions/, "the campaign link lives in the issue's details, not on the row");
    // No Card yet: when the daily run makes it, and a button to make it now.
    assert.match(html, /<span class="newsletter-card-due" data-card-due>Card in 7 days<\/span>/);
    assert.match(html, /data-create-card="issue-2"\s+aria-label="Create the card for Weekly #43 now">Create card now<\/button>/);
    assert.doesNotMatch(html, /data-create-card="issue-(1|3)"/);
    assert.doesNotMatch(html, /data-card-link|Link card/);
    const range = new URL(harness.requests[0].url).searchParams;
    assert.match(harness.requests[0].url, /\/api\/newsletter-issues\?/);
    assert.equal(range.get("from"), "2026-08-13");
    assert.equal(range.get("to"), null, "Upcoming runs from today with no end");
  });

  test("links every planner row to the issue's own page, past and upcoming", async () => {
    const dom = createNewsletterDom();
    const upcoming = weeklyIssue({ id: "issue-up", label: "Weekly #42", publicationDate: "2026-08-21", status: "planned" });
    const past = weeklyIssue({ id: "issue-past", label: "Weekly #40", publicationDate: "2026-08-01", status: "sent" });
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (url) => (new URL(String(url)).searchParams.get("to")
        ? { alerts: [], items: [past] }
        : { alerts: [], items: [upcoming] }),
    });
    await harness.surface.renderNewsletterSurface();
    assert.match(dom.slots.innerHTML, /class="newsletter-issue-link" href="\/newsletter\/issue-up"\s*title="Open issue page"/);

    dom.viewPast.onclick();
    await nextTicks();
    assert.match(dom.slots.innerHTML, /class="newsletter-issue-link" href="\/newsletter\/issue-past"\s*title="Open issue page"/);
  });

  test("a failed load for a view the user already left does not replace the current view", async () => {
    const dom = createNewsletterDom();
    const upcoming = weeklyIssue({ id: "issue-up", label: "Weekly #42", publicationDate: "2026-08-21", status: "planned" });
    const past = weeklyIssue({ id: "issue-past", label: "Weekly #40", publicationDate: "2026-08-01", status: "sent" });
    const pending = [];
    const harness = createPlanningHarness({
      newsletter: dom,
      request: (url) => new Promise((resolve, reject) => {
        pending.push({ past: Boolean(new URL(String(url)).searchParams.get("to")), resolve, reject });
      }),
    });
    const first = harness.surface.renderNewsletterSurface();
    await nextTicks();
    dom.viewPast.onclick();
    await nextTicks();
    assert.equal(pending.length, 2);
    assert.deepEqual(pending.map((entry) => entry.past), [false, true]);

    pending[1].resolve({ alerts: [], items: [past] });
    await nextTicks();
    pending[0].reject(new Error("upstream timeout"));
    await first;
    await nextTicks();

    assert.match(dom.slots.innerHTML, /href="\/newsletter\/issue-past"/);
    assert.doesNotMatch(dom.slots.innerHTML, /Newsletter schedule unavailable/);
    assert.equal(dom.status.textContent, "");
  });

  test("two loads of the same view resolve to the latest response", async () => {
    const dom = createNewsletterDom();
    const pending = [];
    const harness = createPlanningHarness({
      newsletter: dom,
      request: () => new Promise((resolve, reject) => pending.push({ resolve, reject })),
    });
    const first = harness.surface.renderNewsletterSurface();
    await nextTicks();
    dom.viewUpcoming.onclick();
    await nextTicks();
    assert.equal(pending.length, 2);

    pending[1].resolve({ alerts: [], items: [weeklyIssue({ id: "issue-new", label: "Weekly #43", publicationDate: "2026-08-28" })] });
    await nextTicks();
    pending[0].resolve({ alerts: [], items: [weeklyIssue({ id: "issue-old", label: "Weekly #42", publicationDate: "2026-08-21" })] });
    await first;
    await nextTicks();
    assert.match(dom.slots.innerHTML, /href="\/newsletter\/issue-new"/);
    assert.doesNotMatch(dom.slots.innerHTML, /issue-old/);

    // The latest load failing still shows the honest failure state.
    dom.viewUpcoming.onclick();
    await nextTicks();
    pending[2].reject(new Error("upstream timeout"));
    await nextTicks();
    assert.match(dom.slots.innerHTML, /Newsletter schedule unavailable/);
    assert.equal(dom.status.textContent, "Could not load newsletter schedule: upstream timeout");
  });

  test("the issue page shows one issue's details with company, doc, stats, and card links", async () => {
    const dom = createNewsletterDom();
    const issue = {
      id: "22510fb3-4c75",
      kind: "weekly",
      label: "Weekly #42",
      issueNumber: 42,
      publicationDate: "2026-08-21",
      publicationTime: "14:00",
      status: "sent",
      publicUrl: "https://example.invalid/campaign/42",
      links: [{ name: "Planning doc", url: "https://docs.example.invalid/nl-42" }],
      slots: {
        primary: {
          sponsor: "Primary Sponsor",
          organizationId: "org-1",
          documentUrl: "https://docs.example.invalid/placement",
        },
        secondary: { sponsor: "Plain Sponsor" },
      },
      stats: { sent: 1000, opens: 500, openRate: 50 },
      card: { id: "card-1", title: "21 Aug · #42", stage: "done", status: "archived", anchorDate: "2026-08-21", taskCount: 6, openTaskCount: 0 },
    };
    const harness = createPlanningHarness({
      newsletter: dom,
      route: { params: new URLSearchParams({ issueId: "22510fb3-4c75" }) },
      request: async (url) => {
        // The email draft is read beside the issue; this issue has none yet.
        if (/\/api\/newsletter-issues\/22510fb3-4c75\/draft$/.test(String(url))) {
          throw Object.assign(new Error("No draft"), { code: "draft_missing" });
        }
        assert.match(String(url), /\/api\/newsletter-issues\/22510fb3-4c75$/);
        return issue;
      },
    });
    await harness.surface.renderNewsletterSurface();
    assert.deepEqual(harness.routeTitles, ["Newsletter"]);
    const html = dom.surface.innerHTML;
    assert.match(html, /<article class="dk-record" data-issue-details>/);
    assert.match(html, /<a class="dk-record__back" href="\/newsletter">.*<span>Newsletter<\/span><\/a>/, "the way back names the planner");
    assert.match(html, /<p class="dk-record__context">Weekly issue<\/p><h1 class="dk-record__title" id="newsletter-issue-title"[^>]*>Weekly #42<\/h1>/);
    // One state badge, then the send day and time as plain facts.
    assert.equal(html.match(/class="dk-badge/g).length, 1);
    assert.match(html, /<span class="dk-badge dk-badge--success" data-issue-status>Sent<\/span>/);
    assert.match(html, /data-issue-date>Fri, 21 Aug 2026<\/span><span class="dk-record__fact">14:00 Berlin<\/span>/);
    // The heading already says the kind and the number: no fact repeats them.
    assert.doesNotMatch(html, /<dt>(Number|Kind|Date)<\/dt>/);
    assert.equal(html.match(/#42/g).length, 1, "the issue number is said once");
    assert.match(html, /<span class="newsletter-issue-slot__name">Primary<\/span>\s*<span class="newsletter-issue-slot__who"><span class="newsletter-issue-slot__sponsor"><a href="\/sponsors\/companies\/org-1">Primary Sponsor<\/a><\/span><a class="newsletter-issue-slot__doc" href="https:\/\/docs.example.invalid\/placement" target="_blank" rel="noreferrer">Sponsor document<\/a>/);
    assert.match(html, /<span class="newsletter-issue-slot__sponsor">Plain Sponsor<\/span>/, "a sponsor without a company stays plain text");
    assert.doesNotMatch(html, /data-slot-book|data-slot-release/, "a sent issue's slots are read-only");
    assert.match(html, /<dt>Links<\/dt><dd><span class="newsletter-issue-links" data-issue-links><a href="https:\/\/example.invalid\/campaign\/42" data-issue-campaign-link target="_blank" rel="noreferrer">Sent campaign<\/a><a href="[^"]+" target="_blank" rel="noreferrer">Planning doc<\/a>/);
    assert.match(html, /<h2 class="dk-record__section-title">Performance<\/h2><dl class="dk-dl" data-issue-stats><dt>Sent<\/dt><dd>1,000<\/dd><dt>Opens<\/dt><dd>500 \(50%\)<\/dd><\/dl>/);
    assert.match(html, /<dt>Card<\/dt><dd><a href="\/cards\?cardId=card-1" data-issue-card-link>Open card<\/a><span class="dk-dl__note">Done, all 6 tasks done<\/span><\/dd>/);
    // A sent issue has no step left and offers no draft to start.
    assert.match(html, /class="dk-next dk-next--idle"[^>]*>.*Sent\. Nothing is due on this issue\./);
    assert.doesNotMatch(html, /data-start-draft|dk-button--primary/);
    assert.match(html, /data-issue-edit>Edit issue<\/button>/);
    assert.doesNotMatch(html, /Markdown/, "the retired Markdown preview link is gone");
  });

  test("the issue page loads in the record's shape, reads the issue and its draft together, then shows the issue", async () => {
    const dom = createNewsletterDom();
    let resolveIssue;
    const harness = createPlanningHarness({
      newsletter: dom,
      route: { params: new URLSearchParams({ issueId: "22510fb3-4c75" }) },
      request: (url) => (String(url).endsWith("/draft")
        ? Promise.reject(Object.assign(new Error("No draft"), { code: "draft_missing" }))
        : new Promise((resolve) => {
          resolveIssue = resolve;
        })),
    });
    const rendering = harness.surface.renderNewsletterSurface();
    assert.match(dom.surface.innerHTML, /data-issue-loading/);
    assert.match(dom.surface.innerHTML, /<a class="dk-record__back" href="\/newsletter">/, "the way back is there while it loads");
    assert.match(dom.surface.innerHTML, /Loading newsletter issue…<\/h1>/, "the loading state names the record");
    assert.doesNotMatch(dom.surface.innerHTML, /data-issue-details/, "no issue content before the data arrives");
    // The issue and its email draft are read together: one loading state.
    assert.deepEqual(
      harness.requests.map((entry) => String(entry.url).replace(/^.*\/api\//, "/api/")).sort(),
      ["/api/newsletter-issues/22510fb3-4c75", "/api/newsletter-issues/22510fb3-4c75/draft"],
    );
    resolveIssue({
      id: "22510fb3-4c75",
      kind: "weekly",
      label: "Weekly #42",
      publicationDate: "2026-08-21",
      status: "drafting",
      slots: {},
    });
    await rendering;
    const html = dom.surface.innerHTML;
    assert.doesNotMatch(html, /data-issue-loading|Loading newsletter issue/, "the loading state is gone once the issue arrives");
    assert.match(html, /data-issue-details/);
    // No draft yet: the next step starts it, with the page's one filled button.
    assert.match(html, /<p class="dk-next__text">Start the email draft<\/p>/);
    assert.equal(html.match(/dk-button--primary/g).length, 1);
    assert.match(html, /class="dk-button dk-button--primary" data-start-draft>Start the draft<\/button>/);
    assert.match(html, /<span class="dk-record__fact">in 8 days<\/span>/, "the head says how far the send day is");
  });

  test("the issue page drops empty facts and offers to book an open slot", async () => {
    const dom = createNewsletterDom();
    const issue = {
      id: "issue-solo",
      kind: "standalone",
      label: "Stand-alone newsletter",
      publicationDate: "2026-08-26",
      status: "planned",
      cardDueDate: "2026-08-14",
      slots: { primary: {} },
    };
    const harness = createPlanningHarness({
      newsletter: dom,
      route: { params: new URLSearchParams({ issueId: "issue-solo" }) },
      request: async () => issue,
    });
    await harness.surface.renderNewsletterSurface();
    const html = dom.surface.innerHTML;
    assert.match(html, /<p class="dk-record__context">Stand-alone email<\/p>/);
    assert.doesNotMatch(html, /Performance<|data-issue-stats>|data-issue-links|<dt>Links|<dt>Note/, "no empty rows or sections");
    assert.match(html, /<h2 class="dk-record__section-title">Sponsor<\/h2>/);
    assert.match(html, /<span class="newsletter-issue-slot__name">Slot<\/span>\s*<span class="newsletter-issue-slot__who"><span class="newsletter-issue-slot__open">Open<\/span>/);
    assert.match(html, /data-slot-book="primary" data-issue-id="issue-solo" aria-label="Book a sponsor for the sponsor slot of Stand-alone newsletter">Book a sponsor<\/button>/);
    assert.match(html, /<dt>Card<\/dt><dd><span data-no-card>Not created yet\. The daily run creates it tomorrow\.<\/span><\/dd>/);
    assert.match(html, /role="menuitem" data-issue-create-card>Create card now<\/button>/, "creating the card early is a More menu item");
    assert.doesNotMatch(html, /data-issue-card-link/);
  });

  test("an unknown issue id says which record is missing and offers the way back", async () => {
    const dom = createNewsletterDom();
    const harness = createPlanningHarness({
      newsletter: dom,
      route: { params: new URLSearchParams({ issueId: "not-an-issue" }) },
      request: async () => {
        throw Object.assign(new Error("Not found"), { status: 404 });
      },
    });
    await harness.surface.renderNewsletterSurface();
    const html = dom.surface.innerHTML;
    assert.match(html, /data-issue-notfound>[\s\S]*<a class="dk-record__back" href="\/newsletter">[\s\S]*>Newsletter issue not found<\/h1>/);
    assert.doesNotMatch(html, /data-issue-details|"error"|data-issue-retry/, "no raw error reaches the page");
  });

  test("a failed issue load says so and offers Retry and the way back instead of raw JSON", async () => {
    const dom = createNewsletterDom();
    let attempts = 0;
    const harness = createPlanningHarness({
      newsletter: dom,
      route: { params: new URLSearchParams({ issueId: "issue-x" }) },
      request: async (url) => {
        if (String(url).endsWith("/draft")) throw Object.assign(new Error("No draft"), { code: "draft_missing" });
        attempts += 1;
        if (attempts === 1) throw new Error("Storage unavailable");
        return { id: "issue-x", kind: "weekly", label: "Weekly #7", publicationDate: "2026-08-21", status: "planned", slots: {} };
      },
    });
    await harness.surface.renderNewsletterSurface();
    const html = dom.surface.innerHTML;
    assert.match(html, />Newsletter issue unavailable<\/h1>/);
    assert.match(html, /Storage unavailable/);
    assert.match(html, /<a class="dk-record__back" href="\/newsletter">/);
    assert.match(html, /data-issue-retry>Retry<\/button>/);
    // Retry reads the issue again in place.
    const retry = new TestElement("button");
    retry.closest = (selector) => (selector === "[data-issue-retry]" ? retry : null);
    for (const listener of dom.surface.listeners.get("click")) listener({ target: retry });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(dom.surface.innerHTML, /data-issue-details[\s\S]*Weekly #7/);
  });

  test("removes a slot's sponsor from the row after confirming, and again when done tasks would stay", async () => {
    const dom = createNewsletterDom();
    let issue = weeklyIssue({ id: "issue-1", version: 3, publicationDate: "2026-08-21", status: "planned" });
    const deletes = [];
    const prompts = [];
    const originalConfirm = globalThis.confirm;
    globalThis.confirm = (message) => {
      prompts.push(message);
      return true;
    };
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (url, options = {}) => {
        if (options.method === "DELETE") {
          const body = JSON.parse(options.body);
          deletes.push({ url, body });
          if (!body.confirmSlotRemoval) {
            throw Object.assign(new Error("Releasing the slot keeps 1 completed Task"), { code: "slot-has-completed-tasks" });
          }
          issue = { ...issue, slots: { ...issue.slots, primary: {} }, version: issue.version + 1 };
          return issue;
        }
        return { alerts: [], items: [issue] };
      },
    });
    try {
      await harness.surface.renderNewsletterSurface();
      const [click] = dom.slots.listeners.get("click");
      const remove = {
        disabled: false,
        dataset: { slotRelease: "primary", issueId: "issue-1" },
        closest(selector) { return selector === "[data-slot-release]" ? this : null; },
      };
      dom.slots.contains = () => true;
      click({ target: remove, preventDefault() {} });
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.match(prompts[0], /Remove Example Sponsor from the primary slot of Weekly #42\?/);
      assert.equal(prompts.length, 2, "asks again because done tasks stay");
      assert.match(String(deletes[0].url), /\/api\/newsletter-issues\/issue-1\/slots\/primary$/);
      assert.deepEqual(deletes.map(({ body }) => body), [{ version: 3 }, { version: 3, confirmSlotRemoval: true }]);
    } finally {
      globalThis.confirm = originalConfirm;
    }
  });

  test("Create card now posts the issue version and reloads the row with its card", async () => {
    const dom = createNewsletterDom();
    let issue = weeklyIssue({ id: "issue-5", version: 4, publicationDate: "2026-12-07", status: "planned", card: null, cardDueDate: "2026-11-16" });
    const posts = [];
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (url, options = {}) => {
        if (options.method === "POST") {
          posts.push({ url: String(url), body: JSON.parse(options.body) });
          issue = { ...issue, version: 5, cardId: "card-5", cardDueDate: null,
            card: { id: "card-5", title: "7 Dec", stage: "preparation", status: "active", anchorDate: "2026-12-07", taskCount: 3, openTaskCount: 3 } };
          return issue;
        }
        return { alerts: [], items: [issue] };
      },
    });
    await harness.surface.renderNewsletterSurface();
    assert.match(dom.slots.innerHTML, /Card in \d+ days/);
    const button = { disabled: false, dataset: { createCard: "issue-5" } };
    dom.slots.onclick({ target: { closest: (selector) => (selector === "[data-create-card]" ? button : null) } });
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.match(posts[0].url, /\/api\/newsletter-issues\/issue-5\/card$/);
    assert.deepEqual(posts[0].body, { version: 4 });
    assert.match(dom.slots.innerHTML, /href="\/cards\?cardId=card-5"/);
    assert.doesNotMatch(dom.slots.innerHTML, /data-create-card/);
  });

  test("supports Newsletter week grouping, filtering, create/edit, and slot fields", async () => {
    const dom = createNewsletterDom();
    const items = [
      weeklyIssue({
        id: "issue-1",
        label: "Weekly #7",
        issueNumber: 7,
        cardId: "card-1",
        publicationDate: "2026-08-21",
        status: "planned",
        version: 3,
        slots: { primary: { sponsor: "Sponsor A", sheetId: "NL-7" }, secondary: {} },
      }),
    ];
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (_url, options) =>
        options.method ? {} : { alerts: [], items },
    });
    await harness.surface.renderNewsletterSurface();
    // One fixed view: issues by month, no filter bar.
    assert.match(dom.slots.innerHTML, /<h3>August 2026<\/h3>/);
    assert.doesNotMatch(dom.surface.innerHTML, /Filter &amp; group|Filter & group|data-booked|data-status/);

    dom.surface.querySelector("[data-newsletter-add]").onclick();
    assert.equal(dom.dialog.open, true);
    assert.equal(dom.form.elements.kind.value, "weekly");

    dom.slots.onclick({ target: { closest: (selector) => (selector === "[data-edit]" ? { dataset: { edit: "issue-1" } } : null) } });
    assert.equal(dom.form.elements.issueNumber.value, 7);
    assert.equal(dom.form.elements.version.value, 3);
    assert.equal(dom.form.elements.primaryDocumentUrl.value, "");
    assert.equal(dom.form.elements.kind.disabled, true);

    dom.form.elements.secondaryDocumentUrl.value = "https://docs.example.com/b";
    dom.form.formEntries = [
      ["id", "issue-1"],
      ["version", "3"],
      ["kind", "weekly"],
      ["issueNumber", "8"],
      ["publicationDate", "2026-08-22"],
      ["status", "scheduled"],
      ["secondaryDocumentUrl", "https://docs.example.com/b"],
    ];
    await dom.surface.querySelector("[data-save]").onclick({ preventDefault() {} });
    const update = harness.requests.find((entry) => entry.options.method === "PUT");
    assert.match(update.url, /newsletter-issues\/issue-1$/);
    assert.deepEqual(JSON.parse(update.options.body), {
      issueNumber: 8,
      publicationDate: "2026-08-22",
      status: "scheduled",
      version: 3,
      slots: {
        primary: { sponsor: "Sponsor A", sheetId: "NL-7" },
        secondary: { documentUrl: "https://docs.example.com/b" },
      },
    });
    assert.equal(dom.dialog.open, false);
  });

  test("renders honest Newsletter empty/failure states and retains failed form edits", async () => {
    const emptyDom = createNewsletterDom();
    const emptyHarness = createPlanningHarness({
      newsletter: emptyDom,
      request: async () => ({ alerts: [], items: [] }),
    });
    await emptyHarness.surface.renderNewsletterSurface();
    assert.match(emptyDom.slots.innerHTML, /No upcoming issues/);
    // The empty schedule repeats the create action as a secondary button.
    assert.match(emptyDom.slots.innerHTML, /dk-button--secondary[^"]*collection-empty-action"[^>]*data-newsletter-add-first[^>]*>[\s\S]*Add the first issue/);
    assert.doesNotMatch(emptyDom.slots.innerHTML, /data-dk-create/);
    // Add issue follows the view tabs, not the page header's corner.
    const [headerHtml, bodyHtml] = emptyDom.surface.innerHTML.split('<div class="newsletter-toolbar">');
    assert.doesNotMatch(headerHtml, /Add issue/);
    assert.match(bodyHtml, /^[\s\S]*?newsletter-views[\s\S]*?<\/div>\s*<button[^>]*data-dk-create[^>]*data-newsletter-add[\s\S]*?Add issue/);
    emptyDom.slots.onclick({ target: { closest: (selector) => (selector === "[data-newsletter-add-first]" ? {} : null), classList: {} } });
    assert.equal(emptyDom.dialog.open, true);

    const failureDom = createNewsletterDom();
    let loadSucceeded = false;
    const failureHarness = createPlanningHarness({
      newsletter: failureDom,
      request: async (_url, options) => {
        if (options.method) throw new Error("Issue conflict");
        if (loadSucceeded) return { alerts: [], items: [] };
        throw new Error("Newsletter offline");
      },
    });
    await failureHarness.surface.renderNewsletterSurface();
    assert.match(failureDom.status.textContent, /Newsletter offline/);
    assert.match(failureDom.slots.innerHTML, /Newsletter schedule unavailable/);

    loadSucceeded = true;
    failureDom.dialog.showModal();
    failureDom.form.formEntries = [
      ["kind", "weekly"],
      ["publicationDate", "2026-08-30"],
    ];
    await failureDom.surface.querySelector("[data-save]").onclick({
      preventDefault() {},
    });
    assert.equal(
      failureDom.form.querySelector('[role="alert"]').textContent,
      "Could not save the issue: Issue conflict",
    );
  });

  test("shows Upcoming by default and Past as its own read-only view, newest first", async () => {
    const dom = createNewsletterDom();
    const upcoming = [
      weeklyIssue({ id: "issue-1", publicationDate: "2026-08-15", label: "Issue 10 Upcoming Planned", status: "planned" }),
      weeklyIssue({ id: "issue-5", publicationDate: "2026-09-28", label: "Issue 13 In Review", status: "review" }),
    ];
    const past = [
      weeklyIssue({ id: "issue-3", publicationDate: "2026-06-01", label: "Issue 7 Sent", status: "sent",
        slots: { primary: { sponsor: "Old <Sponsor>" }, secondary: { sponsor: "Second", organizationId: "org-2" } } }),
      weeklyIssue({ id: "issue-4", publicationDate: "2026-08-01", label: "Issue 9 Sent", status: "sent",
        cardId: "card-9", card: { id: "card-9", title: "1 Aug", stage: "done", status: "archived", anchorDate: "2026-08-01", taskCount: 5, openTaskCount: 0 } }),
    ];
    const urls = [];
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (url) => {
        urls.push(new URL(String(url)).searchParams);
        return { alerts: [{ reasonCode: "card-unavailable", severity: "error", issueId: "issue-4" }], items: urls.at(-1).get("to") ? past : upcoming };
      },
    });
    await harness.surface.renderNewsletterSurface();
    assert.equal(urls[0].get("from"), "2026-08-13");
    assert.equal(urls[0].get("to"), null);
    assert.match(dom.slots.innerHTML, /Issue 10 Upcoming Planned/);
    assert.doesNotMatch(dom.slots.innerHTML, /Issue 9 Sent/);
    assert.match(dom.alerts.innerHTML, /card is missing/);

    dom.viewPast.onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.deepEqual([urls.at(-1).get("from"), urls.at(-1).get("to")], ["2000-01-01", "2026-08-12"]);
    const html = dom.slots.innerHTML;
    assert.ok(html.indexOf("August 2026") < html.indexOf("June 2026"), "newest month first");
    assert.match(html, /<strong>Primary:<\/strong> Old &lt;Sponsor&gt;<\/span> <span class="newsletter-past-sponsor"><strong>Secondary:<\/strong> <a href="\/sponsors\/companies\/org-2">Second<\/a>/);
    assert.match(html, /href="\/cards\?cardId=card-9"/);
    assert.doesNotMatch(html, /data-slot-book|data-slot-release|data-create-card|data-edit=/, "past rows are read-only");
    assert.equal(dom.alerts.innerHTML, "", "past issues raise no alerts");

    // An account that cannot open the CRM reads the sponsor's name unlinked.
    setAccessRole("operator");
    try {
      dom.viewPast.onclick();
      await new Promise((r) => setTimeout(r, 0));
    } finally {
      setAccessRole("admin");
    }
    assert.match(dom.slots.innerHTML, /<strong>Secondary:<\/strong> Second<\/span>/);
    assert.doesNotMatch(dom.slots.innerHTML, /\/sponsors\//);
    dom.viewPast.onclick();
    await new Promise((r) => setTimeout(r, 0));

    dom.viewUpcoming.onclick();
    await new Promise((r) => setTimeout(r, 0));
    assert.match(dom.slots.innerHTML, /Issue 13 In Review/);
  });

  test("the issue name opens a details-only dialog that links the campaign", async () => {
    const dom = createNewsletterDom();
    let issue = {
      id: "issue-edit",
      kind: "weekly",
      publicationDate: "2026-08-25",
      publicationTime: "14:00",
      issueNumber: 16,
      label: "Weekly #16",
      status: "drafting",
      version: 3,
      publicUrl: "https://example.com/campaign-16",
      slots: { primary: { sponsor: "Example" }, secondary: {} },
    };
    let lastPutPayload = null;
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (url, options) => {
        if (options?.method === "PUT") {
          lastPutPayload = JSON.parse(options.body);
          issue = { ...issue, ...lastPutPayload };
          return issue;
        }
        return { alerts: [], items: [issue] };
      },
    });
    await harness.surface.renderNewsletterSurface();
    assert.doesNotMatch(dom.slots.innerHTML, /data-compose|Compose|data-preview|data-schedule|newsletter-overflow|More actions/);
    assert.match(dom.slots.innerHTML, /<button type="button" class="newsletter-issue-edit dk-hit" data-edit="issue-edit"\s+title="Edit issue details">Edit<\/button>/);

    dom.slots.onclick({
      target: {
        closest: (selector) => (selector === "[data-edit]" ? { dataset: { edit: "issue-edit" } } : null),
      },
    });
    assert.equal(dom.dialog.open, true);
    assert.equal(dom.dialog.querySelector("[data-dialog-title]").textContent, "Weekly #16");
    const campaign = dom.dialog.querySelector("[data-campaign-link]");
    assert.equal(campaign.hidden, false);
    assert.equal(campaign.href, "https://example.com/campaign-16");

    dom.form.elements.status.value = "scheduled";
    await dom.surface.querySelector("[data-save]").onclick({ preventDefault() {} });
    assert.equal(lastPutPayload.status, "scheduled");
    assert.equal(lastPutPayload.version, 3);
  });

  test("renders Mailchimp and per-slot stats on Past and Upcoming rows and edits them in the dialog", async () => {
    const dom = createNewsletterDom();
    let issue = weeklyIssue({
      id: "issue-stats",
      publicationDate: "2026-08-25",
      issueNumber: 297,
      label: "Weekly #297",
      status: "sent",
      version: 2,
      stats: {
        sent: 99714,
        opens: 34886,
        openRate: 34.99,
        clicks: 831,
        uniqueClicks: 651,
        clickRate: 2.38,
      },
      slots: {
        primary: {
          sponsor: "VectorAI DB",
          stats: {
            clicks: 831,
            uniqueClicks: 651,
            clickRate: 2.38,
            linkedinImpressions: 8080,
            linkedinClicks: 109,
            linkedinCtr: 1.35,
            linkedinPostUrl: "https://www.linkedin.com/feed/update/urn:li:activity:7446932215609192448/",
            xImpressions: 2916,
            xClicks: 0,
            xCtr: 0,
            xPostUrl: "https://x.com/DataTalksClub/status/2041170969592254836",
          },
        },
        secondary: {
          sponsor: "Astronomer",
          stats: {
            clicks: 273,
            uniqueClicks: 185,
            clickRate: 0.78,
            linkedinImpressions: 2639,
            linkedinClicks: 49,
            linkedinCtr: 1.86,
          },
        },
      },
    });
    let savedBody = null;
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (_url, options) => {
        if (options?.method === "PUT") {
          savedBody = JSON.parse(options.body);
          issue = { ...issue, ...savedBody };
          return issue;
        }
        return { alerts: [], items: [issue] };
      },
    });
    await harness.surface.renderNewsletterSurface();
    const html = dom.slots.innerHTML;
    assert.match(html, /<strong>Mailchimp:<\/strong> 99,714 sent · 34,886 opens \(34\.99%\) · 831 clicks \(651 unique, 2\.38% CTR\)/);
    assert.match(html, /<strong>Primary \(VectorAI DB\) stats:<\/strong> Newsletter 831 clicks \(651 unique, 2\.38% CTR\) · <a href="https:\/\/www\.linkedin\.com\/feed\/update\/urn:li:activity:7446932215609192448\/"[^>]*>LinkedIn<\/a>: 8,080 views \/ 109 clicks \(1\.35% CTR\) · <a href="https:\/\/x\.com\/DataTalksClub\/status\/2041170969592254836"[^>]*>X<\/a>: 2,916 views \/ 0 clicks \(0% CTR\)/);
    assert.match(html, /<strong>Secondary \(Astronomer\) stats:<\/strong> Newsletter 273 clicks \(185 unique, 0\.78% CTR\) · LinkedIn: 2,639 views \/ 49 clicks \(1\.86% CTR\)/);

    dom.slots.onclick({
      target: {
        closest: (selector) => (selector === "[data-edit]" ? { dataset: { edit: "issue-stats" } } : null),
      },
    });
    assert.equal(dom.form.elements.statsSent.value, 99714);
    assert.equal(dom.form.elements.primaryLinkedinImpressions.value, 8080);
    assert.equal(dom.form.elements.secondaryClicks.value, 273);

    dom.form.elements.primaryXClicks.value = "11";
    dom.form.elements.primaryXCtr.value = "0.38";
    await dom.surface.querySelector("[data-save]").onclick({ preventDefault() {} });
    assert.equal(savedBody.slots.primary.stats.xClicks, 11);
    assert.equal(savedBody.slots.primary.stats.xCtr, 0.38);
    assert.equal(savedBody.stats.sent, 99714);
  });

  test("renders Relay delivered beside sent and edits it in the dialog", async () => {
    const dom = createNewsletterDom();
    let issue = weeklyIssue({
      id: "issue-delivered",
      publicationDate: "2026-11-16",
      issueNumber: 303,
      label: "Weekly #303",
      status: "sent",
      version: 2,
      stats: { sent: 131002, delivered: 130936, opens: 34886 },
      slots: { primary: { sponsor: "Astronomer" }, secondary: {} },
    });
    let savedBody = null;
    const harness = createPlanningHarness({
      newsletter: dom,
      request: async (_url, options) => {
        if (options?.method === "PUT") {
          savedBody = JSON.parse(options.body);
          issue = { ...issue, ...savedBody };
          return issue;
        }
        return { alerts: [], items: [issue] };
      },
    });
    await harness.surface.renderNewsletterSurface();
    assert.match(dom.slots.innerHTML, /131,002 sent · 130,936 delivered · 34,886 opens/);

    dom.slots.onclick({
      target: {
        closest: (selector) => (selector === "[data-edit]" ? { dataset: { edit: "issue-delivered" } } : null),
      },
    });
    assert.equal(dom.form.elements.statsDelivered.value, 130936);

    dom.form.elements.statsDelivered.value = "130900";
    await dom.surface.querySelector("[data-save]").onclick({ preventDefault() {} });
    assert.equal(savedBody.stats.delivered, 130900);
    assert.equal(savedBody.stats.sent, 131002);
  });
});

function expectCalendarRange(request, from, to) {
  const range = new URL(request.url).searchParams;
  assert.equal(range.get("from"), from);
  assert.equal(range.get("to"), to);
}

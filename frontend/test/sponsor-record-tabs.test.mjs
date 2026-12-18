import assert from "node:assert/strict";
import { test } from "node:test";

import { createArchiveLoader } from "../src/surfaces/finance/sponsor-record-archive.js";
import { createSponsorRecord } from "../src/surfaces/finance/sponsor-record.js";
import { createSponsorFinance } from "../src/surfaces/finance/sponsor-finance.js";
import { renderSponsorPipelineList } from "../src/surfaces/finance/sponsor-pipeline.js";
import {
  archiveDisclosureMarkup,
  dealsListMarkup,
  dealHeaderMarkup,
  dealNextAction,
  dealOverviewMarkup,
  signedSowLabel,
  dealTitle,
  emptyMarkup,
  errorMarkup,
  nextTaskMarkup,
  overviewMarkup,
  peopleListMarkup,
  recordShellMarkup,
  companyNextMarkup,
  recordTabsMarkup,
} from "../src/surfaces/finance/sponsor-record-markup.js";
import { createApiStub, escapeHtml, FakeNode, httpError } from "./support/fake-record-dom.mjs";

const context = { escapeHtml };

const company = {
  id: "c1",
  displayName: "Acme <Co>",
  domain: "acme.example",
  relationship: "talking",
  active: true,
  primaryPerson: { id: "p1", name: "Ada", email: "ada@acme.example" },
  notes: "Warm intro via conference.",
  lastTouch: "2026-10-09T12:00:00.000Z",
  openDealCount: 1,
  version: 3,
};

const preview = {
  targetType: "organization",
  targetId: "c1",
  items: [
    { ts: "2026-10-09T12:00:00Z", source: "note", id: "n1", actor: "op", text: "Called Ada", provenance: {} },
  ],
  total: 1,
  nextCursor: null,
  sources: { note: 1 },
  relatedWork: [
    { taskId: "t1", status: "todo", date: "2026-10-20", effectiveDate: "2026-10-20", eligible: true, deferred: false, description: "Send deck", href: "/sponsors/deals/d1", scope: "direct" },
  ],
  tasksScope: "open",
  reads: {},
};

function recordHarness({ routes, context: extra = {} } = {}) {
  const calls = [];
  const api = createApiStub(routes, calls);
  const surface = new FakeNode("section");
  const host = surface.setQuery("[data-crm-record]", new FakeNode("article"));
  const closed = [];
  const financed = [];
  const record = createSponsorRecord({
    api,
    surface,
    escapeHtml,
    closeRecord: () => closed.push(true),
    loadFinance: async (deal) => financed.push(deal.id),
    ...extra,
  });
  record.wire(host);
  return { api, surface, host, calls, closed, financed, record };
}

function seedPanels(host, names = ["overview", "people", "activity", "deals", "finance"]) {
  const panels = {};
  for (const name of names) panels[name] = host.setQuery(`[data-record-panel="${name}"]`, new FakeNode("section"));
  host.setQuery("[data-record-header]", new FakeNode("header"));
  host.setQuery("[data-record-title]", new FakeNode("h2"));
  return panels;
}

test("constructing the record fails loudly without E integration", () => {
  const surface = new FakeNode("section");
  assert.throws(() => createSponsorRecord({ surface, closeRecord: () => {}, loadFinance: async () => {} }), /requires api/);
  assert.throws(() => createSponsorRecord({ api: async () => ({}), closeRecord: () => {}, loadFinance: async () => {} }), /requires surface/);
  assert.throws(() => createSponsorRecord({ api: async () => ({}), surface, loadFinance: async () => {} }), /requires closeRecord/);
  assert.throws(() => createSponsorRecord({ api: async () => ({}), surface, closeRecord: () => {} }), /requires loadFinance/);
});

test("opening a company fetches only the projection plus an activity preview", async () => {
  const { host, calls, financed, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  assert.match(host.innerHTML, /Acme &lt;Co&gt;/);
  assert.match(host.innerHTML, /role="tablist"/);
  assert.match(host.innerHTML, /data-record-tab="finance"/);
  // The next step sits under the head, once; the Overview does not repeat it.
  assert.match(host.innerHTML, /class="dk-next"/);
  assert.equal(host.innerHTML.match(/Send deck/g).length, 1);
  assert.doesNotMatch(panels.overview.innerHTML, /Send deck|dk-next/);
  assert.match(panels.overview.innerHTML, /Company summary/);
  assert.match(panels.overview.innerHTML, /Warm intro via conference/);
  assert.match(panels.overview.innerHTML, /Called Ada/);
  const paths = calls.map(({ path }) => path);
  assert.deepEqual(paths, ["/directory/companies/c1", "/activity/organization/c1?limit=3"]);
  assert.equal(financed.length, 0, "no eager finance load on Overview");
  assert.ok(!paths.some((path) => /\/deals|\/directory\/people|messages|mail/.test(path)), "no deal/people/mail bodies on Overview");
  assert.ok(host.querySelector("[data-record-title]").focused, "title takes keyboard focus");
});

test("missing companies degrade honestly and retry refetches", async () => {
  const routes = { "GET /directory/companies/gone": httpError(404, "Not found") };
  const { host, record, calls } = recordHarness({ routes });
  await record.openCompany("gone");
  assert.match(host.innerHTML, /Company not found/);
  // The summary and the activity preview are read together, so a missing
  // company costs the one preview read that was already in flight.
  assert.deepEqual(calls.map(({ path }) => path).sort(), ["/activity/organization/gone?limit=3", "/directory/companies/gone"]);
  const failing = recordHarness({
    routes: { "GET /directory/companies/c1": httpError(500, "boom") },
  });
  const panels = seedPanels(failing.host);
  await failing.record.openCompany("c1");
  assert.match(failing.host.innerHTML, /Unavailable/);
  assert.match(failing.host.innerHTML, /data-record-retry/);
});

test("people tab pages the directory and gates editing on A's editor", async () => {
  const people = {
    items: [{ id: "p1", organizationId: "c1", name: "Ada", emails: ["ada@acme.example"], primary: true, role: "CTO", lastTouch: "2026-10-09T00:00:00Z" }],
    total: 2,
    nextCursor: "people-2",
  };
  const edited = [];
  const { host, calls, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /directory/people?company=c1&limit=30": people,
      "GET /directory/people?company=c1&limit=30&cursor=people-2": { items: [{ id: "p2", name: "Bo" }], total: 2, nextCursor: null },
    },
    context: { openContactEditor: (person) => edited.push(person) },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("people");
  assert.match(panels.people.innerHTML, /Ada/);
  assert.match(panels.people.innerHTML, /CTO/);
  assert.match(panels.people.innerHTML, /Primary/);
  assert.match(panels.people.innerHTML, /data-edit-person="p1"/);
  assert.match(panels.people.innerHTML, /Show more people/);
  assert.ok(calls.some(({ path }) => path === "/directory/people?company=c1&limit=30"));
  // Paged follow-up appends with the bound cursor.
  await host.dispatch("click", { closestPatch: { "[data-people-more]": new FakeNode("button") } });
  assert.match(panels.people.innerHTML, /Bo/);
  // Edit routes through A's editor with the stored person.
  const edit = new FakeNode("button");
  await host.dispatch("click", { closestPatch: { "[data-edit-person]": { dataset: { editPerson: "p1" } } } });
  assert.deepEqual(edited.map((person) => person.id), ["p1"]);
  void edit;
});

test("people tab without an editor shows no edit affordances", async () => {
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /directory/people?company=c1&limit=30": { items: [{ id: "p1", name: "Ada" }], total: 1, nextCursor: null },
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("people");
  assert.doesNotMatch(panels.people.innerHTML, /data-edit-person/);
  assert.doesNotMatch(panels.people.innerHTML, /data-add-person/);
});

test("deals tab selects the deal and finance loads lazily per deal", async () => {
  const deals = {
    items: [
      { id: "d1", organizationId: "c1", status: "agreed", productKind: "package", openTasks: [{ description: "Sign", date: "2026-10-22" }] },
      { id: "d0", organizationId: "c1", status: "lost", productKind: "one-off" },
    ],
    nextCursor: null,
  };
  const { host, calls, financed, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": { ...company, primaryPerson: null },
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": deals,
    },
    context: { onAddDeal: async () => {} },
  });
  const panels = seedPanels(host);
  // A company record selects in place: the page stays the company's.
  await record.openCompany("c1");
  await record.switchTab("deals");
  assert.equal(record.getSelectedDealId(), "d1", "no explicit selection falls back to the first deal that is not lost");
  assert.match(panels.deals.innerHTML, /data-add-deal/, "the list offers Add deal");
  await host.dispatch("click", { closestPatch: { "[data-select-deal]": { dataset: { selectDeal: "d0" } } } });
  assert.equal(record.getSelectedDealId(), "d0");
  assert.match(host.innerHTML, /data-record-title[^>]*>Acme &lt;Co&gt;</, "a company record keeps the company as its title");
  assert.match(panels.deals.innerHTML, /aria-current="true"/);
  assert.match(panels.deals.innerHTML, /data-add-deal/, "a selection keeps Add deal offered");
  await record.switchTab("finance");
  assert.deepEqual(financed, ["d0"], "canonical loadFinance runs once per selected deal");
  assert.match(panels.finance.innerHTML, /data-booking-panel="finance"/, "finance tab hosts the canonical hook");
  assert.equal(calls.filter(({ path }) => path.startsWith("/deals?")).length, 1);
  // Revisiting without a deal change never refetches finance.
  await record.switchTab("overview");
  await record.switchTab("finance");
  assert.deepEqual(financed, ["d0"]);
});

test("finance without deals stays an honest empty state", async () => {
  const { host, financed, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [], nextCursor: null },
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("finance");
  assert.equal(financed.length, 0);
  assert.match(panels.finance.innerHTML, /No deal selected/);
});

test("Back closes through E integration and tabs are keyboard reachable", async () => {
  const { host, closed, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /directory/people?company=c1&limit=30": { items: [], total: 0, nextCursor: null },
    },
  });
  seedPanels(host);
  await record.openCompany("c1");
  const tabButton = new FakeNode("button");
  tabButton.dataset.recordTab = "overview";
  await host.dispatch("keydown", { key: "ArrowRight", closestPatch: { '[role="tab"]': tabButton } });
  assert.ok(host.querySelector('[data-record-tab="people"]').focused, "ArrowRight moves focus to the next tab");
  assert.match(host.querySelector('[data-record-panel="people"]').innerHTML, /No people yet/, "keyboard activation loads the tab");
  await host.dispatch("click", { closestPatch: { "[data-record-back]": new FakeNode("button") } });
  assert.deepEqual(closed, [true]);
  assert.equal(record.getSelectedDealId(), null, "Back destroys the record state");
});

test("overview shows effective dates and links to People without faking contacts", async () => {
  const payload = {
    ...preview,
    relatedWork: [
      { taskId: "t1", status: "waiting", date: "2026-10-20", effectiveDate: "2026-10-25", deferred: true, deferredUntil: "2026-10-25", eligible: true, description: "Follow up after pause", scope: "direct" },
    ],
  };
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": { id: "c1", displayName: "Acme", notes: "Warm." },
      "GET /activity/organization/c1?limit=3": payload,
      "GET /directory/people?company=c1&limit=30": { items: [{ id: "p1", name: "Ada" }], total: 1, nextCursor: null },
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  const overview = panels.overview.innerHTML;
  const head = host.innerHTML;
  assert.match(head, /25 Oct/, "effective date drives the due moment");
  assert.match(head, /deferred/, "deferred wakeup is labeled");
  assert.match(head, /originally 20 Oct/, "original date is distinct optional context only");
  assert.doesNotMatch(overview, /No primary person yet/, "no fake no-contact claim");
  const viewPeople = host.querySelector("[data-record-overview]") || panels.overview;
  assert.match(panels.overview.innerHTML, /data-goto-people/, "absent primary offers View People");
  await host.dispatch("click", { closestPatch: { "[data-goto-people]": new FakeNode("button") } });
  assert.match(panels.people.innerHTML, /Ada/, "View People opens the bounded People tab");
  void viewPeople;
});

test("overview error states unknown instead of claiming empty", async () => {
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": { ...company, notes: "Warm intro." },
      "GET /activity/organization/c1?limit=3": httpError(503, "workspace unavailable"),
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  assert.match(panels.overview.innerHTML, /unavailable/i);
  assert.doesNotMatch(panels.overview.innerHTML, /No open task|No recent activity|No task due now/);
  assert.match(panels.overview.innerHTML, /Warm intro/, "verified company summary stays");
});

test("next task names a readable owner, never a raw ID", () => {
  const owners = { op1: "Ada Owner" };
  const ownerName = (id) => owners[id] || "";
  const assigned = nextTaskMarkup(
    { description: "Call", date: "2026-10-20", assigneeId: "op1", taskId: "t1" },
    undefined,
    { ...context, ownerName },
  );
  assert.match(assigned, /Ada Owner/);
  assert.doesNotMatch(assigned, /op1/);
  const unknown = nextTaskMarkup(
    { description: "Call", date: "2026-10-20", assigneeId: "ghost", taskId: "t1" },
    undefined,
    { ...context, ownerName },
  );
  assert.match(unknown, /Unavailable assignee/);
  assert.doesNotMatch(unknown, /ghost/);
  const unassigned = nextTaskMarkup({ description: "Call", date: "2026-10-20", taskId: "t1" }, undefined, context);
  assert.match(unassigned, /Unassigned/);
  const throwing = nextTaskMarkup(
    { description: "Call", date: "2026-10-20", assigneeId: "op1", taskId: "t1" },
    undefined,
    { ...context, ownerName: () => { throw new Error("down"); } },
  );
  assert.match(throwing, /Unavailable assignee/);
});

test("record shell is accessible and honest states escape content", () => {  const shell = recordShellMarkup({ displayName: "<Acme>" }, { returnLabel: "Companies" }, context);
  assert.match(shell, /&lt;Acme&gt;/);
  assert.match(shell, /role="tablist"/);
  assert.match(shell, /role="tabpanel"/);
  assert.match(shell, /aria-selected="true"/);
  assert.match(recordTabsMarkup("activity", context), /data-record-tab="activity"[^>]*aria-selected="true"|aria-selected="true"[^>]*data-record-tab="activity"/);
  assert.match(errorMarkup("<boom>", context), /&lt;boom&gt;/);
  assert.match(errorMarkup("x", context), /data-record-retry/);
  assert.match(emptyMarkup("Empty", null, context), /Empty/);
  const people = peopleListMarkup({ items: [], total: 0, canEdit: true }, context);
  assert.match(people, /No people yet/);
  assert.match(people, /data-add-person/);
  const deals = dealsListMarkup({ deals: [{ id: "d1", status: "agreed", productKind: "package" }], selectedDealId: "d1" }, context);
  assert.match(deals, /Selected/);
  const overview = overviewMarkup({ company: { notes: "<hi>" }, primaryPerson: null, recent: [] }, context);
  assert.doesNotMatch(overview, /No open task/, "the next step belongs to the head");
  assert.match(companyNextMarkup({ nextTask: null }, context), /dk-next--idle[\s\S]*No open task/);
  assert.match(overview, /&lt;hi&gt;/);
});

test("archive disclosure is collapsed, lazy, read-only and honest", async () => {
  const collapsed = archiveDisclosureMarkup({ status: "idle" }, context);
  assert.match(collapsed, /data-record-archive/);
  assert.doesNotMatch(collapsed, /open>/);
  assert.match(archiveDisclosureMarkup({ status: "loading" }, context), /Loading archive/);
  const ready = archiveDisclosureMarkup({
    status: "ready",
    total: 2,
    items: [{ id: "a1", label: "Archived draft", preview: "<hello>", detail: "Full <body>", createdAt: "2026-09-01T10:00:00Z" }],
  }, context);
  assert.match(ready, /Archived drafts and delivery history \(2\)/);
  assert.match(ready, /Archived draft/);
  assert.match(ready, /&lt;hello&gt;/);
  assert.match(ready, /Full text/);
  assert.match(ready, /&lt;body&gt;/);
  assert.doesNotMatch(ready, /<button/);
  assert.doesNotMatch(ready, /data-(draft|approve|cancel|suppress|create-review|reconcile)/);
  assert.match(archiveDisclosureMarkup({ status: "ready", items: [], total: 0 }, context), /No archived messages/);
  assert.match(archiveDisclosureMarkup({ status: "error", error: "<bad>" }, context), /&lt;bad&gt;/);

  let opens = 0;
  const loader = createArchiveLoader({ loadArchive: async () => { opens += 1; return { items: [], total: 0 }; }, dealId: "d1" });
  assert.equal(loader.state.status, "idle");
  await loader.open();
  await loader.open();
  assert.equal(opens, 1, "archive loads once per deal");
  const failing = createArchiveLoader({ loadArchive: async () => { throw httpError(500, "gone"); }, dealId: "d1" });
  await failing.open();
  assert.equal(failing.state.status, "error");
  assert.throws(() => createArchiveLoader({ dealId: "d1" }), /requires loadArchive/);
});

test("people rows keep full last-contacted precision", () => {
  const markup = peopleListMarkup({
    items: [{ id: "p1", name: "Ada", lastTouch: "2026-10-09T12:00:00.000Z", lastContactedAt: "2026-10-09T12:35:00.000Z" }],
    total: 1,
    canEdit: false,
  }, context);
  assert.match(markup, /Last touch 9 Oct/);
  assert.match(markup, /Last contacted 9 Oct.*14:35/);
});

test("activity tab exposes the archive lazily per selected deal", async () => {
  const archives = [];
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": {
        items: [
          { id: "d1", organizationId: "c1", status: "agreed", productKind: "package" },
          { id: "d2", organizationId: "c1", status: "open", productKind: "one-off" },
        ],
        nextCursor: null,
      },
      "GET /activity/organization/c1?limit=30": preview,
    },
    context: { loadArchive: async (dealId) => { archives.push(dealId); return { items: [], total: 0 }; } },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("activity");
  assert.equal(archives.length, 0, "archive never loads before its disclosure opens");
  const archiveHost = panels.activity.querySelector("[data-record-archive-host]");
  assert.match(archiveHost.innerHTML, /No deal selected/);
  await record.switchTab("deals");
  await record.switchTab("activity");
  assert.match(archiveHost.innerHTML, /data-record-archive/);
  assert.ok(archiveHost.listenerOptions("toggle").includes(true), "toggle listener uses capture (details toggle does not bubble)");
  assert.doesNotMatch(archiveHost.innerHTML, /No deal selected/, "deal selection re-resolves the archive");
  const disclosure = archiveHost.querySelector("[data-record-archive]");
  disclosure.open = true;
  await archiveHost.dispatch("toggle", { closestPatch: { "[data-record-archive]": disclosure } });
  assert.deepEqual(archives, ["d1"]);
  assert.match(archiveHost.innerHTML, /No archived messages/);
  disclosure.open = false;
  await archiveHost.dispatch("toggle", { closestPatch: { "[data-record-archive]": disclosure } });
  disclosure.open = true;
  await archiveHost.dispatch("toggle", { closestPatch: { "[data-record-archive]": disclosure } });
  assert.deepEqual(archives, ["d1"], "reopening never refetches a loaded archive");
  await host.dispatch("click", { closestPatch: { "[data-select-deal]": { dataset: { selectDeal: "d2" } } } });
  assert.equal(record.getSelectedDealId(), "d2");
  assert.deepEqual(archives, ["d1"], "selecting another deal does not eager-load its archive");
  disclosure.open = true;
  await archiveHost.dispatch("toggle", { closestPatch: { "[data-record-archive]": disclosure } });
  assert.deepEqual(archives, ["d1", "d2"], "the new deal archives lazily on open");
});

test("archive loader pages explicitly without dedupe or fake totals", async () => {
  const calls = [];
  const api = async (path, options = {}) => {
    calls.push({ path, body: options.body ? JSON.parse(options.body) : undefined });
    if (path === "/notes/x") throw new Error("unexpected");
    return null;
  };
  const pages = {
    "": { items: [{ id: "m1", kind: "communication-draft-version", label: "Archived draft v1", version: 1 }, { id: "m1", kind: "communication-draft-version", label: "Archived draft v2", version: 2 }], nextCursor: "c2", total: null },
    c2: { items: [{ id: "m2", kind: "sponsor-send-attempt", label: "Delivery delivered" }], nextCursor: null, total: null },
  };
  const seen = [];
  const loader = createArchiveLoader({
    loadArchive: async (dealId, { cursor = "", limit = 50 } = {}) => {
      seen.push({ dealId, cursor, limit });
      assert.equal(limit, 50);
      return pages[cursor];
    },
    dealId: "d1",
  });
  await loader.open();
  assert.equal(loader.state.items.length, 2, "one bounded first page, no silent fan-out");
  assert.equal(loader.state.nextCursor, "c2");
  assert.equal(loader.state.total, null, "no fake total when the server provides none");
  await loader.loadMore();
  assert.equal(loader.state.items.length, 3, "continuation appends");
  assert.deepEqual(loader.state.items.map((item) => item.label), ["Archived draft v1", "Archived draft v2", "Delivery delivered"], "distinct draft versions preserved, never deduped by id");
  assert.equal(loader.state.nextCursor, null);
  assert.deepEqual(seen, [{ dealId: "d1", cursor: "", limit: 50 }, { dealId: "d1", cursor: "c2", limit: 50 }], "cursor contract honored");
  void calls;
});

test("empty first archive page with cursor offers continuation, not emptiness", () => {
  const markup = archiveDisclosureMarkup(
    { status: "ready", items: [], nextCursor: "page-2", total: null, error: "" },
    context,
  );
  assert.match(markup, /Load older/, "continuation offered for the empty projected page");
  assert.doesNotMatch(markup, /No archived messages/, "no false empty claim while a cursor remains");
  const done = archiveDisclosureMarkup(
    { status: "ready", items: [], nextCursor: null, total: null, error: "" },
    context,
  );
  assert.match(done, /No archived messages/, "honest empty only at the true end");
});

test("archive retry after a failed continuation resumes its own cursor", async () => {
  const seen = [];
  let attempts = 0;
  const loader = createArchiveLoader({
    loadArchive: async (dealId, { cursor = "" } = {}) => {
      seen.push(cursor);
      attempts += 1;
      if (!cursor) return { items: [], nextCursor: "page-2", total: null };
      if (attempts === 2) throw new Error("page lost");
      return { items: [{ id: "m9", label: "Archived draft v9" }], nextCursor: null, total: null };
    },
    dealId: "d1",
  });
  await loader.open();
  assert.equal(loader.state.items.length, 0);
  assert.equal(loader.state.nextCursor, "page-2");
  await loader.loadMore();
  assert.equal(loader.state.status, "error");
  await loader.retry();
  assert.equal(loader.state.status, "ready");
  assert.equal(loader.state.items.length, 1);
  assert.deepEqual(seen, ["", "page-2", "page-2"], "retry resumes the failed cursor, never restarts page one");
});

test("concurrent cursorless retries single-flight the refetch", async () => {
  let calls = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const loader = createArchiveLoader({
    loadArchive: async () => {
      calls += 1;
      if (calls === 1) throw new Error("first open fails");
      await gate;
      return { items: [{ id: "m1", label: "Archived draft v1" }], nextCursor: null, total: null };
    },
    dealId: "d1",
  });
  await loader.open();
  assert.equal(loader.state.status, "error");
  const first = loader.retry();
  const second = loader.retry();
  release();
  await Promise.all([first, second]);
  assert.equal(calls, 2, "one initial fetch + one refetch, no duplicate retry");
  assert.equal(loader.state.status, "ready");
});

test("archive retry resumes the failed page and keeps visible rows", async () => {
  let attempts = 0;
  const loader = createArchiveLoader({
    loadArchive: async (dealId, { cursor = "" } = {}) => {
      attempts += 1;
      if (!cursor) return { items: [{ id: "m1", label: "Archived draft v1" }], nextCursor: "c2", total: null };
      if (attempts === 2) throw new Error("page lost");
      return { items: [{ id: "m2", label: "Delivery delivered" }], nextCursor: null, total: null };
    },
    dealId: "d1",
  });
  await loader.open();
  await loader.loadMore();
  assert.equal(loader.state.status, "error");
  assert.equal(loader.state.items.length, 1, "failed continuation retains visible rows");
  assert.equal(loader.state.nextCursor, "c2", "cursor retained for resume");
  await loader.retry();
  assert.equal(loader.state.status, "ready");
  assert.equal(loader.state.items.length, 2);
  assert.equal(attempts, 3);
});

test("reviewable archive drafts open the exact preview read-only", async () => {
  const reviewed = [];
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off" }], nextCursor: null },
    },
    context: {
      loadArchive: async () => ({
        items: [{ id: "m1", kind: "communication-draft-version", label: "Archived draft v2", preview: "Old draft", version: 2, reviewable: true, createdAt: "2026-10-01T00:00:00Z" }],
        total: 1,
      }),
      onReviewDraft: async (id, version) => reviewed.push([id, version]),
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("deals");
  await record.switchTab("activity");
  const archiveHost = panels.activity.querySelector("[data-record-archive-host]");
  const disclosure = archiveHost.querySelector("[data-record-archive]");
  disclosure.open = true;
  await archiveHost.dispatch("toggle", { closestPatch: { "[data-record-archive]": disclosure } });
  assert.match(archiveHost.innerHTML, /Review exact draft/);
  assert.doesNotMatch(archiveHost.innerHTML, /data-approve|data-cancel|data-suppress/);
  await archiveHost.dispatch("click", { closestPatch: { "[data-archive-review]": { dataset: { archiveReview: "m1", archiveVersion: "2" } } } });
  assert.deepEqual(reviewed, [["m1", 2]]);
});

test("deals page beyond fifty and resolve off-page selections by ID", async () => {
  const page1 = Array.from({ length: 50 }, (_, index) => ({ id: `d${index}`, organizationId: "c1", status: "open", productKind: "one-off" }));
  const { host, calls, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: page1, nextCursor: "page-2" },
      "GET /deals?organizationId=c1&limit=50&cursor=page-2": {
        items: [{ id: "d50", organizationId: "c1", status: "agreed", productKind: "package" }],
        nextCursor: null,
      },
      "GET /deals/deep": { id: "deep", organizationId: "c1", status: "open", productKind: "package" },
      "GET /deals/stray": { id: "stray", organizationId: "other", status: "open", productKind: "package" },
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1", { dealId: "deep" });
  await record.switchTab("deals");
  assert.equal(calls.filter(({ path }) => path === "/deals?organizationId=c1&limit=50").length, 1);
  assert.equal(record.getSelectedDealId(), "deep", "off-page deal resolves by ID and is kept");
  assert.deepEqual(calls.filter(({ path }) => path === "/deals/deep").length, 1);
  assert.match(panels.deals.innerHTML, /Show more deals/);
  await host.dispatch("click", { closestPatch: { "[data-deals-more]": new FakeNode("button") } });
  assert.equal(record.getSelectedDealId(), "deep", "paging never replaces the selection");
  assert.match(panels.deals.innerHTML, /d50/);
  assert.doesNotMatch(panels.deals.innerHTML, /Show more deals/, "cursor exhaustion hides the pager");
  assert.equal(calls.filter(({ path }) => path.startsWith("/deals?")).length, 2, "no duplicate pages");
});

test("tab switching updates buttons in place without nesting tablists", async () => {
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /directory/people?company=c1&limit=30": { items: [], total: 0, nextCursor: null },
    },
  });
  seedPanels(host);
  const tabs = host.setQuery("[data-record-tabs]", new FakeNode("div"));
  const buttons = ["overview", "people", "activity", "deals", "finance"].map((id) => {
    const button = new FakeNode("button");
    button.dataset.recordTab = id;
    return button;
  });
  tabs.setQueryAll("[role=tab]", buttons);
  tabs.setQueryAll('[role="tab"]', buttons);
  await record.openCompany("c1");
  await record.switchTab("people");
  const peopleButton = buttons[1];
  assert.equal(peopleButton.getAttribute("aria-selected"), "true");
  assert.equal(buttons[0].getAttribute("aria-selected"), "false");
  assert.doesNotMatch(tabs.innerHTML, /data-record-tabs/, "no nested tablist markup");
});

test("rapid activity clicks share one loader and one fetch", async () => {
  let fetches = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const api = async (path) => {
    if (path === "/directory/companies/c1") return company;
    if (path === "/activity/organization/c1?limit=3") return preview;
    if (path === "/activity/organization/c1?limit=30") {
      fetches += 1;
      await gate;
      return preview;
    }
    throw new Error(`Unexpected: ${path}`);
  };
  const surface = new FakeNode("section");
  const host = surface.setQuery("[data-crm-record]", new FakeNode("article"));
  host.setQuery('[data-record-panel="overview"]', new FakeNode("section"));
  host.setQuery('[data-record-panel="people"]', new FakeNode("section"));
  host.setQuery('[data-record-panel="activity"]', new FakeNode("section"));
  host.setQuery('[data-record-panel="deals"]', new FakeNode("section"));
  host.setQuery('[data-record-panel="finance"]', new FakeNode("section"));
  const record = createSponsorRecord({
    api, surface, escapeHtml, closeRecord: () => {}, loadFinance: async () => {},
  });
  record.wire(host);
  await record.openCompany("c1");
  const first = record.switchTab("activity");
  const second = record.switchTab("activity");
  release();
  await Promise.all([first, second]);
  assert.equal(fetches, 1, "one bounded fetch for two rapid tab clicks");
});

test("late archive responses never paint under a newly selected deal", async () => {
  let releaseA;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  const archiveCalls = [];
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": {
        items: [
          { id: "d1", organizationId: "c1", status: "open", productKind: "one-off" },
          { id: "d2", organizationId: "c1", status: "open", productKind: "package" },
        ],
        nextCursor: null,
      },
      "GET /activity/organization/c1?limit=30": preview,
    },
    context: {
      loadArchive: async (dealId) => {
        archiveCalls.push(dealId);
        if (dealId === "d1") {
          await gateA;
          return { items: [{ id: "a1", label: "Archived draft v1 (deal one)" }], nextCursor: null, total: null };
        }
        return { items: [{ id: "b1", label: "Archived draft v1 (deal two)" }], nextCursor: null, total: null };
      },
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("deals");
  await record.switchTab("activity");
  const archiveHost = panels.activity.querySelector("[data-record-archive-host]");
  const disclosure = archiveHost.querySelector("[data-record-archive]");
  disclosure.open = true;
  const pendingA = archiveHost.dispatch("toggle", { closestPatch: { "[data-record-archive]": disclosure } });
  // Select deal two while deal one's archive is still in flight.
  await host.dispatch("click", { closestPatch: { "[data-select-deal]": { dataset: { selectDeal: "d2" } } } });
  releaseA();
  await pendingA;
  assert.ok(!archiveHost.innerHTML.includes("deal one"), "stale A history never paints under B");
  assert.deepEqual(archiveCalls, ["d1"], "no duplicate A fetch, no eager B fetch");
});

test("archive toggle paints pending state immediately, result after resolve", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off" }], nextCursor: null },
      "GET /activity/organization/c1?limit=30": preview,
    },
    context: {
      loadArchive: async () => {
        await gate;
        return { items: [{ id: "m1", label: "Archived draft v1" }], nextCursor: null, total: null };
      },
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("deals");
  await record.switchTab("activity");
  const archiveHost = panels.activity.querySelector("[data-record-archive-host]");
  const disclosure = archiveHost.querySelector("[data-record-archive]");
  disclosure.open = true;
  const pending = archiveHost.dispatch("toggle", { closestPatch: { "[data-record-archive]": disclosure } });
  await Promise.resolve();
  await Promise.resolve();
  assert.match(archiveHost.innerHTML, /Loading archive/, "pending state paints before the fetch resolves");
  release();
  await pending;
  assert.match(archiveHost.innerHTML, /Archived draft v1/, "guarded paint renders the result");
});

test("deals list edits through the loaded object with its version", async () => {
  const edited = [];
  const deals = [
    { id: "d1", organizationId: "c1", status: "open", productKind: "one-off", version: 4 },
  ];
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: deals, nextCursor: null },
    },
    context: { onEditDeal: (deal) => edited.push(deal) },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("deals");
  assert.match(panels.deals.innerHTML, /data-edit-deal="d1"/);
  await host.dispatch("click", { closestPatch: { "[data-edit-deal]": { dataset: { editDeal: "d1" } } } });
  assert.deepEqual(edited, [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off", version: 4 }], "editor receives the actual loaded deal, no refetch");
  const plain = recordHarness({    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: deals, nextCursor: null },
    },
  });
  const plainPanels = seedPanels(plain.host);
  await plain.record.openCompany("c1");
  await plain.record.switchTab("deals");
  assert.doesNotMatch(plainPanels.deals.innerHTML, /data-edit-deal/, "no edit affordance without an editor callback");
});

test("rejected deal editor surfaces feedback instead of unhandled rejection", async () => {
  const failures = [];
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": {
        items: [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off", version: 2 }],
        nextCursor: null,
      },
    },
    context: {
      onEditDeal: async () => { throw new Error("directory read failed"); },
      safe: async (action, label) => {
        try {
          await action();
        } catch (error) {
          failures.push(`${label}: ${error.message}`);
        }
      },
    },
  });
  seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("deals");
  await host.dispatch("click", { closestPatch: { "[data-edit-deal]": { dataset: { editDeal: "d1" } } } });
  assert.deepEqual(failures, ["Could not open the deal editor: directory read failed"]);
});

test("add deal preassociates the loaded company and respects generation", async () => {
  const added = [];
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [], nextCursor: null },
    },
    context: { onAddDeal: async (organizationId) => added.push(organizationId) },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1");
  await record.switchTab("deals");
  await host.dispatch("click", { closestPatch: { "[data-add-deal]": new FakeNode("button") } });
  assert.deepEqual(added, ["c1"], "company id preassociated");
  record.destroy();
  await host.dispatch("click", { closestPatch: { "[data-add-deal]": new FakeNode("button") } });
  assert.deepEqual(added, ["c1"], "stale panel cannot open the editor after navigation");
});

test("a stale record open never paints or focuses after navigation", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let current = true;
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": async () => { await gate; return company; },
    },
  });
  seedPanels(host);
  const pending = record.openCompany("c1", { isCurrent: () => current });
  current = false;
  release();
  await pending;
  assert.match(host.innerHTML, /Loading company/, "no shell paint after navigation");
  assert.ok(!host.querySelector("[data-record-title]").focused, "no focus steal");
  current = true;
  await record.openCompany("c1", { isCurrent: () => current });
  assert.match(host.innerHTML, /Acme/, "newer open still succeeds");
});

test("a rejected record open never paints the error into a new page", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let current = true;
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": async () => { await gate; throw httpError(503, "gone"); },
      "GET /directory/companies/c2": { ...company, id: "c2", displayName: "Beta" },
    },
  });
  seedPanels(host);
  const pending = record.openCompany("c1", { isCurrent: () => current });
  current = false;
  release();
  await pending;
  assert.match(host.innerHTML, /Loading company/, "stale rejection paints nothing");
  current = true;
  await record.openCompany("c2", { isCurrent: () => current });
  assert.match(host.innerHTML, /Beta/, "newer open still succeeds");
});

test("stale finance tab returns before inspecting or painting the record", async () => {
  const financed = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let current = true;
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off" }], nextCursor: null },
    },
    context: {
      loadFinance: async (deal) => { await gate; financed.push(deal.id); },
      openContactEditor: () => {},
    },
  });
  seedPanels(host);
  await record.openCompany("c1", { isCurrent: () => current });
  const pending = record.switchTab("finance");
  current = false;
  release();
  await pending;
  assert.deepEqual(financed, [], "no finance fetch starts after navigation");
  const financeHtml = host.querySelector('[data-record-panel="finance"]').innerHTML;
  assert.doesNotMatch(financeHtml, /data-booking-panel|No deal selected|Unavailable/, "stale tab paints nothing at all");
});

test("navigation during the finance fetch adds no controller paint after resolve", async () => {
  const loaded = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let current = true;
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off" }], nextCursor: null },
    },
    context: {
      // Mimics the canonical implementation, which paints into its own hook:
      // controller-level paint ownership is what this guards.
      loadFinance: async (deal) => {
        await gate;
        loaded.push(deal.id);
        host.querySelector('[data-record-panel="finance"]').querySelector('[data-booking-panel="finance"]').innerHTML = "<p>canonical finance content</p>";
      },
      openContactEditor: () => {},
    },
  });
  seedPanels(host);
  await record.openCompany("c1", { dealId: "d1", isCurrent: () => current });
  await record.switchTab("deals");
  const pending = record.switchTab("finance");
  current = false;
  release();
  await pending;
  assert.deepEqual(loaded, ["d1"], "in-flight canonical fetch is not cancellable");
  const financePanel = host.querySelector('[data-record-panel="finance"]');
  const financeHtml = financePanel.innerHTML;
  assert.match(financePanel.querySelector('[data-booking-panel="finance"]').innerHTML, /canonical finance content/, "injected implementation owns its own paint");
  assert.doesNotMatch(financeHtml, /No deal selected|Archive unavailable|Unavailable/, "controller adds no post-resolve paint, error, or empty claims");
});

test("canonical finance renderer honors the invocation predicate", async () => {
  const surface = new FakeNode("section");
  const panel = surface.setQuery('[data-booking-panel="finance"]', new FakeNode("div"));
  const message = new FakeNode("p");
  const humanizeOptionLabel = (value) => value;
  let release;
  let gate = new Promise((resolve) => { release = resolve; });
  let status = 200;
  let payload = { classified: false, role: "operator" };
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    await gate;
    return { ok: status === 200, status, async json() { return payload; } };
  };
  const priorDocument = globalThis.document;
  globalThis.document = { createElement: (tag) => new FakeNode(tag) };
  try {
    const finance = createSponsorFinance({
      surface, escapeHtml, humanizeOptionLabel, message,
      openTaskPanel: () => {}, request: async () => ({}), workApiUrl: (path) => path,
    });
    let current = true;
    const pending = finance.loadFinance({ id: "d1" }, { isCurrent: () => current });
    current = false;
    release();
    await pending;
    assert.equal(panel.innerHTML, "", "stale success paints nothing");
    current = true;
    gate = new Promise((resolve) => { release = resolve; });
    const fresh = finance.loadFinance({ id: "d1" }, { isCurrent: () => current });
    release();
    await fresh;
    assert.match(panel.innerHTML, /Finance is not classified/, "live render paints the real projection");
    status = 503;
    payload = { error: "boom" };
    gate = new Promise((resolve) => { release = resolve; });
    const failing = finance.loadFinance({ id: "d1" }, { isCurrent: () => current });
    current = false;
    release();
    await failing;
    assert.doesNotMatch(panel.innerHTML, /unavailable/i, "stale rejection paints no error");
  } finally {
    globalThis.fetch = realFetch;
    if (priorDocument === undefined) delete globalThis.document;
    else globalThis.document = priorDocument;
  }
});

test("selection change mid-finance leaves no cache mark, so returning refetches", async () => {
  const seen = [];
  let releaseA;
  const gateA = new Promise((resolve) => { releaseA = resolve; });
  let first = true;
  const api = { calls: 0 };
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": {
        items: [
          { id: "d1", organizationId: "c1", status: "open", productKind: "one-off" },
          { id: "d2", organizationId: "c1", status: "open", productKind: "one-off" },
        ],
        nextCursor: null,
      },
    },
    context: {
      loadFinance: async (deal, { isCurrent } = {}) => {
        if (first && deal.id === "d1") {
          first = false;
          await gateA;
        }
        api.calls += 1;
        seen.push([deal.id, isCurrent ? isCurrent() : "no-predicate"]);
      },
      openContactEditor: () => {},
    },
  });
  seedPanels(host);
  await record.openCompany("c1", { dealId: "d1", isCurrent: () => true });
  await record.switchTab("deals");
  const pendingA = record.switchTab("finance");
  record.selectDeal("d2");
  releaseA();
  await pendingA;
  assert.deepEqual(
    seen.filter(([id]) => id === "d1"),
    [["d1", false]],
    "stale predicate reports false inside the renderer",
  );
  record.selectDeal("d1");
  for (let i = 0; i < 50 && seen.filter(([id]) => id === "d1").length < 2; i += 1) {
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  assert.deepEqual(
    seen.filter(([id]) => id === "d1"),
    [["d1", false], ["d1", true]],
    "returning to A refetches: no stale cache mark",
  );
});

test("failed explicit selections never fall back to unrelated finance", async () => {
  const page = [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off" }];
  for (const [name, dealId, byId, message] of [
    ["missing", "gone", httpError(404, "Not found"), /not found/i],
    ["wrong-company", "stray", { id: "stray", organizationId: "other", status: "open", productKind: "package" }, /does not belong/],
    ["unreadable", "flaky", httpError(503, "boom"), /could not be loaded/i],
  ]) {
    const financed = [];
    const { host, record } = recordHarness({
      routes: {
        "GET /directory/companies/c1": company,
        "GET /activity/organization/c1?limit=3": preview,
        "GET /deals?organizationId=c1&limit=50": { items: page, nextCursor: null },
        [`GET /deals/${dealId}`]: byId,
      },
      context: { loadFinance: async (deal) => financed.push(deal.id) },
    });
    const panels = seedPanels(host);
    await record.openCompany("c1", { dealId });
    await record.switchTab("deals");
    assert.equal(record.getSelectedDealId(), dealId, `${name}: the requested ID is preserved, never replaced`);
    assert.equal(record.getCompany().id, "c1");
    assert.match(panels.deals.innerHTML, message, `${name}: the failure is explicit`);
    await record.switchTab("finance");
    assert.deepEqual(financed, [], `${name}: no unrelated finance loads`);
    assert.match(panels.finance.innerHTML, message, `${name}: finance shows the error, not a fallback deal`);
  }
});

test("the next task follows D eligibility ordering, never a deferred row", async () => {
  const deferredOnly = {
    ...preview,
    relatedWork: [{ taskId: "w1", status: "waiting", date: "2026-10-20", description: "Awaiting reply", scope: "direct", eligible: false, deferred: true, effectiveDate: "2026-10-25" }],
  };
  const mixed = {
    ...preview,
    relatedWork: [
      { taskId: "w1", status: "waiting", date: "2026-10-20", description: "Awaiting reply", scope: "direct", eligible: false, deferred: true, effectiveDate: "2026-10-25" },
      { taskId: "t1", status: "todo", date: "2026-10-22", description: "Call back", scope: "direct", eligible: true, deferred: false, effectiveDate: "2026-10-22" },
    ],
  };
  for (const [name, payload, expected] of [["deferred-only", deferredOnly, null], ["mixed", mixed, "t1"]]) {
    const { host, record } = recordHarness({
      routes: {
        "GET /directory/companies/c1": company,
        "GET /activity/organization/c1?limit=3": payload,
      },
    });
    const panels = seedPanels(host);
    await record.openCompany("c1");
    const next = host.innerHTML;
    if (expected) assert.match(next, /Call back/, `${name}: the eligible todo wins`);
    else assert.match(next, /No task due now/, `${name}: deferred work never masquerades as due`);
    void record;
  }
});

test("destroy invalidates pending loads", async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": async () => { await gate; return company; },
    },
  });
  const pending = record.openCompany("c1");
  record.destroy();
  release();
  await pending;
  assert.match(host.innerHTML, /Loading company/, "pending open leaves only its loading state");
  assert.doesNotMatch(host.innerHTML, /Acme/, "no record renders after destroy");
  assert.equal(record.getCompany(), null);
});

test("company identity comes only from the D projection, never a snapshot", async () => {
  const viaD = { ...company, displayName: "Acme Live", version: 4 };
  const { host, calls, record } = recordHarness({
    routes: { "GET /directory/companies/c1": viaD },
  });
  seedPanels(host);
  await record.openCompany("c1");
  assert.match(host.innerHTML, /Acme Live/);
  assert.ok(!calls.some(({ path }) => path === "/directory/people?company=c1&limit=30"), "overview never forces collections");
  const missing = recordHarness({ routes: { "GET /directory/companies/gone": httpError(404, "missing") } });
  seedPanels(missing.host);
  await missing.record.openCompany("gone");
  assert.match(missing.host.innerHTML, /Company not found/);
});

test("archive and restore actions render only when wired", async () => {
  const archived = [];
  const restored = [];
  const withHandlers = recordHarness({
    routes: {
      "GET /directory/companies/c1": { ...company, archivedAt: "2026-10-01T00:00:00Z" },
      "GET /activity/organization/c1?limit=3": preview,
    },
    context: {
      onArchiveCompany: async () => archived.push(true),
      onRestoreCompany: async () => restored.push(true),
    },
  });
  seedPanels(withHandlers.host);
  await withHandlers.record.openCompany("c1");
  assert.match(withHandlers.host.innerHTML, /data-restore-company/);
  assert.match(withHandlers.host.innerHTML, /Archived/);
  await withHandlers.host.dispatch("click", { closestPatch: { "[data-restore-company]": new FakeNode("button") } });
  assert.deepEqual(restored, [true]);
  const plain = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
    },
  });
  seedPanels(plain.host);
  await plain.record.openCompany("c1");
  assert.doesNotMatch(plain.host.innerHTML, /data-archive-company/);
  assert.doesNotMatch(plain.host.innerHTML, /data-restore-company/);
});


// ── Deal-first record: /sponsors/deals/:id is that deal's page ──────────────

const task = {
  id: "t9",
  description: "Check invoice DEMO-48 is paid by its 15 Nov due date",
  date: "2026-11-16",
  status: "todo",
  assigneeId: "op1",
};

const deal = {
  id: "d1",
  organizationId: "c1",
  status: "open",
  productKind: "one-off",
  title: "Autumn newsletters, invoice DEMO-48",
  amountEur: 1200,
  money: "invoiced",
  openTasks: [task],
  finance: {
    invoiceState: "issued", paymentState: "not-paid", timingState: "on-time",
    invoiceNumber: "DEMO-48", dueOn: "2026-11-15",
  },
};

/** The same deal as the Pipeline row the operator clicked. */
const pipelineRow = {
  id: "d1",
  organizationId: "c1",
  organizationName: "Acme <Co>",
  title: deal.title,
  status: "open",
  stage: "invoiced",
  money: "invoiced",
  fulfillment: "none",
  amountEur: 1200,
  primaryContact: { id: "p1", name: "Ada", email: "ada@acme.example", role: "CTO" },
  lastContacted: "2026-11-10T10:00:00Z",
  replyReview: false,
  nextTask: { ...task, deferred: false },
};

const dealActivity = {
  targetType: "deal",
  targetId: "d1",
  items: [
    { ts: "2026-11-01T12:00:00Z", source: "history", id: "h1", actor: "op", text: "Record created", provenance: { action: "created" } },
  ],
  total: 1,
  nextCursor: null,
  sources: { history: 1 },
  relatedWork: [
    { taskId: "t9", status: "todo", date: "2026-11-16", effectiveDate: "2026-11-16", eligible: true, deferred: false, description: task.description, assigneeId: "op1", href: "/sponsors/deals/d1", scope: "direct" },
  ],
  tasksScope: "open",
  reads: {},
};

function dealHarness({ routes, context: extra = {} } = {}) {
  return recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /directory/deals/d1/company": company,
      "GET /deals/d1": deal,
      "GET /activity/deal/d1?limit=3": dealActivity,
      "GET /pipeline?view=all&dealId=d1&limit=1": { items: [pipelineRow], nextCursor: null },
      ...routes,
    },
    context: { ownerName: (id) => ({ op1: "Ada Owner" })[id] || "", ...extra },
  });
}

const stripTags = (markup) => markup.replace(/<[^>]+>/g, "\n").split("\n").map((part) => part.trim()).filter(Boolean);

test("an exact deal link is that deal's page, not its company's Overview", async () => {
  const { host, calls, record } = dealHarness();
  const panels = seedPanels(host);
  await record.openCompany("c1", { dealId: "d1", returnLabel: "Back to Pipeline" });
  const page = host.innerHTML;
  assert.match(page, /data-record-back>[\s\S]*?<span>Pipeline<\/span>/, "Back names the list it returns to");
  assert.match(page, /data-record-title[^>]*>Autumn newsletters, invoice DEMO-48</, "the deal is the page title");
  assert.match(page, /data-record-company[^>]*>Acme &lt;Co&gt;</, "the company is the context, escaped");
  assert.match(page, /data-status="invoiced"[^>]*>Invoiced</, "the Pipeline stage");
  assert.match(page, /data-deal-value>€1,200</, "the value the row shows");
  assert.match(page, /aria-label="Deal record sections"/);
  assert.match(page, /id="record-tab-overview"[^>]*aria-selected="true"/, "the deal's Overview opens first");
  assert.match(page, /data-open-task="t9"/, "the next action's Task opens from the header");
  // One anatomy (dakit record detail): one filled button, Delete only in the
  // More menu, and the next step said once, under the head.
  assert.equal(page.match(/dk-button--primary/g).length, 1, "one filled button on the page");
  if (/data-delete-deal/.test(page)) {
    assert.match(page, /dk-menu__item dk-menu__item--danger" role="menuitem" data-delete-deal="d1"/, "Delete is a menu item");
  }
  assert.doesNotMatch(page, /<button[^>]*class="dk-button[^"]*"[^>]*data-delete-deal/, "never a button beside Edit");
  assert.equal(page.match(/data-open-task="t9"/g).length, 1, "the next step and its control appear once");
  assert.equal(page.match(/Check invoice DEMO-48 is paid by its 15 Nov due date/g).length, 1);
  assert.equal(page.match(/data-record-company/g).length, 1, "one link to the company");
  assert.doesNotMatch(page, /data-toggle-company-dnc|data-edit-company|data-archive-company|data-delete-company/, "no company actions on a deal page");
  assert.doesNotMatch(page, /id="record-tab-deals"[^>]*aria-selected="true"/, "the company's deal list is not the landing tab");
  assert.ok(host.querySelector("[data-record-title]").focused, "title takes keyboard focus");

  const overview = panels.overview.innerHTML;
  const band = page.match(/data-deal-next-action>[\s\S]*?<\/div><\/div>/)[0];
  assert.match(band, /Check invoice DEMO-48 is paid by its 15 Nov due date/, "the row's next action text");
  assert.match(band, /16 Nov/, "the row's next action date");
  assert.match(band, /Ada Owner/, "a readable owner");
  assert.match(overview, /Deal details/);
  // The head already says stage and value: the details do not repeat them.
  assert.doesNotMatch(overview, /<dt>Stage<\/dt>|<dt>Value<\/dt>|Next action/);
  assert.match(overview, /Invoice DEMO-48/);
  assert.match(overview, /due 15 Nov/);
  assert.match(overview, /Primary contact[\s\S]*Ada · CTO · ada@acme\.example/);
  assert.match(overview, /Record created/, "recent activity is the deal's own");

  const paths = calls.map(({ path }) => path);
  assert.deepEqual([...paths].slice(0, 2).sort(), ["/deals/d1", "/directory/companies/c1"], "the deal is read by ID beside the company");
  assert.ok(paths.includes("/activity/deal/d1?limit=3"), "the overview reads the deal's activity");
  assert.ok(!paths.some((path) => path.startsWith("/activity/organization/")), "the company timeline, with its sighting history, is never read for a deal page");
  assert.ok(!paths.some((path) => path.startsWith("/deals?")), "the company's deal list waits for its tab");
});

test("the deal page's next action is the Pipeline row's text and date", () => {
  const humanSponsorDate = (value) => {
    const iso = String(value || "").slice(0, 10);
    const parsed = new Date(`${iso}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) return value || "";
    return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "UTC" }).format(parsed);
  };
  /** The row's action cell: its action line, then the small lines under it. */
  const rowAction = (item) => {
    const table = renderSponsorPipelineList({ items: [item], escapeHtml, humanSponsorDate, ownerName: () => "" });
    const cells = [...table.matchAll(/<td>([\s\S]*?)<\/td>/g)].map((match) => match[1]);
    return stripTags(cells[2]);
  };
  const headerAction = (item) => {
    const header = dealHeaderMarkup({ deal, company, row: item, returnLabel: "Back to Pipeline" }, { ...context, ownerName: () => "Ada Owner" });
    const text = header.match(/class="dk-next__text">([\s\S]*?)<\/p>/)[1];
    const meta = header.match(/class="dk-next__meta">([\s\S]*?)<\/p>/)?.[1] || "";
    return stripTags(`${text} ${meta}`).join(" ").trim();
  };
  const cases = [
    ["a due task", { ...pipelineRow }, "Check invoice DEMO-48 is paid by its 15 Nov due date", "16 Nov"],
    ["a deferred task", { ...pipelineRow, nextTask: { ...task, deferred: true } }, "Deferred: Check invoice DEMO-48 is paid by its 15 Nov due date", "16 Nov"],
    ["a newer inbound to review", { ...pipelineRow, replyReview: true, inboundAt: "2026-11-10T09:00:00Z", nextTask: { ...task, deferred: true } }, "Newer inbound to review", "Inbound 10 Nov"],
    ["no open task", { ...pipelineRow, nextTask: null }, "No open task", ""],
  ];
  for (const [name, item, action, when] of cases) {
    const row = rowAction(item);
    assert.equal(row[0], action, `${name}: the row's action line`);
    assert.equal(row[1] || "", when, `${name}: the row's date line`);
    const header = headerAction(item);
    assert.ok(header.startsWith(action), `${name}: the page leads with the row's action`);
    if (when) assert.ok(header.includes(when), `${name}: and its date`);
  }
  // The deferred task behind a review stays reachable, dated, never dropped.
  const review = dealNextAction({ ...pipelineRow, replyReview: true, inboundAt: "2026-11-10T09:00:00Z", nextTask: { ...task, deferred: true } });
  assert.equal(review.taskId, null);
  assert.equal(review.deferredTask.id, "t9");
});

test("Activity on a deal page is the deal's own", async () => {
  const { host, calls, record } = dealHarness({
    routes: { "GET /activity/deal/d1?limit=30": { ...dealActivity, items: [] } },
  });
  seedPanels(host);
  await record.openCompany("c1", { dealId: "d1", returnLabel: "Back to Pipeline" });
  await record.switchTab("activity");
  assert.ok(calls.some(({ path }) => path === "/activity/deal/d1?limit=30"), "the tab reads the deal's timeline");
  assert.ok(!calls.some(({ path }) => path.startsWith("/activity/organization/c1?limit=30")), "never the company's");
});

test("the company link and sibling deals open in place through E", async () => {
  const linked = [];
  const { host, record } = dealHarness({
    context: { openLinkedRecord: (kind, id) => linked.push([kind, id]) },
    routes: {
      "GET /deals?organizationId=c1&limit=50": {
        items: [deal, { id: "d2", organizationId: "c1", status: "open", productKind: "package", title: "Spring newsletter" }],
        nextCursor: null,
      },
    },
  });
  const panels = seedPanels(host);
  await record.openCompany("c1", { dealId: "d1", returnLabel: "Back to Pipeline" });
  await host.dispatch("click", { closestPatch: { "[data-record-company]": new FakeNode("button") } });
  assert.deepEqual(linked, [["company", "c1"]], "the company link opens the company record");
  await record.switchTab("deals");
  assert.match(panels.deals.innerHTML, /Deals from Acme &lt;Co&gt;/, "the list says whose deals these are");
  assert.match(panels.deals.innerHTML, /Spring newsletter/, "sibling deals carry their titles");
  assert.match(panels.deals.innerHTML, />This deal</);
  assert.match(panels.deals.innerHTML, />Open deal</);
  await host.dispatch("click", { closestPatch: { "[data-select-deal]": { dataset: { selectDeal: "d2" } } } });
  assert.deepEqual(linked, [["company", "c1"], ["deal", "d2"]], "another deal reopens the record on that deal");
  assert.equal(record.getSelectedDealId(), "d1", "the open record never half-switches deals");
  await host.dispatch("click", { closestPatch: { "[data-select-deal]": { dataset: { selectDeal: "d1" } } } });
  assert.equal(linked.length, 2, "the open deal's own button does nothing");
});

test("a deal that cannot load keeps Back and never shows another deal", async () => {
  for (const [name, dealId, byId, message] of [
    ["missing", "gone", httpError(404, "Not found"), /not found/i],
    ["wrong-company", "stray", { id: "stray", organizationId: "other", status: "open" }, /does not belong/],
    ["unreadable", "flaky", httpError(503, "boom"), /could not be loaded/i],
  ]) {
    const financed = [];
    const { host, record } = recordHarness({
      routes: { "GET /directory/companies/c1": company, [`GET /deals/${dealId}`]: byId },
      context: { loadFinance: async (selected) => financed.push(selected.id) },
    });
    const panels = seedPanels(host);
    await record.openCompany("c1", { dealId, returnLabel: "Back to Pipeline" });
    assert.equal(record.getSelectedDealId(), dealId, `${name}: the requested ID is preserved, never replaced`);
    assert.match(host.innerHTML, /data-record-back>[\s\S]*?<span>Pipeline<\/span>/, `${name}: the page keeps its way back`);
    assert.doesNotMatch(host.innerHTML, /crm-deal-head/, `${name}: no deal header without the deal`);
    assert.match(panels.overview.innerHTML, message, `${name}: the failure is the page's first content`);
    assert.doesNotMatch(panels.overview.innerHTML, /Next action|Recent activity|View company record/, `${name}: nothing claims a deal that is not loaded`);
    await record.switchTab("finance");
    assert.deepEqual(financed, [], `${name}: no unrelated finance loads`);
  }
});

test("without its Pipeline row a deal page shows the deal from its own record", async () => {
  const { host, calls, record } = dealHarness({
    routes: { "GET /pipeline?view=all&dealId=d1&limit=1": httpError(503, "pipeline down") },
    context: { ownerName: () => "" },
  });
  seedPanels(host);
  await record.openCompany("c1", { dealId: "d1", returnLabel: "Back to Pipeline" });
  const page = host.innerHTML;
  assert.match(page, /data-status="open"/, "the deal's own status stands in for the stage");
  assert.match(
    page,
    /data-deal-next-action>[\s\S]*Check invoice DEMO-48 is paid by its 15 Nov due date<\/p><p class="dk-next__meta">16 Nov/,
    "its first open Task stands in for the row's action",
  );
  assert.match(page, /Unavailable assignee/, "an unknown owner is never a raw ID");
  assert.equal(calls.filter(({ path }) => path.startsWith("/pipeline?")).length, 1, "the Pipeline is read once");
});

test("deal cards name the deal and keep the product beside the amount", () => {
  const markup = dealsListMarkup({
    deals: [
      { ...deal, contract: { id: "k1", status: "signed" } },
      { id: "d2", organizationId: "c1", status: "open", productKind: "package" },
    ],
    selectedDealId: "d1",
    open: true,
    heading: "Deals from Acme",
  }, context);
  assert.match(markup, /<h3 class="crm-deals-heading">Deals from Acme</);
  assert.match(markup, /<strong>Autumn newsletters, invoice DEMO-48<\/strong>/);
  assert.match(markup, /One-off · €1,200 · Check invoice DEMO-48 is paid by its 15 Nov due date · 16 Nov/);
  assert.match(markup, /contract: signed/);
  assert.match(markup, /<strong>Package<\/strong>/, "an untitled deal is named by its product");
  assert.equal(dealTitle({ productKind: "one-off" }), "One-off");
  assert.equal(dealTitle({ title: "<b>", productKind: "package" }), "<b>", "the raw title is the caller's to escape");
  const escaped = dealTitle({ title: "<b>" }, context);
  assert.notEqual(escaped, undefined);
  assert.doesNotMatch(dealHeaderMarkup({ deal: { ...deal, title: "<script>" }, company, returnLabel: "Back" }, context), /<script>/);
});

test("Mark Do-Not-Contact persists and repaints the reopened company header", async () => {
  let stored = { ...company };
  const { host, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": () => stored,
      "GET /activity/organization/c1?limit=3": preview,
      "POST /organizations/c1/dnc": ({ body }) => {
        stored = { ...stored, doNotContact: body.doNotContact, version: stored.version + 1 };
        return stored;
      },
    },
  });
  seedPanels(host);
  await record.openCompany("c1");
  globalThis.window = { prompt: () => "asked us to stop" };
  try {
    await host.dispatch("click", { closestPatch: { "[data-toggle-company-dnc]": new FakeNode("button") } });
  } finally {
    delete globalThis.window;
  }
  assert.equal(record.getCompany().doNotContact, true, "the reopened record shows the stored flag");
  assert.match(host.innerHTML, /Remove Do-Not-Contact/, "the header follows the stored state");
});

test("the deal overview shows the signed SoW and payment timing recorded on the deal", () => {
  const link = { kind: "link", url: "https://example.test/signed-sow.pdf" };
  assert.equal(signedSowLabel(link), "https://example.test/signed-sow.pdf");
  assert.equal(signedSowLabel({ kind: "file", filename: "sow.pdf" }), "sow.pdf (file)");
  assert.equal(signedSowLabel(undefined), "");
  const markup = dealOverviewMarkup({ deal: { status: "agreed", paymentTiming: "pay-after-publish", sowDocument: link }, company: null, recent: [] }, context);
  assert.match(markup, /Signed SoW/);
  assert.match(markup, /https:\/\/example\.test\/signed-sow\.pdf/);
  assert.doesNotMatch(dealOverviewMarkup({ deal: { status: "open" }, company: null, recent: [] }, context), /Signed SoW/);
});

// One open, one paint: the regression guard for the "Deal" click that showed
// a list, then "Loading deal", then a header over "Loading deal overview".
function paintLog(host) {
  const paints = [];
  let markup = host.innerHTML;
  Object.defineProperty(host, "innerHTML", {
    get: () => markup,
    set: (value) => { markup = value; paints.push(value); },
  });
  return paints;
}

test("a deal opens by its ID alone: one wave of reads, one loading state, one paint", async () => {
  let releaseDeal;
  const dealGate = new Promise((resolve) => { releaseDeal = resolve; });
  const { host, calls, record } = dealHarness({
    routes: { "GET /deals/d1": async () => { await dealGate; return deal; } },
    context: { ensureOwners: async () => { calls.push({ method: "GET", path: "owners" }); } },
  });
  const panels = seedPanels(host);
  const paints = paintLog(host);
  const pending = record.openCompany(null, { dealId: "d1", returnLabel: "Back to Pipeline" });
  // Everything the page shows is asked for by the deal's ID and is already in
  // flight before any response: the company too, so no read waits on another.
  assert.deepEqual(calls.map(({ path }) => path), [
    "/deals/d1",
    "/directory/deals/d1/company",
    "/activity/deal/d1?limit=3",
    "/pipeline?view=all&dealId=d1&limit=1",
    "owners",
  ]);
  assert.equal(paints.length, 1, "exactly one loading state");
  assert.match(paints[0], /data-record-back>[\s\S]*?<span>Pipeline<\/span>/, "the loading state already holds Back");
  assert.match(paints[0], /data-record-title[^>]*>Loading deal…</, "and is shaped like the record: its title slot");
  assert.doesNotMatch(paints[0], /Loading pipeline|role="tablist"/, "no list and no half-built record");
  releaseDeal();
  const opened = await pending;
  const paths = calls.map(({ path }) => path);
  assert.equal(paths.length, 5, "the deal's answer starts no second wave of reads");
  assert.equal(new Set(paths).size, paths.length, "no record is fetched twice");
  assert.equal(paints.length, 2, "the finished record is the only paint after the loading state");
  assert.match(host.innerHTML, /data-record-title[^>]*>Autumn newsletters, invoice DEMO-48</);
  assert.match(host.innerHTML, /data-status="invoiced"[^>]*>Invoiced</, "the Pipeline stage is in the first header paint");
  assert.match(panels.overview.innerHTML, /Deal details/);
  assert.doesNotMatch(panels.overview.innerHTML, /Loading/, "the Overview arrives with the record, never as a second loading state");
  assert.equal(opened.companyId, "c1");
  assert.equal(record.getSelectedDeal().id, "d1");
});

test("a deal that does not exist reports the failure to its opener", async () => {
  const { host, calls, record } = dealHarness({ routes: {
    "GET /deals/d1": httpError(404, "Not found"),
    "GET /directory/deals/d1/company": httpError(404, "Not found"),
  } });
  seedPanels(host);
  const opened = await record.openCompany(null, { dealId: "d1" });
  assert.equal(opened.loadError.status, 404);
  assert.match(host.innerHTML, /Deal not found/);
  assert.ok(!calls.some(({ path }) => path.startsWith("/directory/companies")), "no company is read by an id nothing named");
});

test("a company opens with its summary and preview together and paints once", async () => {
  const { host, calls, record } = recordHarness({
    routes: {
      "GET /directory/companies/c1": company,
      "GET /activity/organization/c1?limit=3": preview,
    },
  });
  const panels = seedPanels(host);
  const paints = paintLog(host);
  const pending = record.openCompany("c1");
  assert.deepEqual(calls.map(({ path }) => path), ["/directory/companies/c1", "/activity/organization/c1?limit=3"]);
  await pending;
  assert.equal(paints.length, 2, "one loading state, then the record");
  assert.match(paints[0], /Loading company…/);
  assert.doesNotMatch(panels.overview.innerHTML, /Loading/);
  assert.match(panels.overview.innerHTML, /Company summary/);
});

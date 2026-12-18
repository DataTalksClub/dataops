import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

import { parseWorkspaceLocation, WORKSPACE_PATH_BY_VIEW, WORKSPACE_ROUTE_DEFINITIONS } from "../src/core/workspace.js";
import { SELF_LOADING_VIEWS } from "../src/shell/startup-orchestration.js";
import { goalChartMarkup, sparklineSvg } from "../src/surfaces/plans/charts.js";
import { goalDetailMarkup } from "../src/surfaces/plans/goal.js";
import { createPlansSurface } from "../src/surfaces/plans/plans-surface.js";
import { defaultPlanFilter, goalProgressLabel, noteRefMarkup, planDetailMarkup, planListMarkup, workCountsLabel } from "../src/surfaces/plans/plans.js";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";

function surfaceHarness(request, route, today = "2026-11-25", create = createPlansSurface) {
  const root = new FakeElement("main");
  const documentRef = new FakeDocument(root);
  const titles = [];
  const navigations = [];
  const surface = create({
    documentList: root,
    documentRef,
    getActiveWorkspaceRoute: () => route,
    navigateCanonicalWorkspace: (dest) => navigations.push(dest),
    request,
    setRouteTitle: (t) => titles.push(t),
    todayIsoDate: () => today,
    workApiUrl: (p, query = {}) => {
      const search = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v !== "" && v !== undefined && v !== null) search.set(k, String(v));
      }
      return `${p}${search.toString() ? `?${search}` : ""}`;
    },
  });
  return { root, titles, navigations, surface };
}

describe("plans and metrics navigation and routes", () => {
  test("index.html places Marketing between Finance and Knowledge with Plans, Campaigns, Content queue and Metrics", () => {
    const html = fs.readFileSync(new URL("../index.html", import.meta.url), "utf8");
    const label = (name) => html.indexOf(`<h2 class="dk-nav-group__label">${name}</h2>`);
    const [opsIdx, salesIdx, financeIdx, mktIdx, knowIdx] = ["Operations", "Sales", "Finance", "Marketing", "Knowledge"].map(label);
    assert.ok(opsIdx > 0 && salesIdx > opsIdx && financeIdx > salesIdx && mktIdx > financeIdx && knowIdx > mktIdx);
    const navItems = (group) =>
      [...group.matchAll(/href="([^"]+)" data-workspace-view="([^"]+)">[\s\S]*?<span class="dk-nav-item__label">([^<]+)<\/span>/g)]
        .map(([, href, view, name]) => [href, view, name]);
    const mktGroup = html.slice(mktIdx, knowIdx);
    assert.deepEqual(navItems(mktGroup), [
      ["/plans", "plans", "Plans"],
      ["/campaigns", "campaigns", "Campaigns"],
      ["/content", "promotion", "Content queue"],
      ["/metrics", "metrics", "Metrics"],
    ]);
    assert.match(mktGroup, /id="promotion-nav-count"/);
    // Sales outreach and its email queue sit with the CRM they work from, not
    // among the marketing campaigns.
    const salesGroup = html.slice(salesIdx, financeIdx);
    assert.deepEqual(navItems(salesGroup), [
      ["/sponsors", "sponsors", "CRM"],
      ["/sales-campaigns", "sales-campaigns", "Sales campaigns"],
      ["/email-queue", "email-queue", "Email queue"],
    ]);
    assert.match(salesGroup, /id="email-queue-nav-count"/);
    assert.doesNotMatch(html, /href="\/(marketing|promotion)"/);
  });

  test("registers the Plans and Metrics routes and marks both as self-loading", () => {
    assert.equal(WORKSPACE_PATH_BY_VIEW.plans, "/plans");
    assert.equal(WORKSPACE_PATH_BY_VIEW.metrics, "/metrics");
    assert.ok(SELF_LOADING_VIEWS.has("plans"));
    assert.ok(SELF_LOADING_VIEWS.has("metrics"));
    for (const pattern of [
      "/plans",
      "/plans/:planId",
      "/plans/:planId/goals/:goalRef",
    ]) {
      assert.equal(WORKSPACE_ROUTE_DEFINITIONS[pattern]?.view, "plans");
    }
    assert.equal(WORKSPACE_ROUTE_DEFINITIONS["/metrics"]?.view, "metrics");
    const planRoute = parseWorkspaceLocation("/plans/academy-visibility");
    assert.equal(planRoute.view, "plans");
    assert.equal(planRoute.params.get("planId"), "academy-visibility");

    const goalRoute = parseWorkspaceLocation("/plans/academy-visibility/goals/nonbrand-impressions");
    assert.equal(goalRoute.params.get("planId"), "academy-visibility");
    assert.equal(goalRoute.params.get("goalRef"), "nonbrand-impressions");

    assert.equal(WORKSPACE_ROUTE_DEFINITIONS["/plans/steps/:stepId"], undefined);
  });

  test("the old Marketing and Promotion addresses are gone, not redirected", () => {
    for (const path of ["/marketing", "/marketing/plans/a", "/marketing/review", "/marketing/metrics", "/promotion"]) {
      assert.equal(parseWorkspaceLocation(path).invalid, true, path);
    }
  });
});


const snapshots = [
  { period: "2026-W46", value: 25, unit: "count", source: "gsc" },
  { period: "2026-W47", value: 33, unit: "count", source: "gsc", provisional: true },
];
const goal = {
  ref: "nonbrand", title: "Non-brand impressions", metricKey: "gsc_nonbrand_impressions",
  scope: "prefix:/academy/", source: "gsc", status: "at-risk", value: 33, snapshots,
  baseline: { value: 20, date: "2026-11-01", note: "GSC export" },
  target: { value: 100, date: "2027-02-28" }, window: "week",
};
const plan = {
  id: "academy", title: "Academy Visibility", status: "active", version: 7,
  ownerId: "marketer", goals: [goal], notesLog: [], startDate: "2026-11-30", endDate: "2027-01-24",
  work: { cards: 0, campaigns: 1, posts: 14, openTasks: 2 },
};
const page = (root) => root.children[0].children[0].innerHTML;

function route(path, params = {}) {
  return { path, params: new URLSearchParams(params) };
}
async function submit(root, selector, data) {
  const original = globalThis.FormData;
  globalThis.FormData = class { get(key) { return data[key]; } };
  try {
    await root.children[0].dispatch("submit", {
      preventDefault() {},
      target: { dataset: {}, matches: (s) => s === selector, closest: () => null },
    });
  } finally { globalThis.FormData = original; }
}

const planTask = {
  id: "task-1", description: "Refresh the free courses page", date: "2026-12-02",
  status: "todo", assigneeId: "marketer",
};
const campaign = {
  key: "standalone:launch", title: "ML Zoomcamp launch", date: "2026-12-07",
  counts: { draft: 2, "changes-requested": 0, approved: 9, rejected: 1, scheduled: 1, published: 0 },
};
const planWork = { cards: [], campaigns: [campaign], tasks: [planTask] };

describe("plans and metrics API contract and rendering", () => {
  test("the plan list opens on the first tab that has a plan", async () => {
    const draft = { ...plan, id: "draft-plan", title: "Draft plan", status: "draft" };
    assert.equal(defaultPlanFilter([plan, draft]), "active");
    assert.equal(defaultPlanFilter([{ ...plan, status: "paused" }]), "active");
    assert.equal(defaultPlanFilter([draft]), "draft");
    assert.equal(defaultPlanFilter([{ ...plan, status: "done" }]), "done");
    assert.equal(defaultPlanFilter([]), "active");

    const h = surfaceHarness(async (url) => (url === "/api/team-members" ? { teamMembers: [] } : { items: [draft] }), route("/plans"));
    await h.surface.renderPlansSurface();
    assert.match(page(h.root), /data-mkt-plan-filter="draft"\s+aria-pressed="true">Draft <span class="dk-count">1<\/span>/);
    assert.match(page(h.root), /href="\/plans\/draft-plan"/);
    assert.doesNotMatch(page(h.root), /No active plans/);
    // A tab the reader picks wins over the default.
    await h.root.children[0].dispatch("click", {
      target: { closest: (selector) => selector === "[data-mkt-plan-filter]" ? { getAttribute: () => "active" } : null },
    });
    assert.match(page(h.root), /No active plans/);
  });

  test("plan list rows show owner, horizon, goal progress and work counts under status tabs", async () => {
    const markup = planListMarkup([plan, { ...plan, id: "draft-plan", title: "Draft plan", status: "draft" }], "2026-11-25");
    assert.match(markup, /Academy Visibility/);
    assert.doesNotMatch(markup, /href="\/plans\/draft-plan"/, "Active is the default tab");
    assert.match(markup, /<h1 class="dk-page-header__title">Plans<\/h1>/);
    assert.match(markup, /data-mkt-plan-filter="active"\s+aria-pressed="true">Active <span class="dk-count">1<\/span>/);
    assert.match(markup, /data-mkt-plan-filter="draft"\s+aria-pressed="false">Draft <span class="dk-count">1<\/span>/);
    assert.match(markup, />Done <span class="dk-count">0<\/span>/);
    assert.match(markup, /href="\/plans\/academy"/);
    assert.match(markup, /<span title="marketer">Unknown user<\/span>/);
    assert.match(markup, /30 Nov–24 Jan 2027/);
    assert.match(markup, /1 goal: at risk/);
    assert.match(markup, /1 campaign · 14 posts · 2 open tasks/);
    assert.match(planListMarkup([plan], "2026-11-25", "", new Map(), "draft"), /No draft plans[\s\S]*New plan/);
    assert.match(planListMarkup([], "2026-11-25"), /No active plans[\s\S]*--status active/);
    assert.match(planListMarkup([], "2026-11-25", "", new Map(), "done"), /No finished plans/);
    assert.match(planListMarkup([], "2026-11-25", "Unavailable"), /Unavailable/);

    assert.equal(goalProgressLabel([]), "no goals");
    assert.equal(goalProgressLabel([{ status: "no-data" }, { status: "no-data" }, {}]), "3 goals: 0 on track, 3 no data");
    assert.equal(goalProgressLabel([{ status: "on-track" }]), "1 goal: on track");
    assert.equal(workCountsLabel({ cards: 4, campaigns: 0, posts: 0, openTasks: 1 }), "4 cards · 0 campaigns · 1 open task");

    const calls = [];
    const h = surfaceHarness(async (url) => {
      calls.push(url);
      if (url === "/api/team-members") return { teamMembers: [{ id: "marketer", name: "Mara Marketer", active: true }] };
      assert.equal(url, "/api/plans");
      return { items: [plan, { ...plan, id: "done-plan", title: "Finished plan", status: "done" }] };
    }, route("/plans"));
    await h.surface.renderPlansSurface();
    assert.deepEqual(calls, ["/api/team-members", "/api/plans"]);
    assert.match(page(h.root), /<span>Mara Marketer<\/span>/);
    assert.deepEqual(h.titles, ["Plans"]);
    await h.root.children[0].dispatch("click", {
      target: { closest: (selector) => selector === "[data-mkt-plan-filter]" ? { getAttribute: () => "done" } : null },
    });
    assert.match(page(h.root), /Finished plan/);
    assert.doesNotMatch(page(h.root), /href="\/plans\/academy"/);
    assert.equal(calls.length, 2, "switching tabs does not refetch");
  });

  test("ISO week snapshots render real chart points and tables, with no step markers", () => {
    assert.match(sparklineSvg(snapshots, goal), /mkt-sparkline__line/);
    const chart = goalChartMarkup(snapshots, goal);
    assert.match(chart, /mkt-chart__baseline/);
    assert.match(chart, /mkt-chart__target/);
    assert.doesNotMatch(chart, /mkt-chart__marker|Step published/);
    assert.match(chart, />22 Nov</);
    assert.doesNotMatch(chart, /NaN/);
    const page = goalDetailMarkup(plan, goal, snapshots, new Map(), "2026-11-25");
    assert.match(page, />16–22 Nov</);
    assert.match(page, /dk-badge--warning">Provisional</);
    assert.match(page, /dk-disclosure__meta">2 recorded · latest 16–22 Nov</);
    assert.match(goalChartMarkup([], goal), /No snapshots/);
  });

  test("a note ref is a compact badge: long values truncate with a title, a URL is a named link", () => {
    assert.equal(noteRefMarkup(""), "");
    assert.equal(noteRefMarkup("review"), '<span class="dk-badge mkt-note-ref">review</span>');
    const id = "Sentinel_e4e303ed9a1b4c2d";
    assert.equal(noteRefMarkup(id), `<span class="dk-badge mkt-note-ref" title="${id}">Sentinel_e4e303…</span>`);
    const url = "https://example.com/report?a=1&b=2";
    const link = noteRefMarkup(url);
    assert.equal(link, '<a class="mkt-link mkt-note-ref" href="https://example.com/report?a=1&amp;b=2" target="_blank" rel="noopener">Reference</a>');
    assert.match(noteRefMarkup('<b>"x"</b>'), /&lt;b&gt;/);
    const markup = planDetailMarkup({ ...plan, notesLog: [{ createdAt: "2026-12-01T10:00:00Z", ref: id, text: "Checked" }] },
      {}, new Map(), new Map(), "", "2026-12-02");
    assert.match(markup, /title="Sentinel_e4e303ed9a1b4c2d">Sentinel_e4e303…</);
  });

  test("plan detail shows objective, goals, campaigns, tasks (open first), notes and sources", () => {
    const work = { ...planWork, tasks: [planTask, { ...planTask, id: "task-0", status: "done", description: "Done earlier", date: "2026-11-01" }] };
    const markup = planDetailMarkup({ ...plan, objective: "One useful article a week", sources: [{ name: "Research", url: "https://example.com/r" }] },
      work, new Map(), new Map([["marketer", "Mara"]]), "", "2026-12-02");
    assert.match(markup, /<h2 class="dk-record__section-title">Objective<\/h2><p class="mkt-objective">One useful article a week<\/p>/);
    assert.match(markup, /mkt-sparkline__line/);
    assert.match(markup, /33 → 100 by 28 Feb 2027/);
    const unmeasured = planDetailMarkup({ ...plan, goals: [{ ref: "g", title: "Clicks", status: "no-data", value: null, target: null }] }, {}, new Map(), new Map(), "", "2026-11-25");
    assert.match(unmeasured, /<span class="mkt-muted mkt-goal-row__progress">No target yet<\/span>/);
    assert.doesNotMatch(unmeasured, /mkt-goal-row__spark|→ no target yet/);
    assert.match(markup, /dk-badge--warning">At risk</);
    assert.equal(markup.match(/href="\/metrics"/g).length, 1, "one link to Metrics, on the Goals heading");
    // Articles stay off the page until blog planning ships; no placeholder.
    assert.doesNotMatch(markup, /Articles/);
    assert.match(markup, /href="\/content\?campaign=standalone%3Alaunch"/);
    assert.match(markup, /12 posts · 2 drafts/);
    assert.match(markup, /<h2 class="dk-record__section-title">Tasks<\/h2>/);
    assert.match(markup, /href="\/tasks\?taskId=task-1"/);
    // Dialog links are left to the application's link handler, which opens
    // them over the plan; the frame's own navigation would leave the page.
    assert.doesNotMatch(markup, /href="\/tasks\?taskId=[^"]*" data-mkt-nav/);
    assert.ok(markup.indexOf("Refresh the free courses page") < markup.indexOf("Done earlier"), "open work first");
    assert.match(markup, /dk-disclosure__title">Closed tasks<\/span><span class="dk-disclosure__meta">1</);
    assert.match(markup, /data-mkt-add-task-form/);
    assert.match(markup, /Add task/);
    assert.match(markup, /dk-disclosure__title">Notes<\/span><span class="dk-disclosure__meta">None yet</);
    assert.match(markup, /href="https:\/\/example.com\/r"/);
    assert.doesNotMatch(markup, /Steps|Add step|data-mkt-step-tab|plans\/steps/);

    const empty = planDetailMarkup({ ...plan, goals: [] }, { cards: [], campaigns: [], tasks: [] });
    assert.match(empty, /No objective yet[\s\S]*--objective/);
    assert.match(empty, /No goals yet[\s\S]*dataops plans goals add academy --version 7/);
    assert.match(empty, /No campaigns linked yet/);
    assert.match(empty, /No tasks yet\. Add the next action below/);
    assert.match(empty, /No notes yet/);
    assert.match(empty, /No sources yet[\s\S]*--source NAME=URL/);
    assert.doesNotMatch(empty, /aria-label="Cards"/);
    assert.match(planDetailMarkup(plan, {}, new Map(), new Map(), "Work unavailable"), /Work unavailable/);
    const withCards = planDetailMarkup(plan, { ...planWork, cards: [{ id: "c1", title: "Teaching kit", templateId: "t", anchorDate: "2027-01-12", stage: "Draft" }] }, new Map(), new Map(), "", "2026-12-02");
    assert.match(withCards, /href="\/cards\?cardId=c1">Teaching kit/);
  });

  test("reads /api/plans, the plan's linked work and goal series from /api/metrics", async () => {
    const cases = [
      [route("/plans"), "Academy Visibility"],
      [route("/plans/academy", { planId: "academy" }), "Refresh the free courses page"],
      [route("/plans/academy/goals/nonbrand", { planId: "academy", goalRef: "nonbrand" }), "mkt-chart__line"],
    ];
    for (const [activeRoute, expected] of cases) {
      const calls = [];
      const { root, surface } = surfaceHarness(async (url) => {
        calls.push(url);
        if (url === "/api/team-members") return { teamMembers: [] };
        if (url === "/api/plans") return { items: [plan] };
        if (url.endsWith("/work")) return planWork;
        if (url.includes("/goals/")) return { ...goal, planId: plan.id, version: plan.version };
        return plan;
      }, activeRoute);
      await surface.renderPlansSurface();
      assert.ok(page(root).includes(expected), activeRoute.path);
      assert.ok(calls.every((url) => !url.includes("/api/marketing")), activeRoute.path);
      if (activeRoute.path === "/plans/academy") assert.ok(calls.includes("/api/plans/academy/work"));
    }
  });

  test("a plan page starts the plan, its work and the owner names together", async () => {
    const calls = [];
    let releasePlan;
    const { root, surface } = surfaceHarness((url) => {
      calls.push(url);
      if (url === "/api/team-members") return Promise.resolve({ teamMembers: [] });
      if (url.endsWith("/work")) return Promise.resolve(planWork);
      if (url === "/api/plans/academy") return new Promise((resolve) => { releasePlan = () => resolve(plan); });
      return Promise.resolve({});
    }, route("/plans/academy", { planId: "academy" }));
    const rendering = surface.renderPlansSurface();
    await Promise.resolve();
    // Nothing that only needs the plan id waits for the plan itself.
    assert.deepEqual([...calls].sort(), ["/api/plans/academy", "/api/plans/academy/work", "/api/team-members"]);
    releasePlan();
    await rendering;
    assert.ok(page(root).includes("Refresh the free courses page"));
    assert.equal(calls.filter((url) => url === "/api/plans/academy/work").length, 1, "the work is read once");
  });

  test("Add task creates an ad-hoc Task with the plan as subject; notes send the plan version", async () => {
    const writes = [];
    const request = async (url, options) => {
      if (options?.method) { writes.push([url, JSON.parse(options.body)]); return {}; }
      if (url.endsWith("/work")) return { cards: [], campaigns: [], tasks: [] };
      if (url === "/api/team-members") return { teamMembers: [] };
      return plan;
    };
    const h = surfaceHarness(request, route("/plans/academy", { planId: plan.id }));
    await h.surface.renderPlansSurface();
    await submit(h.root, "[data-mkt-note-form]", { text: "Checked GSC", ref: "review" });
    await submit(h.root, "[data-mkt-add-task-form]", { description: "Write the vs article", date: "2026-12-09" });
    assert.equal(writes[0][0], "/api/plans/academy/notes");
    assert.equal(writes[0][1].version, 7);
    assert.deepEqual(writes[1], ["/api/tasks", {
      description: "Write the vs article", date: "2026-12-09", subject: { type: "plan", id: "academy" },
    }]);
  });

  test("failed writes preserve the form and display an actionable error", async () => {
    const h = surfaceHarness(async (url, options) => {
      if (options?.method) throw new Error("Record changed; reload and retry with version");
      if (url.endsWith("/work")) return { cards: [], campaigns: [], tasks: [] };
      return plan;
    }, route("/plans/academy", { planId: plan.id }));
    await h.surface.renderPlansSurface();
    await submit(h.root, "[data-mkt-note-form]", { text: "Keep this note" });
    assert.match(page(h.root), /Academy Visibility/);
    const notice = h.root.children[0].children[0].children.at(-1);
    assert.match(notice.textContent, /Record changed/);
  });

  test("a plan or goal that cannot be shown says which, in the record's place, with the way back", async () => {
    const missing = async (url) => {
      if (url === "/api/team-members") return { teamMembers: [] };
      const error = new Error("Not found"); error.status = 404; throw error;
    };
    const gone = surfaceHarness(missing, route("/plans/gone", { planId: "gone" }));
    const pending = gone.surface.renderPlansSurface();
    assert.match(page(gone.root), /class="dk-record record-skeleton" role="status" aria-label="Loading plan"/);
    await pending;
    assert.match(page(gone.root), /<a class="dk-record__back" href="\/plans" data-mkt-nav>[\s\S]*<h1 class="dk-record__title">Plan not found<\/h1>/);
    assert.match(page(gone.root), /The plan may have been renamed or removed\./);
    assert.doesNotMatch(page(gone.root), /data-mkt-retry/, "retrying cannot bring back a missing record");

    const failing = surfaceHarness(async (url) => {
      if (url === "/api/team-members") return { teamMembers: [] };
      if (url.includes("/goals/")) throw new Error("Service unavailable");
      return plan;
    }, route("/plans/academy/goals/nonbrand", { planId: "academy", goalRef: "missing" }));
    await failing.surface.renderPlansSurface();
    assert.match(page(failing.root), /<a class="dk-record__back" href="\/plans\/academy" data-mkt-nav>[\s\S]*<span>Academy Visibility<\/span>/);
    assert.match(page(failing.root), /<h1 class="dk-record__title">Goal could not be loaded<\/h1>[\s\S]*Service unavailable[\s\S]*data-mkt-retry/);
  });

  test("API errors render retry states and navigation uses the shell", async () => {
    const h = surfaceHarness(async () => { const error = new Error("Not found"); error.status = 404; throw error; }, route("/plans"));
    await h.surface.renderPlansSurface();
    assert.match(page(h.root), /Not found \(404\)[\s\S]*data-mkt-retry/);
    let prevented = false;
    await h.root.children[0].dispatch("click", {
      button: 0, preventDefault() { prevented = true; },
      target: { closest: (selector) => selector === "a[data-mkt-nav]" ? { getAttribute: () => "/plans/academy" } : null },
    });
    assert.ok(prevented);
    assert.deepEqual(h.navigations, ["/plans/academy"]);
  });
});

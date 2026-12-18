import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, test } from "node:test";

import {
  ADMIN_ONLY_VIEWS,
  NAV_GROUPS,
  accessRole,
  adminOnlyViewForPath,
  canOfferPath,
  canOpenPath,
  canSeeView,
  isAdminAccess,
  isAdminOnlyError,
  setAccessRole,
  visibleNavGroups,
} from "../src/core/access.js";
import { WORKSPACE_ROUTE_DEFINITIONS } from "../src/core/workspace.js";
import { createSurfaceComposition } from "../src/runtime/surface-composition.js";
import { ACCESS_ROLE_STORAGE_KEY, createAccessShell, loadAccountRole } from "../src/shell/access.js";
import { createAccountShell } from "../src/shell/account.js";
import { createApiClient } from "../src/shell/api.js";
import { readAppCss } from "./support/app-css.mjs";
import { FakeDocument, FakeElement, nextTicks } from "./support/fake-dom.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const indexHtml = readFileSync(path.join(repoRoot, "frontend/index.html"), "utf8");

const labels = (groups) => groups.map(({ label, items }) => [label, items.map((entry) => entry.label)]);

afterEach(() => setAccessRole(""));

describe("which destinations an account sees", () => {
  test("an admin sees every group in order", () => {
    assert.deepEqual(labels(visibleNavGroups("admin")), [
      ["Tasks", ["Queue", "Cards", "Templates", "Recurring", "Inbox"]],
      ["Operations", ["Newsletter", "Calendar", "Podcast"]],
      ["Sales", ["CRM", "Sales campaigns", "Email queue"]],
      ["Finance", ["Finance", "Bookkeeping", "Inventory"]],
      ["Marketing", ["Plans", "Campaigns", "Content queue", "Metrics"]],
      ["Knowledge", ["Operating Model", "Process Docs"]],
      ["Admin", ["Documents", "Admin", "Users"]],
    ]);
  });

  test("every other account loses the closed destinations, and a group left empty goes with them", () => {
    for (const role of ["operator", "", undefined, "viewer"]) {
      assert.deepEqual(labels(visibleNavGroups(role)), [
        ["Tasks", ["Queue", "Cards", "Templates", "Recurring", "Inbox"]],
        ["Operations", ["Newsletter", "Calendar", "Podcast"]],
        ["Marketing", ["Plans", "Campaigns", "Content queue", "Metrics"]],
        ["Knowledge", ["Operating Model", "Process Docs"]],
      ], `role ${role}`);
    }
  });

  test("closes exactly the nine admin-only views", () => {
    assert.deepEqual(
      [...ADMIN_ONLY_VIEWS].sort(),
      ["admin", "bookkeeping", "documents", "email-queue", "finance", "inventory", "sales-campaigns", "sponsors", "users"],
    );
    assert.equal(canSeeView("finance", "admin"), true);
    assert.equal(canSeeView("finance", "operator"), false);
    assert.equal(canSeeView("email-queue", "admin"), true);
    assert.equal(canSeeView("email-queue", "operator"), false);
    assert.equal(canSeeView("promotion", "operator"), true);
    assert.equal(canSeeView("tasks", ""), true);
  });

  test("the sidebar markup mirrors the model: groups, order, labels and admin-only marks", () => {
    const nav = indexHtml.slice(indexHtml.indexOf('<nav class="dk-sidebar__nav"'), indexHtml.indexOf("</nav>"));
    const groups = nav.split('<div class="dk-nav-group"').slice(1).map((chunk) => ({
      adminOnly: chunk.startsWith(" data-admin-only>"),
      label: chunk.match(/<h2 class="dk-nav-group__label">([^<]+)<\/h2>/)[1],
      items: [...chunk.matchAll(/<a [^>]*>/g)].map(([tag]) => ({
        key: tag.match(/data-(?:workspace-view|tasks-section)="([^"]+)"/)[1],
        adminOnly: / data-admin-only[ >]/.test(tag),
      })),
      itemLabels: [...chunk.matchAll(/<span class="dk-nav-item__label">([^<]+)<\/span>/g)].map((match) => match[1]),
    }));

    assert.deepEqual(
      groups.map(({ label, itemLabels }) => [label, itemLabels]),
      labels(NAV_GROUPS),
    );
    assert.deepEqual(
      groups.map(({ items }) => items),
      NAV_GROUPS.map(({ items }) => items.map(({ key, adminOnly }) => ({ key, adminOnly }))),
    );
    // A group carries the mark itself exactly when nothing in it stays open.
    assert.deepEqual(
      groups.filter((entry) => entry.adminOnly).map((entry) => entry.label),
      NAV_GROUPS.filter(({ items }) => items.every((entry) => entry.adminOnly)).map(({ label }) => label),
    );
    assert.deepEqual(groups.filter((entry) => entry.adminOnly).map((entry) => entry.label), ["Sales", "Finance", "Admin"]);
  });

  test("one stylesheet rule hides the marked destinations unless the page is marked admin", () => {
    assert.match(readAppCss(), /:root:not\(\[data-access="admin"\]\) \[data-admin-only\] \{ display: none; \}/);
  });

  test("the boot script marks the page before first paint from the remembered role only", () => {
    const script = indexHtml.match(/<script>\s*\/\/ Access boot[\s\S]*?<\/script>/)[0].replace(/<\/?script>/g, "");
    const boot = (stored) => {
      const documentRef = { documentElement: { dataset: {} } };
      const storage = {
        getItem: (key) => {
          assert.equal(key, ACCESS_ROLE_STORAGE_KEY);
          if (stored instanceof Error) throw stored;
          return stored;
        },
      };
      new Function("document", "localStorage", script)(documentRef, storage);
      return documentRef.documentElement.dataset.access;
    };
    assert.equal(boot("admin"), "admin");
    assert.equal(boot("operator"), "restricted");
    assert.equal(boot(null), "restricted");
    assert.equal(boot(new Error("storage blocked")), "restricted");
    // The boot runs before the stylesheets that hide on it are applied.
    assert.ok(indexHtml.indexOf("// Access boot") < indexHtml.indexOf('<link rel="stylesheet"'));
  });
});

describe("which addresses are closed", () => {
  test("every route of a closed view is closed, and nothing else", () => {
    const closed = Object.keys(WORKSPACE_ROUTE_DEFINITIONS).filter((pattern) =>
      ADMIN_ONLY_VIEWS.has(WORKSPACE_ROUTE_DEFINITIONS[pattern].view));
    assert.deepEqual(closed, [
      "/finance",
      "/bookkeeping",
      "/bookkeeping/transactions/:transactionId",
      "/bookkeeping/invoices/:invoiceId",
      "/bookkeeping/statement-lines/:period/:bankKey",
      "/bookkeeping/tuition/:agreementId",
      "/inventory",
      "/invertory",
      "/sponsors",
      "/sponsors/pipeline",
      "/sponsors/companies",
      "/sponsors/people",
      "/sponsors/followups",
      "/sponsors/leads",
      "/sponsors/newsletters",
      "/sponsors/money",
      "/sponsors/deals/:dealId",
      "/sponsors/companies/:companyId",
      "/sponsors/people/:personId",
      "/sponsors/leads/:leadId",
      "/sponsors/newsletters/:newsletterId",
      "/email-queue",
      "/sales-campaigns",
      "/sales-campaigns/:campaignId",
      "/documents",
      "/documents/signing",
      "/admin",
      "/users",
    ]);
  });

  test("resolves concrete addresses, with a query or a record id", () => {
    assert.equal(adminOnlyViewForPath("/finance?year=2026"), "finance");
    assert.equal(adminOnlyViewForPath("/bookkeeping?month=2026-11&tx=1"), "bookkeeping");
    assert.equal(adminOnlyViewForPath("/bookkeeping/transactions/tx-1"), "bookkeeping");
    assert.equal(adminOnlyViewForPath("/bookkeeping/statement-lines/2026-11/finom%3Aline-1"), "bookkeeping");
    assert.equal(adminOnlyViewForPath("/inventory?tx=tx-1"), "inventory");
    assert.equal(adminOnlyViewForPath("/invertory"), "inventory");
    assert.equal(adminOnlyViewForPath("/sponsors"), "sponsors");
    assert.equal(adminOnlyViewForPath("/sponsors/deals/deal-1"), "sponsors");
    assert.equal(adminOnlyViewForPath("/sales-campaigns/c%201"), "sales-campaigns");
    assert.equal(adminOnlyViewForPath("/email-queue"), "email-queue");
    assert.equal(adminOnlyViewForPath("/email-queue?item=eq-1"), "email-queue");
    assert.equal(adminOnlyViewForPath("/email-queue?campaign=c1&status=review"), "email-queue");
    assert.equal(adminOnlyViewForPath("/documents/signing"), "documents");
    assert.equal(adminOnlyViewForPath("/admin"), "admin");
    assert.equal(adminOnlyViewForPath("/users"), "users");
    for (const open of ["/", "/tasks?taskId=1", "/cards", "/promotion", "/newsletter/42", "/processes", ""]) {
      assert.equal(adminOnlyViewForPath(open), "", open);
    }
  });

  test("never closes a link that leaves the workspace", () => {
    assert.equal(adminOnlyViewForPath("https://docs.example.invalid/finance"), "");
    assert.equal(adminOnlyViewForPath("//example.invalid/users"), "");
    assert.equal(adminOnlyViewForPath("mailto:someone@example.invalid"), "");
    assert.equal(canOpenPath("https://docs.example.invalid/finance", "operator"), true);
  });

  test("offers a closed address to an admin only, and to nobody while the role is unknown", () => {
    assert.equal(canOpenPath("/sponsors/deals/d1", "admin"), true);
    assert.equal(canOpenPath("/sponsors/deals/d1", "operator"), false);
    assert.equal(accessRole(), "");
    assert.equal(isAdminAccess(), false);
    assert.equal(canOfferPath("/finance"), false);
    assert.equal(canOfferPath("/email-queue?item=eq-1"), false);
    assert.equal(canOfferPath("/tasks"), true);
    setAccessRole("admin");
    assert.equal(canOfferPath("/finance"), true);
    assert.equal(canOfferPath("/email-queue?item=eq-1"), true);
    setAccessRole(null);
    assert.equal(accessRole(), "");
  });
});

function createStorage(initial = {}) {
  const values = new Map(Object.entries(initial));
  return {
    values,
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
  };
}

function createShellHarness(options = {}) {
  const documentList = new FakeElement("div");
  const documentRef = new FakeDocument(documentList);
  documentRef.documentElement = new FakeElement("html");
  const storage = options.storage || createStorage(options.remembered ? { [ACCESS_ROLE_STORAGE_KEY]: options.remembered } : {});
  const requests = [];
  const navigations = [];
  const titles = [];
  const adminAccess = [];
  let route = options.route || null;
  let answer = options.answer || (() => ({ user: { id: "u1", role: "operator" } }));
  const shell = createAccessShell({
    documentList,
    documentRef,
    getActiveWorkspaceRoute: () => route,
    isOperationsWorkspaceVisible: () => options.workspaceVisible ?? true,
    navigateCanonicalWorkspace: (...args) => navigations.push(args),
    onAdminAccess: () => adminAccess.push(shell.role()),
    onRefreshed: () => options.onRefreshed?.(),
    readLocalPreviewContext: async () => options.localContext || null,
    request: async (url) => {
      requests.push(String(url));
      return answer(String(url));
    },
    setRouteTitle: (title) => titles.push(title),
    storage,
    usersFromWorkPayload: (payload) => payload.users || [],
    workApiUrl: (url) => url,
  });
  return {
    adminAccess,
    documentList,
    documentRef,
    navigations,
    requests,
    shell,
    storage,
    titles,
    setAnswer(next) {
      answer = next;
    },
    setRoute(next) {
      route = next;
    },
    state: () => documentList.children[0]?.dataset.accessState || "",
    access: () => documentRef.documentElement.dataset.access,
  };
}

describe("learning and remembering the role", () => {
  test("stays closed until the server answers, then remembers the answer", async () => {
    const harness = createShellHarness({ answer: () => ({ user: { id: "u1", role: "admin" } }) });
    assert.equal(harness.shell.getStatus(), "pending");
    assert.equal(harness.access(), "restricted");
    assert.equal(harness.shell.isClosed("finance"), true);
    assert.equal(harness.shell.isClosed("tasks"), false);

    await harness.shell.refresh();
    assert.deepEqual(harness.requests, ["/api/me"]);
    assert.equal(harness.shell.getStatus(), "known");
    assert.equal(harness.access(), "admin");
    assert.equal(harness.shell.role(), "admin");
    assert.equal(harness.shell.isClosed("finance"), false);
    assert.equal(harness.storage.getItem(ACCESS_ROLE_STORAGE_KEY), "admin");
  });

  test("restores a remembered admin at once and corrects it when the server disagrees", async () => {
    const harness = createShellHarness({
      remembered: "admin",
      route: { path: "/finance", params: {}, view: "finance" },
    });
    assert.equal(harness.access(), "admin");
    assert.equal(harness.shell.isClosed("users"), false);

    await harness.shell.refresh();
    assert.equal(harness.access(), "restricted");
    assert.equal(harness.shell.isClosed("users"), true);
    assert.equal(harness.storage.getItem(ACCESS_ROLE_STORAGE_KEY), "operator");
    // The closed address on screen repaints in place, without a history entry.
    assert.equal(harness.navigations.length, 1);
    assert.equal(harness.navigations[0][0], "/finance");
    assert.deepEqual(harness.navigations[0][2], {
      route: { path: "/finance", params: {}, view: "finance" },
      history: "none",
      reload: true,
    });
  });

  test("leaves an open page alone when the role arrives or changes", async () => {
    const harness = createShellHarness({ route: { path: "/tasks", params: {}, view: "tasks" } });
    await harness.shell.refresh();
    harness.shell.learn("admin");
    harness.shell.learn("admin");
    assert.deepEqual(harness.navigations, []);

    const hidden = createShellHarness({ route: { path: "/users", params: {}, view: "users" }, workspaceVisible: false });
    hidden.shell.learn("admin");
    assert.deepEqual(hidden.navigations, []);
  });

  test("treats an account without a role as an ordinary account", async () => {
    const harness = createShellHarness({ answer: () => ({ user: { id: "u1" } }) });
    await harness.shell.refresh();
    assert.equal(harness.shell.role(), "operator");
    assert.equal(harness.access(), "restricted");
    assert.equal(harness.shell.getStatus(), "known");
  });

  test("reads the acting account from the member list in a local preview", async () => {
    const role = await loadAccountRole({
      readLocalPreviewContext: async () => ({ actorEmail: "Ada@Example.invalid", localPreview: true }),
      request: async (url) => {
        assert.equal(url, "/api/users");
        return { users: [{ id: "u1", email: "ada@example.invalid", role: "admin" }, { id: "u2", role: "operator" }] };
      },
      usersFromWorkPayload: (payload) => payload.users,
      workApiUrl: (url) => url,
    });
    assert.equal(role, "admin");
  });

  test("keeps a remembered role through an outage, and says so when nothing is remembered", async () => {
    const failing = () => {
      throw new Error("offline");
    };
    const remembered = createShellHarness({ remembered: "admin", answer: failing });
    await remembered.shell.refresh();
    assert.equal(remembered.shell.getStatus(), "known");
    assert.equal(remembered.access(), "admin");

    const fresh = createShellHarness({ answer: failing, route: { path: "/users", params: {}, view: "users" } });
    await fresh.shell.refresh();
    assert.equal(fresh.shell.getStatus(), "failed");
    assert.equal(fresh.shell.isClosed("users"), true);
    assert.equal(fresh.navigations.length, 1);
  });

  test("says when the server has answered, and stays quiet when it has not", async () => {
    // The shell uses this to name the account on a route that never loads the work model.
    let refreshed = 0;
    const answered = createShellHarness({ onRefreshed: () => { refreshed += 1; } });
    await answered.shell.refresh();
    assert.equal(refreshed, 1);

    const offline = createShellHarness({
      remembered: "admin",
      answer: () => { throw new Error("offline"); },
      onRefreshed: () => { refreshed += 1; },
    });
    await offline.shell.refresh();
    assert.equal(refreshed, 1);
  });

  test("forgets the role on sign-out and survives blocked storage", async () => {
    const harness = createShellHarness({ remembered: "admin" });
    harness.shell.forget();
    assert.equal(harness.storage.getItem(ACCESS_ROLE_STORAGE_KEY), null);

    const blocked = {
      getItem: () => { throw new Error("blocked"); },
      setItem: () => { throw new Error("blocked"); },
      removeItem: () => { throw new Error("blocked"); },
    };
    const guarded = createShellHarness({ storage: blocked, answer: () => ({ user: { role: "admin" } }) });
    assert.equal(guarded.shell.getStatus(), "pending");
    await guarded.shell.refresh();
    assert.equal(guarded.access(), "admin");
    guarded.shell.forget();
  });

  test("the account shell reports the actor's role and clears the memory on sign-out", async () => {
    const node = (id) => {
      const element = new FakeElement("div");
      element.id = id;
      return element;
    };
    const signOut = node("settings-sign-out-button");
    signOut.append(new FakeElement("span"));
    const documentRef = new FakeDocument(
      node("settings-button"), node("settings-menu"), signOut, node("account-identity"), node("account-work-scope-list"),
    );
    const meta = new FakeElement("span");
    meta.setAttribute("data-account-meta", "");
    documentRef.addRoot(meta);
    const actors = [];
    let signedOut = 0;
    const assigned = [];
    const account = createAccountShell({
      canLeaveCurrentDocument: async () => true,
      documentRef,
      fetchImpl: async () => ({ ok: false }),
      isOperationsWorkspaceVisible: () => false,
      locationRef: { hostname: "ops.example.invalid", assign: (url) => assigned.push(url) },
      onActorKnown: (actor) => actors.push(actor.role),
      onSignOut: () => { signedOut += 1; },
      refreshDocuments: () => {},
      shell: { closePopovers() {} },
    });
    await account.refreshAccountIdentity({ user: { id: "u1" } }, [{ id: "u1", name: "Ada", role: "admin" }], null);
    assert.deepEqual(actors, ["admin"]);
    await account.refreshAccountIdentity({}, [], null);
    assert.deepEqual(actors, ["admin"]);
    await signOut.click();
    await nextTicks();
    assert.equal(signedOut, 1);
    assert.deepEqual(assigned, ["/logout"]);
  });
});

describe("work only an admin may ask for", () => {
  test("starts when the server reports an admin, once", async () => {
    const harness = createShellHarness({ answer: () => ({ user: { id: "u1", role: "admin" } }) });
    assert.deepEqual(harness.adminAccess, []);
    await harness.shell.refresh();
    assert.deepEqual(harness.adminAccess, ["admin"]);
    harness.shell.learn("admin");
    await harness.shell.refresh();
    assert.deepEqual(harness.adminAccess, ["admin"]);
  });

  test("never starts for another account, an unknown role or an outage", async () => {
    const operator = createShellHarness();
    await operator.shell.refresh();
    operator.shell.learn("");
    assert.deepEqual(operator.adminAccess, []);

    const offline = createShellHarness({ answer: () => { throw new Error("offline"); } });
    await offline.shell.refresh();
    assert.deepEqual(offline.adminAccess, []);
  });

  test("leaves a remembered admin to the startup request and restarts after a correction", async () => {
    // The page asks at startup for a remembered admin, so confirming it adds nothing.
    const remembered = createShellHarness({ remembered: "admin", answer: () => ({ user: { role: "admin" } }) });
    assert.equal(remembered.shell.isClosed("email-queue"), false);
    await remembered.shell.refresh();
    assert.deepEqual(remembered.adminAccess, []);

    const corrected = createShellHarness({ remembered: "operator" });
    assert.equal(corrected.shell.isClosed("email-queue"), true);
    corrected.shell.learn("admin");
    assert.deepEqual(corrected.adminAccess, ["admin"]);
  });

  test("the page asks for the Email queue count through the access check only", () => {
    const source = readFileSync(path.join(repoRoot, "frontend/src/runtime/application.js"), "utf8");
    const calls = [...source.matchAll(/^.*refreshEmailQueueBadge\(\).*$/gm)].map(([line]) => line.trim());
    assert.deepEqual(calls, [
      "onAdminAccess: () => emailQueueSurface?.refreshEmailQueueBadge(),",
      'if (!accessShell.isClosed("email-queue")) emailQueueSurface.refreshEmailQueueBadge();',
    ]);
  });
});

describe("opening a closed address", () => {
  test("shows one calm state with a single way back to the Queue, and loads nothing", async () => {
    const harness = createShellHarness({ remembered: "operator" });
    assert.equal(harness.shell.renderClosedView("finance"), true);
    assert.equal(harness.state(), "admin-only");
    const wrap = harness.documentList.children[0];
    assert.equal(wrap.querySelector("h1").textContent, "This area is available to admin accounts only");
    const actions = wrap.querySelectorAll("a, button");
    assert.equal(actions.length, 1);
    assert.equal(actions[0].textContent, "Back to Queue");
    assert.equal(actions[0].href, "/tasks");
    assert.match(actions[0].className, /dk-button--primary/);
    assert.deepEqual(harness.requests, []);
    assert.deepEqual(harness.titles, ["Admin accounts only"]);

    // A plain click routes in place; a modified click is left to the browser.
    await actions[0].dispatch("click", { metaKey: true });
    assert.deepEqual(harness.navigations, []);
    let prevented = false;
    await actions[0].dispatch("click", { preventDefault: () => { prevented = true; } });
    assert.equal(prevented, true);
    assert.deepEqual(harness.navigations, [["/tasks"]]);
  });

  test("renders the surface for an admin and for every open view", () => {
    const admin = createShellHarness({ remembered: "admin" });
    assert.equal(admin.shell.renderClosedView("finance"), false);
    assert.equal(admin.documentList.children.length, 0);
    assert.equal(admin.shell.renderClosedView("email-queue"), false);
    const operator = createShellHarness({ remembered: "operator" });
    assert.equal(operator.shell.renderClosedView("promotion"), false);
    assert.equal(operator.shell.renderClosedView("tasks"), false);
  });

  test("closes the Email queue and every address in it without asking the queue for anything", () => {
    const harness = createShellHarness({ remembered: "operator" });
    assert.equal(harness.shell.isClosed("email-queue"), true);
    assert.equal(harness.shell.renderClosedView("email-queue"), true);
    assert.equal(harness.state(), "admin-only");
    assert.deepEqual(harness.requests, []);
  });

  test("waits quietly while the role is unknown, then repaints", async () => {
    const harness = createShellHarness({ route: { path: "/users", params: {}, view: "users" } });
    assert.equal(harness.shell.renderClosedView("users"), true);
    assert.equal(harness.state(), "pending");
    assert.equal(harness.documentList.querySelectorAll("a, button").length, 0);
    await harness.shell.refresh();
    assert.equal(harness.navigations.length, 1);
    assert.equal(harness.shell.renderClosedView("users"), true);
    assert.equal(harness.state(), "admin-only");
  });

  test("offers one retry when the role could not be read", async () => {
    let fail = true;
    const harness = createShellHarness({
      answer: () => {
        if (fail) throw new Error("offline");
        return { user: { role: "admin" } };
      },
    });
    await harness.shell.refresh();
    harness.shell.renderClosedView("bookkeeping");
    assert.equal(harness.state(), "failed");
    const buttons = harness.documentList.querySelectorAll("a, button");
    assert.equal(buttons.length, 1);
    assert.equal(buttons[0].textContent, "Try again");
    fail = false;
    await buttons[0].click();
    await nextTicks(4);
    assert.equal(harness.shell.getStatus(), "known");
    assert.equal(harness.shell.renderClosedView("bookkeeping"), false);
  });

  test("the workspace paints the closed state instead of calling the surface", () => {
    const rendered = [];
    const closed = new Set(["finance"]);
    const body = new FakeElement("body");
    const workspaceState = { activeWorkspaceView: "finance", activeTasksSection: "queue" };
    const surface = (name) => () => () => rendered.push(name);
    const composition = createSurfaceComposition({
      body,
      getRenderFinanceOverviewSurface: surface("finance"),
      getRenderTasksSurface: surface("tasks"),
      renderClosedView: (view) => closed.has(view),
      searchInput: new FakeElement("input"),
      settleBackgroundRender: () => {},
      tasksNavSectionButtons: [],
      workspaceNavButtons: [],
      workspaceState,
    });
    composition.renderOperationsWorkspace([]);
    assert.deepEqual(rendered, []);
    closed.clear();
    composition.renderOperationsWorkspace([]);
    workspaceState.activeWorkspaceView = "tasks";
    composition.renderOperationsWorkspace([]);
    assert.deepEqual(rendered, ["finance", "tasks"]);
  });
});

describe("a refused request", () => {
  const client = (status, payload) => createApiClient({
    apiBase: "https://ops.example.invalid",
    storage: { getItem: () => null },
    fetchImpl: async () => ({ ok: false, status, statusText: "Forbidden", text: async () => JSON.stringify(payload) }),
  });

  test("reads as one quiet sentence whatever the route said", async () => {
    const { request, apiUrl } = client(403, {
      error: "sponsor-crm is available to admin accounts only",
      code: "admin_only_area",
      area: "crm",
    });
    await assert.rejects(request(apiUrl("/api/sponsor-crm/directory/people")), (error) => {
      assert.equal(error.message, "This area is available to admin accounts only.");
      assert.equal(error.status, 403);
      assert.equal(error.payload.area, "crm");
      assert.equal(isAdminOnlyError(error), true);
      return true;
    });
  });

  test("keeps every other refusal's own message", async () => {
    const { request, apiUrl } = client(403, { error: "Only the owner can approve", code: "forbidden" });
    await assert.rejects(request(apiUrl("/api/cards/1")), (error) => {
      assert.equal(error.message, "Only the owner can approve");
      assert.equal(isAdminOnlyError(error), false);
      return true;
    });
    assert.equal(isAdminOnlyError(null), false);
  });
});

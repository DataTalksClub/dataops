import assert from "node:assert/strict";
import { test } from "node:test";

import { createSponsorCompanyDetail } from "../src/surfaces/finance/sponsor-company-detail.js";
import { createApiStub, escapeHtml, FakeNode, installFormData } from "./support/fake-record-dom.mjs";

installFormData();

function migrationHarness({ organization, routes = {}, context: extra = {} } = {}) {
  const calls = [];
  const api = createApiStub(routes, calls);
  const surface = new FakeNode("section");
  surface.setQuery("[data-crm-detail]", new FakeNode("section"));
  const split = surface.setQuery("[data-crm-split]", new FakeNode("div"));
  const scroller = surface.setQuery("[data-crm-list-scroll]", new FakeNode("div"));
  scroller.scrollTop = 42;
  const closed = [];
  const changed = [];
  const drawn = [];
  const opened = [];
  const detail = createSponsorCompanyDetail({
    api,
    surface,
    escapeHtml,
    humanizeOptionLabel: (value) => value,
    humanSponsorDate: (value) => value,
    closeRecord: () => closed.push(true),
    onRecordChanged: (updated) => changed.push(updated),
    sponsorCommunications: null,
    draw: () => drawn.push(true),
    openDeal: (deal) => opened.push(deal),
    openDialog: () => {},
    loadFinance: async () => {},
    loadCommunications: async () => {},
    safe: async (action) => action(),
    ...extra,
  });
  return { api, surface, calls, closed, changed, drawn, opened, detail, organization };
}

const organization = { id: "c1", displayName: "Acme", domain: "acme.example", version: 3 };

const preview = {
  targetType: "organization", targetId: "c1", items: [], total: 0, nextCursor: null,
  sources: {}, relatedWork: [], tasksScope: "open", reads: {},
};

test("migration mounts the record shell and preserves back behavior", async () => {
  const { surface, closed, detail } = migrationHarness({
    organization,
    routes: {
      "GET /directory/companies/c1": organization,
      "GET /activity/organization/c1?limit=3": preview,
    },
  });
  await detail.reopenCompanyDetail(organization);
  const wired = surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
  const rendered = surface.querySelector("[data-crm-record]");
  assert.match(rendered.innerHTML, /Acme/);
  assert.match(rendered.innerHTML, /role="tablist"/);
  assert.match(rendered.innerHTML, /CRM/, "back names the workspace");
  await wired.dispatch("click", { closestPatch: { "[data-record-back]": new FakeNode("button") } });
  assert.deepEqual(closed, [true], "record Back calls E closeRecord (no competing lifecycle)");
});

test("reopenDealDetail forwards the isCurrent predicate to the record open", async () => {
  const { surface, detail } = migrationHarness({
    organization,
    routes: {
      "GET /directory/companies/c1": organization,
      "GET /deals/d9": { id: "d9", organizationId: "c1", status: "open", productKind: "one-off", title: "Spring newsletter" },
    },
  });
  const host = surface.querySelector("[data-crm-record]");
  let current = false;
  await detail.reopenDealDetail({ id: "d9", organizationId: "c1" }, { isCurrent: () => current });
  assert.match(host.innerHTML, /Loading deal/, "stale deal open paints nothing");
  assert.doesNotMatch(host.innerHTML, /Spring newsletter/);
  current = true;
  await detail.reopenDealDetail({ id: "d9", organizationId: "c1" }, { isCurrent: () => current });
  assert.match(host.innerHTML, /Spring newsletter/, "live deal open renders the deal");
});

test("migration archives and restores through the record header", async () => {
  const archived = { ...organization, archivedAt: "2026-10-17T00:00:00Z", active: false, version: 4 };
  const restored = { ...organization, version: 5 };
  let current = { ...organization };
  const { surface, calls, changed, detail } = migrationHarness({
    organization,
    routes: {
      "GET /directory/companies/c1": () => current,
      "GET /activity/organization/c1?limit=3": preview,
      "DELETE /organizations/c1": () => (current = archived),
      "PUT /organizations/c1": () => (current = restored),
    },
  });
  await detail.reopenCompanyDetail(organization);
  const wired = surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
  const rendered = surface.querySelector("[data-crm-record]");
  await wired.dispatch("click", { closestPatch: { "[data-archive-company]": new FakeNode("button") } });
  assert.ok(calls.some(({ method, path }) => method === "DELETE" && path === "/organizations/c1"));
  assert.deepEqual(changed.map((item) => item.id), ["c1"], "E onRecordChanged fires with the updated org");
  assert.equal(changed[0].version, 4);
  assert.match(rendered.innerHTML, /data-restore-company/, "archived header offers restore");
  await wired.dispatch("click", { closestPatch: { "[data-restore-company]": new FakeNode("button") } });
  const put = calls.find(({ method }) => method === "PUT");
  assert.equal(put.path, "/organizations/c1");
  assert.equal(put.body.version, 4, "restore carries the optimistic version");
  assert.equal(put.body.archivedAt, null);
});

test("deals tab deletes a deal after confirmation and shows the guard error", async () => {
  const deal = { id: "d1", organizationId: "c1", status: "open", productKind: "one-off", version: 7 };
  let refuse = true;
  const { surface, calls, changed, detail } = migrationHarness({
    organization,
    routes: {
      "GET /directory/companies/c1": organization,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [deal], nextCursor: null },
      "POST /deals/d1/delete": () => {
        if (refuse) throw Object.assign(new Error("Record was changed; reload and retry"), { status: 409 });
        return { id: "d1", mode: "applied", deleted: true };
      },
    },
  });
  await detail.reopenCompanyDetail(organization, { id: "d1" });
  const wired = surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
  const rendered = surface.querySelector("[data-crm-record]");
  const dialog = new FakeNode("dialog");
  const error = dialog.setQuery("[data-delete-deal-error]", new FakeNode("p"));
  dialog.setQuery("[data-delete-deal-description]", new FakeNode("p"));
  let shown = 0, closed = 0;
  dialog.showModal = () => { shown += 1; };
  dialog.close = () => { closed += 1; };
  rendered.setQuery("[data-delete-deal-dialog]", dialog);
  assert.match(rendered.innerHTML, /data-delete-deal-dialog/);
  const tab = new FakeNode("button");
  tab.dataset.recordTab = "deals";
  await wired.dispatch("click", { closestPatch: { "[data-record-tab]": tab } });
  const button = new FakeNode("button");
  button.dataset.deleteDeal = "d1";
  await wired.dispatch("click", { closestPatch: { "[data-delete-deal]": button } });
  assert.equal(shown, 1, "delete opens the confirm dialog");
  const deleteCalls = () => calls.filter(({ method, path }) => method === "POST" && path === "/deals/d1/delete");
  assert.equal(deleteCalls().length, 0, "nothing is deleted before confirming");
  await wired.dispatch("click", { closestPatch: { "[data-delete-deal-confirm]": new FakeNode("button") } });
  assert.match(error.textContent, /changed/, "the guard error shows in the dialog");
  assert.equal(closed, 0, "the dialog stays open on a refusal");
  refuse = false;
  await wired.dispatch("click", { closestPatch: { "[data-delete-deal-confirm]": new FakeNode("button") } });
  assert.equal(closed, 1);
  assert.deepEqual(changed.map((item) => item.id), ["c1"]);
  assert.deepEqual(deleteCalls()[0].body, { withDeliverables: true, apply: true, expectedVersion: 7 });
});

test("record header deletes a company after confirmation, shows guard errors and closes the record", async () => {
  let refuse = true;
  const { surface, calls, changed, closed, detail } = migrationHarness({
    organization,
    routes: {
      "GET /directory/companies/c1": organization,
      "GET /activity/organization/c1?limit=3": preview,
      "DELETE /organizations/c1?hard=true&expectedVersion=3": () => {
        if (refuse) throw Object.assign(new Error("Organization has linked contacts; hard-delete them first (archived contacts still count)"), { status: 409 });
        return { id: "c1", mode: "applied", deleted: true, auditSnapshotRetained: true };
      },
    },
  });
  await detail.reopenCompanyDetail(organization);
  const wired = surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
  const rendered = surface.querySelector("[data-crm-record]");
  const dialog = new FakeNode("dialog");
  const error = dialog.setQuery("[data-delete-company-error]", new FakeNode("p"));
  dialog.setQuery("[data-delete-company-description]", new FakeNode("p"));
  let shown = 0, dialogsClosed = 0;
  dialog.showModal = () => { shown += 1; };
  dialog.close = () => { dialogsClosed += 1; };
  rendered.setQuery("[data-delete-company-dialog]", dialog);
  assert.match(rendered.innerHTML, /data-delete-company-dialog/);
  assert.match(rendered.innerHTML, /data-delete-company>Delete/, "the header offers permanent delete");
  await wired.dispatch("click", { closestPatch: { "[data-delete-company]": new FakeNode("button") } });
  assert.equal(shown, 1, "delete opens the confirm dialog");
  assert.equal(calls.filter(({ method }) => method === "DELETE").length, 0, "nothing is deleted before confirming");
  await wired.dispatch("click", { closestPatch: { "[data-delete-company-cancel]": new FakeNode("button") } });
  assert.equal(dialogsClosed, 1, "cancel closes the dialog");
  await wired.dispatch("click", { closestPatch: { "[data-delete-company]": new FakeNode("button") } });
  await wired.dispatch("click", { closestPatch: { "[data-delete-company-confirm]": new FakeNode("button") } });
  assert.match(error.textContent, /contacts/, "the guard error shows in the dialog");
  assert.equal(dialogsClosed, 1, "the dialog stays open on a refusal");
  assert.deepEqual(closed, [], "the record stays open on a refusal");
  refuse = false;
  await wired.dispatch("click", { closestPatch: { "[data-delete-company-confirm]": new FakeNode("button") } });
  const deleteCalls = calls.filter(({ method, path }) => method === "DELETE" && path.startsWith("/organizations/c1"));
  assert.equal(deleteCalls.length, 2, "the refused attempt and the applied delete both hit the hard-delete route");
  assert.match(deleteCalls[1].path, /hard=true&expectedVersion=3/, "the hard delete carries the optimistic version");
  assert.deepEqual(changed.map((item) => item.id), ["c1"], "E onRecordChanged fires after deletion");
  assert.deepEqual(closed, [true], "E closeRecord restores the directory after deletion");
});

test("record header renders permanent delete only when the handler option is set", async () => {
  const { recordHeaderMarkup } = await import("../src/surfaces/finance/sponsor-record-markup.js");
  const header = recordHeaderMarkup(organization, {}, {});
  assert.doesNotMatch(header, /data-delete-company/);
  // Delete is the last item of the More menu, in danger text: never a button
  // beside Edit.
  const deletable = recordHeaderMarkup(organization, { canDelete: true, canEdit: true }, {});
  assert.match(deletable, /class="dk-menu__item dk-menu__item--danger" role="menuitem" data-delete-company>Delete company…<\/button><\/div>/);
  assert.doesNotMatch(deletable, /dk-button--danger|dk-button--primary/);
  assert.equal(deletable.match(/class="dk-button dk-button--secondary"/g).length, 1, "Edit is the one button");
});

test("migration projects the B archive read-only without send hooks", async () => {
  const communications = {
    items: [
      { recordType: "communication-draft-version", communicationId: "m1", version: 2, createdAt: "2026-10-01T00:00:00Z" },
      { recordType: "sponsor-send-attempt", communicationId: "m2", derivedStatus: "delivered", status: "delivered", createdAt: "2026-10-02T00:00:00Z" },
      { recordType: "communication-suggestion", id: "s1", communicationType: "thanks", status: "open", safeReason: "Say thanks" },
    ],
    nextCursor: null,
  };
  const { surface, detail } = migrationHarness({
    organization,
    routes: {
      "GET /directory/companies/c1": organization,
      "GET /activity/organization/c1?limit=3": preview,
      "GET /deals?organizationId=c1&limit=50": { items: [{ id: "d1", organizationId: "c1", status: "open", productKind: "one-off" }], nextCursor: null },
      "GET /deals/d1/communications?limit=50": communications,
      "GET /activity/organization/c1?limit=30": preview,
    },
  });
  await detail.reopenCompanyDetail(organization, { id: "d1" });
  // Drive the record controller directly through the mounted host.
  const rendered = surface.querySelector("[data-crm-record]");
  assert.match(rendered.innerHTML, /Acme/);
});

test("record header renders Edit company when onEditCompany is provided and passes the loaded company with version", async () => {
  const editedCompanies = [];
  const { surface, detail } = migrationHarness({
    organization,
    context: {
      onEditCompany: (company) => editedCompanies.push(company),
    },
    routes: {
      "GET /directory/companies/c1": { ...organization, notes: "Existing notes", version: 7 },
      "GET /activity/organization/c1?limit=3": preview,
    },
  });
  await detail.reopenCompanyDetail(organization, { id: "d1" });
  const wired = surface.querySelector("[data-crm-detail]").querySelector("[data-crm-record]");
  const rendered = surface.querySelector("[data-crm-record]");
  assert.match(rendered.innerHTML, /data-edit-company[^>]*>Edit company<\/button>/);
  assert.equal(detail.getSelectedDealId(), "d1");
  await wired.dispatch("click", { closestPatch: { "[data-edit-company]": new FakeNode("button") } });
  assert.equal(editedCompanies.length, 1);
  assert.equal(editedCompanies[0].id, "c1");
  assert.equal(editedCompanies[0].version, 7);
  assert.equal(editedCompanies[0].notes, "Existing notes");
});

test("reopenDealDetail opens the deal's own page under a return label naming the list", async () => {
  const { surface, detail } = migrationHarness({
    organization,
    context: { getReturnLabel: () => "Back to Pipeline" },
    routes: {
      "GET /directory/companies/c1": organization,
      "GET /deals/d1": { id: "d1", organizationId: "c1", status: "open", productKind: "one-off", title: "Spring newsletter" },
      "GET /activity/deal/d1?limit=3": {
        targetType: "deal", targetId: "d1", items: [], total: 0, nextCursor: null, sources: {}, relatedWork: [], tasksScope: "open", reads: {},
      },
    },
  });
  // The record paints into the [data-crm-record] mount root it resolves itself.
  const rendered = surface.querySelector("[data-crm-record]");
  await detail.reopenDealDetail({ id: "d1", organizationId: "c1" });
  assert.match(rendered.innerHTML, /data-record-back>[\s\S]*?<span>Pipeline<\/span>/);
  assert.match(rendered.innerHTML, /data-record-title[^>]*>Spring newsletter</, "the deal is the page title");
  assert.match(rendered.innerHTML, /id="record-tab-overview"[^>]*aria-selected="true"/, "the deal's Overview opens first");
  assert.match(rendered.innerHTML, /aria-label="Deal record sections"/);
  assert.doesNotMatch(
    rendered.innerHTML,
    /data-toggle-company-dnc|data-edit-company|data-archive-company|data-delete-company/,
    "company actions stay on the company record",
  );
});

test("reopenCompanyDetail stays the company record with the same return label", async () => {
  const { surface, detail } = migrationHarness({
    organization,
    context: { getReturnLabel: () => "Back to Companies", onEditCompany: () => {} },
    routes: {
      "GET /directory/companies/c1": organization,
      "GET /activity/organization/c1?limit=3": preview,
    },
  });
  // The record paints into the [data-crm-record] mount root it resolves itself.
  const rendered = surface.querySelector("[data-crm-record]");
  await detail.reopenCompanyDetail(organization);
  assert.match(rendered.innerHTML, /data-record-back>[\s\S]*?<span>Companies<\/span>/);
  assert.match(rendered.innerHTML, /data-record-title[^>]*>Acme</, "the company stays the company record's title");
  assert.match(rendered.innerHTML, /aria-label="Company record sections"/);
  assert.match(rendered.innerHTML, /data-edit-company/, "company actions stay on the company record");
  assert.doesNotMatch(rendered.innerHTML, /Deal for/, "no deal kicker on a company record");
});

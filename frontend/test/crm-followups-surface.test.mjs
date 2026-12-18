import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { SPONSORS_TABS, sponsorsPath } from "../src/core/sponsor-routes.js";
import { CRM_MORE_LINKS, CRM_PRIMARY_TABS, crmNavModel } from "../src/surfaces/finance/sponsor-navigation.js";
import { DIRECTORY_FILTER_KEYS, validateDirectoryState } from "../src/surfaces/finance/sponsor-directory.js";
import { validateViewFilters } from "../src/surfaces/finance/sponsor-saved-views.js";
import { personHeaderMarkup } from "../src/surfaces/finance/sponsor-person-detail.js";
import { recordHeaderMarkup } from "../src/surfaces/finance/sponsor-record-markup.js";
import { followupDate, followupNoteText, followupsTablesMarkup } from "../src/surfaces/finance/sponsor-followups.js";

describe("CRM follow-ups and DNC frontend surface components", () => {
  it("registers followups tab in sponsor routes and navigation", () => {
    assert.equal(sponsorsPath("followups"), "/sponsors/followups");
    assert.ok(SPONSORS_TABS.some(([id, label]) => id === "followups" && label === "Follow-ups"));
    assert.ok(CRM_MORE_LINKS.some((tab) => tab.id === "followups" && tab.label === "Follow-ups"));
    const nav = crmNavModel("followups");
    const current = nav.more.find((t) => t.id === "followups");
    assert.ok(current?.current);
    assert.ok(nav.moreCurrent);
  });

  it("directory filter keys and validation support tag, contact dates, dnc, and noDeal", () => {
    for (const key of ["tag", "firstContactAfter", "firstContactBefore", "lastContactAfter", "lastContactBefore", "dnc"]) {
      assert.ok(DIRECTORY_FILTER_KEYS.companies.includes(key), `companies missing ${key}`);
      assert.ok(DIRECTORY_FILTER_KEYS.people.includes(key), `people missing ${key}`);
    }
    assert.ok(DIRECTORY_FILTER_KEYS.people.includes("noDeal"));

    assert.equal(
      validateDirectoryState("companies", {
        tag: "inbound",
        firstContactAfter: "2026-09-01",
        lastContactBefore: "2026-10-01",
        dnc: "false",
      }),
      "",
    );

    assert.equal(
      validateDirectoryState("people", {
        tag: "inbound",
        firstContactAfter: "2026-09-01",
        lastContactBefore: "2026-10-01",
        dnc: "false",
        noDeal: "true",
      }),
      "",
    );

    assert.equal(
      validateViewFilters("people", {
        tag: "inbound",
        lastContactBefore: { daysAgo: 21 },
        dnc: "false",
        noDeal: "true",
      }),
      "",
    );
  });

  it("person header renders DNC badge and toggle button when person is marked DNC", () => {
    const dncPerson = { id: "p1", name: "Allie Beazell", doNotContact: true };
    const html = personHeaderMarkup(dncPerson, { canEdit: true }, {});
    assert.ok(html.includes("Do Not Contact"));
    assert.ok(html.includes("data-toggle-person-dnc"));
    assert.ok(html.includes("Remove Do-Not-Contact"));
    // The toggle is one menu item, never a button beside Edit.
    assert.match(html, /class="dk-menu__item" role="menuitem" data-toggle-(person|company)-dnc/);

    const normalPerson = { id: "p2", name: "Normal Person", doNotContact: false };
    const normalHtml = personHeaderMarkup(normalPerson, { canEdit: true }, {});
    assert.ok(!normalHtml.includes("data-status=\"dnc\""));
    assert.ok(normalHtml.includes("Mark Do-Not-Contact"));
  });

  it("company header renders DNC badge and toggle button when company is marked DNC", () => {
    const dncCompany = { id: "c1", displayName: "Fabi.ai", doNotContact: true };
    const html = recordHeaderMarkup(dncCompany, { canEdit: true }, {});
    assert.ok(html.includes("Do Not Contact"));
    assert.ok(html.includes("data-toggle-company-dnc"));
    assert.ok(html.includes("Remove Do-Not-Contact"));
    // The toggle is one menu item, never a button beside Edit.
    assert.match(html, /class="dk-menu__item" role="menuitem" data-toggle-(person|company)-dnc/);

    const normalCompany = { id: "c2", displayName: "Normal Corp", doNotContact: false };
    const normalHtml = recordHeaderMarkup(normalCompany, { canEdit: true }, {});
    assert.ok(!normalHtml.includes("data-status=\"dnc\""));
    assert.ok(normalHtml.includes("Mark Do-Not-Contact"));
  });

  it("headers render a follow-up badge when a direct follow-up is set", () => {
    const personHtml = personHeaderMarkup(
      { id: "p1", name: "Jane", follow_up_at: "2026-11-05", follow_up_status: "open" },
      { canEdit: false },
      {},
    );
    assert.ok(personHtml.includes("Follow-up 2026-11-05"));

    const companyHtml = recordHeaderMarkup(
      { id: "c1", displayName: "Acme", follow_up_at: "2026-11-06", follow_up_status: "done" },
      { canEdit: false },
      {},
    );
    assert.ok(companyHtml.includes("Follow-up 2026-11-06 (done)"));

    const plainHtml = recordHeaderMarkup({ id: "c2", displayName: "Plain" }, {}, {});
    assert.ok(!plainHtml.includes("data-status=\"followup\""));
  });

  it("follow-ups markup renders direct records and tasks in separate tables", () => {
    const html = followupsTablesMarkup({
      items: [{
        task: { id: "task-1", date: "2026-10-22", status: "todo", description: "Check deck" },
        subjectType: "sponsor-company",
        subjectId: "org-1",
        subjectName: "Acme Corp",
        isDue: true,
        isOverdue: false,
      }],
      records: [{
        kind: "company", id: "org-9", name: "Beta Ltd",
        follow_up_at: "2026-10-20", follow_up_status: "open", follow_up_note: "revisit",
        isDue: true, isOverdue: true,
      }],
    }, {});
    assert.ok(html.includes("Contact and company follow-ups"));
    assert.ok(html.includes("Beta Ltd"));
    assert.ok(html.includes("revisit"));
    assert.ok(html.includes("Follow-up tasks"));
    assert.ok(html.includes("Check deck"));

    assert.ok(html.includes("22 Oct") && html.includes("20 Oct") && !html.includes("2026-10-22"));

    // Phones stack each row as a card: every cell carries its column label.
    assert.ok(html.includes("crm-stack-table"));
    assert.ok(html.includes('<td data-label="Note">revisit</td>'));

    const empty = followupsTablesMarkup({ items: [], records: [] }, {});
    assert.ok(empty.includes("No open follow-ups."));
  });

  it("hides the machine prefix of stored follow-up notes without rewriting them", () => {
    assert.equal(followupNoteText("[crm-followup task:8fe1f8b0-1234] Ask about Q1. Thread 19fa (work Gmail)."), "Ask about Q1. Thread 19fa (work Gmail).");
    assert.equal(followupNoteText("plain note"), "plain note");
    assert.equal(followupNoteText(null), "");
    assert.equal(followupDate("2026-10-26"), "26 Oct");
    assert.equal(followupDate(""), "No date");
    const html = followupsTablesMarkup({ items: [], records: [{ kind: "company", id: "o", name: "X", follow_up_at: "2026-10-26", follow_up_note: "[crm-followup task:abc] Call back", isOverdue: true }] });
    assert.ok(html.includes("Call back") && !html.includes("crm-followup"));
  });
});

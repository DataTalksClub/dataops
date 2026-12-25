import assert from "node:assert/strict";
import { test } from "node:test";
import { escapeHtml } from "../src/core/html.js";
import { canonicalWorkspaceUrl } from "../src/core/workspace.js";
import { adminOnlyViewForPath } from "../src/core/access.js";
import {
  tuitionAgreementIdOf, tuitionAgreementPath, tuitionFormDialogMarkup, tuitionIsOverdue, tuitionMoney, tuitionNextStep,
  tuitionRecordMarkup, tuitionUnavailableMarkup,
} from "../src/surfaces/finance/tuition-record.js";

const agreement = {
  id: "agreement-1", version: 2, studentName: "Mira <Okafor>", title: "ML bootcamp: instalment 2 of 3",
  trigger: "Due 30 days after the second module starts", status: "due", amount: "1200.00", currency: "EUR", dueOn: "2026-12-27",
  notes: "Pays by bank transfer.", createdAt: "2026-11-01T10:00:00Z", updatedAt: "2026-11-01T10:00:00Z", evidence: [],
};
const count = (text, part) => text.split(part).length - 1;
const render = (item, options = {}) => tuitionRecordMarkup(item, { escapeHtml, today: "2026-12-18", ...options });
const menuOf = (markup) => markup.slice(markup.indexOf('class="dk-menu"'), markup.indexOf("</header>"));

test("a tuition agreement has its own address inside the admin-only bookkeeping area", () => {
  assert.equal(tuitionAgreementPath("a b"), "/bookkeeping/tuition/a%20b");
  assert.equal(tuitionAgreementIdOf("/bookkeeping/tuition/a%20b"), "a b");
  assert.equal(tuitionAgreementIdOf("/bookkeeping"), "");
  assert.equal(canonicalWorkspaceUrl("/bookkeeping/tuition/agreement-1", { month: "2026-11" }), "/bookkeeping/tuition/agreement-1");
  assert.equal(adminOnlyViewForPath("/bookkeeping/tuition/agreement-1"), "bookkeeping");
});

test("the agreement page leads with its state, the amount once and the step with the one filled button", () => {
  const markup = render(agreement);
  assert.match(markup, /<a class="dk-record__back" href="\/bookkeeping\?view=tuition">[\s\S]*?<span>Tuition agreements<\/span><\/a>/);
  assert.ok(markup.includes('<p class="dk-record__context">Tuition agreement · Mira &lt;Okafor&gt;</p>'));
  assert.match(markup, /<h1 class="dk-record__title" tabindex="-1">ML bootcamp: instalment 2 of 3<\/h1>/);
  assert.equal(count(markup, 'class="dk-badge'), 1);
  assert.ok(markup.includes('<span class="dk-badge dk-badge--warning" data-tuition-state="due">Due</span>'));
  assert.ok(markup.includes('<span class="dk-record__fact dk-record__fact--data">1,200.00 EUR</span><span class="dk-record__fact">Due 27 Dec 2026</span>'));
  // The step and its control sit in the Next band; Edit is the one secondary button.
  assert.equal(count(markup, "dk-button--primary"), 1);
  assert.match(markup, /dk-next[\s\S]*Send the invoice[\s\S]*Due 30 days after the second module starts[\s\S]*dk-button--primary" data-tuition-status="invoiced">Mark invoiced/);
  assert.equal(count(markup.slice(0, markup.indexOf("</header>")), 'dk-button dk-button--secondary"'), 1);
  // Status corrections are menu items; Cancel is the last one, in danger text.
  const menu = menuOf(markup);
  assert.deepEqual([...menu.matchAll(/role="menuitem"[^>]*>([^<]+)</g)].map((match) => match[1]), ["Mark conditional", "Mark settled", "Cancel agreement…"]);
  assert.match(menu, /dk-menu__item--danger" role="menuitem" data-tuition-cancel/);
  // Each fact once: amount, due date, student, trigger and the state word.
  for (const once of ["1,200.00 EUR", "27 Dec 2026", "Mira &lt;Okafor&gt;", "Due 30 days after the second module starts", "Pays by bank transfer."]) {
    assert.equal(count(markup, once), 1, once);
  }
  assert.ok(!markup.includes("<dt>Student</dt>") && !markup.includes("<dt>Payment trigger</dt>") && !markup.includes("<dt>Last changed</dt>"));
  assert.ok(!markup.includes("agreement-1</") && !/<dd>\s*<\/dd>/.test(markup));
});

test("the step follows the status; a settled or cancelled agreement is idle and states its trigger as a fact", () => {
  assert.deepEqual(
    ["conditional", "due", "invoiced"].map((status) => [tuitionNextStep({ ...agreement, status }).label, tuitionNextStep({ ...agreement, status }).status]),
    [["Mark due", "due"], ["Mark invoiced", "invoiced"], ["Mark settled", "settled"]],
  );
  assert.equal(tuitionNextStep({ ...agreement, status: "conditional" }).meta, agreement.trigger);
  for (const [status, text] of [["settled", "Settled. Nothing is due."], ["cancelled", "Cancelled. Nothing is due."]]) {
    const markup = render({ ...agreement, status });
    assert.ok(!markup.includes("dk-button--primary"));
    assert.match(markup, new RegExp(`dk-next dk-next--idle[\\s\\S]*${text}`));
    assert.match(markup, /<dt>Payment trigger<\/dt><dd>Due 30 days after the second module starts<\/dd>/);
  }
  assert.ok(!menuOf(render({ ...agreement, status: "cancelled" })).includes("data-tuition-cancel"));
  // The trigger is said in the band while the payment is recorded, so it stays a fact there.
  assert.match(render({ ...agreement, status: "invoiced" }), /<dt>Payment trigger<\/dt>/);
});

test("Overdue is the one exception badge, and only while money is still expected", () => {
  assert.equal(tuitionIsOverdue({ status: "invoiced", dueOn: "2026-12-01" }, "2026-12-18"), true);
  assert.equal(tuitionIsOverdue({ status: "settled", dueOn: "2026-12-01" }, "2026-12-18"), false);
  assert.equal(tuitionIsOverdue({ status: "due", dueOn: "2026-12-27" }, "2026-12-18"), false);
  const markup = render({ ...agreement, status: "invoiced", dueOn: "2026-12-01" });
  assert.equal(count(markup, 'class="dk-badge'), 2);
  assert.ok(markup.includes('<span class="dk-badge dk-badge--danger">Overdue</span>'));
  const bare = render({ ...agreement, amount: undefined, currency: undefined, dueOn: null, notes: undefined });
  assert.ok(bare.includes('<span class="dk-record__fact">No amount agreed</span>') && !bare.includes("Notes"));
  assert.equal(tuitionMoney("900", "EUR"), "900.00 EUR");
});

test("Tasks, the signed agreement and the original records are named, and the originals stay closed", () => {
  const markup = render({
    ...agreement,
    evidence: [
      { sourceKind: "ESIGN_SIGNED_PDF", contractId: "c-1", title: "Student Agreement", filename: "x-signed.pdf", sha256: "f".repeat(64), pdfPath: "/api/contracts/c-1/pdf",
        signedAt: "2026-11-03T12:00:00Z", signers: [{ name: "Mira Okafor", email: "mira@example.com" }], alreadySignedBy: ["Example Academy"] },
      { sourceKind: "DEAL", record: { title: "Bootcamp seat", amountDue: "1200", currency: "EUR", dueOn: "2026-12-27" } },
      { sourceKind: "CONTACT", record: {} },
    ],
  }, {
    tasks: [
      { id: "t-2", description: "Confirm the payment", status: "done", date: "2027-01-05" },
      { id: "t-1", description: "Send the instalment invoice", status: "todo", date: "2026-12-20" },
    ],
  });
  const titles = [...markup.matchAll(/dk-record__section-title">([^<]+)</g)].map((match) => match[1]);
  assert.deepEqual(titles, ["Details", "Notes", "Tasks", "Signed agreement"]);
  assert.match(markup, /Tasks<\/h2><span class="dk-record__section-meta">1 open<\/span>/);
  assert.ok(markup.indexOf("Send the instalment invoice") < markup.indexOf("Confirm the payment"));
  assert.match(markup, /<a class="row-open__target" href="\/tasks\?taskId=t-1">Send the instalment invoice<\/a>\s*<span class="tuition-record__row-meta">To do <span class="dk-mono">20 Dec 2026<\/span>/);
  assert.match(markup, /<a class="row-open__target" href="\/api\/contracts\/c-1\/pdf" target="_blank" rel="noopener">Student Agreement<\/a>\s*<span class="tuition-record__row-meta">Signed 3 Nov 2026 by Example Academy, Mira Okafor/);
  assert.match(markup, /<details class="dk-disclosure" data-tuition-originals>[\s\S]*Original records<\/span><span class="dk-disclosure__meta">2 kept from the earlier billing records/);
  assert.match(markup, /<dt>Original agreement<\/dt><dd>Bootcamp seat · 1200 EUR · 27 Dec 2026<\/dd><dt>Billing contact<\/dt><dd>Kept with this agreement<\/dd>/);
  // No file name, storage key, checksum or source kind is shown.
  assert.doesNotMatch(markup, /x-signed\.pdf|f{64}|ESIGN_SIGNED_PDF|DEAL|mira@example\.com/);
  assert.match(render(agreement, { tasksError: true }), /The Tasks about this agreement could not be loaded\./);
});

test("an agreement that is missing or unreadable says which and offers Retry and the way back", () => {
  const missing = tuitionUnavailableMarkup({ missing: true }, escapeHtml);
  assert.match(missing, /dk-record__back" href="\/bookkeeping\?view=tuition"[\s\S]*Tuition agreement not found[\s\S]*data-tuition-retry>Retry/);
  assert.match(tuitionUnavailableMarkup({ error: "offline <x>" }, escapeHtml), /Tuition agreement unavailable[\s\S]*could not be loaded: offline &lt;x&gt;/);
});

test("the form saves from its foot and offers no way to cancel the agreement", () => {
  const dialog = tuitionFormDialogMarkup();
  assert.equal(count(dialog, "dk-button--primary"), 1);
  assert.ok(dialog.indexOf("data-tuition-form-cancel") < dialog.indexOf("data-tuition-form-save"));
  assert.deepEqual([...dialog.matchAll(/<option value="([a-z]+)"/g)].map((match) => match[1]), ["conditional", "due", "invoiced", "settled"]);
});

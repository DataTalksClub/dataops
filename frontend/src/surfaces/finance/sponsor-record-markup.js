import { escapeHtml as escape } from "../../core/html.js";
import { recordLayout } from "../../core/record.js";
import { html } from "./shared.js";
import {
  activityItemMarkup,
  formatBerlinDate,
  formatBerlinDateTime,
  relatedWorkMarkup,
} from "./sponsor-activity.js";
import { SPONSOR_PIPELINE_STAGES } from "./sponsor-pipeline.js";

export const RECORD_TABS = Object.freeze([
  ["overview", "Overview"],
  ["people", "People"],
  ["activity", "Activity"],
  ["deals", "Deals"],
  ["finance", "Finance"],
]);

const PRODUCT_LABELS = Object.freeze({ "one-off": "One-off", package: "Package", course: "Course" });

function humanize(value, context) {
  if (typeof context?.humanizeOptionLabel === "function") return context.humanizeOptionLabel(value);
  return String(value ?? "").replaceAll("-", " ").replaceAll("_", " ");
}

/** A deal's display name: its title, else the product it sells. */
export function dealTitle(deal, context = {}) {
  if (deal?.title) return String(deal.title);
  return PRODUCT_LABELS[deal?.productKind] || humanize(deal?.productKind || "deal", context);
}

/** Stage names come from the one stage list the Pipeline rows read. */
export function stageLabel(stage, context = {}) {
  return SPONSOR_PIPELINE_STAGES.find(({ id }) => id === stage)?.label || humanize(stage, context);
}

/** The signed Statement of Work recorded on a deal: its link or file name. */
export function signedSowLabel(document) {
  if (!document) return "";
  return document.kind === "link" ? document.url : `${document.filename || "File"} (file)`;
}

export function formatDealAmount(amountEur) {
  return new Intl.NumberFormat("en-GB", { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).format(amountEur);
}

/**
 * Readable owner through the injected ownerName(id) lookup (the Pipeline's
 * ownerDirectory.name). Never a raw ID: no assignee reads Unassigned, an
 * unknown or failing lookup reads Unavailable assignee.
 */
function ownerLabel(assigneeId, context) {
  if (!assigneeId) return "Unassigned";
  let name = "";
  try {
    name = typeof context?.ownerName === "function" ? context.ownerName(assigneeId) : "";
  } catch {
    name = "";
  }
  return name || "Unavailable assignee";
}

/**
 * The action a deal page leads with. `row` is the deal's Pipeline row, so
 * the text and date are the ones on the row the operator clicked, and a row
 * without a Task means no open task. Without a row the deal's own first open
 * Task stands in.
 */
export function dealNextAction(row, deal) {
  const none = { text: "No open task", when: "", taskId: null, assigneeId: null, deferredTask: null };
  const task = row?.nextTask || null;
  const review = Boolean(row?.replyReview && (!task || task.deferred));
  if (review) {
    return {
      text: "Newer inbound to review",
      when: row.inboundAt ? `Inbound ${formatBerlinDate(row.inboundAt)}` : "",
      taskId: null,
      assigneeId: null,
      deferredTask: task,
    };
  }
  const next = row ? task : (deal?.openTasks?.[0] || null);
  if (!next) return none;
  return {
    text: `${task?.deferred ? "Deferred: " : ""}${next.description || "Open task"}`,
    when: next.date ? formatBerlinDate(next.date) : "",
    taskId: next.id || null,
    assigneeId: next.assigneeId || null,
    deferredTask: null,
  };
}

export function loadingMarkup(label, context = {}) {
  return html`<div class="honest-state"><strong>${escape(label)}…</strong></div>`;
}

/**
 * The one loading state of a record open, shaped like the record it becomes:
 * the working Back control and the title slot where the header will be, then
 * reserved lines where the sections land. Nothing here names a record that
 * has not loaded.
 */
export function recordLoadingMarkup({ dealMode = false, returnLabel = "Back" } = {}, context = {}) {
  const label = dealMode ? "Loading deal" : "Loading company";
  return html`<article class="dk-record crm-record" data-record-loading>
    ${recordLayout.headMarkup({
      back: { label: backLabel(returnLabel, dealMode ? "Pipeline" : "Companies"), attributes: "data-record-back" },
      context: dealMode ? "Deal" : "Company",
      title: `${label}…`,
      titleAttributes: 'data-record-title tabindex="-1"',
    })}
    <div class="crm-record-loading" role="status" aria-label="${label}">
      <span class="dk-skeleton"></span>
      <span class="dk-skeleton"></span>
      <span class="dk-skeleton"></span>
    </div>
  </article>`;
}

export function errorMarkup(message, context = {}) {
  return html`<div class="honest-state">
    <strong>Unavailable</strong>
    <p>${escape(message || "Could not load this section.")}</p>
    <button type="button" data-record-retry>Retry</button>
  </div>`;
}

export function emptyMarkup(title, hint, context = {}) {
  return html`<div class="honest-state">
    <strong>${escape(title)}</strong>
    ${hint ? html`<p>${escape(hint)}</p>` : ""}
  </div>`;
}

export function archiveDisclosureMarkup(archive, context = {}) {
  const loaded = archive?.items?.length || 0;
  // No fake totals: show the server total only when provided, otherwise the
  // honestly loaded count.
  const count = archive && typeof archive.total === "number" ? String(archive.total) : `${loaded} loaded`;
  const canReview = typeof context?.onReviewDraft === "function";
  if (!archive || archive.status === "idle") {
    return html`<details data-record-archive>
      <summary>Archived drafts and delivery history</summary>
    </details>`;
  }
  if (archive.status === "loading" && !loaded) {
    return html`<details data-record-archive open>
      <summary>Archived drafts and delivery history</summary>
      ${loadingMarkup("Loading archive", context)}
    </details>`;
  }
  const items = archive.items || [];
  return html`<details data-record-archive open>
    <summary>Archived drafts and delivery history (${escape(count)})</summary>
    ${items.length
      ? html`<ul class="crm-activity-list">
          ${items.map((item) => html`<li class="crm-activity-item">
            <div class="crm-activity-head">
              <strong>${escape(item.label || item.kind || "Record")}</strong>
              <span>${escape(formatBerlinDate(item.createdAt))}</span>
            </div>
            ${item.preview ? html`<p>${escape(item.preview)}</p>` : ""}
            ${item.detail ? html`<details><summary>Full text</summary><p>${escape(item.detail)}</p></details>` : ""}
            ${canReview && item.reviewable
              ? html`<button type="button" data-archive-review="${escape(item.id)}" data-archive-version="${escape(String(item.version ?? ""))}">Review exact draft</button>`
              : ""}
          </li>`).join("")}
        </ul>`
      : ""}
    ${archive.status === "error"
      ? html`<div class="honest-state">
          <strong>Archive unavailable</strong>
          <p>${escape(archive.error || "Could not load the archive.")}</p>
          <button type="button" data-archive-retry>Retry</button>
        </div>`
      : ""}
    ${archive.status !== "error" && !items.length && !archive.nextCursor
      ? html`<div class="honest-state">
          <strong>No archived messages</strong>
          <p>Drafts and delivery history for this deal will appear here.</p>
        </div>`
      : ""}
    ${archive.nextCursor && archive.status === "ready"
      ? html`<button type="button" data-archive-more>Load older (${escape(count)})</button>`
      : ""}
    ${archive.status === "loading-more"
      ? html`<button type="button" disabled>Loading older…</button>`
      : ""}
  </details>`;
}

// The status tone a pipeline stage or a relationship means; anything else
// stays a neutral badge.
const STATE_TONES = Object.freeze({
  open: "info", invoiced: "info", running: "info", agreed: "success", closed: "success", converted: "success",
  lost: "danger", ignored: "danger",
});

/**
 * "Pipeline" from "Back to Pipeline": the way back names where it goes. A
 * record opened cold (no origin list) names the list it belongs to.
 */
export function backLabel(returnLabel, fallback) {
  const label = String(returnLabel || "").replace(/^Back to\s+/i, "").trim();
  return !label || label === "Back" ? fallback : label;
}

/**
 * The company record's head (dakit record detail): one badge for the
 * relationship and one for an exception (Do Not Contact, Archived), the
 * domain and follow-up as plain facts. Edit is the one button; Do Not
 * Contact, Archive and Delete are menu items, Delete last.
 */
export function recordHeaderMarkup(company, options = {}, context = {}) {
  const { returnLabel = "Back", canArchive = false, canEdit = false, canDelete = false } = options;
  const archived = Boolean(company?.archivedAt) || company?.active === false;
  const isDnc = Boolean(company?.doNotContact || (Array.isArray(company?.tags) && company.tags.includes("do-not-contact")));
  const followupLabel = company?.follow_up_at
    ? `Follow-up ${company.follow_up_at}${company?.follow_up_status === "done" ? " (done)" : ""}`
    : "";
  const status = [];
  if (isDnc) status.push({ label: "Do Not Contact", tone: "danger", attributes: 'data-status="dnc"' });
  else if (archived) status.push({ label: "Archived", attributes: 'data-status="archived"' });
  if (company?.relationship) {
    status.push({
      label: humanize(company.relationship, context),
      tone: STATE_TONES[company.relationship],
      attributes: `data-status="${escape(company.relationship)}"`,
    });
  }
  if (isDnc && archived) status.splice(1, 1, { label: "Archived", attributes: 'data-status="archived"' });
  return recordLayout.headMarkup({
    back: { label: backLabel(returnLabel, "Companies"), attributes: "data-record-back" },
    context: "Company",
    title: company?.displayName || "Unknown sponsor",
    titleAttributes: 'data-record-title tabindex="-1"',
    status,
    facts: [company?.domain || "", followupLabel].filter(Boolean),
    secondary: canEdit ? [{ label: "Edit company", attributes: "data-edit-company" }] : [],
    more: [
      { label: isDnc ? "Remove Do-Not-Contact" : "Mark Do-Not-Contact", attributes: "data-toggle-company-dnc" },
      canArchive ? (archived
        ? { label: "Restore company", attributes: "data-restore-company" }
        : { label: "Archive company", attributes: "data-archive-company" }) : null,
      canDelete ? { label: "Delete company…", danger: true, attributes: "data-delete-company" } : null,
    ],
    moreLabel: "More company actions",
  });
}

/** Confirm dialog for permanently deleting a deal; the guard error shows in the alert. */
export function deleteDealDialogMarkup() {
  return html`<dialog class="surface-dialog" data-delete-deal-dialog>
    <form method="dialog">
      <header>
        <h3>Delete deal</h3>
        <p data-delete-deal-description></p>
      </header>
      <p role="alert" data-delete-deal-error></p>
      <footer>
        <button type="button" class="dk-button dk-button--danger" data-delete-deal-confirm>Delete deal</button>
        <button type="button" data-delete-deal-cancel>Cancel</button>
      </footer>
    </form>
  </dialog>`;
}

/**
 * Head for a record opened on one exact deal (/sponsors/deals/:id). The deal
 * is the identity; its company is the context line and the way up to the
 * company record. The stage is the one badge; value and product are plain
 * facts and are not repeated in the details. Edit is the one button and
 * Delete is a menu item. Under the head sits the next step, said once.
 */
export function dealHeaderMarkup({ deal, company, row = null, returnLabel = "Back" }, context = {}) {
  const canEditDeal = typeof context?.onEditDeal === "function";
  const canDeleteDeal = typeof context?.onDeleteDeal === "function";
  const next = dealNextAction(row, deal);
  const stage = row?.stage || deal?.status || "";
  const product = PRODUCT_LABELS[deal?.productKind] || (deal?.productKind ? humanize(deal.productKind, context) : "");
  const head = recordLayout.headMarkup({
    className: "crm-deal-head",
    back: { label: backLabel(returnLabel, "Pipeline"), attributes: "data-record-back" },
    contextHtml: html`Deal · <button type="button" class="crm-row-link" data-record-company${
      company?.id ? "" : " disabled"
    }>${escape(company?.displayName || "Unknown sponsor")}</button>`,
    title: dealTitle(deal, context),
    titleAttributes: 'data-record-title tabindex="-1"',
    status: stage
      ? [{ label: stageLabel(stage, context), tone: STATE_TONES[stage], attributes: `data-status="${escape(stage)}"` }]
      : [],
    facts: [
      deal?.amountEur != null ? { text: formatDealAmount(deal.amountEur), data: true, attributes: "data-deal-value" } : null,
      // With a title as the name, the product is a fact beside the value.
      deal?.title && product ? product : null,
    ],
    secondary: canEditDeal ? [{ label: "Edit deal", attributes: `data-edit-deal="${escape(deal.id)}"` }] : [],
    more: canDeleteDeal
      ? [{ label: "Delete deal…", danger: true, attributes: `data-delete-deal="${escape(deal.id)}"` }]
      : [],
    moreLabel: "More deal actions",
  });
  const deferredTask = next.deferredTask;
  const band = recordLayout.nextMarkup({
    text: next.text,
    meta: [next.when, next.assigneeId ? ownerLabel(next.assigneeId, context) : ""].filter(Boolean).join(" · "),
    idle: !next.taskId && !deferredTask && next.text === "No open task",
    attributes: "data-deal-next-action",
    detailHtml: deferredTask
      ? html`<p class="dk-next__meta crm-deal-secondary">Deferred task: ${escape(deferredTask.description || "Open task")}${
        deferredTask.date ? html` · ${escape(formatBerlinDate(deferredTask.date))}` : ""
      }</p>`
      : "",
    action: next.taskId
      ? { label: "Open task", variant: "primary", attributes: `data-open-task="${escape(next.taskId)}"` }
      : null,
  });
  return head + band;
}

/** Invoice and payment state in the words the Pipeline and Money tabs use. */
function invoiceSummary(finance, context = {}) {
  if (!finance) return "";
  if (finance.invoiceState !== "issued") return humanize(finance.invoiceState, context);
  const parts = [
    finance.invoiceNumber ? `Invoice ${finance.invoiceNumber}` : "Invoice without number",
    humanize(finance.paymentState, context),
  ];
  if (finance.timingState && !["not-applicable", "settled"].includes(finance.timingState)) parts.push(humanize(finance.timingState, context));
  if (finance.dueOn) parts.push(`due ${formatBerlinDate(finance.dueOn)}`);
  return parts.join(" · ");
}

/** The signed Statement of Work as a named link, or its file name. */
function signedSowFact(document) {
  if (!document) return "";
  if (document.kind !== "link") return signedSowLabel(document);
  return { html: html`<a href="${escape(document.url)}" target="_blank" rel="noopener">Signed Statement of Work</a>` };
}

/**
 * Overview for a record opened on one exact deal. The head already says the
 * stage, value, product and next step, so none of them repeats here: the
 * details column holds the remaining facts, and the main column holds what
 * the deal contains (deliverables, open work, recent activity), then the
 * company's summary. An activity failure hides the activity
 * and work sections instead of claiming they are empty.
 */
export function dealOverviewMarkup(
  { deal, company, row = null, recent, relatedWork = [], activityError = "" },
  context = {},
) {
  const contact = row ? row.primaryContact : null;
  const person = contact || company?.primaryPerson || null;
  const contactFact = person
    ? [person.name || "Unnamed", person.role, person.email].filter(Boolean).join(" · ")
    : "None yet";
  const facts = recordLayout.factsMarkup([
    ["Invoice", invoiceSummary(deal?.finance, context)],
    ["Contract", deal?.contract ? humanize(deal.contract.status, context) : ""],
    ["Payment timing", deal?.paymentTiming ? humanize(deal.paymentTiming, context) : ""],
    ["Signed SoW", signedSowFact(deal?.sowDocument)],
    ["Last touch", row ? (row.lastContacted ? formatBerlinDate(row.lastContacted) : "Never") : ""],
    ["Primary contact", contactFact],
  ], { className: "crm-deal-facts" });
  const deliverables = deal?.deliverables?.length
    ? recordLayout.sectionMarkup({
      title: "Deliverables",
      bodyHtml: html`<ul class="crm-deal-deliverables">${deal.deliverables.map((item) => {
        const name = item.title || item.contentType || humanize(item.channel, context);
        const date = item.plannedPublicationDate || item.publishedAt;
        return html`<li><span>${escape(name)}</span>${
          date ? html`<span class="dk-mono">${escape(formatBerlinDate(date))}</span>` : "<span></span>"
        }${
          item.cardId ? html`<a href="/cards?cardId=${encodeURIComponent(item.cardId)}">Open card</a>` : "<span></span>"
        }</li>`;
      }).join("")}</ul>`,
    })
    : "";
  const activity = activityError
    ? errorMarkup(activityError, context)
    : html`${relatedWork.length ? relatedWorkMarkup(relatedWork) : ""}
      ${recordLayout.sectionMarkup({
        title: "Recent activity",
        bodyHtml: recent?.length
          ? html`<ul class="crm-activity-list">${recent.map((item) => activityItemMarkup(item, context)).join("")}</ul>`
          : html`<p class="crm-record-quiet">No recent activity.</p>`,
      })}`;
  // Short standing context about the company: kept in sight, after the
  // deal's own content.
  const aboutCompany = company?.notes
    ? recordLayout.sectionMarkup({ title: "Company summary", bodyHtml: html`<p>${escape(company.notes)}</p>` })
    : "";
  return html`<div class="dk-record__body crm-record-overview crm-deal-overview">
    <aside class="dk-record__aside">${recordLayout.sectionMarkup({ title: "Deal details", bodyHtml: facts })}</aside>
    <div class="dk-record__main">${deliverables}${activity}${aboutCompany}</div>
  </div>`;
}

/** Confirm dialog for permanently deleting the company; guard errors show in the alert. */
export function deleteCompanyDialogMarkup() {
  return html`<dialog class="surface-dialog" data-delete-company-dialog>
    <form method="dialog">
      <header>
        <h3>Delete company</h3>
        <p data-delete-company-description></p>
      </header>
      <p role="alert" data-delete-company-error></p>
      <footer>
        <button type="button" class="dk-button dk-button--danger" data-delete-company-confirm>Delete company</button>
        <button type="button" data-delete-company-cancel>Cancel</button>
      </footer>
    </form>
  </dialog>`;
}

/** Confirm dialog for permanently deleting a person; guard errors show in the alert. */
export function deletePersonDialogMarkup() {
  return html`<dialog class="surface-dialog" data-delete-person-dialog>
    <form method="dialog">
      <header>
        <h3>Delete person</h3>
        <p data-delete-person-description></p>
      </header>
      <p role="alert" data-delete-person-error></p>
      <footer>
        <button type="button" class="dk-button dk-button--danger" data-delete-person-confirm>Delete person</button>
        <button type="button" data-delete-person-cancel>Cancel</button>
      </footer>
    </form>
  </dialog>`;
}

export function recordTabsMarkup(active, context = {}, { label = "Company record sections" } = {}) {
  return html`<div class="dk-tabs" role="tablist" aria-label="${escape(label)}" data-record-tabs>
    ${RECORD_TABS.map(
      ([id, label]) => html`<button type="button" class="dk-tab" role="tab" id="record-tab-${id}"
        aria-selected="${id === active ? "true" : "false"}" tabindex="${id === active ? "0" : "-1"}"
        aria-controls="record-panel-${id}" data-record-tab="${id}">${escape(label)}</button>`,
    ).join("")}
  </div>`;
}

export function recordShellMarkup(company, options = {}, context = {}) {
  const { selectedDeal = null, returnLabel = "Back", activeTab = "overview", canArchive = false, canEdit = false, canDelete = false } = options;
  return html`<article class="dk-record dk-record--aside crm-record">
    <div class="crm-record-head" data-record-header>${recordHeaderMarkup(company, { selectedDeal, returnLabel, canArchive, canEdit, canDelete }, context)}</div>
    ${recordTabsMarkup(activeTab, context)}
    ${RECORD_TABS.map(
      ([id]) => html`<section role="tabpanel" id="record-panel-${id}" aria-labelledby="record-tab-${id}"
        data-record-panel="${id}"${id === activeTab ? "" : " hidden"}></section>`,
    ).join("")}
  </article>`;
}

/** The company's next step as the record's one next band. */
export function nextTaskMarkup(nextTask, emptyMessage, context = {}) {
  if (typeof emptyMessage !== "string") {
    emptyMessage = "No open task. Nothing is due for this company.";
  }
  if (!nextTask) return recordLayout.nextMarkup({ text: emptyMessage, idle: true });
  const due = nextTask.effectiveDate || nextTask.date;
  const wakeup = nextTask.deferredUntil || (nextTask.deferred ? nextTask.effectiveDate : "");
  const original = nextTask.date && nextTask.date !== due ? nextTask.date : "";
  // Readable owner via the injected ownerName(id) lookup (E's existing
  // ownerDirectory.name in pipeline use). Never a raw ID: a missing lookup
  // reads Unassigned, an unknown ID reads Unavailable assignee.
  const meta = [
    due ? formatBerlinDate(due) : "",
    ownerLabel(nextTask.assigneeId, context),
    nextTask.deferred ? `deferred${wakeup && wakeup !== due ? ` until ${formatBerlinDate(wakeup)}` : ""}` : "",
    original ? `originally ${formatBerlinDate(original)}` : "",
  ].filter(Boolean).join(" · ");
  return recordLayout.nextMarkup({
    text: nextTask.description || "Open task",
    meta,
    action: nextTask.taskId
      ? { label: "Open task", variant: "primary", attributes: `data-open-task="${escape(nextTask.taskId)}"` }
      : null,
  });
}

/**
 * The company's next step, shown once under the record head. Deferred-only
 * related work is verified non-due: say so instead of claiming nothing is open.
 */
export function companyNextMarkup({ nextTask = null, relatedWork = [] } = {}, context = {}) {
  const emptyNote = relatedWork.length
    ? "No task due now. Related work is listed under Activity."
    : "No open task. Nothing is due for this company.";
  return nextTaskMarkup(nextTask, emptyNote, context);
}

export function overviewMarkup({ company, primaryPerson, recent, activityError = "" }, context = {}) {
  // An absent primaryPerson (cheap D summary) renders a View People action,
  // never a no-contact claim.
  const person = primaryPerson !== undefined ? primaryPerson : company?.primaryPerson;
  const summary = company?.notes
    ? recordLayout.sectionMarkup({ title: "Company summary", bodyHtml: html`<p>${escape(company.notes)}</p>` })
    : "";
  if (activityError) {
    // Unknown, not empty: identity and the verified company summary stay,
    // but nothing claims what the unloaded activity would have shown.
    return html`<div class="dk-record__body crm-record-overview">
    <div class="dk-record__main">${summary}${errorMarkup(activityError, context)}</div>
  </div>`;
  }
  const facts = recordLayout.factsMarkup([
    ["Primary person", person
      ? [person.name || "Unnamed", person.email].filter(Boolean).join(" · ")
      : { html: html`<button type="button" class="crm-row-link" data-goto-people>View people</button>` }],
    ["Last touch", company?.lastTouch ? formatBerlinDate(company.lastTouch) : ""],
  ]);
  return html`<div class="dk-record__body crm-record-overview">
    <aside class="dk-record__aside">${recordLayout.sectionMarkup({ title: "Company details", bodyHtml: facts })}</aside>
    <div class="dk-record__main">${summary}${recordLayout.sectionMarkup({
      title: "Recent activity",
      bodyHtml: recent?.length
        ? html`<ul class="crm-activity-list">${recent.map((item) => activityItemMarkup(item, context)).join("")}</ul>`
        : html`<p class="crm-record-quiet">No recent activity.</p>`,
    })}</div>
  </div>`;
}

export function peopleListMarkup({ items, total, canEdit }, context = {}) {
  if (!items?.length) {
    return emptyMarkup("No people yet", "Add the first person for this company.", context)
      + (canEdit ? html`<button type="button" data-add-person>Add person</button>` : "");
  }
  return html`${typeof total === "number" ? html`<p class="dk-split__count">${escape(String(total))} ${total === 1 ? "person" : "people"}</p>` : ""}
    <ul class="crm-directory-list">
    ${items
      .map(
        (person) => html`<li class="crm-directory-row">
          <div>
            <strong>${escape(person.name || "Unnamed")}</strong>
            ${person.primary ? html` <span class="status-label" data-status="primary">Primary</span>` : ""}
            <p>${[
              person.role || "",
              person.emails?.[0] || "",
              person.lastTouch ? `Last touch ${formatBerlinDate(person.lastTouch)}` : "",
              // lastContactedAt keeps full stored precision (date + time);
              // it is display-only here — edits preserve it unless the user
              // changes that date (A editor contract, post-release).
              person.lastContactedAt ? `Last contacted ${formatBerlinDateTime(person.lastContactedAt)}` : "",
            ].filter(Boolean).map((value) => escape(value)).join(" · ")}</p>
          </div>
          <div class="row-actions">
            <button type="button" data-open-person="${escape(person.id)}">Open</button>
            ${canEdit ? html`<button type="button" data-edit-person="${escape(person.id)}">Edit</button>` : ""}
          </div>
        </li>`,
      )
      .join("")}
    </ul>
    ${canEdit ? html`<button type="button" data-add-person>Add person</button>` : ""}`;
}

export function formatAttachmentSize(bytes) {
  const value = Number(bytes);
  if (!Number.isFinite(value) || value < 0) return "";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / (1024 * 1024)).toFixed(1)} MB`;
}

export function dealAttachmentsMarkup(deal) {
  const attachments = Array.isArray(deal?.attachments) ? deal.attachments : [];
  return html`<section class="crm-deal-attachments" data-deal-attachments="${escape(deal.id)}" aria-label="Deal attachments">
    <div class="crm-deal-attachments-head">
      <strong>Attachments (${escape(String(attachments.length))})</strong>
    </div>
    ${attachments.length
      ? html`<ul class="crm-deal-attachment-list">
          ${attachments.map((att) => {
            const size = formatAttachmentSize(att.sizeBytes);
            const uploaded = att.createdAt ? formatBerlinDate(att.createdAt) : "";
            const meta = [size, uploaded, att.note || ""].filter(Boolean).join(" · ");
            return html`<li class="crm-deal-attachment-row" data-attachment-id="${escape(att.id)}">
              <span><strong>${escape(att.filename || "Attachment")}</strong>${meta ? html` <small>${escape(meta)}</small>` : ""}</span>
              <span class="row-actions">
                <button type="button" data-download-attachment="${escape(att.id)}" data-attachment-deal="${escape(deal.id)}">Download</button>
                <button type="button" data-delete-attachment="${escape(att.id)}" data-attachment-deal="${escape(deal.id)}">Remove</button>
              </span>
            </li>`;
          }).join("")}
        </ul>`
      : html`<p class="crm-deal-meta">No attachments yet.</p>`}
    <div class="row-actions">
      <input type="file" data-attach-file-input="${escape(deal.id)}" aria-label="Attach document to deal">
      <button type="button" data-attach-file-submit="${escape(deal.id)}">Upload</button>
    </div>
    <p role="alert" data-attachment-error="${escape(deal.id)}"></p>
  </section>`;
}

/**
 * The company's deals. In a company record a card's button selects the deal
 * whose Finance and archive the tabs show; in a deal-first record
 * (`open: true`) it opens that deal, so the list is the way between the
 * company's deals and the open one reads "This deal".
 */
export function dealsListMarkup({ deals, selectedDealId, canAdd = false, heading = "", open = false }, context = {}) {
  const canEditDeal = typeof context?.onEditDeal === "function";
  const canDeleteDeal = typeof context?.onDeleteDeal === "function";
  if (!deals?.length) {
    return html`${heading ? html`<h3 class="crm-deals-heading">${escape(heading)}</h3>` : ""}
      ${emptyMarkup("No deals", "Add a deal for this company.", context)}
      ${canAdd ? html`<button type="button" data-add-deal>Add deal</button>` : ""}`;
  }
  return html`${heading ? html`<h3 class="crm-deals-heading">${escape(heading)}</h3>` : ""}
    <ul class="crm-directory-list">
    ${deals
      .map((deal) => {
        const task = deal.openTasks?.[0];
        const amount = deal.amountEur != null ? formatDealAmount(deal.amountEur) : "";
        const next = task
          ? `${task.description} · ${formatBerlinDate(task.date)}`
          : deal.status === "lost" ? "" : "No open task";
        // With a title as the card's name the product moves to the meta line.
        const product = deal.title && deal.productKind
          ? (PRODUCT_LABELS[deal.productKind] || humanize(deal.productKind, context))
          : "";
        const current = selectedDealId === deal.id;
        return html`<li><article class="crm-card crm-company-deal"${current ? ' aria-current="true"' : ""}>
          <div class="crm-deal-card-header">
            <strong>${escape(dealTitle(deal, context))}</strong>
            <span class="status-label" data-status="${escape(deal.status)}">${escape(humanize(deal.status, context))}</span>
            <span class="status-label" data-status="contract" data-contract-chip>${deal.contract ? escape("contract: " + deal.contract.status) : ""}</span>
          </div>
          <p class="crm-deal-meta">${[product, amount, next].filter(Boolean).map((value) => escape(value)).join(" · ")}</p>
          <div class="row-actions">
            <button type="button" data-select-deal="${escape(deal.id)}"${current ? " disabled" : ""}>${
              current ? (open ? "This deal" : "Selected") : (open ? "Open deal" : "Select deal")
            }</button>
            ${canEditDeal ? html`<button type="button" data-edit-deal="${escape(deal.id)}">Edit deal</button>` : ""}
            ${canDeleteDeal ? html`<button type="button" data-delete-deal="${escape(deal.id)}">Delete deal</button>` : ""}
          </div>
          ${dealAttachmentsMarkup(deal)}
        </article></li>`;
      })
      .join("")}
  </ul>
  ${canAdd ? html`<button type="button" data-add-deal>Add deal</button>` : ""}`;
}

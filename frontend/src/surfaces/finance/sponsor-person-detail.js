import { recordLayout } from "../../core/record.js";
import { escapeHtml as escape } from "../../core/html.js";
import { html } from "./shared.js";
import {
  activityPanelMarkup,
  createActivityLoader,
  formatBerlinDate,
  formatBerlinDateTime,
  wireActivityPanel,
} from "./sponsor-activity.js";
import { backLabel, emptyMarkup, errorMarkup, loadingMarkup, deletePersonDialogMarkup } from "./sponsor-record-markup.js";

/**
 * Person record: identity + Overview/Activity tabs with progressive
 * disclosure (never an all-in-one dump).
 *
 * - Overview (immediate): identity header, channels, notes. No activity
 *   fetch, no mail bodies.
 * - Activity (lazy): the unified timeline loader is created and fetched
 *   only on first tab open, with real loading/error/retry states. The type
 *   filter sits behind a native <details> disclosure (compact, accessible,
 *   native control semantics). Generation guards invalidate pending loads
 *   when switching to another person.
 *
 * Reads the existing contact record (GET /api/sponsor-crm/contacts/:id —
 * basic, flat A fields) plus bounded activity (GET /activity/contact/:id).
 * Person mail is provably-linked only (`provenance.link: 'direct'`
 * server-side). No company finance surface is rendered here.
 *
 * E (directory/navigation owner) provides the mount
 * (`surface.querySelector("[data-crm-person]")`), `closeRecord` (canonical
 * Back restoring the People list + focus), optional
 * `openCompanyRecord(organizationId)`, `openContactEditor(person)` (A's
 * editor) and `openTaskPanel`. E owns People nav, funnel text, shared CSS
 * and combined screenshots; this module adds no new CSS.
 */

export const PERSON_TABS = Object.freeze([
  ["overview", "Overview"],
  ["activity", "Activity"],
]);

/**
 * The person record's head (dakit record detail): the company is the context
 * line, the role a plain fact, Primary the one badge and Do Not Contact or
 * Archived the exception. Edit is the one button; Do Not Contact and Delete
 * are menu items, Delete last.
 */
export function personHeaderMarkup(person, options = {}, context = {}) {
  const { companyName = null, returnLabel = "Back", canEdit = false, canDelete = false } = options;
  const isDnc = Boolean(person?.doNotContact || (Array.isArray(person?.tags) && person.tags.includes("do-not-contact")));
  // The company link is a real canonical anchor so modified clicks and
  // open-in-new-tab keep working natively; only unmodified primary clicks
  // are intercepted for in-place navigation (same rule as the directories).
  const companyHref = person?.organizationId
    ? `/sponsors/companies/${encodeURIComponent(person.organizationId)}`
    : "";
  const companyLink = companyName
    ? html`<a href="${escape(companyHref)}" data-open-company="${escape(person?.organizationId || "")}">${escape(companyName)}</a>`
    : person?.organizationId
      ? "Company unavailable"
      : "No company link";
  const followupLabel = person?.follow_up_at
    ? `Follow-up ${person.follow_up_at}${person?.follow_up_status === "done" ? " (done)" : ""}`
    : "";
  const status = [];
  if (isDnc) status.push({ label: "Do Not Contact", tone: "danger", attributes: 'data-status="dnc"' });
  else if (person?.active === false) status.push({ label: "Archived", attributes: 'data-status="archived"' });
  if (person?.primary) status.push({ label: "Primary", tone: "info", attributes: 'data-status="primary"' });
  return recordLayout.headMarkup({
    back: { label: backLabel(returnLabel, "People"), attributes: "data-person-back" },
    contextHtml: html`Person · ${companyLink}`,
    title: person?.name || "Unnamed person",
    titleAttributes: 'data-person-title tabindex="-1"',
    status,
    facts: [person?.role || "", followupLabel].filter(Boolean),
    secondary: canEdit ? [{ label: "Edit person", attributes: "data-edit-person" }] : [],
    more: [
      { label: isDnc ? "Remove Do-Not-Contact" : "Mark Do-Not-Contact", attributes: "data-toggle-person-dnc" },
      canDelete ? { label: "Delete person…", danger: true, attributes: "data-delete-person" } : null,
    ],
    moreLabel: "More person actions",
  });
}

/** Contact channels as named facts: the value is the link, by its own text. */
export function personChannelsMarkup(person, context = {}) {
  const emails = Array.isArray(person?.emails) ? person.emails.filter(Boolean) : [];
  const rows = [
    ...emails.map((email) => ["Email", { html: html`<a href="mailto:${escape(email)}">${escape(email)}</a>` }]),
    ...(person?.linkedin
      ? [["LinkedIn", { html: html`<a href="${escape(person.linkedin)}" target="_blank" rel="noopener">LinkedIn profile</a>` }]]
      : []),
    ...(person?.telegram ? [["Telegram", person.telegram]] : []),
  ];
  if (!rows.length) return emptyMarkup("No contact channels", "Add an email, LinkedIn or Telegram handle.", context);
  return recordLayout.factsMarkup(rows);
}

export function personTabsMarkup(active, context = {}) {
  return html`<div class="dk-tabs" role="tablist" aria-label="Person record sections" data-person-tabs>
    ${PERSON_TABS.map(
      ([id, label]) => html`<button type="button" class="dk-tab" role="tab" id="person-tab-${id}"
        aria-selected="${id === active ? "true" : "false"}" tabindex="${id === active ? "0" : "-1"}"
        aria-controls="person-panel-${id}" data-person-tab="${id}">${escape(label)}</button>`,
    ).join("")}
  </div>`;
}

export function personOverviewMarkup(person, context = {}) {
  const touches = recordLayout.factsMarkup([
    ["Last touch", person?.lastTouch ? formatBerlinDate(person.lastTouch) : ""],
    ["Last contacted", person?.lastContactedAt ? formatBerlinDateTime(person.lastContactedAt) : ""],
  ]);
  return html`<div class="dk-record__body crm-record-overview">
    <aside class="dk-record__aside">
      ${recordLayout.sectionMarkup({ title: "Channels", label: "Contact channels", bodyHtml: personChannelsMarkup(person, context) })}
      ${touches ? recordLayout.sectionMarkup({ title: "Contact history", bodyHtml: touches }) : ""}
    </aside>
    <div class="dk-record__main">${person?.notes
      ? recordLayout.sectionMarkup({ title: "Notes", label: "Person notes", bodyHtml: html`<p>${escape(person.notes)}</p>` })
      : html`<p class="crm-record-quiet">No notes yet.</p>`}</div>
  </div>`;
}

export function personDetailMarkup(person, options = {}, context = {}) {
  const { activeTab = "overview" } = options;
  return html`<article class="dk-record dk-record--aside crm-record" data-record-shape="person">
    <div class="crm-record-head" data-person-header>${personHeaderMarkup(person, options, context)}</div>
    ${personTabsMarkup(activeTab, context)}
    ${PERSON_TABS.map(
      ([id]) => html`<section role="tabpanel" id="person-panel-${id}" aria-labelledby="person-tab-${id}"
        data-person-panel="${id}"${id === activeTab ? "" : " hidden"}></section>`,
    ).join("")}
    </article>
    ${options.canDelete ? deletePersonDialogMarkup() : ""}`;
}

/**
 * Person record controller. Renders into
 * `surface.querySelector("[data-crm-person]")` (E-owned mount).
 */
export function createSponsorPersonDetail(context) {
  const { api, surface, closeRecord } = context;
  if (typeof api !== "function") throw new Error("createSponsorPersonDetail requires api");
  if (!surface) throw new Error("createSponsorPersonDetail requires surface");
  if (typeof closeRecord !== "function") throw new Error("createSponsorPersonDetail requires closeRecord (E integration)");
  const fail = typeof context.safe === "function" ? context.safe : async (action) => action();
  const canEdit = typeof context.openContactEditor === "function";
  let person = null;
  let currentPersonId = null;
  let activeTab = "overview";
  let activityLoader = null;
  let activityPanelCtl = null;
  let activityWired = false;
  let activityLoading = false;
  let activityLoaded = false;
  let token = 0;

  // Per-invocation render guard (E page-generation/isCurrent seam): captured
  // per openPerson call, checked after every await and before shared
  // flags/error/DOM/focus writes. The raw token covers same-controller
  // races; the predicate covers cross-page navigation.
  let currentGuard = null;
  let currentOpts = null;
  const current = (mine) =>
    mine === undefined ||
    (mine === token && (!currentGuard || currentGuard() !== false));

  function root() {
    return surface.querySelector("[data-crm-person]");
  }

  function panel(name) {
    return root()?.querySelector(`[data-person-panel="${name}"]`);
  }

  function paintTabs() {
    // Update the existing buttons in place: replacing the tablist markup
    // here would nest a new tablist inside the current one.
    const tabs = root()?.querySelector("[data-person-tabs]");
    if (!tabs) return;
    for (const button of tabs.querySelectorAll('[role="tab"]')) {
      const selected = button.dataset?.personTab === activeTab;
      button.setAttribute("aria-selected", String(selected));
      button.setAttribute("tabindex", selected ? "0" : "-1");
    }
  }

  function showTab(name) {
    for (const [id] of PERSON_TABS) {
      const section = panel(id);
      if (section) section.hidden = id !== name;
    }
    activeTab = name;
    paintTabs();
  }

  async function openPerson(personId, { returnLabel = "Back", isCurrent = null } = {}) {
    const mine = ++token;
    // The guard is per-invocation: an omitted isCurrent resets to null so a
    // fresh unguarded open is never poisoned by an older invocation's false
    // guard. Retries pass the captured options explicitly.
    currentGuard = typeof isCurrent === "function" ? isCurrent : null;
    currentOpts = { returnLabel, isCurrent: currentGuard };
    const host = root();
    if (!host) throw new Error("createSponsorPersonDetail: missing [data-crm-person] mount (E integration)");
    person = null;
    currentPersonId = personId;
    activeTab = "overview";
    activityLoader = null;
    activityPanelCtl = null;
    activityWired = false;
    activityLoading = false;
    activityLoaded = false;
    host.innerHTML = loadingMarkup("Loading person", context);
    let record;
    try {
      record = await api(`/contacts/${encodeURIComponent(personId)}`);
    } catch (error) {
      if (!current(mine)) return null;
      host.innerHTML = error?.status === 404
        ? emptyMarkup("Person not found", "They may have been archived or removed.", context)
        : errorMarkup(error?.message, context);
      return null;
    }
    if (!current(mine)) return null;
    person = record || {};
    let companyName = person.organizationId ? null : "";
    if (person.organizationId && typeof context.openCompanyRecord === "function") {
      try {
        const company = await api(`/directory/companies/${encodeURIComponent(person.organizationId)}`);
        if (!current(mine)) return null;
        companyName = company?.displayName || null;
      } catch {
        // Guard after catch as well: a stale rejected company request must
        // never repaint the record of the person switched to meanwhile.
        if (!current(mine)) return null;
        // The company link degrades to plain text; the person stays usable.
        companyName = null;
      }
    }
    host.innerHTML = personDetailMarkup(person, { companyName, returnLabel, canEdit, canDelete: true }, context);
    const overviewPanel = host.querySelector('[data-person-panel="overview"]');
    if (overviewPanel) overviewPanel.innerHTML = personOverviewMarkup(person, context);
    host.querySelector("[data-person-title]")?.focus?.();
    return person;
  }

  async function loadActivity(mine) {
    const target = panel("activity");
    if (!target || !person) return;
    // One loader + one wiring per person: rapid Activity clicks reuse them
    // instead of duplicating fetches and listeners.
    if (!activityLoader) {
      activityLoader = createActivityLoader({ api, targetType: "contact", targetId: person.id });
    }
    if (!activityWired) {
      target.innerHTML = activityPanelMarkup({ targetType: "contact", collapsibleFilters: true });
      activityPanelCtl = wireActivityPanel(target, activityLoader, context);
      activityWired = true;
    }
    // Single-flight: a second click while the first page is in flight is a
    // no-op; a settled error reloads through switchTab retry semantics.
    if (activityLoaded || activityLoading) return;
    activityLoading = true;
    activityPanelCtl.paint();
    await activityLoader.load();
    // Stale-generation check BEFORE mutating shared flags: a deferred load
    // from the previously opened person must never clear the current
    // person's single-flight flag (or paint into its panel).
    if (!current(mine)) return;
    activityLoading = false;
    activityPanelCtl.paint();
    if (activityLoader.state.status === "ready") activityLoaded = true;
  }

  async function switchTab(name) {
    if (!person || !PERSON_TABS.some(([id]) => id === name)) return;
    const mine = token;
    showTab(name);
    if (name === "activity" && !activityLoaded) return loadActivity(mine);
    return undefined;
  }

  function destroy() {
    token += 1;
    person = null;
    currentPersonId = null;
    activityLoader = null;
    activityPanelCtl = null;
    activityWired = false;
    activityLoading = false;
    activityLoaded = false;
  }

  function wire(host) {
    host.addEventListener("click", async (event) => {
      if (event.target.closest("[data-person-back]")) {
        destroy();
        closeRecord();
        return;
      }
      const tab = event.target.closest("[data-person-tab]");
      if (tab) {
        await fail(() => switchTab(tab.dataset.personTab), "Could not open section");
        return;
      }
      // Person-load failures render data-record-retry: retry the same
      // person from scratch (fresh generation, no duplicate loaders).
      // Person-load failures render a working retry of the same person with
      // the same invocation options (generation + captured guard preserved).
      if (event.target.closest("[data-record-retry]") && currentPersonId) {
        await fail(() => openPerson(currentPersonId, currentOpts || {}), "Could not load person");
        return;
      }
      if (event.target.closest("[data-edit-person]") && canEdit && person) {
        context.openContactEditor(person);
        return;
      }
      const toggleDnc = event.target.closest("[data-toggle-person-dnc]");
      if (toggleDnc && person) {
        const isDnc = Boolean(person.doNotContact || (Array.isArray(person.tags) && person.tags.includes("do-not-contact")));
        let note;
        if (!isDnc) {
          note = window.prompt("Reason / note for Do-Not-Contact (optional):");
          if (note === null) return;
        }
        await fail(async () => {
          await api(`/contacts/${encodeURIComponent(person.id)}/dnc`, {
            method: "POST",
            body: JSON.stringify({ doNotContact: !isDnc, ...(note ? { note } : {}) }),
          });
          await openPerson(person.id, currentOpts || {});
        }, "Could not update do-not-contact status");
        return;
      }
      const deletePerson = event.target.closest("[data-delete-person]");
      if (deletePerson && person) {
        const dialog = root()?.querySelector("[data-delete-person-dialog]");
        if (!dialog) return;
        dialog.querySelector("[data-delete-person-description]").textContent =
          "Permanently delete this person with their history? This cannot be undone. " +
          "Deletion is refused while the person is still linked to a deal or deliverable, or has notes or human touches.";
        dialog.querySelector("[data-delete-person-error]").textContent = "";
        dialog.showModal();
        return;
      }
      const cancelDeletePerson = event.target.closest("[data-delete-person-cancel]");
      if (cancelDeletePerson) {
        root()?.querySelector("[data-delete-person-dialog]")?.close();
        return;
      }
      const confirmDeletePerson = event.target.closest("[data-delete-person-confirm]");
      if (confirmDeletePerson && person) {
        const dialog = root()?.querySelector("[data-delete-person-dialog]");
        if (!dialog) return;
        try {
          // Admin-only permanent delete through the same hard-delete route
          // `dataops crm person delete --yes` uses; guard errors (409) show
          // in the dialog and the record view stays.
          const query = new URLSearchParams({ hard: "true" });
          if (person.version !== undefined) query.set("expectedVersion", String(person.version));
          await api(`/contacts/${encodeURIComponent(person.id)}?${query}`, { method: "DELETE" });
          dialog.close();
          // The person record is gone: destroy local state and restore the
          // directory through E's canonical closeRecord.
          destroy();
          closeRecord();
        } catch (error) {
          dialog.querySelector("[data-delete-person-error]").textContent = error?.message || "Could not delete the person";
        }
        return;
      }
      const company = event.target.closest("[data-open-company]");
      if (!company?.dataset.openCompany || typeof context.openCompanyRecord !== "function") return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button > 0) return;
      event.preventDefault();
      context.openCompanyRecord(company.dataset.openCompany);
    });
    host.addEventListener("keydown", async (event) => {
      const tab = event.target.closest?.('[role="tab"]');
      if (!tab) return;
      const ids = PERSON_TABS.map(([id]) => id);
      const index = ids.indexOf(tab.dataset.personTab);
      let next = null;
      if (event.key === "ArrowRight") next = ids[(index + 1) % ids.length];
      else if (event.key === "ArrowLeft") next = ids[(index - 1 + ids.length) % ids.length];
      else if (event.key === "Home") next = ids[0];
      else if (event.key === "End") next = ids[ids.length - 1];
      else return;
      event.preventDefault();
      await fail(() => switchTab(next).then(() => {
        host.querySelector(`[data-person-tab="${next}"]`)?.focus?.();
      }), "Could not open section");
    });
  }

  return { openPerson, switchTab, destroy, wire };
}

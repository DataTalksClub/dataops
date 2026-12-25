import { recordLayout, recordSkeletonMarkup } from "../../core/record.js";
import { html } from "./shared.js";

const HEALTH_LABELS = {
  overdue: "Overdue",
  missing: "None received yet",
  pending: "Signup pending",
  waiting: "Waiting for first issue",
  current: "Current",
  paused: "Paused",
  unsubscribed: "Unsubscribed",
};

// Health in the status tone it means: late is a problem, not yet set up
// needs attention, arriving on time is fine.
const HEALTH_TONES = { overdue: "danger", missing: "warning", pending: "warning", current: "success" };
const SUBSCRIPTION_LABELS = { subscribed: "Subscribed", pending: "Signup pending", paused: "Paused", unsubscribed: "Unsubscribed" };

export function filterNewsletters(items, healthFilter) {
  if (!healthFilter) return items;
  if (healthFilter === "attention") {
    return items.filter((item) => ["overdue", "missing", "pending"].includes(item.health));
  }
  return items.filter((item) => item.health === healthFilter);
}

const ISSUE_SOURCES = { inbox: "Inbox", "public-archive": "Archive" };

function shortDate(value) {
  const iso = String(value || "").slice(0, 10);
  const parsed = new Date(`${iso}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return value || "";
  return new Intl.DateTimeFormat("en-GB", {
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

/** One line for a newsletter row: what arrived and which sponsors it carried. */
export function newsletterIssueSummary(stats) {
  if (!stats?.issueCount) return "No issues recorded yet";
  const issues = `${stats.issueCount} ${stats.issueCount === 1 ? "issue" : "issues"} · last ${shortDate(stats.lastIssueAt)}`;
  if (!stats.sponsors?.length) return `${issues} · no sponsors found`;
  const names = stats.sponsors.slice(0, 4).map((item) => item.name).join(", ");
  const more = stats.sponsors.length > 4 ? ` +${stats.sponsors.length - 4} more` : "";
  return `${issues} · ${stats.sponsors.length} ${stats.sponsors.length === 1 ? "sponsor" : "sponsors"}: ${names}${more}`;
}

export function createSponsorNewsletters(context) {
  const {
    api,
    escapeHtml,
    humanizeOptionLabel,
    message,
    surface,
    openDialog,
    newsletterPath,
    recordPath,
    listPath,
    navigate,
    renderEntityLoadState,
  } = context;
  let newsletters = [];
  let healthFilter = "";
  let openId = null;
  let openItem = null;

  const fail = async (action, label) => {
    try {
      await action();
    } catch (error) {
      message.hidden = false;
      message.textContent = `${label}: ${error.message}`;
    }
  };

  let listLoaded = false;
  let listRead = null;

  function shown() {
    return filterNewsletters(newsletters, healthFilter);
  }

  function drawNewsletters() {
    const container = surface.querySelector("[data-crm-newsletters]");
    const rows = shown();
    if (!newsletters.length) {
      container.innerHTML = html`<div class="honest-state">
        <strong>No newsletters yet</strong>
        <p>
          Track the titles that arrive at newsletter@dtcdev.click, then check
          this list when a send cadence goes quiet.
        </p>
      </div>`;
      return;
    }
    if (!rows.length) {
      container.innerHTML = html`<div class="honest-state">
        <strong>No newsletters match this filter</strong>
        <p>Clear the health filter to see the full catalog.</p>
      </div>`;
      return;
    }
    container.innerHTML = rows.map((item) => newsletterCard(item)).join("");
  }

  function newsletterCard(item) {
    const senders = Array.isArray(item.senders) ? item.senders.join(", ") : "";
    const href = newsletterPath(item.id);
    const received = item.lastReceivedAt
      ? `Last issue ${String(item.lastReceivedAt).slice(0, 10)}`
      : "Never received";
    const link = item.url
      ? html`<a href="${escapeHtml(item.url)}">${escapeHtml(item.url)}</a>`
      : "";
    return html`<article class="crm-lead-row crm-newsletter-row row-open">
      <div class="crm-lead-body">
        <div class="crm-lead-header">
          <a class="crm-lead-name crm-newsletter-link row-open__target" href="${escapeHtml(href)}" data-open-newsletter="${escapeHtml(item.id)}"
            >${escapeHtml(item.name || "Untitled")}</a
          >
          <span class="status-label" data-health="${escapeHtml(item.health || "")}"
            >${escapeHtml(HEALTH_LABELS[item.health] || humanizeOptionLabel(item.health))}</span
          >
        </div>
        <p class="crm-lead-source">
          ${escapeHtml(item.cadence || "")}${item.cadence ? " · " : ""}${escapeHtml(received)}
          ${link ? html` · ${link}` : ""}
        </p>
        <p class="crm-newsletter-issues" data-newsletter-issues>${escapeHtml(newsletterIssueSummary(item.issues))}</p>
        ${senders ? html`<p class="crm-lead-context muted">${escapeHtml(senders)}</p>` : ""}
        ${item.lastSubject ? html`<p class="crm-lead-blurb">${escapeHtml(item.lastSubject)}</p>` : ""}
      </div>
      <div class="row-actions crm-lead-actions">
        <button type="button" data-edit-newsletter="${escapeHtml(item.id)}">Edit</button>
      </div>
    </article>`;
  }

  function sponsorChip(sponsor) {
    const company = sponsor.organizationId
      ? html` · <a href="${escapeHtml(recordPath("company", sponsor.organizationId))}" data-open-route>Company</a>`
      : "";
    return html`<li class="crm-issue-sponsor">
      <a href="${escapeHtml(recordPath("lead", sponsor.leadId))}" data-open-route>${escapeHtml(sponsor.name || "Unnamed sponsor")}</a>
      <span class="crm-issue-sponsor-status" data-status="${escapeHtml(sponsor.status || "")}"
        > · ${escapeHtml(humanizeOptionLabel(sponsor.status || "new"))}${company}</span
      >
    </li>`;
  }

  function issueRow(issue) {
    const title = issue.url
      ? html`<a href="${escapeHtml(issue.url)}" target="_blank" rel="noopener">${escapeHtml(issue.title)}</a>`
      : escapeHtml(issue.title);
    const sponsors = issue.sponsors.length
      ? html`<ul class="crm-issue-sponsors">${issue.sponsors.map(sponsorChip).join("")}</ul>`
      : html`<p class="crm-issue-none">No sponsor found</p>`;
    return html`<li class="crm-issue-row" data-issue-id="${escapeHtml(issue.id)}">
      <span class="crm-issue-date">${escapeHtml(shortDate(issue.publishedAt))}</span>
      <div class="crm-issue-body">
        <span class="crm-issue-title">${title}</span>
        ${sponsors}
      </div>
      <span class="crm-issue-source" data-source="${escapeHtml(issue.source)}"
        >${escapeHtml(ISSUE_SOURCES[issue.source] || issue.source)}</span
      >
    </li>`;
  }

  // The newsletter record (dakit record detail): its delivery health and
  // cadence in the head, the issues with the sponsors they carried, and the
  // counts and subscription facts beside them, each said once.
  function detailMarkup(item, issues) {
    const stats = item.issues || {};
    const withSponsors = (stats.issueCount || 0) - (stats.issuesWithoutSponsors || 0);
    const senders = Array.isArray(item.senders) ? item.senders.join(", ") : "";
    const health = HEALTH_LABELS[item.health] || humanizeOptionLabel(item.health);
    const subscription = SUBSCRIPTION_LABELS[item.subscriptionStatus] || humanizeOptionLabel(item.subscriptionStatus || "");
    const facts = recordLayout.factsMarkup([
      ["Issues", stats.issueCount ? { text: String(stats.issueCount), data: true } : ""],
      ["With sponsors", stats.issueCount ? { text: String(withSponsors), data: true } : ""],
      ["Sponsor sightings", stats.sponsorSightings ? { text: String(stats.sponsorSightings), data: true } : ""],
      // The badge already says a pending, paused or cancelled subscription.
      ["Subscription", subscription === health ? "" : subscription],
      ["Expected every", item.expectedIntervalDays ? `${item.expectedIntervalDays} ${Number(item.expectedIntervalDays) === 1 ? "day" : "days"}` : ""],
      ["Senders", senders],
      ["Website", item.url ? { html: html`<a href="${escapeHtml(item.url)}" target="_blank" rel="noopener">Newsletter website</a>` } : ""],
      ["Notes", item.notes || ""],
    ]);
    const issueList = issues.length
      ? html`<ol class="crm-issue-list">${issues.map(issueRow).join("")}</ol>`
      : html`<div class="honest-state">
          <strong>No issues recorded yet</strong>
          <p>Issues appear here when they arrive at ${escapeHtml(item.mailbox || "the newsletter inbox")} or are imported from the archive.</p>
        </div>`;
    return recordLayout.markup({
      className: "crm-newsletter-detail",
      attributes: `data-newsletter-record="${escapeHtml(item.id)}"`,
      headHtml: recordLayout.headMarkup({
        back: { label: "Newsletters", href: listPath(), attributes: "data-close-newsletter" },
        context: "Newsletter",
        title: item.name || "Untitled",
        titleAttributes: 'tabindex="-1"',
        status: [{
          label: health,
          tone: HEALTH_TONES[item.health],
          attributes: `data-health="${escapeHtml(item.health || "")}"`,
        }],
        facts: [
          item.cadence || "",
          stats.lastIssueAt ? `Last issue ${shortDate(stats.lastIssueAt)}` : "",
        ],
        secondary: [{ label: "Edit", attributes: "data-edit-open-newsletter" }],
      }),
      asideHtml: facts ? recordLayout.sectionMarkup({ title: "Details", bodyHtml: facts }) : "",
      mainHtml: recordLayout.sectionMarkup({ title: "Issues", bodyHtml: issueList }),
    });
  }

  // An open newsletter owns the canvas: the CRM heading and its tab bar step
  // aside (finance.css, .has-newsletter-record).
  function setRecordMode(open) {
    surface.classList.toggle("has-newsletter-record", open);
  }

  /** Resolves once the list is on screen; null when it already is. */
  function showList() {
    openId = null;
    openItem = null;
    setRecordMode(false);
    surface.querySelector("[data-crm-newsletter-detail]").hidden = true;
    surface.querySelector("[data-crm-newsletters]").hidden = false;
    surface.querySelector("[data-crm-newsletters-toolbar]").hidden = false;
    // A newsletter opened by its address never read the list behind it:
    // the list is read when the operator goes back to it.
    return listLoaded ? null : fail(loadNewsletters, "Could not load newsletters");
  }

  /** Open one newsletter's issues; resolves false when it does not exist. */
  async function showNewsletter(id, { repaint = false } = {}) {
    openId = id;
    const detail = surface.querySelector("[data-crm-newsletter-detail]");
    surface.querySelector("[data-crm-newsletters]").hidden = true;
    surface.querySelector("[data-crm-newsletters-toolbar]").hidden = true;
    detail.hidden = false;
    setRecordMode(true);
    // One destination-shaped loading state, unless this newsletter is being repainted.
    if (!detail.querySelector(`[data-newsletter-record="${globalThis.CSS?.escape ? CSS.escape(id) : id}"]`)) {
      detail.innerHTML = recordSkeletonMarkup("Loading newsletter");
    }
    try {
      const [item, result] = await Promise.all([
        api(`/newsletters/${encodeURIComponent(id)}`),
        api(`/newsletters/${encodeURIComponent(id)}/issues`),
      ]);
      if (openId !== id) return true;
      openItem = item;
      detail.innerHTML = detailMarkup(item, result.items || []);
      if (!repaint) detail.querySelector(".dk-record__title")?.focus();
      return true;
    } catch (error) {
      if (openId !== id) return true;
      renderEntityLoadState(detail, {
        kind: "newsletter",
        id,
        status: error.status === 404 ? "not-found" : "error",
        error: error.message,
        retry: () => showNewsletter(id),
        returnToList: () => {
          showList();
          navigate(listPath(), { render: false });
        },
      });
      return false;
    }
  }

  function fillForm(item) {
    const form = surface.querySelector("[data-newsletter-dialog] form");
    form.elements.newsletterId.value = item?.id || "";
    form.elements.version.value = item ? String(item.version) : "";
    form.elements.name.value = item?.name || "";
    form.elements.url.value = item?.url || "";
    form.elements.senders.value = Array.isArray(item?.senders) ? item.senders.join(", ") : "";
    form.elements.cadence.value = item?.cadence || "Weekly";
    form.elements.expectedIntervalDays.value = item?.expectedIntervalDays || 7;
    form.elements.subscriptionStatus.value = item?.subscriptionStatus || "subscribed";
    form.elements.notes.value = item?.notes || "";
    form.querySelector("[role='alert']").textContent = "";
  }

  function payload(form) {
    const senders = String(form.elements.senders.value || "")
      .split(/[,;\n]/)
      .map((value) => value.trim())
      .filter(Boolean);
    return {
      name: form.elements.name.value.trim(),
      url: form.elements.url.value.trim(),
      senders,
      cadence: form.elements.cadence.value.trim(),
      expectedIntervalDays: Number(form.elements.expectedIntervalDays.value),
      subscriptionStatus: form.elements.subscriptionStatus.value,
      notes: form.elements.notes.value.trim(),
    };
  }

  // One list read at a time: a tab click that both shows the list and
  // refreshes the view asks once.
  function loadNewsletters() {
    listRead ||= readNewsletters().finally(() => { listRead = null; });
    return listRead;
  }

  async function readNewsletters() {
    const container = surface.querySelector("[data-crm-newsletters]");
    try {
      const result = await api("/newsletters?limit=100");
      listLoaded = true;
      newsletters = result.items || [];
      drawNewsletters();
    } catch (error) {
      container.innerHTML = html`<div class="honest-state">
        <strong>Could not load newsletters.</strong>
        <p>
          ${escapeHtml(error.message)}
          <button type="button" data-retry-newsletters>Retry</button>
        </p>
      </div>`;
    }
  }

  function wireNewsletterControls() {
    surface.querySelector("[data-crm-newsletter-health]").addEventListener("input", (event) => {
      healthFilter = event.target.value || "";
      drawNewsletters();
    });
    surface.querySelector("[data-add-newsletter]").addEventListener("click", () => {
      fillForm(null);
      openDialog(surface.querySelector("[data-newsletter-dialog]"));
    });
    surface.querySelector("[data-crm-newsletter-detail]").addEventListener("click", (event) => {
      if (event.target.closest("[data-edit-open-newsletter]") && openItem) {
        fillForm(openItem);
        openDialog(surface.querySelector("[data-newsletter-dialog]"));
        return;
      }
      const close = event.target.closest("[data-close-newsletter]");
      if (close && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        event.preventDefault();
        const previous = openId;
        const listed = showList();
        navigate(listPath(), { render: false });
        const focusRow = () => {
          if (openId) return;
          const rows = [...surface.querySelectorAll("[data-open-newsletter]")];
          (rows.find((row) => row.dataset.openNewsletter === previous) || rows[0])?.focus();
        };
        if (listed) listed.then(focusRow);
        else focusRow();
        return;
      }
      const route = event.target.closest("a[data-open-route]");
      if (!route || event.metaKey || event.ctrlKey || event.shiftKey) return;
      event.preventDefault();
      navigate(route.getAttribute("href"));
    });
    surface.querySelector("[data-crm-newsletters]").addEventListener("click", (event) => {
      if (event.target.closest("[data-retry-newsletters]")) {
        fail(loadNewsletters, "Could not load newsletters");
        return;
      }
      const open = event.target.closest("[data-open-newsletter]");
      if (open && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
        event.preventDefault();
        navigate(newsletterPath(open.dataset.openNewsletter), { render: false });
        fail(() => showNewsletter(open.dataset.openNewsletter), "Could not open newsletter");
        return;
      }
      const edit = event.target.closest("[data-edit-newsletter]");
      if (!edit) return;
      const item = newsletters.find((row) => row.id === edit.dataset.editNewsletter);
      if (!item) return;
      fillForm(item);
      openDialog(surface.querySelector("[data-newsletter-dialog]"));
    });
    surface.querySelector("[data-newsletter-save]").addEventListener("click", (event) => {
      event.preventDefault();
      const form = surface.querySelector("[data-newsletter-dialog] form");
      const alert = form.querySelector("[role='alert']");
      fail(async () => {
        try {
          const body = payload(form);
          const id = form.elements.newsletterId.value;
          if (id) {
            await api(`/newsletters/${encodeURIComponent(id)}`, {
              method: "PATCH",
              body: JSON.stringify({
                ...body,
                version: Number(form.elements.version.value),
              }),
            });
          } else {
            await api("/newsletters", { method: "POST", body: JSON.stringify(body) });
          }
          surface.querySelector("[data-newsletter-dialog]").close();
          // Saved from the open newsletter: repaint the record; its list is
          // read again when the operator goes back to it.
          if (openId) {
            listLoaded = false;
            await showNewsletter(openId, { repaint: true });
          } else await loadNewsletters();
        } catch (error) {
          alert.textContent = error.message;
          throw error;
        }
      }, "Could not save newsletter");
    });
  }

  return { loadNewsletters, showList, showNewsletter, wireNewsletterControls };
}

// The tuition agreements list (Bookkeeping → Tuition agreements). Each row
// opens its agreement as a record page (tuition-record.js). Tuition is an
// obligation; only verified receipts belong in the transaction ledger.
import "../../dakit/collection.js";
import {
  createTuitionForm, TUITION_STATUSES, tuitionAgreementPath, tuitionDate, tuitionIsOverdue, tuitionMoney,
} from "./tuition-record.js";
import { financeSectionHead, html } from "./shared.js";

function rowMarkup(item, today, e) {
  const state = TUITION_STATUSES[item.status] || { label: item.status };
  const overdue = tuitionIsOverdue(item, today);
  return html`<li><a class="tuition-list__row" href="${e(tuitionAgreementPath(item.id))}" data-tuition-open="${e(item.id)}">
    <span class="tuition-list__main">
      <span class="tuition-list__name">${e(item.studentName)}</span>
      <span class="tuition-list__title">${e(item.title)}</span>
    </span>
    <span class="tuition-list__meta">
      <span class="dk-badge${state.tone ? ` dk-badge--${state.tone}` : ""}">${e(state.label)}</span>
      ${overdue ? '<span class="dk-badge dk-badge--danger">Overdue</span>' : ""}
      ${item.dueOn ? html`<span>Due ${e(tuitionDate(item.dueOn))}</span>` : ""}
      ${item.amount ? html`<span class="dk-mono">${e(tuitionMoney(item.amount, item.currency))}</span>` : ""}
    </span>
  </a></li>`;
}

export async function mountTuitionAgreements(root, context) {
  const { request, workApiUrl, escapeHtml: e, todayIsoDate } = context;
  const api = (path, options) => request(workApiUrl(`/api/tuition${path}`), options);
  let cursor = "", query = "", listGeneration = 0, retry = null;
  const previous = [];
  root.innerHTML = html`${financeSectionHead({
      id: "tuition-heading",
      title: "Tuition agreements",
      hint: "Individual course billing. Keep the agreed payment trigger; record the platform payout separately, once.",
      create: globalThis.dakitCollection.createButtonMarkup({ label: "Add agreement", attributes: "data-tuition-add" }),
    })}
    <div class="tuition-list__tools">
      <input class="dk-input" data-tuition-search type="search" placeholder="Search student or agreement" aria-label="Search tuition agreements" />
    </div>
    <p class="tuition-list__status" role="status" data-tuition-status></p>
    <button type="button" class="dk-button dk-button--secondary dk-button--sm tuition-list__retry" data-tuition-retry hidden>Retry</button>
    <div data-tuition-list></div>`;
  const status = root.querySelector("[data-tuition-status]"), retryButton = root.querySelector("[data-tuition-retry]");
  const alive = () => root.isConnected !== false;
  const today = () => String(todayIsoDate?.() || new Date().toISOString()).slice(0, 10);
  function message(text = "", action = null) { status.textContent = text; retry = action; retryButton.hidden = !action; }
  async function load() {
    const generation = ++listGeneration;
    const params = new URLSearchParams({ limit: "30", search: query }); if (cursor) params.set("cursor", cursor);
    message("Loading agreements…");
    try {
      const page = await api(`?${params}`);
      if (!alive() || generation !== listGeneration) return;
      const rows = page.items.length
        ? html`<ul class="tuition-list">${page.items.map((item) => rowMarkup(item, today(), e)).join("")}</ul>`
        : html`<div class="dk-empty dk-empty--compact"><p class="dk-empty__title">${query ? "No tuition agreement matches." : "No tuition agreements yet."}</p></div>`;
      const paged = previous.length || page.nextCursor;
      const pager = "dk-button dk-button--secondary dk-button--sm";
      root.querySelector("[data-tuition-list]").innerHTML = rows + html`<nav aria-label="Tuition pages" class="tuition-list__pages">
          <span><span class="dk-mono">${page.total}</span> ${page.total === 1 ? "agreement" : "agreements"}</span>
          ${paged ? html`<button type="button" class="${pager}" data-tuition-prev ${previous.length ? "" : "disabled"}>Previous</button>
          <button type="button" class="${pager}" data-tuition-next="${e(page.nextCursor || "")}" ${page.nextCursor ? "" : "disabled"}>Next</button>` : ""}
        </nav>`;
      message();
    } catch (error) { if (alive() && generation === listGeneration) message(error.message, load); }
  }
  const form = createTuitionForm(root, {
    api,
    // A new agreement opens as its own page.
    onSaved: (saved) => context.navigateCanonicalWorkspace(tuitionAgreementPath(saved.id)),
  });
  root.addEventListener("click", (event) => {
    const next = event.target.closest("[data-tuition-next]")?.dataset.tuitionNext;
    if (next) { previous.push(cursor); cursor = next; load(); }
    if (event.target.closest("[data-tuition-prev]") && previous.length) { cursor = previous.pop(); load(); }
    if (event.target.closest("[data-tuition-add]")) form.open();
    if (event.target.closest("[data-tuition-retry]") && retry) retry();
  });
  let searchTimer;
  root.querySelector("[data-tuition-search]").oninput = (event) => {
    query = event.target.value; cursor = ""; previous.length = 0; listGeneration += 1;
    clearTimeout(searchTimer); searchTimer = setTimeout(load, 180);
  };
  await load();
}

export function createTuitionLoader(root, context) {
  let mounted = false;
  return () => { if (!mounted) { mounted = true; return mountTuitionAgreements(root, context); } };
}

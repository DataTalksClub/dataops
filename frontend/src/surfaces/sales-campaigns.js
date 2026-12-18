// Sales campaigns at /sales-campaigns, the sales sibling of /campaigns
// (marketing promotion). The list is one row per campaign: the date it turns
// on, its kind and title, and what is next. /sales-campaigns/<id> is one
// campaign as a record page (core/record.js), in the same order as a marketing
// campaign: its state, the next step said once, the pipeline as a dated action
// list, the drafts linked to it (each opening in the Email queue), and its
// facts beside them. New and Edit share one dialog; Pause and Close are in the
// More menu. Data: /api/sales-campaigns (see sales-campaigns-model.js), the
// drafts from /api/email-queue, the company names from the CRM directory.
import {
  KIND_FILTERS, KIND_LABEL, MAX_CADENCE_DAYS, MAX_LEAD_TIME_MONTHS, SALES_CAMPAIGNS_PATH, STATUS_FILTERS,
  cadenceText, campaignBadges, campaignDrafts, campaignDraftsPath, campaignPath, createPayload, crmLinks, doneCount,
  filterCampaigns, formOf, monthDay, movesDates, nextLine, nextStep, normalizeDetail, patchPayload, pipelineRows,
  relativeDay, statusCounts, validateCampaign,
} from "./sales-campaigns-model.js";
import { emailPath, normalizeQueue, statusInfo } from "./email-queue-model.js";
import { apiFailure } from "./api-failure.js";
import { canOfferPath } from "../core/access.js";
import { recordLayout, recordSkeletonMarkup } from "../core/record.js";

const API = "/api/sales-campaigns";
const QUEUE_API = "/api/email-queue";
const COMPANIES_API = "/api/sponsor-crm/directory/companies";
// One page is the API's largest; "Show more" fetches the next.
const PAGE = 100;
const WRITE = (method, body) => ({ method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const list = (value) => (Array.isArray(value) ? value : []);
const enc = encodeURIComponent;

export function createSalesCampaignsSurface(context) {
  const { documentList, documentRef = globalThis.document, getActiveWorkspaceRoute, navigateCanonicalWorkspace, request, setRouteTitle, todayIsoDate, workApiUrl } = context;
  let generation = 0;
  // How the last action ended. It is shown once, on the page that action produced.
  let notice = null;

  function h(tag, className = "", ...children) {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    for (const child of children.flat(Infinity)) {
      if (child === null || child === undefined || child === false || child === "") continue;
      node.append(typeof child === "object" ? child : documentRef.createTextNode(String(child)));
    }
    return node;
  }
  const when = (iso, label) => Object.assign(h("time", "", label), { dateTime: iso });
  const chip = (text) => h("span", "dk-chip", text);
  const badge = (info) => h("span", `dk-badge${info.tone ? ` dk-badge--${info.tone}` : ""}`, info.label);
  const dot = (tone) => h("span", `dk-dot dk-dot--${tone || "neutral"}`);
  const button = (kind, label, onClick, attrs = {}) => {
    const node = h("button", `dk-button${kind === "secondary" ? " dk-button--secondary" : " dk-button--primary"}`, label);
    node.type = "button";
    Object.assign(node.dataset, attrs);
    node.addEventListener("click", onClick);
    return node;
  };

  // An in-app link: plain clicks navigate in place, modified clicks keep the
  // browser default (new tab).
  function link(className, href, ...children) {
    const anchor = h("a", className, ...children);
    anchor.href = href;
    anchor.addEventListener("click", (event) => {
      if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      const url = new URL(href, "http://portal.local");
      navigateCanonicalWorkspace(url.pathname, Object.fromEntries(url.searchParams));
    });
    return anchor;
  }

  function callout(tone, text, ...actions) {
    const node = h("div", `dk-callout dk-callout--${tone}`, h("div", "dk-callout__body", text));
    if (tone === "danger" || tone === "warning") node.setAttribute("role", "alert");
    if (actions.filter(Boolean).length) node.append(h("div", "dk-callout__actions", ...actions));
    return node;
  }

  /** Run one mutation. A 409 means the campaign changed since it was opened. */
  async function post(path, body, what) {
    try {
      return { detail: normalizeDetail(await request(workApiUrl(path), WRITE("POST", body))) };
    } catch (caught) {
      const failure = apiFailure(caught, `Could not ${what}.`);
      return { error: failure.status === 409 ? "This campaign changed while it was open. The latest version is shown: check it and try again." : failure.message };
    }
  }

  // ── List ───────────────────────────────────────────────────────────────
  function readFilters(query) {
    const status = query.get("status") || "";
    const kind = query.get("kind") || "";
    return {
      status: STATUS_FILTERS.some(([key]) => key === status) ? status : "active",
      kind: KIND_FILTERS.some(([key]) => key === kind) ? kind : "",
      query: (query.get("q") || "").trim(),
    };
  }
  // The default view has one address, so its defaults stay out of the URL.
  const listParams = (filters) => ({
    ...(filters.status !== "active" ? { status: filters.status } : {}),
    ...(filters.kind ? { kind: filters.kind } : {}),
    ...(filters.query ? { q: filters.query } : {}),
  });
  const setFilter = (filters, patch) => navigateCanonicalWorkspace(SALES_CAMPAIGNS_PATH, listParams({ ...filters, ...patch }));

  function toolbar(filters, counts) {
    const tabs = h("div", "dk-tabs");
    tabs.setAttribute("role", "radiogroup");
    tabs.setAttribute("aria-label", "Show campaigns");
    for (const [value, label] of STATUS_FILTERS) {
      const count = counts?.[value];
      const tab = h("button", "dk-tab", label, count == null ? null : h("span", "dk-count", String(count)));
      tab.type = "button";
      tab.setAttribute("role", "radio");
      tab.setAttribute("aria-checked", String(filters.status === value));
      tab.dataset.status = value;
      tab.addEventListener("click", () => setFilter(filters, { status: value }));
      tabs.append(tab);
    }
    const kinds = h("select", "dk-select");
    kinds.setAttribute("aria-label", "Kind of campaign");
    for (const [value, label] of KIND_FILTERS) kinds.append(Object.assign(h("option", "", label), { value }));
    kinds.value = filters.kind;
    kinds.addEventListener("change", () => setFilter(filters, { kind: kinds.value }));
    const search = h("input", "dk-input sc-search");
    search.type = "search";
    search.placeholder = "Search campaigns";
    search.setAttribute("aria-label", "Search campaigns");
    search.value = filters.query;
    // Enter, the change that follows it, and the change the browser fires when
    // the input leaves the page are one search, not three.
    let sent = false;
    const submit = () => {
      const q = search.value.trim();
      if (sent || q === filters.query) return;
      sent = true;
      setFilter(filters, { query: q });
    };
    search.addEventListener("change", submit);
    search.addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); submit(); } });
    return h("div", "dk-toolbar sc-toolbar", tabs, h("div", "dk-toolbar__end", kinds, search));
  }

  function row(detail, today) {
    const { campaign: c } = detail;
    const date = c.nextActionDate || detail.relevantDate || "";
    const next = nextLine(detail, today);
    const anchor = link("sc-row", campaignPath(c.id),
      h("span", "sc-row__when", when(date, monthDay(date, today)), h("span", "sc-row__rel", relativeDay(date, today))),
      h("span", "sc-row__name",
        h("span", "sc-row__title", c.title),
        h("span", "sc-row__meta",
          chip(KIND_LABEL[c.kind]),
          c.kind === "dated" && c.milestoneDate ? h("span", "", `Milestone ${monthDay(c.milestoneDate, today)}`) : null,
          c.kind === "evergreen" ? h("span", "", cadenceText(c.cadenceDays)) : null,
          ...c.tags.map(chip))),
      h("span", "sc-row__next", dot(next.tone), next.text));
    anchor.dataset.campaignId = c.id;
    return anchor;
  }

  async function renderList(surface, query, mine) {
    setRouteTitle("Sales campaigns");
    const filters = readFilters(query);
    const subtitle = h("p", "dk-page-header__subtitle", "Loading…");
    const header = h("header", "dk-page-header",
      h("div", "dk-page-header__main", h("h1", "dk-page-header__title", "Sales campaigns"), subtitle),
      h("div", "dk-page-header__actions", button("primary", "New campaign", () => openDialog(editDialog(null)))));
    // How the action that led here ended, if one did: it stays above the page.
    const banner = notice ? callout(notice.tone, notice.text) : null;
    notice = null;
    surface.append(...(banner ? [banner] : []), h("p", "sc-note", "Loading campaigns…"));
    // A newer render can begin while this one swaps its canvas in (an event
    // fired by the removal). The newest one owns the canvas.
    const own = () => { if (documentList.firstElementChild !== surface) documentList.replaceChildren(surface); };
    let details = [];
    let nextCursor = null;
    let more = false;

    const paint = () => {
      const today = todayIsoDate();
      const counts = statusCounts(details);
      const overdue = details.filter((d) => d.campaign.status === "active" && nextLine(d, today).tone === "danger").length;
      subtitle.textContent = `${counts.active} active${overdue ? ` · ${overdue} overdue` : ""}`;
      const rows = filterCampaigns(details, filters);
      // Soonest first, so what is overdue leads and what is far off trails.
      rows.sort((a, b) => (a.campaign.nextActionDate || "9999").localeCompare(b.campaign.nextActionDate || "9999")
        || a.campaign.title.localeCompare(b.campaign.title));
      const body = h("div", "sc-body");

      if (!rows.length) {
        const fresh = !details.length && filters.status === "active" && !filters.kind && !filters.query;
        body.append(h("div", "dk-empty", h("p", "dk-empty__title", fresh ? "No sales campaigns yet" : "No campaigns here"),
          h("p", "dk-empty__desc", fresh
            ? "Create one for a dated push, such as finding sponsors for a course, or one that comes round on a cadence."
            : "Nothing matches these filters.")));
      } else {
        const table = h("div", "sc-list", h("div", "sc-head", h("span", "", "Next"), h("span", "", "Campaign"), h("span", "", "What is next")));
        for (const detail of rows) table.append(row(detail, today));
        body.append(table);
        if (more) body.append(button("secondary", "Show more", loadMore, { action: "show-more" }));
      }
      surface.replaceChildren(header, ...(banner ? [banner] : []), toolbar(filters, counts), body);
    };
    const loadMore = async () => {
      try {
        const page = await request(workApiUrl(API, { limit: String(PAGE), cursor: nextCursor }));
        if (mine !== generation) return;
        details = [...details, ...list(page?.items).map(normalizeDetail)];
        nextCursor = page?.nextCursor ?? null;
        more = !page?.complete && nextCursor != null;
      } catch (caught) {
        if (mine !== generation) return;
        own();
        surface.append(callout("warning", apiFailure(caught, "The rest of the list did not load.").message, button("secondary", "Retry", loadMore)));
        return;
      }
      paint();
    };
    try {
      const page = await request(workApiUrl(API, { limit: String(PAGE) }));
      if (mine !== generation) return;
      details = list(page?.items).map(normalizeDetail);
      nextCursor = page?.nextCursor ?? null;
      more = !page?.complete && nextCursor != null;
    } catch (caught) {
      if (mine !== generation) return;
      const failure = apiFailure(caught, "Sales campaigns did not load.");
      subtitle.textContent = "The campaigns did not load.";
      own();
      surface.replaceChildren(header, ...(banner ? [banner] : []), callout("danger", failure.message, button("secondary", "Retry", () => void renderSalesCampaignsSurface())));
      return;
    }
    own();
    paint();
  }

  // ── Detail ─────────────────────────────────────────────────────────────
  const BACK = { label: "Sales campaigns", href: SALES_CAMPAIGNS_PATH };
  const part = (name, options) => recordLayout[name]({ document: documentRef, ...options });
  // A link by its name; plain text for an account that cannot open where it leads.
  const named = (item) => (canOfferPath(item.href) ? Object.assign(h("a", "sc-link", item.label), { href: item.href }) : h("span", "", item.label));

  function detailHead(detail, today) {
    const { campaign: c } = detail;
    const company = crmLinks(c).find((item) => item.href.startsWith("/sponsors/companies/"));
    const facts = c.kind === "dated"
      ? [`Milestone ${monthDay(c.milestoneDate, today, { weekday: true })}`, relativeDay(c.milestoneDate, today)]
      : [cadenceText(c.cadenceDays)];
    return part("head", {
      back: BACK,
      context: [`${KIND_LABEL[c.kind]} campaign`, ...(company ? [" · ", named(company)] : [])],
      title: c.title,
      status: campaignBadges(detail, today),
      facts,
      secondary: [{ label: "Edit", attrs: { "data-action": "edit" }, onClick: () => openDialog(editDialog(c)) }],
      more: [
        c.status === "active" ? { label: "Pause campaign", attrs: { "data-action": "pause" }, onClick: () => void setStatus(c, "paused") } : null,
        c.status !== "closed" ? { label: "Close campaign", danger: true, attrs: { "data-action": "close" }, onClick: () => openDialog(closeDialog(c)) } : null,
      ].filter(Boolean),
    });
  }

  // The one step the campaign waits on, with the control that goes with it.
  function nextBand(detail, today) {
    const { campaign: c } = detail;
    const step = nextStep(detail, today);
    const actions = {
      advance: { label: "Round done, next", variant: "primary", attrs: { "data-action": "advance" }, onClick: () => void move(c, null) },
      "step-done": { label: "Step done, next", variant: "primary", attrs: { "data-action": "step-done" }, onClick: () => void move(c, step.to) },
      resume: { label: "Resume", attrs: { "data-action": "resume" }, onClick: () => void setStatus(c, "active") },
      reopen: { label: "Reopen", attrs: { "data-action": "reopen" }, onClick: () => void setStatus(c, "active") },
    };
    return part("next", { text: step.text, meta: step.meta, idle: step.idle, action: actions[step.action] || null });
  }

  // What describes the campaign. The head has its state, milestone and cadence; the band has its next step.
  function details(detail, today) {
    const { campaign: c } = detail;
    const lead = c.kind !== "dated" ? "" : `${c.leadTimeMonths === 1 ? "A month" : `${c.leadTimeMonths} months`} before the milestone`;
    const crm = crmLinks(c).filter((item) => !item.href.startsWith("/sponsors/companies/"));
    const rows = [
      ["Lead time", lead],
      ["Last round", c.lastAdvancedAt ? monthDay(c.lastAdvancedAt.slice(0, 10), today, { weekday: true }) : ""],
      ["CRM", crm.length ? h("span", "sc-links", ...crm.map(named)) : ""],
      ["Tags", c.tags.join(", ")],
      ["Notes", c.description ? h("span", "sc-notes", c.description) : ""],
    ].filter(([, value]) => value);
    return rows.length ? part("section", { title: "Details", body: recordLayout.facts(rows, { document: documentRef }) }) : null;
  }

  function pipeline(detail, today) {
    const { campaign: c } = detail;
    const rows = pipelineRows(detail, today);
    const step = nextStep(detail, today);
    // A lone step that is the next one is what the band above already says.
    if (!step.idle && rows.length === 1 && rows[0].step === "next") return null;
    const steps = h("ol", "sc-steps");
    for (const m of rows) {
      // "Start here" moves the pointer onto a later step, or back onto a done one.
      // It sits on every row but one, so it stays quiet: the step, not its button, is the content.
      // The step right after the next one is reached with the band's own button.
      const jump = c.status === "active" && m.step !== "next" && m.date !== step.to
        ? button("secondary", m.step === "done" ? "Do again" : "Start here", () => void move(c, m.date), { action: "reschedule" }) : null;
      if (jump) jump.classList.add("dk-button--sm");
      const li = h("li", `sc-step sc-step--${m.late ? "late" : m.step}`,
        when(m.date, monthDay(m.date, today)),
        h("span", "sc-step__main",
          h("span", "sc-step__title", m.label),
          m.step === "done" ? badge({ tone: "success", label: "Done" }) : m.step === "next" && c.status !== "closed" ? badge({ tone: "info", label: "Up next" }) : null,
          m.step === "later" ? h("span", "sc-step__rel", relativeDay(m.date, today)) : null),
        jump);
      li.dataset.step = m.key;
      steps.append(li);
    }
    const none = h("div", "dk-empty dk-empty--compact", h("p", "dk-empty__title", "No steps yet"),
      h("p", "dk-empty__desc", "The steps follow from the campaign's dates."));
    return part("section", {
      title: "Pipeline",
      meta: rows.length ? `${doneCount(rows)} of ${rows.length} done` : "",
      body: rows.length ? steps : none,
    });
  }

  // The queue's emails for a campaign. The read needs only the campaign's id,
  // so it starts with the campaign itself; a failure is a note in the section.
  const readDrafts = (id) => request(workApiUrl(QUEUE_API, { campaignId: id })).then(
    (result) => ({ items: normalizeQueue(result).items, problem: "" }),
    (caught) => ({ items: [], problem: apiFailure(caught, "The email queue did not load.").message }),
  );

  function drafts(campaign, { items, problem }) {
    const linked = campaignDrafts(campaign, items);
    let body;
    if (problem) {
      const retry = button("secondary", "Retry", () => void renderSalesCampaignsSurface());
      body = callout("warning", `${problem} Linked drafts cannot be checked right now.`, retry);
    } else if (!linked.length) {
      body = h("div", "dk-empty dk-empty--compact", h("p", "dk-empty__title", "No linked drafts"),
        h("p", "dk-empty__desc", "Emails queued for this campaign are reviewed and approved in the Email queue."));
    } else {
      body = h("ul", "sc-drafts");
      for (const d of linked) {
        body.append(h("li", "", link("sc-draft", emailPath(d.id),
          h("span", "sc-draft__subject", d.missing ? "Linked draft" : d.subject || "(no subject)"),
          d.missing ? h("span", "sc-step__rel", "not in the queue") : badge(statusInfo(d.status)),
          !d.missing && d.sendDate ? when(d.sendDate, monthDay(d.sendDate, todayIsoDate())) : null)));
      }
    }
    // The one way into the queue for this campaign, whatever the section shows.
    const queue = named({ label: "Open in the Email queue", href: campaignDraftsPath(campaign.id) });
    return part("section", { title: "Email drafts", actions: [queue], body });
  }

  // One loading state, shaped like the record that will replace it.
  function loadingState() {
    const pending = h("div", "sc-pending");
    pending.innerHTML = recordSkeletonMarkup("Loading campaign");
    return [part("head", { back: BACK, context: ["Sales campaign"] }), h("p", "sc-note", "Loading campaign…"), pending];
  }

  // Not found or failed: which campaign, why, and the way back or Retry.
  function problemState(failure) {
    const missing = failure.status === 404;
    const retry = missing ? null : button("secondary", "Retry", () => void renderSalesCampaignsSurface());
    const text = missing ? "No sales campaign has this address. It may have been removed, or the link is incomplete." : failure.message;
    return part("record", {
      head: part("head", { back: BACK, context: ["Sales campaign"], title: missing ? "Campaign not found" : "Campaign did not load" }),
      main: [callout(missing ? "warning" : "danger", text, retry)],
    });
  }

  async function renderDetail(surface, id, mine) {
    const pending = notice;
    notice = null;
    surface.append(...loadingState());
    // As on the list: the newest render owns the canvas.
    const own = () => { if (documentList.firstElementChild !== surface) documentList.replaceChildren(surface); };
    const draftsRead = readDrafts(id);
    let detail;
    try {
      detail = normalizeDetail(await request(workApiUrl(`${API}/${enc(id)}`)));
    } catch (caught) {
      if (mine !== generation) return;
      own();
      surface.replaceChildren(problemState(apiFailure(caught, "This campaign did not load.")));
      return;
    }
    const queued = await draftsRead;
    if (mine !== generation) return;
    const { campaign: c } = detail;
    own();
    const today = todayIsoDate();
    setRouteTitle(c.title);
    const facts = details(detail, today);
    surface.replaceChildren(
      ...(pending ? [callout(pending.tone, pending.text)] : []),
      part("record", {
        className: "sc-record",
        head: detailHead(detail, today),
        next: nextBand(detail, today),
        aside: facts ? [facts] : [],
        main: [pipeline(detail, today), drafts(c, queued)],
      }));
  }

  /** Pause, resume, close or reopen: the campaign's state changes and the page says so. */
  async function setStatus(campaign, status) {
    const said = { paused: "Campaign paused.", closed: "Campaign closed.", active: campaign.status === "closed" ? "Campaign reopened." : "Campaign resumed." };
    try {
      await request(workApiUrl(`${API}/${enc(campaign.id)}`), WRITE("PATCH", { version: campaign.version, status }));
      notice = { tone: "success", text: said[status] };
    } catch (caught) {
      const failure = apiFailure(caught, "The campaign was not changed.");
      notice = { tone: "danger", text: failure.status === 409 ? "This campaign changed while it was open. The latest version is shown: check it and try again." : failure.message };
    }
    await renderSalesCampaignsSurface();
  }

  // Closing ends the campaign's steps, so it asks first.
  function closeDialog(campaign) {
    const dialog = h("dialog", "dk-dialog sc-dialog");
    dialog.setAttribute("aria-labelledby", "sc-close-title");
    const cancel = button("secondary", "Cancel", () => dialog.close());
    const confirm = h("button", "dk-button dk-button--danger", "Close campaign");
    confirm.type = "button";
    confirm.dataset.action = "confirm-close";
    confirm.addEventListener("click", () => { dialog.close(); void setStatus(campaign, "closed"); });
    dialog.addEventListener("close", () => dialog.remove());
    dialog.append(
      h("div", "dk-dialog__head", Object.assign(h("h2", "", "Close this campaign?"), { id: "sc-close-title" })),
      h("div", "dk-dialog__body", h("p", "", `"${campaign.title}" leaves the active list and nothing more is due on it. Its pipeline and drafts stay, and it can be reopened.`)),
      h("div", "dk-dialog__foot", cancel, confirm));
    return dialog;
  }

  /** Move the pointer: onto a given step, or (no date) an evergreen campaign on to its next round. */
  async function move(campaign, date) {
    const path = `${API}/${enc(campaign.id)}/${date ? "reschedule" : "advance"}`;
    const result = await post(path, date ? { version: campaign.version, date } : { version: campaign.version }, date ? "move the campaign" : "move to the next round");
    const next = result.detail?.campaign?.nextActionDate;
    notice = result.error ? { tone: "danger", text: result.error }
      : { tone: "success", text: date ? "The campaign now continues from this step." : `Round done. The next one is due ${monthDay(next, todayIsoDate(), { weekday: true })}.` };
    await renderSalesCampaignsSurface();
  }

  // ── New and Edit ───────────────────────────────────────────────────────
  const openDialog = (node) => { documentList.append(node); node.showModal(); };

  /** Active companies for the picker, with the campaign's own company first when it is not among them. */
  async function companyOptions(current) {
    const name = (company) => company?.displayName || company?.name || company?.domain || company?.id;
    const page = await request(workApiUrl(COMPANIES_API, { limit: "50", active: "true" }));
    const options = list(page?.items).filter((company) => company?.id).map((company) => ({ id: company.id, name: name(company) }));
    if (current && !options.some((option) => option.id === current)) {
      try {
        options.unshift({ id: current, name: name(await request(workApiUrl(`${COMPANIES_API}/${enc(current)}`))) || current });
      } catch {
        options.unshift({ id: current, name: current });
      }
    }
    return options;
  }

  function editDialog(campaign) {
    const isNew = !campaign;
    const start = formOf(campaign);
    const dialog = h("dialog", "dk-dialog sc-dialog");
    dialog.setAttribute("aria-labelledby", "sc-dialog-title");
    const control = (tag, name, value, attrs = {}) => Object.assign(h(tag, "dk-input"), { name, value }, attrs);
    const field = (label, control, note) => h("label", "sc-field", h("span", "dk-label", label), control, note ? h("span", "sc-field__note", note) : null);

    const title = control("input", "title", start.title, { required: true, maxLength: "300" });
    const kind = h("select", "dk-select");
    const KINDS = [["dated", "Dated: counts back from a date"], ["evergreen", "Evergreen: comes round on a cadence"]];
    for (const [value, label] of KINDS) kind.append(Object.assign(h("option", "", label), { value }));
    kind.value = start.kind;
    // The backend fixes the kind at creation.
    kind.disabled = !isNew;
    const milestone = control("input", "milestoneDate", start.milestoneDate, { type: "date" });
    const lead = control("input", "leadTimeMonths", start.leadTimeMonths, { type: "number", min: "0", max: String(MAX_LEAD_TIME_MONTHS), step: "1" });
    const leadNote = h("span", "sc-field__note");
    const cadence = control("input", "cadenceDays", start.cadenceDays, { type: "number", min: "1", max: String(MAX_CADENCE_DAYS), step: "1" });
    const cadenceNote = h("span", "sc-field__note");
    const nextDate = control("input", "nextActionDate", start.nextActionDate, { type: "date" });
    const nextAction = control("input", "nextAction", start.nextAction, { maxLength: "500", placeholder: "What happens on that date" });
    const status = h("select", "dk-select");
    for (const [value, label] of [["active", "Active"], ["paused", "Paused"], ["closed", "Closed"]]) status.append(Object.assign(h("option", "", label), { value }));
    status.value = start.status;
    const company = h("select", "dk-select");
    company.append(Object.assign(h("option", "", "None"), { value: "" }));
    if (start.organizationId) company.append(Object.assign(h("option", "", "Loading company…"), { value: start.organizationId }));
    company.value = start.organizationId;
    const companyNote = h("span", "sc-field__note");
    const tags = control("input", "tags", start.tags, { placeholder: "sponsors, course" });
    const description = Object.assign(h("textarea", "dk-textarea"), { name: "description", rows: "4", value: start.description });

    const datedFields = [field("Milestone date", milestone), field("Lead time (months)", lead, leadNote)];
    const evergreenFields = [
      field("Cadence (days)", cadence, cadenceNote), field("Next round", nextDate),
      field("Next step", nextAction, "Shown with the date, on the list and here."),
    ];
    const datedBlock = h("div", "sc-fields", ...datedFields);
    const evergreenBlock = h("div", "sc-fields", ...evergreenFields);
    const restart = h("p", "sc-field__warn");
    restart.setAttribute("role", "status");
    const read = () => ({
      title: title.value, kind: kind.value, milestoneDate: milestone.value, leadTimeMonths: lead.value, cadenceDays: cadence.value,
      nextActionDate: nextDate.value, nextAction: nextAction.value, status: status.value, description: description.value,
      tags: tags.value, organizationId: company.value,
    });
    const sync = () => {
      const values = read();
      const dated = values.kind === "dated";
      datedBlock.hidden = !dated;
      evergreenBlock.hidden = dated;
      const months = Number(values.leadTimeMonths);
      leadNote.textContent = months >= 0 ? `Outreach starts ${months === 1 ? "a month" : `${values.leadTimeMonths} months`} before the milestone.` : "";
      cadenceNote.textContent = Number(values.cadenceDays) >= 1 ? cadenceText(Number(values.cadenceDays)) : "";
      restart.hidden = isNew || !movesDates(campaign, values);
    };
    for (const input of [kind, lead, cadence, milestone]) input.addEventListener("input", sync);
    sync();

    const error = h("p", "dk-field-error");
    error.hidden = true;
    error.setAttribute("role", "alert");
    const fail = (message, control) => {
      error.textContent = message;
      error.hidden = false;
      control?.focus();
    };
    // The control a message is about, so focus lands where the fix is.
    const firstControl = (problem) => [[title, "title"], [milestone, "counts back"], [lead, "lead time"], [cadence, "cadence"], [nextDate, "next round"]]
      .find(([, words]) => problem.includes(words))?.[0] || title;
    const submit = h("button", "dk-button dk-button--primary", isNew ? "Create campaign" : "Save");
    submit.type = "submit";
    const cancel = h("button", "dk-button dk-button--secondary", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => dialog.remove());

    restart.textContent = "Moving the date restarts the pipeline from its first step.";
    // The form says what is missing beside the field, not in a browser bubble.
    const node = Object.assign(h("form", "sc-form",

      h("div", "dk-dialog__head", Object.assign(h("h2", "", isNew ? "New sales campaign" : "Edit campaign"), { id: "sc-dialog-title" })),
      h("div", "dk-dialog__body",
        field("Title", title), field("Kind", kind), datedBlock, evergreenBlock, restart,
        // An existing campaign is paused, closed and reopened from its page, not from this form.
        isNew ? field("Status", status) : null, field("Company in CRM", company, companyNote),
        field("Tags", tags, "Separate tags with commas."), field("Notes", description), error),
      h("div", "dk-dialog__foot", cancel, submit)), { noValidate: true });
    node.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = read();
      const problem = validateCampaign(values);
      if (problem) { fail(problem, firstControl(problem)); return; }
      submit.disabled = true;
      error.hidden = true;
      try {
        const path = isNew ? API : `${API}/${enc(campaign.id)}`;
        const body = isNew ? createPayload(values) : patchPayload(campaign, values);
        const detail = normalizeDetail(await request(workApiUrl(path), WRITE(isNew ? "POST" : "PATCH", body)));
        dialog.close();
        if (isNew) {
          notice = { tone: "success", text: "Campaign created." };
          navigateCanonicalWorkspace(campaignPath(detail.campaign.id));
        } else {
          notice = { tone: "success", text: "Changes saved." };
          void renderSalesCampaignsSurface();
        }
      } catch (caught) {
        const failure = apiFailure(caught, "The campaign was not saved.");
        fail(failure.status === 409 ? "This campaign changed while it was open. Close this window to see the latest version, then edit it again." : failure.message);
      } finally {
        submit.disabled = false;
      }
    });

    dialog.append(node);

    // The company picker fills in from the CRM; until then it offers what the campaign already has.
    companyOptions(start.organizationId).then((options) => {
      if (!dialog.isConnected) return;
      const keep = company.value;
      company.replaceChildren(Object.assign(h("option", "", "None"), { value: "" }), ...options.map((option) => Object.assign(h("option", "", option.name), { value: option.id })));
      company.value = keep;
      if (!options.length) companyNote.textContent = "The CRM has no companies to link yet.";
    }, () => {
      if (!dialog.isConnected) return;
      company.disabled = !start.organizationId;
      companyNote.textContent = start.organizationId
        ? "The CRM did not load, so the company cannot be changed here."
        : "The CRM did not load, so no company can be linked right now.";
    });
    return dialog;
  }

  async function renderSalesCampaignsSurface() {
    const mine = ++generation;
    const query = getActiveWorkspaceRoute?.()?.params || new URLSearchParams();
    documentList.replaceChildren(h("section", "dk-stack sc-surface"));
    const surface = documentList.firstElementChild;
    const id = query.get("campaignId") || "";
    if (id) await renderDetail(surface, id, mine);
    else await renderList(surface, query, mine);
  }

  return { renderSalesCampaignsSurface };
}

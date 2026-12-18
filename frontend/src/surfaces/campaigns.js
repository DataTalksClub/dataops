// Campaigns at /campaigns: one row per campaign with how much of its playbook
// is planned and what has to start next. Current (/campaigns) is sorted by how
// soon the next missing playbook post is due; Archive (/campaigns?scope=archive)
// pages through past campaigns. /campaigns/<key> is one campaign as a record
// page (core/record.js): its state, the next step said once, its posts, each
// linking to the review desk at /content?post=<id>, and the playbook checklist
// as a closed row.
//
// Data: GET /api/promotion/campaigns?scope&page&pageSize and
// GET /api/promotion/campaigns/<key>. Posts are created with
// POST /api/promotion/units.
import {
  PLAN_LEAD_DAYS,
  TRACK_MAX,
  TRACK_MIN,
  assessCampaign,
  campaignCards,
  campaignName,
  campaignNext,
  campaignState,
  channelLabel,
  channelMarks,
  channelsLine,
  countsLine,
  deliveryLine,
  diffDays,
  firstLine,
  fullDay,
  kindLabel,
  monthDay,
  nextLine,
  planSteps,
  plural,
  relativeDay,
  runLine,
  scheduleAuthorityLabel,
  stageLabel,
  trackPercent,
  trackSlots,
  unitStatus,
} from "./campaigns-model.js";
import { apiFailure } from "./api-failure.js";
import { createDisclosureMemory, recordLayout, recordSkeletonMarkup } from "../core/record.js";

export const ARCHIVE_PAGE_SIZE = 20;
// Current is one page (the API's largest): upcoming campaigns are few.
const CURRENT_PAGE_SIZE = 100;

const NEW_POST_CHANNELS = [
  "alexey-social", "dtc-social", "alexey-x", "alexey-linkedin", "dtc-x", "dtc-linkedin",
  "dtc-newsletter", "alexey-substack", "dtc-slack", "telegram", "youtube-community", "email", "alexey-shorts", "dtc-shorts",
];

export const campaignPath = (key) => `/campaigns/${encodeURIComponent(key)}`;

export function createCampaignsSurface(context) {
  const {
    documentList,
    documentRef = globalThis.document,
    getActiveWorkspaceRoute,
    navigateCanonicalWorkspace,
    request,
    setRouteTitle,
    todayIsoDate,
    workApiUrl,
  } = context;
  let generation = 0;
  // Which closed rows a person opened, per campaign, kept across rerenders.
  const disclosures = createDisclosureMemory();

  function h(tag, className = "", ...children) {
    const node = documentRef.createElement(tag);
    if (className) node.className = className;
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false || child === "") continue;
      node.append(typeof child === "object" ? child : documentRef.createTextNode(String(child)));
    }
    return node;
  }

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

  // A link to a Card names a dialog: the application's link handler opens it
  // over this campaign, so the click is not taken here.
  const dialogLink = (href, ...children) => Object.assign(h("a", "", ...children), { href });

  const dot = (tone) => h("span", `dk-dot dk-dot--${tone}`);
  const badge = (status) => {
    const node = h("span", `dk-badge${status.tone ? ` dk-badge--${status.tone}` : ""}`, status.label);
    if (status.lifecycle) node.title = [`${status.lifecycle} · partly delivered`, status.blocker].filter(Boolean).join(": ");
    else if (status.title) node.title = status.title;
    return node;
  };
  const marks = (channel) => {
    const node = h("span", "cg-plat", ...channelMarks(channel).map((mark) => h("span", "", mark)));
    node.title = channelLabel(channel);
    return node;
  };
  const postHref = (unit) => `/content?post=${encodeURIComponent(unit.id)}`;
  const today = () => todayIsoDate();

  // ── Overview ────────────────────────────────────────────────────────────
  function track(row) {
    const node = h("div", "cg-track");
    node.setAttribute("aria-hidden", "true");
    const span = (className, from, to) => {
      const bar = h("div", className);
      bar.style.left = `${trackPercent(from)}%`;
      bar.style.width = `${trackPercent(to) - trackPercent(from)}%`;
      return bar;
    };
    node.append(h("div", "cg-base"), span("cg-plan", -PLAN_LEAD_DAYS, 0));
    const { campaign } = row;
    if (!campaign.date) return node;
    if (campaign.promotion !== "not-needed" && row.late && row.daysTo >= 0) {
      const firstOffset = row.first ? Math.min(diffDays(row.first, campaign.date), 0) : 0;
      if (firstOffset > -PLAN_LEAD_DAYS) node.append(span("cg-gap", -PLAN_LEAD_DAYS, firstOffset));
    }
    const now = diffDays(today(), campaign.date);
    const at = (className, offset) => {
      const mark = h("div", className);
      mark.style.left = `${trackPercent(offset)}%`;
      return mark;
    };
    if (now >= TRACK_MIN && now <= TRACK_MAX) node.append(at("cg-now", now));
    node.append(at("cg-flag", 0));
    const { slots, early } = trackSlots(row);
    for (const slot of slots) {
      const mark = at("cg-slot", slot.offset);
      mark.append(...slot.units.slice(0, 3).map((unit) => dot(unitStatus(unit).dot)));
      node.append(mark);
    }
    if (early) node.append(h("span", "cg-early", `${early} ‹`));
    return node;
  }

  function axis() {
    const node = h("div", "cg-axis");
    node.setAttribute("aria-hidden", "true");
    for (const [offset, label] of [[-21, "3w"], [-14, "2w"], [-7, "1w"], [0, "event"]]) {
      const tick = h("span", "", label);
      tick.style.left = `${trackPercent(offset)}%`;
      node.append(tick);
    }
    return node;
  }

  function planned(row) {
    const { coverage, campaign } = row;
    if (!coverage || !coverage.expected) {
      return h("div", "cg-planned cg-dim", h("span", "", campaign.promotion === "not-needed" ? "not needed" : "no playbook"));
    }
    const fill = h("i");
    fill.style.width = `${(coverage.planned / coverage.expected) * 100}%`;
    const node = h("div", "cg-planned",
      h("span", "dk-mono", `${coverage.planned}/${coverage.expected}`),
      h("span", "cg-bar", fill),
      coverage.missed && row.daysTo >= 0 ? h("span", "cg-missed", `${coverage.missed} missed`) : null);
    node.title = `${coverage.planned} of ${coverage.expected} posts in the ${campaign.playbook?.name || "playbook"} are planned`;
    return node;
  }

  function summary(row) {
    const next = nextLine(row);
    let main;
    if (next) main = h("span", "cg-issue", dot(next.tone), next.text);
    else if (row.issues.length) main = h("span", "cg-issue", dot("danger"), row.issues[0]);
    else main = h("span", `cg-state${row.quiet === row.leadHint ? " cg-dim" : ""}`, row.quiet);
    return h("div", "cg-sum", main, h("span", "cg-meta", countsLine(row)));
  }

  function overviewRow(row) {
    const { campaign } = row;
    const name = h("span", "cg-title", campaignName(campaign));
    name.title = campaignName(campaign);
    const row_ = link("cg-row", campaignPath(campaign.key),
      h("div", "cg-when",
        h("span", "dk-mono", campaign.date ? monthDay(campaign.date) : "No date"),
        campaign.date ? h("span", "cg-rel", relativeDay(campaign.date, today())) : null,
        h("span", "cg-kind cg-kind--inline", kindLabel(campaign))),
      h("div", "cg-name", h("span", "cg-kind", kindLabel(campaign)), name),
      planned(row),
      track(row),
      summary(row));
    row_.dataset.campaignKey = campaign.key;
    return row_;
  }

  function scopeTabs(scope, totals) {
    const tabs = h("div", "dk-tabs");
    tabs.setAttribute("role", "radiogroup");
    tabs.setAttribute("aria-label", "Show");
    for (const [value, label] of [["current", "Current"], ["archive", "Archive"]]) {
      const tab = h("button", "dk-tab", label, h("span", "dk-count", String(totals[value] ?? "")));
      tab.type = "button";
      tab.setAttribute("role", "radio");
      tab.setAttribute("aria-checked", String(scope === value));
      tab.dataset.scope = value;
      tab.addEventListener("click", () => {
        if (scope !== value) navigateCanonicalWorkspace("/campaigns", value === "archive" ? { scope: "archive" } : {});
      });
      tabs.append(tab);
    }
    return h("div", "cg-tools", tabs);
  }

  function pager(page, total) {
    const pages = Math.max(1, Math.ceil(total / ARCHIVE_PAGE_SIZE));
    const from = total ? (page - 1) * ARCHIVE_PAGE_SIZE + 1 : 0;
    const to = Math.min(total, page * ARCHIVE_PAGE_SIZE);
    const go = (target) => navigateCanonicalWorkspace("/campaigns", { scope: "archive", ...(target > 1 ? { page: String(target) } : {}) });
    const button = (label, target, disabled) => {
      const node = h("button", "dk-button dk-button--secondary dk-button--sm", label);
      node.type = "button";
      node.disabled = disabled;
      node.addEventListener("click", () => go(target));
      return node;
    };
    const footer = h("nav", "dk-table-footer cg-pager",
      h("span", "cg-pager__range", `${from}–${to} of ${total}`),
      button("Previous", page - 1, page <= 1),
      button("Next", page + 1, page >= pages));
    footer.setAttribute("aria-label", "Archive pages");
    return footer;
  }

  async function renderOverview(surface, query, mine) {
    const scope = query.get("scope") === "archive" ? "archive" : "current";
    const page = Math.max(1, Number.parseInt(query.get("page") || "1", 10) || 1);
    setRouteTitle("Campaigns");
    const header = h("header", "dk-page-header", h("div", "dk-page-header__main", h("h1", "dk-page-header__title", "Campaigns")));
    const body = h("div", "dk-stack cg-body", h("p", "cg-loading", "Loading campaigns…"));
    surface.append(header, body);

    let result;
    try {
      result = await request(workApiUrl("/api/promotion/campaigns", {
        scope,
        page: String(scope === "archive" ? page : 1),
        pageSize: String(scope === "archive" ? ARCHIVE_PAGE_SIZE : CURRENT_PAGE_SIZE),
      }));
    } catch (caught) {
      if (mine !== generation) return;
      body.replaceChildren(errorCallout(caught, "Campaigns are unavailable"));
      return;
    }
    if (mine !== generation) return;
    // The API orders the rows: Current by when the next missing playbook
    // post is due, Archive newest first.
    const totals = { current: result?.counts?.current ?? 0, archive: result?.counts?.archive ?? 0 };
    const rows = (result?.campaigns || []).map((campaign) => assessCampaign(campaign, today()));

    body.replaceChildren(scopeTabs(scope, totals));
    if (!rows.length) {
      body.append(h("div", "dk-empty",
        h("p", "dk-empty__title", scope === "archive" ? "No past campaigns" : "No upcoming campaigns"),
        h("p", "dk-empty__desc", scope === "archive" ? "Campaigns move here once their date has passed." : "Campaigns appear here when an event Card or a launch gets a date.")));
      return;
    }
    const head = h("div", "cg-head", h("span", "", "Date"), h("span", "", "Campaign"), h("span", "", "Planned"), axis(), h("span", "", scope === "archive" ? "State" : "Next"));
    const table = h("div", "cg-list", head, ...rows.map(overviewRow));
    body.append(table);
    if (scope === "archive" && totals.archive > ARCHIVE_PAGE_SIZE) body.append(pager(page, totals.archive));
  }

  // ── Detail ──────────────────────────────────────────────────────────────
  function errorCallout(caught, fallback) {
    const callout = h("div", "dk-callout dk-callout--danger", caught?.message || fallback);
    callout.setAttribute("role", "alert");
    return callout;
  }

  const BACK = { label: "Campaigns", href: "/campaigns" };
  const part = (name, options) => recordLayout[name]({ document: documentRef, ...options });

  // The way back alone: what a campaign that is loading, missing or failed keeps.
  const bareHead = (title = "") => part("head", { back: BACK, context: ["Campaign"], title });

  function detailHead(row, addPost) {
    const { campaign } = row;
    // One control per capability: when the next step is to add a post, its button is the one.
    const adding = campaignNext(row).action === "add";
    // A link to the Card names a dialog over this campaign; its title is the campaign's own.
    const context = [kindLabel(campaign), ...campaignCards(campaign).flatMap((card) => [" · ", dialogLink(card.href, "Card")])];
    return part("head", {
      back: BACK,
      context,
      title: campaignName(campaign),
      status: campaignState(row),
      facts: campaign.date
        ? [fullDay(campaign.date, today()), relativeDay(campaign.date, today()).toLowerCase()]
        : ["No date"],
      secondary: adding ? [] : [{ label: "Add post", attrs: { "data-campaign-add": "" }, onClick: () => addPost() }],
    });
  }

  function nextBand(row, addPost) {
    const step = campaignNext(row);
    const action = step.action === "review"
      ? { label: step.label, variant: "primary", href: `/content?campaign=${encodeURIComponent(row.campaign.key)}`, attrs: { "data-campaign-review": "" } }
      : step.action === "add"
        ? { label: "Add post", variant: "primary", attrs: { "data-campaign-add": "" }, onClick: () => addPost(step.step) }
        : null;
    return part("next", { text: step.text, meta: step.meta, idle: step.idle, action });
  }

  // What describes the campaign, each fact once: the head already has its date and state.
  function details(row) {
    const { campaign } = row;
    const rows = [
      ["Channels", channelsLine(row)],
      ["Posts run", runLine(row)],
      ["Lead time", row.leadHint],
      ["Promotion", campaign.promotion === "not-needed" ? campaign.notNeededReason || "Not needed" : ""],
    ].filter(([, value]) => value);
    return rows.length ? part("section", { title: "Details", body: recordLayout.facts(rows, { document: documentRef }) }) : null;
  }

  function planDisclosure(row) {
    const { coverage, campaign } = row;
    if (!coverage || !campaign.playbook) return null;
    const byId = new Map(campaign.units.map((unit) => [unit.id, unit]));
    const items = planSteps(campaign).map((step) => {
      const unit = step.unitId ? byId.get(step.unitId) : null;
      const state = unit ? "planned" : step.state === "missed" ? "missed" : "open";
      const item = h("li", `cg-step cg-step--${state}`,
        h("span", "dk-mono cg-pwhen", monthDay(step.date)),
        h("span", "cg-sstage", stageLabel(step)),
        h("span", "cg-sch", channelLabel(step.channel)),
        unit
          ? link("cg-slink", postHref(unit), badge(unitStatus(unit)))
          : h("span", `dk-badge${state === "missed" ? " dk-badge--danger" : ""}`, state === "missed" ? "Missed" : "Missing"));
      item.dataset.step = step.key;
      return item;
    });
    // Counts first: on a phone the row is cut at its end, and the name is the part to lose.
    const meta = [`${coverage.planned} of ${coverage.expected} planned`, coverage.missed ? `${coverage.missed} missed` : "", campaign.playbook.name];
    return part("disclosure", {
      title: "Playbook",
      meta: meta.filter(Boolean).join(" · "),
      open: disclosures.isOpen(campaign.key, "playbook"),
      onToggle: (open) => disclosures.set(campaign.key, "playbook", open),
      attrs: { "data-campaign-playbook": "" },
      body: h("ol", "cg-planlist", ...items),
    });
  }

  function postsSection(row) {
    const { campaign, units } = row;
    if (!units.length) {
      return part("section", { title: "Posts", body: h("div", "dk-empty dk-empty--compact",
        h("p", "dk-empty__title", "No posts yet"),
        h("p", "dk-empty__desc", "Posts appear here as they are planned.")) });
    }
    const list = h("ol", "cg-posts");
    const eventRow = () => h("li", "cg-evrow",
      h("span", "dk-mono", campaign.date ? monthDay(campaign.date) : ""),
      h("span", "cg-flagtext", `${kindLabel(campaign)} day`));
    let placed = !campaign.date;
    for (const unit of units) {
      if (!placed && unit.plannedDate > campaign.date) {
        list.append(eventRow());
        placed = true;
      }
      const delivered = deliveryLine(unit);
      const auth = h("span", "cg-pauth", [scheduleAuthorityLabel(unit), delivered].filter(Boolean).join(" · "));
      if (delivered) auth.dataset.delivery = "partial";
      const item = h("li", "", link("cg-post", postHref(unit),
        h("span", "dk-mono cg-pwhen", `${monthDay(unit.plannedDate)}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`),
        marks(unit.channel),
        h("span", "cg-pline", firstLine(unit)),
        auth,
        badge(unitStatus(unit))));
      item.dataset.unitId = unit.id;
      list.append(item);
    }
    if (!placed) list.append(eventRow());
    const meta = [plural(units.length, "post"), row.counts.blocked ? `${row.counts.blocked} blocked` : ""].filter(Boolean).join(" · ");
    return part("section", { title: "Posts", meta, body: list });
  }

  function addPostDialog(campaign, onCreated) {
    const dialog = h("dialog", "surface-dialog dk-dialog cg-add-dialog");
    dialog.setAttribute("aria-labelledby", "cg-add-title");
    const form = h("form", "cg-add");
    const heading = h("h2", "", "Add post");
    heading.id = "cg-add-title";
    const close = h("button", "dk-icon-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close");
    close.addEventListener("click", () => dialog.close());

    const field = (label, control) => h("label", "cg-field", h("span", "dk-label", label), control);
    const channel = h("select", "dk-select", ...NEW_POST_CHANNELS.map((id) => {
      const option = h("option", "", channelLabel(id));
      option.value = id;
      return option;
    }));
    channel.name = "channel";
    const date = h("input", "dk-input");
    date.type = "date";
    date.name = "plannedDate";
    date.required = true;
    const startDate = campaign.date && campaign.date >= today() ? campaign.date : today();
    date.value = startDate;
    const time = h("input", "dk-input");
    time.type = "time";
    time.name = "plannedTime";
    const title = h("input", "dk-input");
    title.name = "title";
    title.required = true;
    title.value = `${campaignName(campaign)}: `;
    const text = h("textarea", "dk-textarea");
    text.name = "body";
    text.rows = 6;
    text.placeholder = "Post text. Leave empty to have Mira draft it.";
    const error = h("p", "dk-field-error");
    error.hidden = true;
    error.setAttribute("role", "alert");

    const submit = h("button", "dk-button dk-button--primary", "Add post");
    submit.type = "submit";
    const cancel = h("button", "dk-button dk-button--secondary", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      submit.disabled = true;
      error.hidden = true;
      try {
        await request(workApiUrl("/api/promotion/units"), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            occasionKey: campaign.key,
            channel: channel.value,
            title: title.value.trim(),
            plannedDate: date.value,
            ...(time.value ? { plannedTime: time.value } : {}),
            ...(text.value.trim() ? { body: text.value } : {}),
          }),
        });
        dialog.close();
        onCreated();
      } catch (caught) {
        error.textContent = caught?.message || "Could not add the post";
        error.hidden = false;
      } finally {
        submit.disabled = false;
      }
    });
    form.append(
      h("div", "dk-dialog__head", heading, close),
      h("div", "dk-dialog__body dk-stack",
        h("div", "cg-add__row", field("Channel", channel), field("Date", date), field("Time", time)),
        field("Title", title), field("Text", text), error),
      h("div", "dk-dialog__foot", cancel, submit));
    dialog.append(form);
    // Opened from the next step, the form starts on that playbook post.
    dialog.start = (step) => {
      channel.value = step?.channel && NEW_POST_CHANNELS.includes(step.channel) ? step.channel : NEW_POST_CHANNELS[0];
      date.value = step?.date || startDate;
      title.value = `${campaignName(campaign)}: ${step ? stageLabel(step) : ""}`;
      dialog.showModal();
    };
    return dialog;
  }

  // Not found or failed: which campaign, why, and the way back or Retry.
  function problem(surface, caught) {
    const failure = apiFailure(caught, "This campaign did not load.");
    const missing = !caught || failure.status === 404;
    const callout = h("div", `dk-callout dk-callout--${missing ? "warning" : "danger"}`,
      h("div", "dk-callout__body", missing ? "No campaign has this address. It may have been removed, or the link is incomplete." : failure.message));
    callout.setAttribute("role", "alert");
    if (!missing) {
      const retry = h("button", "dk-button dk-button--secondary", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => void renderCampaignsSurface());
      callout.append(h("div", "dk-callout__actions", retry));
    }
    surface.replaceChildren(part("record", { head: bareHead(missing ? "Campaign not found" : "Campaign did not load"), main: [callout] }));
  }

  async function renderDetail(surface, key, mine) {
    setRouteTitle("Campaigns");
    // One loading state, shaped like the record that will replace it.
    const pending = h("div", "cg-pending");
    pending.innerHTML = recordSkeletonMarkup("Loading campaign");
    surface.append(bareHead(), h("p", "cg-loading", "Loading campaign…"), pending);

    let campaign;
    try {
      campaign = (await request(workApiUrl(`/api/promotion/campaigns/${encodeURIComponent(key)}`)))?.campaign;
    } catch (caught) {
      if (mine !== generation) return;
      problem(surface, caught);
      return;
    }
    if (mine !== generation) return;
    if (!campaign) {
      problem(surface, null);
      return;
    }
    campaign.units ||= [];
    const row = assessCampaign(campaign, today());
    setRouteTitle(campaignName(campaign));

    const dialog = addPostDialog(campaign, () => void renderCampaignsSurface());
    const addPost = (step) => dialog.start(step);
    const facts = details(row);
    const plan = planDisclosure(row);
    surface.replaceChildren(part("record", {
      className: "cg-record",
      head: detailHead(row, addPost),
      next: nextBand(row, addPost),
      aside: facts ? [facts] : [],
      main: [postsSection(row), plan ? h("div", "dk-disclosures", plan) : null],
    }), dialog);
  }

  async function renderCampaignsSurface() {
    const mine = ++generation;
    const route = getActiveWorkspaceRoute?.() || { params: new URLSearchParams() };
    const query = route.params || new URLSearchParams();
    const key = query.get("campaignKey") || "";
    documentList.replaceChildren();
    const surface = h("section", "dk-stack campaigns-surface");
    documentList.append(surface);
    if (key) await renderDetail(surface, key, mine);
    else await renderOverview(surface, query, mine);
  }

  return { renderCampaignsSurface };
}

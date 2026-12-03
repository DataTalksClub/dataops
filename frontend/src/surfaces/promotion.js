// Promotion at /promotion (docs/promotion-redesign.md):
// Two tabs, each its own address. Schedule (/promotion) plots posts by day with
// campaigns as milestones, as an Agenda (default) or a Month navigator
// (?view=month); strips at the top point at the review feed and at campaigns
// with no posts. Review (/promotion?view=review) lists revised drafts, new ready
// drafts, and the units waiting on Mira after a change request (see
// reviewSections). Expanded posts and the review feed use the same unit card
// (promotion-unit-card.js): post preview in the main column; status, actions,
// notes and comments in a rail.
//
// One `view` param picks the page: none = Schedule as an agenda, "month" =
// Schedule as Month, "review" = Review. URL state on /promotion: ?campaign=<key>
// expands that milestone;
// ?day=YYYY-MM-DD[&unit=<id>] scrolls to that day and expands the post;
// ?unit=<id> alone is a unit's own link (Copy link on every card): no day
// needed, any occasion type, standalone included. The post expands in the
// agenda (or is found in Review); a unit the agenda does not list (undated,
// rejected, older than the window) is pinned above it as a card.
// ?view=month shows Month (/promotion/review cannot be used: the backend
// serves knowledge files under /content/).
import { createPageHeader } from "./operations-overview.js";
import {
  EARLIER_KEY,
  DAY_POST_LIMIT,
  buildAgenda,
  campaignKey,
  createAgendaView,
  dayKey,
  unitKey,
} from "./promotion-agenda.js";
import { reviewSections } from "./promotion-diff.js";
import { buildMonth, createMonthView } from "./promotion-month.js";
import { createTypefullySync } from "./promotion-typefully-sync.js";
import {
  createLink,
  createUnitCardRenderer,
  el,
  hasUnitCopy,
  shortDate,
} from "./promotion-unit-card.js";

export { hasUnitCopy };

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const NO_POSTS_GAP = "no-posts";

// Attribute selector value: the keys are campaign keys and unit ids.
const attr = (value) => String(value).replace(/["\\]/g, "\\$&");

export function isReadyForApproval(unit) {
  return unit?.status === "draft" && !unit?.blockedBy && hasUnitCopy(unit);
}

// The nav badge counts posts waiting on Alexey (ready drafts with copy), not
// coverage gaps: gaps are Mira's work and show inside the page.
export function promotionReviewCount(plan) {
  const ids = new Set();
  for (const occasion of plan?.occasions || []) {
    for (const unit of occasion.units || []) if (isReadyForApproval(unit)) ids.add(unit.id);
  }
  return ids.size;
}

export function createPromotionSurface(context) {
  const {
    documentList,
    documentRef = document,
    getActiveWorkspaceRoute,
    navigateCanonicalWorkspace,
    request,
    setRouteTitle,
    workApiUrl,
  } = context;
  let plan = null;
  let error = "";
  let notice = "";
  let inflight = null;
  let activeView = "schedule";
  let scheduleMode = "agenda";
  let waitingOpen = false;
  let editingUnitId = null;
  let requestingUnitId = null;
  let rejectingUnitId = null;
  let channelFilter = "";
  let gapFilter = "";
  let showNotNeeded = false;
  // Month pages freely: `month` is the page shown, `monthPlan` the /plan
  // fetched for it once the user pages away from the start month.
  let month = "";
  let monthPlan = null;
  let monthToken = 0;
  let pendingScroll = null;
  let linkedUnitId = "";
  let linkedPinned = false;
  const expanded = new Set();

  const api = (path, options = {}) =>
    request(workApiUrl(`/api/promotion${path}`), {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });

  // Sync Typefully: the header button and its quick-pick dialog (owners only).
  const typefullySync = createTypefullySync({
    documentRef,
    api: (path, options) => api(path, options),
    onLinked: async () => {
      await load();
      paint();
    },
  });

  function syncBadge() {
    const badge = documentRef.querySelector("#promotion-nav-count");
    if (!badge) return;
    const count = promotionReviewCount(plan);
    badge.hidden = count === 0;
    badge.textContent = count ? String(count) : "";
    if (count) badge.setAttribute("aria-label", `${count} posts waiting for approval`);
    else badge.removeAttribute("aria-label");
  }

  // One request in flight at a time: the startup badge refresh and the page
  // render share it, so the page never waits on a load it skipped.
  function load() {
    inflight ||= (async () => {
      try {
        plan = await api("/plan");
        error = "";
      } catch (caught) {
        error = caught?.message || "Promotion is unavailable";
      } finally {
        inflight = null;
        syncBadge();
      }
    })();
    return inflight;
  }

  async function refreshPromotionBadge() {
    await load();
    paint();
  }

  async function act(action, success) {
    try {
      const result = await action();
      const draft = result?.unit?.typefully;
      notice = result?.unit?.status === "scheduled" && draft?.draftId && draft.managedDraftId === draft.draftId
        ? `Scheduled "${result.unit.title}" in Typefully`
        : success;
      editingUnitId = null;
      requestingUnitId = null;
      rejectingUnitId = null;
    } catch (caught) {
      notice = `Could not complete: ${caught?.message || "request failed"}`;
    }
    await load();
    paint();
  }

  const approve = (unit) =>
    act(
      () => api(`/units/${encodeURIComponent(unit.id)}/approve`, { method: "POST", body: JSON.stringify({ version: unit.version }) }),
      `Approved “${unit.title}”`,
    );

  const rejectWithNote = (unit, note) =>
    act(
      () => api(`/units/${encodeURIComponent(unit.id)}/reject`, { method: "POST", body: JSON.stringify({ version: unit.version, note }) }),
      `Rejected “${unit.title}”`,
    );

  const requestChanges = (unit, body) =>
    act(
      () => api(`/units/${encodeURIComponent(unit.id)}/request-changes`, { method: "POST", body: JSON.stringify({ version: unit.version, body }) }),
      `Sent “${unit.title}” back to Mira`,
    );

  const scheduleBody = (schedule) =>
    schedule ? { plannedDate: schedule.plannedDate, plannedTime: schedule.plannedTime } : {};

  // Approve the version the PATCH produced; a copy change that auto-approves
  // (template or copy-bank origin) needs no second step.
  const saveAndApprove = (unit, title, body, schedule) =>
    act(async () => {
      const saved = (await api(`/units/${encodeURIComponent(unit.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ version: unit.version, title, body, ...scheduleBody(schedule) }),
      }))?.unit;
      if (saved?.status === "approved" || saved?.status === "scheduled") return { unit: saved };
      const version = saved?.version ?? unit.version + 1;
      return api(`/units/${encodeURIComponent(unit.id)}/approve`, { method: "POST", body: JSON.stringify({ version }) });
    }, `Saved and approved “${title || unit.title}”`);

  const saveEdit = (unit, title, body, schedule) =>
    act(
      () => api(`/units/${encodeURIComponent(unit.id)}`, {
        method: "PATCH",
        body: JSON.stringify({ version: unit.version, title, body, ...scheduleBody(schedule) }),
      }),
      `Saved “${title || unit.title}”`,
    );

  // The way out of a blocker that is no longer true. The unit keeps its
  // status; the backend queues an approved unit and schedules a
  // DataOps-managed Typefully draft from here.
  const clearBlocker = (unit) =>
    act(
      () => api(`/units/${encodeURIComponent(unit.id)}`, { method: "PATCH", body: JSON.stringify({ version: unit.version, blockedBy: null }) }),
      `Cleared the blocker on “${unit.title}”`,
    );

  const submitComment = (unit, body) =>
    act(
      () => api(`/units/${encodeURIComponent(unit.id)}/comments`, { method: "POST", body: JSON.stringify({ version: unit.version, body }) }),
      `Comment added to “${unit.title}”`,
    );

  function openCopyDialog(units, fromOccasion) {
    const dialog = documentList.querySelector("[data-promo-copy-dialog]");
    if (!dialog) return;
    dialog.replaceChildren();
    const head = el(documentRef, "div", "dk-dialog__head");
    const heading = el(
      documentRef,
      "h3",
      "dk-dialog__title",
      units.length === 1 ? `Copy “${units[0].title}”` : `Copy ${units.length} units from ${fromOccasion.title}`,
    );
    heading.id = "promo-copy-title";
    const closeBtn = el(documentRef, "button", "dk-icon-button", "×");
    closeBtn.type = "button";
    closeBtn.setAttribute("aria-label", "Close");
    closeBtn.addEventListener("click", () => dialog.close());
    head.append(heading, closeBtn);

    const form = el(documentRef, "form", "promo-copy");
    form.method = "dialog";
    const body = el(documentRef, "div", "dk-dialog__body dk-stack");
    const hint = el(
      documentRef,
      "p",
      "dk-hint",
      "Copies keep their days before the campaign. Custom copy goes back to Alexey for approval; template and copy-bank units are queued.",
    );
    const field = el(documentRef, "div");
    const label = el(documentRef, "label", "dk-label", "Copy to");
    const select = el(documentRef, "select", "dk-select");
    select.name = "target";
    for (const occasion of plan?.occasions || []) {
      if (occasion.key === fromOccasion.key) continue;
      const option = el(documentRef, "option", "", `${shortDate(occasion.date)} · ${occasion.title}`);
      option.value = occasion.key;
      select.append(option);
    }
    field.append(label, select);
    body.append(hint, field);

    const foot = el(documentRef, "div", "dk-dialog__foot");
    const cancel = el(documentRef, "button", "dk-button dk-button--secondary", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const submit = el(documentRef, "button", "dk-button dk-button--primary", "Copy");
    submit.type = "submit";
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      dialog.close();
      const target = select.value;
      const payload = { unitIds: units.map((unit) => unit.id), toOccasion: target };
      void act(() => api("/units/copy", { method: "POST", body: JSON.stringify(payload) }), `Copied ${units.length} unit${units.length === 1 ? "" : "s"}`).then(() => {
        navigateCanonicalWorkspace("/promotion", { campaign: target });
      });
    });
    foot.append(cancel, submit);
    form.append(head, body, foot);
    dialog.append(form);
    dialog.showModal?.();
  }

  const linkTo = (href, text, external = false) => createLink(documentRef, href, text, external);

  const cardActions = {
    approve,
    requestChanges,
    reject: rejectWithNote,
    saveEdit,
    saveAndApprove,
    clearBlocker,
    submitComment,
    openCopyDialog,
    navigateToCampaign(key) {
      navigateCanonicalWorkspace("/promotion", { campaign: key });
    },
    notify(message) {
      notice = message;
      paint();
    },
    repaint: () => paint(),
  };

  const cardState = {
    get editingUnitId() { return editingUnitId; },
    set editingUnitId(value) { editingUnitId = value; },
    get requestingUnitId() { return requestingUnitId; },
    set requestingUnitId(value) { requestingUnitId = value; },
    get rejectingUnitId() { return rejectingUnitId; },
    set rejectingUnitId(value) { rejectingUnitId = value; },
  };

  // A link that navigates in place; modified clicks keep the browser default.
  function routeLink(className, href, path, params = {}) {
    const link = el(documentRef, "a", className);
    link.href = href;
    link.addEventListener("click", (event) => {
      if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigateCanonicalWorkspace(path, params);
    });
    return link;
  }

  // The milestone expand: gaps, the not-needed reason, Open Card and Copy all.
  // The agenda appends the campaign's run of posts after it.
  function renderCampaignBody(occasion) {
    const body = el(documentRef, "div", "dk-stack promo-campaign");
    for (const gap of occasion.gaps || []) {
      const callout = el(documentRef, "div", `dk-callout dk-callout--${gap.severity}`, gap.message);
      callout.setAttribute("role", "status");
      body.append(callout);
    }
    if (occasion.notNeededReason) body.append(el(documentRef, "p", "dk-hint", `No promotion needed: ${occasion.notNeededReason}`));
    const tools = el(documentRef, "div", "dk-cluster promo-campaign__tools");
    if (occasion.href) tools.append(linkTo(occasion.href, occasion.cardId ? "Open Card" : "Open"));
    const live = (occasion.units || []).filter((unit) => unit.status !== "rejected");
    if (live.length > 1) {
      const copyAll = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", `Copy all ${live.length} to…`);
      copyAll.type = "button";
      copyAll.addEventListener("click", () => openCopyDialog(live, occasion));
      tools.append(copyAll);
    }
    if (tools.children.length) body.append(tools);
    if (!(occasion.units || []).length && occasion.promotion !== "not-needed") {
      body.append(el(documentRef, "p", "dk-hint", "No posts yet. Mira plans them with `dataops promotion` or a playbook."));
    }
    return body;
  }

  function toolbar(channels, reviewCount) {
    const bar = el(documentRef, "div", "dk-toolbar promo-toolbar");

    // Each tab has its own address: /promotion and /promotion?view=review.
    const tabs = el(documentRef, "nav", "dk-tabs");
    tabs.setAttribute("aria-label", "Promotion views");
    const scheduleTab = routeLink("dk-tab", "/promotion", "/promotion");
    scheduleTab.textContent = "Schedule";
    const reviewTab = routeLink("dk-tab", "/promotion?view=review", "/promotion", { view: "review" });
    reviewTab.append(documentRef.createTextNode("Review "), el(documentRef, "span", "dk-count", String(reviewCount)));
    (activeView === "review" ? reviewTab : scheduleTab).setAttribute("aria-current", "page");
    tabs.append(scheduleTab, reviewTab);
    bar.append(tabs);

    if (activeView === "schedule") {
      const modes = el(documentRef, "nav", "dk-tabs dk-tabs--sm promo-modes");
      modes.setAttribute("aria-label", "Schedule layout");
      const agendaLink = routeLink("dk-tab", "/promotion", "/promotion");
      agendaLink.textContent = "Agenda";
      agendaLink.dataset.mode = "agenda";
      const monthLink = routeLink("dk-tab", "/promotion?view=month", "/promotion", { view: "month" });
      monthLink.textContent = "Month";
      monthLink.dataset.mode = "month";
      (scheduleMode === "month" ? monthLink : agendaLink).setAttribute("aria-current", "true");
      (scheduleMode === "month" ? monthLink : agendaLink).setAttribute("aria-pressed", "true");
      modes.append(agendaLink, monthLink);
      bar.append(modes);
    }

    const channel = el(documentRef, "select", "dk-select");
    channel.setAttribute("aria-label", "Channel");
    for (const [value, label] of [["", "All channels"], ...channels.map((item) => [item.id, item.label])]) {
      const option = el(documentRef, "option", "", label);
      option.value = value;
      option.selected = channelFilter === value;
      channel.append(option);
    }
    channel.addEventListener("change", () => {
      channelFilter = channel.value;
      paint();
    });
    bar.append(channel);
    return bar;
  }

  // One line under the toolbar: work waiting on Alexey, campaigns Mira still
  // has to plan, and the not-needed toggle.
  function strips(reviewCount, noPostsCount, notNeededCount) {
    const row = el(documentRef, "div", "dk-cluster promo-strips");
    if (reviewCount) {
      const review = routeLink("promo-strip", "/promotion?view=review", "/promotion", { view: "review" });
      review.dataset.strip = "review";
      review.textContent = `${reviewCount} to review →`;
      row.append(review);
    }
    if (gapFilter) {
      const chip = el(documentRef, "span", "dk-chip promo-filter-chip");
      chip.dataset.strip = "gap-filter";
      chip.append(documentRef.createTextNode("Campaigns with no posts"));
      const remove = el(documentRef, "button", "promo-filter-chip__remove", "×");
      remove.type = "button";
      remove.setAttribute("aria-label", "Show all campaigns");
      remove.addEventListener("click", () => {
        gapFilter = "";
        paint();
      });
      chip.append(remove);
      row.append(chip);
    } else if (noPostsCount) {
      const gaps = el(documentRef, "button", "promo-strip promo-strip--warning", `${noPostsCount} campaign${noPostsCount === 1 ? " has" : "s have"} no posts`);
      gaps.type = "button";
      gaps.dataset.strip = "no-posts";
      gaps.addEventListener("click", () => {
        gapFilter = NO_POSTS_GAP;
        // The filter narrows the agenda; from Month, go there first.
        if (scheduleMode === "month") navigateCanonicalWorkspace("/promotion");
        else paint();
      });
      row.append(gaps);
    }
    if (notNeededCount) {
      const label = el(documentRef, "label", "dk-check promo-strips__toggle");
      const input = el(documentRef, "input");
      input.type = "checkbox";
      input.checked = showNotNeeded;
      input.dataset.strip = "not-needed";
      input.addEventListener("change", () => {
        showNotNeeded = input.checked;
        paint();
      });
      // A phone swaps in the short label so the strips stay on one row.
      label.append(
        input,
        el(documentRef, "span", "promo-strips__label-long", `Show campaigns without promotion (${notNeededCount})`),
        el(documentRef, "span", "promo-strips__label-short", `Show unpromoted (${notNeededCount})`),
      );
      row.append(label);
    }
    return row;
  }

  // The first and last day of a month grid, for /plan?from&to.
  function monthRange(value) {
    const weeks = buildMonth(null, value).weeks;
    return { from: weeks[0][0].date, to: weeks.at(-1)[6].date };
  }

  async function changeMonth(value) {
    month = value;
    const token = ++monthToken;
    paint();
    const { from, to } = monthRange(value);
    try {
      const fetched = await api(`/plan?from=${from}&to=${to}`);
      if (token !== monthToken) return;
      monthPlan = { month: value, plan: fetched };
    } catch (caught) {
      if (token !== monthToken) return;
      notice = `Could not load ${value}: ${caught?.message || "request failed"}`;
    }
    paint();
  }

  function toggle(key) {
    if (expanded.has(key)) expanded.delete(key);
    else expanded.add(key);
    paint();
  }

  function scheduleView(renderUnitCard) {
    if (scheduleMode === "month") {
      // load() paints as soon as the plan arrives, before the route handler
      // has picked a month: open on the plan's current month.
      if (!month) month = (plan?.window?.today || new Date().toISOString()).slice(0, 7);
      const source = monthPlan?.month === month ? monthPlan.plan : plan;
      return createMonthView(documentRef, {
        month: buildMonth(source, month, { channel: channelFilter, showNotNeeded }),
        onSelectDay: (date) => navigateCanonicalWorkspace("/promotion", { day: date }),
        onSelectUnit: (unitId, date) => navigateCanonicalWorkspace("/promotion", { day: date, unit: unitId }),
        onMonthChange: (value) => void changeMonth(value),
      });
    }
    const agenda = buildAgenda(plan, {
      channel: channelFilter,
      showNotNeeded,
      gapsOnly: gapFilter || false,
      includePast: expanded.has(EARLIER_KEY),
    });
    return createAgendaView(documentRef, { agenda, expanded, renderUnitCard, renderCampaignBody, onToggle: toggle });
  }

  function paint() {
    const surface = documentList.querySelector(".promotion-surface");
    if (!surface) return;
    const scrollY = globalThis.scrollY;
    const content = surface.querySelector("[data-promo-content]");
    content.replaceChildren();
    const status = surface.querySelector("[data-promo-status]");
    status.textContent = notice;
    typefullySync.setOwner(Boolean(plan?.viewer?.owner));
    if (error) {
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", error);
      callout.setAttribute("role", "alert");
      content.append(callout);
      return;
    }
    if (!plan) {
      content.append(el(documentRef, "p", "dk-loading", "Loading the content queue…"));
      return;
    }
    const channels = plan.channels || [];
    const renderUnitCard = createUnitCardRenderer({ documentRef, plan, viewer: plan.viewer, actions: cardActions, state: cardState });
    const markLinked = () => {
      if (!linkedUnitId) return;
      for (const card of content.querySelectorAll(`[data-unit-id="${attr(linkedUnitId)}"]`)) {
        if (card.tagName === "ARTICLE") card.className += " promo-linked";
      }
    };
    const sections = reviewSections(plan, { channel: channelFilter });
    const reviewCount = sections.revised.length + sections.fresh.length;
    content.append(toolbar(channels, reviewCount));

    if (activeView === "review") {
      const unitList = (items) => {
        const list = el(documentRef, "div", "dk-stack promo-unit-list");
        for (const { unit, occasion } of items) list.append(renderUnitCard(unit, occasion, { showOccasion: true }));
        return list;
      };
      if (!reviewCount) {
        const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
        empty.append(
          el(documentRef, "p", "dk-empty__title", "Nothing awaiting approval"),
          el(documentRef, "p", "dk-empty__desc", "All ready drafts with copy have been reviewed. The Schedule tab shows the full plan."),
        );
        content.append(empty);
      }
      for (const [key, label, items] of [["revised", "Revised", sections.revised], ["fresh", "New drafts", sections.fresh]]) {
        if (!items.length) continue;
        const group = el(documentRef, "section", "dk-stack dk-stack--tight promo-review-section");
        group.dataset.reviewSection = key;
        group.setAttribute("aria-label", label);
        group.append(el(documentRef, "h2", "dk-section-header__title", `${label} · ${items.length}`), unitList(items));
        content.append(group);
      }
      if (sections.waiting.length) {
        const waiting = el(documentRef, "details", "promo-review-section promo-review-section--waiting");
        waiting.dataset.reviewSection = "waiting";
        waiting.open = waitingOpen;
        waiting.addEventListener("toggle", () => {
          waitingOpen = waiting.open;
        });
        const summary = el(documentRef, "summary", "promo-review-section__summary");
        summary.append(el(documentRef, "h2", "dk-section-header__title", `Waiting on Mira · ${sections.waiting.length}`));
        waiting.append(summary, unitList(sections.waiting));
        content.append(waiting);
      }
      markLinked();
      const reviewTarget = pendingScroll && content.querySelector(pendingScroll);
      if (pendingScroll && !reviewTarget) cardActions.notify("That post is not awaiting review. Open the Schedule tab to see it.");
      pendingScroll = null;
      if (reviewTarget) reviewTarget.scrollIntoView?.({ block: "start" });
      else globalThis.scrollTo?.(0, scrollY);
      return;
    }

    const counts = buildAgenda(plan, { gapsOnly: NO_POSTS_GAP });
    const noPostsCount = counts.days.reduce((total, day) => total + day.milestones.length, counts.undated.length);
    const row = strips(reviewCount, noPostsCount, counts.notNeededCount);
    if (row.children.length) content.append(row);
    if (linkedPinned) {
      const found = findUnit(linkedUnitId);
      const pinned = el(documentRef, "section", "dk-stack dk-stack--tight promo-linked-pin");
      pinned.setAttribute("aria-label", "Linked post");
      if (found) {
        pinned.append(
          el(documentRef, "p", "dk-hint promo-linked-note", "Opened from a link. This post is not on the dated schedule below."),
          renderUnitCard(found.unit, found.occasion, { showOccasion: true }),
        );
        pendingScroll = `[data-unit-id="${attr(linkedUnitId)}"]`;
      } else {
        const gone = el(documentRef, "div", "dk-callout dk-callout--warning", "That post was not found. It may have been removed, or the link is wrong.");
        gone.setAttribute("role", "status");
        pinned.append(gone);
      }
      content.append(pinned);
    }
    const view = scheduleView(renderUnitCard);
    content.append(view);
    markLinked();

    const target = pendingScroll && content.querySelector(pendingScroll);
    pendingScroll = null;
    if (target) target.scrollIntoView?.({ block: "start" });
    else globalThis.scrollTo?.(0, scrollY);
  }

  // Apply ?campaign, ?day and ?unit once the plan is loaded: expand the
  // milestone or post, reveal the past or a busy day's tail when the target
  // sits there, and remember what to scroll to.
  function findUnit(id) {
    for (const occasion of plan?.occasions || []) {
      const unit = (occasion.units || []).find((item) => item.id === id);
      if (unit) return { unit, occasion: (plan.occasions || []).find((item) => item.key === unit.occasionKey) || occasion };
    }
    return null;
  }

  // ?unit=<id> with no day: find the unit's day in the agenda and expand it
  // there; otherwise pin it above the agenda so the link always lands.
  function applyUnitLink(unit) {
    const today = plan?.window?.today || "";
    const agenda = buildAgenda(plan, { includePast: true });
    for (const day of agenda.days) {
      const index = day.posts.findIndex((post) => post.unit.id === unit);
      if (index < 0) continue;
      if (today && day.date < today) expanded.add(EARLIER_KEY);
      expanded.add(unitKey(unit));
      if (index >= DAY_POST_LIMIT) expanded.add(dayKey(day.date));
      pendingScroll = `[data-unit-id="${attr(unit)}"]`;
      return;
    }
    linkedPinned = true;
  }

  function applyRouteTarget({ campaign, day, unit }) {
    const today = plan?.window?.today || "";
    if (campaign) {
      expanded.add(campaignKey(campaign));
      const occasion = (plan?.occasions || []).find((item) => item.key === campaign);
      if (occasion?.date && today && occasion.date < today) expanded.add(EARLIER_KEY);
      pendingScroll = `[data-occasion-key="${attr(campaign)}"]`;
      return;
    }
    if (!day) {
      if (unit) applyUnitLink(unit);
      return;
    }
    if (today && day < today) expanded.add(EARLIER_KEY);
    pendingScroll = `[data-date="${attr(day)}"]`;
    if (!unit) return;
    expanded.add(unitKey(unit));
    const agenda = buildAgenda(plan, { channel: channelFilter, showNotNeeded, gapsOnly: gapFilter || false, includePast: expanded.has(EARLIER_KEY) });
    const index = agenda.days.find((item) => item.date === day)?.posts.findIndex((post) => post.unit.id === unit) ?? -1;
    if (index >= DAY_POST_LIMIT) expanded.add(dayKey(day));
    if (index >= 0) pendingScroll = `[data-unit-id="${attr(unit)}"]`;
  }

  async function renderPromotionSurface() {
    documentList.replaceChildren();
    setRouteTitle("Promotion");
    const surface = el(documentRef, "section", "dk-stack promotion-surface");
    surface.append(createPageHeader({ title: "Promotion", actions: [typefullySync.button], documentRef }));
    const status = el(documentRef, "p", "dk-toast promo-status");
    status.dataset.promoStatus = "";
    status.setAttribute("role", "status");
    const content = el(documentRef, "div", "dk-stack promo-content");
    content.dataset.promoContent = "";
    const dialog = el(documentRef, "dialog", "surface-dialog dk-dialog");
    dialog.dataset.promoCopyDialog = "";
    dialog.setAttribute("aria-labelledby", "promo-copy-title");
    surface.append(status, content, dialog, typefullySync.dialog);
    documentList.append(surface);

    const route = getActiveWorkspaceRoute();
    activeView = route.params.get("view") === "review" ? "review" : "schedule";
    const day = ISO_DAY.test(route.params.get("day") || "") ? route.params.get("day") : "";
    const target = {
      campaign: route.params.get("campaign") || "",
      day,
      unit: route.params.get("unit") || "",
    };
    linkedUnitId = target.unit;
    linkedPinned = false;
    // A deep link to a day or campaign lands on the agenda.
    scheduleMode = route.params.get("view") === "month" && !target.campaign && !target.day && !target.unit ? "month" : "agenda";
    if (target.campaign || target.day || target.unit) gapFilter = "";
    paint();
    await load();
    if (!month) month = (plan?.window?.today || new Date().toISOString()).slice(0, 7);
    if (activeView === "schedule") applyRouteTarget(target);
    else if (target.unit) pendingScroll = `[data-unit-id="${attr(target.unit)}"]`;
    paint();
  }

  return { renderPromotionSurface, refreshPromotionBadge };
}

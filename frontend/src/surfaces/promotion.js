// Content queue at /content (docs/promotion-redesign.md):
// Two views: "Needs approval" at /content?view=review (revised drafts, new ready
// drafts, and the units waiting on Mira after a change request; see
// reviewSections) and "By campaign" at /content (full plan grouped by
// campaign). Units show their real post/email text per platform with Approve,
// Request changes and Edit, a note input, and Reject and Copy actions in the
// overflow menu. Each card puts the post
// preview in the main column and status, actions, notes, and comments in a
// rail; internal identifiers sit behind the rail's overflow menu.
import { createPageHeader } from "./operations-overview.js";
import { reviewSections } from "./promotion-diff.js";
import {
  STATUS_LABEL,
  STATUS_TONE,
  createBadge,
  createLink,
  createUnitCardRenderer,
  el,
  hasUnitCopy,
  shortDate,
} from "./promotion-unit-card.js";

export { hasUnitCopy };

const STATUS_ORDER = ["draft", "approved", "scheduled", "published", "rejected"];

function daysLabel(days) {
  if (days === null || days === undefined) return "";
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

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
  let activeView = "occasions";
  let waitingOpen = false;
  let editingUnitId = null;
  let requestingUnitId = null;
  let rejectingUnitId = null;
  const filters = { status: "", channel: "", readyOnly: false, gapsOnly: false };
  const openKeys = new Set();

  const api = (path, options = {}) =>
    request(workApiUrl(`/api/promotion${path}`), {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });

  function syncBadge() {
    const badge = documentRef.querySelector("#content-nav-count");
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
        error = caught?.message || "Content queue is unavailable";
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
      await action();
      notice = success;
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

  // Approve the version the PATCH produced; a copy change that auto-approves
  // (template or copy-bank origin) needs no second step.
  const saveAndApprove = (unit, title, body) =>
    act(async () => {
      const saved = (await api(`/units/${encodeURIComponent(unit.id)}`, { method: "PATCH", body: JSON.stringify({ version: unit.version, title, body }) }))?.unit;
      if (saved?.status === "approved") return;
      const version = saved?.version ?? unit.version + 1;
      await api(`/units/${encodeURIComponent(unit.id)}/approve`, { method: "POST", body: JSON.stringify({ version }) });
    }, `Saved and approved “${title || unit.title}”`);

  const saveEdit = (unit, title, body) =>
    act(
      () => api(`/units/${encodeURIComponent(unit.id)}`, { method: "PATCH", body: JSON.stringify({ version: unit.version, title, body }) }),
      `Saved “${title || unit.title}”`,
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
        navigateCanonicalWorkspace("/content", { occasion: target });
      });
    });
    foot.append(cancel, submit);
    form.append(head, body, foot);
    dialog.append(form);
    dialog.showModal?.();
  }

  function unitVisible(unit) {
    if (filters.status && unit.status !== filters.status) return false;
    if (filters.channel && unit.channel !== filters.channel) return false;
    if (filters.readyOnly && (unit.blockedBy || !hasUnitCopy(unit))) return false;
    return true;
  }

  const badge = (text, tone) => createBadge(documentRef, text, tone);
  const linkTo = (href, text, external = false) => createLink(documentRef, href, text, external);

  const cardActions = {
    approve,
    requestChanges,
    reject: rejectWithNote,
    saveEdit,
    saveAndApprove,
    submitComment,
    openCopyDialog,
    navigateToOccasion(key) {
      navigateCanonicalWorkspace("/content", { occasion: key });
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

  function occasionSection(occasion, renderUnitCard) {
    const worst = occasion.gaps.some((gap) => gap.severity === "danger") ? "danger" : occasion.gaps.length ? "warning" : "";
    const details = el(documentRef, "details", "promo-occasion dk-card");
    details.id = `occasion-${occasion.key.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    details.dataset.occasionKey = occasion.key;
    details.open = openKeys.has(occasion.key);
    details.addEventListener("toggle", () => {
      if (details.open) openKeys.add(occasion.key);
      else openKeys.delete(occasion.key);
    });
    const summary = el(documentRef, "summary", "promo-occasion__summary");
    const when = el(documentRef, "span", "promo-occasion__when");
    when.append(el(documentRef, "strong", "", shortDate(occasion.date)), el(documentRef, "span", "dk-muted", daysLabel(occasion.daysToGo)));
    const title = el(documentRef, "span", "promo-occasion__title");
    title.append(badge(occasion.kindLabel || occasion.kind), el(documentRef, "strong", "", occasion.title));
    if (occasion.timeStatus === "proposed") title.append(badge("time proposed", "warning"));
    const counts = el(documentRef, "span", "promo-occasion__counts");
    if (occasion.promotion === "not-needed") counts.append(badge("No promotion needed"));
    for (const status of STATUS_ORDER) {
      if (occasion.counts[status]) counts.append(badge(`${occasion.counts[status]} ${status}`, STATUS_TONE[status]));
    }
    if (!occasion.units.length && occasion.promotion !== "not-needed") counts.append(badge("No units", worst || undefined));
    summary.append(when, title, counts);
    details.append(summary);

    const body = el(documentRef, "div", "promo-occasion__body dk-stack");
    for (const gap of occasion.gaps) {
      const callout = el(documentRef, "div", `dk-callout dk-callout--${gap.severity}`, gap.message);
      callout.setAttribute("role", "status");
      body.append(callout);
    }
    if (occasion.notNeededReason) body.append(el(documentRef, "p", "dk-hint", `No promotion needed: ${occasion.notNeededReason}`));
    const tools = el(documentRef, "div", "dk-cluster promo-occasion__tools");
    if (occasion.href) tools.append(linkTo(occasion.href, occasion.cardId ? "Open Card" : "Open"));
    const live = occasion.units.filter((unit) => unit.status !== "rejected");
    if (live.length > 1) {
      const copyAll = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", `Copy all ${live.length} to…`);
      copyAll.type = "button";
      copyAll.addEventListener("click", () => openCopyDialog(live, occasion));
      tools.append(copyAll);
    }
    if (tools.children.length) body.append(tools);

    const units = occasion.units.filter(unitVisible);
    if (units.length) {
      const stack = el(documentRef, "div", "dk-stack promo-unit-list");
      for (const unit of units) stack.append(renderUnitCard(unit, occasion, { showOccasion: false }));
      body.append(stack);
    } else if (occasion.units.length) {
      body.append(el(documentRef, "p", "dk-hint", "No units match the filters."));
    } else {
      body.append(el(documentRef, "p", "dk-hint", "No promo units yet. Mira plans them with `dataops promotion` or a playbook."));
    }
    details.append(body);
    return details;
  }

  function toolbar(channels, reviewCount) {
    const bar = el(documentRef, "div", "dk-toolbar promo-toolbar");

    const tabs = el(documentRef, "nav", "dk-tabs");
    tabs.setAttribute("aria-label", "Content queue views");

    // Each view has its own address: /content?view=review and /content.
    function viewLink(view, href) {
      const link = el(documentRef, "a", "dk-tab");
      link.href = href;
      if (activeView === view) link.setAttribute("aria-current", "page");
      link.addEventListener("click", (event) => {
        if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        navigateCanonicalWorkspace("/content", view === "review" ? { view } : {});
      });
      return link;
    }

    const reviewTab = viewLink("review", "/content?view=review");
    reviewTab.append(documentRef.createTextNode("Needs approval "), el(documentRef, "span", "dk-count", String(reviewCount)));

    const occasionsTab = viewLink("occasions", "/content");
    occasionsTab.textContent = "By campaign";

    tabs.append(reviewTab, occasionsTab);
    bar.append(tabs);

    if (activeView === "occasions") {
      const status = el(documentRef, "select", "dk-select");
      status.setAttribute("aria-label", "Status");
      for (const [value, label] of [["", "All statuses"], ...STATUS_ORDER.map((key) => [key, STATUS_LABEL[key]])]) {
        const option = el(documentRef, "option", "", label);
        option.value = value;
        option.selected = filters.status === value;
        status.append(option);
      }
      status.addEventListener("change", () => {
        filters.status = status.value;
        paint();
      });
      bar.append(status);
    }

    const channel = el(documentRef, "select", "dk-select");
    channel.setAttribute("aria-label", "Channel");
    for (const [value, label] of [["", "All channels"], ...channels.map((item) => [item.id, item.label])]) {
      const option = el(documentRef, "option", "", label);
      option.value = value;
      option.selected = filters.channel === value;
      channel.append(option);
    }
    channel.addEventListener("change", () => {
      filters.channel = channel.value;
      paint();
    });
    bar.append(channel);

    if (activeView === "occasions") {
      const readyLabel = el(documentRef, "label", "dk-check");
      const readyOnly = el(documentRef, "input");
      readyOnly.type = "checkbox";
      readyOnly.checked = filters.readyOnly;
      readyOnly.addEventListener("change", () => {
        filters.readyOnly = readyOnly.checked;
        paint();
      });
      readyLabel.append(readyOnly, documentRef.createTextNode(" Ready with text only"));

      const gapsLabel = el(documentRef, "label", "dk-check");
      const gapsOnly = el(documentRef, "input");
      gapsOnly.type = "checkbox";
      gapsOnly.checked = filters.gapsOnly;
      gapsOnly.addEventListener("change", () => {
        filters.gapsOnly = gapsOnly.checked;
        paint();
      });
      gapsLabel.append(gapsOnly, documentRef.createTextNode(" Only campaigns with gaps"));
      const checks = el(documentRef, "div", "dk-cluster promo-toolbar__checks");
      checks.append(readyLabel, gapsLabel);
      bar.append(checks);
    }

    return bar;
  }

  function paint() {
    const surface = documentList.querySelector(".promotion-surface");
    if (!surface) return;
    const scrollY = globalThis.scrollY;
    const content = surface.querySelector("[data-promo-content]");
    content.replaceChildren();
    const status = surface.querySelector("[data-promo-status]");
    status.textContent = notice;
    if (error) {
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", error);
      callout.setAttribute("role", "alert");
      content.append(callout);
      return;
    }
    if (!plan) {
      content.append(el(documentRef, "p", "dk-loading", "Loading promotion plan…"));
      return;
    }
    const channels = plan.channels || [];
    const renderUnitCard = createUnitCardRenderer({ documentRef, plan, viewer: plan.viewer, actions: cardActions, state: cardState });
    const sections = reviewSections(plan, { channel: filters.channel });
    content.append(toolbar(channels, sections.revised.length + sections.fresh.length));

    if (activeView === "review") {
      const unitList = (items) => {
        const list = el(documentRef, "div", "dk-stack promo-unit-list");
        for (const { unit, occasion } of items) list.append(renderUnitCard(unit, occasion, { showOccasion: true }));
        return list;
      };
      if (!sections.revised.length && !sections.fresh.length) {
        const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
        empty.append(
          el(documentRef, "p", "dk-empty__title", "Nothing awaiting approval"),
          el(documentRef, "p", "dk-empty__desc", "All ready drafts with copy have been reviewed. Switch to By campaign to see the full plan."),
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
      globalThis.scrollTo?.(0, scrollY);
      return;
    }

    const today = plan.window?.today || "";
    const shown = plan.occasions.filter((occasion) => {
      if (filters.gapsOnly && !occasion.gaps.length) return false;
      if ((filters.status || filters.channel || filters.readyOnly) && !occasion.units.some(unitVisible)) return false;
      return true;
    });
    const upcoming = shown.filter((occasion) => !occasion.date || occasion.date >= today);
    const recent = shown.filter((occasion) => occasion.date && occasion.date < today).reverse();
    for (const [label, items] of [["Upcoming", upcoming], ["Recent", recent]]) {
      if (!items.length) continue;
      const group = el(documentRef, "section", "dk-stack dk-stack--tight promo-group");
      group.setAttribute("aria-label", label);
      group.append(el(documentRef, "h2", "dk-section-header__title", `${label} · ${items.length}`));
      for (const occasion of items) group.append(occasionSection(occasion, renderUnitCard));
      content.append(group);
    }
    if (!shown.length) {
      const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
      empty.append(el(documentRef, "p", "dk-empty__title", "No campaigns match"));
      content.append(empty);
    }
    globalThis.scrollTo?.(0, scrollY);
  }

  async function renderPromotionSurface() {
    documentList.replaceChildren();
    setRouteTitle("Content queue");
    const surface = el(documentRef, "section", "dk-stack promotion-surface");
    surface.append(createPageHeader({
      title: "Content queue",
      subtitle: "Review copy ready for approval, or browse the full plan by campaign.",
      documentRef,
    }));
    const status = el(documentRef, "p", "dk-toast promo-status");
    status.dataset.promoStatus = "";
    status.setAttribute("role", "status");
    const content = el(documentRef, "div", "dk-stack promo-content");
    content.dataset.promoContent = "";
    const dialog = el(documentRef, "dialog", "surface-dialog dk-dialog");
    dialog.dataset.promoCopyDialog = "";
    dialog.setAttribute("aria-labelledby", "promo-copy-title");
    surface.append(status, content, dialog);
    documentList.append(surface);
    const route = getActiveWorkspaceRoute();
    activeView = route.params.get("view") === "review" ? "review" : "occasions";
    const requested = route.params.get("occasion");
    if (requested) openKeys.add(requested);
    paint();
    await load();
    paint();
    if (requested) {
      documentList.querySelector(`[data-occasion-key="${CSS.escape(requested)}"]`)?.scrollIntoView({ block: "start" });
    }
  }

  return { renderPromotionSurface, refreshPromotionBadge };
}
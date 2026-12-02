// Promotion plan at /promotion (docs/promotion-plan.md): every info-occasion
// with its promo units across channels, coverage gaps first. Owners approve or
// reject units in place; anyone can copy units to another occasion. The
// backend decides what is queued; this surface only shows and asks.
import { createPageHeader } from "./operations-overview.js";

const STATUS_LABEL = {
  draft: "Draft · awaiting Alexey",
  approved: "Approved",
  rejected: "Rejected",
  scheduled: "Scheduled",
  published: "Published",
};
const STATUS_TONE = { draft: "warning", approved: "info", rejected: "danger", scheduled: "info", published: "success" };
const ORIGIN_LABEL = { template: "Template", "copy-bank": "Copy bank", custom: "Custom" };
const STATUS_ORDER = ["draft", "approved", "scheduled", "published", "rejected"];

function el(documentRef, tag, className, text = "") {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function shortDate(iso) {
  if (!iso) return "No date";
  const date = new Date(`${iso}T12:00:00Z`);
  return date.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short", timeZone: "UTC" });
}

function daysLabel(days) {
  if (days === null || days === undefined) return "";
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

export function promotionGapCount(plan) {
  return (plan?.gaps || []).filter((gap) => gap.severity === "danger").length;
}

export function createPromotionSurface(context) {
  const { documentList, documentRef = document, request, setRouteTitle, workApiUrl } = context;
  let plan = null;
  let error = "";
  let notice = "";
  let inflight = null;
  const filters = { status: "", channel: "", gapsOnly: false };
  const openKeys = new Set();

  const api = (path, options = {}) =>
    request(workApiUrl(`/api/promotion${path}`), {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });

  function syncBadge() {
    const badge = documentRef.querySelector("#promotion-nav-count");
    if (!badge) return;
    const count = promotionGapCount(plan);
    badge.hidden = count === 0;
    badge.textContent = count ? String(count) : "";
    if (count) badge.setAttribute("aria-label", `${count} promotion coverage gaps`);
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
        error = caught?.message || "Promotion plan is unavailable";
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
    } catch (caught) {
      notice = `Could not complete: ${caught?.message || "request failed"}`;
    }
    await load();
    paint();
  }

  const approve = (unit) =>
    act(() => api(`/units/${encodeURIComponent(unit.id)}/approve`, { method: "POST", body: JSON.stringify({ version: unit.version }) }), `Approved “${unit.title}”`);

  function reject(unit) {
    const note = globalThis.prompt?.("Why reject this unit? (optional)") ?? "";
    return act(
      () => api(`/units/${encodeURIComponent(unit.id)}/reject`, { method: "POST", body: JSON.stringify({ version: unit.version, note }) }),
      `Rejected “${unit.title}”`,
    );
  }

  function openCopyDialog(units, fromOccasion) {
    const dialog = documentList.querySelector("[data-promo-copy-dialog]");
    if (!dialog) return;
    dialog.replaceChildren();
    const form = el(documentRef, "form", "dk-dialog__body promo-copy");
    form.method = "dialog";
    const heading = el(documentRef, "h3", "", units.length === 1 ? `Copy “${units[0].title}”` : `Copy ${units.length} units from ${fromOccasion.title}`);
    heading.id = "promo-copy-title";
    const hint = el(
      documentRef,
      "p",
      "dk-hint",
      "Copies keep their days before the occasion. Custom copy goes back to Alexey for approval; template and copy-bank units are queued.",
    );
    const label = el(documentRef, "label", "dk-label", "Copy to");
    const select = el(documentRef, "select", "dk-select");
    select.name = "target";
    for (const occasion of plan?.occasions || []) {
      if (occasion.key === fromOccasion.key) continue;
      const option = el(documentRef, "option", "", `${shortDate(occasion.date)} · ${occasion.title}`);
      option.value = occasion.key;
      select.append(option);
    }
    label.append(select);
    const actions = el(documentRef, "div", "dk-form-actions");
    const cancel = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Cancel");
    cancel.type = "button";
    cancel.addEventListener("click", () => dialog.close());
    const submit = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Copy");
    submit.type = "submit";
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      dialog.close();
      const target = select.value;
      const body = { unitIds: units.map((unit) => unit.id), toOccasion: target };
      void act(() => api("/units/copy", { method: "POST", body: JSON.stringify(body) }), `Copied ${units.length} unit${units.length === 1 ? "" : "s"}`).then(() => {
        openKeys.add(target);
        paint();
      });
    });
    actions.append(cancel, submit);
    form.append(heading, hint, label, actions);
    dialog.append(form);
    dialog.showModal?.();
  }

  function unitVisible(unit) {
    if (filters.status && unit.status !== filters.status) return false;
    if (filters.channel && unit.channel !== filters.channel) return false;
    return true;
  }

  function badge(text, tone) {
    return el(documentRef, "span", `dk-badge${tone ? ` dk-badge--${tone}` : ""}`, text);
  }

  function linkTo(href, text, external = false) {
    const anchor = el(documentRef, "a", "", text);
    anchor.href = href;
    if (external) {
      anchor.target = "_blank";
      anchor.rel = "noopener";
    }
    return anchor;
  }

  function unitRow(unit, occasion, channelLabel) {
    const row = el(documentRef, "tr", `promo-unit promo-unit--${unit.status}`);
    row.dataset.unitId = unit.id;
    row.append(el(documentRef, "td", "promo-unit__date", `${shortDate(unit.plannedDate)}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`));
    row.append(el(documentRef, "td", "", channelLabel(unit.channel)));
    const what = el(documentRef, "td", "promo-unit__what");
    what.append(el(documentRef, "strong", "", unit.title));
    if (unit.body) what.append(el(documentRef, "p", "promo-unit__body", unit.body.length > 220 ? `${unit.body.slice(0, 220)}…` : unit.body));
    const meta = el(documentRef, "p", "promo-unit__meta dk-muted");
    meta.append(el(documentRef, "span", "", ORIGIN_LABEL[unit.origin?.type] || "Custom"));
    if (unit.origin?.ref) meta.append(el(documentRef, "span", "dk-mono", unit.origin.ref));
    if (unit.copiedFrom) meta.append(el(documentRef, "span", "", "copied"));
    what.append(meta);
    if (unit.covers?.length) {
      const coverage = el(documentRef, "p", "promo-unit__meta dk-muted");
      const primary = unit.occasionKey === occasion.key;
      coverage.append(el(documentRef, "span", "", primary ? "Also covers" : "Primary occasion"));
      for (const key of primary ? unit.covers : [unit.occasionKey]) {
        const title = plan.occasions.find((item) => item.key === key)?.title || key;
        coverage.append(linkTo(`/promotion?occasion=${encodeURIComponent(key)}`, title));
      }
      what.append(coverage);
    }
    if (unit.blockedBy) what.append(badge(`Blocked: ${unit.blockedBy}`, "warning"));
    if (unit.notes) what.append(el(documentRef, "p", "promo-unit__notes dk-muted", unit.notes));
    row.append(what);
    const status = el(documentRef, "td", "promo-unit__status");
    const statusLabel = unit.status === "approved" && !unit.blockedBy ? "Approved · queued" : STATUS_LABEL[unit.status];
    status.append(badge(statusLabel || unit.status, STATUS_TONE[unit.status]));
    if (unit.publishedWithoutApproval) status.append(badge("Published without approval", "danger"));
    if (unit.rejection?.note) status.append(el(documentRef, "p", "dk-hint", unit.rejection.note));
    row.append(status);
    const links = el(documentRef, "td", "promo-unit__links");
    const typefully = unit.typefully || {};
    if (typefully.url) links.append(linkTo(typefully.url, "Post", true));
    else if (typefully.draftId) links.append(el(documentRef, "span", "dk-mono", `TF ${typefully.draftId}`));
    if (unit.externalUrl) links.append(linkTo(unit.externalUrl, "Link", true));
    if (unit.taskId) links.append(linkTo(`/tasks?taskId=${encodeURIComponent(unit.taskId)}`, "Task"));
    row.append(links);
    const actions = el(documentRef, "td", "promo-unit__actions");
    if (plan?.viewer?.owner && (unit.status === "draft" || unit.status === "rejected")) {
      const ok = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Approve");
      ok.type = "button";
      ok.addEventListener("click", () => approve(unit));
      actions.append(ok);
    }
    if (plan?.viewer?.owner && ["draft", "approved", "scheduled"].includes(unit.status)) {
      const no = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Reject");
      no.type = "button";
      no.addEventListener("click", () => reject(unit));
      actions.append(no);
    }
    const copy = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Copy to…");
    copy.type = "button";
    copy.addEventListener("click", () => openCopyDialog([unit], occasion));
    actions.append(copy);
    row.append(actions);
    return row;
  }

  function occasionSection(occasion, channelLabel) {
    const worst = occasion.gaps.some((gap) => gap.severity === "danger") ? "danger" : occasion.gaps.length ? "warning" : "";
    const details = el(documentRef, "details", `promo-occasion dk-card${worst ? ` promo-occasion--${worst}` : ""}`);
    details.id = `occasion-${occasion.key.replace(/[^A-Za-z0-9_-]/g, "-")}`;
    details.dataset.occasionKey = occasion.key;
    details.open = openKeys.has(occasion.key) || Boolean(worst) || occasion.counts.draft > 0;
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

    const body = el(documentRef, "div", "promo-occasion__body");
    for (const gap of occasion.gaps) {
      const callout = el(documentRef, "div", `dk-callout dk-callout--${gap.severity} promo-gap`, gap.message);
      callout.setAttribute("role", "status");
      body.append(callout);
    }
    if (occasion.notNeededReason) body.append(el(documentRef, "p", "dk-hint", `No promotion needed: ${occasion.notNeededReason}`));
    const tools = el(documentRef, "div", "promo-occasion__tools");
    if (occasion.href) tools.append(linkTo(occasion.href, occasion.cardId ? "Open Card" : "Open"));
    tools.append(el(documentRef, "span", "dk-mono dk-muted", occasion.key));
    const live = occasion.units.filter((unit) => unit.status !== "rejected");
    if (live.length > 1) {
      const copyAll = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", `Copy all ${live.length} to…`);
      copyAll.type = "button";
      copyAll.addEventListener("click", () => openCopyDialog(live, occasion));
      tools.append(copyAll);
    }
    body.append(tools);

    const units = occasion.units.filter(unitVisible);
    if (units.length) {
      const table = el(documentRef, "table", "dk-table promo-units");
      const head = el(documentRef, "thead");
      const headRow = el(documentRef, "tr");
      for (const label of ["Planned", "Channel", "Unit", "Status", "Links", ""]) headRow.append(el(documentRef, "th", "", label));
      head.append(headRow);
      const tbody = el(documentRef, "tbody");
      for (const unit of units) tbody.append(unitRow(unit, occasion, channelLabel));
      table.append(head, tbody);
      body.append(table);
    } else if (occasion.units.length) {
      body.append(el(documentRef, "p", "dk-hint", "No units match the filters."));
    } else {
      body.append(el(documentRef, "p", "dk-hint", "No promo units yet. Mira plans them with `dataops promotion` or a playbook."));
    }
    details.append(body);
    return details;
  }

  function filterBar(channels) {
    const bar = el(documentRef, "div", "dk-toolbar promo-filters");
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
    const gapsLabel = el(documentRef, "label", "dk-check");
    const gapsOnly = el(documentRef, "input");
    gapsOnly.type = "checkbox";
    gapsOnly.checked = filters.gapsOnly;
    gapsOnly.addEventListener("change", () => {
      filters.gapsOnly = gapsOnly.checked;
      paint();
    });
    gapsLabel.append(gapsOnly, documentRef.createTextNode(" Only occasions with gaps"));
    bar.append(status, channel, gapsLabel);
    return bar;
  }

  function stats() {
    const strip = el(documentRef, "div", "dk-stat-strip promo-stats");
    const totals = plan.totals || {};
    for (const [label, value] of [
      ["Occasions", totals.occasions],
      ["Coverage gaps", totals.gaps],
      ["Awaiting Alexey", totals.draft],
      ["Queued", totals.approved],
      ["Scheduled", totals.scheduled],
      ["Published", totals.published],
    ]) {
      const stat = el(documentRef, "div", "dk-stat");
      stat.append(el(documentRef, "span", "dk-stat__label", label), el(documentRef, "span", "dk-stat__value", String(value || 0)));
      strip.append(stat);
    }
    return strip;
  }

  function gapAlert() {
    const gaps = plan.gaps || [];
    if (!gaps.length) return null;
    const danger = gaps.some((gap) => gap.severity === "danger");
    const callout = el(documentRef, "section", `dk-callout dk-callout--${danger ? "danger" : "warning"} promo-gaps`);
    callout.setAttribute("role", "alert");
    callout.setAttribute("aria-label", "Coverage gaps");
    const body = el(documentRef, "div", "dk-callout__body");
    body.append(el(documentRef, "p", "dk-callout__title", `Coverage gaps · ${gaps.length}`));
    const list = el(documentRef, "ul", "promo-gaps__list");
    for (const gap of gaps) {
      const item = el(documentRef, "li");
      const anchor = el(documentRef, "a", "", `${shortDate(gap.date)} · ${gap.title}`);
      anchor.href = `/promotion?occasion=${encodeURIComponent(gap.occasionKey)}`;
      anchor.addEventListener("click", (event) => {
        event.preventDefault();
        openKeys.add(gap.occasionKey);
        paint();
        documentList.querySelector(`[data-occasion-key="${CSS.escape(gap.occasionKey)}"]`)?.scrollIntoView({ block: "start" });
      });
      item.append(anchor, documentRef.createTextNode(`: ${gap.message}`));
      list.append(item);
    }
    body.append(list);
    callout.append(body);
    return callout;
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
    const channelLabel = (id) => channels.find((item) => item.id === id)?.label || id;
    content.append(stats());
    const alert = gapAlert();
    if (alert) content.append(alert);
    content.append(filterBar(channels));
    const today = plan.window?.today || "";
    const shown = plan.occasions.filter((occasion) => {
      if (filters.gapsOnly && !occasion.gaps.length) return false;
      if ((filters.status || filters.channel) && !occasion.units.some(unitVisible)) return false;
      return true;
    });
    const upcoming = shown.filter((occasion) => !occasion.date || occasion.date >= today);
    const recent = shown.filter((occasion) => occasion.date && occasion.date < today).reverse();
    for (const [label, items] of [["Upcoming", upcoming], ["Recent", recent]]) {
      if (!items.length) continue;
      const group = el(documentRef, "section", "promo-group");
      group.setAttribute("aria-label", label);
      group.append(el(documentRef, "h2", "dk-section-header__title", `${label} · ${items.length}`));
      for (const occasion of items) group.append(occasionSection(occasion, channelLabel));
      content.append(group);
    }
    if (!shown.length) content.append(el(documentRef, "p", "dk-empty", "No occasions match."));
    globalThis.scrollTo?.(0, scrollY);
  }

  async function renderPromotionSurface() {
    documentList.replaceChildren();
    setRouteTitle("Promotion plan");
    const surface = el(documentRef, "section", "promotion-surface");
    surface.append(createPageHeader({
      title: "Promotion plan",
      subtitle: "Occasions, planned promotion, and coverage gaps across channels.",
      documentRef,
    }));
    const status = el(documentRef, "p", "dk-toast promo-status");
    status.dataset.promoStatus = "";
    status.setAttribute("role", "status");
    const content = el(documentRef, "div", "promo-content");
    content.dataset.promoContent = "";
    const dialog = el(documentRef, "dialog", "surface-dialog dk-dialog");
    dialog.dataset.promoCopyDialog = "";
    dialog.setAttribute("aria-labelledby", "promo-copy-title");
    surface.append(status, content, dialog);
    documentList.append(surface);
    const requested = new URLSearchParams(globalThis.location?.search || "").get("occasion");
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

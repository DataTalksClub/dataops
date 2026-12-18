import { recordLayout, recordSkeletonMarkup } from "../core/record.js";
import { createPageHeader } from "./operations-overview.js";

function el(documentRef, tag, className, text = "") {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const UNPROCESSED = new Set(["new", "triaged", "blocked"]);
const STATUS_LABELS = {
  new: "New",
  triaged: "Triaged",
  blocked: "Blocked",
  archived: "Processed",
  ignored: "Ignored",
  attached: "Attached",
  converted: "Converted",
  duplicate: "Duplicate",
};
const BACK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';

/** One state badge; Blocked is the exception worth a second one. */
export function inboxStatusBadges(status) {
  if (status === "blocked") return [{ label: "Unprocessed", tone: "info" }, { label: "Blocked", tone: "warning" }];
  if (UNPROCESSED.has(status)) return [{ label: "Unprocessed", tone: "info" }];
  return [{ label: STATUS_LABELS[status] || "Processed", tone: status === "archived" ? "success" : undefined }];
}

/** "2026-11-11T…" as "11 Nov 2026". */
export function inboxDate(value) {
  const parsed = new Date(`${String(value || "").slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(parsed);
}

/** Where a material came from, as label and value pairs a person can read. */
export function provenanceFacts(provenance) {
  if (!provenance || typeof provenance !== "object") return [];
  return Object.entries(provenance)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => [
      key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase().replace(/^./, (first) => first.toUpperCase()),
      typeof value === "object" ? JSON.stringify(value) : String(value),
    ]);
}

export function createInboxSurface(context) {
  const { documentList, documentRef = document, getActiveWorkspaceRoute, navigateCanonicalWorkspace, request, setRouteTitle, workApiUrl } = context;
  let items = [];
  let unprocessedCount = 0;
  let totalCount = 0;
  let loading = false;
  let error = "";
  let detail = null;
  let detailError = "";
  let detailLoadingId = null;
  let loadedStatus = null;
  let queueItems = [];
  let queueError = "";

  function syncInboxBadge() {
    const badge = documentRef.querySelector("#inbox-nav-count");
    if (!badge) return;
    if (unprocessedCount > 0) {
      badge.hidden = false;
      badge.textContent = String(unprocessedCount);
      badge.setAttribute("aria-label", `${unprocessedCount} unprocessed inbox items`);
    } else {
      badge.hidden = true;
      badge.textContent = "";
      badge.removeAttribute("aria-label");
    }
  }

  async function refreshInboxBadge() {
    try {
      const payload = await request(workApiUrl("/api/inbox", { status: "all" }));
      unprocessedCount = Number(payload?.unprocessedCount || 0);
      totalCount = Number(payload?.totalCount ?? payload?.items?.length ?? 0);
    } catch {
      // Badge stays at its last known value when the inbox is unreachable.
    }
    syncInboxBadge();
  }

  async function load(status) {
    if (loading) return;
    loading = true;
    error = "";
    loadedStatus = status || "all";
    try {
      const payload = await request(workApiUrl("/api/inbox", { status: status || "all" }));
      items = Array.isArray(payload?.items) ? payload.items : [];
      unprocessedCount = Number(payload?.unprocessedCount || 0);
      totalCount = Number(payload?.totalCount ?? items.length);
    } catch (caught) {
      error = caught?.message || "Inbox is unavailable";
      items = [];
    } finally {
      loading = false;
      syncInboxBadge();
      renderInbox();
    }
  }

  // Ad-hoc queue: items other systems (AISL first) post to /api/v1/queue/items.
  async function loadQueue() {
    try {
      const payload = await request(workApiUrl("/api/queue", { status: "open" }));
      queueItems = Array.isArray(payload?.items) ? payload.items : [];
      queueError = "";
    } catch (caught) {
      queueError = caught?.message || "System queue is unavailable";
    }
    renderInbox();
  }

  async function setQueueStatus(id, status) {
    let note;
    if (status === "done") {
      note = globalThis.prompt?.("What was done?") || "";
      if (!note.trim()) return;
    }
    try {
      await request(workApiUrl(`/api/queue/${encodeURIComponent(id)}/status`), { method: "PUT", body: JSON.stringify({ status, note }) });
    } catch (caught) {
      queueError = caught?.message || "Could not update the queue item";
    }
    await loadQueue();
  }

  function renderQueue(root) {
    if (!queueError && queueItems.length === 0) return;
    const section = el(documentRef, "section", "inbox-queue");
    section.setAttribute("aria-label", "System queue");
    section.append(el(documentRef, "h2", "", `System queue · ${queueItems.length} open`));
    if (queueError) {
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", queueError);
      callout.setAttribute("role", "alert");
      section.append(callout);
    }
    const list = el(documentRef, "div", "inbox-list");
    for (const item of queueItems) {
      const row = el(documentRef, "article", "inbox-row");
      row.append(el(documentRef, "p", "inbox-row__title", item.title || item.kind));
      row.append(el(documentRef, "p", "inbox-row__meta", `${String(item.receivedAt || "").slice(0, 16)} · ${item.source} · ${item.kind} · ${item.status}`));
      for (const link of item.links || []) {
        const anchor = el(documentRef, "a", "inbox-row__meta", link.label || link.url);
        anchor.href = link.url;
        anchor.target = "_blank";
        anchor.rel = "noopener";
        row.append(anchor);
      }
      const actions = el(documentRef, "div", "inbox-detail__actions");
      if (item.status === "new") {
        const ack = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Ack");
        ack.type = "button";
        ack.addEventListener("click", () => setQueueStatus(item.id, "acked"));
        actions.append(ack);
      }
      const done = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Done");
      done.type = "button";
      done.addEventListener("click", () => setQueueStatus(item.id, "done"));
      actions.append(done);
      row.append(actions);
      list.append(row);
    }
    section.append(list);
    root.append(section);
  }

  async function loadDetail(id) {
    if (detailLoadingId === id) return;
    detailLoadingId = id;
    detail = null;
    detailError = "";
    try {
      const payload = await request(workApiUrl(`/api/inbox/${encodeURIComponent(id)}`));
      detail = payload?.item || null;
      if (!detail) detailError = "Inbox item not found.";
    } catch (caught) {
      detailError = caught?.message || "Inbox item is unavailable";
    } finally {
      if (detailLoadingId === id) detailLoadingId = null;
    }
    renderInbox();
  }

  async function setStatus(id, status, extra = {}) {
    const payload = { status, ...extra };
    if ((status === "archived" || status === "ignored") && !payload.resolutionReason) {
      payload.resolutionReason = status === "archived" ? "Processed" : "Ignored";
    }
    try {
      await request(workApiUrl(`/api/inbox/${encodeURIComponent(id)}`), { method: "PUT", body: JSON.stringify(payload) });
      await load(currentStatus());
      if (currentItem()) await loadDetail(currentItem());
      else { detail = null; renderInbox(); }
      await refreshInboxBadge();
    } catch (caught) {
      detailError = caught?.message || "Could not update the inbox item";
      renderInbox();
    }
  }

  function currentStatus() {
    const route = getActiveWorkspaceRoute();
    return route?.params?.get("status") || "all";
  }

  function currentItem() {
    const route = getActiveWorkspaceRoute();
    return route?.params?.get("item") || "";
  }

  function header(root) {
    const countLabel = unprocessedCount === 0 ? "nothing unprocessed" : `${unprocessedCount} unprocessed`;
    root.append(createPageHeader({
      title: "Inbox",
      subtitle: `Materials saved so they are not lost. ${countLabel}.`,
      className: "inbox-header",
      documentRef,
    }));
  }

  // Which materials the list shows: a view switch, not an action.
  function filterBar(root) {
    const bar = el(documentRef, "div", "dk-tabs inbox-filters");
    bar.setAttribute("role", "radiogroup");
    bar.setAttribute("aria-label", "Inbox filter");
    for (const [value, label] of [["all", "All"], ["unprocessed", "Unprocessed"], ["processed", "Processed"]]) {
      const button = el(documentRef, "button", "dk-tab", label);
      button.type = "button";
      button.setAttribute("role", "radio");
      button.setAttribute("aria-checked", String(currentStatus() === value));
      button.addEventListener("click", () => navigateCanonicalWorkspace("/inbox", { status: value === "all" ? "" : value }));
      bar.append(button);
    }
    root.append(bar);
  }

  const listParams = (extra = {}) => ({ status: currentStatus() === "all" ? "" : currentStatus(), ...extra });
  function itemHref(id) {
    const search = new URLSearchParams();
    if (currentStatus() !== "all") search.set("status", currentStatus());
    search.set("item", id);
    return `/inbox?${search}`;
  }
  const plainClick = (event) => !(event.button || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);

  // The list pane: every saved material, newest first, one row each.
  function listPane() {
    const pane = el(documentRef, "section", "dk-split__list inbox-list-pane");
    pane.setAttribute("aria-label", "Saved materials");
    const head = el(documentRef, "header", "dk-split__head");
    head.append(el(documentRef, "h2", "dk-split__title", "Materials"));
    if (!loading && !error) head.append(el(documentRef, "span", "dk-split__count", String(items.length)));
    const scroll = el(documentRef, "div", "dk-split__scroll");
    pane.append(head, scroll);
    if (loading) {
      scroll.append(el(documentRef, "p", "status-text", "Loading inbox…"));
      return pane;
    }
    if (error) {
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", error);
      callout.setAttribute("role", "alert");
      const retry = el(documentRef, "button", "dk-button dk-button--secondary", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => load(currentStatus()));
      scroll.append(callout, retry);
      return pane;
    }
    if (items.length === 0) {
      scroll.append(el(documentRef, "p", "status-text", "Inbox is empty. Save materials here so they are not lost."));
      return pane;
    }
    const list = el(documentRef, "ul", "dk-split__items inbox-list");
    for (const item of items) {
      const row = el(documentRef, "a", "dk-split__item inbox-row");
      row.href = itemHref(item.id);
      row.dataset.inboxItem = item.id;
      if (currentItem() === item.id) row.setAttribute("aria-current", "true");
      row.addEventListener("click", (event) => {
        if (!plainClick(event)) return;
        event.preventDefault();
        navigateCanonicalWorkspace("/inbox", listParams({ item: item.id }));
      });
      const meta = el(documentRef, "span", "dk-split__meta");
      if (UNPROCESSED.has(item.status)) {
        meta.append(el(documentRef, "span", `dk-badge dk-badge--${item.status === "blocked" ? "warning" : "info"}`, STATUS_LABELS[item.status]));
      } else {
        meta.append(el(documentRef, "span", "", STATUS_LABELS[item.status] || "Processed"));
      }
      const date = inboxDate(item.sourceReceivedAt || item.createdAt);
      if (date) meta.append(el(documentRef, "span", "dk-mono", date));
      row.append(el(documentRef, "span", "dk-split__name", item.title || "Untitled"), meta);
      if (item.summary) row.append(el(documentRef, "span", "inbox-row__summary", item.summary));
      const entry = el(documentRef, "li");
      entry.append(row);
      list.append(entry);
    }
    scroll.append(list);
    return pane;
  }

  // The material as a record (dakit record detail) in the detail pane: the
  // pane head carries the way back and the title, the record its state and
  // the one decision, then what was saved.
  function itemRecord(item) {
    const processed = !UNPROCESSED.has(item.status);
    const tags = (item.tags || []).filter((tag) => tag !== "materials-inbox");
    const head = recordLayout.head({
      document: documentRef,
      context: ["Saved material"],
      status: inboxStatusBadges(item.status),
      facts: [
        inboxDate(item.sourceReceivedAt || item.createdAt) ? `Saved ${inboxDate(item.sourceReceivedAt || item.createdAt)}` : "",
        item.sourceActor?.name ? `From ${item.sourceActor.name}` : "",
        tags.join(", "),
      ],
      primary: processed ? null : { label: "Mark processed", onClick: () => setStatus(item.id, "archived") },
      secondary: processed ? [{ label: "Reopen", onClick: () => setStatus(item.id, "new") }] : [],
    });
    const main = [];
    if (item.summary) main.push(el(documentRef, "p", "inbox-detail__summary", item.summary));
    if (item.bodyRef) {
      const body = el(documentRef, "div", "inbox-detail__body");
      body.textContent = item.bodyRef;
      main.push(recordLayout.section({ document: documentRef, title: "Content", body }));
    }
    const provenance = provenanceFacts(item.metadata?.provenance);
    if (provenance.length) {
      const rows = el(documentRef, "div", "dk-disclosures");
      rows.append(recordLayout.disclosure({
        document: documentRef,
        title: "Provenance",
        meta: provenance[0][1],
        body: recordLayout.facts(provenance, { document: documentRef }),
        attrs: { "data-inbox-section": "provenance" },
      }));
      main.push(rows);
    }
    return recordLayout.record({ document: documentRef, className: "inbox-record", head, main });
  }

  function detailPane() {
    const id = currentItem();
    const pane = el(documentRef, "section", "dk-split__detail inbox-detail");
    pane.setAttribute("aria-label", "Inbox item detail");
    const head = el(documentRef, "header", "dk-split__head");
    const back = el(documentRef, "a", "dk-split__back");
    back.href = currentStatus() === "all" ? "/inbox" : `/inbox?status=${encodeURIComponent(currentStatus())}`;
    back.innerHTML = BACK_ICON;
    back.append("Inbox");
    back.addEventListener("click", (event) => {
      if (!plainClick(event)) return;
      event.preventDefault();
      navigateCanonicalWorkspace("/inbox", listParams());
    });
    pane.append(head);
    if (!id) {
      head.append(el(documentRef, "h2", "dk-split__title", "Material"));
      const empty = el(documentRef, "div", "dk-split__empty");
      const message = el(documentRef, "div", "dk-empty");
      message.append(el(documentRef, "p", "dk-empty__title", "Select a material to read it"));
      empty.append(message);
      pane.append(empty);
      return pane;
    }
    const scroll = el(documentRef, "div", "dk-split__scroll");
    pane.append(scroll);
    if (detailError) {
      head.append(back, el(documentRef, "h2", "dk-split__title", "Material unavailable"));
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", detailError);
      callout.setAttribute("role", "alert");
      const retry = el(documentRef, "button", "dk-button dk-button--secondary", "Retry");
      retry.type = "button";
      retry.addEventListener("click", () => { detailError = ""; loadDetail(id); renderInbox(); });
      scroll.append(callout, retry);
      return pane;
    }
    if (!detail || detail.id !== id) {
      head.append(back, el(documentRef, "h2", "dk-split__title", "Loading…"));
      scroll.innerHTML = recordSkeletonMarkup("Loading material");
      loadDetail(id);
      return pane;
    }
    head.append(back, el(documentRef, "h2", "dk-split__title", detail.title || "Untitled"));
    scroll.append(itemRecord(detail));
    return pane;
  }

  function renderInbox() {
    const route = getActiveWorkspaceRoute();
    if (route?.view !== "inbox") return;
    setRouteTitle("Inbox");
    const status = currentStatus();
    if (!loading && loadedStatus !== status) {
      load(status);
      loadQueue();
    }
    const root = el(documentRef, "div", "inbox-surface dk-fill");
    header(root);
    renderQueue(root);
    filterBar(root);
    const split = el(documentRef, "div", "dk-split inbox-split");
    split.setAttribute("data-view", currentItem() ? "detail" : "list");
    split.append(listPane(), detailPane());
    root.append(split);
    documentList.replaceChildren(root);
    syncInboxBadge();
    const id = currentItem();
    if (id && (!detail || detail.id !== id) && !detailError && detailLoadingId !== id) loadDetail(id);
  }

  return { renderInbox, refreshInboxBadge, reloadInbox: load };
}

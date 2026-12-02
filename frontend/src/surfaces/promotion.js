// Promotion plan at /promotion (docs/promotion-redesign.md):
// Two views: "Needs approval" (units with copy awaiting Alexey, excluding
// blocked or empty-text units) and "By occasion" (full plan grouped by
// occasion). Units show their real post/email text per platform with Approve,
// inline Edit, Comment, Reject, and Copy actions; internal metadata lives in
// a collapsed Details section.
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

function berlinTimestamp(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-GB", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Berlin",
  });
}

function daysLabel(days) {
  if (days === null || days === undefined) return "";
  if (days === 0) return "today";
  if (days === 1) return "tomorrow";
  if (days === -1) return "yesterday";
  return days > 0 ? `in ${days} days` : `${-days} days ago`;
}

export function hasUnitCopy(unit) {
  return Boolean(typeof unit?.body === "string" && unit.body.trim());
}

export function isReadyForApproval(unit) {
  return unit?.status === "draft" && !unit?.blockedBy && hasUnitCopy(unit);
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
  let activeView = "review";
  let editingUnitId = null;
  let commentingUnitId = null;
  let rejectingUnitId = null;
  const filters = { status: "", channel: "", readyOnly: false, gapsOnly: false };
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
      editingUnitId = null;
      commentingUnitId = null;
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
      "Copies keep their days before the occasion. Custom copy goes back to Alexey for approval; template and copy-bank units are queued.",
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
        activeView = "occasions";
        openKeys.add(target);
        paint();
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

  function badge(text, tone) {
    return el(documentRef, "span", `dk-badge${tone ? ` dk-badge--${tone}` : ""}`, text);
  }

  function linkTo(href, text, external = false) {
    const anchor = el(documentRef, "a", "promo-link", text);
    anchor.href = href;
    if (external) {
      anchor.target = "_blank";
      anchor.rel = "noopener";
    }
    return anchor;
  }

  function metaRow(labelText, valueNode) {
    const row = el(documentRef, "div", "promo-unit__meta-row");
    row.append(el(documentRef, "dt", "", labelText), el(documentRef, "dd", ""));
    row.lastChild.append(valueNode);
    return row;
  }

  function unitCard(unit, occasion, channelLabel, { showOccasion = false } = {}) {
    const card = el(documentRef, "article", `dk-card dk-stack dk-stack--tight promo-unit promo-unit--${unit.status}`);
    card.dataset.unitId = unit.id;

    // 1. Header: channel, date/time, status badges
    const head = el(documentRef, "div", "promo-unit__head");
    const lead = el(documentRef, "div", "dk-cluster");
    lead.append(el(documentRef, "span", "promo-unit__channel", channelLabel(unit.channel)));
    const dateText = `${shortDate(unit.plannedDate)}${unit.plannedTime ? ` · ${unit.plannedTime}` : ""}`;
    lead.append(el(documentRef, "span", "dk-mono promo-unit__date", dateText));

    const badges = el(documentRef, "div", "dk-cluster promo-unit__badges");
    const statusLabel = unit.status === "approved" && !unit.blockedBy ? "Approved · queued" : STATUS_LABEL[unit.status];
    badges.append(badge(statusLabel || unit.status, STATUS_TONE[unit.status]));
    if (unit.blockedBy) badges.append(badge(`Blocked: ${unit.blockedBy}`, "warning"));
    if (unit.publishedWithoutApproval) badges.append(badge("Published without approval", "danger"));
    head.append(lead, badges);
    card.append(head);

    // 2. Occasion link (in Needs approval view)
    if (showOccasion && occasion) {
      const occLine = el(documentRef, "p", "promo-unit__occasion");
      const occLink = linkTo(`/promotion?occasion=${encodeURIComponent(occasion.key)}`, `${occasion.title} · ${shortDate(occasion.date)}`);
      occLink.addEventListener("click", (event) => {
        event.preventDefault();
        activeView = "occasions";
        openKeys.add(occasion.key);
        paint();
        documentList.querySelector(`[data-occasion-key="${CSS.escape(occasion.key)}"]`)?.scrollIntoView({ block: "start" });
      });
      occLine.append(occLink);
      card.append(occLine);
    }

    // 3. Title
    card.append(el(documentRef, "h3", "promo-unit__title", unit.title));

    // 4. Primary content: full post/email text or calm "No text yet" state
    if (hasUnitCopy(unit)) {
      card.append(el(documentRef, "div", "promo-unit__copy", unit.body));
    } else {
      card.append(el(documentRef, "div", "dk-card dk-card--muted promo-unit__empty", "No text yet — waiting for copy."));
    }

    // 5. Comments & rejection note
    const comments = unit.comments || [];
    if (comments.length || unit.rejection?.note) {
      const thread = el(documentRef, "div", "dk-stack dk-stack--tight promo-unit__comments");
      if (unit.rejection?.note) {
        const rej = el(documentRef, "div", "promo-unit__comment promo-unit__comment--rejection");
        rej.append(
          el(documentRef, "div", "promo-unit__comment-meta", `Rejected · ${berlinTimestamp(unit.rejection.at)}`),
          el(documentRef, "p", "promo-unit__comment-body", unit.rejection.note),
        );
        thread.append(rej);
      }
      for (const item of comments) {
        const row = el(documentRef, "div", "promo-unit__comment");
        row.append(
          el(documentRef, "div", "promo-unit__comment-meta", `${item.by} · ${berlinTimestamp(item.at)}`),
          el(documentRef, "p", "promo-unit__comment-body", item.body),
        );
        thread.append(row);
      }
      card.append(thread);
    }

    // 6. Action bar
    const actions = el(documentRef, "div", "dk-cluster promo-unit__actions");
    const isOwner = Boolean(plan?.viewer?.owner);
    const inlineFormOpen = editingUnitId === unit.id || commentingUnitId === unit.id || rejectingUnitId === unit.id;
    if (isOwner && (unit.status === "draft" || unit.status === "rejected")) {
      const ok = el(documentRef, "button", `dk-button ${inlineFormOpen ? "dk-button--secondary" : "dk-button--primary"} dk-button--sm`, "Approve");
      ok.type = "button";
      ok.addEventListener("click", () => approve(unit));
      actions.append(ok);
    }

    const editBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", editingUnitId === unit.id ? "Editing…" : "Edit");
    editBtn.type = "button";
    editBtn.setAttribute("aria-expanded", String(editingUnitId === unit.id));
    editBtn.addEventListener("click", () => {
      editingUnitId = editingUnitId === unit.id ? null : unit.id;
      commentingUnitId = null;
      rejectingUnitId = null;
      paint();
    });
    actions.append(editBtn);

    const commentBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Comment");
    commentBtn.type = "button";
    commentBtn.setAttribute("aria-expanded", String(commentingUnitId === unit.id));
    commentBtn.addEventListener("click", () => {
      commentingUnitId = commentingUnitId === unit.id ? null : unit.id;
      editingUnitId = null;
      rejectingUnitId = null;
      paint();
    });
    actions.append(commentBtn);

    if (isOwner && ["draft", "approved", "scheduled"].includes(unit.status)) {
      const no = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Reject");
      no.type = "button";
      no.setAttribute("aria-expanded", String(rejectingUnitId === unit.id));
      no.addEventListener("click", () => {
        rejectingUnitId = rejectingUnitId === unit.id ? null : unit.id;
        editingUnitId = null;
        commentingUnitId = null;
        paint();
      });
      actions.append(no);
    }

    const copy = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Copy to…");
    copy.type = "button";
    copy.addEventListener("click", () => openCopyDialog([unit], occasion));
    actions.append(copy);

    const typefully = unit.typefully || {};
    if (typefully.url) actions.append(linkTo(typefully.url, "Post", true));
    if (unit.externalUrl) actions.append(linkTo(unit.externalUrl, "Link", true));
    if (unit.taskId) actions.append(linkTo(`/tasks?taskId=${encodeURIComponent(unit.taskId)}`, "Task"));

    card.append(actions);

    // 7. Inline Edit form
    if (editingUnitId === unit.id) {
      const form = el(documentRef, "form", "dk-stack dk-stack--tight promo-unit__inline-form");
      const titleLabel = el(documentRef, "label", "dk-label", "Title");
      const titleInput = el(documentRef, "input", "dk-input");
      titleInput.type = "text";
      titleInput.value = unit.title || "";
      titleInput.required = true;
      titleLabel.append(titleInput);

      const bodyLabel = el(documentRef, "label", "dk-label", "Post / email text");
      const bodyArea = el(documentRef, "textarea", "dk-textarea");
      bodyArea.rows = 6;
      bodyArea.value = unit.body || "";
      bodyArea.placeholder = "Write the exact copy for this platform…";
      bodyLabel.append(bodyArea);

      const formActions = el(documentRef, "div", "dk-cluster");
      const saveBtn = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Save");
      saveBtn.type = "submit";
      const cancelBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        editingUnitId = null;
        paint();
      });
      formActions.append(saveBtn, cancelBtn);
      form.append(titleLabel, bodyLabel, formActions);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void saveEdit(unit, titleInput.value.trim(), bodyArea.value);
      });
      card.append(form);
    }

    // 8. Inline Comment form
    if (commentingUnitId === unit.id) {
      const form = el(documentRef, "form", "dk-stack dk-stack--tight promo-unit__inline-form");
      const commentLabel = el(documentRef, "label", "dk-label", "Comment for Mira");
      const commentArea = el(documentRef, "textarea", "dk-textarea");
      commentArea.rows = 3;
      commentArea.required = true;
      commentArea.placeholder = "Leave feedback, changes requested, or a note…";
      commentLabel.append(commentArea);

      const formActions = el(documentRef, "div", "dk-cluster");
      const postBtn = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Post comment");
      postBtn.type = "submit";
      const cancelBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        commentingUnitId = null;
        paint();
      });
      formActions.append(postBtn, cancelBtn);
      form.append(commentLabel, formActions);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        const text = commentArea.value.trim();
        if (!text) return;
        void submitComment(unit, text);
      });
      card.append(form);
    }

    // 9. Inline Reject form
    if (rejectingUnitId === unit.id) {
      const form = el(documentRef, "form", "dk-stack dk-stack--tight promo-unit__inline-form");
      const rejLabel = el(documentRef, "label", "dk-label", "Reason for rejecting (optional)");
      const rejInput = el(documentRef, "input", "dk-input");
      rejInput.type = "text";
      rejInput.placeholder = "Why reject this unit?";
      rejLabel.append(rejInput);

      const formActions = el(documentRef, "div", "dk-cluster");
      const confirmBtn = el(documentRef, "button", "dk-button dk-button--danger dk-button--sm", "Confirm reject");
      confirmBtn.type = "submit";
      const cancelBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Cancel");
      cancelBtn.type = "button";
      cancelBtn.addEventListener("click", () => {
        rejectingUnitId = null;
        paint();
      });
      formActions.append(confirmBtn, cancelBtn);
      form.append(rejLabel, formActions);
      form.addEventListener("submit", (event) => {
        event.preventDefault();
        void rejectWithNote(unit, rejInput.value.trim());
      });
      card.append(form);
    }

    // 10. Collapsed Details (internal metadata hidden by default)
    const details = el(documentRef, "details", "promo-unit__details");
    details.append(el(documentRef, "summary", "promo-unit__details-summary", "Details"));
    const dl = el(documentRef, "dl", "promo-unit__meta-list");
    const originText = `${ORIGIN_LABEL[unit.origin?.type] || "Custom"}${unit.origin?.ref ? ` · ${unit.origin.ref}` : ""}`;
    dl.append(metaRow("Origin", documentRef.createTextNode(originText)));
    dl.append(metaRow("Unit ID", el(documentRef, "span", "dk-mono", unit.id)));
    dl.append(metaRow("Occasion", el(documentRef, "span", "dk-mono", unit.occasionKey)));
    if (unit.blockedBy) dl.append(metaRow("Blocked by", documentRef.createTextNode(unit.blockedBy)));
    if (unit.typefully?.draftId) dl.append(metaRow("Typefully draft", el(documentRef, "span", "dk-mono", unit.typefully.draftId)));
    if (unit.typefully?.postId) dl.append(metaRow("Typefully post", el(documentRef, "span", "dk-mono", unit.typefully.postId)));
    if (unit.copiedFrom) dl.append(metaRow("Copied from", el(documentRef, "span", "dk-mono", unit.copiedFrom)));
    if (unit.covers?.length) {
      const cov = el(documentRef, "span", "dk-cluster");
      for (const key of unit.covers) {
        const title = plan.occasions.find((item) => item.key === key)?.title || key;
        cov.append(linkTo(`/promotion?occasion=${encodeURIComponent(key)}`, title));
      }
      dl.append(metaRow("Also covers", cov));
    }
    if (unit.notes) dl.append(metaRow("Internal notes", el(documentRef, "span", "promo-unit__notes", unit.notes)));
    details.append(dl);
    card.append(details);

    return card;
  }

  function occasionSection(occasion, channelLabel) {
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
      for (const unit of units) stack.append(unitCard(unit, occasion, channelLabel, { showOccasion: false }));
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

    const tabs = el(documentRef, "div", "dk-tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Promotion views");

    const reviewTab = el(documentRef, "button", "dk-tab");
    reviewTab.type = "button";
    reviewTab.setAttribute("role", "tab");
    reviewTab.setAttribute("aria-selected", String(activeView === "review"));
    reviewTab.append(documentRef.createTextNode("Needs approval "), el(documentRef, "span", "dk-count", String(reviewCount)));
    reviewTab.addEventListener("click", () => {
      activeView = "review";
      paint();
    });

    const occasionsTab = el(documentRef, "button", "dk-tab");
    occasionsTab.type = "button";
    occasionsTab.setAttribute("role", "tab");
    occasionsTab.setAttribute("aria-selected", String(activeView === "occasions"));
    occasionsTab.textContent = "By occasion";
    occasionsTab.addEventListener("click", () => {
      activeView = "occasions";
      paint();
    });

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
      gapsLabel.append(gapsOnly, documentRef.createTextNode(" Only occasions with gaps"));
      const checks = el(documentRef, "div", "dk-cluster promo-toolbar__checks");
      checks.append(readyLabel, gapsLabel);
      bar.append(checks);
    }

    return bar;
  }

  function reviewQueueUnits() {
    const seen = new Set();
    const items = [];
    for (const occasion of plan.occasions || []) {
      for (const unit of occasion.units || []) {
        if (seen.has(unit.id)) continue;
        if (!isReadyForApproval(unit)) continue;
        if (filters.channel && unit.channel !== filters.channel) continue;
        seen.add(unit.id);
        items.push({ unit, occasion });
      }
    }
    return items.sort(
      (a, b) =>
        a.unit.plannedDate.localeCompare(b.unit.plannedDate) ||
        String(a.unit.plannedTime || "").localeCompare(String(b.unit.plannedTime || "")) ||
        a.unit.id.localeCompare(b.unit.id),
    );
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
    const allReviewItems = reviewQueueUnits();
    content.append(toolbar(channels, allReviewItems.length));

    if (activeView === "review") {
      if (!allReviewItems.length) {
        const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
        empty.append(
          el(documentRef, "p", "dk-empty__title", "Nothing awaiting approval"),
          el(documentRef, "p", "dk-empty__desc", "All ready drafts with copy have been reviewed. Switch to By occasion to see the full plan."),
        );
        content.append(empty);
      } else {
        const list = el(documentRef, "div", "dk-stack promo-unit-list");
        for (const { unit, occasion } of allReviewItems) {
          list.append(unitCard(unit, occasion, channelLabel, { showOccasion: true }));
        }
        content.append(list);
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
      for (const occasion of items) group.append(occasionSection(occasion, channelLabel));
      content.append(group);
    }
    if (!shown.length) {
      const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
      empty.append(el(documentRef, "p", "dk-empty__title", "No occasions match"));
      content.append(empty);
    }
    globalThis.scrollTo?.(0, scrollY);
  }

  async function renderPromotionSurface() {
    documentList.replaceChildren();
    setRouteTitle("Promotion");
    const surface = el(documentRef, "section", "dk-stack promotion-surface");
    surface.append(createPageHeader({
      title: "Promotion",
      subtitle: "Review copy ready for approval, or browse the full plan by occasion.",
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
    const requested = new URLSearchParams(globalThis.location?.search || "").get("occasion");
    if (requested) {
      activeView = "occasions";
      openKeys.add(requested);
    }
    paint();
    await load();
    paint();
    if (requested) {
      documentList.querySelector(`[data-occasion-key="${CSS.escape(requested)}"]`)?.scrollIntoView({ block: "start" });
    }
  }

  return { renderPromotionSurface, refreshPromotionBadge };
}

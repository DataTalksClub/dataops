/**
 * Promo unit card: one unit's preview, status rail, actions, note, thread,
 * the inline Edit/Comment/Reject forms and the overflow menu.
 *
 *   const renderUnitCard = createUnitCardRenderer({ documentRef, plan, viewer, actions, state });
 *   const card = renderUnitCard(unit, occasion, { showOccasion });  // HTMLElement
 *
 * Create a renderer per paint: it reads `plan` and `viewer` as given.
 *
 * documentRef  Document used to create elements.
 * plan         The `/api/promotion/plan` payload. Uses `plan.channels`
 *              (channel labels) and `plan.occasions` ("Also for" titles).
 * viewer       `plan.viewer`. `viewer.owner` gates Approve and Reject.
 *
 * actions      Callbacks the card invokes; the surface owns requests,
 *              notices and repainting.
 *   approve(unit)                     POST approve. Returns a promise.
 *   reject(unit, note)                POST reject with an optional note.
 *   saveEdit(unit, title, body)       PATCH the unit's title and copy.
 *   submitComment(unit, body)         POST a comment.
 *   openCopyDialog(units, occasion)   Open the "Copy to…" dialog for these
 *                                     units, copying from `occasion`.
 *   navigateToOccasion(occasionKey)   Show that campaign in the plan
 *                                     (the campaign link's click).
 *   notify(message)                   Show a status message and repaint.
 *   repaint()                         Re-render after a `state` change.
 *
 * state        Which unit has an inline form open. At most one of the three
 *              is non-null; the card sets the other two to null when it
 *              opens one, then calls `actions.repaint()`.
 *   editingUnitId      string | null  (get/set)
 *   commentingUnitId   string | null  (get/set)
 *   rejectingUnitId    string | null  (get/set)
 *
 * Successful actions are expected to clear all three (the surface does this
 * in its `act` wrapper); the card's Cancel buttons clear their own.
 */
import { channelPreviewKind, createPostPreview } from "./promotion-preview.js";

export const STATUS_LABEL = {
  draft: "Draft · awaiting Alexey",
  "changes-requested": "Changes requested",
  approved: "Approved",
  rejected: "Rejected",
  scheduled: "Scheduled",
  published: "Published",
};
export const STATUS_TONE = { draft: "warning", "changes-requested": "warning", approved: "info", rejected: "danger", scheduled: "info", published: "success" };

export function el(documentRef, tag, className, text = "") {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

export function shortDate(iso) {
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

export function hasUnitCopy(unit) {
  return Boolean(typeof unit?.body === "string" && unit.body.trim());
}

export function createBadge(documentRef, text, tone) {
  return el(documentRef, "span", `dk-badge${tone ? ` dk-badge--${tone}` : ""}`, text);
}

export function createLink(documentRef, href, text, external = false) {
  const anchor = el(documentRef, "a", "promo-link", text);
  anchor.href = href;
  if (external) {
    anchor.target = "_blank";
    anchor.rel = "noopener";
  }
  return anchor;
}

export function createUnitCardRenderer({ documentRef, plan, viewer, actions, state }) {
  const channels = plan?.channels || [];
  const channelLabel = (id) => channels.find((item) => item.id === id)?.label || id;
  const badge = (text, tone) => createBadge(documentRef, text, tone);
  const linkTo = (href, text, external = false) => createLink(documentRef, href, text, external);

  function unitOverflowMenu(unit) {
    const wrap = el(documentRef, "div", "promo-unit__more");
    const trigger = el(documentRef, "button", "dk-icon-button dk-icon-button--sm promo-unit__more-trigger", "⋯");
    trigger.type = "button";
    trigger.setAttribute("aria-label", "More");
    trigger.setAttribute("aria-haspopup", "menu");
    trigger.setAttribute("aria-expanded", "false");
    const menu = el(documentRef, "div", "dk-menu promo-unit__more-menu");
    menu.setAttribute("role", "menu");
    menu.hidden = true;

    const onOutside = (event) => {
      if (!wrap.contains?.(event.target)) close();
    };
    function open() {
      menu.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      documentRef.addEventListener?.("pointerdown", onOutside, true);
      menu.querySelector(".dk-menu__item")?.focus?.();
    }
    function close({ restoreFocus = false } = {}) {
      if (menu.hidden) return;
      menu.hidden = true;
      trigger.setAttribute("aria-expanded", "false");
      documentRef.removeEventListener?.("pointerdown", onOutside, true);
      if (restoreFocus) trigger.focus?.();
    }
    trigger.addEventListener("click", () => (menu.hidden ? open() : close()));
    menu.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close({ restoreFocus: true });
    });

    const copyId = el(documentRef, "button", "dk-menu__item", "Copy unit ID");
    copyId.type = "button";
    copyId.setAttribute("role", "menuitem");
    copyId.addEventListener("click", async () => {
      close({ restoreFocus: true });
      let message;
      const clipboard = globalThis.navigator?.clipboard;
      if (!clipboard?.writeText) {
        message = "Clipboard is unavailable in this browser";
      } else {
        try {
          await clipboard.writeText(unit.id);
          message = "Unit ID copied";
        } catch (caught) {
          message = `Could not copy unit ID: ${caught?.message || "clipboard blocked"}`;
        }
      }
      actions.notify(message);
    });
    menu.append(copyId);
    wrap.append(trigger, menu);
    return wrap;
  }

  function unitNote(text) {
    const note = el(documentRef, "div", "promo-unit__note");
    note.append(el(documentRef, "div", "promo-unit__note-label", "Note"));
    const body = el(documentRef, "p", "promo-unit__note-body", text);
    note.append(body);
    // Roughly more than three rail lines: offer a toggle instead of measuring.
    if (text.length > 120 || text.split("\n").length > 3) {
      body.className = "promo-unit__note-body promo-unit__note-body--clamped";
      const toggle = el(documentRef, "button", "promo-unit__note-toggle", "more");
      toggle.type = "button";
      toggle.setAttribute("aria-expanded", "false");
      toggle.addEventListener("click", () => {
        const expanded = toggle.getAttribute("aria-expanded") !== "true";
        toggle.setAttribute("aria-expanded", String(expanded));
        toggle.textContent = expanded ? "less" : "more";
        body.className = expanded ? "promo-unit__note-body" : "promo-unit__note-body promo-unit__note-body--clamped";
      });
      note.append(toggle);
    }
    return note;
  }

  function unitCard(unit, occasion, { showOccasion = false } = {}) {
    const card = el(documentRef, "article", `dk-card promo-unit promo-unit--${unit.status}`);
    card.dataset.unitId = unit.id;
    const layout = el(documentRef, "div", "promo-unit__layout");
    const main = el(documentRef, "div", "promo-unit__main");
    const rail = el(documentRef, "div", "promo-unit__rail");
    layout.append(main, rail);
    card.append(layout);

    // Main column: muted internal title, then the post exactly as it will read.
    // Email previews show the title as the subject, so the label is only kept
    // for screen readers there.
    const isEmail = channelPreviewKind(unit.channel) === "email";
    main.append(el(documentRef, "h3", `promo-unit__title${isEmail ? " dk-visually-hidden" : ""}`, unit.title));

    if (state.editingUnitId === unit.id) {
      main.append(editForm(unit));
    } else if (hasUnitCopy(unit)) {
      main.append(createPostPreview(documentRef, unit, { channelId: unit.channel, channelLabel: channelLabel(unit.channel) }));
    } else {
      main.append(el(documentRef, "div", "dk-card dk-card--muted promo-unit__empty", "No text yet — waiting for copy."));
    }

    // Rail 1. Status badges, channel, date/time
    const head = el(documentRef, "div", "promo-unit__head");
    const badges = el(documentRef, "div", "dk-cluster promo-unit__badges");
    const statusLabel = unit.status === "approved" && !unit.blockedBy ? "Approved · queued" : STATUS_LABEL[unit.status];
    badges.append(badge(statusLabel || unit.status, STATUS_TONE[unit.status]));
    if (unit.blockedBy) badges.append(badge(`Blocked: ${unit.blockedBy}`, "warning"));
    if (unit.publishedWithoutApproval) badges.append(badge("Published without approval", "danger"));
    const when = el(documentRef, "div", "promo-unit__when");
    when.append(el(documentRef, "span", "promo-unit__channel", channelLabel(unit.channel)));
    const dateText = `${shortDate(unit.plannedDate)}${unit.plannedTime ? ` · ${unit.plannedTime}` : ""}`;
    when.append(el(documentRef, "span", "dk-mono promo-unit__date", dateText));
    head.append(badges, when);
    rail.append(head);

    // Rail 2. Occasion link (in Needs approval view)
    const context = el(documentRef, "div", "promo-unit__context");
    if (showOccasion && occasion) {
      const occLine = el(documentRef, "p", "promo-unit__occasion");
      const occLink = linkTo(`/promotion?occasion=${encodeURIComponent(occasion.key)}`, `${occasion.title} · ${shortDate(occasion.date)}`);
      occLink.addEventListener("click", (event) => {
        event.preventDefault();
        actions.navigateToOccasion(occasion.key);
      });
      occLine.append(occLink);
      context.append(occLine);
    }

    if (unit.covers?.length) {
      const covers = el(documentRef, "p", "promo-unit__covers", "Also for: ");
      unit.covers.forEach((key, index) => {
        const title = plan.occasions.find((item) => item.key === key)?.title || key;
        if (index) covers.append(", ");
        covers.append(linkTo(`/promotion?occasion=${encodeURIComponent(key)}`, title));
      });
      context.append(covers);
    }
    if (context.children.length) rail.append(context);

    // Rail 3. Actions: Approve leads, secondary actions below, then links
    const actionBar = el(documentRef, "div", "promo-unit__actions");
    const isOwner = Boolean(viewer?.owner);
    const inlineFormOpen = state.editingUnitId === unit.id || state.commentingUnitId === unit.id || state.rejectingUnitId === unit.id;
    if (isOwner && (unit.status === "draft" || unit.status === "rejected")) {
      const ok = el(documentRef, "button", `dk-button ${inlineFormOpen ? "dk-button--secondary" : "dk-button--primary"} dk-button--sm promo-unit__approve`, "Approve");
      ok.type = "button";
      ok.addEventListener("click", () => actions.approve(unit));
      actionBar.append(ok);
    }

    const editBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", state.editingUnitId === unit.id ? "Editing…" : "Edit");
    editBtn.type = "button";
    editBtn.setAttribute("aria-expanded", String(state.editingUnitId === unit.id));
    editBtn.addEventListener("click", () => {
      state.editingUnitId = state.editingUnitId === unit.id ? null : unit.id;
      state.commentingUnitId = null;
      state.rejectingUnitId = null;
      actions.repaint();
    });
    actionBar.append(editBtn);

    const commentBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Comment");
    commentBtn.type = "button";
    commentBtn.setAttribute("aria-expanded", String(state.commentingUnitId === unit.id));
    commentBtn.addEventListener("click", () => {
      state.commentingUnitId = state.commentingUnitId === unit.id ? null : unit.id;
      state.editingUnitId = null;
      state.rejectingUnitId = null;
      actions.repaint();
    });
    actionBar.append(commentBtn);

    if (isOwner && ["draft", "approved", "scheduled"].includes(unit.status)) {
      const no = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Reject");
      no.type = "button";
      no.setAttribute("aria-expanded", String(state.rejectingUnitId === unit.id));
      no.addEventListener("click", () => {
        state.rejectingUnitId = state.rejectingUnitId === unit.id ? null : unit.id;
        state.editingUnitId = null;
        state.commentingUnitId = null;
        actions.repaint();
      });
      actionBar.append(no);
    }

    const copy = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Copy to…");
    copy.type = "button";
    copy.addEventListener("click", () => actions.openCopyDialog([unit], occasion));
    actionBar.append(copy);

    const links = el(documentRef, "div", "dk-cluster promo-unit__links");
    const typefully = unit.typefully || {};
    if (typefully.url) links.append(linkTo(typefully.url, "Post", true));
    if (unit.externalUrl) links.append(linkTo(unit.externalUrl, "Link", true));
    if (unit.taskId) links.append(linkTo(`/tasks?taskId=${encodeURIComponent(unit.taskId)}`, "Task"));
    if (links.children.length) actionBar.append(links);
    rail.append(actionBar);

    // Rail 4. Internal note (context for the reviewer, never published)
    if (unit.notes) rail.append(unitNote(unit.notes));

    // Rail 5. Comments & rejection note, then the inline Comment/Reject forms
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
      rail.append(thread);
    }

    if (state.commentingUnitId === unit.id) rail.append(commentForm(unit));
    if (state.rejectingUnitId === unit.id) rail.append(rejectForm(unit));

    // Rail 6. Overflow: internal identifiers stay off the card
    rail.append(unitOverflowMenu(unit));

    return card;
  }

  function editForm(unit) {
    const form = el(documentRef, "form", "dk-stack dk-stack--tight promo-unit__inline-form promo-unit__inline-form--edit");
    const titleLabel = el(documentRef, "label", "dk-label", "Title");
    const titleInput = el(documentRef, "input", "dk-input");
    titleInput.type = "text";
    titleInput.value = unit.title || "";
    titleInput.required = true;
    titleLabel.append(titleInput);

    const bodyLabel = el(documentRef, "label", "dk-label", "Post / email text");
    const bodyArea = el(documentRef, "textarea", "dk-textarea");
    bodyArea.rows = 10;
    bodyArea.value = unit.body || "";
    bodyArea.placeholder = "Write the exact copy for this platform…";
    bodyLabel.append(bodyArea);

    const formActions = el(documentRef, "div", "dk-cluster");
    const saveBtn = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Save");
    saveBtn.type = "submit";
    const cancelBtn = el(documentRef, "button", "dk-button dk-button--secondary dk-button--sm", "Cancel");
    cancelBtn.type = "button";
    cancelBtn.addEventListener("click", () => {
      state.editingUnitId = null;
      actions.repaint();
    });
    formActions.append(saveBtn, cancelBtn);
    form.append(titleLabel, bodyLabel, formActions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void actions.saveEdit(unit, titleInput.value.trim(), bodyArea.value);
    });
    return form;
  }

  function commentForm(unit) {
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
      state.commentingUnitId = null;
      actions.repaint();
    });
    formActions.append(postBtn, cancelBtn);
    form.append(commentLabel, formActions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = commentArea.value.trim();
      if (!text) return;
      void actions.submitComment(unit, text);
    });
    return form;
  }

  function rejectForm(unit) {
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
      state.rejectingUnitId = null;
      actions.repaint();
    });
    formActions.append(confirmBtn, cancelBtn);
    form.append(rejLabel, formActions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void actions.reject(unit, rejInput.value.trim());
    });
    return form;
  }

  return unitCard;
}

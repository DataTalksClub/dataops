/**
 * Promo unit card: one unit's preview, status rail, actions, change request,
 * note, thread, the inline Edit/Request changes/Reject forms, the "Add a
 * note…" input and the overflow menu.
 *
 *   const renderUnitCard = createUnitCardRenderer({ documentRef, plan, viewer, actions, state });
 *   const card = renderUnitCard(unit, occasion, { showOccasion });  // HTMLElement
 *
 * Create a renderer per paint: it reads `plan` and `viewer` as given.
 *
 * documentRef  Document used to create elements.
 * plan         The `/api/promotion/plan` payload. Uses `plan.channels`
 *              (channel labels) and `plan.occasions` ("Also for" titles).
 * viewer       `plan.viewer`. `viewer.owner` gates Approve, Request changes,
 *              Reject and "Save and approve".
 *
 * Rail actions: Approve (primary), Request changes, Edit. The ⋯ menu holds
 * Reject, Copy to…, Copy nudge (only while changes are requested) and Copy
 * unit ID. A comment is the "Add a note…" input under the thread. A blocker
 * (`blockedBy`) holds a draft out of Review and an approved unit out of the
 * queue, but it never hides Approve or Request changes from an owner: the
 * rail shows a Blocked callout with the reason and a Clear blocker action,
 * and approving clears the blocker. Internal notes show as a muted Note
 * clamped to two lines, with more/less for the rest.
 *
 * Change requests (`unit.changeRequest = { by, at, body, previous: { title,
 * body }, revisedAt?, revisedBy? }`):
 *   status "changes-requested"        "Changes requested · waiting on Mira"
 *                                     badge, the request quoted, a hint.
 *   status "draft" with `revisedAt`   "Revised" badge, the request quoted, and
 *                                     a "Show changes" word diff of
 *                                     `previous.body` against the current body.
 *
 * actions      Callbacks the card invokes; the surface owns requests,
 *              notices and repainting.
 *   approve(unit)                     POST approve. Returns a promise.
 *   requestChanges(unit, body)        POST request-changes with what should
 *                                     change; the unit goes to Mira.
 *   reject(unit, note)                POST reject with an optional note.
 *   saveEdit(unit, title, body)       PATCH the unit's title and copy.
 *   saveAndApprove(unit, title, body) PATCH the copy, then approve the saved
 *                                     version.
 *   clearBlocker(unit)                PATCH blockedBy to null: the unit
 *                                     leaves its blocked state as it is (a
 *                                     draft stays a draft, an approved unit
 *                                     is queued).
 *   submitComment(unit, body)         POST a comment (the "Add a note…" input).
 *   openCopyDialog(units, occasion)   Open the "Copy to…" dialog for these
 *                                     units, copying from `occasion`.
 *   navigateToCampaign(occasionKey)   Show that campaign in the schedule
 *                                     (the campaign link's click).
 *   notify(message)                   Show a status message and repaint.
 *   repaint()                         Re-render after a `state` change.
 *
 * state        Which unit has an inline form open. At most one of the three
 *              is non-null; the card sets the other two to null when it
 *              opens one, then calls `actions.repaint()`.
 *   editingUnitId      string | null  (get/set)
 *   requestingUnitId   string | null  (get/set)
 *   rejectingUnitId    string | null  (get/set)
 *
 * Successful actions are expected to clear all three (the surface does this
 * in its `act` wrapper); the card's Cancel buttons clear their own.
 */
import { changeRatio, diffWords, isRevised } from "./promotion-diff.js";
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

const APPROVABLE = ["draft", "rejected", "changes-requested"];
const REQUESTABLE = ["draft", "approved", "scheduled"];
const FORM_KEYS = ["editingUnitId", "requestingUnitId", "rejectingUnitId"];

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

/** The portal URL that opens this unit directly, whatever its occasion or day. */
export function unitLink(unitId) {
  return `${globalThis.location?.origin || ""}/promotion?unit=${encodeURIComponent(unitId)}`;
}

/** One line for Alexey to paste into his chat with Mira. */
export function nudgeMessage(unit) {
  const request = String(unit?.changeRequest?.body || "").replace(/\s+/g, " ").trim();
  return `Mira, please revise promo unit ${unit.id}${request ? `: ${request}` : ""} (dataops promotion requests)`;
}

export function createUnitCardRenderer({ documentRef, plan, viewer, actions, state }) {
  const channels = plan?.channels || [];
  const channelLabel = (id) => channels.find((item) => item.id === id)?.label || id;
  const badge = (text, tone) => createBadge(documentRef, text, tone);
  const linkTo = (href, text, external = false) => createLink(documentRef, href, text, external);
  const isOwner = Boolean(viewer?.owner);

  function approvalLabel(unit, saving = false) {
    const link = unit.typefully;
    const external = link?.managedDraftId !== link?.draftId
      || (!link?.managedDraftId && (link?.scheduledAt || link?.postId || link?.publishedAt));
    const syncs = channels.some((channel) => channel.id === unit.channel && channel.typefully)
      && !external && hasUnitCopy(unit);
    if (!syncs) return saving ? "Save and approve" : "Approve";
    if (unit.plannedTime) return saving ? "Save and schedule in Typefully" : "Approve and schedule in Typefully";
    return saving ? "Save and create a Typefully draft" : "Approve and create a Typefully draft";
  }

  function button(text, className = "dk-button dk-button--secondary dk-button--sm") {
    const node = el(documentRef, "button", className, text);
    node.type = "button";
    return node;
  }

  // Open one inline form (or close it if it is already open for this unit).
  function toggleForm(key, unit) {
    const opening = state[key] !== unit.id;
    for (const other of FORM_KEYS) state[other] = null;
    if (opening) state[key] = unit.id;
    actions.repaint();
  }

  async function copyText(text, success, failure) {
    const clipboard = globalThis.navigator?.clipboard;
    if (!clipboard?.writeText) return "Clipboard is unavailable in this browser";
    try {
      await clipboard.writeText(text);
      return success;
    } catch (caught) {
      return `${failure}: ${caught?.message || "clipboard blocked"}`;
    }
  }

  function unitOverflowMenu(unit, occasion) {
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

    function item(text, onSelect, className = "dk-menu__item") {
      const node = button(text, className);
      node.setAttribute("role", "menuitem");
      node.addEventListener("click", () => {
        close({ restoreFocus: true });
        onSelect();
      });
      menu.append(node);
      return node;
    }

    if (isOwner && unit.status !== "published" && unit.status !== "rejected") {
      const reject = item("Reject", () => toggleForm("rejectingUnitId", unit), "dk-menu__item promo-unit__menu-reject");
      reject.setAttribute("aria-expanded", String(state.rejectingUnitId === unit.id));
    }
    item("Copy to…", () => actions.openCopyDialog([unit], occasion));
    if (unit.status === "changes-requested" && unit.changeRequest) {
      item("Copy nudge", async () => {
        actions.notify(await copyText(nudgeMessage(unit), "Nudge for Mira copied", "Could not copy nudge"));
      });
    }
    item("Copy unit ID", async () => {
      actions.notify(await copyText(unit.id, "Unit ID copied", "Could not copy unit ID"));
    });
    wrap.append(trigger, menu);
    return wrap;
  }

  // Internal notes (inventory, source, template, timing): a muted Note,
  // clamped to two lines so metadata never reads as the content; more/less
  // shows the rest.
  function unitNote(text) {
    const note = el(documentRef, "div", "promo-unit__note");
    note.append(el(documentRef, "span", "promo-unit__note-label", "Note"));
    const body = el(documentRef, "p", "promo-unit__note-body", text);
    note.append(body);
    // Roughly more than two rail lines: offer a toggle instead of measuring.
    if (text.length > 80 || text.split("\n").length > 2) {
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

  // Stored slop-detect score (CLI-computed in phase 1; no Recalculate button).
  function slopScoreBlock(unit) {
    const slop = unit.slopScore;
    if (!slop) {
      if (unit.status !== "draft" && unit.status !== "changes-requested") return null;
      const empty = el(documentRef, "div", "promo-unit__slop promo-unit__slop--empty");
      empty.append(el(documentRef, "span", "promo-unit__slop-empty", "Slop score: not scored yet"));
      return empty;
    }
    const block = el(documentRef, "div", `promo-unit__slop${slop.stale ? " promo-unit__slop--stale" : ""}`);
    const head = el(documentRef, "div", "dk-cluster promo-unit__slop-head");
    const scoreValue = Number(slop.score);
    const scoreText = Number.isFinite(scoreValue) ? `Slop ${scoreValue.toFixed(2)}` : "Slop";
    const scoreTone = slop.stale ? "" : slop.pass ? "success" : "danger";
    const scoreBadge = badge(scoreText, scoreTone);
    scoreBadge.className += " dk-mono";
    head.append(scoreBadge);
    if (slop.stale) head.append(badge("Stale, edited since scoring", "warning"));
    block.append(head);

    const metaParts = [];
    if (slop.scoredAt) metaParts.push(`Scored ${berlinTimestamp(slop.scoredAt)}`);
    if (slop.band) metaParts.push(slop.band);
    if (metaParts.length) {
      block.append(el(documentRef, "div", "promo-unit__slop-meta", metaParts.join(" · ")));
    }

    const flagged = Array.isArray(slop.flaggedPhrases) ? slop.flaggedPhrases.filter(Boolean) : [];
    if (flagged.length) {
      block.append(el(documentRef, "p", "promo-unit__slop-flagged", `Flagged: ${flagged.join(", ")}`));
    }
    return block;
  }

  // The open change request, quoted, with who asked and what happens next.
  function changeRequestBlock(unit) {
    const request = unit.changeRequest;
    const block = el(documentRef, "div", "promo-unit__request");
    block.append(el(documentRef, "div", "promo-unit__request-meta", `${request.by} asked · ${berlinTimestamp(request.at)}`));
    block.append(el(documentRef, "blockquote", "promo-unit__request-body", request.body));
    if (unit.status === "changes-requested") {
      block.append(el(documentRef, "p", "promo-unit__request-hint", "Mira picks this up on her next run."));
    } else if (request.revisedAt) {
      const by = request.revisedBy ? `${request.revisedBy} · ` : "";
      block.append(el(documentRef, "p", "promo-unit__request-hint", `Revised by ${by}${berlinTimestamp(request.revisedAt)}`));
    }
    return block;
  }

  function diffView(before, after) {
    const segments = diffWords(before, after);
    if (changeRatio(segments) > 0.5) {
      const split = el(documentRef, "div", "promo-unit__diff promo-unit__diff--split");
      for (const [label, text, op] of [["Before", before, "del"], ["After", after, "add"]]) {
        const side = el(documentRef, "div", "promo-unit__diff-side");
        side.append(el(documentRef, "div", "promo-unit__diff-label", label));
        side.append(el(documentRef, "div", `promo-unit__diff-text promo-diff--${op}`, text || "(no text)"));
        split.append(side);
      }
      return split;
    }
    const inline = el(documentRef, "div", "promo-unit__diff");
    for (const segment of segments) {
      if (segment.op === "same") inline.append(segment.text);
      else inline.append(el(documentRef, segment.op === "add" ? "ins" : "del", `promo-diff--${segment.op}`, segment.text));
    }
    return inline;
  }

  // "Show changes": built on first open, then just shown and hidden.
  function showChangesToggle(unit) {
    const wrap = el(documentRef, "div", "promo-unit__changes");
    const toggle = button("Show changes", "dk-button dk-button--secondary dk-button--sm promo-unit__diff-toggle");
    toggle.setAttribute("aria-expanded", "false");
    let view = null;
    toggle.addEventListener("click", () => {
      const expanded = toggle.getAttribute("aria-expanded") !== "true";
      toggle.setAttribute("aria-expanded", String(expanded));
      toggle.textContent = expanded ? "Hide changes" : "Show changes";
      if (!view) {
        view = diffView(unit.changeRequest.previous?.body || "", unit.body || "");
        wrap.append(view);
      }
      view.hidden = !expanded;
    });
    wrap.append(toggle);
    return wrap;
  }

  // Why the unit is blocked, what that holds it out of, and the way out. The
  // reason is a sentence with an action on it, so it is a callout, not a
  // badge. A blocker explains; it never takes an owner's Approve away.
  function blockerCallout(unit) {
    const callout = el(documentRef, "div", "dk-callout dk-callout--warning promo-unit__blocker");
    const body = el(documentRef, "div", "dk-callout__body");
    body.append(el(documentRef, "p", "dk-callout__title", "Blocked"));
    body.append(el(documentRef, "p", "promo-unit__blocker-reason", unit.blockedBy));
    // What the blocker holds the unit out of (only a draft sits out of Review,
    // only an approved unit out of the queue), then the shortcut past it: an
    // owner's approval clears the blocker too.
    const held = unit.status === "draft"
      ? "Not in Review until the blocker is cleared."
      : unit.status === "approved" ? "Out of the queue until the blocker is cleared." : "";
    const shortcut = isOwner && APPROVABLE.includes(unit.status) ? "Approving clears it too." : "";
    const hint = [held, shortcut].filter(Boolean).join(" ");
    if (hint) body.append(el(documentRef, "p", "promo-unit__blocker-hint", hint));
    const buttons = el(documentRef, "div", "dk-callout__actions");
    const clear = button("Clear blocker", "dk-button dk-button--secondary dk-button--sm promo-unit__clear-blocker");
    clear.addEventListener("click", () => actions.clearBlocker(unit));
    buttons.append(clear);
    callout.append(body, buttons);
    return callout;
  }

  function unitCard(unit, occasion, { showOccasion = false } = {}) {
    const revised = isRevised(unit);
    const card = el(documentRef, "article", `dk-card promo-unit promo-unit--${unit.status}${revised ? " promo-unit--revised" : ""}`);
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

    const editing = state.editingUnitId === unit.id;
    if (editing) {
      main.append(editForm(unit));
    } else if (hasUnitCopy(unit)) {
      main.append(createPostPreview(documentRef, unit, { channelId: unit.channel, channelLabel: channelLabel(unit.channel) }));
    } else {
      main.append(el(documentRef, "div", "dk-card dk-card--muted promo-unit__empty", "No text yet — waiting for copy."));
    }
    if (revised && !editing) main.append(showChangesToggle(unit));

    // Rail 1. Status badges, channel, date/time
    const head = el(documentRef, "div", "promo-unit__head");
    const badges = el(documentRef, "div", "dk-cluster promo-unit__badges");
    if (revised) badges.append(badge("Revised", "info"));
    let statusLabel = STATUS_LABEL[unit.status];
    // A blocked draft waits on Mira, not on Alexey: never label it as
    // awaiting him. The Blocked callout below carries the reason and the
    // way out.
    if (unit.status === "draft" && unit.blockedBy) statusLabel = "Draft · blocked";
    if (unit.status === "approved" && !unit.blockedBy) statusLabel = "Approved · queued";
    if (unit.status === "changes-requested") statusLabel = "Changes requested · waiting on Mira";
    badges.append(badge(statusLabel || unit.status, STATUS_TONE[unit.status]));
    if (unit.publishedWithoutApproval) badges.append(badge("Published without approval", "danger"));
    const when = el(documentRef, "div", "promo-unit__when");
    when.append(el(documentRef, "span", "promo-unit__channel", channelLabel(unit.channel)));
    const dateText = `${shortDate(unit.plannedDate)}${unit.plannedTime ? ` · ${unit.plannedTime}` : ""}`;
    when.append(el(documentRef, "span", "dk-mono promo-unit__date", dateText));
    head.append(badges, when);
    rail.append(head);
    // Rail 1b. The blocker: why the unit is held back, and the way out.
    if (unit.blockedBy) rail.append(blockerCallout(unit));

    // Rail 2. Occasion link (in Needs approval view)
    const context = el(documentRef, "div", "promo-unit__context");
    if (showOccasion && occasion) {
      const occLine = el(documentRef, "p", "promo-unit__occasion");
      const occLink = linkTo(`/promotion?campaign=${encodeURIComponent(occasion.key)}`, `${occasion.title} · ${shortDate(occasion.date)}`);
      occLink.addEventListener("click", (event) => {
        event.preventDefault();
        actions.navigateToCampaign(occasion.key);
      });
      occLine.append(occLink);
      context.append(occLine);
    }

    if (unit.covers?.length) {
      const covers = el(documentRef, "p", "promo-unit__covers", "Also for: ");
      unit.covers.forEach((key, index) => {
        const title = plan.occasions.find((item) => item.key === key)?.title || key;
        if (index) covers.append(", ");
        covers.append(linkTo(`/promotion?campaign=${encodeURIComponent(key)}`, title));
      });
      context.append(covers);
    }
    if (context.children.length) rail.append(context);

    // Rail 2b. Stored slop score (or unscored empty state for drafts)
    const slopBlock = slopScoreBlock(unit);
    if (slopBlock) rail.append(slopBlock);

    // Rail 3. The open change request, quoted
    if (unit.changeRequest && (unit.status === "changes-requested" || revised)) rail.append(changeRequestBlock(unit));

    // Rail 4. Actions: Approve leads, then Request changes and Edit, then links.
    // A unit Alexey can edit lets him approve it, blocked or not: approving
    // clears the blocker, so a stale one can never cost a post its slot.
    const actionBar = el(documentRef, "div", "promo-unit__actions");
    const inlineFormOpen = FORM_KEYS.some((key) => state[key] === unit.id);
    if (isOwner && APPROVABLE.includes(unit.status)) {
      const ok = button(approvalLabel(unit), `dk-button ${inlineFormOpen ? "dk-button--secondary" : "dk-button--primary"} dk-button--sm promo-unit__approve`);
      ok.addEventListener("click", () => actions.approve(unit));
      actionBar.append(ok);
    }

    if (isOwner && REQUESTABLE.includes(unit.status)) {
      const requesting = state.requestingUnitId === unit.id;
      const req = button("Request changes");
      req.setAttribute("aria-expanded", String(requesting));
      req.addEventListener("click", () => toggleForm("requestingUnitId", unit));
      actionBar.append(req);
    }

    const editBtn = button(editing ? "Editing…" : "Edit");
    editBtn.setAttribute("aria-expanded", String(editing));
    editBtn.addEventListener("click", () => toggleForm("editingUnitId", unit));
    actionBar.append(editBtn);

    // The unit's own portal URL (?unit=<id>), shareable whatever its occasion.
    const copyLink = button("Copy link", "dk-button dk-button--secondary dk-button--sm promo-unit__copy-link");
    copyLink.setAttribute("aria-label", `Copy link to “${unit.title}”`);
    copyLink.addEventListener("click", async () => {
      actions.notify(await copyText(unitLink(unit.id), "Link copied", "Could not copy link"));
    });
    actionBar.append(copyLink);

    const links = el(documentRef, "div", "dk-cluster promo-unit__links");
    const typefully = unit.typefully || {};
    if (typefully.url) links.append(linkTo(typefully.url, "Post", true));
    if (unit.externalUrl) links.append(linkTo(unit.externalUrl, "Link", true));
    if (unit.taskId) links.append(linkTo(`/tasks?taskId=${encodeURIComponent(unit.taskId)}`, "Task"));
    if (links.children.length) actionBar.append(links);
    rail.append(actionBar);

    if (state.requestingUnitId === unit.id) rail.append(requestForm(unit));
    if (state.rejectingUnitId === unit.id) rail.append(rejectForm(unit));

    // Rail 5. Comments & rejection note, then the always-present note input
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
        const isRequest = item.kind === "change-request";
        const row = el(documentRef, "div", `promo-unit__comment${isRequest ? " promo-unit__comment--request" : ""}`);
        row.append(
          el(documentRef, "div", "promo-unit__comment-meta", `${item.by}${isRequest ? " · requested changes" : ""} · ${berlinTimestamp(item.at)}`),
          el(documentRef, "p", "promo-unit__comment-body", item.body),
        );
        thread.append(row);
      }
      rail.append(thread);
    }
    rail.append(noteInput(unit));

    // Rail 6. Internal note (inventory, source, template context): never
    // published, clamped so it never reads as the content.
    if (unit.notes) rail.append(unitNote(unit.notes));

    // Rail 7. Overflow: rare actions and internal identifiers stay off the card
    rail.append(unitOverflowMenu(unit, occasion));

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

    const scheduleRow = el(documentRef, "div", "dk-cluster");
    const dateLabel = el(documentRef, "label", "dk-label", "Planned date");
    const dateInput = el(documentRef, "input", "dk-input");
    dateInput.type = "date";
    dateInput.value = unit.plannedDate || "";
    dateInput.required = true;
    dateLabel.append(dateInput);

    const timeLabel = el(documentRef, "label", "dk-label", "Planned time (Berlin)");
    const timeInput = el(documentRef, "input", "dk-input");
    timeInput.type = "time";
    timeInput.value = unit.plannedTime || "";
    timeLabel.append(timeInput);
    scheduleRow.append(dateLabel, timeLabel);

    const bodyLabel = el(documentRef, "label", "dk-label", "Post / email text");
    const bodyArea = el(documentRef, "textarea", "dk-textarea");
    bodyArea.rows = 10;
    bodyArea.value = unit.body || "";
    bodyArea.placeholder = "Write the exact copy for this platform…";
    bodyLabel.append(bodyArea);

    const schedulePatch = () => {
      const plannedDate = dateInput.value;
      const plannedTime = timeInput.value;
      if (plannedDate === (unit.plannedDate || "") && plannedTime === (unit.plannedTime || "")) return undefined;
      return { plannedDate, plannedTime };
    };

    const formActions = el(documentRef, "div", "dk-cluster");
    const canApprove = isOwner && APPROVABLE.includes(unit.status);
    if (canApprove) {
      const saveApproveBtn = button(approvalLabel(unit, true), "dk-button dk-button--primary dk-button--sm promo-unit__save-approve");
      const refreshApproveLabel = () => {
        saveApproveBtn.textContent = approvalLabel(
          { ...unit, body: bodyArea.value, plannedTime: timeInput.value || undefined },
          true,
        );
      };
      bodyArea.addEventListener("input", refreshApproveLabel);
      timeInput.addEventListener("input", refreshApproveLabel);
      saveApproveBtn.addEventListener("click", () => {
        const schedule = schedulePatch();
        if (schedule) void actions.saveAndApprove(unit, titleInput.value.trim(), bodyArea.value, schedule);
        else void actions.saveAndApprove(unit, titleInput.value.trim(), bodyArea.value);
      });
      formActions.append(saveApproveBtn);
    }
    const saveBtn = el(documentRef, "button", `dk-button ${canApprove ? "dk-button--secondary" : "dk-button--primary"} dk-button--sm`, "Save");
    saveBtn.type = "submit";
    const cancelBtn = button("Cancel");
    cancelBtn.addEventListener("click", () => {
      state.editingUnitId = null;
      actions.repaint();
    });
    formActions.append(saveBtn, cancelBtn);
    form.append(titleLabel, scheduleRow, bodyLabel, formActions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const schedule = schedulePatch();
      if (schedule) void actions.saveEdit(unit, titleInput.value.trim(), bodyArea.value, schedule);
      else void actions.saveEdit(unit, titleInput.value.trim(), bodyArea.value);
    });
    return form;
  }

  function requestForm(unit) {
    const form = el(documentRef, "form", "dk-stack dk-stack--tight promo-unit__inline-form promo-unit__inline-form--request");
    const label = el(documentRef, "label", "dk-label", "What should change?");
    const area = el(documentRef, "textarea", "dk-textarea");
    area.rows = 3;
    area.required = true;
    area.placeholder = "Shorter hook, mention the date, drop the emoji…";
    label.append(area);

    const formActions = el(documentRef, "div", "dk-cluster");
    const sendBtn = el(documentRef, "button", "dk-button dk-button--primary dk-button--sm", "Send to Mira");
    sendBtn.type = "submit";
    const cancelBtn = button("Cancel");
    cancelBtn.addEventListener("click", () => {
      state.requestingUnitId = null;
      actions.repaint();
    });
    formActions.append(sendBtn, cancelBtn);
    form.append(label, formActions);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = area.value.trim();
      if (!text) return;
      void actions.requestChanges(unit, text);
    });
    return form;
  }

  // A comment: a note on the thread that asks nobody to act.
  function noteInput(unit) {
    const form = el(documentRef, "form", "promo-unit__add-note");
    const input = el(documentRef, "input", "dk-input promo-unit__add-note-input");
    input.type = "text";
    input.placeholder = "Add a note…";
    input.setAttribute("aria-label", "Add a note");
    form.append(input);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      const text = input.value.trim();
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
    const cancelBtn = button("Cancel");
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

// The post in focus on the Content queue as a record (dakit record detail)
// inside the queue's detail pane. The pane's head carries the way back, the
// post's name and the queue position; the record starts at its context line:
//
//   context   what it is and where it goes, then its campaign as a link
//   state     one badge (a second only for "N days late"), the planned time
//             and how far that is from the event
//   actions   Request changes and Edit; everything else in the More menu,
//             Reject last and behind a confirmation
//   Next      what is expected now, said once, with the one filled button
//             (Approve) or the one thing left to do
//   preview   the post as it will look (or the editor, or the diff)
//   rows      Slop score, Corrections and Details, closed, each saying what
//             is inside
//
// Text posts (promotion-unit-card.js) and short videos (promotion-video.js)
// share this frame. Buttons carry data-act so the queue's keys can press them.
import { createDisclosureMemory, recordLayout } from "../core/record.js";
import { approvalBadgeInfo, campaignOf, dayDiff, deliveryLine, leadText, plural, scheduleModeInfo, unitStatus } from "./promotion-queue.js";
import { el, hasUnitCopy, isRevised, needsReview, shortDate, stamp } from "./promotion-unit-card.js";

export const APPROVABLE = ["draft", "rejected", "changes-requested"];
export const REQUESTABLE = ["draft", "approved", "scheduled"];
export const REOPENABLE = ["approved", "rejected", "changes-requested"];
const SENT = ["approved", "scheduled", "published"];

const capital = (text) => text.charAt(0).toUpperCase() + text.slice(1);
const joined = (parts) => parts.filter(Boolean).join(" · ");
export const campaignHref = (key) => `/campaigns/${encodeURIComponent(key)}`;

/** What the pane says when the link names a post the plan does not have: which one, why, and the way on. */
export function missingPost(documentRef, id, hasQueue, onOpen) {
  const open = el(documentRef, "button", "dk-button dk-button--secondary", hasQueue ? "Open the first post to review" : "Show all posts");
  open.type = "button";
  open.dataset.promoMissing = id;
  open.addEventListener("click", onOpen);
  return [
    el(documentRef, "p", "dk-empty__title", "This post is not in the content plan"),
    el(documentRef, "p", "dk-empty__desc", "It may have been deleted, or it went out before the days the plan covers."),
    open,
  ];
}

/** The state line's badges: the lifecycle state, and "N days late" when the planned day has passed. */
export function postBadges(unit, today) {
  let state;
  if (needsReview(unit)) state = { label: isRevised(unit) ? "Rewritten" : "Needs you", tone: "info" };
  else if (unit.status === "rejected") state = { label: "Rejected", tone: "danger" };
  else {
    const status = unitStatus(unit);
    state = { label: capital(status.word), tone: status.tone, ...(status.title ? { attrs: { title: status.title } } : {}) };
  }
  const late = today && unit.plannedDate && !["published", "rejected"].includes(unit.status) ? dayDiff(today, unit.plannedDate) : 0;
  return late > 0 ? [state, { label: `${plural(late, "day")} late`, tone: "warning" }] : [state];
}

/**
 * What is expected next, said once: { text, meta, idle, act, filled }.
 * `act` names the band's one control (approve, reopen, clear-blocker, open)
 * and `filled` says whether it is the screen's filled button.
 */
export function postStep(unit, { owner = false, group = null, video = false, media = true, published = "" } = {}) {
  const copy = hasUnitCopy(unit);
  const canApprove = owner && APPROVABLE.includes(unit.status) && copy;
  const all = group ? `all ${group.length} posts` : "it";
  const note = unit.changeRequest?.body ? String(unit.changeRequest.body).trim() : "";
  const step = (text, more = {}) => ({ text, meta: "", idle: false, act: "", filled: false, ...more });
  if (unit.status === "published") return step("Nothing left to do: it is out", { idle: true, act: published ? "open" : "" });
  if (unit.status === "rejected") return step("Nothing left to do: it will not go out", { idle: true, act: owner && copy ? "reopen" : "" });
  if (unit.status === "changes-requested") {
    return step("Mira rewrites it on her next run", { meta: note ? `You asked: ${note}` : "", act: owner && copy ? "reopen" : "" });
  }
  if (unit.blockedBy) {
    return step(`Blocked: ${unit.blockedBy}`, canApprove
      ? { meta: "Approving it clears the blocker", act: "approve", filled: true }
      : { act: owner ? "clear-blocker" : "" });
  }
  if (unit.status === "draft" && !copy) return step(video ? "Mira hasn't written the captions yet" : "Mira hasn't written this yet", { idle: true });
  if (unit.status === "draft") {
    if (!owner) return step("Waiting for the owner's review", { idle: true });
    if (video && !media) return step("Attach the video, then approve it", { act: "approve", filled: true });
    return isRevised(unit)
      ? step(`Mira rewrote it: approve ${all}, or ask again`, { meta: note ? `You asked: ${note}` : "", act: "approve", filled: true })
      : step(`Approve ${all}, or ask for changes`, { act: "approve", filled: true });
  }
  if (video) {
    const done = Object.values(unit.publishedUrls || {}).filter(Boolean).length;
    return step(done ? "Post the rest by hand, then paste each link below" : "Post it by hand on each platform, then paste each link below", {
      meta: done ? `Out on ${done} of 3` : "",
    });
  }
  if (unit.status === "approved" && unit.queueHold) return step(`Not in the scheduling queue: ${unit.queueHold}`);
  if (unit.status === "approved") return step("Nothing to do: it waits to be scheduled", { idle: true });
  return step("Nothing to do: it goes out on its own", { meta: "Changing it withdraws the approval", idle: true });
}

/** How it was approved, in words; "" for a post nobody has approved yet. */
function approvalText(unit) {
  const info = approvalBadgeInfo(unit);
  if (info.mark === "none" && !SENT.includes(unit.status)) return "";
  const who = unit.approvedBy || unit.approval?.by;
  const ref = unit.approvalRef || unit.approval?.ref;
  return [info.mark === "none" ? "None recorded" : info.label, who ? `by ${who}` : "", ref ? `ref ${ref}` : ""].filter(Boolean).join(", ");
}

/** The Details row: who schedules it and the evidence, how it was approved, what went out where. */
function detailsRow(documentRef, unit) {
  const mode = scheduleModeInfo(unit);
  const provider = unit.externalSchedule?.provider ? capital(unit.externalSchedule.provider) : "";
  const outside = (label, href, title = "") => {
    const link = el(documentRef, "a", "", label);
    link.href = href;
    link.target = "_blank";
    link.rel = "noopener";
    if (title) link.title = title;
    return link;
  };
  const scheduling = el(documentRef, "span", "", mode.label);
  scheduling.dataset.scheduleMode = mode.mode;
  let link = null;
  if (mode.mode === "typefully" && unit.typefully?.url) {
    link = outside("Open in Typefully", unit.typefully.url, unit.typefully.draftId ? `Typefully draft ${unit.typefully.draftId}` : "");
  } else if (mode.mode === "external" && mode.url) {
    const id = unit.externalSchedule?.externalId;
    link = outside(provider ? `Open in ${provider}` : "Open external schedule", mode.url, id ? `${provider || "External"} ID ${id}` : "");
  } else if (mode.mode === "manual" && unit.taskId) {
    link = el(documentRef, "a", "", "Owning task");
    link.href = `/tasks?taskId=${encodeURIComponent(unit.taskId)}`;
  }
  if (link) scheduling.append(" · ", link);
  const outbox = mode.mode !== "dataops-auto" ? ""
    : unit.status === "published" ? "Sent via the email outbox"
      : unit.emailOutbox?.status || unit.outboxId || unit.status === "scheduled" ? "Queued in the email outbox" : "";
  const went = unit.typefully?.publishedAt || unit.externalSchedule?.publishedAt || (unit.status === "published" ? unit.publishedAt : "");
  const due = went ? "" : unit.typefully?.scheduledAt || unit.externalSchedule?.scheduledAt || "";
  const approval = approvalText(unit);
  const approvalNode = approval ? el(documentRef, "span", "", approval) : "";
  if (approvalNode) approvalNode.dataset.approvalMark = approvalBadgeInfo(unit).mark;
  const facts = recordLayout.facts([
    ["Scheduling", scheduling],
    ["Email outbox", outbox],
    ["Scheduled for", due ? stamp(due) : ""],
    ["Went out", went ? stamp(went) : ""],
    ["Approval", approvalNode],
    ["By platform", deliveryLine(unit)],
  ], { document: documentRef });
  // Only who schedules it, and nothing to open: the row would say no more than its name.
  if (facts.children.length <= 2 && !link) return null;
  return {
    key: "details",
    title: "Details",
    meta: joined([
      mode.label,
      approval ? approvalBadgeInfo(unit).label.replace("Approval: none", "No approval recorded") : "",
      due ? `Scheduled ${stamp(due)}` : "",
      went ? `Out ${stamp(went)}` : "",
    ]),
    body: facts,
  };
}

/**
 * The record of one post.
 *
 *   unit, occasion, today   the post, its campaign and the plan's today
 *   owner, group            whether the viewer decides; the row's sibling units, or null
 *   ui, actions             the surface's view state and actions (promotion-unit-card.js)
 *   kind                    [{ text, warn?, sep? }]: what it is and where it goes
 *   mode                    "", "editing" or "requesting": a form in the pane's
 *                           foot has taken the place of the step
 *   edit                    { label, start } or null
 *   video, media            a short video, and whether its file is attached
 *   more                    extra More menu items from the caller
 *   callouts                node(s) that need a decision before the post (sync conflicts)
 *   sectionTitle, tools, content   the preview section, its head controls and its body
 *   rows                    [{ key, title, meta, body, open?, fallbackOpen? }] closed rows
 */
export function composePostRecord(documentRef, {
  unit, occasion = null, today = "", owner = false, group = null, ui, actions, kind = [], mode = "", edit = null,
  video = false, media = true, more = [], callouts = [], sectionTitle = "Preview", tools = [], content = [], rows = [], className = "",
}) {
  const doc = documentRef;
  const copy = hasUnitCopy(unit);
  const memory = (ui.rows ||= createDisclosureMemory());
  const published = unit.status === "published" ? unit.externalUrl || unit.typefully?.url || "" : "";
  const step = postStep(unit, { owner, group, video, media, published });
  const rejecting = ui.rejecting === unit.id && !mode;

  // ── Head ──
  const context = [];
  kind.forEach((part, at) => {
    if (at) context.push(part.sep || " · ");
    context.push(part.warn ? el(doc, "span", "promo-desk__missing", part.text) : part.text);
  });
  const campaign = campaignOf(occasion);
  if (campaign) {
    const link = el(doc, "a", "", campaign.title || "Campaign");
    link.href = campaignHref(campaign.key);
    link.dataset.campaignLink = campaign.key;
    context.push(context.length ? " · " : "", link);
  }
  const when = unit.plannedDate ? `${shortDate(unit.plannedDate)}${unit.plannedTime ? `, ${unit.plannedTime}` : ""}` : "";

  const act = (name, label, onClick, extra = {}) => ({ label, onClick, ...extra, attrs: { "data-act": name, ...(extra.attrs || {}) } });
  const approve = () => act("approve", group ? `Approve all ${group.length}` : "Approve", () => actions.approve(unit), {
    title: video && !media ? "Attach the video first" : group ? `Approve all ${group.length} posts (A)` : "Approve (A)",
    disabled: video && !media,
  });
  const reopen = () => act("reopen", "Move back to review", () => actions.reopen(unit), {
    title: unit.status === "changes-requested"
      ? "Back into the queue as a draft; your change request is withdrawn"
      : `Back into the queue as a draft; the ${unit.status === "rejected" ? "rejection" : "approval"} is cleared`,
  });
  const clearBlocker = () => act("clear-blocker", "Clear blocker", () => actions.clearBlocker(unit));
  const canApprove = owner && APPROVABLE.includes(unit.status) && copy;
  const secondary = [];
  const menu = [];
  if (!mode) {
    if (canApprove && step.act !== "approve") secondary.push(approve());
    if (owner && REQUESTABLE.includes(unit.status) && copy) {
      secondary.push(act("request", "Request changes", () => {
        ui.requesting = unit.id;
        ui.rejecting = null;
        actions.repaint();
      }, { title: "Request changes (R)" }));
    }
    if (edit) secondary.push(act("edit", edit.label, edit.start, { title: `${edit.label} (E)` }));
    if (owner && REOPENABLE.includes(unit.status) && copy && step.act !== "reopen") menu.push(reopen());
    if (owner && unit.blockedBy && step.act !== "clear-blocker") menu.push(clearBlocker());
    menu.push(...more);
    if (actions.canGoBack?.()) menu.push(act("back", "Back to the last post", () => actions.back(), { title: "Back to the last post (Z)" }));
    if (owner && unit.status === "draft") {
      menu.push(act("reject", group ? `Reject all ${group.length}…` : "Reject…", () => {
        ui.rejecting = unit.id;
        actions.repaint();
      }, { danger: true, title: "Reject (X)" }));
    }
  }
  const head = recordLayout.head({
    document: doc,
    context,
    status: postBadges(unit, today),
    facts: [when ? { text: when, data: true } : "", leadText(unit, occasion)],
    secondary,
    more: menu,
  });

  // ── The step, or the confirmation that took its place ──
  let next = null;
  if (rejecting) {
    next = recordLayout.next({
      document: doc,
      label: "Reject",
      text: group ? `Reject all ${group.length} posts? They will not go out.` : "Reject this post? It will not go out.",
      attrs: { "data-form": "reject" },
    });
    const confirm = el(doc, "button", "dk-button dk-button--danger", group ? `Reject all ${group.length}` : "Reject post");
    confirm.type = "button";
    confirm.dataset.act = "reject-confirm";
    confirm.addEventListener("click", () => {
      ui.rejecting = null;
      actions.reject(unit);
    });
    const keep = el(doc, "button", "dk-button dk-button--secondary", "Keep");
    keep.type = "button";
    keep.dataset.act = "keep";
    keep.addEventListener("click", () => {
      ui.rejecting = null;
      actions.repaint();
    });
    const holder = el(doc, "div", "dk-next__actions");
    holder.append(confirm, keep);
    next.append(holder);
    globalThis.setTimeout?.(() => confirm.focus?.({ preventScroll: true }), 0);
  } else if (!mode) {
    const CONTROLS = {
      approve,
      reopen,
      "clear-blocker": clearBlocker,
      open: () => ({ label: "Open the published post", href: published, attrs: { target: "_blank", rel: "noopener", "data-act": "open-published" } }),
    };
    next = recordLayout.next({
      document: doc,
      text: step.text,
      meta: step.meta,
      idle: step.idle,
      ...(step.act ? { action: { ...CONTROLS[step.act](), variant: step.filled ? "primary" : "secondary" } } : {}),
    });
  }

  // ── Main: what needs a decision first, the post, then the closed rows ──
  const main = [...callouts];
  main.push(recordLayout.section({ document: doc, title: sectionTitle, level: "h3", className: "promo-desk__preview", actions: tools, body: content }));
  const shown = [...rows, detailsRow(doc, unit)].filter(Boolean);
  if (shown.length && mode !== "editing") {
    const list = el(doc, "div", "dk-disclosures");
    for (const row of shown) {
      list.append(recordLayout.disclosure({
        document: doc,
        title: row.title,
        meta: row.meta,
        body: [row.body],
        open: Boolean(row.open) || memory.isOpen(unit.id, row.key, Boolean(row.fallbackOpen)),
        attrs: { "data-section": row.key },
        onToggle: (open) => memory.set(unit.id, row.key, open),
      }));
    }
    main.push(list);
  }

  const record = recordLayout.record({ document: doc, className: `promo-desk${className ? ` ${className}` : ""}`, head, next, main });
  record.dataset.unitId = unit.id;
  return record;
}

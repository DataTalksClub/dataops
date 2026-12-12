/**
 * The post in focus on the Content queue (promotion.js): everything in the
 * detail pane under its head.
 *
 *   const { body, foot } = createUnitDetail(documentRef, { unit, siblings, viewer, ui, actions });
 *
 * siblings  The units of one announcement shown as one row (Slack + email +
 *           Telegram, promotion-siblings.js), `unit` being the tab shown.
 *           They get a destination tab each in place of the platform tabs;
 *           Approve, Request changes and Reject act on all of them (the
 *           surface resolves the row), Edit edits the shown one.
 *
 * body  The scroller content: platform tabs (logo icons, one per platform the
 *       post goes to; a single-platform post keeps the empty row so nothing
 *       moves), the version column hugging the card's left edge
 *       ([3][2][1] newest on top, then [Diff]), the platform replica (or the
 *       in-place editor, or the side-by-side diff), the Request changes form,
 *       and the quiet bottom note (character count, placeholders) only when
 *       there is a problem.
 * foot  The bar pinned to the bottom of the pane (`dk-split__foot`):
 *       Approve, Request changes, Edit, Reject, "Move back to review" (owner,
 *       on approved, rejected and changes-requested posts) and the "Show
 *       collapsed" check; in edit mode Save and approve / Save / Cancel, the
 *       platforms the post goes to (toggles, Typefully posts), "Use LinkedIn
 *       text" on a platform with its own text, and for a row of related posts
 *       an "Apply to N related posts" check (off by default). Buttons carry
 *       data-act so keyboard shortcuts can press them; key hints live only in
 *       their tooltips. On a phone the bar keeps Approve and Request changes
 *       (and Move back to review, Open the published post) and puts Edit,
 *       Reject, Skip, Back and "Show collapsed" in a "More" menu
 *       (promotion-mobile.js).
 *
 * A platform tab whose platform has its own text (not the shared one) wears a
 * small dot and says so in its tooltip.
 *
 * ui (owned by the surface, kept per unit across repaints)
 *   platform[unitId]   'li' | 'x' | 'mail' | 'chat'
 *   version[unitId]    the version number shown (absent = newest)
 *   diff[unitId]       true while the Diff view is on
 *   collapsed          boolean, the "Show collapsed" check (default true)
 *   editing            unit id in edit mode, or null
 *   draft              the post's draft while editing (promotion-composer.js createDraft)
 *   applySiblings      the "Apply to N related posts" check while editing
 *   sibling[leadId]    the sibling unit id whose tab is shown
 *   requesting         unit id with the Request changes form open, or null
 *   requestText        the composer's general note
 *   quotes             pending inline comments [{ block, start, end, text, note }]
 *                      on the card as shown; they belong to `quotesKey`
 *                      (post, platform, version) and are dropped as soon as
 *                      any of those changes or the card is not shown
 *   quotesKey          see quotes
 *   focusQuote         true once a quote was added: its note takes the focus
 *   more               true while the phone bar's "More" menu is open
 *
 * actions
 *   approve(unit) reject(unit) requestChanges(unit, text) reopen(unit)
 *   save(unit, body, { approve, platforms, related }) restore(unit, n) clearBlocker(unit)
 *                      platforms: the Typefully platforms when they changed;
 *                      related: the sibling units to carry the edit over to
 *   setCollapsed(on)   the "Show collapsed" check (saved to the person's preferences)
 *   back() canGoBack() reopen the post acted on last (the bar's Back button, Z)
 *   repaint()
 *
 * Versions come from `unit.versions` ({ n, kind, at, by, body, note?, from? },
 * oldest first). An empty array means no history yet: one v1 holding the
 * current body.
 */
import { createVersionDiff } from "./promotion-diff.js";
import { avatarFor, countIssues, createPostCard, describeUnit, foldsAt, platformLogo, platformsFor, postSections } from "./promotion-preview.js";
import { detectMarkdown } from "./promotion-markdown.js";
import { createDraft, createEditor, resetOwn } from "./promotion-composer.js";
import { KIND_PLATFORM, PLATFORM_KIND, PLATFORM_LABEL, TYPEFULLY_PLATFORMS, ownPlatforms, platformChoices, unitPlatforms } from "./promotion-platform-copy.js";
import { formatRequestBody, markQuotes, quoteChipText } from "./promotion-comments.js";
import { destinationParts, siblingLogo } from "./promotion-siblings.js";
import { createMoreMenu } from "./promotion-mobile.js";
import { approvalBadgeInfo, scheduleModeInfo } from "./promotion-queue.js";
import { createCorrectionsSection } from "./promotion-corrections.js";

export function el(documentRef, tag, className, text = "") {
  const node = documentRef.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso) => new Date(`${iso}T12:00:00Z`);

/** "Tue 8 Dec" */
export function shortDate(iso) {
  if (!iso) return "No date";
  const date = day(iso);
  return `${DAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]}`;
}

export function hasUnitCopy(unit) {
  return Boolean(typeof unit?.body === "string" && unit.body.trim());
}

/** The unit needs Alexey: a draft with copy and no blocker. */
export function needsReview(unit) {
  return unit?.status === "draft" && !unit.blockedBy && hasUnitCopy(unit);
}

/** Mira rewrote it after a change request. */
export function isRevised(unit) {
  return needsReview(unit) && Boolean(unit.changeRequest?.revisedAt);
}

export function unitVersions(unit) {
  if (unit?.versions?.length) return unit.versions;
  return [{ n: 1, kind: "draft", at: unit?.createdAt || "", by: unit?.createdBy || "", body: unit?.body || "" }];
}

const KIND_LABEL = { draft: "Mira draft", rewrite: "Mira rewrite after your note", edit: "Edit", restore: "Restored" };

export function versionLabel(version) {
  if (version.kind === "restore") return `Restored v${version.from}`;
  return KIND_LABEL[version.kind] || version.kind;
}

function stamp(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
}

function versionTitle(version) {
  return `v${version.n} · ${versionLabel(version)} · ${stamp(version.at)}${version.note ? `\nYour note: ${version.note}` : ""}`;
}

const APPROVABLE = ["draft", "rejected", "changes-requested"];
const REQUESTABLE = ["draft", "approved", "scheduled"];
const REOPENABLE = ["approved", "rejected", "changes-requested"];
const BACK_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m15 18-6-6 6-6"/></svg>';
const SEND_HINT = "Enter to send, Shift+Enter for a new line";
const MARKDOWN_PHRASE = "Remove the markdown, it shows as typed";
const QUICK_PHRASES = ["Shorter", "Fix the opening line", "Less salesy, more concrete", "Wrong date or link", "Sounds AI-written"];

/** One quiet line for a post that is not waiting on Alexey. */
function stateText(unit) {
  if (unit.status === "changes-requested") return ["neutral", "With Mira. She rewrites it on her next run."];
  if (unit.status === "draft" && !hasUnitCopy(unit)) return ["neutral", "Mira hasn't written this yet."];
  if (unit.blockedBy) return ["danger", `Blocked: ${unit.blockedBy}`];
  if (unit.status === "approved" && unit.queueHold) return ["warning", `Not in the scheduling queue: ${unit.queueHold}.`];
  if (unit.status === "approved") return ["info", "Approved, waiting to be scheduled."];
  if (unit.status === "scheduled") return ["success", "Scheduled. Changing it withdraws the approval."];
  if (unit.status === "published") return ["neutral", "Published."];
  if (unit.status === "rejected") return ["danger", "Rejected. It will not go out."];
  return null;
}

export function createUnitDetail(documentRef, { unit, siblings = [unit], viewer, ui, actions, campaignOptions = [] }) {
  const group = siblings.length > 1 ? siblings : null;
  const owner = Boolean(viewer?.owner);
  const button = (label, className, act, key, onClick) => {
    const node = el(documentRef, "button", `dk-button ${className}`, label);
    node.type = "button";
    node.dataset.act = act;
    if (key) node.title = `${label} (${key})`;
    node.addEventListener("click", onClick);
    return node;
  };

  const versions = unitVersions(unit);
  const latest = versions.at(-1);
  const viewed = versions.find((item) => item.n === ui.version[unit.id]) || latest;
  const previous = versions.find((item) => item.n === viewed.n - 1);
  const showDiff = Boolean(ui.diff[unit.id] && previous);
  const editing = ui.editing === unit.id;
  if (editing) ui.draft ||= createDraft(unit);
  // While editing, the tabs follow the platforms picked in the bar.
  const platforms = platformsFor(editing && ui.draft.platforms ? { ...unit, platforms: ui.draft.platforms } : unit);
  const platform = platforms.some(([kind]) => kind === ui.platform[unit.id]) ? ui.platform[unit.id] : platforms[0][0];
  const asVersion = viewed === latest ? undefined : { body: viewed.body };
  const copy = hasUnitCopy(unit);
  const ownKeys = new Set(editing ? Object.keys(ui.draft.own || {}) : ownPlatforms(unit, viewed.body));
  const firstKey = KIND_PLATFORM[platforms[0][0]];

  // Inline comments live on the card as shown: another post, platform or
  // version (or the editor/diff taking the card's place) drops them.
  const quotesKey = !editing && !showDiff && copy ? `${unit.id}|${platform}|${viewed.n}` : "";
  if (ui.quotesKey !== quotesKey) {
    ui.quotes = [];
    ui.quotesKey = quotesKey;
  }
  ui.quotes ||= [];

  const body = el(documentRef, "div", "promo-desk");
  body.dataset.unitId = unit.id;
  // What it is and where it goes, one quiet line above the card:
  // "Post on LinkedIn + X · Alexey", "LinkedIn article · Alexey", "Slack · channel not set".
  const what = el(documentRef, "p", "promo-desk__what");
  what.append(avatarFor(documentRef, unit, "promo-desk__acct"));
  (group ? destinationParts(group) : describeUnit(editing && ui.draft.platforms ? { ...unit, platforms: ui.draft.platforms } : unit)).forEach((part, at) => {
    if (at) what.append(part.sep || " · ");
    what.append(part.warn ? el(documentRef, "span", "promo-desk__missing", part.text) : part.text);
  });
  // A narrow screen cuts the line short; the tooltip keeps all of it.
  what.title = what.textContent;
  body.append(what);

  // One quiet, compact metadata line: schedule authority, verified provider evidence, and remote timestamp.
  const modeInfo = scheduleModeInfo(unit);
  const authority = el(documentRef, "p", "promo-desk__authority");
  authority.dataset.scheduleMode = modeInfo.mode;
  const authParts = [];
  authParts.push(el(documentRef, "span", "promo-desk__authority-label", modeInfo.label));

  const extProvider = unit.externalSchedule?.provider
    ? unit.externalSchedule.provider.charAt(0).toUpperCase() + unit.externalSchedule.provider.slice(1)
    : "";
  if (modeInfo.mode === "typefully" && unit.typefully?.url) {
    const link = el(documentRef, "a", "promo-desk__authority-link", "Open in Typefully");
    link.href = unit.typefully.url;
    link.target = "_blank";
    link.rel = "noopener";
    if (unit.typefully.draftId) link.title = `Typefully draft ${unit.typefully.draftId}`;
    authParts.push(link);
  } else if (modeInfo.mode === "external" && modeInfo.url) {
    const link = el(documentRef, "a", "promo-desk__authority-link", extProvider ? `Open in ${extProvider}` : "Open external schedule");
    link.href = modeInfo.url;
    link.target = "_blank";
    link.rel = "noopener";
    if (unit.externalSchedule?.externalId) link.title = `${extProvider || "External"} ID ${unit.externalSchedule.externalId}`;
    authParts.push(link);
  } else if (unit.status === "published" && (unit.externalUrl || unit.typefully?.url)) {
    const link = el(documentRef, "a", "promo-desk__authority-link", "Open published post");
    link.href = unit.externalUrl || unit.typefully.url;
    link.target = "_blank";
    link.rel = "noopener";
    authParts.push(link);
  }

  if (modeInfo.mode === "external" && unit.externalSchedule?.externalId && !modeInfo.url) {
    authParts[0].title = `${extProvider || "External"} ID ${unit.externalSchedule.externalId}`;
  } else if (modeInfo.mode === "dataops-auto") {
    const outboxText = unit.status === "published"
      ? "Sent via email outbox"
      : (unit.emailOutbox?.status || unit.outboxId || unit.status === "scheduled" ? "Queued in email outbox" : "");
    if (outboxText) authParts.push(el(documentRef, "span", "", outboxText));
  } else if (modeInfo.mode === "manual" && unit.taskId) {
    const taskLink = el(documentRef, "a", "promo-desk__authority-link", "Owning task");
    taskLink.href = `/tasks?taskId=${encodeURIComponent(unit.taskId)}`;
    authParts.push(taskLink);
  }

  const remotePublished = unit.typefully?.publishedAt || unit.externalSchedule?.publishedAt || (unit.status === "published" ? unit.publishedAt : "");
  const remoteScheduled = unit.typefully?.scheduledAt || unit.externalSchedule?.scheduledAt;
  if (remotePublished) {
    authParts.push(el(documentRef, "span", "", `Published ${stamp(remotePublished)}`));
  } else if (remoteScheduled) {
    authParts.push(el(documentRef, "span", "", `Scheduled ${stamp(remoteScheduled)}`));
  }

  authParts.forEach((part, idx) => {
    if (idx) authority.append(" · ");
    authority.append(part);
  });
  body.append(authority);

  if (unit.needsOccasion) {
    const attach = el(documentRef, "div", "dk-callout promo-desk__callout");
    attach.dataset.promoAttachOccasion = "";
    attach.append(el(documentRef, "p", "promo-desk__callout-text", "Imported from Typefully. Attach to a campaign:"));
    if (owner && actions?.attachOccasion) {
      const controls = el(documentRef, "div", "promo-desk__callout-actions");
      const select = el(documentRef, "select", "dk-select promo-desk__occasion-select");
      select.setAttribute("aria-label", "Choose a campaign");
      select.dataset.act = "attach-occasion-select";
      const placeholder = el(documentRef, "option", "", "Select campaign…");
      placeholder.value = "";
      select.append(placeholder);
      for (const opt of campaignOptions) {
        const option = el(documentRef, "option", "", opt.date ? `${opt.name} (${shortDate(opt.date)})` : opt.name);
        option.value = opt.key;
        select.append(option);
      }
      const attachBtn = el(documentRef, "button", "dk-button dk-button--secondary", "Attach");
      attachBtn.type = "button";
      attachBtn.dataset.act = "attach-occasion";
      attachBtn.disabled = true;
      select.addEventListener("change", () => {
        attachBtn.disabled = !select.value;
      });
      attachBtn.addEventListener("click", () => {
        if (select.value) actions.attachOccasion(unit, select.value);
      });
      controls.append(select, attachBtn);
      attach.append(controls);
    }
    body.append(attach);
  }

  if (owner && unit.typefully?.syncState === "conflict" && actions?.resolveTypefully) {
    const callout = el(documentRef, "div", "dk-callout dk-callout--warning promo-desk__callout");
    callout.dataset.promoTypefullyConflict = "";
    callout.setAttribute("role", "alert");
    callout.append(el(
      documentRef,
      "p",
      "promo-desk__callout-text",
      unit.typefully.conflictDetail || "This post changed in both DataOps and Typefully.",
    ));
    const controls = el(documentRef, "div", "promo-desk__callout-actions");
    const keepBtn = el(documentRef, "button", "dk-button dk-button--secondary", "Keep DataOps");
    keepBtn.type = "button";
    keepBtn.dataset.act = "resolve-keep-dataops";
    keepBtn.addEventListener("click", () => actions.resolveTypefully(unit, "keep-dataops"));
    const takeBtn = el(documentRef, "button", "dk-button dk-button--secondary", "Take Typefully");
    takeBtn.type = "button";
    takeBtn.dataset.act = "resolve-take-typefully";
    takeBtn.addEventListener("click", () => actions.resolveTypefully(unit, "take-typefully"));
    controls.append(keepBtn, takeBtn);
    callout.append(controls);
    body.append(callout);
  } else if (owner && unit.typefully?.syncState === "missing" && actions?.resolveTypefully) {
    const callout = el(documentRef, "div", "dk-callout dk-callout--warning promo-desk__callout");
    callout.dataset.promoTypefullyMissing = "";
    callout.setAttribute("role", "alert");
    callout.append(el(documentRef, "p", "promo-desk__callout-text", "Typefully draft not found. Not assumed cancelled."));
    const controls = el(documentRef, "div", "promo-desk__callout-actions");
    const unlinkBtn = el(documentRef, "button", "dk-button dk-button--secondary", "Unlink");
    unlinkBtn.type = "button";
    unlinkBtn.dataset.act = "resolve-unlink";
    unlinkBtn.addEventListener("click", () => actions.resolveTypefully(unit, "unlink"));
    controls.append(unlinkBtn);
    callout.append(controls);
    body.append(callout);
  } else if (unit.typefully?.syncState === "partial" || unit.typefully?.syncState === "error") {
    const callout = el(documentRef, "div", "dk-callout dk-callout--warning promo-desk__callout");
    callout.dataset.promoTypefullyPartial = "";
    callout.setAttribute("role", "alert");
    const publishedEntries = Object.entries(unit.typefully.publishedUrls || {});
    const failed = unit.typefully.failedPlatforms || [];
    const summary = unit.typefully.syncState === "partial"
      ? `Partial Typefully delivery${failed.length ? `: ${failed.join(", ")} unresolved` : ""}. Already-published platforms will not be reposted.`
      : `Typefully publish error${failed.length ? ` (${failed.join(", ")})` : ""}.`;
    callout.append(el(documentRef, "p", "promo-desk__callout-text", summary));
    if (publishedEntries.length) {
      const receipts = el(documentRef, "div", "promo-desk__callout-actions");
      for (const [platform, href] of publishedEntries) {
        if (!/^https?:\/\//i.test(String(href || ""))) continue;
        const link = el(documentRef, "a", "dk-button dk-button--secondary", `${platform} receipt`);
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        receipts.append(link);
      }
      if (receipts.childNodes.length) callout.append(receipts);
    }
    body.append(callout);
  }
  const state = needsReview(unit) ? null : stateText(unit);
  const badgeInfo = approvalBadgeInfo(unit);
  if (state || badgeInfo.mark !== "none" || ["approved", "scheduled", "published"].includes(unit.status)) {
    const line = el(documentRef, "p", "promo-desk__state");
    if (state) {
      const stateWrap = el(documentRef, "span", "promo-desk__statetext");
      stateWrap.append(el(documentRef, "span", `dk-dot dk-dot--${state[0]}`), state[1]);
      line.append(stateWrap);
    }
    if (badgeInfo.mark !== "none" || ["approved", "scheduled", "published"].includes(unit.status)) {
      const approvalWrap = el(documentRef, "span", "promo-desk__approval");
      const badgeClass = badgeInfo.tone === "neutral" ? "dk-badge" : `dk-badge dk-badge--${badgeInfo.tone}`;
      const badge = el(documentRef, "span", badgeClass, badgeInfo.label);
      badge.dataset.approvalMark = badgeInfo.mark;
      approvalWrap.append(badge);
      const who = unit.approvedBy || unit.approval?.by;
      const ref = unit.approvalRef || unit.approval?.ref;
      const details = [who ? `by ${who}` : "", ref ? `ref ${ref}` : ""].filter(Boolean).join(" · ");
      if (details) approvalWrap.append(el(documentRef, "span", "dk-mono promo-desk__approvalmeta", details));
      line.append(approvalWrap);
    }
    if (owner && unit.blockedBy) {
      const clear = el(documentRef, "button", "dk-button dk-button--sm dk-button--secondary", "Clear blocker");
      clear.type = "button";
      clear.dataset.act = "clear-blocker";
      clear.addEventListener("click", () => actions.clearBlocker(unit));
      line.append(clear);
    }
    body.append(line);
  }

  // Platform tabs: logos only, shown in the detail header so the card starts right under it.
  const tools = el(documentRef, "div", "promo-desk__tools");
  if (group) {
    // One announcement, several destinations: a tab per sibling unit.
    const tabs = el(documentRef, "div", "dk-tabs dk-tabs--sm promo-desk__tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Destination");
    group.forEach((item, index) => {
      const label = platformsFor(item)[0][1];
      const tab = el(documentRef, "button", "dk-tab promo-desk__tab");
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-label", label);
      tab.title = `${label} (${index + 1})`;
      tab.dataset.plat = item.id;
      tab.setAttribute("aria-selected", String(item.id === unit.id));
      tab.append(platformLogo(documentRef, siblingLogo(item)));
      tab.addEventListener("click", () => {
        (ui.sibling ||= {})[group[0].id] = item.id;
        actions.repaint();
      });
      tabs.append(tab);
    });
    tools.append(tabs);
  } else if (platforms.length > 1 && copy) {
    const tabs = el(documentRef, "div", "dk-tabs dk-tabs--sm promo-desk__tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Platform");
    platforms.forEach(([kind, label], index) => {
      const tab = el(documentRef, "button", "dk-tab promo-desk__tab");
      tab.type = "button";
      tab.setAttribute("role", "tab");
      const own = ownKeys.has(KIND_PLATFORM[kind]) && KIND_PLATFORM[kind] !== firstKey;
      tab.setAttribute("aria-label", own ? `${label}, own text` : label);
      tab.title = own ? `${label}: its own text, not the shared one (${index + 1})` : `${label} (${index + 1})`;
      tab.dataset.plat = kind;
      if (own) tab.className += " promo-desk__tab--own";
      tab.setAttribute("aria-selected", String(!showDiff && kind === platform));
      tab.append(platformLogo(documentRef, kind));
      tab.addEventListener("click", () => {
        ui.platform[unit.id] = kind;
        ui.diff[unit.id] = false;
        actions.repaint();
      });
      tabs.append(tab);
    });
    tools.append(tabs);
  }

  if (!copy) {
    const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
    empty.append(el(documentRef, "p", "dk-empty__title", "No text yet"), el(documentRef, "p", "dk-empty__desc", "Mira is still drafting this one."));
    body.append(empty);
    return { body, foot: footBar(), tabs: tools };
  }

  // The version column: newest on top, then Diff. One version keeps its space.
  function rail() {
    const nav = el(documentRef, "nav", "promo-vrail");
    if (versions.length < 2 || editing) {
      nav.className += " promo-vrail--empty";
      nav.setAttribute("aria-hidden", "true");
      return nav;
    }
    nav.setAttribute("aria-label", "Versions");
    // On a phone the row shares the "where it goes" line, which leaves it this much room.
    body.style?.setProperty?.("--promo-versions", String(versions.length));
    for (const version of versions.slice().reverse()) {
      const item = el(documentRef, "button", `promo-vrail__n${version.note ? " promo-vrail__n--note" : ""}`, String(version.n));
      item.type = "button";
      item.dataset.ver = String(version.n);
      item.title = versionTitle(version);
      item.setAttribute("aria-label", `Version ${version.n}`);
      if (version === viewed) item.setAttribute("aria-current", "true");
      item.addEventListener("click", () => {
        if (version === latest) delete ui.version[unit.id];
        else ui.version[unit.id] = version.n;
        if (version.n === 1) ui.diff[unit.id] = false;
        actions.repaint();
      });
      nav.append(item);
    }
    const diff = el(documentRef, "button", "promo-vrail__diff", "Diff");
    diff.type = "button";
    diff.dataset.act = "diff";
    diff.disabled = !previous;
    diff.setAttribute("aria-pressed", String(showDiff));
    diff.title = previous ? `What v${viewed.n} changed from v${previous.n} (D)` : "v1 is the first version, nothing to compare";
    diff.addEventListener("click", () => {
      ui.diff[unit.id] = !showDiff;
      actions.repaint();
    });
    nav.append(diff);
    return nav;
  }

  let editor = null;
  const related = () => (group && ui.applySiblings ? group.filter((item) => item.id !== unit.id) : []);
  const changedPlatforms = () => {
    const picked = ui.draft?.platforms;
    return picked && picked.join(",") !== unitPlatforms(unit).join(",") ? picked : undefined;
  };
  const changedSchedule = () => {
    const plannedDate = ui.draft?.plannedDate ?? (unit.plannedDate || "");
    const plannedTime = ui.draft?.plannedTime ?? (unit.plannedTime || "");
    if (plannedDate === (unit.plannedDate || "") && plannedTime === (unit.plannedTime || "")) return undefined;
    return { plannedDate, plannedTime };
  };
  const save = (approve) => actions.save(unit, editor.getBody(), {
    approve,
    platforms: changedPlatforms(),
    schedule: changedSchedule(),
    related: related(),
  });
  function scheduleRow() {
    const row = el(documentRef, "div", "dk-cluster promo-desk__schedule");
    const dateLabel = el(documentRef, "label", "dk-label promo-desk__schedfield", "Planned date");
    const dateInput = el(documentRef, "input", "dk-input");
    dateInput.type = "date";
    dateInput.name = "plannedDate";
    dateInput.value = ui.draft.plannedDate ?? (unit.plannedDate || "");
    dateInput.required = true;
    dateInput.addEventListener("input", () => { ui.draft.plannedDate = dateInput.value; });
    dateLabel.append(dateInput);

    const timeLabel = el(documentRef, "label", "dk-label promo-desk__schedfield", "Planned time (Berlin)");
    const timeInput = el(documentRef, "input", "dk-input");
    timeInput.type = "time";
    timeInput.name = "plannedTime";
    timeInput.value = ui.draft.plannedTime ?? (unit.plannedTime || "");
    timeInput.addEventListener("input", () => { ui.draft.plannedTime = timeInput.value; });
    timeLabel.append(timeInput);

    row.append(dateLabel, timeLabel);
    return row;
  }
  if (editing) {
    editor = createEditor(documentRef, unit, {
      platform,
      draft: ui.draft,
      onSubmit: () => save(owner && needsReview(unit)),
      onCancel: () => {
        ui.editing = null;
        ui.draft = null;
        actions.repaint();
      },
    });
    editor.element.prepend(rail());
    body.append(scheduleRow(), editor.element);
    globalThis.setTimeout?.(() => editor.focus(), 0);
  } else if (showDiff) {
    const main = el(documentRef, "div", "promo-desk__diff");
    main.append(rail(), createVersionDiff(documentRef, previous, viewed, versionLabel));
    body.append(main);
  } else {
    const card = createPostCard(documentRef, unit, { platform, collapsed: ui.collapsed, version: asVersion });
    markQuotes(documentRef, card, ui.quotes);
    card.prepend(rail());
    body.append(card);
  }

  if (viewed !== latest && !editing) {
    const caption = el(documentRef, "p", "promo-desk__vcap", `Showing v${viewed.n} · ${versionLabel(viewed)} · ${stamp(viewed.at)}`);
    if (unit.status !== "published") {
      const restore = el(documentRef, "button", "promo-desk__restore", `Restore v${viewed.n}`);
      restore.type = "button";
      restore.dataset.act = "restore";
      restore.addEventListener("click", () => actions.restore(unit, viewed.n));
      caption.append(" · ", restore);
    }
    body.append(caption);
  }

  // Stored slop-detect score plus the Recalculate button (phase 2): the score
  // describes the current copy, so older versions and the editor show none.
  // When the scorer is down the section says "Score unavailable" and keeps
  // the last stored score; the card never crashes on a failed rescore.
  function slopSection() {
    if (editing || showDiff || viewed !== latest || !copy) return null;
    const slop = unit.slopScore;
    const state = ui.slop?.[unit.id];
    const section = el(documentRef, "div", "promo-desk__slop");
    section.dataset.slopSection = "";
    const head = el(documentRef, "div", "dk-cluster promo-desk__slop-head");
    if (slop) {
      const value = Number(slop.score);
      const scoreText = Number.isFinite(value) ? `Slop ${value.toFixed(2)}` : "Slop score";
      const tone = slop.stale ? "" : slop.pass ? "success" : "danger";
      head.append(el(documentRef, "span", `dk-badge${tone ? ` dk-badge--${tone}` : ""} dk-mono`, scoreText));
      if (slop.stale) head.append(el(documentRef, "span", "dk-badge dk-badge--warning", "Stale, edited since scoring"));
    } else {
      head.append(el(documentRef, "span", "promo-desk__slop-empty", "Slop score: not scored yet"));
    }
    if (owner && actions?.recalculate) {
      const scoring = state?.status === "scoring";
      const retry = button(scoring ? "Scoring…" : "Recalculate", "dk-button dk-button--secondary", "recalculate", null, () => actions.recalculate(unit));
      retry.disabled = scoring;
      retry.title = scoring ? "The scorer is checking the current copy" : "Score the current copy again through the slop scorer";
      head.append(retry);
    }
    section.append(head);
    const metaParts = [];
    if (slop?.scoredAt) metaParts.push(`Scored ${stamp(slop.scoredAt)}`);
    if (slop?.band) metaParts.push(slop.band);
    if (metaParts.length) section.append(el(documentRef, "div", "promo-desk__slop-meta", metaParts.join(" · ")));
    const flagged = Array.isArray(slop?.flaggedPhrases) ? slop.flaggedPhrases.filter(Boolean) : [];
    if (flagged.length) section.append(el(documentRef, "p", "promo-desk__slop-flagged", `Flagged: ${flagged.join(", ")}`));
    if (state?.status === "scoring") {
      section.append(el(documentRef, "p", "promo-desk__slop-meta", "Scoring the current copy…"));
    } else if (state?.status === "unavailable") {
      const note = el(documentRef, "p", "promo-desk__slop-unavailable", slop
        ? "Score unavailable: the scorer is down. The stored score is unchanged; try again later."
        : "Score unavailable: the scorer is down. Nothing was saved; try again later.");
      note.setAttribute("role", "status");
      section.append(note);
    } else if (state?.status === "non-english") {
      section.append(el(documentRef, "p", "promo-desk__slop-meta", "Not scored: this copy is not English, and the slop model only reads English."));
    }
    return section;
  }

  if (!editing && !showDiff) {
    const note = countIssues(documentRef, unit, platform, asVersion);
    if (note) {
      const notes = el(documentRef, "div", "promo-desk__notes");
      notes.append(note);
      body.append(notes);
    }
    const slop = slopSection();
    if (slop) body.append(slop);
    if (actions?.saveCorrection && actions?.deleteCorrection) {
      const prevVersion = versions.length >= 2 ? versions[versions.length - 2] : null;
      body.append(createCorrectionsSection(documentRef, {
        unit,
        previousBody: prevVersion?.body || "",
        ui,
        actions,
      }));
    }
  }

  // Request changes: the only comment path. It takes over the bottom bar like a
  // chat composer. Inline comments (quotes selected in the card) sit above the
  // input as removable chips, each with its own note line.
  function requestBar(bar) {
    bar.classList?.add("promo-desk__bar--request");
    const quotes = ui.quotes;
    const text = el(documentRef, "textarea", "dk-textarea promo-desk__ask");
    text.rows = 1;
    const ask = quotes.length ? "Anything else for Mira?" : "What should Mira change?";
    text.placeholder = ask;
    text.setAttribute("aria-label", ask);
    text.title = SEND_HINT;
    // The phone keyboard's Enter key reads "Send": Enter sends there too.
    text.setAttribute("enterkeyhint", "send");
    text.value = ui.requestText || "";
    let lastField = text;
    const fit = () => {
      text.style.height = "auto";
      text.style.height = `${Math.min(text.scrollHeight || 0, 160)}px`;
    };
    text.addEventListener("input", () => {
      ui.requestText = text.value;
      fit();
    });
    text.addEventListener("focus", () => {
      lastField = text;
    });
    const notes = [];
    const send = () => {
      const noted = text.value.trim() || quotes.some((quote) => String(quote.note || "").trim());
      if (noted) actions.requestChanges(unit, formatRequestBody(quotes, text.value));
      else (notes[0] || text).focus();
    };
    const cancel = () => {
      ui.requesting = null;
      ui.requestText = "";
      ui.quotes = [];
      actions.repaint();
    };
    // Chat style: Enter sends, Shift+Enter is a new line (Cmd/Ctrl+Enter sends too).
    const keys = (event) => {
      event.stopPropagation?.();
      if (event.key === "Escape") cancel();
      if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
        event.preventDefault?.();
        send();
      }
    };
    text.addEventListener("keydown", keys);

    const list = el(documentRef, "div", "promo-desk__quotes");
    quotes.forEach((quote, index) => {
      const row = el(documentRef, "div", "promo-desk__quote");
      const chip = el(documentRef, "span", "dk-chip promo-desk__qchip");
      chip.title = quote.text;
      chip.append(el(documentRef, "span", "promo-desk__qtext", quoteChipText(quote.text)));
      const remove = el(documentRef, "button", "promo-desk__qremove", "×");
      remove.type = "button";
      remove.dataset.act = "remove-quote";
      remove.setAttribute("aria-label", "Remove this quote");
      remove.addEventListener("click", () => {
        quotes.splice(index, 1);
        actions.repaint();
      });
      chip.append(remove);
      const note = el(documentRef, "input", "dk-input promo-desk__qnote");
      note.type = "text";
      note.placeholder = "What should change here?";
      note.setAttribute("aria-label", `Note on ${quoteChipText(quote.text)}`);
      note.value = quote.note || "";
      note.addEventListener("input", () => {
        quote.note = note.value;
      });
      note.addEventListener("focus", () => {
        lastField = note;
      });
      note.title = SEND_HINT;
      note.setAttribute("enterkeyhint", "send");
      note.addEventListener("keydown", keys);
      notes.push(note);
      row.append(chip, note);
      list.append(row);
    });

    const quick = el(documentRef, "div", "promo-desk__quick");
    const shown = postSections(viewed.body, unit);
    const shownText = platform === "li" ? shown.li : platform === "x" ? shown.x.join("\n") : "";
    const phrases = detectMarkdown(shownText).length ? [MARKDOWN_PHRASE, ...QUICK_PHRASES] : QUICK_PHRASES;
    for (const phrase of phrases) {
      const add = el(documentRef, "button", "promo-desk__phrase", phrase);
      add.type = "button";
      add.addEventListener("click", () => {
        const field = lastField;
        field.value = `${field.value ? field.value.replace(/\s*$/, " ") : ""}${phrase}.`;
        if (field === text) {
          ui.requestText = text.value;
          fit();
        } else {
          quotes[notes.indexOf(field)].note = field.value;
        }
        field.focus();
      });
      quick.append(add);
    }
    const row = el(documentRef, "div", "promo-desk__askrow");
    row.append(
      text,
      button("Send for review", "dk-button--primary", "send-request", "Enter", send),
      button("Cancel", "dk-button--secondary", "cancel-request", "Esc", cancel),
    );
    bar.append(quick);
    if (quotes.length) bar.append(list);
    bar.append(row);
    // A quote just added hands its note the focus; otherwise the general note.
    const target = ui.focusQuote && notes.length ? notes.at(-1) : text;
    ui.focusQuote = false;
    globalThis.setTimeout?.(() => {
      fit();
      target.focus?.({ preventScroll: true });
    }, 0);
    return bar;
  }

  /** Where the post goes: one toggle per platform the channel offers (not Threads and Substack on Alexey's posts); one stays on. */
  function platformToggles(choices) {
    const row = el(documentRef, "div", "promo-desk__plats");
    row.setAttribute("role", "group");
    row.setAttribute("aria-label", "Platforms");
    for (const key of choices) {
      const on = ui.draft.platforms.includes(key);
      const toggle = el(documentRef, "button", "promo-desk__plat");
      toggle.type = "button";
      toggle.dataset.act = `platform-${key}`;
      toggle.setAttribute("aria-pressed", String(on));
      toggle.setAttribute("aria-label", PLATFORM_LABEL[key]);
      toggle.title = on ? `Goes to ${PLATFORM_LABEL[key]}; click to leave it out` : `Also post to ${PLATFORM_LABEL[key]}`;
      toggle.disabled = on && ui.draft.platforms.filter((item) => choices.includes(item)).length === 1;
      toggle.append(platformLogo(documentRef, PLATFORM_KIND[key], { small: true }));
      toggle.addEventListener("click", () => {
        const next = on ? ui.draft.platforms.filter((item) => item !== key) : [...ui.draft.platforms, key];
        ui.draft.platforms = TYPEFULLY_PLATFORMS.filter((item) => next.includes(item));
        if (on && ui.platform[unit.id] === PLATFORM_KIND[key]) delete ui.platform[unit.id];
        actions.repaint();
      });
      row.append(toggle);
    }
    return row;
  }

  /** Carry this edit over to the other posts of the announcement: an explicit choice, never automatic. */
  function relatedCheck() {
    const others = group.length - 1;
    const label = el(documentRef, "label", "dk-check promo-desk__related");
    const box = el(documentRef, "input");
    box.type = "checkbox";
    box.dataset.act = "apply-siblings";
    box.checked = Boolean(ui.applySiblings);
    box.addEventListener("change", () => {
      ui.applySiblings = box.checked;
    });
    label.title = "Each changed passage is replaced where the related post has the same text; the rest is left as it is";
    label.append(box, el(documentRef, "span", "", `Apply to ${others} related post${others === 1 ? "" : "s"}`));
    return label;
  }

  function footBar() {
    const bar = el(documentRef, "div", "promo-desk__bar");
    if (ui.requesting === unit.id && !editing && copy) return requestBar(bar);
    if (editing) {
      const review = owner && needsReview(unit);
      if (review) bar.append(button("Save and approve", "dk-button--primary", "save-approve", "⌘↵", () => save(true)));
      bar.append(
        button("Save", review ? "dk-button--secondary" : "dk-button--primary", "save", review ? null : "⌘↵", () => save(false)),
        button("Cancel", "dk-button--secondary", "cancel-edit", "Esc", () => {
          ui.editing = null;
          ui.draft = null;
          ui.applySiblings = false;
          actions.repaint();
        }),
      );
      const key = KIND_PLATFORM[platform];
      if (ui.draft?.own?.[key] && key !== firstKey) {
        const firstLabel = PLATFORM_LABEL[firstKey] || "shared";
        const reset = button(`Use ${firstLabel} text`, "promo-desk__reject", "reset-own", null, () => {
          resetOwn(ui.draft, key);
          actions.repaint();
        });
        reset.title = `${PLATFORM_LABEL[key]} gets the ${firstLabel} text again, and every later edit to it`;
        bar.append(reset);
      }
      bar.append(el(documentRef, "span", "promo-desk__spacer"));
      const choices = ui.draft?.platforms ? platformChoices(unit) : [];
      if (choices.length > 1) bar.append(platformToggles(choices));
      if (group) bar.append(relatedCheck());
      return bar;
    }
    // On a phone the minor actions (class promo-desk__minor) move into the "More" menu.
    const more = [];
    // Back to the post acted on last: always in place, so the bar never shifts.
    const back = el(documentRef, "button", "dk-button promo-desk__reject promo-desk__back promo-desk__minor");
    back.type = "button";
    back.dataset.act = "back";
    back.title = "Back to the last post (Z)";
    back.innerHTML = BACK_ICON;
    back.append(el(documentRef, "span", "promo-desk__backlabel", "Back"));
    back.disabled = !actions.canGoBack?.();
    back.addEventListener("click", () => actions.back());
    bar.append(back);
    if (owner && APPROVABLE.includes(unit.status) && copy) {
      const approve = button("Approve", "dk-button--primary", "approve", "A", () => actions.approve(unit));
      if (group) approve.title = `Approve all ${group.length} posts (A)`;
      bar.append(approve);
    }
    if (owner && REQUESTABLE.includes(unit.status) && copy) {
      const request = button("Request changes", "dk-button--secondary", "request", "R", () => {
        ui.requesting = ui.requesting === unit.id ? null : unit.id;
        actions.repaint();
      });
      request.setAttribute("aria-expanded", String(ui.requesting === unit.id));
      bar.append(request);
    }
    if (copy && unit.status !== "published") {
      const edit = () => {
        ui.editing = unit.id;
        ui.requesting = null;
        ui.draft = createDraft(unit);
        ui.applySiblings = false;
        delete ui.version[unit.id];
        ui.diff[unit.id] = false;
        actions.repaint();
      };
      bar.append(button("Edit", "dk-button--secondary promo-desk__minor", "edit", "E", edit));
      more.push({ label: "Edit", menu: "edit", run: edit });
    }
    if (owner && unit.status === "draft") {
      const reject = button("Reject", "promo-desk__reject promo-desk__minor", "reject", "X", () => actions.reject(unit));
      if (group) reject.title = `Reject all ${group.length} posts (X)`;
      bar.append(reject);
      more.push({ label: group ? `Reject all ${group.length}` : "Reject", menu: "reject", danger: true, run: () => actions.reject(unit) });
    }
    if (owner && REOPENABLE.includes(unit.status) && copy) {
      const reopen = button("Move back to review", "dk-button--secondary", "reopen", null, () => actions.reopen(unit));
      reopen.title = unit.status === "changes-requested"
        ? "Back into the queue as a draft; your change request is withdrawn"
        : `Back into the queue as a draft; the ${unit.status === "rejected" ? "rejection" : "approval"} is cleared`;
      bar.append(reopen);
    }
    bar.append(button("Skip", "promo-desk__reject promo-desk__minor", "skip", "J", () => actions.skip(unit)));
    more.push({ label: "Skip", menu: "skip", run: () => actions.skip(unit) });
    more.push({ label: "Back to the last post", menu: "back", disabled: back.disabled, run: () => actions.back() });
    const published = unit.externalUrl || unit.typefully?.url;
    if (unit.status === "published" && published) {
      const open = el(documentRef, "a", "dk-button dk-button--secondary", "Open the published post");
      open.href = published;
      open.target = "_blank";
      open.rel = "noopener";
      bar.append(open);
    }
    bar.append(el(documentRef, "span", "promo-desk__spacer"));
    const folds = copy && !showDiff && foldsAt(unit, platform, asVersion);
    const label = el(documentRef, "label", `dk-check promo-desk__collapse${folds ? "" : " promo-desk__collapse--off"}`);
    const box = el(documentRef, "input");
    box.type = "checkbox";
    box.dataset.act = "collapsed";
    box.disabled = !folds;
    box.checked = Boolean(folds && ui.collapsed);
    box.addEventListener("change", () => actions.setCollapsed(box.checked));
    label.append(box, el(documentRef, "span", "", "Show collapsed"));
    bar.append(label);
    if (folds) more.push({ label: "Show collapsed", menu: "collapsed", checked: Boolean(ui.collapsed), run: () => actions.setCollapsed(!ui.collapsed) });
    bar.append(createMoreMenu(documentRef, {
      open: Boolean(ui.more),
      items: more,
      onToggle: (open, { silent = false } = {}) => {
        ui.more = open;
        if (!silent) actions.repaint();
      },
    }));
    return bar;
  }

  return { body, foot: footBar(), tabs: tools };
}

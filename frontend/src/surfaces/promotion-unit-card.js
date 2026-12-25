/**
 * A text post in focus on the Content queue (promotion.js): the record in
 * the detail pane (promotion-record.js builds its frame) and, while a form is
 * open, the bar in the pane's foot.
 *
 *   const { body, foot } = createUnitDetail(documentRef, { unit, occasion, today, siblings, viewer, ui, actions });
 *
 * siblings  The units of one announcement shown as one row (Slack + email +
 *           Telegram, promotion-siblings.js), `unit` being the tab shown.
 *           They get a destination tab each in place of the platform tabs;
 *           Approve, Request changes and Reject act on all of them (the
 *           surface resolves the row), Edit edits the shown one.
 *
 * body  The record: context, state, Request changes and Edit, the More menu
 *       (Move back to review, Show the full post, Calculate slop score, Add a
 *       correction note, Back to the last post, Reject…), the Next band with
 *       Approve, then the Preview section. Its head holds the versions
 *       ([3][2][1] newest first, then [Diff]) and the platform tabs (logo
 *       icons, one per platform the post goes to); its body the platform
 *       replica (or the in-place editor, or the side-by-side diff) and the
 *       quiet note (character count, placeholders) only when there is a
 *       problem. Slop score, Corrections and Details are closed rows.
 * foot  null, except while a form is open: the Request changes composer, or
 *       in edit mode Save and approve / Save / Cancel, the platforms the post
 *       goes to (toggles, Typefully posts), "Use LinkedIn text" on a platform
 *       with its own text, and for a row of related posts an "Apply to N
 *       related posts" check (off by default). The record's own actions and
 *       its Next band step aside while a form is open, so the screen never
 *       shows two filled buttons. Buttons carry data-act so keyboard
 *       shortcuts can press them; key hints live only in their tooltips.
 *
 * A platform tab whose platform has its own text (not the shared one) wears a
 * small dot and says so in its tooltip.
 *
 * ui (owned by the surface, kept per unit across repaints)
 *   platform[unitId]   'li' | 'x' | 'mail' | 'chat'
 *   version[unitId]    the version number shown (absent = newest)
 *   diff[unitId]       true while the Diff view is on
 *   collapsed          boolean: long posts show folded, as in the feed (default true)
 *   editing            unit id in edit mode, or null
 *   draft              the post's draft while editing (promotion-composer.js createDraft)
 *   applySiblings      the "Apply to N related posts" check while editing
 *   sibling[leadId]    the sibling unit id whose tab is shown
 *   requesting         unit id with the Request changes form open, or null
 *   rejecting          unit id whose Reject is waiting for its confirmation, or null
 *   requestText        the composer's general note
 *   quotes             pending inline comments [{ block, start, end, text, note }]
 *                      on the card as shown; they belong to `quotesKey`
 *                      (post, platform, version) and are dropped as soon as
 *                      any of those changes or the card is not shown
 *   quotesKey          see quotes
 *   focusQuote         true once a quote was added: its note takes the focus
 *   rows               which closed rows a person opened, per post
 *
 * actions
 *   approve(unit) reject(unit) requestChanges(unit, text) reopen(unit)
 *   save(unit, body, { approve, platforms, related }) restore(unit, n) clearBlocker(unit)
 *                      platforms: the Typefully platforms when they changed;
 *                      related: the sibling units to carry the edit over to
 *   setCollapsed(on)   fold long posts or show them whole (saved to the person's preferences)
 *   back() canGoBack() reopen the post acted on last (More menu, Z)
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
import { composePostRecord } from "./promotion-record.js";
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

export function stamp(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Berlin" });
}

function versionTitle(version) {
  return `v${version.n} · ${versionLabel(version)} · ${stamp(version.at)}${version.note ? `\nYour note: ${version.note}` : ""}`;
}

const SEND_HINT = "Enter to send, Shift+Enter for a new line";
const MARKDOWN_PHRASE = "Remove the markdown, it shows as typed";
const QUICK_PHRASES = ["Shorter", "Fix the opening line", "Less salesy, more concrete", "Wrong date or link", "Sounds AI-written"];

export function createUnitDetail(documentRef, { unit, occasion = null, today = "", siblings = [unit], viewer, ui, actions, campaignOptions = [] }) {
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

  // What it is and where it goes, for the record's context line:
  // "Post on LinkedIn + X · Alexey", "LinkedIn article · Alexey", "Slack · channel not set".
  const kind = group ? destinationParts(group) : describeUnit(editing && ui.draft.platforms ? { ...unit, platforms: ui.draft.platforms } : unit);
  // What needs a decision before the post itself: a missing campaign, a Typefully sync that went wrong.
  const callouts = [];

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
    callouts.push(attach);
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
    callouts.push(callout);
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
    callouts.push(callout);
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
    callouts.push(callout);
  }
  // The preview's head controls: the versions, then the platform tabs (logos only).
  const tools = [];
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
    tools.push(tabs);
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
    tools.push(tabs);
  }

  const content = [];
  const rows = [];
  const more = [];
  const mode = editing ? "editing" : ui.requesting === unit.id && copy ? "requesting" : "";
  const startEdit = () => {
    ui.editing = unit.id;
    ui.requesting = null;
    ui.rejecting = null;
    ui.draft = createDraft(unit);
    ui.applySiblings = false;
    delete ui.version[unit.id];
    ui.diff[unit.id] = false;
    actions.repaint();
  };
  const menuItem = (name, label, onClick) => ({ label, onClick, attrs: { "data-act": name } });
  const finish = () => ({
    body: composePostRecord(documentRef, {
      unit, occasion, today, owner, group, ui, actions, kind, mode, callouts, tools, content, rows, more,
      edit: copy && unit.status !== "published" ? { label: "Edit", start: startEdit } : null,
    }),
    foot: mode ? footBar() : null,
  });

  if (!copy) {
    const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
    empty.append(el(documentRef, "p", "dk-empty__title", "No text yet"), el(documentRef, "p", "dk-empty__desc", "Mira is still drafting this one."));
    content.push(empty);
    return finish();
  }

  // The versions, newest first, then Diff: in the preview's head, before the platform tabs.
  function rail() {
    const nav = el(documentRef, "nav", "promo-vrail");
    nav.setAttribute("aria-label", "Versions");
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
  if (versions.length > 1 && !editing) tools.unshift(rail());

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
    content.push(scheduleRow(), editor.element);
    globalThis.setTimeout?.(() => editor.focus(), 0);
  } else if (showDiff) {
    const main = el(documentRef, "div", "promo-desk__diff");
    main.append(createVersionDiff(documentRef, previous, viewed, versionLabel));
    content.push(main);
  } else {
    const card = createPostCard(documentRef, unit, { platform, collapsed: ui.collapsed, version: asVersion });
    markQuotes(documentRef, card, ui.quotes);
    content.push(card);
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
    content.push(caption);
  }

  // The stored slop-detect score as a closed row that says the score: it
  // describes the current copy, so older versions and the editor show none.
  // A post never scored offers "Calculate slop score" in the More menu
  // instead of a row that would open to one button. When the scorer is down
  // the row says so and keeps the last stored score.
  function slopRow() {
    const slop = unit.slopScore;
    const state = ui.slop?.[unit.id];
    const canScore = owner && Boolean(actions?.recalculate);
    if (!slop && !state) {
      if (canScore) more.push(menuItem("recalculate", "Calculate slop score", () => actions.recalculate(unit)));
      return null;
    }
    const section = el(documentRef, "div", "promo-desk__slop");
    section.dataset.slopSection = "";
    const value = Number(slop?.score);
    const score = slop ? (Number.isFinite(value) ? value.toFixed(2) : "Scored") : "";
    const verdict = !slop ? "Not scored yet" : slop.stale ? "stale, edited since scoring" : slop.pass ? "passes" : "over the limit";
    const facts = [slop?.scoredAt ? `Scored ${stamp(slop.scoredAt)}` : "", slop?.band || ""].filter(Boolean);
    if (facts.length) section.append(el(documentRef, "p", "promo-desk__slop-meta", facts.join(" · ")));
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
    if (canScore) {
      const scoring = state?.status === "scoring";
      const retry = button("Recalculate", "dk-button--secondary dk-button--sm", "recalculate", null, () => actions.recalculate(unit));
      retry.disabled = scoring;
      if (scoring) retry.setAttribute("aria-busy", "true");
      retry.title = scoring ? "The scorer is checking the current copy" : "Score the current copy again through the slop scorer";
      const row = el(documentRef, "div", "dk-cluster");
      row.append(retry);
      section.append(row);
    }
    return {
      key: "slop",
      title: "Slop score",
      meta: [score, verdict].filter(Boolean).join(" · "),
      body: section,
      // A score over the limit, or a scorer that just answered, is why the reader came.
      open: Boolean(state),
      fallbackOpen: Boolean(slop && !slop.pass && !slop.stale),
    };
  }

  if (!editing && !showDiff) {
    const note = countIssues(documentRef, unit, platform, asVersion);
    if (note) {
      const notes = el(documentRef, "div", "promo-desk__notes");
      notes.append(note);
      content.push(notes);
    }
    if (foldsAt(unit, platform, asVersion)) {
      more.push(menuItem("collapsed", ui.collapsed ? "Show the full post" : "Show the post collapsed", () => actions.setCollapsed(!ui.collapsed)));
    }
    if (viewed === latest) {
      const slop = slopRow();
      if (slop) rows.push(slop);
    }
    if (actions?.saveCorrection && actions?.deleteCorrection) {
      const prevVersion = versions.length >= 2 ? versions[versions.length - 2] : null;
      const count = (unit.corrections || []).length;
      const formOpen = ui.correctionForm?.unitId === unit.id;
      const startNote = () => {
        ui.correctionForm = { unitId: unit.id, correctionId: null, rejectedCopy: prevVersion?.body || "", comment: "", approvedCopy: unit.body || "" };
        actions.repaint();
      };
      // No notes yet: the row would open to one button, so the button is a menu item.
      if (!count && !formOpen) more.push(menuItem("add-correction", "Add a correction note", startNote));
      else {
        rows.push({
          key: "corrections",
          title: "Corrections",
          meta: count ? `${count} ${count === 1 ? "note" : "notes"} on rejected copy` : "A new note",
          body: createCorrectionsSection(documentRef, { unit, previousBody: prevVersion?.body || "", ui, actions, onAdd: startNote }),
          open: formOpen,
        });
      }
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

  // The bar in the pane's foot while a form is open.
  function footBar() {
    const bar = el(documentRef, "div", "promo-desk__bar");
    if (mode === "requesting") return requestBar(bar);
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
    return bar;
  }

  return finish();
}

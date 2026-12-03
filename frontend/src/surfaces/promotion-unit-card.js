/**
 * The post in focus on the Content queue (promotion.js): everything in the
 * detail pane under its head.
 *
 *   const { body, foot } = createUnitDetail(documentRef, { unit, viewer, ui, actions });
 *
 * body  The scroller content: platform tabs (logo icons, one per platform the
 *       post goes to; a single-platform post keeps the empty row so nothing
 *       moves), the version column hugging the card's left edge
 *       ([3][2][1] newest on top, then [Diff]), the platform replica (or the
 *       in-place editor, or the side-by-side diff), the Request changes form,
 *       and the quiet bottom note (character count, placeholders) only when
 *       there is a problem.
 * foot  The bar pinned to the bottom of the pane (`dk-split__foot`):
 *       Approve, Request changes, Edit, Reject and the "Show collapsed"
 *       check; in edit mode Save and approve / Save / Cancel and the shared
 *       draft hint. Buttons carry data-act so keyboard shortcuts can press
 *       them; key hints live only in their tooltips.
 *
 * ui (owned by the surface, kept per unit across repaints)
 *   platform[unitId]   'li' | 'x' | 'mail' | 'chat'
 *   version[unitId]    the version number shown (absent = newest)
 *   diff[unitId]       true while the Diff view is on
 *   collapsed          boolean, the "Show collapsed" check (default true)
 *   editing            unit id in edit mode, or null
 *   draft              the shared LinkedIn + X draft while editing
 *   requesting         unit id with the Request changes form open, or null
 *
 * actions
 *   approve(unit) reject(unit) requestChanges(unit, text)
 *   save(unit, body, { approve }) restore(unit, n) clearBlocker(unit)
 *   repaint()
 *
 * Versions come from `unit.versions` ({ n, kind, at, by, body, note?, from? },
 * oldest first). An empty array means no history yet: one v1 holding the
 * current body.
 */
import { createVersionDiff } from "./promotion-diff.js";
import { countIssues, createPostCard, foldsAt, platformLogo, platformsFor } from "./promotion-preview.js";
import { createDraft, createEditor } from "./promotion-composer.js";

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
const QUICK_PHRASES = ["Shorter", "Fix the opening line", "Less salesy, more concrete", "Wrong date or link", "Sounds AI-written"];

/** One quiet line for a post that is not waiting on Alexey. */
function stateText(unit) {
  if (unit.status === "changes-requested") return ["neutral", "With Mira. She rewrites it on her next run."];
  if (unit.status === "draft" && !hasUnitCopy(unit)) return ["neutral", "Mira hasn't written this yet."];
  if (unit.blockedBy) return ["danger", `Blocked: ${unit.blockedBy}`];
  if (unit.status === "approved") return ["info", "Approved, waiting to be scheduled."];
  if (unit.status === "scheduled") return ["success", "Scheduled. Changing it withdraws the approval."];
  if (unit.status === "published") return ["neutral", "Published."];
  if (unit.status === "rejected") return ["danger", "Rejected. It will not go out."];
  return null;
}

export function createUnitDetail(documentRef, { unit, viewer, ui, actions }) {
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
  const platforms = platformsFor(unit);
  const platform = platforms.some(([kind]) => kind === ui.platform[unit.id]) ? ui.platform[unit.id] : platforms[0][0];
  const asVersion = viewed === latest ? undefined : { body: viewed.body };
  const copy = hasUnitCopy(unit);

  const body = el(documentRef, "div", "promo-desk");
  body.dataset.unitId = unit.id;
  const state = needsReview(unit) ? null : stateText(unit);
  if (state) {
    const line = el(documentRef, "p", "promo-desk__state");
    line.append(el(documentRef, "span", `dk-dot dk-dot--${state[0]}`), state[1]);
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
  if (platforms.length > 1 && copy) {
    const tabs = el(documentRef, "div", "dk-tabs dk-tabs--sm promo-desk__tabs");
    tabs.setAttribute("role", "tablist");
    tabs.setAttribute("aria-label", "Platform");
    platforms.forEach(([kind, label], index) => {
      const tab = el(documentRef, "button", "dk-tab promo-desk__tab");
      tab.type = "button";
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-label", label);
      tab.title = `${label} (${index + 1})`;
      tab.dataset.plat = kind;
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
  if (editing) {
    ui.draft ||= createDraft(unit);
    editor = createEditor(documentRef, unit, {
      platform,
      draft: ui.draft,
      onSubmit: () => actions.save(unit, editor.getBody(), { approve: owner && needsReview(unit) }),
      onCancel: () => {
        ui.editing = null;
        ui.draft = null;
        actions.repaint();
      },
    });
    editor.element.prepend(rail());
    body.append(editor.element);
    globalThis.setTimeout?.(() => editor.focus(), 0);
  } else if (showDiff) {
    const main = el(documentRef, "div", "promo-desk__diff");
    main.append(rail(), createVersionDiff(documentRef, previous, viewed, versionLabel));
    body.append(main);
  } else {
    const card = createPostCard(documentRef, unit, { platform, collapsed: ui.collapsed, version: asVersion });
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

  if (!editing && !showDiff) {
    const note = countIssues(documentRef, unit, platform, asVersion);
    if (note) {
      const notes = el(documentRef, "div", "promo-desk__notes");
      notes.append(note);
      body.append(notes);
    }
  }

  // Request changes: the only comment path. It takes over the bottom bar like a chat composer.
  function requestBar(bar) {
    bar.classList?.add("promo-desk__bar--request");
    const text = el(documentRef, "textarea", "dk-textarea promo-desk__ask");
    text.rows = 1;
    text.placeholder = "What should Mira change?";
    text.setAttribute("aria-label", "What should Mira change?");
    text.value = ui.requestText || "";
    const fit = () => {
      text.style.height = "auto";
      text.style.height = `${Math.min(text.scrollHeight || 0, 160)}px`;
    };
    text.addEventListener("input", () => {
      ui.requestText = text.value;
      fit();
    });
    const send = () => {
      const value = text.value.trim();
      if (value) actions.requestChanges(unit, value);
      else text.focus();
    };
    const cancel = () => {
      ui.requesting = null;
      ui.requestText = "";
      actions.repaint();
    };
    text.addEventListener("keydown", (event) => {
      event.stopPropagation?.();
      if (event.key === "Escape") cancel();
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) send();
    });
    const quick = el(documentRef, "div", "promo-desk__quick");
    for (const phrase of QUICK_PHRASES) {
      const add = el(documentRef, "button", "promo-desk__phrase", phrase);
      add.type = "button";
      add.addEventListener("click", () => {
        text.value = `${text.value ? text.value.replace(/\s*$/, " ") : ""}${phrase}.`;
        ui.requestText = text.value;
        fit();
        text.focus();
      });
      quick.append(add);
    }
    const row = el(documentRef, "div", "promo-desk__askrow");
    row.append(
      text,
      button("Send for review", "dk-button--primary", "send-request", "⌘↵", send),
      button("Cancel", "dk-button--secondary", "cancel-request", "Esc", cancel),
    );
    bar.append(quick, row);
    globalThis.setTimeout?.(() => {
      fit();
      text.focus?.({ preventScroll: true });
    }, 0);
    return bar;
  }

  function footBar() {
    const bar = el(documentRef, "div", "promo-desk__bar");
    if (ui.requesting === unit.id && !editing && copy) return requestBar(bar);
    if (editing) {
      const review = owner && needsReview(unit);
      if (review) bar.append(button("Save and approve", "dk-button--primary", "save-approve", "⌘↵", () => actions.save(unit, editor.getBody(), { approve: true })));
      bar.append(
        button("Save", review ? "dk-button--secondary" : "dk-button--primary", "save", review ? null : "⌘↵", () => actions.save(unit, editor.getBody(), { approve: false })),
        button("Cancel", "dk-button--secondary", "cancel-edit", "Esc", () => {
          ui.editing = null;
          ui.draft = null;
          actions.repaint();
        }),
      );
      if (platforms.length > 1) {
        const other = platforms.find(([kind]) => kind !== platform)?.[1];
        bar.append(el(documentRef, "span", "promo-desk__hint", `Switch to ${other} to edit it too. Save keeps both.`));
      }
      return bar;
    }
    if (owner && APPROVABLE.includes(unit.status) && copy) {
      bar.append(button("Approve", "dk-button--primary", "approve", "A", () => actions.approve(unit)));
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
      bar.append(button("Edit", "dk-button--secondary", "edit", "E", () => {
        ui.editing = unit.id;
        ui.requesting = null;
        ui.draft = createDraft(unit);
        delete ui.version[unit.id];
        ui.diff[unit.id] = false;
        actions.repaint();
      }));
    }
    if (owner && unit.status === "draft") {
      bar.append(button("Reject", "promo-desk__reject", "reject", "X", () => actions.reject(unit)));
    }
    bar.append(button("Skip", "promo-desk__reject", "skip", "J", () => actions.skip(unit)));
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
    box.addEventListener("change", () => {
      ui.collapsed = box.checked;
      actions.repaint();
    });
    label.append(box, el(documentRef, "span", "", "Show collapsed"));
    bar.append(label);
    return bar;
  }

  return { body, foot: footBar(), tabs: tools };
}

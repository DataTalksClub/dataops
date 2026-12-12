// Content queue at /content: Alexey's review desk for Mira's posts.
//
// A page header ("N to review · M going out this week" and a campaign filter
// that autocompletes), then a dk-split: one list on the left and the post in
// focus on the right (promotion-unit-card.js) with its action bar pinned to
// the bottom of the pane. A segmented "Needs you N | All M" in the list head
// (saved on the profile as contentQueue.view) picks the list. "Needs you" is
// the review queue, one group per campaign, most urgent first, "No campaign"
// last; no group heads when one campaign is left or the filter picks one.
// "All" is every post by day, late ones on top of Today, queue rows marked
// "Needs you" and a campaign's posts together within the day, then a
// collapsed "Recently published" (last 7 days). The list model is
// promotion-queue.js. J/K, auto-advance and "N of M" walk the queue in group
// order, so the desk finishes a campaign first; any other row opens
// read-only with the bar actions its status allows. Sibling units of one
// announcement (Slack + email + Telegram, promotion-siblings.js) are one row
// with a tab per destination; Approve, Request changes and Reject act on all.
//
// Approve, Request changes, Reject and Save and approve go to the server at
// once and move on to the next post; a toast appears only when a call fails.
// "Back" (Z) reopens the post acted on last, as a stack. "Move back to review"
// (approved, rejected, changes-requested) puts a decided post back into the
// queue as a draft and keeps it in focus.
//
// URL state: ?post=<unitId> opens that post (the Campaigns page links here,
// any status), ?campaign=<occasionKey> (or "none") filters the queue.
//
// Phone (promotion-mobile.js): one pane at a time. /content opens on the
// list; a tapped row, or ?post=, opens the post full screen with "Queue" back
// to the list in its head (a tapped row is a history entry, so the OS Back
// returns to the list too). The bar keeps Approve and Request changes and a
// "More" menu; a quick horizontal swipe on the post steps through the queue.
//
// Keys (hints only in tooltips): A approve, R request changes, E edit,
// X reject, J/K next/previous, 1/2 platform, D diff, Z back, Esc closes,
// C comments on the text selected in the card (promotion-comments.js).
import { SPLIT_BACK_ICON } from "./split-back-icon.js";
import { accountLabel, avatarFor, mailShortLabel, platformLogo, platformsFor } from "./promotion-preview.js";
import { createTypefullySync } from "./promotion-typefully-sync.js";
import { createQuoteButton } from "./promotion-comments.js";
import { siblingLogo } from "./promotion-siblings.js";
import { applyEdit } from "./promotion-propagate.js";
import { createUnitDetail, el, hasUnitCopy, isRevised, needsReview, shortDate } from "./promotion-unit-card.js";
import { createVideoDetail, isShortVideo } from "./promotion-video.js";
import { attachSwipe, isPhone, trackKeyboard } from "./promotion-mobile.js";
import {
  NO_CAMPAIGN, allGroups, appendUnitMetaBadges, attachCampaignOptions, campaignOf, campaignOptions, dayDiff, excerpt, goingOutThisWeek, leadText, planUnits, plural, queueGroups,
  reviewItems, unitStatus,
} from "./promotion-queue.js";

export { hasUnitCopy };

export const CONTENT_PATH = "/content";
const TOAST_MS = 6000;
const PREFERENCES_PATH = "/api/me/preferences";
const SHOW_COLLAPSED = "contentQueue.showCollapsed";
const LIST_VIEW = "contentQueue.view";
const LIST_VIEWS = ["needs-you", "all"];
const SAVE_PREFERENCE_MS = 600;
const CHEVRON_NEXT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';

export function createPromotionSurface(context) {
  const {
    documentList,
    documentRef = document,
    getActiveWorkspaceRoute,
    request,
    setRouteTitle,
    workApiUrl,
  } = context;
  let plan = null;
  let error = "";
  let inflight = null;
  let current = "";
  let campaign = "";
  let approvalFilter = "";
  let view = "detail";
  // The list: "needs-you" (the review queue only) or "all"; saved on the profile.
  let listView = "needs-you";
  let viewPicked = false;
  let showPublished = false;
  // Posts acted on, most recent last: Back walks down it.
  const backStack = [];
  let toastTimer = null;
  const hidden = new Set();
  // Each campaign group's most urgent time this session (see queueGroups).
  const pinned = new Map();
  const ui = {
    platform: {}, version: {}, diff: {}, sibling: {}, collapsed: true, editing: null, draft: null,
    requesting: null, requestText: "", quotes: [], quotesKey: "", focusQuote: false, more: false,
    correctionForm: null, slop: {},
  };
  const windowRef = documentRef.defaultView || globalThis;

  const api = (path, options = {}) =>
    request(workApiUrl(`/api/promotion${path}`), {
      ...options,
      headers: { "content-type": "application/json", ...(options.headers || {}) },
    });
  const unitPath = (unit, action = "") => `/units/${encodeURIComponent(unit.id)}${action}`;
  const post = (path, payload) => api(path, { method: "POST", body: JSON.stringify(payload) });

  const typefullySync = createTypefullySync({
    documentRef,
    api: (path, options) => api(path, options),
    onLinked: async () => {
      await load();
      paint();
    },
  });

  function syncBadge() {
    const badge = documentRef.querySelector("#promotion-nav-count");
    if (!badge) return;
    const count = plan ? reviewItems(plan, { hidden }).length : 0;
    badge.hidden = count === 0;
    badge.textContent = count ? String(count) : "";
    if (count) badge.setAttribute("aria-label", `${count} posts waiting for approval`);
    else badge.removeAttribute("aria-label");
  }

  // One request in flight at a time: the startup badge refresh and the page
  // render share it.
  function load() {
    inflight ||= (async () => {
      try {
        plan = await api("/plan");
        error = "";
      } catch (caught) {
        error = caught?.message || "The content queue is unavailable";
      } finally {
        inflight = null;
        syncBadge();
      }
    })();
    return inflight;
  }

  // "Show collapsed" and the list view live on the person's profile, so the defaults follow them.
  async function loadPreferences() {
    try {
      const saved = (await request(workApiUrl(PREFERENCES_PATH)))?.preferences;
      if (typeof saved?.[SHOW_COLLAPSED] === "boolean") ui.collapsed = saved[SHOW_COLLAPSED];
      if (LIST_VIEWS.includes(saved?.[LIST_VIEW])) listView = saved[LIST_VIEW];
    } catch {
      // Keep the defaults; the page works without saved preferences.
    }
  }
  const preferenceTimers = {};
  function savePreference(key, value, label) {
    globalThis.clearTimeout(preferenceTimers[key]);
    preferenceTimers[key] = globalThis.setTimeout(() => {
      request(workApiUrl(PREFERENCES_PATH), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [key]: value }),
      }).catch?.(() => toast(`Could not save the ${label} setting.`));
    }, SAVE_PREFERENCE_MS);
  }
  function setCollapsed(on) {
    ui.collapsed = on;
    paint();
    savePreference(SHOW_COLLAPSED, on, "Show collapsed");
  }
  function setListView(value) {
    listView = value;
    viewPicked = true;
    paint({ top: true });
    savePreference(LIST_VIEW, value, "list view");
  }
  // "Needs you" unless the person picked "All", or there is nothing to review
  // and they have not asked for the empty "Needs you" list this session.
  const shownView = (count) => (listView === "all" || (!count && !viewPicked) ? "all" : "needs-you");

  async function refreshPromotionBadge() {
    await load();
    paint();
  }

  const surface = () => documentList.querySelector(".promo-queue");

  // ---------- toast ----------
  // Only failures: a call that went wrong must say so.
  function toast(message, { tone = "danger" } = {}) {
    const node = surface()?.querySelector("[data-promo-toast]");
    if (!node) return;
    node.className = `dk-toast promo-toast dk-toast--${tone}`;
    node.replaceChildren(el(documentRef, "span", "dk-toast__message", message));
    node.hidden = false;
    globalThis.clearTimeout(toastTimer);
    toastTimer = globalThis.setTimeout(() => {
      node.hidden = true;
    }, TOAST_MS);
  }

  // ---------- actions ----------
  const resetForms = () => {
    ui.editing = null;
    ui.draft = null;
    ui.requesting = null;
    ui.requestText = "";
    ui.quotes = [];
    ui.more = false;
    ui.correctionForm = null;
  };

  /** Every unit of the row this unit belongs to (its siblings), `unit` itself in its place. */
  function rowUnits(unit) {
    const rows = [...queueGroups(plan, { campaign, hidden, pinned }).items, ...allGroups(plan, { campaign, hidden }).groups.flatMap((day) => day.items)];
    const row = rows.find(({ siblings }) => siblings.some((item) => item.id === unit.id));
    return row ? row.siblings.map((item) => (item.id === unit.id ? unit : item)) : [unit];
  }

  /** Send the action for every unit of the row now and move on to the next post in the queue. */
  async function act(units, { verb, run }) {
    const ids = units.map((unit) => unit.id);
    const { items } = queueGroups(plan, { campaign, hidden, pinned });
    const index = items.findIndex(({ siblings }) => siblings.some((item) => ids.includes(item.id)));
    const next = index >= 0 ? items[index + 1] || items[index - 1] : null;
    backStack.push(ids[0]);
    for (const id of ids) hidden.add(id);
    resetForms();
    if (index >= 0 || ids.includes(current)) current = next?.unit.id || "";
    syncBadge();
    paint({ reveal: true });
    try {
      await Promise.all(units.map((unit) => run(unit)));
    } catch (caught) {
      toast(`Could not ${verb} “${units[0].title}”: ${caught?.message || "request failed"}`);
    }
    for (const id of ids) hidden.delete(id);
    await load();
    paint();
  }

  /** Reopen the post acted on last. */
  function back() {
    const id = backStack.pop();
    if (id) select(id);
  }

  async function now(unit, { verb, run }) {
    try {
      await run();
      resetForms();
      await load();
      paint();
      return true;
    } catch (caught) {
      toast(`Could not ${verb} “${unit.title}”: ${caught?.message || "request failed"}`);
      return false;
    }
  }

  /** Apply one post's edit to its related posts, one PATCH each (each leaves its own feedback entry); a sentence saying what happened. */
  async function carryEdit(before, after, related) {
    const done = [];
    const partly = [];
    const skipped = [];
    for (const item of related) {
      const name = platformsFor(item)[0][1];
      const { text, applied, missed } = applyEdit(before, after, item.body || "");
      if (!applied) {
        skipped.push(name);
        continue;
      }
      await api(unitPath(item), { method: "PATCH", body: JSON.stringify({ version: item.version, body: text }) });
      (missed ? partly : done).push(name);
    }
    const list = (names) => names.join(", ");
    return [
      done.length ? `Applied to ${list(done)}.` : "",
      partly.length ? `Partly applied to ${list(partly)}: some changed text was not there.` : "",
      skipped.length ? `${list(skipped)} did not have the changed text, left as it was.` : "",
    ].filter(Boolean).join(" ");
  }

  const actions = {
    approve: (unit) => act(rowUnits(unit), {
      verb: "approve",
      run: (item) => post(unitPath(item, "/approve"), { version: item.version }),
    }),
    reject: (unit) => act(rowUnits(unit), {
      verb: "reject",
      run: (item) => post(unitPath(item, "/reject"), { version: item.version }),
    }),
    requestChanges: (unit, body) => act(rowUnits(unit), {
      verb: "send",
      run: (item) => post(unitPath(item, "/request-changes"), { version: item.version, body }),
    }),
    async save(unit, body, { approve = false, platforms, schedule, related = [] } = {}) {
      let saved = null;
      let carried = null;
      const ok = await now(unit, {
        verb: "save",
        run: async () => {
          const patch = {
            version: unit.version,
            body,
            ...(platforms ? { platforms } : {}),
            ...(schedule ? { plannedDate: schedule.plannedDate, plannedTime: schedule.plannedTime } : {}),
          };
          saved = (await api(unitPath(unit), { method: "PATCH", body: JSON.stringify(patch) }))?.unit;
          delete ui.version[unit.id];
          ui.diff[unit.id] = false;
          // The related posts take the same edit only where they have the same text (promotion-propagate.js).
          if (related.length) carried = await carryEdit(unit.body || "", body, related);
        },
      });
      if (carried) toast(carried, { tone: "neutral" });
      // A copy change that auto-approves (template or copy-bank origin) needs no second step.
      if (!ok || !approve || saved?.status === "approved" || saved?.status === "scheduled") return;
      const fresh = planUnits(plan).find(({ unit: item }) => item.id === unit.id)?.unit || { ...unit, version: saved?.version ?? unit.version + 1 };
      actions.approve(fresh);
    },
    // Move back to review: the post stays in focus and rejoins the queue as a draft.
    reopen: (unit) => now(unit, {
      verb: "move back to review",
      run: () => post(unitPath(unit, "/reopen"), { version: unit.version }),
    }),
    restore: (unit, n) => now(unit, {
      verb: "restore",
      run: async () => {
        await post(unitPath(unit, "/restore"), { n, version: unit.version });
        delete ui.version[unit.id];
        ui.diff[unit.id] = false;
      },
    }),
    clearBlocker: (unit) => now(unit, {
      verb: "clear the blocker on",
      run: () => api(unitPath(unit), { method: "PATCH", body: JSON.stringify({ version: unit.version, blockedBy: null }) }),
    }),
    attachOccasion: (unit, occasionKey) => now(unit, {
      verb: "attach",
      run: () => post(unitPath(unit, "/attach-occasion"), { occasionKey, version: unit.version }),
    }),
    resolveTypefully: (unit, resolution) => now(unit, {
      verb: "resolve Typefully sync for",
      run: () => post(unitPath(unit, "/typefully/resolve"), { resolution, version: unit.version }),
    }),
    // Recalculate the slop score through the Contabo scorer. The post stays in
    // focus; a down scorer shows "Score unavailable" inline and keeps the
    // stored score, never a crash toast.
    async recalculate(unit) {
      ui.slop ||= {};
      ui.slop[unit.id] = { status: "scoring" };
      paint();
      try {
        await post(unitPath(unit, "/slop-recalculate"), { version: unit.version });
        delete ui.slop[unit.id];
        await load();
        paint();
      } catch (caught) {
        if (caught?.code === "slop_scorer_unavailable") ui.slop[unit.id] = { status: "unavailable" };
        else if (caught?.code === "non_english") ui.slop[unit.id] = { status: "non-english" };
        else {
          delete ui.slop[unit.id];
          toast(`Could not recalculate the slop score for “${unit.title}”: ${caught?.message || "request failed"}`);
        }
        paint();
      }
    },
    saveCorrection: (unit, { correctionId, rejectedCopy, comment, approvedCopy }) => now(unit, {
      verb: correctionId ? "update correction on" : "add correction to",
      run: () => {
        const payload = {
          version: unit.version,
          rejectedCopy,
          comment,
          ...(approvedCopy !== undefined ? { approvedCopy } : {}),
        };
        if (correctionId) {
          return api(unitPath(unit, `/corrections/${encodeURIComponent(correctionId)}`), {
            method: "PATCH",
            body: JSON.stringify(payload),
          });
        }
        return post(unitPath(unit, "/corrections"), payload);
      },
    }),
    deleteCorrection: (unit, correctionId) => now(unit, {
      verb: "delete correction from",
      run: () => api(unitPath(unit, `/corrections/${encodeURIComponent(correctionId)}?version=${encodeURIComponent(String(unit.version))}`), {
        method: "DELETE",
      }),
    }),
    skip: () => {
      // Skip: leave this post as it is and move on to the next one in the queue.
      const { items } = queueGroups(plan, { campaign, hidden, pinned });
      if (!items.length) return;
      const index = items.findIndex(({ unit }) => unit.id === current);
      select(items[(index + 1 + items.length) % items.length].unit.id);
    },
    repaint: () => paint(),
    setCollapsed,
    back,
    canGoBack: () => backStack.length > 0,
    reload: async () => {
      await load();
      paint();
    },
  };

  // ---------- URL ----------
  // ?post= names the post open in the detail; the list alone (a phone) has none.
  function pageUrl() {
    const params = new URLSearchParams();
    if (campaign) params.set("campaign", campaign);
    if (approvalFilter) params.set("approval", approvalFilter);
    if (current && view === "detail") params.set("post", current);
    const query = params.toString();
    return `${CONTENT_PATH}${query ? `?${query}` : ""}`;
  }

  function writeUrl() {
    const url = pageUrl();
    const history = globalThis.history;
    if (history?.replaceState && globalThis.location && `${globalThis.location.pathname}${globalThis.location.search}` !== url) {
      history.replaceState(history.state, "", url);
    }
  }

  function select(id, { toDetail = true } = {}) {
    if (id !== current) {
      resetForms();
    }
    // A phone going from the list to a post: a history entry, so Back returns to the list.
    const opening = toDetail && view !== "detail" && isPhone(windowRef);
    current = id;
    if (toDetail) view = "detail";
    if (opening && globalThis.history?.pushState) globalThis.history.pushState({ ...(globalThis.history.state || {}), promoDetail: true }, "", pageUrl());
    paint({ reveal: true });
  }

  function toList() {
    if (globalThis.history?.state?.promoDetail) {
      globalThis.history.back();
      return;
    }
    view = "list";
    resetForms();
    paint({ reveal: true });
  }

  // ---------- header ----------
  function campaignFilter() {
    const options = campaignOptions(plan);
    const chosen = options.find((option) => option.key === campaign)
      || (campaign ? { key: campaign, name: (plan.occasions || []).find((o) => o.key === campaign)?.title || campaign, count: 0 } : null);
    const wrap = el(documentRef, "span", "promo-campaign-filter");
    const input = el(documentRef, "input", "dk-input promo-campaign-filter__input");
    input.type = "text";
    input.placeholder = "All campaigns";
    input.autocomplete = "off";
    input.value = chosen ? chosen.name : "";
    input.setAttribute("role", "combobox");
    input.setAttribute("aria-label", "Filter by campaign");
    input.setAttribute("aria-autocomplete", "list");
    input.setAttribute("aria-expanded", "false");
    input.setAttribute("aria-controls", "promo-campaign-options");
    input.dataset.act = "campaign-filter";
    const popup = el(documentRef, "div", "dk-tag-input__popup promo-campaign-filter__popup");
    popup.id = "promo-campaign-options";
    popup.setAttribute("role", "listbox");
    popup.hidden = true;
    let active = 0;
    let shown = [];
    const pick = (option) => {
      campaign = option ? option.key : "";
      current = "";
      resetForms();
      paint();
    };
    const close = () => {
      popup.hidden = true;
      input.setAttribute("aria-expanded", "false");
      input.removeAttribute("aria-activedescendant");
    };
    const render = () => {
      const query = input.value.trim().toLowerCase();
      const unchanged = chosen && input.value === chosen.name;
      shown = options.filter((option) => !query || unchanged || option.name.toLowerCase().includes(query));
      active = Math.min(active, Math.max(shown.length - 1, 0));
      popup.replaceChildren();
      shown.forEach((option, index) => {
        const row = el(documentRef, "div", `dk-tag-input__option${index === active ? " is-active" : ""}`);
        row.id = `promo-campaign-option-${index}`;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(option.key === campaign));
        row.dataset.campaign = option.key;
        row.append(
          el(documentRef, "span", "dk-tag-input__text", option.name),
          el(documentRef, "span", "promo-campaign-filter__meta", `${option.date ? `${shortDate(option.date)} · ` : ""}${option.count}`),
        );
        row.addEventListener("mousedown", (event) => {
          event.preventDefault();
          pick(option);
        });
        popup.append(row);
      });
      if (!shown.length) popup.append(el(documentRef, "div", "dk-tag-input__empty", "No campaign matches"));
      popup.hidden = false;
      input.setAttribute("aria-expanded", "true");
      if (shown.length) input.setAttribute("aria-activedescendant", `promo-campaign-option-${active}`);
    };
    input.addEventListener("focus", () => {
      input.select?.();
      active = 0;
      render();
    });
    input.addEventListener("input", () => {
      active = 0;
      render();
    });
    input.addEventListener("blur", () => {
      close();
      input.value = chosen ? chosen.name : "";
    });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation?.();
      if (event.key === "ArrowDown") {
        event.preventDefault();
        active = Math.min(active + 1, shown.length - 1);
        render();
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        active = Math.max(active - 1, 0);
        render();
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (shown[active]) pick(shown[active]);
      } else if (event.key === "Escape") {
        if (campaign) pick(null);
        else {
          input.value = "";
          close();
          input.blur?.();
        }
      }
    });
    wrap.append(input);
    if (chosen) {
      const clear = el(documentRef, "button", "dk-icon-button dk-icon-button--sm promo-campaign-filter__clear", "×");
      clear.type = "button";
      clear.setAttribute("aria-label", "Show all campaigns");
      clear.title = "Show all campaigns";
      clear.addEventListener("click", () => pick(null));
      wrap.append(clear);
    }
    wrap.append(popup);
    return wrap;
  }

  function approvalSelect() {
    const select = el(documentRef, "select", "dk-select promo-queue__approvalfilter");
    select.setAttribute("aria-label", "Filter by approval");
    select.dataset.filter = "approval";
    for (const [value, label] of [
      ["", "All approvals"],
      ["human", "Human-approved"],
      ["automatic", "Automatic"],
      ["none", "Approval: none"],
    ]) {
      const opt = el(documentRef, "option", "", label);
      opt.value = value;
      if (value === approvalFilter) opt.selected = true;
      select.append(opt);
    }
    select.value = approvalFilter;
    select.addEventListener("change", () => {
      approvalFilter = select.value;
      if (approvalFilter && !queueGroups(plan, { campaign, approval: approvalFilter, hidden, pinned }).items.length) {
        listView = "all";
      }
      current = "";
      paint({ top: true });
    });
    return select;
  }

  function header(count) {
    const head = el(documentRef, "header", "dk-page-header promo-queue__header");
    const main = el(documentRef, "div", "dk-page-header__main");
    main.append(el(documentRef, "h1", "dk-page-header__title", "Content queue"));
    const sub = el(documentRef, "div", "dk-page-header__subtitle promo-queue__subtitle");
    const week = goingOutThisWeek(plan);
    sub.append(
      el(documentRef, "span", "", `${count ? `${count} to review` : "Nothing to review"} · ${week} going out this week`),
      campaignFilter(),
      approvalSelect(),
    );
    main.append(sub);
    head.append(main);
    if (plan?.viewer?.owner) {
      const tools = el(documentRef, "div", "dk-page-header__actions");
      tools.append(typefullySync.button);
      head.append(tools);
    }
    return head;
  }

  // ---------- the split ----------
  /**
   * One row. `quiet`: not waiting on Alexey (a status dot and word). `mark`:
   * a queue row among the rest ("All"), so it says "Needs you".
   */
  function itemRow({ unit, occasion, siblings }, { quiet = false, showCamp = true, mark = false } = {}) {
    const row = el(documentRef, "li");
    const link = el(documentRef, "a", `dk-split__item promo-queue__item${quiet ? " promo-queue__item--quiet" : ""}`);
    link.href = `${CONTENT_PATH}?post=${encodeURIComponent(unit.id)}`;
    link.dataset.id = unit.id;
    if (unit.id === current) link.setAttribute("aria-current", "true");
    link.addEventListener("click", (event) => {
      if (event.button > 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      select(unit.id);
    });
    const name = el(documentRef, "span", "dk-split__name");
    name.append(el(documentRef, "span", "promo-queue__text", excerpt(unit)));
    const meta = el(documentRef, "span", "dk-split__meta promo-queue__meta");
    if (quiet) {
      const status = unitStatus(unit);
      const word = el(documentRef, "span", "promo-queue__status");
      word.append(el(documentRef, "span", `dk-dot dk-dot--${status.tone}`), status.word);
      if (status.title) word.title = status.title;
      meta.append(word);
    } else if (mark || isRevised(unit)) {
      const word = el(documentRef, "span", "promo-queue__status promo-queue__status--you");
      word.append(el(documentRef, "span", "dk-dot promo-queue__dot"), isRevised(unit) ? "Rewritten" : "Needs you");
      word.title = isRevised(unit) ? "You asked for changes; Mira rewrote this" : "Waiting for your review";
      meta.append(word);
    }
    const marks = el(documentRef, "span", "promo-queue__plat");
    const platforms = platformsFor(unit);
    marks.title = `${platforms.map(([, label]) => label).join(" + ")} · ${accountLabel(unit)}`;
    // Which account: Alexey's photo or the DTC logo.
    marks.append(avatarFor(documentRef, unit, "promo-queue__acct"));
    // Emails say which one they are ("Maven", "AISHL", "Newsletter", "Email"), not a bare envelope.
    const mail = platforms[0][0] === "mail" ? mailShortLabel(unit) : null;
    if (siblings.length > 1) {
      // One announcement to several places: a mark per destination.
      marks.title = `${siblings.map((item) => platformsFor(item)[0][1]).join(" + ")} · ${accountLabel(unit)}`;
      for (const item of siblings) {
        const kind = platformsFor(item)[0][0] === "mail" ? null : siblingLogo(item);
        marks.append(kind ? platformLogo(documentRef, kind, { small: true }) : el(documentRef, "span", "promo-queue__mailkind", mailShortLabel(item)));
      }
    } else if (mail) marks.append(el(documentRef, "span", "promo-queue__mailkind", mail));
    else for (const [kind] of platforms) marks.append(platformLogo(documentRef, kind, { small: true }));
    const camp = campaignOf(occasion);
    meta.append(marks, el(documentRef, "span", "dk-mono", `${shortDate(unit.plannedDate)}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`));
    const today = plan?.window?.today;
    const late = today && unit.plannedDate && unit.status !== "published" ? dayDiff(today, unit.plannedDate) : 0;
    if (late > 0) {
      const lateNode = el(documentRef, "span", "promo-queue__late", "late");
      lateNode.title = `${plural(late, "day")} late`;
      meta.append(lateNode);
    }
    if (showCamp) meta.append(el(documentRef, "span", "promo-queue__camp", camp ? camp.title : "No campaign"));
    appendUnitMetaBadges(documentRef, meta, unit);
    link.append(name, meta);
    row.append(link);
    return row;
  }

  const campKey = (item) => campaignOf(item.occasion)?.key || NO_CAMPAIGN;
  const campName = (item) => campaignOf(item.occasion)?.title || "No campaign";

  /** A campaign group of the review queue: a slim head (name, count, first due date) over its rows. */
  function campaignGroup({ key, label, count, due, items }) {
    const head = el(documentRef, "div", "promo-queue__group promo-queue__group--campaign");
    head.dataset.group = `campaign-${key}`;
    const name = el(documentRef, "span", "promo-queue__groupname", label);
    name.title = label;
    head.append(name, el(documentRef, "span", "dk-split__count promo-queue__groupcount", String(count)));
    if (due) head.append(el(documentRef, "span", "dk-mono promo-queue__due", `Due ${shortDate(due)}`));
    const list = el(documentRef, "ul", "dk-split__items");
    for (const item of items) list.append(itemRow(item, { showCamp: false }));
    return [head, list];
  }

  /**
   * A day of "All". Two or more posts of one campaign in a row get a tiny
   * campaign label above them instead of the name on every row.
   */
  function dayGroup(key, label, items) {
    const head = el(documentRef, "div", "promo-queue__group");
    head.dataset.group = key;
    head.append(el(documentRef, "span", "", label));
    const list = el(documentRef, "ul", "dk-split__items");
    items.forEach((item, index) => {
      const run = (other) => other && campKey(other) === campKey(item);
      const inRun = run(items[index - 1]) || run(items[index + 1]);
      if (inRun && !run(items[index - 1])) {
        const tag = el(documentRef, "li", "promo-queue__runlabel", campName(item));
        tag.title = campName(item);
        tag.dataset.campaign = campKey(item);
        list.append(tag);
      }
      const waiting = needsReview(item.unit);
      list.append(itemRow(item, { quiet: !waiting, mark: waiting, showCamp: !inRun }));
    });
    return [head, list];
  }

  function listPane(groups, total, headed) {
    const pane = el(documentRef, "section", "dk-split__list promo-queue__list");
    pane.setAttribute("aria-label", "Content");
    const head = el(documentRef, "header", "dk-split__head promo-queue__listhead");
    const all = allGroups(plan, { campaign, approval: approvalFilter, hidden });
    const shown = shownView(total);
    const everything = all.groups.reduce((sum, day) => sum + day.items.length, 0) + all.published.length;
    // dakit segmented control as a radiogroup (docs/segmented.md).
    const tabs = el(documentRef, "div", "dk-tabs dk-tabs--sm promo-queue__views");
    tabs.setAttribute("role", "radiogroup");
    tabs.setAttribute("aria-label", "Show");
    for (const [value, label, count] of [["needs-you", "Needs you", total], ["all", "All", everything]]) {
      const tab = el(documentRef, "button", "dk-tab", label);
      tab.append(el(documentRef, "span", "dk-count", String(count)));
      tab.type = "button";
      tab.setAttribute("role", "radio");
      tab.setAttribute("aria-checked", String(shown === value));
      tab.dataset.view = value;
      tab.addEventListener("click", () => {
        if (shown !== value) setListView(value);
      });
      tabs.append(tab);
    }
    head.append(el(documentRef, "h2", "dk-split__title", "Content"), tabs);
    const scroll = el(documentRef, "div", "dk-split__scroll");

    if (shown === "needs-you") {
      // The review queue alone, by campaign; the most urgent group is on top.
      if (headed) for (const item of groups) scroll.append(...campaignGroup(item));
      else if (total) {
        const list = el(documentRef, "ul", "dk-split__items");
        for (const item of groups.flatMap((one) => one.items)) list.append(itemRow(item));
        scroll.append(list);
      } else {
        const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
        empty.append(el(documentRef, "p", "dk-empty__title", "All reviewed"), el(documentRef, "p", "dk-empty__desc", "New drafts from Mira land here."));
        scroll.append(empty);
      }
    } else {
      // Everything by day, today (and anything late) first; queue rows say "Needs you".
      for (const day of all.groups) scroll.append(...dayGroup(`day-${day.key}`, day.label, day.items));
      if (all.published.length) {
        const toggle = el(documentRef, "button", "promo-queue__section promo-queue__toggle");
        toggle.type = "button";
        toggle.dataset.section = "published";
        toggle.setAttribute("aria-expanded", String(showPublished));
        toggle.append(`${showPublished ? "▾" : "▸"} Recently published`, el(documentRef, "span", "dk-split__count", String(all.published.length)));
        toggle.addEventListener("click", () => {
          showPublished = !showPublished;
          paint();
        });
        scroll.append(toggle);
        if (showPublished) {
          const list = el(documentRef, "ul", "dk-split__items");
          for (const item of all.published) list.append(itemRow(item, { quiet: true }));
          scroll.append(list);
        }
      }
    }
    pane.append(head, scroll);
    return pane;
  }

  function detailPane(found, items) {
    const pane = el(documentRef, "section", "dk-split__detail promo-queue__detail");
    pane.setAttribute("aria-label", "Post in focus");
    const head = el(documentRef, "header", "dk-split__head promo-queue__head");
    const back = el(documentRef, "button", "dk-split__back");
    back.type = "button";
    back.innerHTML = SPLIT_BACK_ICON;
    back.append(`Queue (${items.length})`);
    back.setAttribute("aria-label", `Back to the queue (${items.length})`);
    back.addEventListener("click", toList);
    head.append(back);
    if (!found) {
      head.append(el(documentRef, "h2", "dk-split__title", "Content queue"));
      const empty = el(documentRef, "div", "dk-split__empty");
      const box = el(documentRef, "div", "dk-empty");
      box.append(el(documentRef, "p", "dk-empty__title", "Nothing left to review"), el(documentRef, "p", "dk-empty__desc", "New drafts from Mira land here."));
      empty.append(box);
      pane.append(head, empty);
      return pane;
    }
    const { occasion, siblings } = found;
    // A row of siblings shows the destination tab picked, or its first unit.
    const unit = siblings.find((item) => item.id === ui.sibling[found.unit.id]) || found.unit;
    const camp = campaignOf(occasion);
    const title = el(documentRef, "h2", "dk-split__title promo-queue__title", camp ? camp.title : "No campaign");
    title.tabIndex = -1;
    if (camp) title.title = camp.title; // the full name when the head cuts it short
    const ctx = el(documentRef, "p", "promo-queue__ctx");
    ctx.append(el(documentRef, "span", "dk-mono promo-queue__when", `${shortDate(unit.plannedDate)}${unit.plannedTime ? `, ${unit.plannedTime}` : ""}`));
    const lead = leadText(unit, occasion);
    if (lead) {
      const leadNode = el(documentRef, "span", "promo-queue__lead", lead);
      leadNode.title = lead;
      ctx.append(leadNode);
    }
    const today = plan?.window?.today;
    const late = today && unit.plannedDate ? dayDiff(today, unit.plannedDate) : 0;
    if (late > 0 && !["published", "rejected"].includes(unit.status)) ctx.append(el(documentRef, "span", "promo-queue__late", `${plural(late, "day")} late`));
    const index = items.findIndex(({ unit: item }) => item.id === found.unit.id);
    const position = el(documentRef, "span", "promo-queue__pos", index >= 0 ? `${index + 1} of ${items.length}` : "Not in the queue");
    const step = (delta) => {
      if (!items.length) return;
      const from = index < 0 ? (delta > 0 ? -1 : 0) : index;
      select(items[(from + delta + items.length) % items.length].unit.id);
    };
    const arrow = (label, icon, delta) => {
      const button = el(documentRef, "button", `dk-icon-button promo-queue__step promo-queue__step--${delta > 0 ? "next" : "prev"}`);
      button.type = "button";
      button.setAttribute("aria-label", label);
      button.title = label;
      button.innerHTML = icon;
      button.disabled = !items.length;
      button.addEventListener("click", () => step(delta));
      return button;
    };
    const detail = isShortVideo(unit)
      ? createVideoDetail(documentRef, { unit, viewer: plan?.viewer, ui, actions, api })
      : createUnitDetail(documentRef, { unit, siblings, viewer: plan?.viewer, ui, actions, campaignOptions: attachCampaignOptions(plan) });
    // The date line and the platform tabs: one line under the title on a phone, inline on a desktop.
    const sub = el(documentRef, "div", "promo-queue__sub");
    sub.append(ctx, detail.tabs);
    head.append(title, sub, position, arrow("Previous (K)", SPLIT_BACK_ICON, -1), arrow("Next (J)", CHEVRON_NEXT, 1));
    const scroll = el(documentRef, "div", "dk-split__scroll promo-queue__scroll");
    scroll.append(detail.body);
    attachSwipe(windowRef, scroll, { step, allowed: () => isPhone(windowRef) && !ui.editing && !ui.requesting && !ui.more });
    const foot = el(documentRef, "div", "dk-split__foot promo-queue__foot");
    foot.append(detail.foot);
    pane.append(head, scroll, foot);
    return pane;
  }

  // `top`: the list starts at its top (load, a view switch); `reveal`: scroll the row in focus into view.
  function paint({ reveal = false, top = false } = {}) {
    const root = surface();
    if (!root) return;
    const content = root.querySelector("[data-promo-content]");
    const listScroll = content.querySelector(".promo-queue__list .dk-split__scroll")?.scrollTop || 0;
    const detailScroll = content.querySelector(".promo-queue__scroll")?.scrollTop || 0;
    const shownBefore = content.querySelector(".promo-desk")?.dataset.unitId;
    typefullySync.setOwner(Boolean(plan?.viewer?.owner));
    typefullySync.syncState(plan?.typefullySync || null);
    if (error) {
      const callout = el(documentRef, "div", "dk-callout dk-callout--danger", error);
      callout.setAttribute("role", "alert");
      content.replaceChildren(callout);
      return;
    }
    if (!plan) {
      content.replaceChildren(el(documentRef, "p", "dk-loading", "Loading the content queue…"));
      return;
    }
    const { groups, items, headed } = queueGroups(plan, { campaign, approval: approvalFilter, hidden, pinned });
    const rows = [...items, ...allGroups(plan, { campaign, approval: approvalFilter, hidden }).groups.flatMap((day) => day.items)];
    let found = null;
    if (current && !hidden.has(current)) {
      found = rows.find(({ siblings }) => siblings.some((item) => item.id === current));
      if (found && found.unit.id !== current) {
        // A deep link to a sibling opens its row on that destination's tab.
        ui.sibling[found.unit.id] = current;
        current = found.unit.id;
      }
      if (!found) {
        const single = planUnits(plan).find(({ unit }) => unit.id === current);
        found = single ? { ...single, siblings: [single.unit] } : null;
      }
    }
    if (!found) {
      found = items[0] || (listView === "all" ? rows[0] : null) || null;
      current = found?.unit.id || "";
    }
    writeUrl();
    const split = el(documentRef, "div", "dk-split promo-queue__split");
    split.dataset.view = found ? view : "list";
    split.append(listPane(groups, items.length, headed), detailPane(found, items));
    content.replaceChildren(header(reviewItems(plan, { hidden }).length), split);
    const list = content.querySelector(".promo-queue__list .dk-split__scroll");
    if (list) list.scrollTop = top ? 0 : listScroll;
    const scroll = content.querySelector(".promo-queue__scroll");
    if (scroll && shownBefore === current) scroll.scrollTop = detailScroll;
    if (reveal) content.querySelector(".promo-queue__item[aria-current]")?.scrollIntoView?.({ block: "nearest" });
  }

  // ---------- inline comments ----------
  const quoteButton = createQuoteButton(documentRef, {
    findStage: () => (ui.editing ? null : surface()?.querySelector(".promo-desk .promo-stage")),
    onQuote: (quote) => {
      const unitId = surface()?.querySelector(".promo-desk")?.dataset.unitId;
      if (!unitId || !surface()?.querySelector('[data-act="request"], [data-act="send-request"]')) return;
      ui.quotes.push({ ...quote, note: "" });
      ui.requesting = unitId;
      ui.focusQuote = true;
      paint();
    },
    reserveBottom: () => (isPhone(windowRef) ? surface()?.querySelector(".promo-queue__foot")?.offsetHeight || 0 : 0),
  });

  // ---------- keyboard ----------
  function onKey(event) {
    const root = surface();
    if (!root || !plan) return;
    const target = event.target;
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(target?.tagName || "") || target?.isContentEditable) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const key = String(event.key || "").toLowerCase();
    const press = (act) => {
      const button = root.querySelector(`[data-act="${act}"]`);
      if (!button || button.disabled) return;
      event.preventDefault?.();
      button.click();
    };
    if (key === "escape") {
      if (ui.more) {
        ui.more = false;
        paint();
      } else if (ui.editing || ui.requesting || ui.correctionForm) {
        resetForms();
        paint();
      }
      return;
    }
    if (key === "z" && backStack.length) {
      event.preventDefault?.();
      back();
      return;
    }
    if (ui.editing) return;
    const { items } = queueGroups(plan, { campaign, hidden, pinned });
    const index = items.findIndex(({ unit }) => unit.id === current);
    if ((key === "j" || key === "k") && items.length) {
      event.preventDefault?.();
      const delta = key === "j" ? 1 : -1;
      const from = index < 0 ? (delta > 0 ? -1 : 0) : index;
      select(items[(from + delta + items.length) % items.length].unit.id);
      return;
    }
    if (key === "c" && quoteButton.current()) {
      event.preventDefault?.();
      quoteButton.element.click();
      return;
    }
    if (key === "a") press("approve");
    else if (key === "r") press("request");
    else if (key === "e") press("edit");
    else if (key === "x") press("reject");
    else if (key === "d") press("diff");
    else if (/^[1-4]$/.test(key)) {
      const tab = root.querySelectorAll("[data-plat]")[Number(key) - 1];
      if (tab) {
        event.preventDefault?.();
        tab.click();
      }
    }
  }
  documentRef.addEventListener?.("keydown", onKey);
  // A tap anywhere outside the "More" menu closes it.
  documentRef.addEventListener?.("click", (event) => {
    if (!ui.more || event.target?.closest?.(".promo-more")) return;
    ui.more = false;
    paint();
  });
  trackKeyboard(windowRef, documentRef.documentElement);
  // The OS Back from a post opened on a phone returns to the list (see select).
  windowRef.addEventListener?.("popstate", () => {
    if (!surface() || globalThis.location?.pathname !== CONTENT_PATH) return;
    const id = new URLSearchParams(globalThis.location.search).get("post") || "";
    resetForms();
    view = id ? "detail" : "list";
    if (id) current = id;
    paint({ reveal: true });
  });

  async function renderPromotionSurface() {
    documentList.replaceChildren();
    setRouteTitle("Content queue");
    const root = el(documentRef, "section", "promo-queue dk-fill");
    const content = el(documentRef, "div", "promo-queue__content dk-fill");
    content.dataset.promoContent = "";
    const toastNode = el(documentRef, "div", "dk-toast promo-toast");
    toastNode.dataset.promoToast = "";
    toastNode.setAttribute("role", "status");
    toastNode.hidden = true;
    quoteButton.hide();
    root.append(content, toastNode, typefullySync.dialog, quoteButton.element);
    documentList.append(root);

    const route = getActiveWorkspaceRoute();
    current = route.params.get("post") || "";
    const linked = Boolean(current);
    campaign = route.params.get("campaign") || "";
    approvalFilter = route.params.get("approval") || "";
    // A phone opens on the list, or straight on the linked post.
    view = linked ? "detail" : "list";
    resetForms();
    paint();
    await Promise.all([load(), loadPreferences()]);
    // A link to a post that is not waiting on the person opens "All" (not saved), so its row shows.
    if (current && plan && !reviewItems(plan).some(({ unit }) => unit.id === current)) {
      listView = "all";
      viewPicked = true;
    } else if (approvalFilter && plan && !queueGroups(plan, { campaign, approval: approvalFilter, hidden, pinned }).items.length) {
      listView = "all";
      viewPicked = true;
    }
    // The list opens at its top on the most urgent post; only a linked post is scrolled to.
    paint({ reveal: linked, top: !linked });
  }

  return { renderPromotionSurface, refreshPromotionBadge };
}

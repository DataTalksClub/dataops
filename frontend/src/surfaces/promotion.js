// Content queue at /content: Alexey's review desk for Mira's posts.
//
// A page header ("N to review · M going out this week" and a campaign filter
// that autocompletes), then a dk-split: one list on the left and the post in
// focus on the right (promotion-unit-card.js) with its action bar pinned to
// the bottom of the pane. The list opens with "Needs you" (the review queue,
// grouped "Back from Mira, check again", "Today and tomorrow", "This week",
// "Later"), then everything else coming up by day (approved, scheduled, with
// Mira, blocked) with a status dot and word, then a collapsed "Recently
// published" (last 7 days). "Only what needs me" hides all but the queue.
// J/K, auto-advance and "N of M" walk the queue only; any other row opens
// read-only with the bar actions its status allows. Sibling units of one
// announcement (Slack + email + Telegram, promotion-siblings.js) are one row
// with a tab per destination; Approve, Request changes and Reject act on all.
//
// Approve, Request changes, Reject and Save and approve move on to the next
// post at once and show an Undo toast; the request is sent when the toast
// times out, when the next action starts, or when the page is hidden, so
// Undo never has to reverse an approval that already reached Typefully.
//
// URL state: ?post=<unitId> opens that post (the Campaigns page links here,
// any status), ?campaign=<occasionKey> (or "none") filters the queue.
//
// Keys (hints only in tooltips): A approve, R request changes, E edit,
// X reject, J/K next/previous, 1/2 platform, D diff, Z undo, Esc closes,
// C comments on the text selected in the card (promotion-comments.js).
import { SPLIT_BACK_ICON } from "./split-back-icon.js";
import { accountLabel, avatarFor, mailShortLabel, platformLogo, platformsFor, splitSocialBody } from "./promotion-preview.js";
import { createTypefullySync } from "./promotion-typefully-sync.js";
import { createQuoteButton } from "./promotion-comments.js";
import { bundleSiblings, siblingLogo } from "./promotion-siblings.js";
import { createUnitDetail, el, hasUnitCopy, isRevised, needsReview, shortDate } from "./promotion-unit-card.js";

export { hasUnitCopy };

export const CONTENT_PATH = "/content";
const UNDO_MS = 6000;
const PREFERENCES_PATH = "/api/me/preferences";
const SHOW_COLLAPSED = "contentQueue.showCollapsed";
const SAVE_PREFERENCE_MS = 600;
const NO_CAMPAIGN = "none";
const CHEVRON_NEXT =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" '
  + 'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';

const addDays = (iso, n) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
};
const dayDiff = (a, b) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 864e5);
const sundayOf = (iso) => addDays(iso, (7 - new Date(`${iso}T12:00:00Z`).getUTCDay()) % 7);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Every unit in the plan once, with the occasion it belongs to. */
function planUnits(plan) {
  const occasions = new Map((plan?.occasions || []).map((occasion) => [occasion.key, occasion]));
  const seen = new Map();
  for (const occasion of plan?.occasions || []) {
    for (const unit of occasion.units || []) {
      if (!seen.has(unit.id)) seen.set(unit.id, { unit, occasion: occasions.get(unit.occasionKey) || occasion });
    }
  }
  return [...seen.values()];
}

/** The campaign a post belongs to; an occasion of kind "other" is no campaign. */
export function campaignOf(occasion) {
  return occasion && occasion.kind !== "other" ? occasion : null;
}

const byWhen = (a, b) =>
  `${a.unit.plannedDate || ""} ${a.unit.plannedTime || "00:00"}`.localeCompare(`${b.unit.plannedDate || ""} ${b.unit.plannedTime || "00:00"}`)
  || String(a.unit.id).localeCompare(String(b.unit.id));

/**
 * Posts waiting on Alexey: drafts with copy and no blocker. Units on channel
 * "other" are internal notes (a podcast release review), not posts.
 */
export function reviewItems(plan, { hidden = new Set() } = {}) {
  return planUnits(plan)
    .filter(({ unit }) => unit.channel !== "other" && needsReview(unit) && !hidden.has(unit.id))
    .sort((a, b) => Number(isRevised(b.unit)) - Number(isRevised(a.unit)) || byWhen(a, b));
}

export function promotionReviewCount(plan) {
  return reviewItems(plan).length;
}

const inCampaign = (campaign) => ({ occasion }) =>
  !campaign || (campaign === NO_CAMPAIGN ? !campaignOf(occasion) : campaignOf(occasion)?.key === campaign);

/** The queue under a campaign filter, in groups. `items` is the flat order. */
export function queueGroups(plan, { campaign = "", hidden } = {}) {
  const today = plan?.window?.today || new Date().toISOString().slice(0, 10);
  const sunday = sundayOf(today);
  const tomorrow = addDays(today, 1);
  const items = bundleSiblings(reviewItems(plan, { hidden }).filter(inCampaign(campaign)));
  const defs = [
    { key: "revised", label: "Back from Mira, check again", hint: "You asked for changes; Mira rewrote these", test: ({ unit }) => isRevised(unit) },
    { key: "soon", label: "Today and tomorrow", test: ({ unit }) => (unit.plannedDate || "") <= tomorrow },
    { key: "week", label: "This week", test: ({ unit }) => (unit.plannedDate || "") <= sunday },
    { key: "later", label: "Later", test: () => true },
  ];
  const groups = defs.map(({ test, ...def }) => ({ ...def, test, items: [] }));
  for (const item of items) groups.find((group) => group.test(item)).items.push(item);
  const shown = groups.filter((group) => group.items.length).map(({ test, ...group }) => group);
  return { groups: shown, items: shown.flatMap((group) => group.items) };
}

const RECENT_DAYS = 7;

/**
 * Everything else in the plan that is not waiting on Alexey, under the same
 * campaign filter: unpublished posts by day ({ key: date, label: "Today" |
 * "Tomorrow" | "Thu 10 Dec" | "No date", items }) in date order, and the
 * posts published in the last 7 days, newest first. Rejected posts and
 * internal notes (channel "other") are left out.
 */
export function upcomingGroups(plan, { campaign = "", hidden = new Set() } = {}) {
  const today = plan?.window?.today || new Date().toISOString().slice(0, 10);
  const tomorrow = addDays(today, 1);
  const since = addDays(today, -RECENT_DAYS);
  const rest = bundleSiblings(planUnits(plan)
    .filter(({ unit }) => unit.channel !== "other" && unit.status !== "rejected" && !needsReview(unit) && !hidden.has(unit.id))
    .filter(inCampaign(campaign))
    .sort(byWhen));
  const days = new Map();
  const published = [];
  for (const item of rest) {
    const { unit } = item;
    if (unit.status === "published") {
      const day = String(unit.publishedAt || unit.plannedDate || "").slice(0, 10);
      if (day >= since) published.push(item);
      continue;
    }
    const key = unit.plannedDate || "";
    if (!days.has(key)) {
      const label = !key ? "No date" : key === today ? "Today" : key === tomorrow ? "Tomorrow" : shortDate(key);
      days.set(key, { key: key || "none", label, items: [] });
    }
    days.get(key).items.push(item);
  }
  const groups = [...days.values()].sort((a, b) => (a.key === "none") - (b.key === "none") || a.key.localeCompare(b.key));
  return { groups, published: published.reverse() };
}

/** The dot and word a row not waiting on Alexey shows: { tone, word, title? }. */
export function unitStatus(unit) {
  if (unit.status === "published") return { tone: "neutral", word: "Published" };
  if (unit.status === "changes-requested") return { tone: "info", word: "With Mira" };
  if (unit.blockedBy) {
    const text = String(unit.blockedBy).trim();
    const who = /^([A-Z][\w-]*)(?::|$)/.exec(text.split(/\.\s+/).at(-1));
    const word = who ? `Waiting on ${who[1]}` : /^on hold$/i.test(text) ? "On hold" : "Blocked";
    return { tone: "warning", word, title: text };
  }
  if (!hasUnitCopy(unit)) return { tone: "neutral", word: "Mira drafting" };
  if (unit.status === "scheduled") return { tone: "success", word: "Scheduled" };
  if (unit.status === "approved") return { tone: "info", word: "Approved" };
  return { tone: "neutral", word: unit.status };
}

/** Posts that go out between today and Sunday and have not gone out yet. */
export function goingOutThisWeek(plan) {
  const today = plan?.window?.today || new Date().toISOString().slice(0, 10);
  const sunday = sundayOf(today);
  return planUnits(plan).filter(({ unit }) =>
    unit.channel !== "other"
    && !["rejected", "published"].includes(unit.status)
    && unit.plannedDate >= today && unit.plannedDate <= sunday).length;
}

/** Filter options: campaigns with posts to review, soonest first, then "No campaign". */
export function campaignOptions(plan) {
  const counts = new Map();
  let none = 0;
  for (const { occasion } of reviewItems(plan)) {
    const campaign = campaignOf(occasion);
    if (!campaign) none += 1;
    else counts.set(campaign.key, { campaign, count: (counts.get(campaign.key)?.count || 0) + 1 });
  }
  const options = [...counts.values()]
    .sort((a, b) => String(a.campaign.date || "9999").localeCompare(String(b.campaign.date || "9999")))
    .map(({ campaign, count }) => ({ key: campaign.key, name: campaign.title || campaign.key, date: campaign.date || "", count }));
  if (none) options.push({ key: NO_CAMPAIGN, name: "No campaign", date: "", count: none });
  return options;
}

const KIND_WORD = {
  webinar: "webinar",
  "aishl-workshop": "workshop",
  "podcast-recording": "podcast",
  launch: "launch",
  newsletter: "newsletter",
  "newsletter-standalone": "newsletter",
  "maven-ll": "lightning lesson",
  "lightning-lesson": "lightning lesson",
  "maven-cohort": "cohort",
  course: "course",
  "course-deadline": "deadline",
  "course-module-start": "module start",
};

/** "1 day before the workshop", "day of the webinar", "2 days after the course". */
export function leadText(unit, occasion) {
  const campaign = campaignOf(occasion);
  if (!campaign?.date || !unit.plannedDate) return "";
  const lead = dayDiff(campaign.date, unit.plannedDate);
  const kind = KIND_WORD[campaign.kind] || "event";
  if (lead === 0) return `day of the ${kind}`;
  return lead > 0 ? `${plural(lead, "day")} before the ${kind}` : `${plural(-lead, "day")} after the ${kind}`;
}

/** A short single-line excerpt of what the post says. */
export function excerpt(unit, max = 160) {
  const parts = splitSocialBody(unit.body || "");
  const text = String(parts.linkedin || parts.xPosts?.[0] || unit.body || unit.title || "").replace(/\s*\n+\s*/g, " ").trim();
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

export function createPromotionSurface(context) {
  const {
    documentList,
    documentRef = document,
    getActiveWorkspaceRoute,
    request,
    setRouteTitle,
    workApiUrl,
    undoMs = UNDO_MS,
  } = context;
  let plan = null;
  let error = "";
  let inflight = null;
  let current = "";
  let campaign = "";
  let view = "detail";
  let onlyMine = false;
  let showPublished = false;
  let pending = null;
  let toastTimer = null;
  const hidden = new Set();
  const ui = {
    platform: {}, version: {}, diff: {}, sibling: {}, collapsed: true, editing: null, draft: null,
    requesting: null, requestText: "", quotes: [], quotesKey: "", focusQuote: false,
  };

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

  // "Show collapsed" lives on the person's profile, so the default follows them.
  async function loadPreferences() {
    try {
      const saved = (await request(workApiUrl(PREFERENCES_PATH)))?.preferences;
      if (typeof saved?.[SHOW_COLLAPSED] === "boolean") ui.collapsed = saved[SHOW_COLLAPSED];
    } catch {
      // Keep the default; the page works without saved preferences.
    }
  }
  let preferenceTimer = null;
  function setCollapsed(on) {
    ui.collapsed = on;
    paint();
    globalThis.clearTimeout(preferenceTimer);
    preferenceTimer = globalThis.setTimeout(() => {
      request(workApiUrl(PREFERENCES_PATH), {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ [SHOW_COLLAPSED]: on }),
      }).catch?.(() => toast("Could not save the Show collapsed setting.", { tone: "danger" }));
    }, SAVE_PREFERENCE_MS);
  }

  async function refreshPromotionBadge() {
    await load();
    paint();
  }

  const surface = () => documentList.querySelector(".promo-queue");

  // ---------- toast ----------
  function toast(message, { undo = false, tone = "" } = {}) {
    const node = surface()?.querySelector("[data-promo-toast]");
    if (!node) return;
    node.className = `dk-toast promo-toast${tone ? ` dk-toast--${tone}` : ""}`;
    node.replaceChildren(el(documentRef, "span", "dk-toast__message", message));
    if (undo) {
      const button = el(documentRef, "button", "dk-button dk-button--sm dk-button--secondary", "Undo");
      button.type = "button";
      button.title = "Undo (Z)";
      button.dataset.act = "undo";
      button.addEventListener("click", () => undoPending());
      node.append(button);
    }
    node.hidden = false;
    globalThis.clearTimeout(toastTimer);
    toastTimer = globalThis.setTimeout(() => {
      node.hidden = true;
    }, undoMs);
  }
  const hideToast = () => {
    const node = surface()?.querySelector("[data-promo-toast]");
    if (node) node.hidden = true;
  };

  // ---------- actions ----------
  const resetForms = () => {
    ui.editing = null;
    ui.draft = null;
    ui.requesting = null;
    ui.requestText = "";
    ui.quotes = [];
  };

  async function commit() {
    const job = pending;
    if (!job) return;
    pending = null;
    globalThis.clearTimeout(job.timer);
    try {
      await job.run();
    } catch (caught) {
      toast(`Could not ${job.verb} “${job.title}”: ${caught?.message || "request failed"}`, { tone: "danger" });
    }
    for (const id of job.unitIds) hidden.delete(id);
    await load();
    paint();
  }

  function undoPending() {
    const job = pending;
    if (!job) return;
    pending = null;
    globalThis.clearTimeout(job.timer);
    for (const id of job.unitIds) hidden.delete(id);
    current = job.unitIds[0];
    hideToast();
    syncBadge();
    paint({ reveal: true });
  }

  /** Every unit of the row this unit belongs to (its siblings), `unit` itself in its place. */
  function rowUnits(unit) {
    const rows = [...queueGroups(plan, { campaign, hidden }).items, ...upcomingGroups(plan, { campaign, hidden }).groups.flatMap((day) => day.items)];
    const row = rows.find(({ siblings }) => siblings.some((item) => item.id === unit.id));
    return row ? row.siblings.map((item) => (item.id === unit.id ? unit : item)) : [unit];
  }

  /** Take the posts out of the queue now, send the requests after the undo window. */
  function later(units, { verb, message, run }) {
    if (pending) void commit();
    const ids = units.map((unit) => unit.id);
    const { items } = queueGroups(plan, { campaign, hidden });
    const index = items.findIndex(({ siblings }) => siblings.some((item) => ids.includes(item.id)));
    const next = index >= 0 ? items[index + 1] || items[index - 1] : null;
    for (const id of ids) hidden.add(id);
    resetForms();
    if (index >= 0 || ids.includes(current)) current = next?.unit.id || "";
    const runAll = () => Promise.all(units.map((unit) => run(unit)));
    pending = { unitIds: ids, title: units[0].title, verb, run: runAll, timer: globalThis.setTimeout(() => void commit(), undoMs) };
    syncBadge();
    paint({ reveal: true });
    toast(message, { undo: true });
  }

  async function now(unit, { verb, message, run }) {
    if (pending) await commit();
    try {
      await run();
      resetForms();
      await load();
      paint();
      toast(message);
      return true;
    } catch (caught) {
      toast(`Could not ${verb} “${unit.title}”: ${caught?.message || "request failed"}`, { tone: "danger" });
      return false;
    }
  }

  const actions = {
    approve: (unit, message = "Approved.") => {
      const units = rowUnits(unit);
      later(units, {
        verb: "approve",
        message: units.length > 1 ? message.replace(/\.$/, ` ${units.length} posts.`) : message,
        run: (item) => post(unitPath(item, "/approve"), { version: item.version }),
      });
    },
    reject: (unit) => {
      const units = rowUnits(unit);
      later(units, {
        verb: "reject",
        message: units.length > 1 ? `Rejected ${units.length} posts. They will not go out.` : "Rejected. It will not go out.",
        run: (item) => post(unitPath(item, "/reject"), { version: item.version }),
      });
    },
    requestChanges: (unit, body) => {
      const units = rowUnits(unit);
      later(units, {
        verb: "send",
        message: units.length > 1 ? `Sent ${units.length} posts to Mira.` : "Sent to Mira.",
        run: (item) => post(unitPath(item, "/request-changes"), { version: item.version, body }),
      });
    },
    async save(unit, body, { approve = false } = {}) {
      let saved = null;
      const ok = await now(unit, {
        verb: "save",
        message: approve ? "Saved." : "Saved your edit.",
        run: async () => {
          saved = (await api(unitPath(unit), { method: "PATCH", body: JSON.stringify({ version: unit.version, body }) }))?.unit;
          delete ui.version[unit.id];
          ui.diff[unit.id] = false;
        },
      });
      // A copy change that auto-approves (template or copy-bank origin) needs no second step.
      if (!ok || !approve || saved?.status === "approved" || saved?.status === "scheduled") return;
      const fresh = planUnits(plan).find(({ unit: item }) => item.id === unit.id)?.unit || { ...unit, version: saved?.version ?? unit.version + 1 };
      actions.approve(fresh, "Saved and approved.");
    },
    restore: (unit, n) => now(unit, {
      verb: "restore",
      message: `Restored v${n}.`,
      run: async () => {
        await post(unitPath(unit, "/restore"), { n, version: unit.version });
        delete ui.version[unit.id];
        ui.diff[unit.id] = false;
      },
    }),
    clearBlocker: (unit) => now(unit, {
      verb: "clear the blocker on",
      message: "Cleared the blocker.",
      run: () => api(unitPath(unit), { method: "PATCH", body: JSON.stringify({ version: unit.version, blockedBy: null }) }),
    }),
    skip: () => {
      // Skip: leave this post as it is and move on to the next one in the queue.
      const { items } = queueGroups(plan, { campaign, hidden });
      if (!items.length) return;
      const index = items.findIndex(({ unit }) => unit.id === current);
      select(items[(index + 1 + items.length) % items.length].unit.id);
    },
    repaint: () => paint(),
    setCollapsed,
  };

  // ---------- URL ----------
  function writeUrl() {
    const params = new URLSearchParams();
    if (campaign) params.set("campaign", campaign);
    if (current) params.set("post", current);
    const query = params.toString();
    const url = `${CONTENT_PATH}${query ? `?${query}` : ""}`;
    const history = globalThis.history;
    if (history?.replaceState && globalThis.location && `${globalThis.location.pathname}${globalThis.location.search}` !== url) {
      history.replaceState(history.state, "", url);
    }
  }

  function select(id, { toDetail = true } = {}) {
    if (id !== current) {
      resetForms();
    }
    current = id;
    if (toDetail) view = "detail";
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

  function header(count) {
    const head = el(documentRef, "header", "dk-page-header promo-queue__header");
    const main = el(documentRef, "div", "dk-page-header__main");
    main.append(el(documentRef, "h1", "dk-page-header__title", "Content queue"));
    const sub = el(documentRef, "div", "dk-page-header__subtitle promo-queue__subtitle");
    const week = goingOutThisWeek(plan);
    sub.append(
      el(documentRef, "span", "", `${count ? `${count} to review` : "Nothing to review"} · ${week} going out this week`),
      campaignFilter(),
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
  function itemRow({ unit, occasion, siblings }, { quiet = false } = {}) {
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
    meta.append(
      marks,
      el(documentRef, "span", "dk-mono", `${shortDate(unit.plannedDate).replace(/ \w+$/, "")}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`),
      el(documentRef, "span", "promo-queue__camp", camp ? camp.title : "No campaign"),
    );
    link.append(name, meta);
    row.append(link);
    return row;
  }

  function group(key, label, items, { hint = "", quiet = false } = {}) {
    const head = el(documentRef, "div", "promo-queue__group");
    head.dataset.group = key;
    head.append(el(documentRef, "span", "", label));
    if (hint) head.append(el(documentRef, "span", "promo-queue__hint", hint));
    const list = el(documentRef, "ul", "dk-split__items");
    for (const item of items) list.append(itemRow(item, { quiet }));
    return [head, list];
  }

  function section(key, label, count) {
    const head = el(documentRef, "h3", "promo-queue__section");
    head.dataset.section = key;
    head.append(label);
    if (count !== null) head.append(el(documentRef, "span", "dk-split__count", String(count)));
    return head;
  }

  function listPane(groups, total) {
    const pane = el(documentRef, "section", "dk-split__list promo-queue__list");
    pane.setAttribute("aria-label", "Content");
    const head = el(documentRef, "header", "dk-split__head promo-queue__listhead");
    const filter = el(documentRef, "label", "dk-check promo-queue__only");
    const box = el(documentRef, "input");
    box.type = "checkbox";
    box.dataset.act = "only-mine";
    box.checked = onlyMine;
    box.addEventListener("change", () => {
      onlyMine = box.checked;
      paint();
    });
    filter.append(box, el(documentRef, "span", "", "Only what needs me"));
    head.append(el(documentRef, "h2", "dk-split__title", "Content"), filter);
    const scroll = el(documentRef, "div", "dk-split__scroll");

    scroll.append(section("review", "Needs you", total));
    for (const item of groups) scroll.append(...group(item.key, item.label, item.items, { hint: item.hint }));
    if (!total) {
      const empty = el(documentRef, "div", "dk-empty dk-empty--compact");
      empty.append(el(documentRef, "p", "dk-empty__title", "All reviewed"), el(documentRef, "p", "dk-empty__desc", "New drafts from Mira land here."));
      scroll.append(empty);
    }

    if (!onlyMine) {
      const upcoming = upcomingGroups(plan, { campaign, hidden });
      if (upcoming.groups.length) {
        scroll.append(section("upcoming", "Coming up", null));
        for (const day of upcoming.groups) scroll.append(...group(`day-${day.key}`, day.label, day.items, { quiet: true }));
      }
      if (upcoming.published.length) {
        const toggle = el(documentRef, "button", "promo-queue__section promo-queue__toggle");
        toggle.type = "button";
        toggle.dataset.section = "published";
        toggle.setAttribute("aria-expanded", String(showPublished));
        toggle.append(`${showPublished ? "▾" : "▸"} Recently published`, el(documentRef, "span", "dk-split__count", String(upcoming.published.length)));
        toggle.addEventListener("click", () => {
          showPublished = !showPublished;
          paint();
        });
        scroll.append(toggle);
        if (showPublished) {
          const list = el(documentRef, "ul", "dk-split__items");
          for (const item of upcoming.published) list.append(itemRow(item, { quiet: true }));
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
    back.addEventListener("click", () => {
      view = "list";
      paint();
    });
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
    const ctx = el(documentRef, "p", "promo-queue__ctx");
    ctx.append(el(documentRef, "span", "dk-mono promo-queue__when", `${shortDate(unit.plannedDate)}${unit.plannedTime ? `, ${unit.plannedTime}` : ""}`));
    const lead = leadText(unit, occasion);
    if (lead) ctx.append(el(documentRef, "span", "", lead));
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
      const button = el(documentRef, "button", "dk-icon-button");
      button.type = "button";
      button.setAttribute("aria-label", label);
      button.title = label;
      button.innerHTML = icon;
      button.disabled = !items.length;
      button.addEventListener("click", () => step(delta));
      return button;
    };
    const detail = createUnitDetail(documentRef, { unit, siblings, viewer: plan?.viewer, ui, actions });
    head.append(title, ctx, detail.tabs, position, arrow("Previous (K)", SPLIT_BACK_ICON, -1), arrow("Next (J)", CHEVRON_NEXT, 1));
    const scroll = el(documentRef, "div", "dk-split__scroll promo-queue__scroll");
    scroll.append(detail.body);
    const foot = el(documentRef, "div", "dk-split__foot promo-queue__foot");
    foot.append(detail.foot);
    pane.append(head, scroll, foot);
    return pane;
  }

  function paint({ reveal = false } = {}) {
    const root = surface();
    if (!root) return;
    const content = root.querySelector("[data-promo-content]");
    const listScroll = content.querySelector(".promo-queue__list .dk-split__scroll")?.scrollTop || 0;
    const detailScroll = content.querySelector(".promo-queue__scroll")?.scrollTop || 0;
    const shownBefore = content.querySelector(".promo-desk")?.dataset.unitId;
    typefullySync.setOwner(Boolean(plan?.viewer?.owner));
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
    const { groups, items } = queueGroups(plan, { campaign, hidden });
    const rows = [...items, ...upcomingGroups(plan, { campaign, hidden }).groups.flatMap((day) => day.items)];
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
      found = items[0] || null;
      current = found?.unit.id || "";
    }
    writeUrl();
    const split = el(documentRef, "div", "dk-split promo-queue__split");
    split.dataset.view = found ? view : "list";
    split.append(listPane(groups, items.length), detailPane(found, items));
    content.replaceChildren(header(reviewItems(plan, { hidden }).length), split);
    const list = content.querySelector(".promo-queue__list .dk-split__scroll");
    if (list) list.scrollTop = listScroll;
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
      if (ui.editing || ui.requesting) {
        resetForms();
        paint();
      }
      return;
    }
    if (key === "z" && pending) {
      event.preventDefault?.();
      undoPending();
      return;
    }
    if (ui.editing) return;
    const { items } = queueGroups(plan, { campaign, hidden });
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
  // Send a waiting action before the page goes away.
  globalThis.addEventListener?.("pagehide", () => {
    if (pending) void commit();
  });

  async function renderPromotionSurface() {
    if (pending) void commit();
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
    campaign = route.params.get("campaign") || "";
    view = "detail";
    resetForms();
    paint();
    await Promise.all([load(), loadPreferences()]);
    paint({ reveal: true });
  }

  return { renderPromotionSurface, refreshPromotionBadge };
}

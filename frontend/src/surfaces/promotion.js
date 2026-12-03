// Content queue at /content: Alexey's review desk for Mira's posts.
//
// A page header ("N to review · M going out this week" and a campaign filter
// that autocompletes), then a dk-split: one list on the left and the post in
// focus on the right (promotion-unit-card.js) with its action bar pinned to
// the bottom of the pane. A segmented "Needs you N | All M" in the list head
// (saved on the profile as contentQueue.view) picks the list. "Needs you" is
// the review queue, one group per campaign, most urgent first, "No campaign"
// last; no group heads when one campaign is left or the filter picks one.
// "All" puts that queue first, then everything else coming up by day
// (approved, scheduled, with Mira, blocked) with a status dot and word and a
// campaign's posts together within the day, then a collapsed "Recently
// published" (last 7 days). J/K, auto-advance and "N of M" walk the queue in group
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
// Keys (hints only in tooltips): A approve, R request changes, E edit,
// X reject, J/K next/previous, 1/2 platform, D diff, Z back, Esc closes,
// C comments on the text selected in the card (promotion-comments.js).
import { SPLIT_BACK_ICON } from "./split-back-icon.js";
import { accountLabel, avatarFor, mailShortLabel, platformLogo, platformsFor, splitSocialBody } from "./promotion-preview.js";
import { createTypefullySync } from "./promotion-typefully-sync.js";
import { createQuoteButton } from "./promotion-comments.js";
import { bundleSiblings, siblingLogo } from "./promotion-siblings.js";
import { createUnitDetail, el, hasUnitCopy, isRevised, needsReview, shortDate } from "./promotion-unit-card.js";
import { createVideoDetail, isShortVideo, shortExcerpt } from "./promotion-video.js";

export { hasUnitCopy };

export const CONTENT_PATH = "/content";
const TOAST_MS = 6000;
const PREFERENCES_PATH = "/api/me/preferences";
const SHOW_COLLAPSED = "contentQueue.showCollapsed";
const LIST_VIEW = "contentQueue.view";
const LIST_VIEWS = ["needs-you", "all"];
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

// Undated posts sort after dated ones: they have no deadline yet.
const whenKey = ({ unit }) => `${unit.plannedDate || "9999-12-31"} ${unit.plannedTime || "00:00"}`;
const bySchedule = (a, b) => whenKey(a).localeCompare(whenKey(b)) || String(a.unit.id).localeCompare(String(b.unit.id));

/**
 * The queue under a campaign filter, one group per campaign: { key, label,
 * count, due, items }. Groups go by their most urgent post, posts inside a
 * group by planned date and time, and "No campaign" comes last. `items` is
 * the flat order J/K, "N of M" and auto-advance walk, so the desk finishes a
 * campaign before it moves to the next. `headed` is false when there is one
 * group or the filter picks a campaign: then the list needs no group heads.
 *
 * `pinned` (a Map kept by the surface) remembers each group's most urgent
 * time, so a group stays in place while its posts are approved one by one
 * and auto-advance never skips the group that came next.
 */
export function queueGroups(plan, { campaign = "", hidden, pinned = null } = {}) {
  const items = bundleSiblings(reviewItems(plan, { hidden }).filter(inCampaign(campaign)).sort(bySchedule));
  const byKey = new Map();
  for (const item of items) {
    const camp = campaignOf(item.occasion);
    const key = camp ? camp.key : NO_CAMPAIGN;
    if (!byKey.has(key)) byKey.set(key, { key, label: camp ? camp.title || camp.key : "No campaign", items: [] });
    byKey.get(key).items.push(item);
  }
  const groups = [...byKey.values()].map((group) => {
    let rank = whenKey(group.items[0]);
    if (pinned) {
      if (pinned.has(group.key) && pinned.get(group.key) < rank) rank = pinned.get(group.key);
      pinned.set(group.key, rank);
    }
    return { ...group, rank, count: group.items.length, due: group.items.find(({ unit }) => unit.plannedDate)?.unit.plannedDate || "" };
  });
  groups.sort((a, b) => (a.key === NO_CAMPAIGN) - (b.key === NO_CAMPAIGN) || a.rank.localeCompare(b.rank) || a.key.localeCompare(b.key));
  const shown = groups.map(({ rank, ...group }) => group);
  return { groups: shown, items: shown.flatMap((group) => group.items), headed: shown.length > 1 && !campaign };
}

const RECENT_DAYS = 7;

/**
 * The "All" list under the same campaign filter: every post by day ({ key,
 * label: "Today" | "Tomorrow" | "Thu 10 Dec" | "No date", items }), today
 * first, and the posts published in the last 7 days, newest first. Posts
 * waiting on Alexey sit in their day like the rest (the row marks them).
 * Unpublished posts whose day has passed go to the top of Today. Rejected
 * posts and internal notes (channel "other") are left out.
 */
export function allGroups(plan, { campaign = "", hidden = new Set() } = {}) {
  const today = plan?.window?.today || new Date().toISOString().slice(0, 10);
  const tomorrow = addDays(today, 1);
  const since = addDays(today, -RECENT_DAYS);
  const live = planUnits(plan)
    .filter(({ unit }) => unit.channel !== "other" && unit.status !== "rejected" && !hidden.has(unit.id))
    .filter(inCampaign(campaign));
  // Siblings bundle within the queue and within the rest, never across: a row has one status.
  const rest = [
    ...bundleSiblings(live.filter(({ unit }) => needsReview(unit)).sort(byWhen)),
    ...bundleSiblings(live.filter(({ unit }) => !needsReview(unit)).sort(byWhen)),
  ].sort(byWhen);
  const days = new Map();
  const published = [];
  for (const item of rest) {
    const { unit } = item;
    if (unit.status === "published") {
      const day = String(unit.publishedAt || unit.plannedDate || "").slice(0, 10);
      if (day >= since) published.push(item);
      continue;
    }
    const key = unit.plannedDate && unit.plannedDate < today ? today : unit.plannedDate || "";
    if (!days.has(key)) {
      const label = !key ? "No date" : key === today ? "Today" : key === tomorrow ? "Tomorrow" : shortDate(key);
      days.set(key, { key: key || "none", label, items: [] });
    }
    days.get(key).items.push(item);
  }
  // Inside a day, a campaign's posts sit together, at the place of its first
  // post; late posts stay above the day's own.
  for (const day of days.values()) {
    const first = new Map();
    const runKey = (item) => `${(item.unit.plannedDate || "") < today ? "late" : "day"}|${campaignOf(item.occasion)?.key || NO_CAMPAIGN}`;
    day.items.forEach((item, index) => {
      if (!first.has(runKey(item))) first.set(runKey(item), index);
    });
    const at = (item) => first.get(runKey(item));
    day.items = day.items.map((item, index) => ({ item, index })).sort((a, b) => at(a.item) - at(b.item) || a.index - b.index).map(({ item }) => item);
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
  if (isShortVideo(unit)) return shortExcerpt(unit, max);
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
  } = context;
  let plan = null;
  let error = "";
  let inflight = null;
  let current = "";
  let campaign = "";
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
    async save(unit, body, { approve = false } = {}) {
      let saved = null;
      const ok = await now(unit, {
        verb: "save",
        run: async () => {
          saved = (await api(unitPath(unit), { method: "PATCH", body: JSON.stringify({ version: unit.version, body }) }))?.unit;
          delete ui.version[unit.id];
          ui.diff[unit.id] = false;
        },
      });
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
    meta.append(marks, el(documentRef, "span", "dk-mono", `${shortDate(unit.plannedDate).replace(/ \w+$/, "")}${unit.plannedTime ? ` ${unit.plannedTime}` : ""}`));
    const today = plan?.window?.today;
    const late = today && unit.plannedDate && unit.status !== "published" ? dayDiff(today, unit.plannedDate) : 0;
    if (late > 0) {
      const lateNode = el(documentRef, "span", "promo-queue__late", "late");
      lateNode.title = `${plural(late, "day")} late`;
      meta.append(lateNode);
    }
    if (showCamp) meta.append(el(documentRef, "span", "promo-queue__camp", camp ? camp.title : "No campaign"));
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
    const all = allGroups(plan, { campaign, hidden });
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
      const button = el(documentRef, "button", "dk-icon-button");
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
      : createUnitDetail(documentRef, { unit, siblings, viewer: plan?.viewer, ui, actions });
    head.append(title, ctx, detail.tabs, position, arrow("Previous (K)", SPLIT_BACK_ICON, -1), arrow("Next (J)", CHEVRON_NEXT, 1));
    const scroll = el(documentRef, "div", "dk-split__scroll promo-queue__scroll");
    scroll.append(detail.body);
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
    const { groups, items, headed } = queueGroups(plan, { campaign, hidden, pinned });
    const rows = [...items, ...allGroups(plan, { campaign, hidden }).groups.flatMap((day) => day.items)];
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
    view = "detail";
    resetForms();
    paint();
    await Promise.all([load(), loadPreferences()]);
    // A link to a post that is not waiting on the person opens "All" (not saved), so its row shows.
    if (current && plan && !reviewItems(plan).some(({ unit }) => unit.id === current)) {
      listView = "all";
      viewPicked = true;
    }
    // The list opens at its top on the most urgent post; only a linked post is scrolled to.
    paint({ reveal: linked, top: !linked });
  }

  return { renderPromotionSurface, refreshPromotionBadge };
}

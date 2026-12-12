// The content queue's list model (promotion.js renders it): which posts wait
// on Alexey and in what order (queueGroups: one group per campaign), the
// "All" list by day (allGroups), the status a row shows, the campaign filter
// options, lead text and excerpts. Pure functions of the plan.
import { adaptShared, isTypefullyChannel, parseCopy } from "./promotion-platform-copy.js";
import { bundleSiblings } from "./promotion-siblings.js";
import { hasUnitCopy, isRevised, needsReview, shortDate } from "./promotion-unit-card.js";
import { isShortVideo, shortExcerpt } from "./promotion-video.js";

export const NO_CAMPAIGN = "none";

const addDays = (iso, n) => {
  const date = new Date(`${iso}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + n);
  return date.toISOString().slice(0, 10);
};
export const dayDiff = (a, b) => Math.round((Date.parse(`${a}T12:00:00Z`) - Date.parse(`${b}T12:00:00Z`)) / 864e5);
const sundayOf = (iso) => addDays(iso, (7 - new Date(`${iso}T12:00:00Z`).getUTCDay()) % 7);
export const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Every unit in the plan once, with the occasion it belongs to. */
export function planUnits(plan) {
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
export function approvalMark(unit) {
  if (unit?.approvalMark === "human" || unit?.approval?.mark === "human") return "human";
  if (unit?.approvalMark === "automatic" || unit?.approval?.mark === "automatic" || unit?.approval?.mode === "auto") return "automatic";
  return "none";
}

export function approvalBadgeInfo(unit) {
  const mark = approvalMark(unit);
  if (mark === "human") return { mark, tone: "success", label: "Human-approved", shortLabel: "Human" };
  if (mark === "automatic") return { mark, tone: "warning", label: "Approved automatically", shortLabel: "Auto" };
  return { mark, tone: "neutral", label: "Approval: none", shortLabel: "Unmarked" };
}

const inApproval = (approval) => ({ unit }) => !approval || approvalMark(unit) === approval;

export function queueGroups(plan, { campaign = "", approval = "", hidden, pinned = null } = {}) {
  const items = bundleSiblings(
    reviewItems(plan, { hidden }).filter(inCampaign(campaign)).filter(inApproval(approval)).sort(bySchedule),
  );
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
export function allGroups(plan, { campaign = "", approval = "", hidden = new Set() } = {}) {
  const today = plan?.window?.today || new Date().toISOString().slice(0, 10);
  const tomorrow = addDays(today, 1);
  const since = addDays(today, -RECENT_DAYS);
  const live = planUnits(plan)
    .filter(({ unit }) => unit.channel !== "other" && unit.status !== "rejected" && !hidden.has(unit.id))
    .filter(inCampaign(campaign))
    .filter(inApproval(approval));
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

// ── Delivery by platform ──────────────────────────────────────────────────
// One post can go to several places, and each place has its own outcome. The
// stored status stays the post's lifecycle; this reads what each platform shows.
const SHORT_CHANNELS = new Set(["alexey-shorts", "dtc-shorts"]);
const SHORT_PLATFORM_LABELS = [["tiktok", "TikTok"], ["instagram", "Instagram"], ["youtube", "YouTube"]];
const TYPEFULLY_PLATFORM_LABELS = {
  linkedin: "LinkedIn", x: "X", threads: "Threads", substack: "Substack", bluesky: "Bluesky", mastodon: "Mastodon",
};

/**
 * Per-platform delivery of a post that has gone out to some of its platforms
 * and not all: { platforms: [{ key, label, state: "live" | "failed" | "pending" }], live, total }.
 * Null when it has not gone out anywhere, or went out everywhere.
 */
export function platformDelivery(unit) {
  let platforms = null;
  if (SHORT_CHANNELS.has(unit?.channel)) {
    const urls = unit.publishedUrls || {};
    platforms = SHORT_PLATFORM_LABELS.map(([key, label]) => ({ key, label, state: urls[key] ? "live" : "pending" }));
  } else if (unit?.typefully && Array.isArray(unit.platforms) && unit.platforms.length) {
    const urls = unit.typefully.publishedUrls || {};
    const failed = new Set(unit.typefully.failedPlatforms || []);
    platforms = unit.platforms.map((key) => ({
      key,
      label: TYPEFULLY_PLATFORM_LABELS[key] || key,
      state: urls[key] ? "live" : failed.has(key) ? "failed" : "pending",
    }));
  }
  if (!platforms) return null;
  const live = platforms.filter((item) => item.state === "live").length;
  if (live === 0 || live === platforms.length) return null;
  return { platforms, live, total: platforms.length };
}

/** "Live: TikTok, YouTube · Pending: Instagram" for a partly delivered post, else "". */
export function deliveryLine(unit) {
  const delivery = platformDelivery(unit);
  if (!delivery) return "";
  const names = (state) => delivery.platforms.filter((item) => item.state === state).map((item) => item.label).join(", ");
  return [["live", "Live"], ["failed", "Failed"], ["pending", "Pending"]]
    .filter(([state]) => names(state))
    .map(([state, word]) => `${word}: ${names(state)}`)
    .join(" · ");
}

/**
 * The dot and word a row not waiting on Alexey shows: { tone, word, title? }.
 * An approved post the scheduling queue leaves out (`queueHold`, set by the
 * plan) says so instead of "Approved".
 */
export function unitStatus(unit) {
  // Gone out to some platforms and not others: say how many; the lifecycle stays as stored.
  const delivery = platformDelivery(unit);
  if (delivery && ["published", "scheduled", "approved", "draft"].includes(unit.status)) {
    return { tone: "warning", word: `Partial ${delivery.live}/${delivery.total}`, title: deliveryLine(unit) };
  }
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
  if (unit.status === "approved") {
    return unit.queueHold ? { tone: "warning", word: "Unverified approval", title: unit.queueHold } : { tone: "info", word: "Approved" };
  }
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

const capitalize = (value) => {
  const text = String(value || "").trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : "";
};

const VALID_SCHEDULE_MODES = new Set(["typefully", "external", "dataops-auto", "manual"]);

/**
 * Schedule authority for a promotion unit: who owns its schedule and execution.
 * Reads `unit.scheduleMode` with a safe fallback for older records.
 */
export function scheduleModeInfo(unit) {
  let mode = VALID_SCHEDULE_MODES.has(unit?.scheduleMode) ? unit.scheduleMode : "";
  if (!mode) {
    if (unit?.externalSchedule) mode = "external";
    else if (unit?.typefully?.draftId && unit?.typefully?.managed === false) mode = "external";
    else if (isTypefullyChannel(unit?.channel)) mode = "typefully";
    else mode = "manual";
  }
  if (mode === "typefully") {
    return {
      mode,
      label: "Typefully",
      shortLabel: "Typefully",
      detail: unit?.typefully?.scheduledAt || unit?.typefully?.publishedAt || "",
      url: unit?.typefully?.url || unit?.externalUrl || "",
    };
  }
  if (mode === "external") {
    const provider = unit?.externalSchedule?.provider || (unit?.typefully?.managed === false ? "typefully" : "");
    const providerLabel = capitalize(provider);
    return {
      mode,
      label: providerLabel ? `External · ${providerLabel}` : "External",
      shortLabel: providerLabel || "External",
      detail: unit?.externalSchedule?.note || "",
      url: unit?.externalSchedule?.url || unit?.externalUrl || unit?.typefully?.url || "",
    };
  }
  if (mode === "dataops-auto") {
    return {
      mode,
      label: "DataOps auto",
      shortLabel: "Auto",
      detail: unit?.emailOutbox?.status || (unit?.outboxId || unit?.status === "scheduled" ? "Queued in email outbox" : ""),
      url: unit?.externalUrl || "",
    };
  }
  return {
    mode: "manual",
    label: "Manual",
    shortLabel: "Manual",
    detail: unit?.taskId ? "Owning task" : "",
    url: unit?.taskId ? `/tasks?taskId=${encodeURIComponent(unit.taskId)}` : (unit?.externalUrl || ""),
  };
}

/**
 * Quiet attention indicator when a unit needs sync reconciliation or campaign assignment.
 */
export function syncAttention(unit) {
  if (unit?.typefully?.syncState === "partial") {
    return { kind: "partial", tone: "warning", label: "Partial delivery" };
  }
  if (unit?.typefully?.syncState === "error") {
    return { kind: "error", tone: "warning", label: "Publish error" };
  }
  if (unit?.typefully?.syncState === "conflict") {
    return { kind: "conflict", tone: "warning", label: "Sync conflict" };
  }
  if (unit?.typefully?.syncState === "missing") {
    return { kind: "missing", tone: "warning", label: "Draft missing" };
  }
  if (unit?.needsOccasion) {
    return { kind: "unassigned", tone: "info", label: "Needs campaign" };
  }
  return null;
}

/** Campaigns available to attach an unassigned imported post to. */
export function attachCampaignOptions(plan) {
  return (plan?.occasions || [])
    .filter((item) => campaignOf(item))
    .map((item) => ({ key: item.key, name: item.title || item.key, date: item.date || "" }))
    .sort((a, b) => String(a.date || "9999").localeCompare(String(b.date || "9999")) || a.name.localeCompare(b.name));
}

/** Append schedule authority, sync attention, and approval badges to a queue row's meta strip. */
export function appendUnitMetaBadges(documentRef, meta, unit) {
  const mk = (className, text) => {
    const node = documentRef.createElement("span");
    node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const modeInfo = scheduleModeInfo(unit);
  const modeNode = mk("promo-queue__mode", modeInfo.shortLabel);
  modeNode.dataset.scheduleMode = modeInfo.mode;
  modeNode.title = modeInfo.label;
  meta.append(modeNode);
  const attention = syncAttention(unit);
  if (attention) {
    const attnNode = mk("promo-queue__attention");
    attnNode.dataset.syncAttention = attention.kind;
    attnNode.append(mk(`dk-dot dk-dot--${attention.tone}`), attention.label);
    meta.append(attnNode);
  }
  const badgeInfo = approvalBadgeInfo(unit);
  if (badgeInfo.mark !== "none" || ["approved", "scheduled", "published"].includes(unit.status)) {
    const badgeClass = badgeInfo.tone === "neutral" ? "dk-badge" : `dk-badge dk-badge--${badgeInfo.tone}`;
    const badge = mk(`${badgeClass} promo-queue__approvalbadge`, badgeInfo.shortLabel);
    badge.dataset.approvalMark = badgeInfo.mark;
    const who = unit.approvedBy || unit.approval?.by;
    const ref = unit.approvalRef || unit.approval?.ref;
    badge.title = [badgeInfo.label, who ? `by ${who}` : "", ref ? `ref ${ref}` : ""].filter(Boolean).join(" · ");
    meta.append(badge);
  }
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
  const parts = parseCopy(unit.body || "");
  // LinkedIn mention markup reads as the plain name.
  const text = adaptShared(String(parts.shared || Object.values(parts.own)[0]?.[0] || unit.title || ""), "threads").replace(/\s*\n+\s*/g, " ").trim();
  return text.length > max ? `${text.slice(0, max).trimEnd()}…` : text;
}

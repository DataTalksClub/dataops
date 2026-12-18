import { escapeHtml } from "../../core/html.js";
import { sparklineSvg } from "./charts.js";
import {
  berlinToday,
  formatNumber,
  html,
  ownerNameMarkup,
  seriesKeyForGoal,
  statusBadge,
} from "./shared.js";

// The Plans list (/plans) and one plan (/plans/:planId). A plan owns no work
// list: its Cards, campaigns and ad-hoc Tasks link to it and come from
// GET /api/plans/:id/work; list rows carry their counts as `work`.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const OPEN = new Set(["todo", "waiting"]);
const GOAL_STATES = [
  ["on-track", "on track"],
  ["at-risk", "at risk"],
  ["off-track", "off track"],
  ["no-data", "no data"],
];
export const PLAN_FILTERS = [
  ["active", "Active"],
  ["draft", "Draft"],
  ["done", "Done"],
];

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** "30 Nov", with the year when it is not this year's. */
const NOTE_REF_MAX = 16;

/**
 * A note's ref as a compact badge: long values (ids, paths) are cut to about
 * 16 characters with the full value in the title, and a URL becomes a link.
 */
export function noteRefMarkup(ref) {
  const value = String(ref ?? "").trim();
  if (!value) return "";
  const chars = Array.from(value);
  const truncated = chars.length > NOTE_REF_MAX;
  const label = truncated ? `${chars.slice(0, NOTE_REF_MAX - 1).join("")}…` : value;
  const title = truncated ? ` title="${escapeHtml(value)}"` : "";
  if (/^https?:\/\//i.test(value)) {
    return html`<a class="dk-badge mkt-note-ref" href="${escapeHtml(value)}" title="${escapeHtml(value)}" target="_blank" rel="noopener">${escapeHtml(label)}</a>`;
  }
  return html`<span class="dk-badge mkt-note-ref"${title}>${escapeHtml(label)}</span>`;
}

export function shortDate(value, today = berlinToday()) {
  const iso = String(value || "").slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return "";
  const label = `${Number(iso.slice(8))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
  return iso.slice(0, 4) === String(today).slice(0, 4) ? label : `${label} ${iso.slice(0, 4)}`;
}

export function horizonLabel(plan, today = berlinToday()) {
  const from = shortDate(plan?.startDate, today);
  const to = shortDate(plan?.endDate, today);
  if (from && to) return `${from}–${to}`;
  if (to) return `until ${to}`;
  if (from) return `from ${from}`;
  return "no dates";
}

/** "3 goals: 0 on track, 3 no data"; one goal reads "1 goal: on track". */
export function goalProgressLabel(goals = []) {
  if (!goals.length) return "no goals";
  const counts = new Map(GOAL_STATES.map(([key]) => [key, 0]));
  for (const g of goals) {
    const key = counts.has(g.status) ? g.status : g.status === "off-track-2w" ? "off-track" : "no-data";
    counts.set(key, counts.get(key) + 1);
  }
  if (goals.length === 1) return `1 goal: ${GOAL_STATES.find(([key]) => counts.get(key))[1]}`;
  const parts = GOAL_STATES.filter(([key]) => key === "on-track" || counts.get(key)).map(([key, label]) => `${counts.get(key)} ${label}`);
  return `${goals.length} goals: ${parts.join(", ")}`;
}

/** "2 cards · 1 campaign · 14 posts · 1 open task" from a list row's `work` counts. */
export function workCountsLabel(work) {
  if (!work) return "";
  return [
    work.cards ? plural(work.cards, "card") : "",
    plural(work.campaigns || 0, "campaign"),
    work.posts ? plural(work.posts, "post") : "",
    plural(work.openTasks || 0, "open task"),
  ].filter(Boolean).join(" · ");
}

/** The list tab a plan belongs to; a paused plan stays with the active ones. */
const filterOf = (plan) => (plan.status === "draft" || plan.status === "done" ? plan.status : "active");

const EMPTY_LIST = {
  active: html`<p>No active plans.</p>
    <p class="mkt-muted">Plans start as drafts. Open one under Draft and activate it with
    <code>dataops plans update &lt;plan&gt; --version N --status active</code>, or create one with New plan.</p>`,
  draft: html`<p>No draft plans.</p>
    <p class="mkt-muted">Create one with New plan: give it a title, an objective and dates, then add goals.</p>`,
  done: html`<p>No finished plans.</p>
    <p class="mkt-muted">Close a plan when its horizon ends with
    <code>dataops plans update &lt;plan&gt; --version N --status done</code>.</p>`,
};

/**
 * The tab the list opens on: Active, unless nothing is active yet, in which
 * case the first tab that has a plan. A page whose only plan is a draft
 * should not open on "No active plans".
 */
export function defaultPlanFilter(plans = []) {
  const present = new Set((plans || []).map(filterOf));
  return PLAN_FILTERS.map(([key]) => key).find((key) => present.has(key)) || "active";
}

export function planListMarkup(plans, today = berlinToday(), loadError = "", ownerNames = new Map(), filter = "active") {
  const all = plans || [];
  const shown = all.filter((plan) => filterOf(plan) === filter);
  const tabs = PLAN_FILTERS.map(([key, label]) => html`<button type="button" class="dk-tab" data-mkt-plan-filter="${key}"
      aria-pressed="${key === filter}">${label} <span class="dk-count">${all.filter((p) => filterOf(p) === key).length}</span></button>`).join("");
  const rows = shown
    .map((plan) => {
      const goals = Array.isArray(plan.goals) ? plan.goals : [];
      const work = workCountsLabel(plan.work);
      return html`<li class="mkt-plan-row">
        <div class="mkt-plan-row__head">
          <a class="mkt-link mkt-plan-row__title" href="/plans/${encodeURIComponent(plan.id)}" data-mkt-nav>${escapeHtml(plan.title || plan.id)}</a>
          ${plan.status === "paused" ? statusBadge("paused", "plan") : ""}
        </div>
        <p class="mkt-plan-row__meta">
          <span>${ownerNameMarkup(plan.ownerId, ownerNames)}</span>
          <span class="mkt-nowrap">${escapeHtml(horizonLabel(plan, today))}</span>
          <span>${escapeHtml(goalProgressLabel(goals))}</span>
        </p>
        ${work ? html`<p class="mkt-plan-row__work">${escapeHtml(work)}</p>` : ""}
      </li>`;
    })
    .join("");

  return html`<header class="dk-page-header">
      <div class="dk-page-header__main">
        <h1 class="dk-page-header__title">Plans</h1>
      </div>
      <div class="dk-page-header__actions">
        <button type="button" class="dk-button dk-button--primary dk-button--sm" data-mkt-open-new-plan>+ New plan</button>
      </div>
    </header>
    <div class="dk-tabs dk-tabs--sm mkt-plan-filters" role="group" aria-label="Plan status">${tabs}</div>
    ${loadError
      ? html`<div class="dk-callout dk-callout--warning" role="status">
          ${escapeHtml(loadError)}
          <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-mkt-retry>Retry</button>
        </div>`
      : rows
        ? html`<ul class="mkt-plan-list">${rows}</ul>`
        : html`<div class="mkt-empty">${EMPTY_LIST[filter] || EMPTY_LIST.active}</div>`}
    ${newPlanDialogMarkup()}`;
}

function section(id, title, body, action = "") {
  return html`<section class="mkt-section" aria-labelledby="mkt-${id}-heading">
    <header class="dk-section-header">
      <h2 id="mkt-${id}-heading" class="dk-section-header__title">${title}</h2>
      ${action}
    </header>
    ${body}
  </section>`;
}

const hint = (text) => html`<p class="mkt-muted mkt-hint">${text}</p>`;

function goalsMarkup(plan, goals, goalSeriesMap, today) {
  if (!goals.length) {
    const command = `dataops plans goals add ${escapeHtml(plan.id)} --version ${escapeHtml(plan.version)}`
      + " --ref REF --title TITLE --metric KEY --scope S --source SRC --baseline deferred --target deferred";
    return hint(html`No goals yet. Add one with <code>${command}</code>; set the baseline and target once the metric has data.`);
  }
  const rows = goals
    .map((g) => {
      const series = g.snapshots || g.series || goalSeriesMap.get(seriesKeyForGoal(g)) || [];
      const unit = g.unit || (series.length ? series[series.length - 1].unit : "");
      const target = g.target
        ? `${formatNumber(g.target.value, unit)}${g.target.date ? ` by ${shortDate(g.target.date, today)}` : ""}`
        : "no target yet";
      // A goal with neither a value nor a target has no progress to draw:
      // one quiet phrase instead of "– → no target yet" and an empty line.
      const measured = g.value !== null && g.value !== undefined;
      const progress = measured || g.target
        ? html`<span class="mkt-num mkt-nowrap">${escapeHtml(formatNumber(g.value, unit))} → ${escapeHtml(target)}</span>`
        : html`<span class="mkt-muted mkt-nowrap">No target yet</span>`;
      return html`<li class="mkt-work-row mkt-goal-row">
        <a class="mkt-link mkt-work-row__title" href="/plans/${encodeURIComponent(plan.id)}/goals/${encodeURIComponent(g.ref)}" data-mkt-nav>${escapeHtml(g.title || g.ref)}</a>
        ${progress}
        ${series.length ? html`<span class="mkt-goal-row__spark">${sparklineSvg(series, g)}</span>` : ""}
        ${statusBadge(g.status || "no-data", "goal")}
        <a class="mkt-link mkt-nowrap" href="/metrics" data-mkt-nav>Metrics →</a>
      </li>`;
    })
    .join("");
  return html`<ul class="mkt-work-list">${rows}</ul>`;
}

const postCount = (counts = {}) => Object.entries(counts).reduce((n, [status, v]) => n + (status === "rejected" ? 0 : Number(v) || 0), 0);

function campaignsMarkup(campaigns, today) {
  if (!campaigns.length) {
    return hint("No campaigns linked yet. A campaign links here when its Card is set to this plan; "
      + "a standalone or podcast campaign takes the plan on its own record. Its posts are then counted on this page.");
  }
  const rows = campaigns
    .map((o) => {
      const posts = postCount(o.counts);
      const drafts = (o.counts?.draft || 0) + (o.counts?.["changes-requested"] || 0);
      const href = `/content?campaign=${encodeURIComponent(o.key)}`;
      return html`<li class="mkt-work-row">
        <span class="mkt-work-row__date mkt-nowrap">${escapeHtml(shortDate(o.date, today) || "no date")}</span>
        <a class="mkt-link mkt-work-row__title" href="${escapeHtml(href)}" data-mkt-nav>${escapeHtml(o.title || o.key)}</a>
        <span class="mkt-muted">${posts
          ? escapeHtml([plural(posts, "post"), drafts ? `${drafts} draft` : ""].filter(Boolean).join(" · "))
          : html`<span class="dk-badge dk-badge--warning">no posts</span>`}</span>
        <a class="mkt-link mkt-nowrap" href="${escapeHtml(href)}" data-mkt-nav>Content queue →</a>
      </li>`;
    })
    .join("");
  return html`<ul class="mkt-work-list">${rows}</ul>`;
}

// A Card or Task link names a dialog. It carries no data-mkt-nav: the
// application's link handler opens the dialog over this plan, where the page
// frame's own navigation would leave for the board or the queue.
function cardsMarkup(cards, today) {
  const rows = cards
    .map((card) => html`<li class="mkt-work-row">
      <span class="mkt-work-row__date mkt-nowrap">${escapeHtml(shortDate(card.anchorDate, today) || "no date")}</span>
      <a class="mkt-link mkt-work-row__title" href="/cards?cardId=${encodeURIComponent(card.id)}">${escapeHtml(card.title || card.id)}</a>
      <span class="mkt-muted">${escapeHtml(card.stage || "no open task")}</span>
    </li>`)
    .join("");
  return html`<ul class="mkt-work-list">${rows}</ul>`;
}

function taskRow(task, ownerNames, today) {
  const done = !OPEN.has(task.status);
  const overdue = !done && task.date && task.date < today;
  return html`<li class="mkt-work-row${done ? " is-done" : ""}">
    <span class="mkt-work-row__mark" aria-hidden="true">${done ? "☑" : "☐"}</span>
    <a class="mkt-link mkt-work-row__title" href="/tasks?taskId=${encodeURIComponent(task.id)}">${escapeHtml(task.description || task.id)}</a>
    <span class="mkt-muted">${task.assigneeId ? ownerNameMarkup(task.assigneeId, ownerNames) : "Unassigned"}</span>
    <span class="mkt-nowrap ${overdue ? "mkt-overdue" : "mkt-muted"}">${done ? escapeHtml(task.status) : `due ${escapeHtml(shortDate(task.date, today) || "–")}`}</span>
  </li>`;
}

function tasksMarkup(tasks, ownerNames, today) {
  const open = tasks.filter((t) => OPEN.has(t.status));
  const closed = tasks.filter((t) => !OPEN.has(t.status));
  return html`${open.length
      ? html`<ul class="mkt-work-list">${open.map((t) => taskRow(t, ownerNames, today)).join("")}</ul>`
      : hint(closed.length
        ? "No open tasks. Add the next action below."
        : "No tasks yet. Add the next action below; it goes to the Queue like any other Task, linked to this plan.")}
    ${closed.length
      ? html`<details class="mkt-done-tasks">
          <summary class="mkt-muted">${escapeHtml(plural(closed.length, "closed task"))}</summary>
          <ul class="mkt-work-list">${closed.map((t) => taskRow(t, ownerNames, today)).join("")}</ul>
        </details>`
      : ""}
    <form class="mkt-inline-form" data-mkt-add-task-form>
      <input type="text" class="dk-input mkt-inline-form__grow" name="description" placeholder="What needs doing?" aria-label="Task description" required maxlength="500">
      <input type="date" class="dk-input" name="date" value="${escapeHtml(today)}" aria-label="Due date" required>
      <button type="submit" class="dk-button dk-button--secondary dk-button--sm">Add task</button>
    </form>`;
}

export function planDetailMarkup(plan, work = {}, goalSeriesMap = new Map(), ownerNames = new Map(), workError = "", today = berlinToday()) {
  const goals = Array.isArray(plan?.goals) ? plan.goals : [];
  const notes = Array.isArray(plan?.notesLog) ? plan.notesLog : [];
  const tags = Array.isArray(plan?.tags) ? plan.tags : [];
  const sources = Array.isArray(plan?.sources) ? plan.sources : [];
  const cards = work?.cards || [];
  const campaigns = work?.campaigns || [];
  const tasks = work?.tasks || [];
  const update = `dataops plans update ${escapeHtml(plan.id)} --version ${escapeHtml(plan.version)}`;
  const workErrorMarkup = html`<div class="dk-callout dk-callout--warning" role="status">
      ${escapeHtml(workError)}
      <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-mkt-retry>Retry</button>
    </div>`;

  const noteRows = notes
    .map(
      (n) => html`<li class="mkt-note-item">
        <span class="mkt-muted mkt-nowrap">${escapeHtml(String(n.createdAt || "").slice(0, 10))}</span>
        ${noteRefMarkup(n.ref)}
        ${n.authorId ? html`<span class="mkt-muted">${ownerNameMarkup(n.authorId, ownerNames)}:</span>` : ""}
        <span>${escapeHtml(n.text || "")}</span>
      </li>`,
    )
    .join("");

  return html`<header class="dk-page-header">
      <div class="dk-page-header__main">
        <p class="mkt-trail"><a href="/plans" data-mkt-nav>Plans</a> /</p>
        <h1 class="dk-page-header__title">${escapeHtml(plan.title || plan.id)}</h1>
        <p class="mkt-meta">
          ${statusBadge(plan.status || "draft", "plan")}
          <span>${ownerNameMarkup(plan.ownerId, ownerNames)}</span>
          <span class="mkt-nowrap">${escapeHtml(horizonLabel(plan, today))}</span>
          ${tags.map((t) => html`<span class="dk-badge">${escapeHtml(t)}</span>`).join(" ")}
        </p>
      </div>
    </header>

    ${plan.objective
      ? html`<p class="mkt-objective"><strong>Objective:</strong> ${escapeHtml(plan.objective)}</p>`
      : hint(html`No objective yet. Say what success looks like with <code>${update} --objective TEXT</code>.`)}

    ${section("goals", "Goals", goalsMarkup(plan, goals, goalSeriesMap, today))}

    ${workError ? section("work", "Work", workErrorMarkup) : html`
      ${cards.length ? section("cards", "Cards", cardsMarkup(cards, today)) : ""}
      ${section("campaigns", "Campaigns", campaignsMarkup(campaigns, today))}
      ${section("tasks", "Tasks", tasksMarkup(tasks, ownerNames, today))}`}

    ${section("notes", "Notes", html`${noteRows
      ? html`<ul class="mkt-notes-list">${noteRows}</ul>`
      : hint("No notes yet. Log decisions and what you saw in the numbers each week, so the next review starts from them.")}
      <form class="mkt-inline-form" data-mkt-note-form>
        <input type="text" class="dk-input" name="ref" placeholder="Ref (e.g. t390u)" aria-label="Request ref">
        <input type="text" class="dk-input mkt-inline-form__grow" name="text" placeholder="Add a note…" aria-label="Note text" required>
        <button type="submit" class="dk-button dk-button--secondary dk-button--sm">Add note</button>
      </form>`)}

    ${section("sources", "Sources", sources.length
      ? html`<ul class="mkt-work-list">${sources
          .map((s) => html`<li class="mkt-work-row">
            <a class="mkt-link mkt-work-row__title" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name || s.url)}</a>
          </li>`)
          .join("")}</ul>`
      : hint(html`No sources yet. Link the research behind this plan with <code>${update} --source NAME=URL</code>.`))}
`;
}

function newPlanDialogMarkup() {
  return html`<dialog class="surface-dialog" data-mkt-new-plan-dialog aria-label="New plan">
    <form method="dialog" class="mkt-dialog-form" data-mkt-new-plan-form>
      <h2>New plan</h2>
      <label class="mkt-field">Slug ID <input class="dk-input" name="id" required pattern="[a-z0-9-]{3,48}" placeholder="academy-visibility"></label>
      <label class="mkt-field">Title <input class="dk-input" name="title" required placeholder="Academy Visibility"></label>
      <label class="mkt-field">Objective <textarea class="dk-input" name="objective" rows="3" maxlength="500" placeholder="What success looks like"></textarea></label>
      <div class="mkt-field-row">
        <label class="mkt-field">Start date <input class="dk-input" type="date" name="startDate"></label>
        <label class="mkt-field">End date <input class="dk-input" type="date" name="endDate"></label>
      </div>
      <label class="mkt-field">Tags (comma-separated) <input class="dk-input" name="tags" placeholder="academy, seo"></label>
      <div class="mkt-dialog-actions">
        <button type="button" class="dk-button dk-button--secondary" data-mkt-close-dialog>Cancel</button>
        <button type="submit" class="dk-button dk-button--primary">Create plan</button>
      </div>
    </form>
  </dialog>`;
}

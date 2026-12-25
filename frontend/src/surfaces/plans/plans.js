import { escapeHtml } from "../../core/html.js";
import { sparklineSvg } from "./charts.js";
import { recordLayout } from "../../core/record.js";
import {
  berlinToday,
  formatNumber,
  html,
  ownerName,
  ownerNameMarkup,
  planState,
  plural,
  seriesKeyForGoal,
  shortDate,
  statusBadge,
} from "./shared.js";

// The Plans list (/plans) and one plan (/plans/:planId). A plan owns no work
// list: its Cards, campaigns and ad-hoc Tasks link to it and come from
// GET /api/plans/:id/work; list rows carry their counts as `work`.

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

const NOTE_REF_MAX = 16;

/**
 * A note's ref as a compact badge: long values (ids, paths) are cut to about
 * 16 characters with the full value in the title. A URL becomes a named link.
 */
export function noteRefMarkup(ref) {
  const value = String(ref ?? "").trim();
  if (!value) return "";
  const chars = Array.from(value);
  const truncated = chars.length > NOTE_REF_MAX;
  const label = truncated ? `${chars.slice(0, NOTE_REF_MAX - 1).join("")}…` : value;
  const title = truncated ? ` title="${escapeHtml(value)}"` : "";
  // A link is named, never shown as its address.
  if (/^https?:\/\//i.test(value)) {
    return html`<a class="mkt-link mkt-note-ref" href="${escapeHtml(value)}" target="_blank" rel="noopener">Reference</a>`;
  }
  return html`<span class="dk-badge mkt-note-ref"${title}>${escapeHtml(label)}</span>`;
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
      return html`<li class="mkt-plan-row row-open">
        <div class="mkt-plan-row__head">
          <a class="mkt-link mkt-plan-row__title row-open__target" href="/plans/${encodeURIComponent(plan.id)}" data-mkt-nav>${escapeHtml(plan.title || plan.id)}</a>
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
        ? html`<span class="mkt-num mkt-goal-row__progress">${escapeHtml(formatNumber(g.value, unit))} → ${escapeHtml(target)}</span>`
        : html`<span class="mkt-muted mkt-goal-row__progress">No target yet</span>`;
      return html`<li class="mkt-work-row mkt-goal-row row-open">
        <a class="mkt-link mkt-work-row__title row-open__target"
          href="/plans/${encodeURIComponent(plan.id)}/goals/${encodeURIComponent(g.ref)}" data-mkt-nav>${escapeHtml(g.title || g.ref)}</a>
        ${progress}
        ${series.length ? html`<span class="mkt-goal-row__spark">${sparklineSvg(series, g)}</span>` : ""}
        ${statusBadge(g.status || "no-data", "goal")}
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
      return html`<li class="mkt-work-row row-open">
        <span class="mkt-work-row__date mkt-nowrap">${escapeHtml(shortDate(o.date, today) || "No date")}</span>
        <a class="mkt-link mkt-work-row__title row-open__target" href="${escapeHtml(href)}" data-mkt-nav>${escapeHtml(o.title || o.key)}</a>
        <span class="mkt-muted">${escapeHtml(posts ? [plural(posts, "post"), drafts ? plural(drafts, "draft") : ""].filter(Boolean).join(" · ") : "No posts yet")}</span>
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
    .map((card) => html`<li class="mkt-work-row row-open">
      <span class="mkt-work-row__date mkt-nowrap">${escapeHtml(shortDate(card.anchorDate, today) || "No date")}</span>
      <a class="mkt-link mkt-work-row__title row-open__target" href="/cards?cardId=${encodeURIComponent(card.id)}">${escapeHtml(card.title || "Untitled Card")}</a>
      <span class="mkt-muted">${escapeHtml(card.stage || "No open task")}</span>
    </li>`)
    .join("");
  return html`<ul class="mkt-work-list">${rows}</ul>`;
}

const CLOSED_TASK = { done: "Done", skipped: "Skipped" };

function taskRow(task, ownerNames, today) {
  const done = !OPEN.has(task.status);
  const overdue = !done && task.date && task.date < today;
  const when = done ? CLOSED_TASK[task.status] || "Closed" : `${overdue ? "Overdue since" : "Due"} ${shortDate(task.date, today) || "no date"}`;
  return html`<li class="mkt-work-row row-open${done ? " is-done" : ""}">
    <a class="mkt-link mkt-work-row__title row-open__target" href="/tasks?taskId=${encodeURIComponent(task.id)}">${escapeHtml(task.description || "Untitled Task")}</a>
    <span class="mkt-muted">${task.assigneeId ? ownerNameMarkup(task.assigneeId, ownerNames) : "Unassigned"}</span>
    <span class="mkt-nowrap ${overdue ? "mkt-overdue" : "mkt-muted"}">${escapeHtml(when)}</span>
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
    <form class="mkt-inline-form" data-mkt-add-task-form>
      <input type="text" class="dk-input mkt-inline-form__grow" name="description" placeholder="What needs doing?" aria-label="Task description" required maxlength="500">
      <input type="date" class="dk-input" name="date" value="${escapeHtml(today)}" aria-label="Due date" required>
      <button type="submit" class="dk-button dk-button--secondary">Add task</button>
    </form>`;
}

/**
 * The plan's next step: its earliest open Task, with the one filled button
 * on the page. A plan with no open Task says so in the same place.
 */
function nextStepMarkup(tasks, ownerNames, today) {
  const next = tasks.filter((t) => OPEN.has(t.status)).sort((a, b) => String(a.date).localeCompare(String(b.date)))[0];
  if (!next) return recordLayout.nextMarkup({ idle: true, text: "No open task" });
  const overdue = next.date && next.date < today;
  const when = next.date ? `${overdue ? "Overdue since" : "Due"} ${shortDate(next.date, today)}` : "";
  return recordLayout.nextMarkup({
    text: next.description || "Untitled Task",
    meta: [next.status === "waiting" ? "Waiting" : "", when, ownerName(next.assigneeId, ownerNames) || "Unassigned"].filter(Boolean).join(" · "),
    action: { label: "Open task", href: `/tasks?taskId=${encodeURIComponent(next.id)}`, variant: "primary" },
  });
}

function notesMarkup(notes, ownerNames, today) {
  const rows = [...notes].reverse()
    .map(
      (n) => html`<li class="mkt-note-item">
        <p class="mkt-note-item__text">${escapeHtml(n.text || "")}</p>
        <p class="mkt-note-item__meta mkt-muted">
          <span class="mkt-nowrap">${escapeHtml(shortDate(n.createdAt, today))}</span>
          ${n.authorId ? html`<span>${ownerNameMarkup(n.authorId, ownerNames)}</span>` : ""}
          ${noteRefMarkup(n.ref)}
        </p>
      </li>`,
    )
    .join("");
  return html`${rows
      ? html`<ul class="mkt-notes-list">${rows}</ul>`
      : hint("No notes yet. Log decisions and what you saw in the numbers each week, so the next review starts from them.")}
    <form class="mkt-inline-form" data-mkt-note-form>
      <input type="text" class="dk-input mkt-inline-form__grow" name="text" placeholder="Add a note…" aria-label="Note text" required>
      <input type="text" class="dk-input" name="ref" placeholder="Reference (optional)" aria-label="Reference, such as a request or a link">
      <button type="submit" class="dk-button dk-button--secondary">Add note</button>
    </form>`;
}

/**
 * One plan as a record page: the way back to Plans, its state with horizon,
 * owner and goal progress, the next open Task, then what the plan contains
 * (goals, Cards, campaigns, Tasks) beside its objective and details, and the
 * notes log and sources as closed rows. `isOpen(key)` says which disclosure
 * the reader left open.
 */
export function planDetailMarkup(
  plan, work = {}, goalSeriesMap = new Map(), ownerNames = new Map(), workError = "", today = berlinToday(), isOpen = () => false,
) {
  const goals = Array.isArray(plan?.goals) ? plan.goals : [];
  const notes = Array.isArray(plan?.notesLog) ? plan.notesLog : [];
  const tags = Array.isArray(plan?.tags) ? plan.tags : [];
  const sources = Array.isArray(plan?.sources) ? plan.sources : [];
  const cards = work?.cards || [];
  const campaigns = work?.campaigns || [];
  const tasks = work?.tasks || [];
  const update = `dataops plans update ${escapeHtml(plan.id)} --version ${escapeHtml(plan.version)}`;
  const horizon = horizonLabel(plan, today);
  const lastNote = notes.length ? shortDate(notes[notes.length - 1].createdAt, today) : "";

  const details = recordLayout.factsMarkup([
    ["Tags", tags.join(", ")],
    ["Created", shortDate(plan.createdAt, today)],
    ["Last change", shortDate(plan.updatedAt, today)],
  ]);

  const headHtml = recordLayout.headMarkup({
    back: { label: "Plans", href: "/plans", attributes: "data-mkt-nav" },
    context: "Plan",
    title: plan.title || "Untitled plan",
    status: planState(plan.status),
    facts: [horizon === "no dates" ? "" : horizon, ownerName(plan.ownerId, ownerNames), goals.length ? goalProgressLabel(goals) : ""],
  });

  const workHtml = workError
    ? recordLayout.sectionMarkup({
        title: "Work",
        bodyHtml: html`<div class="dk-callout dk-callout--warning" role="status">
          ${escapeHtml(workError)}
          <button type="button" class="dk-button dk-button--secondary dk-button--sm" data-mkt-retry>Retry</button>
        </div>`,
      })
    : html`${cards.length ? recordLayout.sectionMarkup({ title: "Cards", bodyHtml: cardsMarkup(cards, today) }) : ""}
      ${recordLayout.sectionMarkup({ title: "Campaigns", bodyHtml: campaignsMarkup(campaigns, today) })}
      ${recordLayout.sectionMarkup({ title: "Tasks", bodyHtml: tasksMarkup(tasks, ownerNames, today) })}`;

  const closedTasks = tasks.filter((t) => !OPEN.has(t.status));
  const disclosures = html`<div class="dk-disclosures">
    ${closedTasks.length && !workError
      ? recordLayout.disclosureMarkup({
          title: "Closed tasks",
          meta: String(closedTasks.length),
          open: isOpen("closed-tasks"),
          attributes: 'data-mkt-disclosure="closed-tasks"',
          bodyHtml: html`<ul class="mkt-work-list">${closedTasks.map((t) => taskRow(t, ownerNames, today)).join("")}</ul>`,
        })
      : ""}
    ${recordLayout.disclosureMarkup({
      title: "Notes",
      meta: notes.length ? `${plural(notes.length, "note")} · last ${lastNote}` : "None yet",
      open: isOpen("notes"),
      attributes: 'data-mkt-disclosure="notes"',
      bodyHtml: notesMarkup(notes, ownerNames, today),
    })}
    ${recordLayout.disclosureMarkup({
      title: "Sources",
      meta: sources.length ? plural(sources.length, "link") : "None yet",
      open: isOpen("sources"),
      attributes: 'data-mkt-disclosure="sources"',
      bodyHtml: sources.length
        ? html`<ul class="mkt-work-list">${sources
            .map((s) => html`<li class="mkt-work-row row-open">
              <a class="mkt-link mkt-work-row__title row-open__target" href="${escapeHtml(s.url)}" target="_blank" rel="noopener">${escapeHtml(s.name || "Source")}</a>
            </li>`)
            .join("")}</ul>`
        : hint(html`No sources yet. Link the research behind this plan with <code>${update} --source NAME=URL</code>.`),
    })}
  </div>`;

  return recordLayout.markup({
    className: "mkt-record",
    headHtml,
    nextHtml: workError ? "" : nextStepMarkup(tasks, ownerNames, today),
    asideHtml: html`${recordLayout.sectionMarkup({
        title: "Objective",
        bodyHtml: plan.objective
          ? html`<p class="mkt-objective">${escapeHtml(plan.objective)}</p>`
          : hint(html`No objective yet. Say what success looks like with <code>${update} --objective TEXT</code>.`),
      })}
      ${details ? recordLayout.sectionMarkup({ title: "Details", bodyHtml: details }) : ""}`,
    mainHtml: html`${recordLayout.sectionMarkup({
        title: "Goals",
        actionsHtml: goals.length ? html`<a class="mkt-link" href="/metrics" data-mkt-nav>Open Metrics</a>` : "",
        bodyHtml: goalsMarkup(plan, goals, goalSeriesMap, today),
      })}
      ${workHtml}
      ${disclosures}`,
  });
}

function newPlanDialogMarkup() {
  // A dakit dialog: on a phone it is a full screen sheet with the actions pinned.
  return html`<dialog class="dk-dialog" data-mkt-new-plan-dialog aria-labelledby="mkt-new-plan-title">
    <form method="dialog" data-mkt-new-plan-form>
      <div class="dk-dialog__head"><h2 id="mkt-new-plan-title">New plan</h2></div>
      <div class="dk-dialog__body dk-stack">
        <label class="mkt-field">Slug ID
          <input class="dk-input" name="id" required pattern="[a-z0-9-]{3,48}" placeholder="academy-visibility"
            autocapitalize="none" autocomplete="off" spellcheck="false">
        </label>
        <label class="mkt-field">Title <input class="dk-input" name="title" required placeholder="Academy Visibility"></label>
        <label class="mkt-field">Objective <textarea class="dk-textarea" name="objective" rows="3" maxlength="500" placeholder="What success looks like"></textarea></label>
        <div class="mkt-field-row">
          <label class="mkt-field">Start date <input class="dk-input" type="date" name="startDate"></label>
          <label class="mkt-field">End date <input class="dk-input" type="date" name="endDate"></label>
        </div>
        <label class="mkt-field">Tags (comma-separated) <input class="dk-input" name="tags" placeholder="academy, seo" autocapitalize="none"></label>
      </div>
      <div class="dk-dialog__foot">
        <button type="button" class="dk-button dk-button--secondary" data-mkt-close-dialog>Cancel</button>
        <button type="submit" class="dk-button dk-button--primary">Create plan</button>
      </div>
    </form>
  </dialog>`;
}

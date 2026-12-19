import { operatorNotesForDocument, printOperatorNotes } from "./kb.mjs";
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { randomUUID } from "node:crypto";

import { UsageError } from "../errors.mjs";
import { enc, fields, integer, isoDate, isValidTimezone, linkedCardLabel, list as csv, optionalString, portalUrl, positional, required, resolveDateTime, table } from "../format.mjs";
import { apiFor, today } from "../session.mjs";
import { resolveTaskId } from "../shortIds.mjs";
import { hasTaskFollowUp, isTaskActionable, isTaskSnoozed, taskAttentionDate } from "../../../frontend/src/core/task-attention.js";

export const summary = "List, inspect, and complete Tasks and their checklists";

export const help = `dataops tasks - Manage work items, including Tasks inside Cards

Usage
  dataops tasks ready [filters]             Only what can be done right now: yours first, teammates second
  dataops tasks updates --since ISO [filters]  Tasks changed after an instant: the hourly same-day pickup poll
  dataops tasks list [view] [filters] [--batches]
  dataops tasks batches [view] [filters]
  dataops tasks search <query...> [--limit N]   Global search: id, description or status contains the text (newest due date first)
  dataops tasks show <task-id>               A unique 8+ character id prefix works
  dataops tasks create --description D [--date YYYY-MM-DD|none] [--card ID] [--assignee ID|me]
      [--subject-type sponsor-deal|sponsor-company|sponsor-person|tuition-agreement|plan --subject-id ID]
      [--comment C] [--link URL] [--tags a,b] [--required-link-name NAME] [--instruction-doc DOC-ID]
      [--checklist KB-CHECKLIST-ID] [--item "text"]... [--requires youtube,luma] [--browser required|headless] [--depends-on ID,ID]
      [--proof-requirement url|file|artifact|comment|external-status [--proof-label L] [--proof-optional]]
  dataops tasks update <task-id> [--description D] [--date D|none] [--comment C] [--link URL]
      [--subject-type sponsor-deal|sponsor-company|sponsor-person|tuition-agreement|plan --subject-id ID | --clear-subject]
      [--at "2026-10-23 19:00" --tz Europe/Berlin | --at +7d | --at none]
      [--external-status S] [--tags a,b] [--card ID|none] [--instruction-doc DOC-ID]
      [--requires a,b|none] [--browser required|headless|none] [--depends-on ID,ID|none]
      --comment appends to the notes log (the old comment becomes its first entry)
  dataops tasks check <task-id> <n|item-id> [--link URL] [--note N]
  dataops tasks uncheck <task-id> <n|item-id>
  dataops tasks done <task-id> [--link URL] [--comment C] [--external-status S] [--file PATH] [--force --reason R]
      A required link is copied onto the Card: an "Event page" link takes only a DTC site
      Event page, and a Luma link only one the Card already holds (see dataops cards --help)
  dataops tasks reopen <task-id>
  dataops tasks skip <task-id> --reason R        Resolve as not applicable (no proof needed)
  dataops tasks unskip <task-id>                 Back to todo
  dataops tasks wait <task-id> --for WHO --follow-up YYYY-MM-DD --channel CHANNEL --note NOTE
      [--email-ref REF | --card ID | --verify-first WHAT | --no-send WHY]
  dataops tasks followed-up <task-id> --channel CHANNEL --note NOTE [--next YYYY-MM-DD] [--email-ref REF | --card ID]
  dataops tasks followup --about <task|card|sponsor-deal|company|person id> --on +7d --description "check X" [--note "context"]
      Linked to its subject, assigned to you, due that day
  dataops tasks snooze <task-id> --until +7d --reason R [--email-ref REF | --card ID | --verify-first WHAT | --no-send WHY]
      Hide from today/overdue until then
  Payment follow-ups: followed-up defaults --next to +7d and always records a sent email. Waiting/snoozing a
  due one needs --email-ref or --card, or (when no email is sent) --verify-first "what is checked first"
  (e.g. receiving bank account; under 2 weeks overdue = verify, note, re-check) or --no-send "why nothing is
  owed now", with a next check date after today and within 14 days. No-send waits are kept in Task history
  and never count as a chase.
  dataops tasks unsnooze <task-id>                       Back in the queue now
  dataops tasks unblock <task-id> --note NOTE [--unblocked]   (default: response received)
  dataops tasks note <task-id> "text"                 Append to the notes log
  dataops tasks handover <task-id> --to <agent>        Hand one Task over (admin)
  dataops tasks handover --from <agent> --to <agent>   Hand every open Task over (admin)
  dataops tasks assign <task-id> <user-id|me>
  dataops tasks link-card <task-id> <card-id>          Link the Card that carries this Task out
  dataops tasks link-card <task-id> --unlink           Clear the link
  dataops tasks delete <task-id>                                (admin)

Every <task-id> above accepts a unique 8+ character id prefix.

List views (default: --queue)
  --queue      Overdue work, follow-ups due today or earlier, and today todos
  --today      Due today          --overdue    Open and past due     --waiting   All waiting, including future follow-ups
  --status S   todo|waiting|done|skipped       --date D    One day     --from D --to D   A range
  --card ID    Every Task of a Card
  --subject-type T --subject-id ID   Every Task about one record, e.g. --subject-type plan --subject-id <plan>
  --batches    Group Tasks due on the same day for the same Card/subject into one sitting
               (also \`dataops tasks batches [view] [filters]\`)
  --owner me|team|unassigned|<member>, or --mine for --owner me
  --as-of YYYY-MM-DD   Treat this date as today (default: Europe/Berlin date)

<member> is a user id, an email, or a name: --owner orin shows Orin's work.
The starting point for any agent is \`dataops tasks list --mine --queue\`:
your work needing attention today. Future follow-ups stay hidden even when the
original deadline is overdue. Use \`tasks list --mine --waiting\` to inspect parked
waits, like expanding "Waiting & snoozed" in the web queue. Snoozed and timed
Tasks still wait for their wakeup; --status waiting lists the full inventory.

Ready (the backlog view)
  dataops tasks ready [--mine | --owner M] [--status todo|waiting] [--limit N] [--cursor C] [--all] [--no-downstream]
  Only the Tasks someone can do right now: open, due (overdue, due today, or a follow-up that has
  come due), not snoozed or timed for later, and every prerequisite done or skipped. Tasks still
  waiting on another step, deferred ones and future-dated ones are left out: closed and future work
  stays outside the due open-work slices, while due candidates (including due blocked rows) are
  sampled to check prerequisites within fixed per-request candidate and prerequisite budgets,
  stopping at the page limit instead of materializing the backlog. Your own ready Tasks come first,
  teammates' second. A Task needing a resource you lack is someone else's work: --can-do /
  DATAOPS_CAPABILITIES apply here too.
  UNLOCKS +N     N open Tasks on the same Card directly depend on this one, so finishing it lets
                 them move. An exact count, left out when its Card is too large to read cheaply;
                 --no-downstream skips counting altogether.
  --mine | --owner me|team|unassigned|<member>   One owner's ready Tasks (reads only that owner)
  --status todo|waiting                          todo: direct ready execution only (skips waiting slices before the page limit);
                                                 waiting: due follow-up checks only
  --limit N      Bounded page size (default: 25); follow nextCursor only when you need more
  --all          Follow every page for a full ready audit
  --can-do, --requires, --exclude-requires, --browser    The same filters as list
  --json is one compact summary per Task; \`tasks show <id>\` has the full record.
  Blocked, deferred and future work is still listed by \`tasks list --status\`, \`--date\`, \`--card\`
  and \`--waiting\`.

Same-day pickup (the hourly poll between daily checks)
  dataops tasks updates --since 2026-12-12T10:00:00Z [--mine | --owner M] [--status todo|waiting|done|skipped] [--due-on-or-before YYYY-MM-DD] [--limit N]
  Tasks changed strictly after the instant, oldest first. A Task created or
  edited later in the day — due today or earlier — shows up here within the
  hour instead of waiting for the next daily queue check. Poll hourly with
  --since set to the previous poll's nextSince (printed on every run, also in
  --json); pass --owner orin --due-on-or-before <today> for Orin's same-day
  triage. The daily queue check stays the backstop for anything this misses.

Dates (Europe/Berlin)
  Every date flag also takes +7d (days ahead), tomorrow, or a weekday name
  (mon is the next Monday, strictly after today): --date, --from, --to,
  --as-of, create --date, wait --follow-up, followed-up --next.

Timed tasks
  --at "2026-10-23 19:00" --tz Europe/Berlin (the default tz), --at +7d, or an
  ISO instant sets the moment a Task may surface; until then it stays out of
  the queue, then it is due like any other Task. --at none clears it.

Undated plan steps
  --date none leaves a Task about a plan without a date: planned, not scheduled. It shows
  on its plan (tasks list --subject-type plan --subject-id <plan>) and in --status listings,
  but in no queue: not in the default list, --today, --overdue or tasks ready. Schedule it
  with tasks update <task-id> --date D, which puts it in the queue for that day; --date none
  on the same command clears the date again. Only a standalone plan Task (--subject-type plan,
  no --card) can be undated. Every other Task needs its date, and tasks create without
  --date still means today.

Dependencies
  --depends-on ID,ID       Prerequisite Tasks on the same Card; the Task cannot be completed
                           until every one is done or skipped.
                           \`none\` clears them. show lists each prerequisite's name and status;
                           list marks blocked Tasks. The API rejects self, missing,
                           cross-Card and cyclic prerequisites, completing a blocked Task,
                           and reopening or deleting a prerequisite of a completed Task.
  --after ID               The single-parent form of --depends-on for chains: when the
                           parent's date or moment moves, dependents shift by the same
                           offset, transitively. \`none\` clears it. Card Templates say
                           the same with depends_on.

Required resources (ids from \`dataops resources list\`)
  --requires a,b           Only Tasks that need at least one of these
  --exclude-requires a,b   Drop Tasks that need any of these
  --can-do a,b             Only Tasks whose every requirement is in this set: what you have
                           access to. Defaults to DATAOPS_CAPABILITIES; --can-do all turns
                           it off.
                           A Task that needs something you lack is for someone else.

Browser requirement (execution need, separate from accounts)
  --browser M              Filter the list by whether a Task needs an interactive browser:
                           required (browser needed somewhere), headless (the whole Task can
                           finish without one), unclassified (not yet decided). --browser
                           headless is the headless mode: only explicitly classified Tasks
                           pass, so unclassified work is never offered as safe headless work.
                           create/update takes required|headless, or none to clear. It is
                           a human classification: no service name implies a browser.
                           Filtering never changes status, due dates, or ownership.

Proof
  done saves the proof and completes the Task in one versioned write. --link (alias
  --proof-url) fills the Task's link/required link; --comment and --external-status
  satisfy those proof types; --file uploads a file to the Task first. A waiting Task is
  closed through the follow-up "resolve" action, as in the web.
  Every write reads the Task's current version first (or pass --expected-version N);
  a 409 means someone else changed it: re-read and retry.

  create/update --proof-requirement TYPE sets what proof completing the Task needs
  (same types as the API and web); --proof-label names it, --proof-optional makes it
  non-blocking.

Task checklists
  --checklist copies the ordered items from a KB checklist; repeat --item to add
  Task-specific rows. Use check/uncheck with a 1-based row number or item id.
  A Task with unchecked rows cannot be completed unless done uses --force --reason.

Examples
  dataops tasks list --mine
  dataops tasks list --can-do youtube,luma,gmail
  dataops tasks list --browser headless            # safe work for a headless machine
  dataops tasks list --status todo --requires mailchimp
  dataops tasks list --card 542df0a6-... --json
  dataops tasks create --description "Draft newsletter" --browser headless
  dataops tasks done b6fc790f-... --link https://example.com/published-post
  dataops tasks wait b6fc790f-... --for "Sponsor" --follow-up 2026-11-02 --channel email --note "Asked for logo"
`;

const OPEN = new Set(["todo", "waiting"]);

function checklistProgress(task) {
  const items = Array.isArray(task?.checklistItems) ? task.checklistItems : [];
  if (!items.length) return "";
  return `${items.filter((item) => item.checked).length}/${items.length}`;
}

function repeatedText(args, name) {
  const value = args[name];
  if (value === undefined) return [];
  const values = Array.isArray(value) ? value : [value];
  if (values.some((item) => typeof item !== "string" || !item.trim())) {
    throw new UsageError(`--${name} needs non-empty text.`);
  }
  return values.map((item) => item.trim());
}

function tasksOf(payload) {
  if (Array.isArray(payload)) return payload;
  return Array.isArray(payload?.tasks) ? payload.tasks : [];
}

function ownerOf(args) {
  if (args.mine) return "me";
  return optionalString(args, "owner");
}

/**
 * Required-resource filters for GET /api/tasks. `--can-do` falls back to the
 * DATAOPS_CAPABILITIES the agent declared; `--can-do all` disables it.
 */
export function requiresQuery(args, env = process.env) {
  const query = {};
  if (args.requires !== undefined) query.requires = csv(required(args, "requires", "requires")).join(",");
  if (args.excludeRequires !== undefined) {
    query.excludeRequires = csv(required(args, "excludeRequires", "exclude-requires")).join(",");
  }
  const canDo = args.canDo !== undefined ? args.canDo : env.DATAOPS_CAPABILITIES || undefined;
  if (canDo === true || String(canDo ?? "x").trim() === "") {
    throw new UsageError("--can-do needs a comma-separated list of resource ids, or all.");
  }
  if (canDo !== undefined && String(canDo).trim() !== "all") query.canDo = csv(String(canDo)).join(",");
  return query;
}

/**
 * The `browser` listing filter: the execution need, not the accounts. Only an
 * explicit `headless` classification passes `--browser headless`, so a Task
 * nobody classified is never offered as safe headless work.
 */
export function browserQuery(args) {
  if (args.browser === undefined) return {};
  const mode = String(args.browser).trim();
  if (!["required", "headless", "unclassified"].includes(mode)) {
    throw new UsageError("--browser must be required, headless, or unclassified.");
  }
  return { browser: mode };
}

/** The writable `browserRequirement` value from --browser (none clears it). */
function browserRequirementField(args) {
  if (args.browser === undefined) return {};
  const mode = String(args.browser).trim();
  if (mode === "none" || mode === "") return { browserRequirement: null };
  if (!["required", "headless"].includes(mode)) {
    throw new UsageError("--browser must be required, headless, or none.");
  }
  return { browserRequirement: mode };
}

/** The list column's short browser word: empty means not classified. */
export function browserMark(value) {
  if (value === "required") return "browser";
  if (value === "headless") return "headless";
  return "";
}

function isWaitingOrFollowUp(task) {
  return OPEN.has(task.status) && hasTaskFollowUp(task);
}

/** A snoozed Task stays out of the queue while its date is in the future. */
export function isSnoozed(task, day) {
  return isTaskSnoozed(task, day);
}

/** A scheduled Task stays out of the queue while its moment is in the future. */
export function isScheduled(task, nowIso) {
  return typeof task.notBeforeAt === "string" && task.notBeforeAt > nowIso;
}

/** The web queue's urgency segment for one open Task. */
export function queueSegment(task, day, nowIso = new Date().toISOString()) {
  const due = taskAttentionDate(task);
  if (!OPEN.has(task.status)) return "";
  if (isScheduled(task, nowIso)) return "scheduled";
  if (isSnoozed(task, day)) return "snoozed";
  if (isWaitingOrFollowUp(task)) return due && due <= day ? "follow-up" : "waiting";
  if (due && due < day) return "overdue";
  if (due === day) return "today";
  return "open";
}

const SEGMENT_ORDER = ["overdue", "follow-up", "today", "waiting", "open", "snoozed", "scheduled"];

// The web queue uses the same attention/deferral helper. Only the explicit
// --waiting view includes upcoming follow-ups; snooze and exact-time gates remain.
export function orderQueue(tasks, day, nowIso = new Date().toISOString(), { includeUpcomingWaiting = false } = {}) {
  const seen = new Set();
  const unique = tasks.filter((task) => task && OPEN.has(task.status) && !isSnoozed(task, day) && !isScheduled(task, nowIso) && (includeUpcomingWaiting || isTaskActionable(task, day, nowIso)) && !seen.has(task.id) && seen.add(task.id));
  return unique
    .map((task) => ({ ...task, queueSegment: queueSegment(task, day, nowIso) }))
    .sort(
      (a, b) =>
        SEGMENT_ORDER.indexOf(a.queueSegment) - SEGMENT_ORDER.indexOf(b.queueSegment) ||
        taskAttentionDate(a).localeCompare(taskAttentionDate(b)),
    );
}

function yesterday(day) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - 1);
  return date.toISOString().slice(0, 10);
}

function batchScopeKey(task) {
  if (task.cardId) return `card:${task.cardId}`;
  if (task.subject?.type && task.subject?.id) return `subject:${task.subject.type}:${task.subject.id}`;
  return "standalone";
}

function taskPrerequisiteIds(task) {
  if (Array.isArray(task.dependsOn) && task.dependsOn.length) return task.dependsOn.map(String);
  if (Array.isArray(task.prerequisites) && task.prerequisites.length) {
    return task.prerequisites.map((entry) => String(entry.id));
  }
  return [];
}

/**
 * Topologically order tasks within a single sitting/batch so prerequisites in
 * the same batch precede their dependents, preserving input order on ties.
 */
function orderBatchTasks(batchTasks) {
  const byId = new Map(batchTasks.map((task, idx) => [task.id, { task, idx }]));
  const inDegree = new Map();
  const dependents = new Map();

  for (const { task } of byId.values()) {
    const inBatchDeps = taskPrerequisiteIds(task).filter((depId) => byId.has(depId) && depId !== task.id);
    const uniqueDeps = [...new Set(inBatchDeps)];
    inDegree.set(task.id, uniqueDeps.length);
    for (const depId of uniqueDeps) {
      if (!dependents.has(depId)) dependents.set(depId, []);
      dependents.get(depId).push(task.id);
    }
  }

  const ready = batchTasks
    .filter((task) => (inDegree.get(task.id) || 0) === 0)
    .map((task) => task.id);
  const ordered = [];
  const visited = new Set();

  while (ready.length > 0) {
    ready.sort((a, b) => byId.get(a).idx - byId.get(b).idx);
    const currentId = ready.shift();
    if (visited.has(currentId)) continue;
    visited.add(currentId);
    ordered.push(byId.get(currentId).task);
    for (const nextId of dependents.get(currentId) || []) {
      const nextDegree = (inDegree.get(nextId) || 0) - 1;
      inDegree.set(nextId, nextDegree);
      if (nextDegree === 0) ready.push(nextId);
    }
  }

  for (const task of batchTasks) {
    if (!visited.has(task.id)) ordered.push(task);
  }
  return ordered;
}

/**
 * Group tasks that share a due date and Card/subject into same-day sittings
 * (batches), ordered topologically by `dependsOn` within each sitting.
 */
export function groupTaskBatches(tasks, day, nowIso = new Date().toISOString()) {
  const groups = new Map();
  for (const task of tasks) {
    if (!task) continue;
    const due = String(task.date || "").slice(0, 10) || "unscheduled";
    const scope = batchScopeKey(task);
    const key = `${due}:${scope}`;
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        date: due,
        scope,
        cardId: task.cardId || null,
        subject: task.subject || null,
        rawTasks: [],
      });
    }
    groups.get(key).rawTasks.push(task);
  }

  const batches = [];
  for (const group of groups.values()) {
    const ordered = orderBatchTasks(group.rawTasks);
    const byId = new Map(ordered.map((task) => [task.id, task]));
    const stateById = new Map();

    for (const task of ordered) {
      if (task.status === "done" || task.status === "skipped") {
        stateById.set(task.id, task.status);
        continue;
      }
      if (task.status === "waiting") {
        stateById.set(task.id, "waiting");
        continue;
      }
      if (!task.blocked) {
        stateById.set(task.id, "ready");
        continue;
      }
      const prereqs = Array.isArray(task.prerequisites) && task.prerequisites.length
        ? task.prerequisites
        : taskPrerequisiteIds(task).map((id) => ({
            id,
            status: byId.get(id)?.status || "unknown",
          }));
      const unresolved = prereqs.filter((entry) => entry.status !== "done" && entry.status !== "skipped");
      const allUnresolvedInBatchActionable =
        unresolved.length > 0 &&
        unresolved.every((entry) => {
          const state = stateById.get(entry.id);
          return state === "ready" || state === "chained";
        });
      stateById.set(task.id, allUnresolvedInBatchActionable ? "chained" : "blocked");
    }

    const annotatedTasks = ordered.map((task, idx) => ({
      ...task,
      batchStep: idx + 1,
      batchState: stateById.get(task.id) || task.status,
    }));

    const counts = { ready: 0, chained: 0, blocked: 0, waiting: 0, done: 0, skipped: 0 };
    const reqSet = new Set();
    let anyBrowserRequired = false;
    let allHeadless = annotatedTasks.length > 0;
    let bestSegmentIdx = SEGMENT_ORDER.length;

    for (const task of annotatedTasks) {
      if (counts[task.batchState] !== undefined) counts[task.batchState] += 1;
      for (const req of task.requires || []) reqSet.add(req);
      if (task.browserRequirement === "required") anyBrowserRequired = true;
      if (task.browserRequirement !== "headless") allHeadless = false;
      const seg = task.queueSegment || queueSegment(task, day, nowIso);
      const segIdx = SEGMENT_ORDER.indexOf(seg);
      if (segIdx !== -1 && segIdx < bestSegmentIdx) bestSegmentIdx = segIdx;
    }

    const browserRequirement = anyBrowserRequired ? "required" : allHeadless ? "headless" : null;
    batches.push({
      key: group.key,
      date: group.date,
      scope: group.scope,
      cardId: group.cardId,
      subject: group.subject,
      queueSegment: bestSegmentIdx < SEGMENT_ORDER.length ? SEGMENT_ORDER[bestSegmentIdx] : "",
      total: annotatedTasks.length,
      ready: counts.ready,
      chained: counts.chained,
      actionable: counts.ready + counts.chained,
      blocked: counts.blocked,
      waiting: counts.waiting,
      requires: [...reqSet].sort(),
      browserRequirement,
      tasks: annotatedTasks,
    });
  }

  return batches;
}

function printTaskBatches(io, batchList, view) {
  if (!batchList.length) {
    io.print("No Tasks match.");
    return;
  }
  table(
    io,
    batchList,
    [
      ["DUE", (b) => b.date],
      ...(view === "filter" ? [] : [["WHEN", (b) => b.queueSegment]]),
      ["SCOPE", (b) => b.scope],
      ["STEPS", (b) => String(b.total)],
      ["ACTIONABLE", (b) => `${b.actionable}/${b.total}`],
      ["REQUIRES", (b) => b.requires.join(",")],
      ["BROWSER", (b) => browserMark(b.browserRequirement)],
      ["FIRST STEP", (b) => b.tasks[0]?.description || ""],
    ],
    "No Tasks match.",
  );
  for (const batch of batchList) {
    io.print("");
    io.print(
      `Batch ${batch.date}  ${batch.scope}  (${batch.total} step${batch.total === 1 ? "" : "s"}, ${batch.actionable} actionable${batch.blocked ? `, ${batch.blocked} blocked` : ""}${batch.waiting ? `, ${batch.waiting} waiting` : ""})`,
    );
    for (const task of batch.tasks) {
      io.print(
        `  ${task.batchStep}. [${task.batchState}] ${task.id}  ${task.description}`,
      );
    }
  }
}

export async function list(args, io) {
  const api = apiFor(args);
  const owner = ownerOf(args);
  const day = isoDate(args.asOf, "as-of") || today();
  const date = isoDate(args.date, "date");
  const from = isoDate(args.from, "from");
  const to = isoDate(args.to, "to");
  if (Boolean(from) !== Boolean(to)) throw new UsageError("--from and --to go together.");
  // Timed tasks surface at their moment: with --as-of the queue pretends the
  // day just started, otherwise it uses this instant.
  const nowIso = args.asOf ? `${day}T00:00:00Z` : new Date().toISOString();
  const status = optionalString(args, "status");
  const card = optionalString(args, "card");
  const resources = requiresQuery(args);
  const browser = browserQuery(args);
  const subjectType = optionalString(args, "subjectType");
  const subjectId = optionalString(args, "subjectId");
  if (Boolean(subjectType) !== Boolean(subjectId)) throw new UsageError("--subject-type and --subject-id go together.");
  const subject = subjectType ? { subjectType, subjectId } : {};
  const limit = args.limit !== undefined ? integer(args.limit, "limit") : undefined;
  const cursor = optionalString(args, "cursor");

  let tasks;
  let view;
  let nextCursor;
  if (date || from || status || card || subjectType) {
    view = "filter";
    const query = {
      owner, cardId: card, status, date, startDate: from, endDate: to, ...subject, ...resources, ...browser,
      ...(limit !== undefined ? { limit } : {}),
      ...(cursor !== undefined ? { cursor } : {}),
    };
    if (args.all) {
      tasks = [];
      let currentCursor = cursor;
      do {
        const page = await api.get("/api/tasks", { query: { ...query, ...(currentCursor ? { cursor: currentCursor } : {}) } });
        tasks.push(...tasksOf(page));
        currentCursor = page?.nextCursor;
      } while (currentCursor);
    } else {
      const page = await api.get("/api/tasks", { query });
      tasks = tasksOf(page);
      nextCursor = page?.nextCursor;
    }
  } else {
    const wanted = ["today", "overdue", "waiting"].filter((name) => args[name]);
    view = !args.queue && wanted.length === 1 ? wanted[0] : "queue";
    const lanes = wanted.length && !args.queue ? wanted : ["today", "overdue", "waiting"];
    // Every lane asks only for open work and follows nextCursor: an unfiltered
    // date range returns done Tasks too, and its first page of the oldest
    // (finished) rows used to hide every overdue todo.
    const queries = {
      today: [{ date: day, status: "todo" }],
      overdue: [{ startDate: "1970-01-01", endDate: yesterday(day), status: "todo" }],
      waiting: [{ status: "waiting" }],
    };
    const fetchAll = async (query) => {
      const rows = [];
      let next;
      do {
        const page = await api.get("/api/tasks", { query: { ...query, owner, ...resources, ...browser, ...(next ? { cursor: next } : {}) } });
        rows.push(...tasksOf(page));
        next = page?.nextCursor;
      } while (next);
      return rows;
    };
    const pages = await Promise.all(lanes.flatMap((lane) => queries[lane]).map(fetchAll));
    tasks = orderQueue(pages.flat(), day, nowIso, { includeUpcomingWaiting: view === "waiting" });
    if (view === "overdue") tasks = tasks.filter((task) => task.queueSegment === "overdue");
    if (view === "today") tasks = tasks.filter((task) => String(task.date || "").slice(0, 10) === day);
    if (view === "waiting") tasks = tasks.filter(isWaitingOrFollowUp);
  }

  if (args.batches) {
    const batchList = groupTaskBatches(tasks, day, nowIso);
    const batchResult = {
      view,
      today: day,
      owner: owner || null,
      ...(resources.canDo !== undefined ? { canDo: csv(resources.canDo) } : {}),
      batches: batchList,
      tasks,
    };
    if (args.json) return batchResult;
    printTaskBatches(io, batchList, view);
    return batchResult;
  }

  const result = {
    view,
    today: day,
    owner: owner || null,
    ...(resources.canDo !== undefined ? { canDo: csv(resources.canDo) } : {}),
    tasks,
    ...(nextCursor ? { nextCursor } : {}),
  };
  if (args.json) return result;
  table(
    io,
    tasks,
    [
      ["ID", (task) => task.id],
      ["STATUS", (task) => task.status],
      ["DUE", (task) => String(task.date || "").slice(0, 10)],
      ["CHECKLIST", checklistProgress],
      ...(view === "filter" ? [] : [["WHEN", (task) => task.queueSegment]]),
      ["ASSIGNEE", (task) => task.assignee?.name || ""],
      ["REQUIRES", (task) => (task.requires || []).join(",")],
      ["BROWSER", (task) => browserMark(task.browserRequirement)],
      ["BLOCKED", (task) => (task.blocked ? "yes" : "")],
      ["DESCRIPTION", (task) => task.description],
    ],
    "No Tasks match.",
  );
  if (nextCursor) {
    io.print(`More tasks available: pass --cursor ${nextCursor}`);
  }
  return result;
}

export async function batches(args, io) {
  return list({ ...args, batches: true }, io);
}

/** What an agent needs to pick the next step; `tasks show` has the rest of the record. */
export function readySummary(task) {
  return {
    id: task.id,
    description: task.description,
    when: task.queueSegment,
    due: taskAttentionDate(task),
    status: task.status,
    mine: Boolean(task.mine),
    assignee: task.assignee ? { id: task.assignee.id, name: task.assignee.name } : null,
    requires: task.requires || [],
    browser: browserMark(task.browserRequirement),
    checklist: checklistProgress(task),
    ...(task.cardId ? { cardId: task.cardId } : {}),
    ...(task.subject ? { subject: task.subject.label || task.subject.type, subjectType: task.subject.type, subjectId: task.subject.id } : {}),
    ...(task.downstream !== undefined ? { downstream: task.downstream } : {}),
    ...(Array.isArray(task.prerequisites) ? { prerequisites: task.prerequisites.map((entry) => ({ id: entry.id, status: entry.status })) } : {}),
    ...(task.instructionDocId ? { sop: task.instructionDocId } : {}),
    ...(task.waitingFor ? { waitingFor: task.waitingFor } : {}),
  };
}

function readySection(io, title, tasks, { showUnlocks = true } = {}) {
  io.print("");
  io.print(`${title} (${tasks.length})`);
  table(
    io,
    tasks,
    [
      ["WHEN", (task) => task.queueSegment],
      ["DUE", (task) => taskAttentionDate(task)],
      ["ID", (task) => task.id],
      ...(showUnlocks ? [["UNLOCKS", (task) => (task.downstream > 0 ? `+${task.downstream}` : "")]] : []),
      ...(title === "YOURS" ? [] : [["ASSIGNEE", (task) => task.assignee?.name || "unassigned"]]),
      ["REQUIRES", (task) => (task.requires || []).join(",")],
      ["BROWSER", (task) => browserMark(task.browserRequirement)],
      ["CHECKLIST", checklistProgress],
      ["DESCRIPTION", (task) => task.description],
    ],
    "None.",
  );
}

/**
 * The ready list: what can be done right now, the caller's own Tasks first.
 * Fetches one bounded page by default so routine triage pays only for the page
 * it can act on; `--all` drains every page when a full audit is requested.
 */
export async function ready(args, io) {
  const api = apiFor(args);
  const owner = ownerOf(args);
  let status;
  if (args.status !== undefined) {
    status = optionalString(args, "status");
    if (status !== "todo" && status !== "waiting") {
      throw new UsageError("--status for tasks ready must be todo or waiting.");
    }
  }
  const resources = requiresQuery(args);
  const browser = browserQuery(args);
  const limit = args.limit !== undefined ? integer(args.limit, "limit") : undefined;
  const cursor = optionalString(args, "cursor");
  const noDownstream = Boolean(args.noDownstream);
  const query = {
    owner,
    ...(status ? { status } : {}),
    ...resources,
    ...browser,
    ...(noDownstream ? { downstream: "false" } : {}),
    ...(limit !== undefined ? { limit } : {}),
    ...(cursor !== undefined ? { cursor } : {}),
  };
  const page = await api.get("/api/tasks/ready", { query });
  const pages = [page];
  if (args.all) {
    let next = page?.nextCursor;
    while (next) {
      const following = await api.get("/api/tasks/ready", { query: { ...query, cursor: next } });
      pages.push(following);
      next = following?.nextCursor;
    }
  }
  const nowIso = new Date().toISOString();
  const tasks = pages.flatMap(tasksOf).map((task) => ({ ...task, queueSegment: queueSegment(task, today(), nowIso) }));
  const mine = tasks.filter((task) => task.mine);
  const others = tasks.filter((task) => !task.mine);
  const last = pages.at(-1);
  const nextCursor = !args.all ? last?.nextCursor : undefined;
  const hasMore = Boolean(nextCursor);
  const result = {
    view: "ready",
    today: today(),
    owner: owner || null,
    ...(status ? { status } : {}),
    ...(resources.canDo !== undefined ? { canDo: csv(resources.canDo) } : {}),
    hasMore,
    counts: { returned: tasks.length, mine: mine.length, others: others.length },
    downstream: noDownstream
      ? "skipped"
      : pages.some((fetched) => fetched?.downstream === "partial")
        ? "partial"
        : "complete",
    tasks: tasks.map(readySummary),
    ...(nextCursor ? { nextCursor } : {}),
  };
  if (args.json) return result;
  const shown = hasMore ? `showing ${tasks.length} (more available)` : String(tasks.length);
  const breakdown = owner === "me"
    ? `yours ${mine.length}`
    : `yours ${mine.length}, teammates ${others.length}`;
  io.print(`Ready now: ${shown} (${breakdown}). Today is ${result.today}.`);
  if (tasks.length === 0) {
    io.print(hasMore
      ? "No ready Tasks in this bounded read window; more due candidates remain behind --cursor (or pass --all)."
      : "Nothing can be done right now: the rest is blocked, deferred or not due yet.");
  }
  if (owner === "me") {
    readySection(io, "YOURS", mine, { showUnlocks: !noDownstream });
  } else if (owner && mine.length === 0) {
    readySection(io, "TEAMMATES", others, { showUnlocks: !noDownstream });
  } else {
    readySection(io, "YOURS", mine, { showUnlocks: !noDownstream });
    if (others.length > 0 || !hasMore) {
      readySection(io, "TEAMMATES", others, { showUnlocks: !noDownstream });
    }
  }
  if (result.downstream === "partial") io.print("\nUNLOCKS is left out where the Card was too large to read cheaply.");
  if (result.nextCursor) {
    const flags = [
      owner === "me" ? "--mine" : owner ? `--owner ${owner}` : "",
      status ? `--status ${status}` : "",
      limit !== undefined ? `--limit ${limit}` : "",
      noDownstream ? "--no-downstream" : "",
      `--cursor ${result.nextCursor}`,
    ].filter(Boolean).join(" ");
    io.print(`\nMore: dataops tasks ready ${flags}`);
  }
  return result;
}

async function getTask(api, id) {
  return api.get(`/api/tasks/${enc(id)}`);
}

/**
 * The incremental pickup feed: Tasks changed strictly after --since, oldest
 * first. The hourly same-day pickup poll: call it with the previous poll's
 * nextSince and everything created or edited since — including Tasks due
 * today or earlier that a once-a-day check would only see tomorrow — shows
 * up. The daily queue check stays the backstop; this is the between-checks
 * net. `tasks show <id>` has the whole record.
 */
export async function updates(args, io) {
  const api = apiFor(args);
  const since = required(args, "since", "since <ISO instant>");
  if (Number.isNaN(Date.parse(since))) {
    throw new UsageError("--since must be an ISO-8601 instant (e.g. 2026-12-12T10:00:00Z).");
  }
  const owner = ownerOf(args);
  let status;
  if (args.status !== undefined) {
    status = optionalString(args, "status");
    if (!["todo", "waiting", "done", "skipped"].includes(status)) {
      throw new UsageError("--status must be todo, waiting, done or skipped.");
    }
  }
  const dueOnOrBefore = args.dueOnOrBefore !== undefined ? isoDate(args.dueOnOrBefore, "due-on-or-before") : undefined;
  const limit = args.limit !== undefined ? integer(args.limit, "limit") : undefined;
  const query = {
    since,
    ...(owner ? { owner } : {}),
    ...(status ? { status } : {}),
    ...(dueOnOrBefore ? { dueOnOrBefore } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
  const page = await api.get("/api/tasks/updates", { query });
  const tasks = tasksOf(page);
  const summaries = tasks.map((task) => ({
    id: task.id,
    description: task.description,
    date: task.date,
    status: task.status,
    assigneeId: task.assigneeId,
    updatedAt: task.updatedAt,
  }));
  const result = {
    view: "updates",
    since,
    ...(owner ? { owner } : {}),
    ...(status ? { status } : {}),
    ...(dueOnOrBefore ? { dueOnOrBefore } : {}),
    counts: { returned: tasks.length, total: page?.total ?? tasks.length },
    ...(page?.truncated ? { truncated: true } : {}),
    checkedAt: page?.checkedAt,
    nextSince: page?.nextSince,
    tasks: summaries,
  };
  if (args.json) return result;
  const chain = `dataops tasks updates --since ${page?.nextSince || since}${owner === "me" ? " --mine" : owner ? ` --owner ${owner}` : ""}`;
  if (tasks.length === 0) {
    io.print(`No Tasks changed after ${since}. Next poll: ${chain}`);
    return result;
  }
  io.print(`Tasks changed after ${since}: ${tasks.length}${page?.truncated ? " (truncated, pass --limit or poll again)" : ""}.`);
  table(io, summaries, [
    ["ID", (task) => String(task.id).slice(0, 8)],
    ["STATUS", (task) => task.status],
    ["DUE", (task) => task.date],
    ["DESCRIPTION", (task) => task.description],
  ]);
  io.print(`Next poll: ${chain}`);
  return result;
}

/**
 * The web global search over Tasks: GET /api/tasks/search matches the text
 * against id, description and status, newest due date first. Read-only;
 * `tasks show <id>` has the whole record.
 */
export async function search(args, io) {
  const query = args._.join(" ").trim();
  if (!query) throw new UsageError("Usage: dataops tasks search <query...> [--limit N] [--json]");
  const limit = args.limit !== undefined ? integer(args.limit, "limit") : undefined;
  if (limit !== undefined && limit > 200) throw new UsageError("--limit must be an integer from 1 to 200.");
  const result = await apiFor(args).get("/api/tasks/search", {
    query: { q: query, ...(limit !== undefined ? { limit } : {}) },
  });
  if (args.json) return result;
  const tasks = tasksOf(result);
  const total = result?.total ?? tasks.length;
  if (!tasks.length) {
    io.print(`No Tasks match "${query}".`);
    return result;
  }
  table(io, tasks, [
    ["ID", (task) => String(task.id).slice(0, 8)],
    ["STATUS", (task) => task.status],
    ["DUE", (task) => task.date],
    ["DESCRIPTION", (task) => task.description],
  ]);
  io.print(`${total} ${total === 1 ? "match" : "matches"}${total > tasks.length ? `, first ${tasks.length} shown` : ""}.`);
  return result;
}

/** One line per prerequisite: its name and current status. */
function prerequisiteLines(task) {
  const prerequisites = task.prerequisites || [];
  return prerequisites.length ? prerequisites.map((entry) => `${entry.description} [${entry.status}] (${entry.id})`).join("; ") : "";
}

export async function show(args, io) {
  const api = apiFor(args);
  const id = await resolveTaskId(api, positional(args, 0, "dataops tasks show <task-id>"));
  const task = await getTask(api, id);
  if (args.json) return task;
  if (task.instructionDocId) {
    printOperatorNotes(io, await operatorNotesForDocument(api, task.instructionDocId));
  }
  fields(io, [
    ["id", task.id],
    ["description", task.description],
    ["status", task.status],
    ["due", task.date],
    ["card", task.cardId],
    ["assignee", task.assignee ? `${task.assignee.name} (${task.assignee.id})` : task.assigneeId],
    ["link", task.link],
    ["requires", task.requires?.length ? task.requires.join(", ") : ""],
    ["browser", task.browserRequirement ? browserMark(task.browserRequirement) : "not classified"],
    ["depends on", prerequisiteLines(task)],
    ["blocked", task.blocked ? "yes - complete or skip the prerequisites first" : ""],
    ["required link", task.requiredLinkName],
    ["requires file", task.requiresFile ? "yes" : ""],
    ["proof", task.proofRequirement ? `${task.proofRequirement.type}${task.proofRequirement.label ? ` (${task.proofRequirement.label})` : ""}` : ""],
    ["comment", task.comment],
    ["waiting for", task.waitingFor],
    ["follow up", task.followUpAt],
    ["snoozed until", task.snoozedUntil],
    ["snooze reason", task.snoozeReason],
    ["not before", task.notBeforeAt],
    ["external status", task.externalStatus],
    ["instruction doc", task.instructionDocId],
  ]);
  io.print("");
  if (task.instructionDocId) {
    io.print("Before executing this task, read its attached SOP:");
    io.print(`  dataops kb show ${task.instructionDocId}`);
  } else {
    io.print("No SOP attached to this task.");
  }
  io.print("");
  fields(io, [
    ["source docs", task.sourceDocIds],
    ["instructions", task.instructionsUrl],
    ["materials", task.materials?.length ? task.materials.map((m) => (m.label ? `${m.label} ${m.url}` : m.url)).join(", ") : ""],
    ["tags", task.tags],
    ["linked card", task.linkedCard ? `${linkedCardLabel(task.linkedCard)} ${portalUrl(api, task.linkedCard.url)}` : ""],
    ["template", task.templateId],
    ["version", task.version],
  ]);
  const checklist = Array.isArray(task.checklistItems) ? task.checklistItems : [];
  if (checklist.length) {
    io.print("");
    io.print(`checklist (${checklistProgress(task)} complete):`);
    for (const [index, item] of checklist.entries()) {
      const marker = item.checked ? "[x]" : "[ ]";
      const instruction = item.instructionDocId ? ` — SOP ${item.instructionDocId}${item.instructionStepId ? `#${item.instructionStepId}` : ""}` : "";
      const evidence = item.link ? ` — ${item.link}` : "";
      io.print(`  ${index + 1}. ${marker} ${item.text} (${item.id})${instruction}${evidence}`);
      if (item.note) io.print(`     note: ${item.note}`);
    }
  }
  const log = Array.isArray(task.notesLog) ? task.notesLog : [];
  if (log.length) {
    const names = new Map((task.historyActors || []).map((actor) => [actor.id, actor.name]));
    io.print("");
    io.print("notes log:");
    for (const entry of log) {
      const who = (entry.authorId && names.get(entry.authorId)) || entry.authorId || "unknown";
      io.print(`  ${entry.createdAt} ${who}: ${entry.text}`);
    }
  }
  io.print("");
  io.print(`Docs for this Task: dataops kb related ${task.id}`);
  return task;
}

async function resolveAssignee(api, value) {
  if (value === "me") {
    const me = await api.get("/api/me");
    if (!me?.user?.id) throw new UsageError("--assignee me needs a signed-in user, not a service credential.");
    return me.user.id;
  }
  return value;
}

const PROOF_REQUIREMENT_TYPES = ["url", "file", "artifact", "comment", "external-status"];

/** The writable `proofRequirement` from --proof-requirement TYPE [--proof-label L] [--proof-optional]. */
function proofRequirementField(args) {
  if (args.proofRequirement === undefined) {
    if (args.proofLabel !== undefined || args.proofOptional !== undefined) {
      throw new UsageError("--proof-label and --proof-optional need --proof-requirement TYPE.");
    }
    return {};
  }
  const type = optionalString(args, "proofRequirement");
  if (!PROOF_REQUIREMENT_TYPES.includes(type)) {
    throw new UsageError(`--proof-requirement must be one of: ${PROOF_REQUIREMENT_TYPES.join(", ")}.`);
  }
  const label = optionalString(args, "proofLabel");
  return {
    proofRequirement: {
      type,
      ...(label === undefined ? {} : { label }),
      ...(args.proofOptional === true ? { required: false } : {}),
    },
  };
}

function writableFields(args) {
  const body = {};
  if (args.clearSubject) {
    if (args.subjectType !== undefined || args.subjectId !== undefined) throw new UsageError("Use --clear-subject or a subject, not both.");
    body.subject = null;
  } else if (args.subjectType !== undefined || args.subjectId !== undefined) {
    const type = required(args, "subjectType", "subject-type");
    const id = required(args, "subjectId", "subject-id");
    if (!["sponsor-deal", "sponsor-company", "sponsor-person", "tuition-agreement", "plan"].includes(type)) throw new UsageError("--subject-type must be sponsor-deal, sponsor-company, sponsor-person, tuition-agreement or plan.");
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) throw new UsageError("--subject-id must be a record id.");
    if (args.card && args.card !== "none") throw new UsageError("A Task has a Card or a subject, not both.");
    body.subject = { type, id };
  }
  const description = optionalString(args, "description");
  if (description !== undefined) body.description = description;
  // `--date none` leaves a plan Task undated; the API refuses it for any other Task.
  if (String(args.date ?? "").trim() === "none") body.date = null;
  else {
    const date = isoDate(args.date, "date");
    if (date) body.date = date;
  }
  if (args.at !== undefined || args.tz !== undefined) {
    const at = optionalString(args, "at");
    if (at === undefined) throw new UsageError("--tz needs --at: the moment is set with --at.");
    if (at === "none" || at === "") body.notBeforeAt = null;
    else {
      const tz = optionalString(args, "tz") || "Europe/Berlin";
      if (!isValidTimezone(tz)) throw new UsageError(`--tz must be an IANA timezone like Europe/Berlin, not ${tz}.`);
      const resolved = resolveDateTime(at, tz);
      if (!resolved) {
        throw new UsageError(`--at must be an ISO instant, "YYYY-MM-DD HH:mm", a date, or a relative word like +7d.`);
      }
      body.notBeforeAt = resolved;
      body.timezone = tz;
    }
  }
  const comment = optionalString(args, "comment");
  if (comment !== undefined) body.comment = comment;
  const link = optionalString(args, "link") ?? optionalString(args, "proofUrl");
  if (link !== undefined) body.link = link;
  const externalStatus = optionalString(args, "externalStatus");
  if (externalStatus !== undefined) body.externalStatus = externalStatus;
  if (args.tags !== undefined) body.tags = csv(args.tags);
  const card = optionalString(args, "card");
  if (card !== undefined) body.cardId = card === "none" ? null : card;
  const instructionDoc = optionalString(args, "instructionDoc");
  if (instructionDoc !== undefined) body.instructionDocId = instructionDoc;
  const requiredLinkName = optionalString(args, "requiredLinkName");
  if (requiredLinkName !== undefined) body.requiredLinkName = requiredLinkName;
  if (args.requires !== undefined) {
    const requires = required(args, "requires", "requires");
    body.requires = requires === "none" ? [] : csv(requires);
  }
  Object.assign(body, browserRequirementField(args));
  Object.assign(body, proofRequirementField(args));
  if (args.dependsOn !== undefined) {
    const dependsOn = required(args, "dependsOn", "depends-on");
    body.dependsOn = dependsOn === "none" ? [] : csv(dependsOn);
  }
  if (args.after !== undefined) {
    if (args.dependsOn !== undefined) throw new UsageError("Use --after or --depends-on, not both.");
    const after = required(args, "after", "after");
    body.dependsOn = after === "none" ? [] : [after];
  }
  return body;
}

/** The `date` of a planned step nobody has scheduled yet (backend/src/taskDates.ts). */
const UNDATED = "undated";

function dueLabel(task) {
  return task.date === UNDATED ? "undated" : `due ${task.date}`;
}

export async function create(args, io) {
  const api = apiFor(args);
  const body = writableFields(args);
  body.description = required(args, "description", "description");
  if (body.date === undefined) body.date = today();
  const checklistDocId = optionalString(args, "checklist");
  if (checklistDocId !== undefined) body.checklistDocId = checklistDocId;
  const inlineChecklistItems = repeatedText(args, "item");
  if (inlineChecklistItems.length) body.inlineChecklistItems = inlineChecklistItems;
  if (body.cardId === null) delete body.cardId;
  if (body.subject === null) throw new UsageError("--clear-subject applies to tasks update only.");
  if (args.assignee !== undefined) body.assigneeId = await resolveAssignee(api, String(args.assignee));
  const task = await api.post("/api/tasks", body);
  if (args.json) return task;
  io.print(`Created Task ${task.id} - ${task.description} (${dueLabel(task)}).`);
  if (task.date === UNDATED) {
    io.print(`It stays on its plan and out of every queue until you schedule it: dataops tasks update ${task.id} --date D.`);
  }
  if (task.checklistItems?.length) io.print(`Checklist: ${checklistProgress(task)} complete.`);
  return task;
}

async function currentVersion(api, id, args) {
  const task = await getTask(api, id);
  const expected = integer(args.expectedVersion, "expected-version");
  return { task, expectedVersion: expected ?? task.version };
}

function report(io, args, task, verb) {
  if (args.json) return task;
  io.print(`${verb} ${task.id} - ${task.description} [${task.status}].`);
  return task;
}

export async function update(args, io) {
  const raw = positional(args, 0, "dataops tasks update <task-id> [--description D] ...");
  const body = writableFields(args);
  if (!Object.keys(body).length) throw new UsageError("Nothing to change. See `dataops tasks --help`.");
  const api = apiFor(args);
  const id = await resolveTaskId(api, raw);
  const { expectedVersion } = await currentVersion(api, id, args);
  return report(io, args, await api.put(`/api/tasks/${enc(id)}`, { ...body, expectedVersion }), "Updated");
}

/** multipart/form-data for POST /api/files, matching the web upload. */
export function multipart(fieldsToSend, file) {
  const boundary = `----dataops-${randomUUID()}`;
  const parts = [];
  for (const [name, value] of Object.entries(fieldsToSend)) {
    if (value === undefined) continue;
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
  }
  parts.push(
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.name.replace(/"/g, "")}"\r\nContent-Type: application/octet-stream\r\n\r\n`,
    ),
  );
  parts.push(file.bytes, Buffer.from(`\r\n--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), contentType: `multipart/form-data; boundary=${boundary}` };
}

export async function uploadFile(api, taskId, path, category) {
  const { body, contentType } = multipart({ taskId, category }, { name: basename(path), bytes: readFileSync(path) });
  return api.post("/api/files", undefined, { rawBody: body, contentType });
}

export async function done(args, io) {
  const raw = positional(args, 0, "dataops tasks done <task-id> [--link URL] [--comment C] [--file PATH]");
  const force = args.force === true;
  const reason = optionalString(args, "reason");
  if (force && !reason) throw new UsageError("--force needs --reason so the override is recorded.");
  if (!force && reason !== undefined) throw new UsageError("--reason requires --force.");
  const api = apiFor(args);
  const id = await resolveTaskId(api, raw);
  if (args.file !== undefined) {
    if (args.file === true) throw new UsageError("--file needs a path.");
    await uploadFile(api, id, String(args.file), optionalString(args, "category"));
  }
  let { task, expectedVersion } = await currentVersion(api, id, args);
  const proof = writableFields({
    link: args.link,
    proofUrl: args.proofUrl,
    comment: args.comment,
    externalStatus: args.externalStatus,
    _: [],
  });
  if (task.status === "waiting") {
    if (Object.keys(proof).length) {
      task = await api.put(`/api/tasks/${enc(id)}`, { ...proof, expectedVersion });
      expectedVersion = task.version;
    }
    const note = optionalString(args, "note") || proof.comment || "Completed from the DataOps CLI";
    task = await api.post(`/api/tasks/${enc(id)}/actions/resolve-done`, {
      expectedVersion,
      note,
      ...(force ? { force: true, reason } : {}),
    });
    return report(io, args, task, "Resolved and completed");
  }
  task = await api.put(`/api/tasks/${enc(id)}`, {
    ...proof,
    status: "done",
    expectedVersion,
    ...(force ? { force: true, reason } : {}),
  });
  return report(io, args, task, "Completed");
}

async function checklistItemAction(command, args, io) {
  const usage = `dataops tasks ${command} <task-id> <n|item-id>`;
  const rawTaskId = positional(args, 0, usage);
  const rawItem = positional(args, 1, usage);
  const api = apiFor(args);
  const taskId = await resolveTaskId(api, rawTaskId);
  const { task, expectedVersion } = await currentVersion(api, taskId, args);
  const items = Array.isArray(task.checklistItems) ? task.checklistItems : [];
  if (!items.length) throw new UsageError(`Task ${taskId} has no checklist items.`);

  const numeric = /^\d+$/.test(rawItem) ? Number(rawItem) : null;
  let item = numeric === null ? null : items[numeric - 1] || null;
  if (numeric !== null && !item) throw new UsageError(`Checklist row ${rawItem} is outside 1..${items.length}.`);
  if (numeric === null) {
    const matches = items.filter((candidate) => candidate.id === rawItem || candidate.id.startsWith(rawItem));
    if (matches.length !== 1) {
      throw new UsageError(matches.length ? `Checklist item id ${rawItem} is ambiguous.` : `Checklist item ${rawItem} was not found.`);
    }
    [item] = matches;
  }

  const checking = command === "check";
  const payload = {
    expectedVersion,
    itemId: item.id,
    ...(checking && optionalString(args, "link") ? { link: optionalString(args, "link") } : {}),
    ...(checking && optionalString(args, "note") ? { note: optionalString(args, "note") } : {}),
  };
  const updated = await api.post(
    `/api/tasks/${enc(taskId)}/actions/${checking ? "checklist-check" : "checklist-uncheck"}`,
    payload,
  );
  if (args.json) return updated;
  io.print(`${checking ? "Checked" : "Unchecked"} ${updated.id} item ${item.id} (${checklistProgress(updated)} complete).`);
  return updated;
}

export async function check(args, io) {
  return checklistItemAction("check", args, io);
}

export async function uncheck(args, io) {
  return checklistItemAction("uncheck", args, io);
}

export async function reopen(args, io) {
  const raw = positional(args, 0, "dataops tasks reopen <task-id>");
  const api = apiFor(args);
  const id = await resolveTaskId(api, raw);
  const { expectedVersion } = await currentVersion(api, id, args);
  return report(io, args, await api.put(`/api/tasks/${enc(id)}`, { status: "todo", expectedVersion }), "Reopened");
}

async function action(args, io, name, body, verb) {
  const api = apiFor(args);
  const id = await resolveTaskId(api, String(args._[0]));
  const { expectedVersion } = await currentVersion(api, id, args);
  const task = await api.post(`/api/tasks/${enc(id)}/actions/${name}`, { ...body, expectedVersion });
  return report(io, args, task, verb);
}

/**
 * The outgoing email or raised card a due payment follow-up needs before it is
 * deferred again, or the audited reason no email goes out now
 * (--verify-first: a check must happen before any chase; --no-send: nothing is
 * owed to the counterparty yet). The server enforces exclusivity and the date window.
 */
function paymentEvidence(args, { allowNoSend = true } = {}) {
  const verifyFirst = optionalString(args, "verifyFirst");
  const noSend = optionalString(args, "noSend");
  if (verifyFirst && noSend) throw new UsageError("Use either --verify-first or --no-send, not both");
  if (!allowNoSend && (verifyFirst || noSend)) {
    throw new UsageError("followed-up records an email that went out; use tasks wait or tasks snooze with --verify-first/--no-send when nothing was sent");
  }
  return {
    ...(optionalString(args, "emailRef") ? { emailRef: optionalString(args, "emailRef") } : {}),
    ...(optionalString(args, "card") ? { raisedCardId: optionalString(args, "card") } : {}),
    ...(verifyFirst ? { noSendKind: "verification", noSendReason: verifyFirst } : {}),
    ...(noSend ? { noSendKind: "not-a-chase", noSendReason: noSend } : {}),
  };
}

export async function wait(args, io) {
  positional(args, 0, "dataops tasks wait <task-id> --for WHO --follow-up YYYY-MM-DD --channel C --note N");
  return action(args, io, "mark-waiting", {
    waitingFor: required(args, "for", "for"),
    followUpAt: isoDate(required(args, "followUp", "follow-up"), "follow-up"),
    channel: required(args, "channel", "channel"),
    note: required(args, "note", "note"),
    ...paymentEvidence(args),
  }, "Waiting on");
}

export async function followedUp(args, io) {
  positional(args, 0, "dataops tasks followed-up <task-id> --channel C --note N [--next YYYY-MM-DD]");
  return action(args, io, "follow-up-sent", {
    channel: required(args, "channel", "channel"),
    note: required(args, "note", "note"),
    nextFollowUpAt: isoDate(args.next, "next"),
    ...paymentEvidence(args, { allowNoSend: false }),
  }, "Recorded follow-up on");
}

/**
 * Where a follow-up Task belongs: the same Card or subject as the Task it is
 * about, the Card it names, or a sponsor deal otherwise (the API 404s when
 * the deal does not exist).
 */
async function resolveAbout(api, about) {
  try {
    const task = await api.get(`/api/tasks/${enc(about)}`);
    if (task?.cardId) return { cardId: task.cardId, label: `task ${about}` };
    if (task?.subject?.type && task?.subject?.id) {
      return { subject: { type: task.subject.type, id: task.subject.id }, label: `task ${about}` };
    }
    if (task?.id) return { label: `task ${about}` };
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  try {
    const card = await api.get(`/api/cards/${enc(about)}`);
    const id = card?.card?.id || card?.id;
    if (id) return { cardId: id, label: `card ${about}` };
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  try {
    const company = await api.get(`/api/sponsor-crm/directory/companies/${enc(about)}`);
    if (company?.id) return { subject: { type: "sponsor-company", id: about }, label: `company ${company.displayName || about}` };
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  try {
    const contact = await api.get(`/api/sponsor-crm/contacts/${enc(about)}`);
    if (contact?.id) return { subject: { type: "sponsor-person", id: about }, label: `person ${contact.name || about}` };
  } catch (error) {
    if (error?.status !== 404) throw error;
  }
  return { subject: { type: "sponsor-deal", id: about }, label: `sponsor deal ${about}` };
}

export async function followup(args, io) {
  const about = required(args, "about", "about");
  const on = isoDate(required(args, "on", "on"), "on");
  const description = required(args, "description", "description");
  const note = optionalString(args, "note");
  const api = apiFor(args);
  const { cardId, subject, label } = await resolveAbout(api, about);
  const body = { description, date: on, ...(cardId ? { cardId } : {}), ...(subject ? { subject } : {}), ...(note ? { comment: note } : {}) };
  if (args.assignee !== undefined) body.assigneeId = await resolveAssignee(api, String(args.assignee));
  const task = await api.post("/api/tasks", body);
  if (args.json) return task;
  io.print(`Created follow-up Task ${task.id} about ${label} - ${task.description} (due ${task.date}).`);
  return task;
}

export async function snooze(args, io) {
  positional(args, 0, "dataops tasks snooze <task-id> --until +7d --reason R");
  return action(args, io, "snooze", {
    snoozedUntil: isoDate(required(args, "until", "until"), "until"),
    reason: required(args, "reason", "reason"),
    ...paymentEvidence(args),
  }, "Snoozed");
}

export async function unsnooze(args, io) {
  positional(args, 0, "dataops tasks unsnooze <task-id>");
  return action(args, io, "unsnooze", {}, "Unsnoozed");
}

export async function note(args, io) {
  const raw = positional(args, 0, `dataops tasks note <task-id> "text"`);
  const text = positional(args, 1, `dataops tasks note <task-id> "text"`);
  if (!text.trim()) throw new UsageError(`Usage: dataops tasks note <task-id> "text"`);
  const api = apiFor(args);
  const id = await resolveTaskId(api, raw);
  const { expectedVersion } = await currentVersion(api, id, args);
  return report(io, args, await api.post(`/api/tasks/${enc(id)}/actions/add-note`, { note: text, expectedVersion }), "Noted");
}

export async function unblock(args, io) {
  positional(args, 0, "dataops tasks unblock <task-id> --note N [--unblocked]");
  return action(args, io, args.unblocked ? "unblocked" : "response-received", {
    note: required(args, "note", "note"),
    channel: optionalString(args, "channel"),
  }, "Unblocked");
}

export async function skip(args, io) {
  positional(args, 0, "dataops tasks skip <task-id> --reason R");
  return action(args, io, "skip", { reason: required(args, "reason", "reason") }, "Skipped");
}

export async function unskip(args, io) {
  positional(args, 0, "dataops tasks unskip <task-id>");
  return action(args, io, "unskip", {}, "Unskipped");
}

export async function assign(args, io) {
  const raw = positional(args, 0, "dataops tasks assign <task-id> <user-id|me>");
  const who = positional(args, 1, "dataops tasks assign <task-id> <user-id|me>");
  const api = apiFor(args);
  const id = await resolveTaskId(api, raw);
  const assigneeId = await resolveAssignee(api, who);
  const { expectedVersion } = await currentVersion(api, id, args);
  return report(io, args, await api.put(`/api/tasks/${enc(id)}`, { assigneeId, expectedVersion }), "Assigned");
}

/**
 * Hand work to another agent. One Task (`handover <id> --to <agent>`) or a
 * whole queue (`handover --from <agent> --to <agent>`, every open Task).
 * Reassigning is administration, like `assign`: the portal refuses it for
 * non-admins, and the bulk form surfaces that refusal instead of reporting
 * an empty move.
 */
export async function handover(args, io) {
  const to = optionalString(args, "to");
  if (!to) throw new UsageError("--to is required: the agent who takes over.");
  const api = apiFor(args);
  const toId = await resolveAssignee(api, to);
  const raw = args._[0] === undefined ? undefined : String(args._[0]);
  if (raw !== undefined) {
    const id = await resolveTaskId(api, raw);
    const { expectedVersion } = await currentVersion(api, id, args);
    return report(io, args, await api.put(`/api/tasks/${enc(id)}`, { assigneeId: toId, expectedVersion }), "Handed over");
  }
  const from = optionalString(args, "from");
  if (!from) {
    throw new UsageError("Give a Task or --from: `dataops tasks handover <task-id> --to <agent>` or `dataops tasks handover --from <agent> --to <agent>`.");
  }
  const fromId = await resolveAssignee(api, from);
  const open = tasksOf(await api.get("/api/tasks", { query: { owner: fromId } })).filter((task) => OPEN.has(task.status));
  let moved = 0;
  const remaining = [];
  let firstError = null;
  for (const task of open) {
    try {
      await api.put(`/api/tasks/${enc(task.id)}`, { assigneeId: toId, expectedVersion: task.version });
      moved += 1;
    } catch (error) {
      remaining.push(task.id);
      firstError = firstError || error;
    }
  }
  if (moved === 0 && remaining.length > 0 && firstError) throw firstError;
  const result = { from: fromId, to: toId, moved, remaining };
  if (args.json) return result;
  io.print(`Handed over ${moved} open Task(s) from ${fromId} to ${toId}.`);
  if (remaining.length) io.print(`Still open: ${remaining.length} Task(s) changed meanwhile; run it again.`);
  return result;
}

/** Link a Task to the Card that carries it out (a course's Workshop 2 Task to that workshop's Card), or clear it. */
export async function linkCard(args, io) {
  const usage = "dataops tasks link-card <task-id> <card-id> | dataops tasks link-card <task-id> --unlink";
  const id = positional(args, 0, usage);
  const cardId = args._[1] === undefined ? undefined : String(args._[1]);
  if (Boolean(args.unlink) === (cardId !== undefined)) throw new UsageError(usage);
  const api = apiFor(args);
  const taskId = await resolveTaskId(api, id);
  const { expectedVersion } = await currentVersion(api, taskId, args);
  const task = await api.post(`/api/tasks/${enc(taskId)}/actions/link-card`, {
    cardId: cardId ?? null, expectedVersion,
  });
  if (args.json) return task;
  io.print(task.linkedCard
    ? `Linked ${task.description} -> ${linkedCardLabel(task.linkedCard)} ${portalUrl(api, task.linkedCard.url)}`
    : `Unlinked ${task.description}.`);
  return task;
}

export async function remove(args, io) {
  const raw = positional(args, 0, "dataops tasks delete <task-id>");
  const api = apiFor(args);
  const id = await resolveTaskId(api, raw);
  const { expectedVersion } = await currentVersion(api, id, args);
  await api.delete(`/api/tasks/${enc(id)}`, { expectedVersion });
  const result = { status: "deleted", id };
  if (!args.json) io.print(`Deleted Task ${id}.`);
  return result;
}

export const commands = {
  ready,
  updates,
  list,
  search,
  batches,
  show,
  create,
  update,
  check,
  uncheck,
  done,
  reopen,
  wait,
  "followed-up": followedUp,
  followup,
  snooze,
  unsnooze,
  note,
  unblock,
  skip,
  unskip,
  assign,
  handover,
  "link-card": linkCard,
  delete: remove,
};

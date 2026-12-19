import { banner } from './cardBanners.mjs';
import { publicEvent } from './cardPublic.mjs';
import { livestream } from './cardLivestream.mjs';
import { randomUUID } from 'node:crypto';
import { UsageError } from "../errors.mjs";
import { calendarLabel, enc, fields, integer, isoDate, linkedCardLabel, list as csv, optionalString, portalUrl, positional, required, table } from "../format.mjs";
import { apiFor } from "../session.mjs";
import { create as createSponsorDoc } from "./sponsorDocs.mjs";
import { findTemplate } from "./templates.mjs";
import { day as calendarDay } from "./calendar.mjs";

export const summary = "List, inspect, create (from a Template), and move Cards";

export const STAGES = ["preparation", "announced", "after-event"];

export const help = `dataops cards - a Card is one unit of work, created from a Template

Usage
  dataops cards list [--owner me|team|unassigned|<user-id>] [--mine] [--stage S]
      [--status active|parked|archived] [--all] [--limit N]
                                                Default: active and parked; --all adds archived
  dataops cards banner <card-id> --event-type workshop|webinar|podcast --layout landscape|square
      --speakers PERSON:PORTRAIT_FILE[,PERSON:PORTRAIT_FILE] --revision LABEL [--wait]
      [--event-label 'Live Q&A'] [--sponsor-logo FILE_ID --sponsor-treatment approved-logo]
                                                Generate a private Card cover using verified portraits
  dataops cards banner <card-id> --job JOB_ID [--wait]
                                                Read durable progress; completed images need review
  dataops cards public <card-id> [--description TEXT | --description-file FILE] [--speakers SHORT=PERSON[,SHORT=PERSON]]
      [--publish | --retry | --check] [--wait]
                                                Public event on datatalks.club: set the public description (saved
                                                exactly) and website speakers, --publish once (new event, or adopt its
                                                linked Event page after --check, a read-only website comparison), then
                                                saves sync automatically; no flag shows status; --retry repeats
  dataops cards livestream <card-id> [--mode off|auto|manual] [--privacy public|unlisted]
      [--zoom-meeting ID|event] [--retry]
                                                Livestream opt-in sent to datatalks.club, which runs the stream;
                                                a new webinar, workshop or podcast Card starts on auto, --mode off
                                                turns it off; no flag shows the website's state; --retry after a
                                                failure
  dataops cards show <card-id>                  The Card, its links, and its Tasks
  dataops cards create --template ID|TYPE|NAME [--date YYYY-MM-DD] [--title T]
      [--end-date YYYY-MM-DD] [--optional-groups a,b] [--count FIELD=N,...] [--stage S] [--description D] [--owner ID] [--tags a,b] [--sponsored true|false]
      [--course-session course-qa|office-hours] [--deal CRM-DEAL-ID] [--dry-run]
      [--guest-email EMAIL] [--guest-person ID | --guest-contact ID] [--guest-name NAME] [--topic TOPIC] [--time HH:MM] [--time-zone IANA_ZONE]
      [--guest-time-zone IANA_ZONE] [--window WINDOW] [--agreed-from DATE --agreed-to DATE] [--skip-email] [--key KEY]
                                                Podcast, webinar and workshop guest Cards send email
                                                and a [Proposed] calendar invite automatically. First contact proposes the slot
                                                given by --date (and --time); --agreed-from/--agreed-to are optional and, when given,
                                                bound it. No booking is made without a proposed date or an agreement range.
                                                --skip-email prepares its event and form without
                                                contacting the guest. Reuse --key for a safe retry.
                                                --deal links a sponsored post Card (template sponsor-post) to its CRM deal;
                                                the deal's paymentTiming and company trust decide the SoW Task.
                                                --dry-run builds the Card and prints its Tasks without writing.
                                                --sponsored marks the event as sponsored (a deal flag; the
                                                format and its documents stay unchanged).
  dataops cards invitation <card-id> [--preview | --send | --send-calendar [--guests EMAIL,EMAIL] [--dry-run] | --retry-pre-send [--date D [--time HH:MM]]] [--json]
                                                Read first-invitation status; --preview renders without sending.
                                                --send sends email AND a [Proposed] calendar invite only
                                                for a previously skipped first invitation; never a resend.
                                                --send-calendar sends ONLY the [Proposed] calendar invite
                                                (guest + required attendees, Zoom, Google notifies) after
                                                --skip-email, when first contact is in an existing email
                                                thread; it then blocks --send. --dry-run shows the plan.
                                                --retry-pre-send resumes only a proven safe pre-send failure;
                                                ambiguous delivery is blocked. The worker normally resumes automatically.
  dataops cards update <card-id> [--title T] [--description D] [--date D|none] [--end-date D]
      [--event-time "YYYY-MM-DD HH:MM"|none] [--duration M] [--tz IANA_ZONE]
      [--owner ID|none] [--tags a,b] [--people PERSON_ID,PERSON_ID|none] [--sponsored true|false]
      [--weekly-newsletter-exclusion REASON|none]
  dataops cards update <card-id> --count FIELD=N[,FIELD=N] [--apply]
                                                Change a count (e.g. workshops=3); preview by default
  dataops cards time <card-id> --at "YYYY-MM-DD HH:MM" [--duration 60] [--tz Europe/Berlin]
      [--guests EMAIL,EMAIL] [--allow-busy-day] [--dedicated-zoom] [--json]
                                                Set the event time. An Event page link adds the public
                                                entry on DTC events (no guests, no Zoom); such a Card
                                                without a hold gets silent copies, other Cards invite
                                                guests. See "Event pages" below.
                                                An owner calendar conflict refuses the slot unless
                                                --allow-busy-day (explicit override, as on cards create)
                                                A synced legacy invite on the shared Zoom room keeps it
                                                unless --dedicated-zoom replaces it in place with the
                                                event's own meeting at the same time (same invite ids,
                                                attendees and slot; reruns reuse the meeting).
  dataops cards event-slots <card-id> [--apply] [--json]
                                                A course's event Cards (Q&A, launch, workshops);
                                                --apply creates and links the missing ones, undated
  dataops cards stage <card-id> <preparation|announced|after-event>
  dataops cards link <card-id> <link-name> <url> [--add]
                                                Fill a Card link; --add also creates a custom named link
                                                ("Event page" takes only a DTC site event page)
  dataops cards link <card-id> <link-name> --remove
                                                Remove a link from the Card
  dataops cards host-copy <card-id> [--apply]
                                                The host's private calendar copy of the event and its Q&A links (room,
                                                host view, presentation mode); shows what a sync would change,
                                                --apply rewrites that copy only: no guest, no public entry, no email
  dataops cards invite add <card-id> <event-id> --calendar CAL [--label LABEL] [--json]
                                                Adopt an existing Google event without editing it
  dataops cards invite list <card-id> [--json]  The Card's invites, checked in Google (gone = stale)
  dataops cards invite guests <card-id> --guests EMAIL,EMAIL [--dry-run] [--json]
                                                Add guests to its existing private Zoom invitation;
                                                preserve attendees and notify via Google Calendar.
                                                On a silent --skip-email hold this is the calendar-only
                                                invitation (no first-contact email). --dry-run changes nothing.
  dataops cards invite remove <card-id> <event-id> [--calendar CAL] [--delete-event] [--json]
                                                Unlink an invite from the Card; with --delete-event also
                                                deletes the Google event (no guest notification)
  dataops cards sponsor-doc <card-id> [--template T] [--slot primary|secondary] [--sponsor NAME]
                                                Create a portal sponsor doc and link it on the Card
  dataops cards park <card-id> | resume <card-id> | archive <card-id> | unarchive <card-id>
                                                 Park sets a Card aside with open work remaining (resume returns
                                                 it); archive pauses it and hides the Card and its open Tasks
                                                 from default lists and open queues without skipping them;
                                                 resume also restores a manually archived Card.
  dataops cards delete <card-id> --yes          Delete the Card and all its Tasks (admin)
  dataops cards dedupe-tasks --card ID|--all [--dry-run] [--apply]
                                                Skip manual duplicates; preview by default
  dataops cards redate-tasks <card-id> [--apply] [--json]
                                                Re-date open Template Tasks to anchorDate + offset
                                                without touching the calendar hold; preview by default
  dataops cards template-update <card-id> [--optional-groups a,b|none] [--count FIELD=N] [--apply]
                                                Review Template and Card option changes
  dataops cards template-updates-preview <card-id>... [--json]
                                                Batch preview (1-25 Cards, as the Templates page
                                                reviews them): which Cards are current and what a
                                                Template update would change on the rest. Read-only;
                                                nothing is applied.

Every <card-id> also accepts a unique short id prefix (8+ characters, e.g. 97587f07);
an ambiguous prefix is an error listing the matching Cards.

--date is the Card's anchor date: Template Tasks are scheduled relative to it.
A Template with Tasks anchored to END also needs --end-date (the cohort END
date); Tasks anchored to END count their offset from it.
--title is required unless the Template has a card_title pattern, which
names the Card when the title is left out.
Writes read the Card's current version first (or pass --expected-version N).
For a Webinar covering a course Q&A or office hours, pass --course-session.
Course event slots set this automatically. Ordinary Webinars include both Meetup groups.
Optional groups default off. Existing Cards need an explicit option decision;
--optional-groups sponsored activates sponsor work; none disables all optional work.
Template updates may also include newer definition changes; review before --apply.

Counts
A Template can declare count fields (e.g. workshops, "Number of workshops") and
repeat Tasks once per unit: Workshop 1..N. Set them with create --count; change
them with update --count. Raising adds the missing numbered Tasks; lowering
removes the extra ones that are not done and link no Card. Done or linked extras
stay. The preview lists every add and removal; nothing changes without --apply.
Link a repeated Task to its own Card with \`dataops tasks link-card <task> <card>\`.

Event Cards
A Template Task with a link_card slot (a course's Pre-Course Live Q&A, launch
stream, Workshop N) is done through its own event Card, never a comment or URL.
Creating the course Card creates those event Cards undated ("date TBD") and
links them; \`cards event-slots <card> --apply\` adds any that are missing.
\`cards time <event-card>\` is the one way to date an event: it sets the Card
date, re-dates its open Tasks and sends the calendar invites.
Disabled open tasks are skipped with history; completed and operator-skipped tasks stay resolved.

Event pages
New events are published on the DTC site straight from the Card
(\`cards public <card-id> --publish\`, or the Public event section of the Card);
people register on its Event page. DataOps records the listing's UUID and
public_url on the Card and keeps it in sync with later saves. A Card whose
Event page is already linked is adopted, not republished:
  dataops cards link <card-id> "Event page" https://datatalks.club/events/<public_id>/<slug> [--add]
Use the native HTTPS Event page on datatalks.club.
The Event page drives the
public DTC events calendar entry (\`cards time\`), the newsletter Upcoming Events
link and the Q&A announcement. A Card already published on Luma keeps its Luma
link and still uses it while it has no Event page; no Card gains a new Luma link.

Examples
  dataops templates list
  dataops cards format-audit          Read-only three-formats policy audit (--json for the full report)
  dataops cards create --title "Newsletter 2026-11-02" --date 2026-11-02 --template newsletter-issue
  dataops cards show 542df0a6-...
  dataops cards link 542df0a6-... "Published issue" https://example.com/issue
  dataops cards link 542df0a6-... "Event page" https://datatalks.club/events/468/database-ci-cd --add
`;

function itemsOf(payload) {
  return Array.isArray(payload?.cards?.items) ? payload.cards.items : [];
}

export async function list(args, io) {
  const api = apiFor(args);
  const owner = args.mine ? "me" : optionalString(args, "owner");
  const stage = optionalString(args, "stage");
  const status = optionalString(args, "status");
  const max = integer(args.limit, "limit") ?? 200;
  const cards = [];
  let cursor;
  do {
    const page = await api.get("/api/cards", { query: { owner, cursor, limit: 100 } });
    for (const card of itemsOf(page)) {
      if (stage && card.stage !== stage) continue;
      if (status ? card.status !== status : card.status === "archived" && !args.all) continue;
      cards.push(card);
    }
    cursor = page?.cards?.nextCursor;
  } while (cursor && cards.length < max);
  const result = { cards: cards.slice(0, max) };
  if (args.json) return result;
  table(
    io,
    result.cards,
    [
      ["ID", (card) => card.id],
      ["STATUS", (card) => card.status],
      ["STAGE", (card) => card.stage],
      ["DATE", (card) => card.anchorDate],
      ["OPEN", (card) => `${card.openTaskCount ?? "?"}/${card.taskCount ?? "?"}`],
      ["OWNER", (card) => card.owner?.name || ""],
      ["TITLE", (card) => card.title],
    ],
    "No Cards match.",
  );
  return result;
}

export async function show(args, io) {
  const id = positional(args, 0, "dataops cards show <card-id>");
  const api = apiFor(args);
  // The API resolves a short id prefix; Tasks are then read by the Card's full id.
  const { card } = await api.get(`/api/cards/${enc(id)}`);
  const tasks = await api.get("/api/tasks", { query: { cardId: card.id } });
  const result = { card, tasks: Array.isArray(tasks?.tasks) ? tasks.tasks : [] };
  if (args.json) return result;
  fields(io, [
    ["id", card.id],
    ["title", card.title],
    ["status", card.status],
    ["stage", card.stage],
    ["date", card.anchorDate || "TBD (set with: dataops cards time)"],
    ["end date", card.endDate],
    ["event time", card.eventTime?.startIso],
    ["event end", card.eventTime?.endIso],
    ["time zone", card.eventTime?.timeZone],
    ["guests", card.guestEmails],
    ["owner", card.owner?.name],
    ["template", card.templateId],
    ["options", card.selectedOptionalGroups],
    ["counts", card.counts && Object.keys(card.counts).length
      ? Object.entries(card.counts).map(([field, count]) => `${field}=${count}`).join(", ") : undefined],
    ["description", card.description],
    ["tags", card.tags],
    ["sponsored", card.sponsored === true ? "yes" : undefined],
    ["Weekly exclusion", card.weeklyNewsletterExclusionReason],
    ["source docs", card.sourceDocIds],
    ["version", card.version],
    ["Q&A link", card.qna?.url],
    ["Q&A questions", card.qna?.questionsSavedAt ? `${card.qna.questions?.length ?? 0} saved ${card.qna.questionsSavedAt}` : card.qna ? "room open" : undefined],
  ]);
  for (const link of card.cardLinks || []) {
    io.print(`link: ${link.name || link.label} = ${link.url || "(not filled)"}`);
  }
  for (const invite of card.calendarInvites || []) {
    io.print(`invite: ${invite.eventId} on ${calendarLabel(invite.calendar)}${invite.label ? ` [${invite.label}]` : ""}${invite.staleAt ? " STALE (gone in Google; unlink with: dataops cards invite remove " + card.id + " " + invite.eventId + ")" : ""}${invite.url ? ` ${invite.url}` : ""}`);
  }
  for (const ref of card.linkedFrom || []) {
    io.print(`linked from: ${ref.cardTitle} - ${ref.taskDescription} [${ref.taskStatus}] ${portalUrl(api, ref.url)}`);
  }
  for (const task of result.tasks) {
    if (task.linkedCard) io.print(`task link: ${task.description} -> ${linkedCardLabel(task.linkedCard)} ${portalUrl(api, task.linkedCard.url)}`);
  }
  const legacyPodcastTemplates = new Set(["podcast-episode-brief", "podcast-guest-research", "podcast-run-sheet"]);
  for (const doc of card.sponsorDocs || []) {
    if (legacyPodcastTemplates.has(doc.template)) continue;
    const edited = doc.lastEditedAt ? `, last edited ${doc.lastEditedAt} by ${doc.lastEditedBy || "staff"}` : "";
    const kind = ["podcast", "webinar", "workshop"].includes(doc.template) ? "guest doc" : "sponsor doc";
    io.print(`${kind}: ${doc.id} [${doc.status}] (${doc.template}${edited})`);
  }
  io.print("");
  table(
    io,
    [...result.tasks].sort((a, b) => String(a.date).localeCompare(String(b.date))),
    [
      ["TASK", (task) => task.id],
      ["STATUS", (task) => task.status],
      ["DUE", (task) => task.date],
      ["DESCRIPTION", (task) => task.description],
      ["LINKED CARD", (task) => linkedCardLabel(task.linkedCard)],
    ],
    "No Tasks.",
  );
  io.print("");
  io.print(`Docs for this Card: dataops kb related ${card.id}`);
  return result;
}

export async function create(args, io) {
  const api = apiFor(args);
  const body = {};
  const guestEmail = optionalString(args, "guestEmail")?.trim();
  if (guestEmail !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestEmail)) {
    throw new UsageError('--guest-email must be a valid email address.');
  }
  const guestPersonId = optionalString(args, "guestPerson");
  const guestContactId = optionalString(args, "guestContact");
  const hasGuest = Boolean(guestEmail || guestPersonId || guestContactId || optionalString(args, "guestName"));
  const date = hasGuest ? optionalString(args, "date") : required(args, "date", "date");
  if (guestPersonId) body.guestPersonId = guestPersonId;
  if (guestContactId) body.guestContactId = guestContactId;
  if (date !== undefined) body.anchorDate = isoDate(date, "date");
  if (hasGuest) {
    if (guestEmail) body.guestEmail = guestEmail.toLowerCase();
    body.creationKey = optionalString(args, "key") || randomUUID();
  } else if (args.key !== undefined) body.creationKey = optionalString(args, "key");
  for (const field of ["guestName", "topic"]) {
    const value = optionalString(args, field);
    if (value !== undefined) body[field] = value.trim();
  }
  if (args.skipEmail !== undefined) {
    if (![true, false, "true", "false"].includes(args.skipEmail)) {
      throw new UsageError('--skip-email is a boolean flag.');
    }
    body.skipEmail = args.skipEmail === true || args.skipEmail === "true";
  }
  const time = optionalString(args, "time");
  if (time !== undefined) {
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new UsageError('--time must be HH:MM.');
    body.time = time;
  }
  for (const [flag, field] of [["timeZone", "timeZone"], ["guestTimeZone", "guestTimezone"]]) {
    const zone = optionalString(args, flag);
    if (zone !== undefined) {
      try { new Intl.DateTimeFormat("en", { timeZone: zone }).format(); } catch { throw new UsageError(`--${flag === "timeZone" ? "time-zone" : "guest-time-zone"} must be an IANA time zone.`); }
      body[field] = zone;
    }
  }
  const window = optionalString(args, "window");
  if (window !== undefined) body.window = window;
  if (args.agreedFrom !== undefined) body.agreedFrom = isoDate(args.agreedFrom, 'agreed-from');
  if (args.agreedTo !== undefined) body.agreedTo = isoDate(args.agreedTo, 'agreed-to');
  const endDate = optionalString(args, "endDate");
  if (endDate !== undefined) body.endDate = isoDate(endDate, "end-date");
  const title = optionalString(args, "title");
  if (title !== undefined) body.title = title;
  const courseSession = optionalString(args, "courseSession");
  if (courseSession !== undefined) body.courseSession = courseSession;
  // Every Card is instantiated from a Template.
  body.templateId = (await findTemplate(api, required(args, "template", "template"))).id;
  if (args.optionalGroups !== undefined) body.optionalGroups = csv(args.optionalGroups);
  if (args.count !== undefined) body.counts = parseCounts(args.count);
  const deal = optionalString(args, "deal");
  if (deal !== undefined) body.dealId = deal;
  if (args.dryRun) body.dryRun = true;
  const stage = optionalString(args, "stage");
  if (stage !== undefined) body.stage = stage;
  const description = optionalString(args, "description");
  if (description !== undefined) body.description = description;
  const owner = optionalString(args, "owner");
  if (owner !== undefined) body.ownerId = owner;
  if (args.tags !== undefined) body.tags = csv(args.tags);
  if (args.sponsored !== undefined) {
    if (![true, false, "true", "false"].includes(args.sponsored)) {
      throw new UsageError("--sponsored is a boolean flag.");
    }
    body.sponsored = args.sponsored === true || args.sponsored === "true";
  }
  if (hasGuest && body.anchorDate && !body.time) await confirmGuestDay(args, io, body);
  const result = await api.post("/api/cards", body);
  if (args.json) return result;
  if (result.dryRun) {
    io.print(`Dry run: would create Card "${result.card.title}" with ${result.tasks.length} Tasks${result.card.dealId ? ` for deal ${result.card.dealId}` : ""}; nothing was written.`);
    const excluded = result.card.excludedTemplateTasks;
    if (excluded?.refs?.length) io.print(`Left out: ${excluded.refs.join(", ")} (${excluded.reason})`);
    const refOf = new Map(result.tasks.map((task) => [task.id, task.ref]));
    for (const task of result.tasks) {
      io.print(`  ${task.date}  ${task.ref}  ${task.description}${task.dependsOn?.length ? `  [after: ${task.dependsOn.map((id) => refOf.get(id) || id).join(", ")}]` : ""}`);
    }
    return result;
  }
  io.print(`Created Card ${result.card.id} - ${result.card.title} (${result.tasks?.length ?? 0} Tasks).`);
  const intake = result.card.guestIntake;
  if (intake) io.print(`Invitation: ${intake.status === "sent" && !intake.messageId ? "preparing" : intake.status}${intake.recipient ? ` to ${intake.recipient}` : ""}${intake.taskId ? ` (Task ${intake.taskId})` : ""}.`);
  for (const task of result.tasks || []) io.print(`  ${task.id}  ${task.date}  ${task.description}`);
  for (const slot of result.eventSlots || []) {
    if (slot.outcome === "created") io.print(`Event Card ${slot.cardId} - ${slot.cardTitle} (date TBD; set it with: dataops cards time ${slot.cardId} --at "YYYY-MM-DD HH:MM")`);
  }
  if (result.eventSlotsError) io.print(`Event Cards incomplete: ${result.eventSlotsError}`);
  return result;
}

/** Confirm-first assignment: show what the day holds and refuse a day without a free window unless the caller confirms it fits. */
async function confirmGuestDay(args, io, body) {
  const window = body.window === "evening" || body.window === "midday" ? body.window : "any";
  const dayArgs = { ...args, _: [body.anchorDate], date: body.anchorDate, window, json: true, duration: undefined };
  const day = await calendarDay(dayArgs, { print() {} });
  const { midday, evening, blockers } = day.slots;
  const fits = window === "midday" ? midday.available : window === "evening" ? evening.available : midday.available || evening.available;
  const summary = [`${body.anchorDate} (${window}): midday ${midday.available ? "free" : "busy"}, evening ${evening.available ? "free" : "busy"}${blockers.length ? `, all-day: ${blockers.join(" · ")}` : ""}`,
    ...(day.timeline || []).map((item) => `  ${item.time}  ${item.title} [${item.tag}]`)].join("\n");
  if (!fits && !isTrue(args.allowBusyDay)) {
    throw new UsageError(`The day does not fit this guest event:
${summary}
Pick a free day (dataops calendar next-free-day or dataops calendar slots), or pass --allow-busy-day to override.`);
  }
  if (!isTrue(args.confirmDay)) {
    throw new UsageError(`Confirm the day first; this is what ${body.anchorDate} holds:
${summary}
Re-run with --confirm-day to assign it.`);
  }
  if (!args.json) io.print(`Day confirmed:
${summary}`);
}
const isTrue = (value) => value === true || value === "true";

async function write(args, io, id, change, verb) {
  const api = apiFor(args);
  const { card } = await api.get(`/api/cards/${enc(id)}`);
  const expectedVersion = integer(args.expectedVersion, "expected-version") ?? card.version;
  const body = typeof change === "function" ? change(card) : change;
  const result = await api.put(`/api/cards/${enc(id)}`, { ...body, expectedVersion });
  if (args.json) return result;
  io.print(`${verb} ${result.card.id} - ${result.card.title} [${result.card.stage}].`);
  if (result.movedTasks) io.print(`${result.movedTasks} open Task(s) moved with the new Card date.`);
  return result;
}

/** `workshops=3,speakers=2` as `{ workshops: 3, speakers: 2 }`. */
export function parseCounts(value) {
  const counts = {};
  for (const entry of csv(value)) {
    const match = /^([a-z0-9][a-z0-9-]*)=(\d+)$/.exec(entry);
    if (!match) throw new UsageError(`--count takes FIELD=N pairs, e.g. --count workshops=3 (got "${entry}").`);
    counts[match[1]] = Number(match[2]);
  }
  if (!Object.keys(counts).length) throw new UsageError("--count needs at least one FIELD=N pair.");
  return counts;
}

export async function update(args, io) {
  const id = positional(args, 0, "dataops cards update <card-id> [--title T] ...");
  if (args.count !== undefined) {
    const other = ["title", "description", "date", "endDate", "eventTime", "duration", "tz", "owner", "tags", "weeklyNewsletterExclusion"].find((flag) => args[flag] !== undefined);
    if (other) throw new UsageError(`--count is a reviewed change of its own; run --${other} separately.`);
    return templateUpdate(args, io);
  }
  const body = {};
  for (const [flag, key] of [["title", "title"], ["description", "description"]]) {
    const value = optionalString(args, flag);
    if (value !== undefined) body[key] = value;
  }
  const date = optionalString(args, "date");
  if (date !== undefined) body.anchorDate = date === "none" ? null : isoDate(date, "date");
  const endDate = optionalString(args, "endDate");
  if (endDate !== undefined) body.endDate = isoDate(endDate, "end-date");
  const eventTime = optionalString(args, "eventTime");
  if (eventTime !== undefined) {
    if (eventTime === "none") {
      if (args.duration !== undefined || args.tz !== undefined) {
        throw new UsageError("--duration and --tz cannot be used with --event-time none.");
      }
      body.eventTime = null;
    } else {
      body.eventTime = {
        at: eventTime,
        ...(args.duration !== undefined ? { duration: integer(args.duration, "duration") } : {}),
        ...(args.tz !== undefined ? { tz: optionalString(args, "tz") } : {}),
      };
    }
  } else if (args.duration !== undefined || args.tz !== undefined) {
    throw new UsageError("--duration and --tz require --event-time.");
  }
  const owner = optionalString(args, "owner");
  if (owner !== undefined) body.ownerId = owner === "none" ? null : owner;
  if (args.tags !== undefined) body.tags = csv(args.tags);
  if (args.people !== undefined) body.people = args.people === "none" ? [] : csv(args.people);
  const weeklyExclusion = optionalString(args, "weeklyNewsletterExclusion");
  if (weeklyExclusion !== undefined) body.weeklyNewsletterExclusionReason = weeklyExclusion === "none" ? null : weeklyExclusion;
  if (args.sponsored !== undefined) {
    if (![true, false, "true", "false"].includes(args.sponsored)) {
      throw new UsageError("--sponsored is a boolean flag.");
    }
    body.sponsored = args.sponsored === true || args.sponsored === "true";
  }
  if (!Object.keys(body).length) throw new UsageError("Nothing to change. See `dataops cards --help`.");
  return write(args, io, id, body, "Updated");
}

export async function stage(args, io) {
  const id = positional(args, 0, "dataops cards stage <card-id> <stage>");
  const value = positional(args, 1, `dataops cards stage <card-id> <${STAGES.join("|")}>`);
  if (!STAGES.includes(value)) throw new UsageError(`Stage must be one of: ${STAGES.join(", ")}.`);
  return write(args, io, id, { stage: value }, "Moved");
}

export async function link(args, io) {
  const usage = "dataops cards link <card-id> <link-name> <url> [--add]\n  dataops cards link <card-id> <link-name> --remove";
  const id = positional(args, 0, usage);
  const name = positional(args, 1, usage);
  const api = apiFor(args);
  const { card } = await api.get(`/api/cards/${enc(id)}`);
  const links = Array.isArray(card.cardLinks) ? card.cardLinks : [];
  // Bind the replacement array to the version it was derived from.
  const pinnedArgs = { ...args, expectedVersion: args.expectedVersion ?? card.version };
  if (args.remove) {
    if (args._?.[2] !== undefined) throw new UsageError("Do not pass a URL with --remove.");
    if (!links.some((item) => (item.name || item.label) === name)) {
      throw new UsageError(`Card has no link named "${name}".`);
    }
    return write(pinnedArgs, io, id, {
      cardLinks: links.filter((item) => (item.name || item.label) !== name),
    }, `Removed "${name}" from`);
  }
  const url = positional(args, 2, usage);
  if (links.some((item) => (item.name || item.label) === name)) {
    return write(pinnedArgs, io, id, {
      cardLinks: links.map((item) => ((item.name || item.label) === name ? { ...item, url } : item)),
    }, `Saved "${name}" on`);
  }
  // A link the Card's Template defines today (e.g. "Meetup Global") but the
  // Card predates is added to the Card.
  const template = card.templateId ? await api.get(`/api/templates/${enc(card.templateId)}`).catch(() => null) : null;
  const defined = (template?.template || template)?.cardLinkDefinitions || [];
  if (!args.add && !defined.some((definition) => definition.name === name)) {
    const known = [...new Set([...links.map((item) => item.name || item.label), ...defined.map((definition) => definition.name)])].join(", ") || "none";
    throw new UsageError(`Card has no link named "${name}". Known links: ${known}. Use --add to create a custom named link.`);
  }
  return write(pinnedArgs, io, id, { cardLinks: [...links, { name, url }] }, `Saved "${name}" on`);
}

async function parkResume(args, io, verb) {
  const id = positional(args, 0, `dataops cards ${verb} <card-id>`);
  const api = apiFor(args);
  const { card } = await api.get(`/api/cards/${enc(id)}`);
  const expectedVersion = integer(args.expectedVersion, "expected-version") ?? card.version;
  const result = await api.post(`/api/cards/${enc(id)}/${verb}`, { expectedVersion });
  if (args.json) return result;
  const label = { park: "Parked", resume: "Resumed", archive: "Archived", unarchive: "Unarchived" }[verb] || verb;
  io.print(`${label} ${result.card.id} - ${result.card.title}.`);
  return result;
}

export const park = (args, io) => parkResume(args, io, "park");
export const resume = (args, io) => parkResume(args, io, "resume");
export const archive = (args, io) => parkResume(args, io, "archive");
export const unarchive = (args, io) => parkResume(args, io, "unarchive");

export async function remove(args, io) {
  const id = positional(args, 0, "dataops cards delete <card-id> --yes");
  const api = apiFor(args);
  const { card } = await api.get(`/api/cards/${enc(id)}`);
  const taskCount = Number(card.taskCount || 0);
  if (!args.yes) {
    throw new UsageError(
      `This deletes Card "${card.title || id}" and its ${taskCount} Task${taskCount === 1 ? "" : "s"}. `
      + `Re-run with --yes to confirm: dataops cards delete ${id} --yes`,
    );
  }
  const expectedVersion = integer(args.expectedVersion, "expected-version") ?? card.version;
  const result = await api.delete(`/api/cards/${enc(id)}`, { expectedVersion });
  if (args.json) return result;
  const deleted = result.deleted || {};
  const removedTasks = (deleted.deletedTaskIds || []).length;
  io.print(`Deleted ${id} - ${deleted.title || card.title || ""} and ${removedTasks} Task${removedTasks === 1 ? "" : "s"}.`);
  return result;
}

export async function templateUpdate(args, io) {
  const id = positional(args, 0, "dataops cards template-update <card-id> [--apply]");
  const api = apiFor(args);
  const optionalGroups = args.optionalGroups === undefined ? undefined
    : args.optionalGroups === "none" ? [] : csv(args.optionalGroups);
  const counts = args.count === undefined ? undefined : parseCounts(args.count);
  const target = {
    ...(optionalGroups === undefined ? {} : { optionalGroups }),
    ...(counts === undefined ? {} : { counts }),
  };
  const { preview } = Object.keys(target).length === 0
    ? await api.get(`/api/cards/${enc(id)}/template-update`)
    : await api.post(`/api/cards/${enc(id)}/template-update`, { previewOnly: true, ...target });
  if (!args.apply) {
    if (args.json) return { preview };
    if (counts) printCountPreview(io, preview);
    else io.print(JSON.stringify(preview, null, 2));
    io.print("");
    const flags = [
      optionalGroups === undefined ? "" : ` --optional-groups ${optionalGroups.join(",") || "none"}`,
      counts === undefined ? "" : ` --count ${Object.entries(counts).map(([field, n]) => `${field}=${n}`).join(",")}`,
    ].join("");
    io.print(`Apply with: dataops cards ${counts ? "update" : "template-update"} ${id}${flags} --apply`);
    return { preview };
  }
  const result = await api.post(`/api/cards/${enc(id)}/template-update`, { previewToken: preview.previewToken, ...target });
  if (args.json) return result;
  const removed = preview.counts?.removed || 0;
  const added = preview.counts?.added || 0;
  io.print(counts
    ? `Applied to ${id}: ${added} Task(s) added, ${removed} removed.`
    : `Applied the Template update to ${id}.`);
  return result;
}

/**
 * The Templates page's batch review, read-only: preview a Template update
 * for 1-25 Cards at once. Applying stays per Card (`template-update --apply`).
 */
export async function templateUpdatesPreview(args, io) {
  const cardIds = args._.map((id) => String(id).trim());
  if (!cardIds.length || cardIds.length > 25 || cardIds.some((id) => !id) || new Set(cardIds).size !== cardIds.length)
    throw new UsageError("Usage: dataops cards template-updates-preview <card-id>... [--json]  (1-25 unique Card ids)");
  const result = await apiFor(args).post("/api/cards/template-updates/preview", { cardIds });
  if (args.json) return result;
  const results = result.results || [];
  const changes = (preview) => {
    const counts = preview?.counts || {};
    const parts = [
      ["cardFields", "card field"],
      ["added", "added"],
      ["updated", "updated"],
      ["skipped", "skipped"],
      ["removed", "removed"],
      ["reordered", "reordered"],
    ].filter(([field]) => counts[field]).map(([field, label]) => `${counts[field]} ${label}`);
    return parts.join(", ") || "no changes";
  };
  table(io, results, [
    ["CARD", (entry) => entry.cardId],
    ["STATUS", (entry) => entry.status],
    ["STATE", (entry) => entry.preview?.state || ""],
    ["TEMPLATE", (entry) => entry.preview ? `${entry.preview.templateId} v${entry.preview.sourceTemplateVersion} -> v${entry.preview.targetTemplateVersion}` : ""],
    ["CHANGES", (entry) => entry.status === "ready" ? changes(entry.preview) : (entry.error || entry.code || "failed")],
  ], "No Cards previewed.");
  const ready = results.filter((entry) => entry.status === "ready");
  const current = ready.filter((entry) => entry.preview?.state === "current").length;
  const failed = results.length - ready.length;
  io.print(`${ready.length} previewed: ${current} current, ${ready.length - current} can update${failed ? `, ${failed} failed` : ""}. Nothing was applied; apply one Card with: dataops cards template-update <card-id> --apply`);
  return result;
}

/** A count change preview as the operator reads it: what is added, removed and kept. */
function printCountPreview(io, preview) {
  const labels = new Map((preview.countFields || []).map((field) => [field.id, field.label]));
  for (const [field, target] of Object.entries(preview.targetCounts || {})) {
    const current = preview.currentCounts?.[field];
    io.print(`${labels.get(field) || field}: ${current} -> ${target}`);
  }
  const of = (action) => (preview.taskChanges || []).filter((change) => change.action === action);
  for (const change of of("add")) io.print(`  add     ${change.targetLabel}`);
  for (const change of of("remove")) io.print(`  remove  ${change.currentLabel} (${change.taskId})`);
  const other = (preview.taskChanges || []).filter((change) => !["add", "remove"].includes(change.action));
  if (other.length) io.print(`  ${other.length} other Template change(s) apply too; see --json.`);
  if (!of("add").length && !of("remove").length) io.print("  No Tasks are added or removed.");
}

export async function invite(args, io) {
  const usage = "dataops cards invite add <card-id> <event-id> --calendar CAL [--label LABEL]\n"
    + "  dataops cards invite guests <card-id> --guests EMAIL,EMAIL [--dry-run]\n"
    + "  dataops cards invite list <card-id>\n"
    + "  dataops cards invite remove <card-id> <event-id> [--calendar CAL] [--delete-event]";
  const action = positional(args, 0, usage);
  if (action === "guests") {
    const id = positional(args, 1, usage);
    const guestEmails = csv(required(args, "guests", "guests"));
    const dryRun = flag(args, "dryRun");
    const result = await apiFor(args).patch(`/api/cards/${enc(id)}/calendar-invites`, { guestEmails, ...(dryRun ? { dryRun: true } : {}) });
    if (args.json) return result;
    if (result.viaCalendarOnlyInvitation) printCalendarOnly(result, io);
    else if (result.dryRun) io.print(`Dry run: would add ${result.guests.join(", ")} to private invite ${result.eventId}; nothing changed.`);
    else io.print(`Added ${result.added.length} guest(s) to private invite ${result.eventId}; existing attendees and event details retained.`);
    return result;
  }
  if (action === "add") {
    const id = positional(args, 1, usage);
    const eventId = positional(args, 2, usage);
    const calendar = required(args, "calendar", "calendar");
    const label = optionalString(args, "label");
    const result = await apiFor(args).post(`/api/cards/${enc(id)}/calendar-invites`, {
      eventId, calendar, ...(label ? { label } : {}),
    });
    if (!args.json) {
      io.print(`Linked existing invite ${eventId} on ${calendarLabel(calendar)} to Card ${id} (the Google event was untouched).`);
      if (result.taskClosure?.message) io.print(`taskClosure (${result.taskClosure.outcome}): ${result.taskClosure.message}`);
    }
    return result;
  }
  if (action === "remove") {
    const id = positional(args, 1, usage);
    const eventId = positional(args, 2, usage);
    const calendar = optionalString(args, "calendar");
    const deleteEvent = args.deleteEvent === true;
    const result = await apiFor(args).delete(`/api/cards/${enc(id)}/calendar-invites`, { eventId, ...(calendar ? { calendar } : {}), ...(deleteEvent ? { deleteEvent } : {}) });
    if (args.json) return result;
    for (const removed of result.removed || []) {
      io.print(`Unlinked invite ${removed.eventId} on ${calendarLabel(removed.calendar)} from Card ${id} (${deleteEvent ? "the Google event was deleted without notifying guests" : "the Google event is untouched"}).`);
    }
    return result;
  }
  if (action === "list") {
    const id = positional(args, 1, usage);
    const api = apiFor(args);
    const result = await api.get(`/api/cards/${enc(id)}/calendar-invites`, { query: { verify: "1" } });
    const invites = Array.isArray(result?.invites) ? result.invites : [];
    if (args.json) return { invites, ...(result?.check ? { check: result.check } : {}) };
    table(
      io,
      invites,
      [
        ["EVENT ID", (invite) => invite.eventId],
        ["CALENDAR", (invite) => calendarLabel(invite.calendar)],
        ["STATE", (invite) => (invite.staleAt ? `stale (gone in Google ${invite.staleAt.slice(0, 10)})` : "live")],
        ["LABEL", (invite) => invite.label || ""],
      ],
      "No calendar invites linked.",
    );
    if (result?.check?.state === "deferred") io.print(`Not checked in Google: ${result.check.reason}`);
    return { invites };
  }
  throw new UsageError(`Unknown invite action: ${action}. ${usage}`);
}

export async function eventSlots(args, io) {
  const id = positional(args, 0, "dataops cards event-slots <card-id> [--apply]");
  const api = apiFor(args);
  const route = `/api/cards/${enc(id)}/event-slots`;
  const result = args.apply ? await api.post(route, {}) : await api.get(route);
  if (args.json) return result;
  const slots = result.eventSlots || [];
  table(
    io,
    slots,
    [
      ["SLOT", (slot) => slot.slot],
      ["TASK", (slot) => slot.taskId],
      ["STATUS", (slot) => slot.taskStatus],
      ["OUTCOME", (slot) => slot.outcome],
      ["EVENT CARD", (slot) => [slot.cardId, slot.cardTitle].filter(Boolean).join(" ")],
    ],
    "This Card has no event slots.",
  );
  if (!args.apply && slots.some((slot) => slot.outcome === "planned")) io.print("Preview only: --apply creates and links the planned event Cards.");
  if (slots.some((slot) => slot.outcome === "closed-without-card")) {
    io.print("closed-without-card: the Task was closed before event Cards existed; reopen it to give the event its Card.");
  }
  return result;
}

export async function time(args, io) {
  const id = positional(args, 0);
  if (!id) throw new UsageError('A Card id is required');
  const at = required(args, 'at', 'at');
  const body = { at };
  if (args.duration !== undefined) body.duration = integer(args.duration, 'duration');
  if (args.tz !== undefined) body.tz = optionalString(args, 'tz');
  if (args.guests !== undefined) body.guestEmails = csv(args.guests);
  // Same explicit override as cards create: only the flag books over owner calendar conflicts.
  if (flag(args, 'allowBusyDay')) body.allowBusyDay = true;
  // Scoped legacy migration: only the flag replaces the shared Zoom room in place at the same time.
  if (flag(args, 'dedicatedZoom')) body.dedicatedZoom = true;
  const result = await apiFor(args).post(`/api/cards/${enc(id)}/time`, body);
  if (!args.json) {
    const when = result.card.eventTime || result.event;
    if (when) io.print(`Event: ${when.startIso} .. ${when.endIso}${when.timeZone ? ` (${when.timeZone})` : ''}`);
    if (result.card.anchorDate) io.print(`Card date: ${result.card.anchorDate}${result.movedTasks ? ` (${result.movedTasks} open Tasks re-dated)` : ''}`);
    if (result.rescheduleTaskId) io.print(`Reschedule checklist Task: ${result.rescheduleTaskId}`);
    for (const invite of result.card.calendarInvites || []) {
      const kind = String(invite.calendar).endsWith('@group.calendar.google.com') ? 'public entry' : 'invite';
      io.print(`${kind}: ${invite.eventId} on ${calendarLabel(invite.calendar)}${invite.staleAt ? ' STALE (gone in Google)' : ''} ${invite.url || ''}`);
    }
    for (const flag of result.overlapFlags || []) {
      io.print(`Overlap: ${flag.label || flag.kind}`);
    }
    if (result.overlapOwnerUnavailable) {
      io.print(`Overlap check incomplete: ${result.overlapOwnerUnavailable}; check the personal calendar before confirming.`);
    }
    if (result.taskClosure?.message) io.print(`taskClosure (${result.taskClosure.outcome}): ${result.taskClosure.message}`);
  }
  return result;
}

/** --date/--time re-point a failed invitation that has no event yet, so a rejected slot is not replayed. */
function retryTarget(args) {
  const body = {};
  if (args.date !== undefined) body.date = isoDate(optionalString(args, "date"), "date");
  if (args.time !== undefined) {
    const time = optionalString(args, "time");
    if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new UsageError("--time must be HH:MM.");
    body.time = time;
  }
  if (body.time && !body.date) throw new UsageError("--time requires --date.");
  return body;
}

export async function invitation(args, io) {
  const id = positional(args, 0, "dataops cards invitation <card-id> [--preview | --send | --send-calendar [--guests EMAIL,EMAIL] [--dry-run] | --retry-pre-send]");
  const modes = ["preview", "send", "sendCalendar", "retryPreSend"].filter(flag => args[flag] !== undefined && args[flag] !== false && args[flag] !== "false");
  if (modes.length > 1) throw new UsageError("Choose only one of --preview, --send, --send-calendar or --retry-pre-send.");
  for (const flag of modes) if (args[flag] !== true && args[flag] !== "true") throw new UsageError("Invitation action options are boolean flags.");
  if (!modes.includes("sendCalendar") && (args.dryRun !== undefined || args.guests !== undefined)) throw new UsageError("--dry-run and --guests apply only to --send-calendar.");
  const api = apiFor(args);
  const route = `/api/cards/${enc(id)}/guest-intake`;
  const scheduling = {};
  for (const flag of ['agreedFrom', 'agreedTo']) if (args[flag] !== undefined) scheduling[flag] = isoDate(args[flag], flag);
  if (Object.keys(scheduling).length && !modes.some(mode => mode === 'send' || mode === 'retryPreSend')) throw new UsageError('Agreement dates require --send or --retry-pre-send.');
  if (modes.includes("sendCalendar")) {
    const dryRun = flag(args, "dryRun");
    const result = await api.post(`${route}/send-calendar`, { ...(dryRun ? { dryRun: true } : {}), ...(args.guests !== undefined ? { guestEmails: csv(args.guests) } : {}) });
    if (!args.json) printCalendarOnly(result, io);
    return result;
  }
  const result = args.send === true || args.send === "true" ? await api.post(`${route}/send`, scheduling)
    : args.retryPreSend === true || args.retryPreSend === "true" ? await api.post(`${route}/retry`, { ...retryTarget(args), ...scheduling })
    : await api.get(route, args.preview === true || args.preview === "true" ? { query: { preview: "1" } } : undefined);
  if (args.json) return result;
  const receipt = result.invitation || result.job || result.card?.guestIntake || result;
  const state = receipt.status === "sent" && !receipt.messageId ? "preparing" : receipt.status || "unknown";
  io.print(`First invitation: ${state}`);
  for (const [label, value] of [["Recipient", receipt.recipient || receipt.guestEmail], ["Task", receipt.taskId], ["Gmail message ID", receipt.messageId], ["Sent at", receipt.sentAt], ["Error", receipt.error]]) {
    if (value) io.print(`${label}: ${value}`);
  }
  const preview = result.email || (typeof result.preview === "object" ? result.preview : undefined);
  if (preview?.subject && typeof preview.body === "string") {
    io.print(`Subject: ${preview.subject}`);
    io.print("");
    io.print(preview.body);
  } else if (modes.includes("preview")) io.print(JSON.stringify(preview || result, null, 2));
  return result;
}

/** The host's private calendar copy of the Card's event, with its Q&A links; --apply brings it up to date. */
export async function hostCopy(args, io) {
  const id = positional(args, 0, "dataops cards host-copy <card-id> [--apply]");
  const apply = flag(args, "apply");
  const route = `/api/cards/${enc(id)}/host-copy`;
  const result = apply ? await apiFor(args).post(route, {}) : await apiFor(args).get(route);
  if (!args.json) {
    if (result.state === "skipped") io.print(`Host copy: skipped (${result.reason})`);
    else if (result.state === "deferred") io.print(`Host copy: deferred (${result.eventId || "no entry"}: ${result.reason})`);
    else if (result.state === "removal") io.print(`Host copy: ${apply ? "private entry removed" : "private entry to remove (nothing written)"}: ${result.eventId}`);
    else {
      // An invitation its guests read too gets a private entry beside it, never the lines on itself.
      const entry = result.where === "entry";
      const what = entry ? "host entry" : "host copy";
      const head = result.state === "synced"
        ? `${what} ${result.changed ? (entry ? "written" : "rewritten") : "already up to date"}: ${result.eventId}`
        : entry && !result.eventId ? "host entry to create (nothing written)"
          : `${what} ${result.state === "planned" ? "would change" : "is up to date"} (nothing written): ${result.eventId}`;
      io.print(head);
      for (const [label, url] of [["Q&A", result.links?.url], ["Q&A host view", result.links?.hostViewUrl], ["Q&A presentation", result.links?.presentUrl]]) {
        if (url) io.print(`${label}: ${url}`);
      }
      for (const line of String(result.description || "").split("\n")) io.print(`  ${line}`);
    }
  }
  return result;
}

function flag(args, name) {
  const value = args[name];
  if (value === undefined || value === false || value === "false") return false;
  if (value === true || value === "true") return true;
  throw new UsageError(`--${name.replace(/[A-Z]/g, c => `-${c.toLowerCase()}`)} is a boolean flag.`);
}

function printCalendarOnly(result, io) {
  const head = result.dryRun ? "Dry run (nothing sent): would send" : result.sent ? "Sent" : "Already sent";
  io.print(`${head} the [Proposed] calendar invitation only; first-contact email: not sent.`);
  io.print(`Event: ${result.eventId || result.holdId} on ${result.calendar} at ${result.startIso}`);
  io.print(`Guests: ${result.guests.join(", ")}`);
  io.print(`Attendees${result.dryRun ? " (planned)" : ""}: ${result.attendees.join(", ")}`);
  if (result.location) io.print(`Location: ${result.location}`);
  if (!result.dryRun) io.print("The first-contact email is now blocked for this Card (dataops cards invitation --send refuses).");
}

/** Re-date open Template Tasks to anchorDate + templateOffsetDays without touching any calendar hold. */
export async function redateTasks(args, io) {
  const id = positional(args, 0, "dataops cards redate-tasks <card-id> [--apply]");
  const api = apiFor(args);
  const route = `/api/cards/${enc(id)}/redate-tasks`;
  const result = args.apply ? await api.post(route, { dryRun: false }) : await api.get(route);
  if (args.json) return result;
  const changes = result.changes || [];
  if (!changes.length) {
    io.print(`No open Template Tasks need re-dating on ${id} (anchorDate ${result.anchorDate || "unset"}).`);
    return result;
  }
  io.print(`${args.apply ? "Re-dated" : "Preview:"} ${changes.length} open Template Task(s) on ${id} (anchorDate ${result.anchorDate}):`);
  for (const change of changes) {
    io.print(`  ${change.taskId}  [${change.status}]  ${change.from} -> ${change.to}  ${change.description}`);
  }
  if (!args.apply) io.print(`Apply with: dataops cards redate-tasks ${id} --apply`);
  return result;
}

/** Read-only three-formats policy audit: which Cards, Templates and Sponsor Documents deviate. */
export async function formatAudit(args, io) {
  const api = apiFor(args);
  const result = await api.get("/api/cards/format-audit");
  if (args.json) return result;
  table(
    io,
    result.findings || [],
    [
      ["KIND", (f) => f.kind],
      ["ID", (f) => f.id],
      ["STATUS", (f) => f.status],
      ["TEMPLATE", (f) => f.template],
      ["CARD", (f) => f.cardId || ""],
      ["REASON", (f) => f.reason],
      ["EXPECTED", (f) => f.expected],
    ],
    "No deviations: every event Card, Template and Sponsor Document matches the three-formats policy.",
  );
  io.print(`${result.findings?.length ?? 0} finding(s) across ${result.cardsScanned} Cards and ${result.docsScanned} Sponsor Documents.`);
  return result;
}

export const commands = {
  invitation,
  banner,
  public: publicEvent,
  livestream,
  "dedupe-tasks": dedupeTasks,
  "redate-tasks": redateTasks,
  "event-slots": eventSlots,
  "format-audit": formatAudit,
  time,
  "host-copy": hostCopy,
  list,
  show,
  create,
  update,
  stage,
  link,
  invite,
  "sponsor-doc": createSponsorDoc,
  park,
  resume,
  archive,
  unarchive,
  delete: remove,
  "template-update": templateUpdate,
  "template-updates-preview": templateUpdatesPreview,
};

/** Archive duplicate manual work through the ordinary versioned skip action. */
export async function dedupeTasks(args, io) {
  if (Boolean(args.card) === Boolean(args.all)) throw new UsageError('Choose --card ID or --all.');
  if (args.apply && args.dryRun) throw new UsageError('Choose --dry-run or --apply.');
  const api = apiFor(args);
  const cards = [];
  if (args.card) {
    cards.push((await api.get(`/api/cards/${enc(args.card)}`)).card);
  } else {
    let cursor;
    do {
      const page = await api.get('/api/cards', { query: { cursor, limit: 100 } });
      cards.push(...itemsOf(page));
      cursor = page?.cards?.nextCursor;
    } while (cursor);
  }
  const pairs = [];
  const normalize = (task) => String(task.description || '').trim().toLowerCase();
  const open = (task) => task.status === 'todo' || task.status === 'waiting';
  for (const card of cards) {
    const tasks = [];
    let cursor;
    do {
      const page = await api.get('/api/tasks', { query: { cardId: card.id, cursor, limit: 100 } });
      tasks.push(...(page.tasks || []));
      cursor = page.nextCursor;
    } while (cursor);
    for (const extra of tasks.filter((task) => open(task) && !(task.templateId && task.templateTaskRef))) {
      const matches = tasks.filter((task) => open(task) && task.templateId && task.templateTaskRef
        && normalize(task) === normalize(extra));
      // Multiple template owners need an operator decision.
      if (matches.length !== 1) continue;
      const pair = { cardId: card.id, keepId: matches[0].id, extraId: extra.id };
      pairs.push(pair);
      if (args.apply) {
        // Re-read the keeper for each pair: several manual copies can share it.
        let keep = await api.get(`/api/tasks/${enc(pair.keepId)}`);
        if (!open(keep) || normalize(keep) !== normalize(extra) || !keep.templateId || !keep.templateTaskRef) {
          throw new UsageError(`Task ${pair.keepId} changed; run the preview again.`);
        }
        const marker = `Duplicate task ${extra.id}`;
        const copied = [
          ...(extra.notesLog || []).map((note) => `${note.createdAt || ''} ${note.authorId || ''}: ${note.text}`),
          extra.comment,
          extra.link ? `Link: ${extra.link}` : undefined,
        ].filter(Boolean);
        const body = { expectedVersion: keep.version };
        // A marker makes retrying a partially applied pair safe.
        if (copied.length && !(keep.notesLog || []).some((note) => note.text.startsWith(`${marker}\n`))) {
          body.comment = `${marker}\n${[...new Set(copied)].join('\n')}`;
        }
        if (extra.link && !keep.link) body.link = extra.link;
        if (Object.keys(body).length > 1) keep = await api.put(`/api/tasks/${enc(keep.id)}`, body);
        await api.post(`/api/tasks/${enc(extra.id)}/actions/skip`, {
          expectedVersion: extra.version, reason: `duplicate of ${keep.id}`,
        });
      }
    }
  }
  const result = { dryRun: !args.apply, cardsScanned: cards.length, pairs };
  if (!args.json) {
    table(io, pairs, [['CARD', (p) => p.cardId], ['KEEP', (p) => p.keepId], ['EXTRA', (p) => p.extraId]], 'No duplicate open Tasks.');
    io.print(`${args.apply ? 'Skipped' : 'Dry-run:'} ${pairs.length} duplicate pairs across ${cards.length} Cards.`);
  }
  return result;
}

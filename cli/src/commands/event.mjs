import { UsageError } from "../errors.mjs";
import { enc, fields, isoDate, optionalString, positional, table } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Unified event lifecycle (propose, approve, reschedule, update, release, show, retry, poll)";

export const help = `dataops event - unified event lifecycle driven by Card Templates

Every event Card (podcast, webinar, workshop, or any future event type) follows
the same lifecycle:
  propose -> approve -> reschedule (returns to proposed) -> approve -> release

Per-type behaviour (Google Calendar titles, duration, windows, Zoom location,
guest invites, transition emails, and guest calendar-accept auto-approval)
comes from the Card Template's eventPolicy. For a Card without a policy,
provide --date, --time, --duration and --guest-emails explicitly. DataOps
checks availability and saves a Calendar-only blocker policy on that event
using the standard join lead, required attendees and Zoom. No first-contact
email or automatic intake is enabled. Later changes reuse that saved policy.

For an attendee-free reservation with no guest email, use
--no-guest-notifications to suppress invitations and transition emails.
--expires-days N renews the proposal expiry from now (1–365 days).

A Card that already holds its own public event entries (a public DTC events
entry and silent personal copies, made by "cards time" without guests for a
Card with an Event page or a legacy Luma link) can still get its
private invitation: propose keeps those entries live and untouched beside it.
--dry-run plans the transition and prints what it would do, without writing to
the Card, Google Calendar or email.

Usage
  dataops event title-check [<card|hold|episode>] [--title TITLE]
  dataops event approve-title <card|hold|episode> --meaningful --broad --consistent
      --note "Agreed topic and title copies reviewed" --expected-version N
  Title checks allow Draft/TBD planning saves. Topic approval records a review
  of the exact title; it never renames, publishes, emails or sends invitations.
  Calendar approve remains the scheduling action, separate from topic approval.
  Title-dependent Tasks may set validation.titleQuality to "topic-approval"
  or "publication" to require the current review before completion.
  dataops event propose <card|hold|episode> --date YYYY-MM-DD [--time HH:MM | --window NAME]
      [--title T] [--topic TOPIC] [--guest-names "Name, Name"]
      [--guest-emails "a@b.c,d@e.f"] [--document-url URL] [--duration MINUTES] [--time-zone IANA]
      [--no-guest-notifications] [--expires-days N] [--dry-run]
  dataops event approve <card|hold|episode> [--guest-emails "a@b.c"] [--document-url URL]
  dataops event reschedule <card|hold|episode> --date YYYY-MM-DD [--time HH:MM | --window NAME]
      [--title T] [--topic TOPIC] [--guest-names "Name, Name"]
      [--guest-emails "a@b.c,d@e.f"] [--document-url URL] [--duration MINUTES] [--time-zone IANA]
      [--no-guest-notifications] [--expires-days N]
  dataops event update <card|hold|episode> [--title T] [--topic TOPIC]
      [--guest-names "Name, Name"] [--document-url URL]
  dataops event release <card|hold|episode>
  dataops event show <card|hold|episode>
  dataops event retry <card|hold|episode> [--force-email-retry]
  dataops event poll [<card|hold|episode>]
  dataops event withdraw-reschedule <card|hold|episode> --operation-key KEY
      --expected-version N --expected-generation G --expected-identity-generation I
      --reason "why" [--dry-run]
  dataops event reconcile-card <cardId> [--title T] [--topic TOPIC]
      [--guest-names "Name, Name"] [--document-url URL] [--reason "why"]
      [--apply --expected-card-version N [--expected-episode-version N]] [--dry-run]

A reschedule to the slot an approved event already holds is a no-op. A record
left proposed by such a reschedule before that fix can be returned to its
approval with withdraw-reschedule: it checks the exact version, generation,
identity, that the pending operation left no Google or email receipt, that the
live Google invitation is still the approved one (read-only) and that no guest
declined, then restores the approval in one DynamoDB transaction and skips the
unneeded reschedule checklist Task. It never writes Google Calendar or email.
Run with --dry-run first to see every check.
`;

function resolveTarget(args, usage) {
  const id =
    args._[0] ||
    optionalString(args, "card") ||
    optionalString(args, "cardId") ||
    optionalString(args, "hold") ||
    optionalString(args, "holdId") ||
    optionalString(args, "episode") ||
    optionalString(args, "episodeId") ||
    optionalString(args, "id");
  if (!id) throw new UsageError(`Usage: ${usage}`);
  return String(id).trim();
}

function parseGuestEmailsFlag(args) {
  const raw =
    optionalString(args, "guestEmails") ??
    optionalString(args, "guest-emails") ??
    optionalString(args, "guestEmail") ??
    optionalString(args, "guest-email") ??
    optionalString(args, "guestRef") ??
    optionalString(args, "guest-ref");
  if (raw === undefined) return undefined;
  return String(raw)
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);
}

export function holdReservationOptions(args) {
  const payload = {};
  if (args.noGuestNotifications !== undefined) {
    if (args.noGuestNotifications !== true) throw new UsageError('--no-guest-notifications is a boolean flag.');
    payload.suppressGuestNotifications = true;
  }
  if (args.expiresDays !== undefined) {
    const days = Number(args.expiresDays);
    if (typeof args.expiresDays === 'boolean' || !Number.isInteger(days) || days < 1 || days > 365) {
      throw new UsageError('--expires-days must be an integer from 1 to 365.');
    }
    payload.expiresDays = days;
  }
  return payload;
}

function buildTransitionPayload(args, { requireDate = false } = {}) {
  const dateRaw = optionalString(args, "date");
  if (requireDate && !dateRaw) {
    throw new UsageError("--date YYYY-MM-DD is required.");
  }
  const date = dateRaw ? isoDate(dateRaw, "date") : undefined;
  const time = optionalString(args, "time");
  const window = optionalString(args, "window");
  if (time !== undefined && window !== undefined) {
    throw new UsageError("Pass either --time HH:MM or --window NAME, not both.");
  }
  if (time !== undefined && !/^([01]\d|2[0-3]):([0-5]\d)$/.test(time)) {
    throw new UsageError("--time must be HH:MM (24h).");
  }
  const duration = args.duration === undefined ? undefined : Number(args.duration);
  if (duration !== undefined && (typeof args.duration === 'boolean' || !Number.isInteger(duration) || duration < 1 || duration > 1440)) throw new UsageError('--duration must be a positive number of minutes (at most 1440).');
  const timeZone = optionalString(args, 'timeZone');
  if (timeZone) { try { new Intl.DateTimeFormat('en', { timeZone }); } catch { throw new UsageError('--time-zone must be an IANA time zone.'); } }
  const title = optionalString(args, "title");
  const topic = optionalString(args, "topic");
  const guestNames = optionalString(args, "guestNames") ?? optionalString(args, "guest-names");
  const guestEmails = parseGuestEmailsFlag(args);
  const documentUrl = optionalString(args, "documentUrl") ?? optionalString(args, "document-url");
  const operationKey = optionalString(args, "operationKey") ?? optionalString(args, "operation-key");
  if (args.dryRun !== undefined && args.dryRun !== true) throw new UsageError("--dry-run is a boolean flag.");

  return {
    ...holdReservationOptions(args),
    ...(args.dryRun === true ? { dryRun: true } : {}),
    ...(duration !== undefined ? { durationMinutes: duration } : {}),
    ...(timeZone ? { timeZone } : {}),
    ...(date !== undefined ? { date } : {}),
    ...(time !== undefined ? { time } : {}),
    ...(window !== undefined ? { window } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(topic !== undefined ? { topic } : {}),
    ...(guestNames !== undefined ? { guestNames } : {}),
    ...(guestEmails !== undefined ? { guestEmails } : {}),
    ...(documentUrl !== undefined ? { documentUrl } : {}),
    ...(operationKey !== undefined ? { operationKey } : {}),
  };
}

function printLifecycleSummary(io, actionLabel, result) {
  const ev = result.event || {};
  const hold = result.hold || {};
  const summary = hold.googleTitle || ev.renderValues?.title || "";
  io.print(
    `${actionLabel} event ${ev.id || hold.id} (card ${ev.cardId || hold.cardId}): [${ev.status}] ${ev.date} ${ev.time} ${ev.timeZone} — ${summary}`,
  );
  if (result.sync?.state === "deferred") {
    io.print(`Google sync deferred: ${result.sync.reason || "retry required"}`);
  } else if (result.sync?.reason) {
    io.print(result.sync.reason);
  }
  for (const flag of result?.overlapFlags || []) {
    io.print(`Overlap: ${flag.label || flag.kind}`);
  }
  if (result?.overlapOwnerUnavailable) {
    io.print(`Overlap check incomplete: ${result.overlapOwnerUnavailable}; check the personal calendar before confirming.`);
  }
  if (result.rescheduleTaskId) io.print(`Reschedule checklist Task: ${result.rescheduleTaskId}`);
  if (result.movedTasks) io.print(`${result.movedTasks} open Task(s) moved with the new date.`);
}

/** A planned transition: what the real run would write and notify, and what it would leave alone. */
function printDryRun(io, actionLabel, result) {
  const ev = result.event || {};
  const planned = (ev.operations || []).at(-1)?.desired || {};
  printLifecycleSummary(io, `Dry run — would ${actionLabel.toLowerCase()}`, { ...result, sync: { state: "synced" } });
  io.print("Nothing was written to the Card, Google Calendar or email.");
  io.print(`Invitation window: ${planned.startIso} .. ${planned.endIso} (${planned.timeZone})${planned.location ? ` at ${planned.location}` : ""}`);
  io.print(`Attendees: ${(planned.attendees || []).join(", ") || "none"}`);
  io.print(`Google calendar updates: ${planned.sendUpdates === "all" ? "invitations are sent" : "silent"}`);
  io.print(`Emails: ${(planned.emails || []).length}`);
  const listing = result.listing;
  if (listing) {
    io.print(`Kept live and untouched beside the invitation (${listing.eventKey}):`);
    for (const [calendar, eventId] of Object.entries(listing.googleEventIds || {})) io.print(`  ${calendar}: ${eventId}`);
  } else {
    io.print("Kept live and untouched beside the invitation: none");
  }
}

export async function propose(args, io) {
  const target = resolveTarget(
    args,
    "dataops event propose <card|hold|episode> --date YYYY-MM-DD [--time HH:MM | --window NAME]",
  );
  const payload = buildTransitionPayload(args, { requireDate: true });
  const result = await apiFor(args).post(`/api/events/${enc(target)}/propose`, payload);
  if (args.json) return result;
  if (result.dryRun) printDryRun(io, "Propose", result);
  else printLifecycleSummary(io, "Proposed", result);
  return result;
}

export async function approve(args, io) {
  const target = resolveTarget(args, "dataops event approve <card|hold|episode>");
  const payload = buildTransitionPayload(args, { requireDate: false });
  const result = await apiFor(args).post(`/api/events/${enc(target)}/approve`, payload);
  if (args.json) return result;
  printLifecycleSummary(io, "Approved", result);
  return result;
}

export async function reschedule(args, io) {
  const target = resolveTarget(
    args,
    "dataops event reschedule <card|hold|episode> --date YYYY-MM-DD [--time HH:MM | --window NAME]",
  );
  const payload = buildTransitionPayload(args, { requireDate: true });
  const result = await apiFor(args).post(`/api/events/${enc(target)}/reschedule`, payload);
  if (args.json) return result;
  printLifecycleSummary(io, "Rescheduled", result);
  return result;
}

export async function update(args, io) {
  const target = resolveTarget(
    args,
    "dataops event update <card|hold|episode> [--title T] [--topic TOPIC] [--guest-names \"Name, Name\"] [--document-url URL]",
  );
  const payload = buildTransitionPayload(args, { requireDate: false });
  if (
    payload.date !== undefined ||
    payload.time !== undefined ||
    payload.window !== undefined ||
    payload.durationMinutes !== undefined ||
    payload.timeZone !== undefined ||
    payload.guestEmails !== undefined
  ) {
    throw new UsageError(
      "dataops event update only reconciles metadata (--title, --topic, --guest-names, --document-url, and policy Zoom); use reschedule to change date, time, or attendees.",
    );
  }
  const result = await apiFor(args).post(`/api/events/${enc(target)}/update`, payload);
  if (args.json) return result;
  printLifecycleSummary(io, "Updated", result);
  return result;
}

export async function release(args, io) {
  const target = resolveTarget(args, "dataops event release <card|hold|episode>");
  const payload = buildTransitionPayload(args, { requireDate: false });
  const result = await apiFor(args).post(`/api/events/${enc(target)}/release`, payload);
  if (args.json) return result;
  printLifecycleSummary(io, "Released", result);
  return result;
}

export async function retry(args, io) {
  const target = resolveTarget(args, "dataops event retry <card|hold|episode>");
  const forceEmailRetry = Boolean(args.forceEmailRetry || args["force-email-retry"]);
  const operationKey = optionalString(args, "operationKey") ?? optionalString(args, "operation-key");
  const result = await apiFor(args).post(`/api/events/${enc(target)}/retry`, {
    ...(forceEmailRetry ? { forceEmailRetry: true } : {}),
    ...(operationKey ? { operationKey } : {}),
  });
  if (args.json) return result;
  printLifecycleSummary(io, "Retried", result);
  return result;
}

export async function withdrawReschedule(args, io) {
  const usage = "dataops event withdraw-reschedule <card|hold|episode> --operation-key KEY --expected-version N --expected-generation G --expected-identity-generation I --reason TEXT [--dry-run]";
  const target = resolveTarget(args, usage);
  const operationKey = optionalString(args, "operationKey") ?? optionalString(args, "operation-key");
  const reason = optionalString(args, "reason");
  const int = (camel, kebab) => {
    const raw = args[camel] ?? args[kebab];
    const value = Number(raw);
    if (raw === undefined || !Number.isInteger(value) || value < 1) throw new UsageError(`--${kebab} must be a positive integer. Usage: ${usage}`);
    return value;
  };
  if (!operationKey || !reason) throw new UsageError(`Usage: ${usage}`);
  const dryRun = Boolean(args.dryRun || args["dry-run"]);
  const result = await apiFor(args).post(`/api/events/${enc(target)}/withdraw-reschedule`, {
    operationKey, reason, dryRun,
    expectedVersion: int("expectedVersion", "expected-version"),
    expectedGeneration: int("expectedGeneration", "expected-generation"),
    expectedIdentityGeneration: int("expectedIdentityGeneration", "expected-identity-generation"),
  });
  if (args.json) return result;
  io.print(`${result.dryRun ? "Dry run — " : ""}withdraw ${result.withdrawnOperationKey} on ${result.eventId}; restore generation ${result.restoredGeneration} approval`);
  for (const c of result.checks) io.print(`  ${c.ok ? "ok  " : "FAIL"} ${c.check}: ${c.detail}`);
  io.print(`Reschedule checklist Task ${result.rescheduleTask.id}: ${result.rescheduleTask.before ?? "none"} -> ${result.rescheduleTask.after ?? "none"}`);
  io.print(result.written ? "Committed. Google Calendar and email were not written." : result.alreadyWithdrawn ? "Already withdrawn; nothing else to do." : "Nothing was written.");
  return result;
}

export async function show(args, io) {
  const target = resolveTarget(args, "dataops event show <card|hold|episode>");
  const result = await apiFor(args).get(`/api/events/${enc(target)}`);
  if (args.json) return result;
  if (!result.event) {
    const listing = result.listing;
    fields(io, [
      ["cardId", result.card?.id],
      ["invitation", "none"],
      ["listing", listing ? `${Object.keys(listing.googleEventIds || {}).length} attendee-free entries (${listing.eventKey})` : "none"],
      ["next step", result.nextStep],
    ]);
    return result;
  }
  const ev = result.event;
  const hold = result.hold || {};
  fields(io, [
    ["id", ev.id],
    ["cardId", ev.cardId],
    ["templateId", ev.templateId],
    ["status", ev.status],
    ["generation", ev.generation],
    ["date", ev.date],
    ["time", `${ev.time} ${ev.timeZone}`],
    ["startIso", ev.startIso],
    ["endIso", ev.endIso],
    ["durationMinutes", ev.durationMinutes],
    ["googleTitle", hold.googleTitle],
    ["guestEmails", (ev.guestEmails || []).join(", ")],
    ["sync", result.sync?.state],
    ["declinedBy", (result.declinedBy || []).map((d) => `${d.email} (${d.at})`).join(", ")],
  ]);
  if ((result.history || []).length > 0) {
    io.print("\nHistory:");
    table(
      io,
      result.history,
      [
        ["AT", (h) => h.at],
        ["TRANSITION", (h) => h.transition],
        ["GEN", (h) => String(h.generation)],
        ["ACTOR", (h) => h.actor],
        ["NOTE", (h) => (h.note ? `${h.note}${h.attendeeEmail ? ` (${h.attendeeEmail})` : ""}` : "")],
      ],
      "No history.",
    );
  }
  return result;
}

export async function poll(args, io) {
  const target =
    args._[0] ||
    optionalString(args, "card") ||
    optionalString(args, "hold") ||
    optionalString(args, "id");
  const path = target ? `/api/events/${enc(String(target).trim())}/poll` : "/api/events/poll";
  const result = await apiFor(args).post(path, {});
  if (args.json) return result;
  io.print(`Polled ${result.checked || 0} proposed event(s):`);
  for (const outcome of result.outcomes || []) {
    const extra = outcome.acceptedEmails?.length
      ? ` accepted: ${outcome.acceptedEmails.join(", ")}`
      : outcome.declinedEmails?.length
        ? ` declined: ${outcome.declinedEmails.join(", ")}`
        : outcome.reason
          ? ` (${outcome.reason})`
          : "";
    io.print(`  ${outcome.holdId} (card ${outcome.cardId}): [${outcome.status}] -> ${outcome.action}${extra}`);
  }
  return result;
}

export async function titleCheck(args, io) {
  const target = args._[0];
  const title = optionalString(args, "title");
  if (!target && title === undefined) throw new UsageError('Use dataops event title-check <card|hold|episode> or --title TITLE');
  if (target && title !== undefined) throw new UsageError('Check either an existing event or --title, not both');
  const result = await apiFor(args).post(target ? `/api/events/${enc(target)}/title-check` : '/api/events/title-check', { ...(title !== undefined ? { title } : {}) });
  if (!args.json) printTitleCheck(result, io);
  return result;
}
function printTitleCheck(result, io) {
  io.print(`Title: ${result.title}`);
  for (const issue of result.issues || []) io.print(`${issue.code}: ${issue.message}`);
  for (const [key, text] of Object.entries(result.checklist || {})) io.print(`${key}: ${text}`);
  if (result.expectedVersion) io.print(`expectedVersion: ${result.expectedVersion}`);
  if (result.nextStep) io.print(result.nextStep);
  if (result.approved) io.print('Topic approved for this exact title.');
}
export async function approveTitle(args, io) {
  const target = resolveTarget(args, 'dataops event approve-title <card|hold|episode>');
  for (const flag of ['meaningful', 'broad', 'consistent']) if (args[flag] !== true) throw new UsageError(`--${flag} must be explicitly confirmed after review`);
  const note = optionalString(args, 'note');
  const version = Number(args.expectedVersion);
  if (!note?.trim() || !Number.isInteger(version) || version < 1) throw new UsageError('--note and --expected-version N are required');
  const result = await apiFor(args).post(`/api/events/${enc(target)}/approve-title`, { meaningful: true, broad: true, consistent: true, note, expectedVersion: version });
  if (!args.json) printTitleCheck(result, io);
  return result;
}

export async function reconcileCard(args, io) {
  const usage =
    "dataops event reconcile-card <cardId> [--title T] [--topic TOPIC] [--document-url URL] [--reason TEXT] [--apply --expected-card-version N [--expected-episode-version N]] [--dry-run]";
  const target = resolveTarget(args, usage);
  const apply = Boolean(args.apply);
  const dryRun = Boolean(args.dryRun || args["dry-run"]);
  if (apply && dryRun) throw new UsageError("Cannot combine --apply and --dry-run.");
  const readNonNegInt = (camel, kebab) => {
    const raw = args[camel] ?? args[kebab];
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (raw === true || !Number.isSafeInteger(value) || value < 0) {
      throw new UsageError(`--${kebab} must be a nonnegative integer. Usage: ${usage}`);
    }
    return value;
  };
  const expectedCardVersion = readNonNegInt("expectedCardVersion", "expected-card-version");
  const expectedEpisodeVersion = readNonNegInt("expectedEpisodeVersion", "expected-episode-version");
  if (apply && expectedCardVersion === undefined) {
    throw new UsageError(`Preview first, then pass --apply --expected-card-version N. Usage: ${usage}`);
  }
  const title = optionalString(args, "title");
  const topic = optionalString(args, "topic");
  const guestNames = optionalString(args, "guestNames") ?? optionalString(args, "guest-names");
  const documentUrl = optionalString(args, "documentUrl") ?? optionalString(args, "document-url");
  const reason = optionalString(args, "reason");
  const result = await apiFor(args).post(`/api/events/${enc(target)}/reconcile-card`, {
    apply,
    ...(dryRun ? { dryRun: true } : {}),
    ...(expectedCardVersion !== undefined ? { expectedCardVersion } : {}),
    ...(expectedEpisodeVersion !== undefined ? { expectedEpisodeVersion } : {}),
    ...(title ? { title } : {}),
    ...(topic ? { topic } : {}),
    ...(guestNames ? { guestNames } : {}),
    ...(documentUrl !== undefined ? { documentUrl } : {}),
    ...(reason ? { reason } : {}),
  });
  if (args.json) return result;
  io.print(`${result.dryRun ? "Dry run — " : ""}reconcile ${result.cardId} -> ${result.eventId}`);
  fields(io, [
    ["title", result.title],
    ["topic", result.topic],
    ["guests", (result.guestEmails || []).join(", ")],
    ["expectedCardVersion", result.expectedCardVersion],
    ["expectedEpisodeVersion", result.expectedEpisodeVersion],
    ["externalWrites", `googleCalendar=${result.externalWrites?.googleCalendar ?? 0}, email=${result.externalWrites?.email ?? 0}`],
  ]);
  for (const c of result.checks || []) io.print(`  ${c.ok ? "ok  " : "FAIL"} ${c.check}: ${c.detail}`);
  for (const h of result.historicalRecords || []) io.print(`  hist ${h.kind} ${h.id} (${h.status}): ${h.detail}`);
  io.print(
    result.written
      ? "Committed. Google Calendar and email were not written."
      : result.alreadyReconciled
        ? "Already reconciled; nothing else to do."
        : "Nothing was written.",
  );
  return result;
}

export const commands = {
  "title-check": titleCheck,
  "approve-title": approveTitle,
  propose,
  approve,
  reschedule,
  update,
  release,
  show,
  retry,
  poll,
  "withdraw-reschedule": withdrawReschedule,
  "reconcile-card": reconcileCard,
};

import { UsageError } from "../errors.mjs";
import { optionalString, positional } from "../format.mjs";
import { apiFor } from "../session.mjs";

export const summary = "Scheduled and triggered automations, and the settings they read";

export const help = `dataops automations - what runs on its own (the web Recurring > Automations view)

First the Cards that get created automatically and when, then every
automation the portal knows about: the daily job's parts (recurring
tasks, template and newsletter Cards, sponsor alerts), the nightly exports and
backups, the knowledge jobs and the GitHub workflows. Each shows when it runs,
where, its next run, and its last run where the portal can see one.
Internal plumbing is marked [system].

Usage
  dataops automations list
  dataops automations set <setting> <value>     Admin only
  dataops automations guest-reminders [--card CARD-ID] [--at ISO-INSTANT] [--send] [--json]
      Run the guest reminder automation now. Without --send it is a dry run:
      every open reminder Task is resolved and rendered (the exact email, or
      what blocks it) and nothing is written or sent. --at evaluates the dry
      run as of another instant. --send (admin) is exactly the scheduled run.

<setting> is a key shown by list, for example:
  dataops automations set newsletterCardLeadDays 21
  dataops automations set sponsorMaterialsReminderDays 14,10,3
  dataops automations set sponsorFollowUpDays 7
`;

function utc(iso) {
  return iso ? `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC` : "";
}

function settingValue(setting) {
  if (setting.kind === "day-list") {
    const days = Array.isArray(setting.value) ? setting.value : [];
    return days.length ? `${days.join(", ")} days` : "none";
  }
  return `${setting.value} days`;
}

export async function list(args, io) {
  const result = await apiFor(args).get("/api/automations");
  if (args.json) return result;
  for (const card of result.cards || []) {
    io.print(`${card.id}  ${card.name}`);
    const when = [card.scheduleLabel];
    if (card.nextRunAt) when.push(`next ${utc(card.nextRunAt)}`);
    if (card.lastRun) {
      const outcome = card.lastRun.ok ? "ok" : "FAILED";
      when.push(`last ${utc(card.lastRun.at)} ${outcome}: ${card.lastRun.summary}`);
    }
    io.print(`  ${when.join(" | ")}`);
    io.print(`  Lead time: ${card.leadTime}`);
    io.print(`  ${card.skipRule}`);
    if (card.templateLink) io.print(`  Template: ${card.templateLink}`);
  }
  for (const automation of result.automations || []) {
    io.print(`${automation.id}  ${automation.name}${automation.system ? " [system]" : ""}`);
    const when = [automation.scheduleLabel];
    if (automation.nextRunAt) when.push(`next ${utc(automation.nextRunAt)}`);
    if (automation.lastRun) {
      const outcome = automation.lastRun.ok ? "ok" : "FAILED";
      when.push(`last ${utc(automation.lastRun.at)} ${outcome}: ${automation.lastRun.summary}`);
    } else if (automation.link) {
      when.push(`runs: ${automation.link}`);
    }
    io.print(`  ${when.join(" | ")}`);
    io.print(`  ${automation.runsIn}`);
    for (const setting of automation.settings || []) {
      io.print(`  ${setting.label} (${setting.key}): ${settingValue(setting)}`);
    }
  }
  return result;
}

function parseDays(raw, key) {
  const days = Number(raw);
  if (!/^\d+$/.test(String(raw).trim()) || !Number.isInteger(days)) {
    throw new UsageError(`${key} takes a whole number of days, 0 or more.`);
  }
  return days;
}

export async function set(args, io) {
  const usage = "dataops automations set <setting> <value>";
  const key = positional(args, 0, usage);
  const raw = positional(args, 1, usage);
  const api = apiFor(args);
  const overview = await api.get("/api/automations");
  const setting = (overview.automations || [])
    .flatMap((automation) => automation.settings || [])
    .find((candidate) => candidate.key === key);
  if (!setting) {
    const keys = [...new Set((overview.automations || []).flatMap((automation) => (automation.settings || []).map((s) => s.key)))];
    throw new UsageError(`${key} is not an automation setting. Settings: ${keys.join(", ")}.`);
  }
  const value = setting.kind === "day-list"
    ? String(raw).split(",").map((part) => part.trim()).filter(Boolean).map((part) => parseDays(part, key))
    : parseDays(raw, key);
  const result = await api.put("/api/workspace-settings", {
    [key]: value,
    expectedVersion: overview.settingsVersion,
  });
  if (!args.json) io.print(`${setting.label} (${key}) is now ${settingValue({ ...setting, value: result[key] })}.`);
  return result;
}

function berlin(iso) {
  if (!iso) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", dateStyle: "medium", timeStyle: "short" }).format(new Date(iso));
}

export async function guestReminders(args, io) {
  const send = args.send === true;
  const cardId = optionalString(args, "card");
  const at = optionalString(args, "at");
  if (send && at) throw new UsageError("--at is only for a dry run.");
  const payload = { dryRun: !send };
  if (cardId) payload.cardId = cardId;
  if (at) payload.at = at;
  const result = await apiFor(args).post("/api/automations/guest-reminders/run", payload);
  if (args.json) return result;
  io.print(`${result.dryRun ? "DRY RUN (nothing sent or written)" : "LIVE RUN"} as of ${result.at}`);
  for (const outcome of result.outcomes || []) {
    io.print("");
    io.print(`${outcome.state.toUpperCase()}  ${outcome.section}  ${outcome.cardTitle}`);
    io.print(`  Card ${outcome.cardId}  Task ${outcome.taskId}`);
    if (outcome.eventStart) io.print(`  Event ${berlin(outcome.eventStart)} Berlin; sends ${berlin(outcome.opensAt)} to ${berlin(outcome.closesAt)}`);
    const missing = Object.entries(outcome.fields || {}).filter(([, status]) => status !== "ok");
    for (const [field, status] of missing) io.print(`  FIELD ${field}: ${status}`);
    for (const speaker of outcome.recipients?.speakers || []) io.print(`  SPEAKER ${speaker.name || speaker.short} <${speaker.email}> (${speaker.source})`);
    for (const rsvp of outcome.guestRsvps || []) io.print(`  RSVP ${rsvp.email}: ${rsvp.status}`);
    if (outcome.notifyOrin) io.print("  RSVP notice: Orin");
    if (outcome.recipients?.otherAttendees?.length) io.print(`  Also on the invite, not reminded: ${outcome.recipients.otherAttendees.join(", ")}`);
    for (const blocker of outcome.blockers || []) io.print(`  BLOCKER: ${blocker}`);
    if (outcome.message) io.print(`  ${outcome.message}`);
    if (outcome.gmailMessageId) io.print(`  Gmail message ${outcome.gmailMessageId}`);
    if (outcome.email) {
      io.print(`  To: ${outcome.email.to.join(", ")}  Cc: ${outcome.email.cc.join(", ")}${outcome.email.threadId ? `  Thread: ${outcome.email.threadId}` : "  (new thread)"}`);
      io.print(`  Subject: ${outcome.email.subject}`);
      for (const line of outcome.email.body.split("\n")) io.print(`  | ${line}`);
    }
  }
  const counts = Object.entries(result.counts || {}).filter(([, count]) => count > 0).map(([state, count]) => `${count} ${state}`);
  io.print("");
  io.print(counts.length ? counts.join(", ") : "No open reminder Tasks.");
  return result;
}

export const commands = { list, set, "guest-reminders": guestReminders };

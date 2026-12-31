import * as cardDocuments from './commands/cardDocuments.mjs';
import * as documents from './commands/documents.mjs';
import * as library from './commands/library.mjs';
import * as tokens from './commands/tokens.mjs';
import * as email from './commands/email.mjs';
import * as emailQueue from './commands/email-queue.mjs';
import * as tuition from "./commands/tuition.mjs";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import * as auth from "./commands/auth.mjs";
import * as livestreamRehearsals from "./commands/livestreamRehearsals.mjs";
import * as automations from "./commands/automations.mjs";
import * as bookkeeping from "./commands/bookkeeping.mjs";
import * as inventory from "./commands/inventory.mjs";
import * as calendar from "./commands/calendar.mjs";
import * as campaigns from "./commands/campaigns.mjs";
import * as promotion from "./commands/promotion.mjs";
import * as salesCampaigns from "./commands/sales-campaigns.mjs";
import * as cards from "./commands/cards.mjs";
import * as event from "./commands/event.mjs";
import * as events from "./commands/events.mjs";
import * as finance from "./commands/finance.mjs";
import * as files from "./commands/files.mjs";
import * as invoices from "./commands/invoices.mjs";
import * as kb from "./commands/kb.mjs";
import * as newsletter from "./commands/newsletter.mjs";
import * as queue from "./commands/queue.mjs";
import * as inbox from "./commands/inbox.mjs";
import * as operatingModel from "./commands/operatingModel.mjs";
import * as people from "./commands/people.mjs";
import * as privacy from "./commands/privacy.mjs";
import * as erasure from "./commands/erasure.mjs";
import * as plans from "./commands/plans.mjs";
import * as metrics from "./commands/metrics.mjs";
import * as books from "./commands/books.mjs";
import * as company from "./commands/company.mjs";
import * as offers from "./commands/offers.mjs";
import * as speakers from "./commands/speakers.mjs";
import * as podcast from "./commands/podcast.mjs";
import * as raw from "./commands/raw.mjs";
import * as reconcile from "./commands/reconcile.mjs";
import * as recurring from "./commands/recurring.mjs";
import * as resources from "./commands/resources.mjs";
import * as secrets from "./commands/secrets.mjs";
import * as sponsors from "./commands/sponsors.mjs";
import * as sponsorDocs from "./commands/sponsorDocs.mjs";
import * as crm from "./commands/crm.mjs";
import * as vies from "./commands/vies.mjs";
import * as esign from "./commands/esign.mjs";
import * as academyPageviews from "./commands/academyPageviews.mjs";
import * as tasks from "./commands/tasks.mjs";
import * as templates from "./commands/templates.mjs";
import * as textTemplates from "./commands/textTemplates.mjs";
import { EXIT, UsageError, errorPayload, exitCodeFor, hintFor } from "./errors.mjs";
import {
  adminOnlySubcommands,
  cachedViewer,
  groupIsAdminOnly,
  helpWithout,
  refusalFor,
  refusalFromResponse,
} from "./adminAreas.mjs";

const GUIDE_PATH = fileURLToPath(new URL("../skill/SKILL.md", import.meta.url));

export function agentGuide() {
  return guideBody(readFileSync(GUIDE_PATH, "utf8"));
}

export function guideBody(markdown) {
  return markdown.replace(/^\uFEFF?---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/, "");
}

const AUTH_HELP = `dataops login | logout | whoami

Usage
  dataops login [--url URL] [--label NAME]   Device login: confirm a short code in the shared-issuer browser page
  dataops login --service-token-stdin --url URL   Configure a service credential (JSON {"clientId","clientSecret"} on stdin)
  dataops logout                             Revoke this machine's token and forget it
  dataops whoami                             Who the credential acts as, and the portal
  Human login tokens refresh and revoke at the shared issuer. Admin-issued Hub agent tokens are managed with dataops tokens.

Hub sessions on Hetzner use a scoped token stored in ~/.config/agent-hub/shared/dataops/credentials.json,
issued without a browser via:
  dataops tokens create --label "hub-sessions@hetzner" --scope kb:write,templates:write,cards:write,newsletter:write
`;

/**
 * Every command family. `commands` maps a subcommand to its handler; a family
 * with `run` takes no subcommand. Order here is the order in `--help`.
 */
export const FAMILIES = {
  "card-doc": { group: "Work", summary: cardDocuments.summary, help: cardDocuments.help, commands: cardDocuments.commands },
  doc: { group: "Work", summary: documents.summary, help: documents.help, commands: documents.commands },
  tasks: { group: "Work", summary: tasks.summary, help: tasks.help, commands: tasks.commands },
  cards: { group: "Work", summary: cards.summary, help: cards.help, commands: cards.commands },
  templates: { group: "Work", summary: templates.summary, help: templates.help, commands: templates.commands },
  "text-templates": { group: "Work", summary: textTemplates.summary, help: textTemplates.help, commands: textTemplates.commands },
  email: { group: "Work", summary: email.summary, help: email.help, commands: email.commands },
  "academy-pageviews": { group: "Planning", summary: academyPageviews.summary, help: academyPageviews.help, run: academyPageviews.run },
  resources: { group: "Work", summary: resources.summary, help: resources.help, commands: resources.commands },
  recurring: {
    group: "Work",
    summary: recurring.summary,
    help: recurring.help,
    commands: {
      list: recurring.list,
      create: recurring.create,
      edit: recurring.edit,
      pause: recurring.pause,
      resume: recurring.resume,
      delete: recurring.remove,
      generate: recurring.generate,
    },
  },
  automations: { group: "Work", summary: automations.summary, help: automations.help, commands: automations.commands },
  queue: { group: "Work", summary: queue.summary, help: queue.help, commands: queue.commands },
  inbox: { group: "Work", summary: inbox.summary, help: inbox.help, commands: inbox.commands },
  "email-queue": { group: "Work", summary: emailQueue.summary, help: emailQueue.help, commands: emailQueue.commands },
  files: { group: "Work", summary: files.filesSummary, help: files.filesHelp, commands: files.filesCommands },
  artifacts: { group: "Work", summary: files.artifactsSummary, help: files.artifactsHelp, commands: files.artifactsCommands },
  kb: { group: "Knowledge", summary: kb.summary, help: kb.help, commands: kb.commands },
  "operating-model": { group: "Knowledge", summary: operatingModel.summary, help: operatingModel.help, commands: operatingModel.commands },
  library: { group: "Knowledge", summary: library.librarySummary, help: library.libraryHelp, commands: library.libraryCommands },
  campaigns: { group: "Planning", summary: campaigns.summary, help: campaigns.help, commands: campaigns.commands },
  promotion: { group: "Planning", summary: promotion.summary, help: promotion.help, commands: promotion.commands },
  "sales-campaigns": { group: "Planning", summary: salesCampaigns.summary, help: salesCampaigns.help, commands: salesCampaigns.commands },
  event: { group: "Planning", summary: event.summary, help: event.help, commands: event.commands },
  "livestream-rehearsals": { group: "Planning", summary: livestreamRehearsals.summary, help: livestreamRehearsals.help, commands: livestreamRehearsals.commands },
  events: { group: "Planning", summary: events.summary, help: events.help, commands: events.commands },
  newsletter: { group: "Planning", summary: newsletter.summary, help: newsletter.help, commands: newsletter.commands },
  podcast: { group: "Planning", summary: podcast.summary, help: podcast.help, commands: podcast.commands },
  webinar: { group: "Planning", summary: "Webinar speaker materials", help: sponsorDocs.webinarDocHelp, commands: { doc: sponsorDocs.domainDocCommand("webinar") } },
  workshop: { group: "Planning", summary: "Workshop document", help: sponsorDocs.workshopDocHelp, commands: { doc: sponsorDocs.domainDocCommand("workshop") } },
  speakers: { group: "Planning", summary: speakers.summary, help: speakers.help, commands: speakers.commands },
  plans: { group: "Planning", summary: plans.summary, help: plans.help, commands: plans.commands },
  metrics: { group: "Planning", summary: metrics.summary, help: metrics.help, commands: metrics.commands },
  books: { group: "Planning", summary: books.summary, help: books.help, commands: books.commands },
  calendar: {
    group: "Planning",
    summary: calendar.summary,
    help: calendar.help,
    commands: {
      list: calendar.list,
      day: calendar.day,
      slots: calendar.slots,
      "next-free-day": calendar.nextFreeDay,
      propose: calendar.propose,
      "confirm-hold": calendar.confirmHold,
      "link-hold": calendar.linkHold,
      "move-hold": calendar.moveHold,
      "release-hold": calendar.releaseHold,
      "expire-holds": calendar.expireHolds,
      holds: calendar.holds,
      "audit-holds": calendar.auditHolds,
      "google-event": calendar.googleEvent,
      "host-copies": calendar.hostCopies,
      settings: calendar.settings,
      "dismiss-alert": calendar.dismissAlert,
      "sync-holidays": calendar.syncHolidays,
    },
  },
  finance: { group: "Finance", summary: finance.summary, help: finance.help, commands: finance.commands },
  bookkeeping: { group: "Finance", summary: bookkeeping.summary, help: bookkeeping.help, commands: bookkeeping.commands },
  inventory: { group: "Finance", summary: inventory.summary, help: inventory.help, commands: inventory.commands },
  company: { group: "Finance", summary: company.summary, help: company.help, commands: company.commands },
  offers: { group: "Finance", summary: offers.summary, help: offers.help, commands: offers.commands },
  reconcile: { group: "Finance", summary: reconcile.summary, help: reconcile.help, commands: reconcile.commands },
  tuition: { group: "Finance", summary: tuition.summary, help: tuition.help, commands: tuition.commands },
  sponsors: { group: "Finance", summary: sponsors.summary, help: sponsors.help, commands: sponsors.commands },
  esign: { group: "Finance", summary: esign.summary, help: esign.help, commands: esign.commands },
  crm: { group: "Finance", summary: crm.summary, help: crm.help, commands: crm.commands },
  vies: { group: "Finance", summary: vies.summary, help: vies.help, commands: { check: vies.check, preflight: vies.preflight } },
  invoices: {
    group: "Finance",
    summary: invoices.summary,
    help: invoices.help,
    commands: {
      list: invoices.list,
      add: invoices.add,
      detail: invoices.detail,
      document: invoices.document,
      readiness: invoices.readiness,
      edit: invoices.edit,
      verify: invoices.verify,
      confirm: invoices.confirm,
      reject: invoices.reject,
      retry: invoices.retry,
      reextract: invoices.reextract,
      "replace-document": invoices.replaceDocument,
      process: invoices.processIntake,
    },
  },
  team: { group: "People", summary: people.teamSummary, help: people.teamHelp, commands: people.teamCommands },
  users: { group: "People", summary: people.usersSummary, help: people.usersHelp, commands: people.usersCommands },
  privacy: { group: "People", summary: privacy.summary, help: privacy.help, commands: privacy.commands },
  erasure: { group: "People", summary: erasure.summary, help: erasure.help, commands: erasure.commands },
  login: { group: "Account", summary: "Sign in with a device code confirmed in the browser", help: AUTH_HELP, run: auth.login },
  logout: { group: "Account", summary: "Revoke this machine's token", help: AUTH_HELP, run: auth.logout },
  whoami: { group: "Account", summary: "Show who the credential acts as", help: AUTH_HELP, run: auth.whoami },
  tokens: { group: "Account", summary: tokens.summary, help: tokens.help, commands: tokens.commands },
  secrets: { group: "Credentials and API keys", summary: secrets.summary, help: secrets.help, commands: secrets.commands },
  api: { group: "Other", summary: raw.summary, help: raw.help, run: raw.call },
  "agent-guide": {
    group: "Other",
    summary: "How an agent should use this CLI: workflows and contract",
    help: "dataops agent-guide - print the agent workflow guide (also cli/skill/SKILL.md)\n",
    run: (args, io) => {
      const text = agentGuide();
      if (args.json) return { guide: text };
      io.print(text);
      return undefined;
    },
  },
};

function editDistance(a, b) {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const next = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = next;
    }
  }
  return row[b.length];
}

/**
 * Families a free-text term points at: the name, the summary, a subcommand
 * name or the family's own help text mentions it. This is what makes
 * `dataops help expenses` land on bookkeeping instead of nowhere: a wrong
 * or partial name still finds the family that owns the topic.
 */
function searchFamilies(term, viewer) {
  const needle = String(term || "").trim().toLowerCase();
  if (!needle) return [];
  const found = [];
  for (const [name, family] of Object.entries(FAMILIES)) {
    if (viewer?.restricted && groupIsAdminOnly(name)) continue;
    const subcommands = family.commands ? Object.keys(family.commands) : [];
    const inName = name.toLowerCase().includes(needle);
    const inSummary = family.summary.toLowerCase().includes(needle);
    const inSubcommand = subcommands.filter((sub) => sub.toLowerCase().includes(needle));
    const inHelp = !inName && !inSummary && !inSubcommand.length && family.help.toLowerCase().includes(needle);
    if (inName || inSummary || inSubcommand.length || inHelp) found.push({ name, family, subcommands, inSubcommand });
  }
  return found;
}

function searchHelpText(term, viewer) {
  const found = searchFamilies(term, viewer);
  if (!found.length) return `No command matches "${term}". Run \`dataops --help\` for the full list.`;
  const lines = [`Commands matching "${term}":`, ""];
  const width = Math.max(...found.map(({ name }) => name.length));
  for (const { name, family, subcommands, inSubcommand } of found) {
    lines.push(`  ${name.padEnd(width)}  ${family.summary}`);
    const subs = inSubcommand.length ? inSubcommand : subcommands;
    if (subs.length) lines.push(`  ${"".padEnd(width)}  subcommands: ${subs.join(", ")}`);
  }
  lines.push("", "Full help for one command: `dataops help <command>`.");
  return lines.join("\n");
}

/** Close names for a mistyped command: near-identical names first, then topic matches. */
function suggestCommands(term, viewer) {
  const needle = String(term || "").trim().toLowerCase();
  if (!needle) return [];
  const near = Object.keys(FAMILIES).filter((name) => {
    if (viewer?.restricted && groupIsAdminOnly(name)) return false;
    const lower = name.toLowerCase();
    return lower.includes(needle) || needle.includes(lower) || editDistance(lower, needle) <= 2;
  });
  const byTopic = searchFamilies(needle, viewer).map(({ name }) => name);
  return [...new Set([...near, ...byTopic])].slice(0, 3);
}

/** A group's help as this viewer sees it: without its admin-only subcommands for everyone else. */
function helpFor(name, viewer) {
  const family = FAMILIES[name];
  return viewer?.restricted ? helpWithout(family.help, name, adminOnlySubcommands(name)) : family.help;
}

/** `--url` picks the stored login, so help and dispatch read the same one the command will use. */
function viewerFor(argv) {
  const at = argv.indexOf("--url");
  const inline = argv.find((token) => token.startsWith("--url="));
  const url = inline ? inline.slice("--url=".length) : at >= 0 ? argv[at + 1] : undefined;
  return cachedViewer(url && !url.startsWith("--") ? { url } : {});
}

/**
 * Top-level help. A signed-in account whose cached role is not admin does not
 * see the admin-only groups (src/adminAreas.mjs); an unknown role sees all.
 */
export function usage(viewer) {
  const hidden = (name) => Boolean(viewer?.restricted) && groupIsAdminOnly(name);
  const lines = [
    "dataops - command line client for the DataOps portal (the same API as the web app)",
    "",
    "Usage",
    "  dataops <command> [subcommand] [arguments] [--json]",
    "  dataops <command> --help         Flags and examples for one command",
    "  dataops help <topic>             Find the command for a topic (e.g. `dataops help expenses`)",
    "",
  ];
  const width = Math.max(...Object.keys(FAMILIES).map((name) => name.length));
  let group = "";
  for (const [name, family] of Object.entries(FAMILIES)) {
    if (hidden(name)) continue;
    if (family.group !== group) {
      group = family.group;
      lines.push(group);
    }
    lines.push(`  ${name.padEnd(width)}  ${family.summary}`);
  }
  lines.push(
    "",
    "Global options",
    "  --json        Machine-readable output on stdout (errors as JSON on stderr)",
    "  --url URL     Portal to talk to (default: DATAOPS_URL, the last login, or https://ops.dtcdev.click)",
    "  --help        Help for the command",
    "",
    "Environment",
    "  DATAOPS_TOKEN, DATAOPS_URL   Override the stored login token and the default portal",
    "  DATAOPS_CAPABILITIES         Resources you can use (youtube,luma,...): default for tasks list --can-do",
    "",
    "Exit codes",
    "  0 ok   1 error   2 usage   3 auth/forbidden   4 not found   5 conflict (re-read, retry)",
    "  6 rejected input   7 server or network unavailable",
    "",
    "Agents: start with `dataops agent-guide`.",
  );
  if (!hidden("secrets")) {
    lines.push("Need an API key, token or login for a service (ElevenLabs, OpenAI, ...)? `dataops secrets list <filter>`, e.g. `dataops secrets list eleven`.");
  }
  return lines.join("\n");
}

// Flags that may repeat; every other flag keeps its last value.
const REPEATABLE = new Set(["link", "query", "header", "field", "document", "evidence", "item", "value", "scope", "set", "attach"]);

/**
 * Minimal flag parser: `--flag value`, `--flag=value`, and `--boolean`.
 * Positional arguments collect into `_`; `--` ends flag parsing.
 */
export function parseArgs(argv) {
  const args = { _: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--") {
      args._.push(...argv.slice(index + 1));
      break;
    }
    if (!token.startsWith("--")) {
      args._.push(token);
      continue;
    }
    const [name, inlineValue] = token.slice(2).split(/=(.*)/s);
    const key = name.replace(/-([a-z])/g, (_match, letter) => letter.toUpperCase());
    let value;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) {
        value = true;
      } else {
        value = next;
        index += 1;
      }
    }
    if (REPEATABLE.has(key) && args[key] !== undefined) {
      args[key] = [...(Array.isArray(args[key]) ? args[key] : [args[key]]), value];
    } else {
      args[key] = value;
    }
  }
  return args;
}

export async function run(argv, io = console) {
  const print = (line) => io.log(line);
  const output = { print };
  const [commandName, ...rest] = argv;
  const wantsJson = argv.includes("--json");
  const viewer = viewerFor(argv);
  const refuse = (error) => {
    io.error(wantsJson ? JSON.stringify(errorPayload(error)) : error.message);
    return exitCodeFor(error);
  };

  if (!commandName) {
    print(usage(viewer));
    return EXIT.ok;
  }
  if (commandName === "--help" || commandName === "-h" || commandName === "help") {
    const topic = rest.find((token) => !token.startsWith("-"));
    if (!topic) {
      print(usage(viewer));
      return EXIT.ok;
    }
    if (FAMILIES[topic]) {
      const refusal = groupIsAdminOnly(topic) && refusalFor(viewer, topic);
      if (refusal) return refuse(refusal);
      print(helpFor(topic, viewer));
      return EXIT.ok;
    }
    print(searchHelpText(topic, viewer));
    return EXIT.ok;
  }

  const family = FAMILIES[commandName];
  if (!family) {
    const suggestions = suggestCommands(commandName, viewer);
    io.error(`Unknown command: ${commandName}.${suggestions.length ? ` Did you mean: ${suggestions.join(", ")}?` : ""} Run \`dataops --help\`, or find the command by topic: \`dataops help ${commandName}\`.`);
    return EXIT.usage;
  }

  // Admin-only areas: refused here, before any help or API call, for an
  // account whose cached role is not admin.
  const refusal = refusalFor(viewer, commandName, family.commands ? rest[0] : undefined);
  if (refusal) return refuse(refusal);

  let handler = family.run;
  let commandArgs = rest;
  if (family.commands) {
    const [subcommandName, ...subRest] = rest;
    if (!subcommandName || subcommandName === "--help" || subcommandName === "-h") {
      print(helpFor(commandName, viewer));
      return subcommandName ? EXIT.ok : EXIT.usage;
    }
    handler = family.commands[subcommandName];
    commandArgs = subRest;
    if (!handler) {
      const hiddenSubcommands = viewer.restricted ? adminOnlySubcommands(commandName) : [];
      const offered = Object.keys(family.commands).filter((name) => !hiddenSubcommands.includes(name));
      io.error(`Unknown subcommand: ${commandName} ${subcommandName}. One of: ${offered.join(", ")}.`);
      return EXIT.usage;
    }
  }

  const args = parseArgs(commandArgs);
  if (args.help || commandArgs.includes("-h")) {
    if (commandName === "sponsors" && rest[0] === "create") {
      const createHelp = sponsors.createHelp(args._[0]);
      if (createHelp) {
        print(createHelp);
        return EXIT.ok;
      }
    }
    if (commandName === "newsletter" && rest[0] === "doc") {
      print(sponsorDocs.newsletterDocHelp);
      return EXIT.ok;
    }
    if (commandName === "newsletter" && ["draft", "block", "events", "block-types", "render", "sponsor-sync", "revisions", "approve", "test-send", "test-receipt", "sponsor-test", "sponsor-test-recipient", "schedule", "cancel-schedule", "delivery"].includes(rest[0])) {
      print(newsletter.draftHelp);
      return EXIT.ok;
    }
    if (commandName === "newsletter" && rest[0] === "image") {
      print(newsletter.imageHelp);
      return EXIT.ok;
    }
    if (commandName === "webinar" && rest[0] === "doc") {
      print(sponsorDocs.webinarDocHelp);
      return EXIT.ok;
    }
    if (commandName === "workshop" && rest[0] === "doc") {
      print(sponsorDocs.workshopDocHelp);
      return EXIT.ok;
    }
    if (commandName === "podcast" && rest[0] === "doc") {
      print(sponsorDocs.podcastDocHelp);
      return EXIT.ok;
    }
    print(helpFor(commandName, viewer));
    return EXIT.ok;
  }

  try {
    const result = await handler(args, output);
    if (args.json) print(JSON.stringify(result ?? null, null, 2));
    else if (result?.titleQuality) {
      for (const issue of result.titleQuality.issues || []) print(`Title check: ${issue.message}`);
      if (result.titleQuality.reviewRequired) print('Review the topic and title copies with dataops event title-check <card|hold|episode>; approve-title records the completed review.');
    }
    if ((commandName === "privacy" || commandName === "erasure") && result?.status === "partial") return EXIT.unavailable;
    return EXIT.ok;
  } catch (error) {
    // The server's refusal of an admin-only area reads the same as the local
    // one; this is what a stale or unknown cached role falls back to.
    const refused = refusalFromResponse(error, viewer);
    if (refused) return refuse(refused);
    if (wantsJson) {
      io.error(JSON.stringify(errorPayload(error)));
    } else {
      io.error(`error: ${error.message}`);
      const hint = hintFor(error);
      if (hint) io.error(hint);
      if (error instanceof UsageError) io.error(`Run \`dataops ${commandName} --help\` for usage.`);
    }
    return exitCodeFor(error);
  }
}

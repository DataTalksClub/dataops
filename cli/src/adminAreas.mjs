import { resolveProfile } from "./config.mjs";
import { AdminOnlyError } from "./errors.mjs";

/**
 * The areas of the portal that only admin accounts use, with the API prefixes
 * the server closes for everyone else. The server is the enforcement: it
 * answers a non-admin with 403 `{ code: "admin_only_area", area }`. This
 * module only keeps the CLI from offering what the account cannot use.
 */
export const ADMIN_AREAS = {
  finance: { label: "Finance", prefixes: ["/api/finance", "/api/reconcile", "/api/tuition", "/api/vies"] },
  bookkeeping: { label: "Bookkeeping", prefixes: ["/api/bookkeeping"] },
  crm: { label: "CRM", prefixes: ["/api/sponsor-crm"] },
  "sales-campaigns": { label: "Sales campaigns", prefixes: ["/api/sales-campaigns"] },
  "email-queue": { label: "Email queue", prefixes: ["/api/email-queue"] },
  documents: { label: "Documents", prefixes: ["/api/document-library", "/api/contracts"] },
  users: { label: "User administration", prefixes: ["/api/users"] },
  tokens: { label: "API tokens", prefixes: ["/api/tokens"] },
  secrets: { label: "Secrets", prefixes: ["/api/secrets", "/api/secret-viewer"] },
  company: { label: "Company settings", prefixes: ["/api/company"] },
};

/**
 * The one table of admin-only commands, read by both help and dispatch.
 * An entry without `only` closes the whole command group; `only` closes just
 * those subcommands of a group that everyone else keeps.
 */
export const ADMIN_ONLY_COMMANDS = {
  finance: { area: "finance" },
  reconcile: { area: "finance" },
  tuition: { area: "finance" },
  vies: { area: "finance" },
  bookkeeping: { area: "bookkeeping" },
  inventory: { area: "bookkeeping", label: "Inventory" },
  invoices: { area: "bookkeeping", label: "Invoices" },
  crm: { area: "crm" },
  sponsors: { area: "crm" },
  newsletter: { area: "crm", only: ["sync"] },
  "sales-campaigns": { area: "sales-campaigns" },
  "email-queue": { area: "email-queue" },
  // The erasure reply is queued in, and read back from, the email queue.
  erasure: { area: "email-queue", only: ["draft", "mail-status"] },
  library: { area: "documents" },
  esign: { area: "documents" },
  team: { area: "users", only: ["add-user", "handover", "reassign", "disable-user", "enable-user", "delete-user"] },
  users: { area: "users", only: ["show"] },
  tokens: { area: "tokens" },
  secrets: { area: "secrets" },
  company: { area: "company" },
};

/**
 * Every source file that names a closed API prefix, and which admin-only
 * command covers it. A test scans `src/` against this map, so a new call to a
 * closed API cannot ship without a decision here.
 *
 * `groups`: the file only serves these wholly admin-only command groups.
 * `functions`: for a file that also serves open commands, each top-level
 * function naming a closed prefix (`<module>` is the text outside functions),
 * mapped to its admin-only `"group subcommand"`, to `{ via: [...] }` when the
 * function is a helper reached only through those admin-only commands, or to
 * `{ open: reason }`.
 */
export const CLOSED_API_SOURCES = {
  "commands/finance.mjs": { groups: ["finance"] },
  "commands/reconcile.mjs": { groups: ["reconcile"] },
  "commands/tuition.mjs": { groups: ["tuition"] },
  "commands/vies.mjs": { groups: ["vies"] },
  "commands/bookkeeping.mjs": { groups: ["bookkeeping"] },
  "commands/inventory.mjs": { groups: ["inventory"] },
  "commands/invoices.mjs": { groups: ["invoices"] },
  "documentUpload.mjs": { groups: ["bookkeeping", "reconcile"] },
  "commands/crm.mjs": { groups: ["crm"] },
  "crmLookup.mjs": { groups: ["crm"] },
  "commands/sponsors.mjs": { groups: ["sponsors"] },
  "commands/sponsorFinance.mjs": { groups: ["sponsors"] },
  "commands/sales-campaigns.mjs": { groups: ["sales-campaigns"] },
  "commands/email-queue.mjs": { groups: ["email-queue"] },
  "privacy/erasure-delivery.mjs": {
    functions: {
      "<module>": { via: ["erasure mail-status"] },
      draftMail: { via: ["erasure draft"] },
    },
  },
  "commands/library.mjs": { groups: ["library"] },
  "commands/esign.mjs": { groups: ["esign", "sponsors"] },
  "commands/tokens.mjs": { groups: ["tokens"] },
  "commands/secrets.mjs": { groups: ["secrets"] },
  "commands/company.mjs": { groups: ["company"] },
  "shortIds.mjs": {
    functions: {
      "<module>": { open: "the CRM id resolvers are imported only by crm and sponsors; tasks imports resolveTaskId, which reads /api/tasks" },
    },
  },
  "commands/newsletter.mjs": { functions: { sync: "newsletter sync" } },
  "commands/people.mjs": {
    functions: {
      teamAddUser: "team add-user",
      teamHandover: "team handover",
      teamReassign: "team reassign",
      teamDisableUser: "team disable-user",
      teamEnableUser: "team enable-user",
      teamDeleteUser: "team delete-user",
      usersShow: "users show",
      usersList: { open: "GET /api/users stays readable; the server reduces other accounts to id, name, role, disabled" },
    },
  },
  "commands/tasks.mjs": {
    functions: {
      resolveAbout: { open: "tasks followup --about tries a Task and a Card first; only a CRM id reaches the CRM, and the server refuses it" },
    },
  },
  "commands/auth.mjs": {
    functions: {
      logout: { open: "an agent token revokes itself at /api/tokens/self" },
    },
  },
  "commands/raw.mjs": {
    functions: {
      "<module>": { open: "help examples only; `dataops api` takes any route and the server refuses a closed one" },
    },
  },
};

/** Every closed API prefix, for the source scan. */
export function closedPrefixes() {
  return Object.values(ADMIN_AREAS).flatMap((area) => area.prefixes);
}

/**
 * Who the stored login says is signed in, read from the credential file only:
 * no network call, never throws. `restricted` is true only for a human login
 * whose cached role is known and is not admin. An unknown role, an API token,
 * a service credential and DATAOPS_TOKEN all leave it false, so everything
 * stays visible and the server decides.
 */
export function cachedViewer(options = {}) {
  const unknown = { email: "", role: "", restricted: false };
  try {
    const profile = resolveProfile(options);
    if (!isHumanLogin(profile)) return unknown;
    const role = typeof profile.user?.role === "string" ? profile.user.role : "";
    const email = typeof profile.user?.email === "string" ? profile.user.email : "";
    return { email, role, restricted: Boolean(role) && role !== "admin" };
  } catch {
    return unknown;
  }
}

/** A person's device login, as opposed to a service, agent or environment credential. */
export function isHumanLogin(profile) {
  return profile?.source === "file" && Boolean(profile.accessToken) && !profile.clientId
    && profile.kind !== "service" && profile.kind !== "agent";
}

/** Is the whole command group admin-only? */
export function groupIsAdminOnly(group) {
  const entry = ADMIN_ONLY_COMMANDS[group];
  return Boolean(entry) && !entry.only;
}

/** The admin-only subcommands of a group that is otherwise open. */
export function adminOnlySubcommands(group) {
  return ADMIN_ONLY_COMMANDS[group]?.only || [];
}

/** The refusal for a command the viewer's role cannot run, or null when it may run. */
export function refusalFor(viewer, group, subcommand) {
  if (!viewer?.restricted) return null;
  const entry = ADMIN_ONLY_COMMANDS[group];
  if (!entry) return null;
  if (entry.only && !entry.only.includes(subcommand)) return null;
  const subject = entry.label || ADMIN_AREAS[entry.area].label;
  return new AdminOnlyError(
    `${subject} is available to admin accounts only (signed in as ${viewer.email || "unknown"}, role ${viewer.role}). `
      + "If your role changed, run `dataops whoami`.",
    { area: entry.area },
  );
}

/** A server `admin_only_area` refusal as the same sentence, or null for any other error. */
export function refusalFromResponse(error, viewer) {
  if (error?.status !== 403 || error.code !== "admin_only_area") return null;
  const area = typeof error.body?.area === "string" ? error.body.area : "";
  const sentence = String(error.message || "").trim().replace(/\.$/, "")
    || `${ADMIN_AREAS[area]?.label || "This area"} is available to admin accounts only`;
  // A cached "admin" here is stale; naming it would contradict the refusal.
  const who = viewer?.restricted
    ? ` (signed in as ${viewer.email || "unknown"}, role ${viewer.role}).`
    : ". `dataops whoami` shows your account and role.";
  return new AdminOnlyError(`${sentence}${who}`, { area, status: 403 });
}

/**
 * Group help without the entries for hidden subcommands: the `dataops <group>
 * <subcommand>` line and the more deeply indented lines that continue it. A
 * group whose help lists its subcommands bare (`  draft --case-dir DIR`) has
 * no such line, so there the indented bare entry is the one dropped.
 */
export function helpWithout(help, group, subcommands) {
  if (!subcommands.length) return help;
  const names = subcommands.map(escapeRegExp).join("|");
  const lines = String(help).split("\n");
  const prefixed = new RegExp(`^(\\s*)dataops ${group} (${names})(\\s|$)`);
  const entry = lines.some((line) => prefixed.test(line)) ? prefixed : new RegExp(`^(\\s+)(${names})(\\s|$)`);
  const kept = [];
  let skipDeeperThan = -1;
  for (const line of lines) {
    const indent = line.length - line.trimStart().length;
    if (skipDeeperThan >= 0 && line.trim() && indent > skipDeeperThan) continue;
    skipDeeperThan = -1;
    const match = entry.exec(line);
    if (match) {
      skipDeeperThan = match[1].length;
      continue;
    }
    kept.push(line);
  }
  return kept.join("\n");
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
